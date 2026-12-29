import type { CatalogManifest } from '@celados/pica-core/catalog'
import type { FetchLike } from '@celados/pica-fal/client'

import { parseCatalogManifest } from '@celados/pica-core/catalog'
import { createHash } from 'node:crypto'

// R2 store for the published catalog under `pica/catalog/`.
// The R2 key can write the whole `celados-static` bucket, so EVERY write,
// delete and list goes through `assertCatalogKey` in this single file.

const CATALOG_KEY_PREFIX = 'pica/catalog/'
const CATALOG_V1_PREFIX = 'pica/catalog/v1/'
const LATEST_MANIFEST_KEY = `${CATALOG_V1_PREFIX}latest.json`
export const KEEP_PACKAGES = 30

const PRESIGN_TTL_SECONDS = 300
const REQUEST_TIMEOUT_MS = 30_000

/**
 * Single enforcement point for bucket key isolation: every key this tool reads,
 * writes, lists or deletes must stay strictly under `pica/catalog/`.
 */
export function assertCatalogKey(key: string): string {
	if (
		!key.startsWith(CATALOG_KEY_PREFIX) ||
		key.length === CATALOG_KEY_PREFIX.length ||
		key.includes('..') ||
		key.includes('\\') ||
		key.includes('//') ||
		key.startsWith('/')
	) {
		throw new Error(
			`Refusing R2 operation outside "${CATALOG_KEY_PREFIX}": ${key}`,
		)
	}
	return key
}

export const packageKeyFor = (sha256: string): string =>
	assertCatalogKey(`${CATALOG_V1_PREFIX}${sha256}.json.zst`)

/**
 * Headers for a read whose ETag later guards a conditional write. R2 gzips JSON
 * on request and then answers with a weak ETag, which `If-Match` never matches:
 * every write would look like a lost race.
 */
export const EXACT_READ_HEADERS = { 'Accept-Encoding': 'identity' } as const

/** The ETag of such a read; throws unless a conditional write can use it. */
export function strongEtag(response: Response, what: string): string {
	const etag = response.headers.get('etag')?.trim() ?? ''
	if (!etag) throw new Error(`${what}: missing ETag header`)
	if (etag.startsWith('W/')) {
		throw new Error(
			`${what}: weak ETag ${etag} cannot guard a conditional write; the response was compressed on the way`,
		)
	}
	return etag
}

type StoredManifest = {
	manifest: CatalogManifest
	etag: string
}

type StoredPackageInfo = {
	key: string
	lastModified: number
}

type ConditionalPutResult =
	| { ok: true; etag: string }
	| { ok: false; kind: 'conflict' }

export type CatalogStore = {
	getManifest(signal?: AbortSignal): Promise<StoredManifest | null>
	getObject(key: string, signal?: AbortSignal): Promise<Uint8Array | null>
	putObject(
		key: string,
		bytes: Uint8Array,
		options: { contentType: string; cacheControl: string },
		signal?: AbortSignal,
	): Promise<void>
	putManifestConditional(
		bytes: Uint8Array,
		expectedEtag: string | null,
		signal?: AbortSignal,
	): Promise<ConditionalPutResult>
	listPackages(signal?: AbortSignal): Promise<StoredPackageInfo[]>
	deleteObject(key: string, signal?: AbortSignal): Promise<void>
}

function combineSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs)
	return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function sanitizeCreds(
	text: string,
	creds: { accessKeyId: string; secretAccessKey: string },
): string {
	let out = text
	if (creds.secretAccessKey)
		out = out.replaceAll(creds.secretAccessKey, '[secret]')
	if (creds.accessKeyId) out = out.replaceAll(creds.accessKeyId, '[secret]')
	return out
}

type R2CatalogStoreOptions = {
	endpoint: string
	bucket: string
	accessKeyId: string
	secretAccessKey: string
	fetch?: FetchLike
}

/**
 * Cloudflare R2 catalog store using `Bun.S3Client` for SigV4 presigned URLs +
 * `list()`, and `fetch` for conditional PUT (`If-Match` / `If-None-Match`) and
 * explicit `Cache-Control` headers.
 */
export class R2CatalogStore implements CatalogStore {
	readonly #client: Bun.S3Client
	readonly #fetch: FetchLike
	readonly #creds: { accessKeyId: string; secretAccessKey: string }

	constructor(options: R2CatalogStoreOptions) {
		this.#creds = {
			accessKeyId: options.accessKeyId,
			secretAccessKey: options.secretAccessKey,
		}
		this.#fetch = options.fetch ?? fetch
		this.#client = new Bun.S3Client({
			endpoint: options.endpoint,
			bucket: options.bucket,
			region: 'auto',
			accessKeyId: options.accessKeyId,
			secretAccessKey: options.secretAccessKey,
		})
	}

	async getManifest(signal?: AbortSignal): Promise<StoredManifest | null> {
		const key = assertCatalogKey(LATEST_MANIFEST_KEY)
		const url = this.#client.presign(key, {
			method: 'GET',
			expiresIn: PRESIGN_TTL_SECONDS,
		})
		const response = await this.#fetch(url, {
			method: 'GET',
			headers: EXACT_READ_HEADERS,
			signal: combineSignal(signal, REQUEST_TIMEOUT_MS),
			redirect: 'error',
		})
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {})
			return null
		}
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			throw new Error(
				sanitizeCreds(
					`R2 GET ${key}: HTTP ${response.status} ${text.slice(0, 200)}`,
					this.#creds,
				),
			)
		}
		const etag = strongEtag(response, `R2 GET ${key}`)
		const parsed = parseCatalogManifest(await response.json())
		return { manifest: parsed, etag }
	}

	async getObject(
		rawKey: string,
		signal?: AbortSignal,
	): Promise<Uint8Array | null> {
		const key = assertCatalogKey(rawKey)
		const url = this.#client.presign(key, {
			method: 'GET',
			expiresIn: PRESIGN_TTL_SECONDS,
		})
		const response = await this.#fetch(url, {
			method: 'GET',
			signal: combineSignal(signal, REQUEST_TIMEOUT_MS),
			redirect: 'error',
		})
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {})
			return null
		}
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			throw new Error(
				sanitizeCreds(
					`R2 GET ${key}: HTTP ${response.status} ${text.slice(0, 200)}`,
					this.#creds,
				),
			)
		}
		return new Uint8Array(await response.arrayBuffer())
	}

	async putObject(
		rawKey: string,
		bytes: Uint8Array,
		options: { contentType: string; cacheControl: string },
		signal?: AbortSignal,
	): Promise<void> {
		const key = assertCatalogKey(rawKey)
		const url = this.#client.presign(key, {
			method: 'PUT',
			expiresIn: PRESIGN_TTL_SECONDS,
		})
		const copy = new Uint8Array(bytes.byteLength)
		copy.set(bytes)
		const response = await this.#fetch(url, {
			method: 'PUT',
			headers: {
				'Content-Type': options.contentType,
				'Cache-Control': options.cacheControl,
			},
			body: copy,
			signal: combineSignal(signal, 120_000),
			redirect: 'error',
		})
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			throw new Error(
				sanitizeCreds(
					`R2 PUT ${key}: HTTP ${response.status} ${text.slice(0, 200)}`,
					this.#creds,
				),
			)
		}
	}

	async putManifestConditional(
		bytes: Uint8Array,
		expectedEtag: string | null,
		signal?: AbortSignal,
	): Promise<ConditionalPutResult> {
		const key = assertCatalogKey(LATEST_MANIFEST_KEY)
		const url = this.#client.presign(key, {
			method: 'PUT',
			expiresIn: PRESIGN_TTL_SECONDS,
		})
		const headers: Record<string, string> = {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-cache',
			...(expectedEtag !== null
				? { 'If-Match': expectedEtag }
				: { 'If-None-Match': '*' }),
		}
		const copy = new Uint8Array(bytes.byteLength)
		copy.set(bytes)
		const response = await this.#fetch(url, {
			method: 'PUT',
			headers,
			body: copy,
			signal: combineSignal(signal, REQUEST_TIMEOUT_MS),
			redirect: 'error',
		})
		if (response.status === 412 || response.status === 409) {
			await response.body?.cancel().catch(() => {})
			return { ok: false, kind: 'conflict' }
		}
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			throw new Error(
				sanitizeCreds(
					`R2 conditional PUT ${key}: HTTP ${response.status} ${text.slice(0, 200)}`,
					this.#creds,
				),
			)
		}
		const etag = response.headers.get('etag')?.trim() ?? '"ok"'
		return { ok: true, etag }
	}

	async listPackages(_signal?: AbortSignal): Promise<StoredPackageInfo[]> {
		const prefix = assertCatalogKey(CATALOG_V1_PREFIX)
		const out: StoredPackageInfo[] = []
		let continuationToken: string | undefined
		for (;;) {
			const page = await this.#client.list({
				prefix,
				...(continuationToken ? { continuationToken } : {}),
			})
			for (const entry of page.contents ?? []) {
				if (!entry.key.endsWith('.json.zst')) continue
				assertCatalogKey(entry.key)
				const ts = entry.lastModified
					? Date.parse(entry.lastModified)
					: Number.NaN
				out.push({
					key: entry.key,
					lastModified: Number.isFinite(ts) ? ts : 0,
				})
			}
			if (!page.isTruncated || !page.nextContinuationToken) break
			continuationToken = page.nextContinuationToken
		}
		return out
	}

	async deleteObject(rawKey: string, signal?: AbortSignal): Promise<void> {
		const key = assertCatalogKey(rawKey)
		const url = this.#client.presign(key, {
			method: 'DELETE',
			expiresIn: PRESIGN_TTL_SECONDS,
		})
		const response = await this.#fetch(url, {
			method: 'DELETE',
			signal: combineSignal(signal, REQUEST_TIMEOUT_MS),
			redirect: 'error',
		})
		if (response.status === 404) return
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			throw new Error(
				sanitizeCreds(
					`R2 DELETE ${key}: HTTP ${response.status} ${text.slice(0, 200)}`,
					this.#creds,
				),
			)
		}
	}
}

type MemoryEntry = {
	bytes: Uint8Array
	contentType: string
	cacheControl: string
	etag: string
	lastModified: number
}

/**
 * In-memory fake `CatalogStore` enforcing the exact same `assertCatalogKey`
 * guard and `If-Match` / `If-None-Match` ETag semantics as R2, for offline tests.
 */
export class MemoryCatalogStore implements CatalogStore {
	readonly objects = new Map<string, MemoryEntry>()
	readonly deletedKeys: string[] = []
	/** Optional hook called immediately before conditional manifest PUT (for race tests). */
	onBeforeManifestPut?: () => void
	#clock = 1_700_000_000_000

	#etagOf(bytes: Uint8Array): string {
		return `"${createHash('md5').update(bytes).digest('hex')}"`
	}

	async getManifest(): Promise<StoredManifest | null> {
		const key = assertCatalogKey(LATEST_MANIFEST_KEY)
		const entry = this.objects.get(key)
		if (!entry) return null
		const parsed = parseCatalogManifest(
			JSON.parse(new TextDecoder().decode(entry.bytes)),
		)
		return { manifest: parsed, etag: entry.etag }
	}

	async getObject(rawKey: string): Promise<Uint8Array | null> {
		const key = assertCatalogKey(rawKey)
		const entry = this.objects.get(key)
		return entry ? entry.bytes.slice() : null
	}

	async putObject(
		rawKey: string,
		bytes: Uint8Array,
		options: { contentType: string; cacheControl: string },
	): Promise<void> {
		const key = assertCatalogKey(rawKey)
		const copy = bytes.slice()
		this.#clock += 1_000
		this.objects.set(key, {
			bytes: copy,
			contentType: options.contentType,
			cacheControl: options.cacheControl,
			etag: this.#etagOf(copy),
			lastModified: this.#clock,
		})
	}

	async putManifestConditional(
		bytes: Uint8Array,
		expectedEtag: string | null,
	): Promise<ConditionalPutResult> {
		this.onBeforeManifestPut?.()
		const key = assertCatalogKey(LATEST_MANIFEST_KEY)
		const existing = this.objects.get(key)
		if (expectedEtag === null) {
			if (existing) return { ok: false, kind: 'conflict' }
		} else {
			if (!existing || existing.etag !== expectedEtag) {
				return { ok: false, kind: 'conflict' }
			}
		}
		const copy = bytes.slice()
		const etag = this.#etagOf(copy)
		this.#clock += 1_000
		this.objects.set(key, {
			bytes: copy,
			contentType: 'application/json; charset=utf-8',
			cacheControl: 'no-cache',
			etag,
			lastModified: this.#clock,
		})
		return { ok: true, etag }
	}

	async listPackages(): Promise<StoredPackageInfo[]> {
		assertCatalogKey(CATALOG_V1_PREFIX)
		const out: StoredPackageInfo[] = []
		for (const [key, entry] of this.objects) {
			if (key.startsWith(CATALOG_V1_PREFIX) && key.endsWith('.json.zst')) {
				out.push({ key, lastModified: entry.lastModified })
			}
		}
		return out
	}

	async deleteObject(rawKey: string): Promise<void> {
		const key = assertCatalogKey(rawKey)
		this.deletedKeys.push(key)
		this.objects.delete(key)
	}
}
