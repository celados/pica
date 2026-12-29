import type {
	Delivered,
	OutputFile,
	Polled,
	Submitted,
	Ticket,
} from '@celados/pica-core/provider'
import type { Model, ModelSummary } from '@celados/pica-core/types'

import { canonical } from '@celados/pica-core/canonical'
import { filesOf, isFileRef } from '@celados/pica-core/file'
import { isRecord } from '@celados/pica-core/pointer'
import { isSafePublicHttpsUrl } from '@celados/pica-core/public-url'
import { normalizeTask } from '@celados/pica-core/types'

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
const MAX_MEDIA_WALK_DEPTH = 12
const MAX_SCHEMA_REF_DEPTH = 16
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

// ---- File field overrides & OpenAPI schema marking -------------------------

export type FileFieldOverride = {
	/** Dot-separated field path in the endpoint's input (arrays transparent). */
	path: string
	/** `'base64'` fields receive raw base64 inline rather than an uploaded URL. */
	encoding: 'url' | 'base64'
}

/**
 * Known exceptions to fal's `*_url` / `*_urls` file parameter convention,
 * verified against 360 public fal OpenAPI schemas.
 */
export const INPUT_FILE_OVERRIDES: Readonly<
	Record<string, readonly FileFieldOverride[]>
> = {
	'fal-ai/fashn/tryon/v1.6': [
		{ path: 'garment_image', encoding: 'url' },
		{ path: 'model_image', encoding: 'url' },
	],
	'fal-ai/chatterbox/text-to-speech/multilingual': [
		{ path: 'voice', encoding: 'url' },
	],
	'fal-ai/sync-lipsync/v3': [
		{ path: 'options.active_speaker_detection.face_image', encoding: 'base64' },
	],
}

export function isBase64InputField(endpoint: string, path: string): boolean {
	const overrides = INPUT_FILE_OVERRIDES[endpoint]
	if (!overrides) return false
	return overrides.some(
		(entry) => entry.path === path && entry.encoding === 'base64',
	)
}

function isOverrideInputFile(endpoint: string, path: string): boolean {
	const overrides = INPUT_FILE_OVERRIDES[endpoint]
	if (!overrides) return false
	return overrides.some((entry) => entry.path === path)
}

const URL_FIELD_NAME = /(?:^|_)(?:url|urls)$/iu
const OUTPUT_MEDIA_URL_NAME =
	/(?:^|_)(?:image|images|video|videos|audio|audios|file|files|mask|masks|pdf|pdfs|frame|frames|media|thumbnail|thumbnails|mesh|texture|audio_file|voice)_(?:url|urls)$/iu
const OUTPUT_MEDIA_DESC =
	/\b(?:image|video|audio|pdf|document|file|media|thumbnail|data uri)\b/iu

function resolveJsonPointer(
	root: Record<string, unknown>,
	ref: string,
): unknown {
	if (!ref.startsWith('#/')) return undefined
	const parts = ref
		.slice(2)
		.split('/')
		.map((part) => part.replace(/~1/gu, '/').replace(/~0/gu, '~'))
	let current: unknown = root
	for (const part of parts) {
		if (!current || typeof current !== 'object' || Array.isArray(current))
			return undefined
		current = (current as Record<string, unknown>)[part]
	}
	return current
}

/**
 * Resolves local `#/...` `$ref` pointers inside a fal OpenAPI schema into a
 * self-contained JSON Schema object. Also flattens single-entry `allOf`
 * wrappers that Pydantic emits for enum fields with defaults.
 */
function resolveSchemaRefs(
	node: unknown,
	root: Record<string, unknown>,
	seen: ReadonlySet<string> = new Set(),
	depth = 0,
): unknown {
	if (depth > MAX_SCHEMA_REF_DEPTH || !node || typeof node !== 'object')
		return node
	if (Array.isArray(node))
		return node.map((item) => resolveSchemaRefs(item, root, seen, depth + 1))

	const record = node as Record<string, unknown>
	if (typeof record.$ref === 'string') {
		const ref = record.$ref
		const { $ref: _ignored, ...siblings } = record
		const resolvedSiblings = Object.fromEntries(
			Object.entries(siblings).map(([k, val]) => [
				k,
				resolveSchemaRefs(val, root, seen, depth + 1),
			]),
		)
		if (seen.has(ref)) return { type: 'object', ...resolvedSiblings }
		const target = resolveJsonPointer(root, ref)
		if (!target || typeof target !== 'object')
			return { type: 'object', ...resolvedSiblings }
		const nextSeen = new Set(seen)
		nextSeen.add(ref)
		const resolvedTarget = resolveSchemaRefs(target, root, nextSeen, depth + 1)
		if (isRecord(resolvedTarget)) {
			return { ...resolvedTarget, ...resolvedSiblings }
		}
		return resolvedTarget
	}

	const out: Record<string, unknown> = {}
	for (const [k, val] of Object.entries(record)) {
		out[k] = resolveSchemaRefs(val, root, seen, depth + 1)
	}
	if (
		Array.isArray(out.allOf) &&
		out.allOf.length === 1 &&
		isRecord(out.allOf[0])
	) {
		const { allOf, ...rest } = out
		return { ...allOf[0], ...rest }
	}
	return out
}

function markInputFileSchema(
	node: unknown,
	endpoint: string,
	name: string,
	path: string,
	depth = 0,
): unknown {
	if (depth > MAX_SCHEMA_REF_DEPTH || !isRecord(node)) return node
	const isFileName =
		URL_FIELD_NAME.test(name) || isOverrideInputFile(endpoint, path)
	if (
		isFileName &&
		node.type === 'string' &&
		node.enum === undefined &&
		node.const === undefined
	) {
		return { ...node, format: 'file' }
	}
	const out: Record<string, unknown> = { ...node }
	if (Array.isArray(out.anyOf))
		out.anyOf = out.anyOf.map((v) =>
			markInputFileSchema(v, endpoint, name, path, depth + 1),
		)
	if (Array.isArray(out.oneOf))
		out.oneOf = out.oneOf.map((v) =>
			markInputFileSchema(v, endpoint, name, path, depth + 1),
		)
	if (Array.isArray(out.allOf))
		out.allOf = out.allOf.map((v) =>
			markInputFileSchema(v, endpoint, name, path, depth + 1),
		)
	if (isRecord(out.items))
		out.items = markInputFileSchema(out.items, endpoint, name, path, depth + 1)
	if (isRecord(out.properties)) {
		out.properties = Object.fromEntries(
			Object.entries(out.properties).map(([key, child]) => [
				key,
				markInputFileSchema(
					child,
					endpoint,
					key,
					path ? `${path}.${key}` : key,
					depth + 1,
				),
			]),
		)
	}
	return out
}

function isOutputFileObjectSchema(node: Record<string, unknown>): boolean {
	if (!isRecord(node.properties)) return false
	const urlProp = node.properties.url
	if (!isRecord(urlProp)) return false
	if (urlProp.type === 'string') return true
	if (
		Array.isArray(urlProp.anyOf) &&
		urlProp.anyOf.some((v) => isRecord(v) && v.type === 'string')
	)
		return true
	return false
}

function hasOutputUrlMediaEvidence(
	node: Record<string, unknown>,
	name: string,
): boolean {
	if (!URL_FIELD_NAME.test(name)) return false
	if (OUTPUT_MEDIA_URL_NAME.test(name)) return true
	if (
		typeof node.description === 'string' &&
		OUTPUT_MEDIA_DESC.test(node.description)
	)
		return true
	if (
		Array.isArray(node.examples) &&
		node.examples.some(
			(ex) =>
				typeof ex === 'string' &&
				(ex.startsWith('data:') || hasFileExtension(ex)),
		)
	)
		return true
	return false
}

function markOutputFileSchema(node: unknown, name: string, depth = 0): unknown {
	if (depth > MAX_SCHEMA_REF_DEPTH || !isRecord(node)) return node
	if (isOutputFileObjectSchema(node)) {
		return { ...node, format: 'file' }
	}
	if (
		node.type === 'string' &&
		node.enum === undefined &&
		node.const === undefined &&
		hasOutputUrlMediaEvidence(node, name)
	) {
		return { ...node, format: 'file' }
	}
	const out: Record<string, unknown> = { ...node }
	if (Array.isArray(out.anyOf))
		out.anyOf = out.anyOf.map((v) => markOutputFileSchema(v, name, depth + 1))
	if (Array.isArray(out.oneOf))
		out.oneOf = out.oneOf.map((v) => markOutputFileSchema(v, name, depth + 1))
	if (Array.isArray(out.allOf))
		out.allOf = out.allOf.map((v) => markOutputFileSchema(v, name, depth + 1))
	if (isRecord(out.items))
		out.items = markOutputFileSchema(out.items, name, depth + 1)
	if (isRecord(out.properties)) {
		out.properties = Object.fromEntries(
			Object.entries(out.properties).map(([key, child]) => [
				key,
				markOutputFileSchema(child, key, depth + 1),
			]),
		)
	}
	return out
}

/**
 * Extracts a `Model` with native schemas (and `format: 'file'` markers) from a
 * fal OpenAPI document. Pure function; testable offline against schema fixtures.
 */
export function parseOpenApiSpec(
	endpoint: string,
	doc: Record<string, unknown>,
): Model | null {
	const paths = isRecord(doc.paths) ? doc.paths : {}

	const extractPostSchema = (pathItem: unknown): unknown => {
		const post = isRecord(pathItem) ? pathItem.post : undefined
		const body = isRecord(post) ? post.requestBody : undefined
		const content = isRecord(body) ? body.content : undefined
		const appJson = isRecord(content) ? content['application/json'] : undefined
		return isRecord(appJson) ? appJson.schema : undefined
	}

	let rawInput = extractPostSchema(paths[`/${endpoint}`])
	if (!rawInput) {
		for (const pathItem of Object.values(paths)) {
			const candidate = extractPostSchema(pathItem)
			if (candidate) {
				rawInput = candidate
				break
			}
		}
	}
	if (!isRecord(rawInput)) return null

	const resolvedInput = resolveSchemaRefs(rawInput, doc)
	if (!isRecord(resolvedInput)) return null
	const inputSchema = markInputFileSchema(
		resolvedInput,
		endpoint,
		'',
		'',
	) as Record<string, unknown>

	const extractResultSchema = (pathItem: unknown): unknown => {
		const get = isRecord(pathItem) ? pathItem.get : undefined
		const responses = isRecord(get) ? get.responses : undefined
		const ok = isRecord(responses) ? responses['200'] : undefined
		const content = isRecord(ok) ? ok.content : undefined
		const appJson = isRecord(content) ? content['application/json'] : undefined
		return isRecord(appJson) ? appJson.schema : undefined
	}

	const resultPath =
		paths[`/${endpoint}/requests/{request_id}`] ??
		Object.entries(paths).find(
			([path, item]) =>
				path.endsWith('/requests/{request_id}') && extractResultSchema(item),
		)?.[1]
	const rawResult = extractResultSchema(resultPath)
	const resolvedResult = isRecord(rawResult)
		? resolveSchemaRefs(rawResult, doc)
		: null
	const outputSchema = isRecord(resolvedResult)
		? (markOutputFileSchema(resolvedResult, '') as Record<string, unknown>)
		: undefined

	const info = isRecord(doc.info) ? doc.info : {}
	const meta = isRecord(info['x-fal-metadata']) ? info['x-fal-metadata'] : {}
	const description =
		typeof meta.about === 'string' && meta.about.trim()
			? meta.about.trim()
			: typeof info.description === 'string' && info.description.trim()
				? info.description.trim()
				: endpoint

	return {
		id: `fal:${endpoint}`,
		description,
		task: normalizeTask(meta.category),
		status: 'active',
		tier: 'external',
		inputSchema,
		...(outputSchema ? { outputSchema } : {}),
	}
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
	if (!isValidEndpoint(endpoint)) return null
	const fetchImpl = options.fetch ?? fetch
	const url = `${OPENAPI_BASE}?endpoint_id=${encodeURIComponent(endpoint)}`
	const response = await fetchImpl(url, {
		headers: authHeaders(key),
		signal: combineSignal(options.signal, CATALOG_TIMEOUT_MS),
		redirect: 'error',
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
	return isRecord(doc) ? parseOpenApiSpec(endpoint, doc) : null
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
			tier: 'external',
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
	const fetchImpl = options.fetch ?? fetch
	const url = `${API_BASE}/models/pricing?endpoint_id=${encodeURIComponent(endpoint)}`
	const response = await fetchImpl(url, {
		headers: authHeaders(key),
		signal: combineSignal(options.signal, CATALOG_TIMEOUT_MS),
		redirect: 'error',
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
	const signal = combineSignal(options.signal, UPLOAD_TIMEOUT_MS)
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
		signal,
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
			signal,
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
			signal,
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
		signal,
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
	if (response.status === 401 || response.status === 403) {
		return {
			kind: 'account',
			message: sanitizeError(
				detailOf(text) || `HTTP ${response.status}`,
				apiKey,
			),
		}
	}
	if (response.status === 408 || response.status === 429) {
		return {
			kind: 'busy',
			message: sanitizeError(
				detailOf(text) || `HTTP ${response.status}`,
				apiKey,
			),
		}
	}
	if (response.status >= 400 && response.status < 500) {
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

/** fal's keys that name media in a result: any `{ url }` under them is a file. */
const KNOWN_MEDIA_KEYS: ReadonlySet<string> = new Set([
	'images',
	'image',
	'videos',
	'video',
	'audios',
	'audio',
	'audio_file',
	'audio_files',
	'files',
	'file',
	'output',
	'outputs',
	'layers',
	'last_frame',
	'mask',
	'masks',
	'mesh',
	'model_mesh',
	'texture',
	'thumbnail',
])

/** fal's request metadata, dropped from the top level of delivered results. */
const IGNORED_METADATA_KEYS: ReadonlySet<string> = new Set([
	'metadata',
	'timings',
	'logs',
	'metrics',
	'request',
	'debug',
])

/** Extensions that clearly name web pages rather than downloadable artifacts. */
const WEBPAGE_EXTENSIONS: ReadonlySet<string> = new Set([
	'.html',
	'.htm',
	'.php',
	'.asp',
	'.aspx',
	'.jsp',
])

const FILE_EXT_PATTERN = /\.[a-z0-9]{1,12}$/iu
const MIME_PATTERN = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu

function hasFileExtension(url: string): boolean {
	try {
		const path = new URL(url).pathname.toLowerCase()
		const lastSegment = path.slice(path.lastIndexOf('/') + 1)
		const match = FILE_EXT_PATTERN.exec(lastSegment)
		if (!match) return false
		return !WEBPAGE_EXTENSIONS.has(match[0])
	} catch {
		return false
	}
}

/** Parses a `data:` URI (base64 or URL-encoded) into raw bytes and optional contentType. */
export function parseDataUri(
	value: string,
): { contentType?: string; bytes: Uint8Array } | null {
	if (!value.startsWith('data:')) return null
	const comma = value.indexOf(',')
	if (comma < 0) return null
	const header = value.slice(5, comma)
	const payload = value.slice(comma + 1)
	const parts = header.split(';').filter((part) => part.length > 0)
	const isBase64 =
		parts.length > 0 && parts[parts.length - 1]!.toLowerCase() === 'base64'
	const metaParts = isBase64 ? parts.slice(0, -1) : parts
	const first = metaParts[0]?.trim().toLowerCase()
	const contentType = first && MIME_PATTERN.test(first) ? first : undefined

	try {
		if (isBase64) {
			const clean = payload.replace(/\s+/gu, '')
			const binary = atob(clean)
			const bytes = new Uint8Array(binary.length)
			for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
			return contentType ? { contentType, bytes } : { bytes }
		}
		const bytes = new TextEncoder().encode(decodeURIComponent(payload))
		return contentType ? { contentType, bytes } : { bytes }
	} catch {
		return null
	}
}

function extractFileObject(
	raw: Record<string, unknown>,
	trusted: boolean,
): OutputFile | null {
	if (typeof raw.url !== 'string') return null
	const url = raw.url
	const contentTypeRaw =
		typeof raw.content_type === 'string' && raw.content_type.trim().length > 0
			? raw.content_type.trim()
			: undefined

	const extraEntries = Object.entries(raw).filter(
		([k]) => k !== 'url' && k !== 'content_type',
	)
	const extra =
		extraEntries.length > 0 ? Object.fromEntries(extraEntries) : undefined

	if (url.startsWith('data:')) {
		const parsed = parseDataUri(url)
		if (!parsed) return null
		const contentType = contentTypeRaw ?? parsed.contentType
		return {
			bytes: parsed.bytes,
			...(contentType ? { contentType } : {}),
			...(extra ? { extra } : {}),
		}
	}

	if (!isSafePublicHttpsUrl(url)) return null

	const hasFileMetadata =
		(contentTypeRaw !== undefined &&
			MIME_PATTERN.test(contentTypeRaw.split(';')[0]?.trim() ?? '')) ||
		typeof raw.file_size === 'number' ||
		typeof raw.file_name === 'string'

	if (!trusted && !hasFileMetadata && !hasFileExtension(url)) return null

	return {
		url,
		...(contentTypeRaw ? { contentType: contentTypeRaw } : {}),
		...(extra ? { extra } : {}),
	}
}

/**
 * Splits a fal result payload into core's `Delivered` shape:
 * - Drops top-level request metadata (`logs`, `timings`, `metadata`, `metrics`, `request`, `debug`).
 * - Replaces every file object (no MIME allowlist: SVG etc. accepted), `data:` URI,
 *   and media-evidenced `*_url` string with `{ $output: n }` and puts its descriptor
 *   in `files[n]` with any extra vendor fields preserved in `extra`.
 */
export function extractFalDelivery(payload: unknown): Delivered {
	const files: OutputFile[] = []
	const pushFile = (file: OutputFile) => {
		const index = files.length
		files.push(file)
		return { $output: index }
	}

	const walk = (
		value: unknown,
		depth: number,
		key: string,
		trusted: boolean,
	): unknown => {
		if (depth > MAX_MEDIA_WALK_DEPTH) return value
		if (typeof value === 'string') {
			if (value.startsWith('data:')) {
				const parsed = parseDataUri(value)
				if (parsed) {
					return pushFile({
						bytes: parsed.bytes,
						...(parsed.contentType ? { contentType: parsed.contentType } : {}),
					})
				}
			}
			if (
				URL_FIELD_NAME.test(key) &&
				isSafePublicHttpsUrl(value) &&
				hasFileExtension(value)
			) {
				return pushFile({ url: value })
			}
			return value
		}
		if (!value || typeof value !== 'object') return value
		if (Array.isArray(value)) {
			return value.map((item) => walk(item, depth + 1, key, trusted))
		}
		const record = value as Record<string, unknown>
		const file = extractFileObject(record, trusted)
		if (file) return pushFile(file)
		return Object.fromEntries(
			Object.entries(record).map(([childKey, child]) => [
				childKey,
				IGNORED_METADATA_KEYS.has(childKey)
					? child
					: walk(child, depth + 1, childKey, KNOWN_MEDIA_KEYS.has(childKey)),
			]),
		)
	}

	const data = !isRecord(payload)
		? walk(payload, 0, '', false)
		: Object.fromEntries(
				Object.entries(payload).flatMap(([key, child]) =>
					IGNORED_METADATA_KEYS.has(key)
						? []
						: [[key, walk(child, 1, key, KNOWN_MEDIA_KEYS.has(key))]],
				),
			)

	const providerUsage =
		isRecord(payload) &&
		typeof payload.duration === 'number' &&
		Number.isFinite(payload.duration)
			? { duration: payload.duration }
			: undefined

	return {
		data,
		files,
		...(providerUsage ? { providerUsage } : {}),
	}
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
 * Compares `wireInput` against a remote `json_input` from fal's request history.
 * Normal fields match by exact canonical JSON; `{ $file: sha256 }` placeholders
 * (used in `wire` for base64-only fields so bytes never enter `wire`) match any
 * non-empty string at the same path.
 */
function matchesWireInput(wireInput: unknown, remoteInput: unknown): boolean {
	if (isFileRef(wireInput)) {
		return typeof remoteInput === 'string' && remoteInput.length > 0
	}
	if (Array.isArray(wireInput)) {
		if (!Array.isArray(remoteInput) || wireInput.length !== remoteInput.length)
			return false
		return wireInput.every((item, index) =>
			matchesWireInput(item, remoteInput[index]),
		)
	}
	if (isRecord(wireInput)) {
		if (!isRecord(remoteInput)) return false
		const wireKeys = Object.keys(wireInput).sort()
		const remoteKeys = Object.keys(remoteInput).sort()
		if (
			wireKeys.length !== remoteKeys.length ||
			wireKeys.some((k, i) => k !== remoteKeys[i])
		)
			return false
		return wireKeys.every((k) => matchesWireInput(wireInput[k], remoteInput[k]))
	}
	return canonical(wireInput) === canonical(remoteInput)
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
	const signal = combineSignal(options.signal, READ_TIMEOUT_MS)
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
			signal,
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
				? matchesWireInput(wireInput, item.json_input)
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
