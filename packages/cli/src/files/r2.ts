import type { Storage } from '@celados/pica-core/storage'

import { createHash, randomUUID } from 'node:crypto'

type R2Credentials = {
	accessKeyId: string
	secretAccessKey: string
}

export type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>

type R2StorageOptions = {
	accountId: string
	bucket: string
	prefix?: string
	/** Credentials or lazy reader (resolved on first use, never exposed in errors). */
	credentials: R2Credentials | (() => Promise<R2Credentials>)
	/** Optional S3 endpoint override (defaults to Cloudflare R2). */
	endpoint?: string
	/** Optional fetch override for in-process testing without network. */
	fetch?: FetchLike
}

const REQUEST_PRESIGN_TTL_SECONDS = 300
const MAX_PRESIGN_TTL_SECONDS = 7 * 24 * 60 * 60
const DEFAULT_HEAD_TIMEOUT_MS = 10_000
const DEFAULT_PUT_TIMEOUT_MS = 120_000
const PROBE_CLEANUP_TIMEOUT_MS = 5_000

function combineSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs)
	return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function normalizePrefix(raw: string | undefined): string {
	return (raw ?? '').replace(/^\/+|\/+$/gu, '')
}

function s3ErrorDetail(text: string): string {
	const code = /<Code>([^<]+)<\/Code>/u.exec(text)?.[1]?.trim()
	const message = /<Message>([^<]+)<\/Message>/u.exec(text)?.[1]?.trim()
	if (code && message && code !== message) return `${code}: ${message}`
	return code ?? message ?? text.trim().slice(0, 200)
}

function sanitize(text: string, creds: R2Credentials | null): string {
	let out = text
	if (creds) {
		if (creds.secretAccessKey)
			out = out.replaceAll(creds.secretAccessKey, '[secret]')
		if (creds.accessKeyId) out = out.replaceAll(creds.accessKeyId, '[secret]')
	}
	return out
}

async function readAndVerify(
	body: ReadableStream<Uint8Array>,
	sha256: string,
	expectedSize: number,
	signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
	signal.throwIfAborted()
	const reader = body.getReader()
	const onAbort = () => {
		void reader.cancel(signal.reason).catch(() => {})
	}
	signal.addEventListener('abort', onAbort, { once: true })
	const hash = createHash('sha256')
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			signal.throwIfAborted()
			const next = await reader.read()
			if (next.done) break
			signal.throwIfAborted()
			hash.update(next.value)
			size += next.value.byteLength
			if (size > expectedSize) {
				await reader.cancel().catch(() => {})
				throw new Error(`These bytes are not ${sha256}.`)
			}
			chunks.push(next.value)
		}
		signal.throwIfAborted()
	} finally {
		signal.removeEventListener('abort', onAbort)
		reader.releaseLock()
	}
	const digest = hash.digest('hex')
	if (digest !== sha256 || size !== expectedSize) {
		throw new Error(`These bytes are not ${sha256}.`)
	}
	const out = new Uint8Array(new ArrayBuffer(size))
	let offset = 0
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.byteLength
	}
	return out
}

/**
 * Cloudflare R2 object storage backed by Bun's built-in `Bun.S3Client` for
 * SigV4 presigning and standard `fetch` for abort-aware HTTP transfer.
 * Content-addressed by sha256 under `<prefix>/<ab>/<sha256>`.
 */
export class R2Storage implements Storage {
	readonly id: string
	readonly url: Storage['url']
	readonly #bucket: string
	readonly #prefix: string
	readonly #endpoint: string
	readonly #fetch: FetchLike
	readonly #source: R2Credentials | (() => Promise<R2Credentials>)
	#loaded: Promise<{ client: Bun.S3Client; creds: R2Credentials }> | null = null

	constructor(options: R2StorageOptions) {
		const accountId = options.accountId.trim()
		const bucket = options.bucket.trim()
		const prefix = normalizePrefix(options.prefix)
		this.#bucket = bucket
		this.#prefix = prefix
		this.#endpoint =
			options.endpoint ?? `https://${accountId}.r2.cloudflarestorage.com`
		this.#fetch = options.fetch ?? fetch
		this.#source = options.credentials
		this.id = prefix
			? `r2:${accountId}/${bucket}/${prefix}`
			: `r2:${accountId}/${bucket}`
		this.url = {
			kind: 'signed',
			sign: async (sha256: string, ttlSeconds: number) => {
				const { client } = await this.#client()
				const expiresIn = Math.max(
					1,
					Math.min(MAX_PRESIGN_TTL_SECONDS, Math.floor(ttlSeconds)),
				)
				return client.presign(this.#keyOf(sha256), {
					method: 'GET',
					expiresIn,
				})
			},
		}
	}

	#keyOf(sha256: string): string {
		const leaf = `${sha256.slice(0, 2)}/${sha256}`
		return this.#prefix ? `${this.#prefix}/${leaf}` : leaf
	}

	async #client(): Promise<{ client: Bun.S3Client; creds: R2Credentials }> {
		if (!this.#loaded) {
			const pending = (async () => {
				const creds =
					typeof this.#source === 'function'
						? await this.#source()
						: this.#source
				const client = new Bun.S3Client({
					endpoint: this.#endpoint,
					bucket: this.#bucket,
					region: 'auto',
					accessKeyId: creds.accessKeyId,
					secretAccessKey: creds.secretAccessKey,
				})
				return { client, creds }
			})()
			this.#loaded = pending
			pending.catch(() => {
				if (this.#loaded === pending) this.#loaded = null
			})
		}
		return await this.#loaded
	}

	async has(sha256: string, signal?: AbortSignal): Promise<boolean> {
		return (await this.#head(sha256, signal)) !== null
	}

	/** What is stored under this hash: its size, NaN when R2 does not tell. */
	async #head(sha256: string, signal?: AbortSignal): Promise<number | null> {
		signal?.throwIfAborted()
		const { client, creds } = await this.#client()
		const headUrl = client.presign(this.#keyOf(sha256), {
			method: 'HEAD',
			expiresIn: REQUEST_PRESIGN_TTL_SECONDS,
		})
		let response: Response
		try {
			response = await this.#fetch(headUrl, {
				method: 'HEAD',
				signal: combineSignal(signal, DEFAULT_HEAD_TIMEOUT_MS),
				redirect: 'error',
			})
		} catch (error) {
			throw new Error(
				sanitize(
					`R2 HEAD ${this.id}: ${error instanceof Error ? error.message : String(error)}`,
					creds,
				),
				{ cause: error },
			)
		}
		if (response.status === 200)
			return Number(response.headers.get('content-length') ?? Number.NaN)
		if (response.status === 404) return null
		throw new Error(
			sanitize(`R2 HEAD ${this.id}: HTTP ${response.status}`, creds),
		)
	}

	async get(
		sha256: string,
		signal: AbortSignal,
	): Promise<ReadableStream<Uint8Array> | null> {
		signal.throwIfAborted()
		const { client, creds } = await this.#client()
		const getUrl = client.presign(this.#keyOf(sha256), {
			method: 'GET',
			expiresIn: REQUEST_PRESIGN_TTL_SECONDS,
		})
		let response: Response
		try {
			response = await this.#fetch(getUrl, {
				method: 'GET',
				signal,
				redirect: 'error',
			})
		} catch (error) {
			throw new Error(
				sanitize(
					`R2 GET ${this.id}: ${error instanceof Error ? error.message : String(error)}`,
					creds,
				),
				{ cause: error },
			)
		}
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {})
			return null
		}
		if (!response.ok || !response.body) {
			const detail = s3ErrorDetail(await response.text().catch(() => ''))
			throw new Error(
				sanitize(
					`R2 GET ${this.id}: HTTP ${response.status}${detail ? ` (${detail})` : ''}`,
					creds,
				),
			)
		}
		return response.body
	}

	async put(
		sha256: string,
		body: ReadableStream<Uint8Array>,
		meta: { contentType: string; size: number },
		signal: AbortSignal,
	): Promise<void> {
		signal.throwIfAborted()
		const stored = await this.#head(sha256, signal)
		// One of another size is broken, and nobody else would ever mend it.
		if (stored !== null && (Number.isNaN(stored) || stored === meta.size)) {
			await body.cancel().catch(() => {})
			return
		}
		const bytes = await readAndVerify(body, sha256, meta.size, signal)
		const { client, creds } = await this.#client()
		const putUrl = client.presign(this.#keyOf(sha256), {
			method: 'PUT',
			expiresIn: REQUEST_PRESIGN_TTL_SECONDS,
		})
		let response: Response
		try {
			response = await this.#fetch(putUrl, {
				method: 'PUT',
				headers: { 'Content-Type': meta.contentType },
				body: bytes,
				signal: combineSignal(signal, DEFAULT_PUT_TIMEOUT_MS),
				redirect: 'error',
			})
		} catch (error) {
			throw new Error(
				sanitize(
					`R2 PUT ${this.id}: ${error instanceof Error ? error.message : String(error)}`,
					creds,
				),
				{ cause: error },
			)
		}
		if (!response.ok) {
			const detail = s3ErrorDetail(await response.text().catch(() => ''))
			throw new Error(
				sanitize(
					`R2 PUT ${this.id}: HTTP ${response.status}${detail ? ` (${detail})` : ''}`,
					creds,
				),
			)
		}
	}

	/**
	 * Verifies write, presigned read, and best-effort cleanup using one tiny
	 * probe object of its own. Used by `pica config.check`.
	 */
	async check(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted()
		const { client, creds } = await this.#client()
		const probeLeaf = `.pica-check-${randomUUID()}`
		const key = this.#prefix ? `${this.#prefix}/${probeLeaf}` : probeLeaf
		const payload = `pica-check:${randomUUID()}`

		const putUrl = client.presign(key, {
			method: 'PUT',
			expiresIn: REQUEST_PRESIGN_TTL_SECONDS,
		})
		let putRes: Response
		try {
			putRes = await this.#fetch(putUrl, {
				method: 'PUT',
				headers: { 'Content-Type': 'text/plain; charset=utf-8' },
				body: payload,
				signal,
				redirect: 'error',
			})
		} catch (error) {
			throw new Error(
				sanitize(
					`R2 write failed: ${error instanceof Error ? error.message : String(error)}`,
					creds,
				),
				{ cause: error },
			)
		}
		if (!putRes.ok) {
			const detail = s3ErrorDetail(await putRes.text().catch(() => ''))
			throw new Error(
				sanitize(
					`R2 write failed (HTTP ${putRes.status})${detail ? `: ${detail}` : ''}`,
					creds,
				),
			)
		}

		try {
			const getUrl = client.presign(key, {
				method: 'GET',
				expiresIn: REQUEST_PRESIGN_TTL_SECONDS,
			})
			let getRes: Response
			try {
				getRes = await this.#fetch(getUrl, {
					method: 'GET',
					signal,
					redirect: 'error',
				})
			} catch (error) {
				throw new Error(
					sanitize(
						`R2 read failed: ${error instanceof Error ? error.message : String(error)}`,
						creds,
					),
					{ cause: error },
				)
			}
			if (!getRes.ok) {
				const detail = s3ErrorDetail(await getRes.text().catch(() => ''))
				throw new Error(
					sanitize(
						`R2 read failed (HTTP ${getRes.status})${detail ? `: ${detail}` : ''}`,
						creds,
					),
				)
			}
			const got = await getRes.text()
			if (got !== payload) {
				throw new Error('R2 read back different bytes than were written.')
			}
		} finally {
			const deleteUrl = client.presign(key, {
				method: 'DELETE',
				expiresIn: REQUEST_PRESIGN_TTL_SECONDS,
			})
			await this.#fetch(deleteUrl, {
				method: 'DELETE',
				signal: AbortSignal.timeout(PROBE_CLEANUP_TIMEOUT_MS),
				redirect: 'error',
			}).catch(() => {})
		}
	}
}
