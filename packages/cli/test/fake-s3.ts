// In-process S3/R2 fake with real AWS SigV4 presigned-URL verification, atomic
// PUTs, AbortSignal support, and fault injection — zero network required.
import { createHash, createHmac } from 'node:crypto'

import type { FetchLike } from '../src/files/r2.ts'

type StoredObject = {
	bytes: Uint8Array
	contentType: string
}

type FakeS3Options = {
	bucket: string
	accessKeyId: string
	secretAccessKey: string
	/** Optional hook called right before a PUT commits (to test mid-PUT abort). */
	onBeforePutCommit?: (key: string, signal?: AbortSignal) => Promise<void>
}

const hmac = (key: string | Buffer, data: string) =>
	createHmac('sha256', key).update(data).digest()

const sha256Hex = (data: string) =>
	createHash('sha256').update(data).digest('hex')

const s3Error = (status: number, code: string, message: string) =>
	new Response(
		`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`,
		{ status, headers: { 'content-type': 'application/xml' } },
	)

function verifySigV4(
	method: string,
	url: URL,
	expectedAccessKey: string,
	expectedSecretKey: string,
): { ok: true } | { ok: false; code: string; message: string } {
	const algo = url.searchParams.get('X-Amz-Algorithm')
	const cred = url.searchParams.get('X-Amz-Credential')
	const amzDate = url.searchParams.get('X-Amz-Date')
	const expires = url.searchParams.get('X-Amz-Expires')
	const sig = url.searchParams.get('X-Amz-Signature')
	const signedHeaders = url.searchParams.get('X-Amz-SignedHeaders')
	if (
		algo !== 'AWS4-HMAC-SHA256' ||
		!cred ||
		!amzDate ||
		!expires ||
		!sig ||
		!signedHeaders
	) {
		return {
			ok: false,
			code: 'AccessDenied',
			message: 'Missing SigV4 presigned query parameters.',
		}
	}
	const parts = cred.split('/')
	if (parts.length !== 5) {
		return {
			ok: false,
			code: 'AuthorizationHeaderMalformed',
			message: 'Malformed credential scope.',
		}
	}
	const [ak, date, region, service, term] = parts as [
		string,
		string,
		string,
		string,
		string,
	]
	if (ak !== expectedAccessKey) {
		return {
			ok: false,
			code: 'InvalidAccessKeyId',
			message: 'The AWS Access Key Id you provided does not exist.',
		}
	}
	const params = [...url.searchParams.entries()]
		.filter(([key]) => key !== 'X-Amz-Signature')
		.sort(([a, av], [b, bv]) =>
			a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
		)
		.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
		.join('&')
	const canonicalHeaders = `host:${url.host}\n`
	const canonicalRequest = [
		method,
		url.pathname,
		params,
		canonicalHeaders,
		signedHeaders,
		'UNSIGNED-PAYLOAD',
	].join('\n')
	const scope = [date, region, service, term].join('/')
	const stringToSign = [
		'AWS4-HMAC-SHA256',
		amzDate,
		scope,
		sha256Hex(canonicalRequest),
	].join('\n')
	const kDate = hmac(`AWS4${expectedSecretKey}`, date)
	const kRegion = hmac(kDate, region)
	const kService = hmac(kRegion, service)
	const kSigning = hmac(kService, term)
	const expected = createHmac('sha256', kSigning)
		.update(stringToSign)
		.digest('hex')
	if (expected !== sig) {
		return {
			ok: false,
			code: 'SignatureDoesNotMatch',
			message: 'The request signature we calculated does not match.',
		}
	}
	return { ok: true }
}

async function readBody(
	body: RequestInit['body'],
	signal?: AbortSignal,
): Promise<Uint8Array> {
	signal?.throwIfAborted()
	if (body === null || body === undefined) return new Uint8Array(0)
	if (typeof body === 'string') return new TextEncoder().encode(body)
	if (body instanceof Uint8Array) return new Uint8Array(body)
	if (ArrayBuffer.isView(body))
		return new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice()
	if (body instanceof ArrayBuffer) return new Uint8Array(body).slice()
	if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer())
	if (body instanceof ReadableStream) {
		const reader = body.getReader()
		const chunks: Uint8Array[] = []
		let total = 0
		try {
			for (;;) {
				signal?.throwIfAborted()
				const next = await reader.read()
				if (next.done) break
				const chunk =
					next.value instanceof Uint8Array
						? next.value
						: new Uint8Array(next.value)
				chunks.push(chunk)
				total += chunk.byteLength
			}
		} finally {
			reader.releaseLock()
		}
		const out = new Uint8Array(total)
		let offset = 0
		for (const chunk of chunks) {
			out.set(chunk, offset)
			offset += chunk.byteLength
		}
		return out
	}
	throw new Error('Unsupported FakeS3 request body')
}

export class FakeS3 {
	readonly objects = new Map<string, StoredObject>()
	readonly puts: string[] = []
	readonly gets: string[] = []
	readonly deletes: string[] = []
	/** When true, every request fails with HTTP 503. */
	down = false
	/** While set, a request is never answered. */
	hung = false
	readonly #bucket: string
	readonly #accessKeyId: string
	readonly #secretAccessKey: string
	readonly #onBeforePutCommit?: (
		key: string,
		signal?: AbortSignal,
	) => Promise<void>

	constructor(options: FakeS3Options) {
		this.#bucket = options.bucket
		this.#accessKeyId = options.accessKeyId
		this.#secretAccessKey = options.secretAccessKey
		this.#onBeforePutCommit = options.onBeforePutCommit
	}

	/** In-process `FetchLike` for unit and contract tests (zero network). */
	readonly fetch: FetchLike = async (input, init) => {
		const rawUrl =
			typeof input === 'string'
				? input
				: input instanceof URL
					? input.toString()
					: input.url
		const method = (
			init?.method ?? (input instanceof Request ? input.method : 'GET')
		).toUpperCase()
		const signal =
			init?.signal ?? (input instanceof Request ? input.signal : undefined)
		const headers = new Headers(
			init?.headers ?? (input instanceof Request ? input.headers : undefined),
		)
		const body =
			init?.body !== undefined
				? init.body
				: input instanceof Request
					? input.body
					: undefined
		return await this.#dispatch({
			method,
			url: new URL(rawUrl),
			headers,
			body,
			signal: signal ?? undefined,
		})
	}

	/** Handles an HTTP Request forwarded from `FakeFal` via `fal-preload.ts`. */
	async handle(
		request: Request,
		originalHost: string,
		originalPathname: string,
	): Promise<Response> {
		const incoming = new URL(request.url)
		const reconstructed = new URL(
			`https://${originalHost}${originalPathname}${incoming.search}`,
		)
		const body =
			request.method === 'PUT'
				? new Uint8Array(await request.arrayBuffer())
				: undefined
		return await this.#dispatch({
			method: request.method.toUpperCase(),
			url: reconstructed,
			headers: request.headers,
			body,
			signal: request.signal,
		})
	}

	async #dispatch(args: {
		method: string
		url: URL
		headers: Headers
		body: RequestInit['body']
		signal?: AbortSignal
	}): Promise<Response> {
		const { method, url, headers, body, signal } = args
		signal?.throwIfAborted()
		if (this.hung) return await new Promise<Response>(() => {})
		if (this.down) {
			return s3Error(503, 'ServiceUnavailable', 'FakeS3 is down.')
		}

		const verified = verifySigV4(
			method,
			url,
			this.#accessKeyId,
			this.#secretAccessKey,
		)
		if (!verified.ok) {
			return s3Error(403, verified.code, verified.message)
		}

		const trimmed = url.pathname.replace(/^\/+/u, '')
		const slash = trimmed.indexOf('/')
		const bucket = slash === -1 ? trimmed : trimmed.slice(0, slash)
		const key = slash === -1 ? '' : decodeURIComponent(trimmed.slice(slash + 1))

		if (bucket !== this.#bucket) {
			return s3Error(404, 'NoSuchBucket', `Bucket ${bucket} does not exist.`)
		}
		if (!key) {
			return s3Error(400, 'InvalidArgument', 'Missing object key.')
		}

		switch (method) {
			case 'HEAD': {
				const found = this.objects.get(key)
				if (!found) return new Response(null, { status: 404 })
				return new Response(null, {
					status: 200,
					headers: {
						'content-type': found.contentType,
						'content-length': String(found.bytes.byteLength),
					},
				})
			}
			case 'GET': {
				this.gets.push(key)
				const found = this.objects.get(key)
				if (!found) return s3Error(404, 'NoSuchKey', `No such key: ${key}`)
				const copy = found.bytes.slice()
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(copy)
						controller.close()
					},
				})
				return new Response(stream, {
					status: 200,
					headers: {
						'content-type': found.contentType,
						'content-length': String(copy.byteLength),
					},
				})
			}
			case 'PUT': {
				const bytes = await readBody(body, signal)
				if (this.#onBeforePutCommit) {
					await this.#onBeforePutCommit(key, signal)
				}
				signal?.throwIfAborted()
				const contentType =
					headers.get('content-type') ?? 'application/octet-stream'
				this.objects.set(key, { bytes, contentType })
				this.puts.push(key)
				return new Response(null, { status: 200, headers: { etag: '"ok"' } })
			}
			case 'DELETE': {
				this.deletes.push(key)
				this.objects.delete(key)
				return new Response(null, { status: 204 })
			}
			default:
				return s3Error(405, 'MethodNotAllowed', `Unsupported method ${method}`)
		}
	}
}
