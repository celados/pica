import type { Polled, Submitted, Ticket } from '@celados/pica-core/provider'
import type { Model, ModelSummary } from '@celados/pica-core/types'

import { canonical } from '@celados/pica-core/canonical'
import { sha256Hex } from '@celados/pica-core/digest'
import { filesOf, isFileRef } from '@celados/pica-core/file'
import { isRecord } from '@celados/pica-core/pointer'
import { isSafePublicHttpsUrl } from '@celados/pica-core/public-url'
import { normalizeTask } from '@celados/pica-core/types'

import { extractFalDelivery } from './delivery.ts'
import { parseOpenApiSpec } from './openapi.ts'

// fal's queue, storage upload, OpenAPI catalog, request history, webhook and
// billing protocol. Pure HTTP over fetch; Web APIs only (runs in Bun, Workers
// and Convex).

export const FAL_QUEUE_BASE = 'https://queue.fal.run'
const API_BASE = 'https://api.fal.ai/v1'
const REST_BASE = 'https://rest.fal.ai'
const OPENAPI_BASE = 'https://fal.ai/api/openapi/queue/openapi.json'
const JWKS_URL = 'https://rest.fal.ai/.well-known/jwks.json'
const JWKS_TTL_MS = 24 * 60 * 60 * 1000
const JWKS_REFRESH_MIN_MS = 60_000
const TIMESTAMP_SKEW_S = 300

/** A submit that has not answered by then is `unknown`, never retried. */
export const SUBMIT_TIMEOUT_MS = 30_000
const READ_TIMEOUT_MS = 30_000
const UPLOAD_TIMEOUT_MS = 120_000
const CATALOG_TIMEOUT_MS = 10_000
const MULTIPART_THRESHOLD = 90 * 1024 * 1024
const MULTIPART_CHUNK_SIZE = 10 * 1024 * 1024
const LOOKUP_CLOCK_SKEW_MS = 60_000
const LOOKUP_PAGE_SIZE = 100
const LOOKUP_MAX_PAGES = 100
const ENDPOINT_MAX_LENGTH = 200
const ENDPOINT_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/iu
const ENDPOINT_NAMESPACES: ReadonlySet<string> = new Set(['workflows', 'comfy'])

export const FAL_DETAIL_LIMIT = 300

export type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>

export type RequestOptions = {
	fetch?: FetchLike
	signal?: AbortSignal
}

function combineSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs)
	return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/**
 * A free read, tried again when fal says there were too many: its catalog and
 * price endpoints allow only a few a second.
 */
async function readPatiently(
	url: string,
	headers: Record<string, string>,
	options: RequestOptions & {
		timeoutMs?: number
		maxWaitMs?: number
		retryTransient?: boolean
	} = {},
): Promise<Response> {
	const fetchImpl = options.fetch ?? fetch
	const timeoutMs = options.timeoutMs ?? CATALOG_TIMEOUT_MS
	const maxWaitMs = options.maxWaitMs ?? 4_000
	const retryTransient = options.retryTransient === true
	for (let wait = 500; ; wait *= 2) {
		let response: Response
		try {
			response = await fetchImpl(url, {
				headers,
				signal: combineSignal(options.signal, timeoutMs),
				redirect: 'error',
			})
		} catch (error) {
			if (!retryTransient || wait > maxWaitMs || options.signal?.aborted) {
				throw error
			}
			await new Promise((done) =>
				setTimeout(done, wait * (0.5 + Math.random())),
			)
			options.signal?.throwIfAborted()
			continue
		}
		const retryable =
			response.status === 429 ||
			(retryTransient &&
				(response.status === 502 ||
					response.status === 503 ||
					response.status === 504))
		if (!retryable || wait > maxWaitMs) return response
		const retryAfterHeader = response.headers.get('retry-after')
		const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN
		await response.text().catch(() => '')
		const delayMs =
			Number.isFinite(retryAfterSec) && retryAfterSec > 0
				? Math.min(30_000, retryAfterSec * 1000)
				: wait * (0.5 + Math.random())
		// Runs that were turned away together must not come back together.
		await new Promise((done) => setTimeout(done, delayMs))
		options.signal?.throwIfAborted()
	}
}

/** Strips the API key from any error text so secrets never enter logs or errors. */
export function sanitizeError(error: unknown, apiKey?: string): string {
	const text = error instanceof Error ? error.message : String(error)
	return apiKey && apiKey.length > 0
		? text.replaceAll(apiKey, '[REDACTED]')
		: text
}

/** What fal said to explain a refusal: its `detail` string when the body has one, else the body. */
export function detailOf(text: string): string {
	let detail = text
	try {
		const body = JSON.parse(text) as {
			detail?: unknown
			error?: { message?: unknown }
		}
		if (typeof body.detail === 'string') detail = body.detail
		else if (typeof body.error?.message === 'string')
			detail = body.error.message
	} catch {
		// Not JSON: the text is the explanation.
	}
	return detail.trim().slice(0, FAL_DETAIL_LIMIT)
}

/** Validates a bare fal endpoint path (`owner/model` or `owner/model/subpath`). */
export function isValidEndpoint(endpoint: string): boolean {
	if (
		endpoint.length === 0 ||
		endpoint.length > ENDPOINT_MAX_LENGTH ||
		endpoint.includes('..')
	)
		return false
	const segments = endpoint.split('/')
	if (segments.length < 2) return false
	for (const segment of segments) {
		if (!ENDPOINT_SEGMENT.test(segment)) return false
	}
	return true
}

/**
 * The queue app base path for status/result URLs: `owner/alias`, or
 * `workflows/owner/alias` / `comfy/owner/alias` when namespaced.
 */
export function queueBaseOf(endpoint: string): string {
	const parts = endpoint.split('/')
	if (parts.length >= 3 && ENDPOINT_NAMESPACES.has(parts[0]!)) {
		return `${parts[0]}/${parts[1]}/${parts[2]}`
	}
	return `${parts[0]}/${parts[1]}`
}

function authHeaders(key: string | undefined): Record<string, string> {
	return key ? { Authorization: `Key ${key}` } : {}
}

/**
 * Fetches a fal endpoint's raw OpenAPI document. Returns `null` when fal
 * reports no such endpoint.
 */
export async function fetchOpenApiDoc(
	endpoint: string,
	key?: string,
	options: RequestOptions = {},
): Promise<Record<string, unknown> | null> {
	if (!isValidEndpoint(endpoint)) return null
	const url = `${OPENAPI_BASE}?endpoint_id=${encodeURIComponent(endpoint)}`
	const response = await readPatiently(url, authHeaders(key), {
		...options,
		timeoutMs: 15_000,
		maxWaitMs: 8_000,
		retryTransient: true,
	})
	if (
		response.status === 400 ||
		response.status === 404 ||
		response.status === 422
	) {
		await response.text().catch(() => '')
		return null
	}
	if (!response.ok) {
		await response.text().catch(() => '')
		throw new Error(`fal openapi HTTP ${response.status}`)
	}
	const doc = (await response.json()) as unknown
	return isRecord(doc) ? doc : null
}

/**
 * Fetches a fal endpoint's OpenAPI document and extracts its native schemas
 * with `format: file` marks. Returns `null` when fal reports no such endpoint.
 */
export async function fetchSpec(
	endpoint: string,
	key?: string,
	options: RequestOptions = {},
): Promise<Model | null> {
	const doc = await fetchOpenApiDoc(endpoint, key, options)
	return doc ? parseOpenApiSpec(endpoint, doc) : null
}

// ---- Catalog search & live pricing -----------------------------------------

export async function searchModels(
	key: string | undefined,
	params: {
		query?: string
		task?: ModelSummary['task']
		limit: number
	},
	options: RequestOptions = {},
): Promise<ModelSummary[]> {
	const fetchImpl = options.fetch ?? fetch
	const url = new URL(`${API_BASE}/models`)
	url.searchParams.set('status', 'active')
	url.searchParams.set('limit', String(Math.min(50, Math.max(1, params.limit))))
	if (params.query?.trim()) url.searchParams.set('q', params.query.trim())
	if (params.task && params.task !== 'other')
		url.searchParams.set('category', params.task)

	const response = await fetchImpl(url.toString(), {
		headers: authHeaders(key),
		signal: combineSignal(options.signal, CATALOG_TIMEOUT_MS),
		redirect: 'error',
	})
	if (!response.ok) {
		await response.text().catch(() => '')
		throw new Error(`fal catalog HTTP ${response.status}`)
	}
	const body = (await response.json()) as {
		models?: {
			endpoint_id?: unknown
			metadata?: {
				display_name?: unknown
				category?: unknown
				description?: unknown
				status?: unknown
			}
		}[]
	}
	const items: ModelSummary[] = []
	for (const entry of body.models ?? []) {
		if (typeof entry.endpoint_id !== 'string') continue
		if (!isValidEndpoint(entry.endpoint_id)) continue
		const meta = entry.metadata ?? {}
		const task = normalizeTask(meta.category)
		if (params.task && task !== params.task) continue
		const description =
			typeof meta.description === 'string' && meta.description.trim()
				? meta.description.trim()
				: typeof meta.display_name === 'string' && meta.display_name.trim()
					? meta.display_name.trim()
					: entry.endpoint_id
		items.push({
			id: `fal:${entry.endpoint_id}`,
			description,
			task,
			status: meta.status === 'deprecated' ? 'deprecated' : 'active',
		})
		if (items.length >= params.limit) break
	}
	return items
}

export type ExternalPrice = {
	unitPrice: number
	unit: string
	currency: string
}

/**
 * Queries fal's live pricing API (`GET /v1/models/pricing?endpoint_id=...`).
 * Returns `null` when no price exists for the endpoint.
 */
export async function fetchPricing(
	endpoint: string,
	key: string,
	options: RequestOptions = {},
): Promise<ExternalPrice | null> {
	const url = `${API_BASE}/models/pricing?endpoint_id=${encodeURIComponent(endpoint)}`
	const response = await readPatiently(url, authHeaders(key), options)
	if (
		response.status === 400 ||
		response.status === 404 ||
		response.status === 422
	) {
		await response.text().catch(() => '')
		return null
	}
	if (!response.ok) {
		await response.text().catch(() => '')
		throw new Error(`fal pricing HTTP ${response.status}`)
	}
	const body = (await response.json()) as {
		prices?: {
			endpoint_id?: unknown
			unit_price?: unknown
			unit?: unknown
			currency?: unknown
		}[]
	}
	const prices = Array.isArray(body.prices) ? body.prices : []
	const match =
		prices.find((entry) => entry.endpoint_id === endpoint) ??
		(prices.length === 1 ? prices[0] : undefined)
	if (
		!match ||
		typeof match.unit_price !== 'number' ||
		!Number.isFinite(match.unit_price) ||
		match.unit_price < 0
	)
		return null
	return {
		unitPrice: match.unit_price,
		unit: typeof match.unit === 'string' ? match.unit : 'job',
		currency: typeof match.currency === 'string' ? match.currency : 'USD',
	}
}

export type FalCatalogEntry = {
	endpointId: string
	displayName: string
	category: string | null
	description: string
	tags: readonly string[]
	releasedAt: string | null
	updatedAt: string | null
	family: string | null
	kind: string | null
	license: string | null
	popularityRank: number
}

const CATALOG_LIST_PAGE_SIZE = 100
const CATALOG_LIST_MAX_PAGES = 200
const OPENAPI_BATCH_MAX = 10
const PRICING_BATCH_MAX = 50

function trimOrNull(value: unknown): string | null {
	return typeof value === 'string' && value.trim().length > 0
		? value.trim()
		: null
}

/**
 * Lists every active fal model across all pages (`GET /v1/models?status=active`),
 * preserving fal's default popularity rank (1-based). Free read.
 */
export async function listActiveModels(
	key: string | undefined,
	options: RequestOptions & {
		paceMs?: number
		onPage?: (info: { page: number; count: number }) => void
	} = {},
): Promise<FalCatalogEntry[]> {
	const entries: FalCatalogEntry[] = []
	const seenIds = new Set<string>()
	const seenCursors = new Set<string>()
	let cursor: string | null = null
	const paceMs = options.paceMs ?? 150

	for (let page = 1; page <= CATALOG_LIST_MAX_PAGES; page += 1) {
		const url = new URL(`${API_BASE}/models`)
		url.searchParams.set('status', 'active')
		url.searchParams.set('limit', String(CATALOG_LIST_PAGE_SIZE))
		if (cursor !== null) url.searchParams.set('cursor', cursor)

		const response = await readPatiently(url.toString(), authHeaders(key), {
			...options,
			timeoutMs: 20_000,
			maxWaitMs: 16_000,
			retryTransient: true,
		})
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			throw new Error(
				sanitizeError(
					`fal catalog list HTTP ${response.status}: ${detailOf(text)}`,
					key,
				),
			)
		}
		const body = (await response.json()) as {
			models?: unknown
			has_more?: unknown
			next_cursor?: unknown
		}
		const rawModels = Array.isArray(body.models) ? body.models : []
		for (const raw of rawModels) {
			if (!isRecord(raw) || typeof raw.endpoint_id !== 'string') continue
			const endpointId = raw.endpoint_id
			if (!isValidEndpoint(endpointId) || seenIds.has(endpointId)) continue
			seenIds.add(endpointId)

			const meta = isRecord(raw.metadata) ? raw.metadata : {}
			if (meta.status === 'deprecated') continue
			const group = isRecord(meta.group) ? meta.group : null
			const tags = Array.isArray(meta.tags)
				? meta.tags
						.filter((t): t is string => typeof t === 'string')
						.map((t) => t.trim())
						.filter(Boolean)
				: []
			const displayName = trimOrNull(meta.display_name) ?? endpointId
			const description = trimOrNull(meta.description) ?? displayName

			entries.push({
				endpointId,
				displayName,
				category: trimOrNull(meta.category),
				description,
				tags,
				releasedAt: trimOrNull(meta.date),
				updatedAt: trimOrNull(meta.updated_at),
				family: trimOrNull(group?.key),
				kind: trimOrNull(meta.kind),
				license: trimOrNull(meta.license_type),
				popularityRank: entries.length + 1,
			})
		}

		options.onPage?.({ page, count: entries.length })

		if (
			body.has_more !== true ||
			typeof body.next_cursor !== 'string' ||
			body.next_cursor.length === 0 ||
			seenCursors.has(body.next_cursor)
		) {
			break
		}
		seenCursors.add(body.next_cursor)
		cursor = body.next_cursor
		if (paceMs > 0) {
			await new Promise((done) => setTimeout(done, paceMs))
			options.signal?.throwIfAborted()
		}
	}

	return entries
}

/**
 * Fetches OpenAPI documents for up to 10 endpoints in one request via
 * `GET /v1/models?endpoint_id=...&expand=openapi-3.0`. Free read.
 */
export async function fetchOpenApiBatch(
	endpoints: readonly string[],
	key: string | undefined,
	options: RequestOptions = {},
): Promise<Map<string, Record<string, unknown>>> {
	const batch = endpoints.slice(0, OPENAPI_BATCH_MAX)
	const out = new Map<string, Record<string, unknown>>()
	if (batch.length === 0) return out

	const url = new URL(`${API_BASE}/models`)
	for (const endpoint of batch) url.searchParams.append('endpoint_id', endpoint)
	url.searchParams.set('expand', 'openapi-3.0')

	const response = await readPatiently(url.toString(), authHeaders(key), {
		...options,
		timeoutMs: 25_000,
		maxWaitMs: 16_000,
		retryTransient: true,
	})
	if (!response.ok) {
		const text = await response.text().catch(() => '')
		throw new Error(
			sanitizeError(
				`fal openapi batch HTTP ${response.status}: ${detailOf(text)}`,
				key,
			),
		)
	}
	const body = (await response.json()) as { models?: unknown }
	const rawModels = Array.isArray(body.models) ? body.models : []
	for (const raw of rawModels) {
		if (!isRecord(raw) || typeof raw.endpoint_id !== 'string') continue
		if (isRecord(raw.openapi)) {
			out.set(raw.endpoint_id, raw.openapi)
		}
	}
	return out
}

/**
 * Fetches live unit prices for up to 50 endpoints in one request via
 * `GET /v1/models/pricing?endpoint_id=...`. Free read (requires API key).
 */
export async function fetchPricingBatch(
	endpoints: readonly string[],
	key: string,
	options: RequestOptions = {},
): Promise<Map<string, ExternalPrice>> {
	const batch = endpoints.slice(0, PRICING_BATCH_MAX)
	const out = new Map<string, ExternalPrice>()
	if (batch.length === 0) return out

	const url = new URL(`${API_BASE}/models/pricing`)
	for (const endpoint of batch) url.searchParams.append('endpoint_id', endpoint)

	const response = await readPatiently(url.toString(), authHeaders(key), {
		...options,
		timeoutMs: 20_000,
		maxWaitMs: 16_000,
		retryTransient: true,
	})
	if (!response.ok) {
		const text = await response.text().catch(() => '')
		throw new Error(
			sanitizeError(
				`fal pricing batch HTTP ${response.status}: ${detailOf(text)}`,
				key,
			),
		)
	}
	const body = (await response.json()) as { prices?: unknown }
	const prices = Array.isArray(body.prices) ? body.prices : []
	for (const raw of prices) {
		if (!isRecord(raw) || typeof raw.endpoint_id !== 'string') continue
		if (
			typeof raw.unit_price !== 'number' ||
			!Number.isFinite(raw.unit_price) ||
			raw.unit_price < 0
		) {
			continue
		}
		out.set(raw.endpoint_id, {
			unitPrice: raw.unit_price,
			unit: typeof raw.unit === 'string' ? raw.unit : 'job',
			currency: typeof raw.currency === 'string' ? raw.currency : 'USD',
		})
	}
	return out
}

// ---- Temporary storage upload ----------------------------------------------

function extensionFromContentType(contentType: string): string {
	const bare = (contentType.split(';')[0] ?? '').trim().toLowerCase()
	const sub = bare.split('/')[1]
	if (!sub) return 'bin'
	const clean = sub.split('+')[0]?.replace(/[^a-z0-9]/gu, '') ?? ''
	return clean || 'bin'
}

export async function readStreamBytes(
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
	if (signal.aborted)
		throw signal.reason ?? new DOMException('Aborted', 'AbortError')
	const reader = stream.getReader()
	const chunks: Uint8Array[] = []
	let total = 0
	const onAbort = () => {
		reader.cancel(signal.reason).catch(() => {})
	}
	signal.addEventListener('abort', onAbort, { once: true })
	try {
		while (true) {
			if (signal.aborted)
				throw signal.reason ?? new DOMException('Aborted', 'AbortError')
			const result = await reader.read()
			if (result.done) break
			chunks.push(result.value)
			total += result.value.byteLength
		}
	} finally {
		signal.removeEventListener('abort', onAbort)
		reader.releaseLock()
	}
	const out = new Uint8Array(new ArrayBuffer(total))
	let offset = 0
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.byteLength
	}
	return out
}

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = ''
	const chunk = 0x8000
	for (let i = 0; i < bytes.byteLength; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
	}
	return btoa(binary)
}

function base64ToBytes(text: string): Uint8Array<ArrayBuffer> | null {
	try {
		return Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
	} catch {
		return null
	}
}

export type UploadOutcome =
	| { ok: true; url: string }
	| { ok: false; kind: 'account'; message: string }

/**
 * Uploads bytes to fal's temporary CDN (`POST /storage/upload/initiate` + `PUT`),
 * using multipart upload for files over 90 MB. Runs strictly before the submit
 * gate and honors `signal`.
 */
export async function uploadToFalStorage(
	key: string,
	args: {
		sha256: string
		contentType: string
		bytes: Uint8Array<ArrayBuffer>
	},
	options: RequestOptions = {},
): Promise<UploadOutcome> {
	const fetchImpl = options.fetch ?? fetch
	// Each part gets its own time: a large file takes longer than one timeout.
	const inTime = () => combineSignal(options.signal, UPLOAD_TIMEOUT_MS)
	const contentType = args.contentType || 'application/octet-stream'
	const fileName = `${args.sha256.slice(0, 16)}.${extensionFromContentType(contentType)}`
	const multipart = args.bytes.byteLength > MULTIPART_THRESHOLD
	const initiateUrl = `${REST_BASE}/storage/upload/${multipart ? 'initiate-multipart' : 'initiate'}?storage_type=fal-cdn-v3`

	const initRes = await fetchImpl(initiateUrl, {
		method: 'POST',
		headers: {
			Authorization: `Key ${key}`,
			'Content-Type': 'application/json',
			Accept: 'application/json',
		},
		body: JSON.stringify({
			content_type: contentType,
			file_name: fileName,
		}),
		signal: inTime(),
		redirect: 'error',
	})
	const initText = await initRes.text().catch(() => '')
	if (initRes.status === 401 || initRes.status === 403) {
		return {
			ok: false,
			kind: 'account',
			message: sanitizeError(
				detailOf(initText) || `HTTP ${initRes.status}`,
				key,
			),
		}
	}
	if (!initRes.ok) {
		throw new Error(
			sanitizeError(
				`fal upload initiate HTTP ${initRes.status}: ${detailOf(initText)}`,
				key,
			),
		)
	}
	const initBody = JSON.parse(initText) as {
		upload_url?: unknown
		file_url?: unknown
	}
	if (
		typeof initBody.upload_url !== 'string' ||
		typeof initBody.file_url !== 'string'
	) {
		throw new Error('fal upload initiate returned invalid URLs')
	}

	if (!multipart) {
		const putRes = await fetchImpl(initBody.upload_url, {
			method: 'PUT',
			headers: { 'Content-Type': contentType },
			body: args.bytes,
			signal: inTime(),
			redirect: 'error',
		})
		if (!putRes.ok) {
			const text = await putRes.text().catch(() => '')
			throw new Error(
				sanitizeError(
					`fal upload PUT HTTP ${putRes.status}: ${detailOf(text)}`,
					key,
				),
			)
		}
		return { ok: true, url: initBody.file_url }
	}

	const parsed = new URL(initBody.upload_url)
	const parts: { partNumber: number; etag: string }[] = []
	const totalParts = Math.ceil(args.bytes.byteLength / MULTIPART_CHUNK_SIZE)
	for (let i = 0; i < totalParts; i += 1) {
		const partNumber = i + 1
		const chunk = args.bytes.subarray(
			i * MULTIPART_CHUNK_SIZE,
			Math.min((i + 1) * MULTIPART_CHUNK_SIZE, args.bytes.byteLength),
		)
		const partUrl = `${parsed.origin}${parsed.pathname}/${partNumber}${parsed.search}`
		const partRes = await fetchImpl(partUrl, {
			method: 'PUT',
			body: chunk,
			signal: inTime(),
			redirect: 'error',
		})
		if (!partRes.ok) {
			const text = await partRes.text().catch(() => '')
			throw new Error(
				sanitizeError(
					`fal multipart PUT part ${partNumber} HTTP ${partRes.status}: ${detailOf(text)}`,
					key,
				),
			)
		}
		const partText = await partRes.text().catch(() => '')
		let etag: string | undefined
		try {
			const partBody = JSON.parse(partText) as { etag?: unknown }
			if (typeof partBody.etag === 'string') etag = partBody.etag
		} catch {
			// Fall back to response header.
		}
		etag ??= partRes.headers.get('etag') ?? undefined
		if (!etag)
			throw new Error(`fal multipart part ${partNumber} returned no etag`)
		parts.push({ partNumber, etag })
	}

	const completeUrl = `${parsed.origin}${parsed.pathname}/complete${parsed.search}`
	const completeRes = await fetchImpl(completeUrl, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ parts }),
		signal: inTime(),
		redirect: 'error',
	})
	if (!completeRes.ok) {
		const text = await completeRes.text().catch(() => '')
		throw new Error(
			sanitizeError(
				`fal multipart complete HTTP ${completeRes.status}: ${detailOf(text)}`,
				key,
			),
		)
	}
	return { ok: true, url: initBody.file_url }
}

// ---- Queue submit & poll ---------------------------------------------------

/** Interprets a queue POST response into core's `Submitted` union. */
export async function parseSubmitResponse(
	response: Response,
	apiKey?: string,
): Promise<Submitted> {
	const text = await response.text().catch(() => '')
	if ([401, 402, 403].includes(response.status)) {
		return {
			kind: 'account',
			message: sanitizeError(
				detailOf(text) || `HTTP ${response.status}`,
				apiKey,
			),
		}
	}
	if (response.status === 429) {
		return {
			kind: 'busy',
			message: sanitizeError(
				detailOf(text) || `HTTP ${response.status}`,
				apiKey,
			),
		}
	}
	// A 408 may come from a proxy that gave up waiting for fal, not from fal.
	if (
		response.status >= 400 &&
		response.status < 500 &&
		response.status !== 408
	) {
		return {
			kind: 'rejected',
			message: sanitizeError(
				detailOf(text) || `HTTP ${response.status}`,
				apiKey,
			),
		}
	}
	if (!response.ok) {
		return { kind: 'unknown', reason: `HTTP ${response.status}` }
	}
	try {
		const body = JSON.parse(text) as {
			request_id?: unknown
			status_url?: unknown
			response_url?: unknown
		}
		if (
			typeof body.request_id === 'string' &&
			body.request_id.length > 0 &&
			typeof body.status_url === 'string' &&
			isSafePublicHttpsUrl(body.status_url) &&
			typeof body.response_url === 'string' &&
			isSafePublicHttpsUrl(body.response_url)
		) {
			return {
				kind: 'accepted',
				ticket: {
					id: body.request_id,
					statusUrl: body.status_url,
					responseUrl: body.response_url,
				},
			}
		}
	} catch {
		// Unreadable 2xx is still an answer we cannot trust.
	}
	return { kind: 'unknown', reason: 'unreadable submit response' }
}

/** Direct queue submit helper (for callers outside the gated Provider, e.g. Cloud with webhook). */
export async function submit(
	key: string,
	endpoint: string,
	input: unknown,
	options: { webhookUrl?: string; fetch?: FetchLike } = {},
): Promise<Submitted> {
	const fetchImpl = options.fetch ?? fetch
	const url = `${FAL_QUEUE_BASE}/${endpoint}${options.webhookUrl === undefined ? '' : `?fal_webhook=${encodeURIComponent(options.webhookUrl)}`}`
	let response: Response
	try {
		response = await fetchImpl(url, {
			method: 'POST',
			headers: {
				Authorization: `Key ${key}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify(input),
			signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
			redirect: 'error',
		})
	} catch (error) {
		return { kind: 'unknown', reason: sanitizeError(error, key) }
	}
	return await parseSubmitResponse(response, key)
}

const WAITING_STATUSES: ReadonlySet<string> = new Set([
	'IN_QUEUE',
	'IN_PROGRESS',
])

/**
 * Polls a fal queue request and maps it directly to core's `Polled`:
 * - Only `IN_QUEUE` / `IN_PROGRESS` are `waiting`.
 * - Unknown statuses and read-time 401/403 key refusals are `no_answer`.
 * - Completed results unpack files via `extractFalDelivery`.
 */
export async function pollQueue(
	key: string,
	statusUrl: string,
	responseUrl: string,
	options: RequestOptions = {},
): Promise<Polled> {
	if (!key) return { kind: 'no_answer', reason: 'fal API key is missing' }
	const fetchImpl = options.fetch ?? fetch
	const signal = combineSignal(options.signal, READ_TIMEOUT_MS)
	const readHeaders = { Authorization: `Key ${key}` }

	try {
		const statusRes = await fetchImpl(statusUrl, {
			headers: readHeaders,
			signal,
			redirect: 'error',
		})
		if (!statusRes.ok) {
			const text = await statusRes.text().catch(() => '')
			const detail = detailOf(text)
			return {
				kind: 'no_answer',
				reason: sanitizeError(
					detail
						? `status HTTP ${statusRes.status}: ${detail}`
						: `status HTTP ${statusRes.status}`,
					key,
				),
			}
		}
		const statusBody = (await statusRes.json()) as { status?: unknown }
		const state = statusBody.status
		if (typeof state === 'string' && WAITING_STATUSES.has(state)) {
			return { kind: 'waiting' }
		}
		if (state !== 'COMPLETED') {
			return {
				kind: 'no_answer',
				reason: `unknown fal status: ${JSON.stringify(state)}`,
			}
		}

		const resultRes = await fetchImpl(responseUrl, {
			headers: readHeaders,
			signal,
			redirect: 'error',
		})
		const text = await resultRes.text()
		if (resultRes.ok) {
			const payload = JSON.parse(text) as unknown
			return { kind: 'done', ...extractFalDelivery(payload) }
		}
		if (
			resultRes.status === 401 ||
			resultRes.status === 403 ||
			resultRes.status === 404 ||
			resultRes.status === 408 ||
			resultRes.status === 429 ||
			resultRes.status >= 500
		) {
			const detail = detailOf(text)
			return {
				kind: 'no_answer',
				reason: sanitizeError(
					detail
						? `result HTTP ${resultRes.status}: ${detail}`
						: `result HTTP ${resultRes.status}`,
					key,
				),
			}
		}
		if (resultRes.status >= 400 && resultRes.status < 500) {
			return {
				kind: 'failed',
				message: sanitizeError(
					detailOf(text) || `HTTP ${resultRes.status}`,
					key,
				),
			}
		}
		return { kind: 'no_answer', reason: `result HTTP ${resultRes.status}` }
	} catch (error) {
		return { kind: 'no_answer', reason: sanitizeError(error, key) }
	}
}

// ---- Request history lookup (recovery) -------------------------------------

/**
 * Whether a listed request is the one in `wire`. A base64-only field is
 * `{ $file: sha256 }` there, so the listed bytes are hashed: another picture
 * with the same settings is another request.
 */
async function matchesWireInput(
	wireInput: unknown,
	remoteInput: unknown,
): Promise<boolean> {
	const inlined = new Set<string>()
	const collect = (value: unknown): void => {
		if (typeof value === 'string') inlined.add(value)
		else if (Array.isArray(value)) value.forEach(collect)
		else if (isRecord(value)) Object.values(value).forEach(collect)
	}
	const pair = (wire: unknown, remote: unknown): void => {
		if (isFileRef(wire)) collect(remote)
		else if (Array.isArray(wire) && Array.isArray(remote))
			wire.forEach((item, index) => pair(item, remote[index]))
		else if (isRecord(wire) && isRecord(remote))
			for (const key of Object.keys(wire)) pair(wire[key], remote[key])
	}
	pair(wireInput, remoteInput)
	const hashes = new Map<string, string>()
	for (const text of inlined) {
		const bytes = base64ToBytes(text)
		if (bytes) hashes.set(text, await sha256Hex(bytes))
	}
	const same = (wire: unknown, remote: unknown): boolean => {
		if (isFileRef(wire))
			return typeof remote === 'string' && hashes.get(remote) === wire.$file
		if (Array.isArray(wire))
			return (
				Array.isArray(remote) &&
				wire.length === remote.length &&
				wire.every((item, index) => same(item, remote[index]))
			)
		if (isRecord(wire))
			return (
				isRecord(remote) &&
				Object.keys(wire).length === Object.keys(remote).length &&
				Object.keys(wire).every(
					(key) => Object.hasOwn(remote, key) && same(wire[key], remote[key]),
				)
			)
		return canonical(wire) === canonical(remote)
	}
	return same(wireInput, remoteInput)
}

type ListedRequestItem = {
	request_id?: unknown
	endpoint_id?: unknown
	sent_at?: unknown
	started_at?: unknown
	status_code?: unknown
	status?: unknown
	json_input?: unknown
}

function isFailedListedRequest(item: ListedRequestItem): boolean {
	if (typeof item.status_code === 'number') {
		return item.status_code < 200 || item.status_code >= 300
	}
	if (
		item.status === 'error' ||
		item.status === 'user_error' ||
		item.status === 'failed'
	) {
		return true
	}
	return false
}

function timestampOf(item: ListedRequestItem): number {
	if (typeof item.sent_at === 'string') {
		const ts = Date.parse(item.sent_at)
		if (!Number.isNaN(ts)) return ts
	}
	if (typeof item.started_at === 'string') {
		const ts = Date.parse(item.started_at)
		if (!Number.isNaN(ts)) return ts
	}
	return Number.MAX_SAFE_INTEGER
}

/**
 * Lists matching non-failed requests via `GET /v1/models/requests/by-endpoint`
 * with `expand=payloads`, paginating through the entire window from
 * `sentAt - 60s` onward, comparing by canonical JSON, ordered oldest first.
 */
export async function lookupRequests(
	key: string,
	endpoint: string,
	wireInput: unknown,
	sentAt: Date,
	options: RequestOptions = {},
): Promise<Ticket[]> {
	if (!key) throw new Error('fal API key is missing')
	if (!isValidEndpoint(endpoint))
		throw new Error(`Invalid fal endpoint: ${endpoint}`)

	const fetchImpl = options.fetch ?? fetch
	const start = new Date(sentAt.getTime() - LOOKUP_CLOCK_SKEW_MS).toISOString()
	const usePlaceholderMatch = filesOf(wireInput).length > 0
	const expectedCanonical = usePlaceholderMatch ? null : canonical(wireInput)
	const queueBase = queueBaseOf(endpoint)

	const matched: { ts: number; id: string; ticket: Ticket }[] = []
	const seenIds = new Set<string>()
	const seenCursors = new Set<string>()
	let cursor: string | null = null

	for (let page = 0; page < LOOKUP_MAX_PAGES; page += 1) {
		const url = new URL(`${API_BASE}/models/requests/by-endpoint`)
		url.searchParams.set('endpoint_id', endpoint)
		url.searchParams.set('expand', 'payloads')
		url.searchParams.set('start', start)
		url.searchParams.set('limit', String(LOOKUP_PAGE_SIZE))
		if (cursor !== null) url.searchParams.set('cursor', cursor)

		const response = await fetchImpl(url.toString(), {
			headers: { Authorization: `Key ${key}` },
			signal: combineSignal(options.signal, READ_TIMEOUT_MS),
			redirect: 'error',
		})
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			throw new Error(
				sanitizeError(
					`fal lookup HTTP ${response.status}: ${detailOf(text)}`,
					key,
				),
			)
		}
		const body = (await response.json()) as {
			items?: unknown
			has_more?: unknown
			next_cursor?: unknown
		}
		const items = Array.isArray(body.items) ? body.items : []
		for (const raw of items) {
			if (!isRecord(raw)) continue
			const item = raw as ListedRequestItem
			if (typeof item.request_id !== 'string' || item.request_id.length === 0)
				continue
			if (seenIds.has(item.request_id)) continue
			if (isFailedListedRequest(item)) continue
			if (item.json_input === undefined || item.json_input === null) continue
			const equal = usePlaceholderMatch
				? await matchesWireInput(wireInput, item.json_input)
				: canonical(item.json_input) === expectedCanonical
			if (!equal) continue
			seenIds.add(item.request_id)
			matched.push({
				ts: timestampOf(item),
				id: item.request_id,
				ticket: {
					id: item.request_id,
					statusUrl: `${FAL_QUEUE_BASE}/${queueBase}/requests/${item.request_id}/status`,
					responseUrl: `${FAL_QUEUE_BASE}/${queueBase}/requests/${item.request_id}`,
				},
			})
		}

		if (
			body.has_more !== true ||
			typeof body.next_cursor !== 'string' ||
			body.next_cursor.length === 0 ||
			seenCursors.has(body.next_cursor)
		) {
			break
		}
		seenCursors.add(body.next_cursor)
		cursor = body.next_cursor
	}

	matched.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id))
	return matched.map((entry) => entry.ticket)
}

// ---- Billing Events --------------------------------------------------------

/** One line of fal's Billing Events, what fal billed for a request. */
export type BillingEvent = {
	requestId: string
	/** fal's `cost_estimate_nano_usd`, an integer. */
	nanoUsd: number
	unit: string | null
	quantity: number | null
}

export type BillingRead =
	/** `complete` is false when the page cap was hit before fal ran out. */
	| { kind: 'events'; events: BillingEvent[]; complete: boolean }
	| { kind: 'no_answer'; reason: string }
	| { kind: 'account'; status: number; detail: string }
	| { kind: 'rejected'; status: number; message: string }

const BILLING_PAGE_SIZE = 100
const BILLING_MAX_PAGES = 5

/** The billing events of a response body; lines it cannot read are dropped. */
export function billingEventsOf(body: unknown): BillingEvent[] {
	const rows = (body as { billing_events?: unknown } | null)?.billing_events
	if (!Array.isArray(rows)) return []
	const events: BillingEvent[] = []
	for (const row of rows as Record<string, unknown>[]) {
		if (!row || typeof row.request_id !== 'string') continue
		const nano = Number.isInteger(row.cost_estimate_nano_usd)
			? (row.cost_estimate_nano_usd as number)
			: typeof row.cost_total === 'number' && Number.isFinite(row.cost_total)
				? Math.round(row.cost_total * 1e9)
				: null
		if (nano === null || nano < 0) continue
		events.push({
			requestId: row.request_id,
			nanoUsd: nano,
			unit: typeof row.unit === 'string' ? row.unit : null,
			quantity: typeof row.quantity === 'number' ? row.quantity : null,
		})
	}
	return events
}

/**
 * What fal billed for these requests (`GET /v1/models/billing-events`, repeated
 * `request_id` parameters, at most 50).
 */
export async function billingEvents(
	key: string,
	requestIds: readonly string[],
	start: Date,
	options: RequestOptions = {},
): Promise<BillingRead> {
	const fetchImpl = options.fetch ?? fetch
	const signal = combineSignal(options.signal, READ_TIMEOUT_MS)
	const events: BillingEvent[] = []
	let cursor: string | null = null
	try {
		for (let page = 0; page < BILLING_MAX_PAGES; page += 1) {
			const url = new URL(`${API_BASE}/models/billing-events`)
			url.searchParams.set('source', 'billed')
			url.searchParams.set('start', start.toISOString())
			url.searchParams.set('limit', String(BILLING_PAGE_SIZE))
			for (const id of requestIds) url.searchParams.append('request_id', id)
			if (cursor) url.searchParams.set('cursor', cursor)
			const response = await fetchImpl(url.toString(), {
				headers: { Authorization: `Key ${key}` },
				signal,
				redirect: 'error',
			})
			if (!response.ok) {
				const text = await response.text().catch(() => '')
				if (response.status === 401 || response.status === 403) {
					return {
						kind: 'account',
						status: response.status,
						detail: sanitizeError(detailOf(text), key),
					}
				}
				return response.status >= 400 &&
					response.status < 500 &&
					response.status !== 429
					? {
							kind: 'rejected',
							status: response.status,
							message: sanitizeError(detailOf(text), key),
						}
					: { kind: 'no_answer', reason: `HTTP ${response.status}` }
			}
			const body = (await response.json()) as {
				next_cursor?: unknown
				has_more?: unknown
			}
			events.push(...billingEventsOf(body))
			if (body.has_more !== true || typeof body.next_cursor !== 'string')
				return { kind: 'events', events, complete: true }
			cursor = body.next_cursor
		}
		return { kind: 'events', events, complete: false }
	} catch (error) {
		return { kind: 'no_answer', reason: sanitizeError(error, key) }
	}
}

// ---- Webhook signature ------------------------------------------------------

let jwks: { keys: CryptoKey[]; at: number } | null = null

async function publicKeys(refresh: boolean, fetchImpl: FetchLike) {
	const age = jwks ? Date.now() - jwks.at : Infinity
	if (jwks && age < (refresh ? JWKS_REFRESH_MIN_MS : JWKS_TTL_MS))
		return jwks.keys
	const response = await fetchImpl(JWKS_URL, {
		signal: AbortSignal.timeout(READ_TIMEOUT_MS),
	})
	if (!response.ok) throw new Error(`fal JWKS HTTP ${response.status}`)
	const body = (await response.json()) as { keys?: { x?: unknown }[] }
	const keys = await Promise.all(
		(body.keys ?? []).flatMap((key) =>
			typeof key.x === 'string'
				? [
						crypto.subtle.importKey(
							'raw',
							base64UrlBytes(key.x),
							{ name: 'Ed25519' },
							false,
							['verify'],
						),
					]
				: [],
		),
	)
	jwks = { keys, at: Date.now() }
	return keys
}

function base64UrlBytes(text: string) {
	const base64 = text.replace(/-/gu, '+').replace(/_/gu, '/')
	const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4))
	return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

function hexBytes(hex: string) {
	if (!/^(?:[0-9a-f]{2})+$/iu.test(hex)) return null
	return Uint8Array.from(hex.match(/../gu)!, (pair) => parseInt(pair, 16))
}

const hex = (bytes: ArrayBuffer) =>
	[...new Uint8Array(bytes)]
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('')

/**
 * Whether a webhook delivery is fal's: Ed25519 signature over request id,
 * user id, timestamp and SHA-256 of body against fal's JWKS.
 */
export async function verifyWebhook(
	request: Pick<Request, 'headers'>,
	body: Uint8Array<ArrayBuffer>,
	now = Date.now(),
	fetchImpl: FetchLike = fetch,
): Promise<boolean> {
	const get = (name: string) => request.headers.get(`x-fal-webhook-${name}`)
	const requestId = get('request-id')
	const userId = get('user-id')
	const timestamp = get('timestamp')
	const signature = hexBytes(get('signature') ?? '')
	if (!requestId || !userId || !timestamp || !signature) return false
	if (Math.abs(now / 1000 - Number(timestamp)) > TIMESTAMP_SKEW_S) return false
	const digest = hex(await crypto.subtle.digest('SHA-256', body))
	const message = new TextEncoder().encode(
		[requestId, userId, timestamp, digest].join('\n'),
	)
	for (const refresh of [false, true]) {
		for (const key of await publicKeys(refresh, fetchImpl))
			if (await crypto.subtle.verify('Ed25519', key, signature, message))
				return true
	}
	return false
}
