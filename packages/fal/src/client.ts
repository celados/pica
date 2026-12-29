import type { Model, ModelSummary } from '@celados/pica-core/types'

import { isExternalModelId, normalizeTask } from '@celados/pica-core/catalog'
import { isUploadType } from '@celados/pica-core/media-type'
import { isSafePublicHttpsUrl } from '@celados/pica-core/public-url'

// fal's queue API, webhook, catalog and billing events. Pure HTTP over fetch;
// no state here. Runs in Bun, Workers and Convex.
//
// - Submit: POST queue.fal.run/<endpoint>?fal_webhook=<url>. fal declares no
//   idempotency key, so a submit is never repeated: a lost answer is
//   `unknown`, resolved by the webhook (our query parameters arrive byte for
//   byte) or failed at its bound.
// - Webhook: Ed25519 over `request_id \n user_id \n timestamp \n
//   hex(sha256(body))`, against any key of fal's JWKS; a timestamp more than
//   300 s away is refused. fal retries a non-2xx answer until the result
//   expires and treats a 3xx as final.

const QUEUE = 'https://queue.fal.run'
const API_BASE = 'https://api.fal.ai/v1'
const OPENAPI_BASE = 'https://fal.ai/api/openapi/queue/openapi.json'
const JWKS_URL = 'https://rest.fal.ai/.well-known/jwks.json'
const JWKS_TTL_MS = 24 * 60 * 60 * 1000
const JWKS_REFRESH_MIN_MS = 60_000
const TIMESTAMP_SKEW_S = 300
/** A submit that has not answered by then is `unknown`, never retried. */
const SUBMIT_TIMEOUT_MS = 30_000
const READ_TIMEOUT_MS = 30_000
const CATALOG_TIMEOUT_MS = 10_000
const SPEC_CACHE_TTL_MS = 5 * 60_000
const SPEC_CACHE_MAX_ENTRIES = 100
const MAX_MEDIA_WALK_DEPTH = 10
const MAX_SCHEMA_REF_DEPTH = 16

/**
 * fal refuses our account or key (401, 403; status 0 when no key is set):
 * every request fails until an operator acts, so it is an alert, never a
 * retry. `detail` is fal's own explanation, e.g. `User is locked. Reason:
 * Exhausted balance.`, clipped.
 */
export type AccountRefused = {
	kind: 'account_refused'
	status: number
	detail: string
}

const ACCOUNT_STATUSES: readonly number[] = [401, 403]
export const FAL_DETAIL_LIMIT = 300

/** What fal said to explain a refusal: its `detail` string when the body has one, else the body. */
export function detailOf(text: string): string {
	let detail = text
	try {
		const body = JSON.parse(text) as { detail?: unknown }
		if (typeof body.detail === 'string') detail = body.detail
	} catch {
		// Not JSON: the text is the explanation.
	}
	return detail.trim().slice(0, FAL_DETAIL_LIMIT)
}

/** The refusal an answer is, when fal turned our account or key down. */
export const accountRefusal = (
	status: number,
	text: string,
): AccountRefused | null =>
	ACCOUNT_STATUSES.includes(status)
		? { kind: 'account_refused', status, detail: detailOf(text) }
		: null

export type Submitted =
	| {
			kind: 'accepted'
			requestId: string
			statusUrl: string
			responseUrl: string
	  }
	/** fal answered and refused it: nothing runs, nothing is billed. */
	| { kind: 'rejected'; status: number; message: string }
	/** fal is busy (408, 429): nothing runs, and trying again later may work. */
	| { kind: 'unavailable'; status: number }
	/** fal refused our account or key: nothing runs. */
	| AccountRefused
	/** No answer we can trust: the request may be running. */
	| { kind: 'unknown'; reason: string }

const headers = (key: string) => ({
	Authorization: `Key ${key}`,
	'Content-Type': 'application/json',
})

export async function submit(
	key: string,
	endpoint: string,
	input: unknown,
	/** Absent: the caller polls. */
	webhookUrl?: string,
): Promise<Submitted> {
	const url = `${QUEUE}/${endpoint}${webhookUrl === undefined ? '' : `?fal_webhook=${encodeURIComponent(webhookUrl)}`}`
	let response: Response
	try {
		response = await fetch(url, {
			method: 'POST',
			headers: headers(key),
			body: JSON.stringify(input),
			signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
			redirect: 'error',
		})
	} catch (error) {
		return { kind: 'unknown', reason: String(error) }
	}
	const text = await response.text().catch(() => '')
	const refused = accountRefusal(response.status, text)
	if (refused) return refused
	if ([408, 429].includes(response.status))
		return { kind: 'unavailable', status: response.status }
	if (response.status >= 400 && response.status < 500)
		return {
			kind: 'rejected',
			status: response.status,
			message: text.slice(0, 500),
		}
	if (!response.ok)
		return { kind: 'unknown', reason: `HTTP ${response.status}` }
	try {
		const body = JSON.parse(text) as {
			request_id?: unknown
			status_url?: unknown
			response_url?: unknown
		}
		if (
			typeof body.request_id === 'string' &&
			typeof body.status_url === 'string' &&
			typeof body.response_url === 'string'
		)
			return {
				kind: 'accepted',
				requestId: body.request_id,
				statusUrl: body.status_url,
				responseUrl: body.response_url,
			}
	} catch {
		// An unreadable 2xx is still an answer we cannot trust.
	}
	return { kind: 'unknown', reason: 'unreadable submit response' }
}

/** What a status or result read says about a request. */
export type Polled =
	| { kind: 'waiting' }
	| { kind: 'result'; result: FalResult }
	/** fal turned our account or key down: asking again fails until an operator acts. */
	| AccountRefused
	/** The read itself failed (network, 5xx): ask again later. */
	| { kind: 'no_answer'; reason: string }

/** A finished request, the webhook's `status` and `payload` in one shape. */
export type FalResult =
	| { ok: true; payload: unknown }
	| { ok: false; error: string; payload: unknown }

async function read(key: string, url: string) {
	return await fetch(url, {
		headers: { Authorization: `Key ${key}` },
		signal: AbortSignal.timeout(READ_TIMEOUT_MS),
		redirect: 'error',
	})
}

/** The request's state, and its result once it has one. */
export async function poll(
	key: string,
	statusUrl: string,
	responseUrl: string,
): Promise<Polled> {
	try {
		const status = await read(key, statusUrl)
		if (!status.ok) {
			const refused = accountRefusal(
				status.status,
				await status.text().catch(() => ''),
			)
			return (
				refused ?? { kind: 'no_answer', reason: `status HTTP ${status.status}` }
			)
		}
		const state = ((await status.json()) as { status?: unknown }).status
		if (state !== 'COMPLETED') return { kind: 'waiting' }
		const response = await read(key, responseUrl)
		const text = await response.text()
		if (response.ok)
			return { kind: 'result', result: { ok: true, payload: JSON.parse(text) } }
		const refused = accountRefusal(response.status, text)
		if (refused) return refused
		// 422 and the like are the request's result; auth or routing trouble is not.
		if (
			response.status >= 400 &&
			response.status < 500 &&
			![404, 408, 429].includes(response.status)
		)
			return {
				kind: 'result',
				result: {
					ok: false,
					error: `Unexpected status code: ${response.status}`,
					payload: safeJson(text),
				},
			}
		return { kind: 'no_answer', reason: `result HTTP ${response.status}` }
	} catch (error) {
		return { kind: 'no_answer', reason: String(error) }
	}
}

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
	/** fal turned our key down: no Attempt can be reconciled until an operator acts. */
	| AccountRefused
	/** A client error that will repeat for this batch (not auth, not rate limit). */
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
 * `request_id` parameters, at most 50). fal answers nothing without `start`, so
 * the caller passes a time before the oldest request.
 */
export async function billingEvents(
	key: string,
	requestIds: readonly string[],
	start: Date,
): Promise<BillingRead> {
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
			const response = await read(key, url.toString())
			if (!response.ok) {
				const text = await response.text().catch(() => '')
				const refused = accountRefusal(response.status, text)
				if (refused) return refused
				return response.status >= 400 &&
					response.status < 500 &&
					response.status !== 429
					? {
							kind: 'rejected',
							status: response.status,
							message: text.slice(0, 300),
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
		return { kind: 'no_answer', reason: String(error) }
	}
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return text.slice(0, 500)
	}
}

/**
 * What fal says of a file it returned (`{ url, content_type?, width?, height? }`),
 * kept by URL as hints for ingest: its type when the download says none, and
 * the size the metering reads when the bytes cannot be probed.
 */
export type FalFile = {
	url: string
	contentType: string | null
	width?: number
	height?: number
}

function parsePositiveInt(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isInteger(value) && value > 0
		? value
		: undefined
}

/** A fal file object with a public https URL, or null. */
function falFileOf(raw: unknown): FalFile | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
	const { url, content_type, width, height } = raw as {
		url?: unknown
		content_type?: unknown
		width?: unknown
		height?: unknown
	}
	if (typeof url !== 'string' || !isSafePublicHttpsUrl(url)) return null
	const parsedWidth = parsePositiveInt(width)
	const parsedHeight = parsePositiveInt(height)
	return {
		url,
		contentType: typeof content_type === 'string' ? content_type : null,
		...(parsedWidth !== undefined && parsedHeight !== undefined
			? { width: parsedWidth, height: parsedHeight }
			: {}),
	}
}

/** A fal file object as its URL (what a route maps a media field to); anything else as it is. */
export const urlOfFile = (value: unknown): unknown =>
	falFileOf(value)?.url ?? value

/** fal's keys that name the media of a result: any `{ url }` under them is a file. */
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
])

/** fal's request metadata, never part of a result. */
const IGNORED_METADATA_KEYS: ReadonlySet<string> = new Set([
	'metadata',
	'timings',
	'logs',
	'metrics',
	'request',
	'debug',
])

const ALLOWED_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
	'.png',
	'.jpg',
	'.jpeg',
	'.webp',
	'.gif',
	'.avif',
	'.mp4',
	'.webm',
	'.mov',
	'.mp3',
	'.wav',
	'.ogg',
	'.m4a',
	'.flac',
])

function hasAllowedMediaExtension(url: string): boolean {
	try {
		const path = new URL(url).pathname.toLowerCase()
		const dot = path.lastIndexOf('.')
		return dot >= 0 && ALLOWED_MEDIA_EXTENSIONS.has(path.slice(dot))
	} catch {
		return false
	}
}

function hasExplicitMediaEvidence(file: FalFile): boolean {
	if (file.contentType !== null && isUploadType(file.contentType)) return true
	return hasAllowedMediaExtension(file.url)
}

/**
 * fal's payload with each file object folded to its URL and fal's request
 * metadata (`logs`, `timings`, …) left out; every other field as fal sent it.
 * `files` holds what fal said of each file folded, by URL (the first one seen
 * wins): the media of an external model's draft, and the hints ingest reads
 * for every model. One walk decides what a file is.
 *
 * A `{ url }` under a known media key (`images`, `video`, …) is a file; one
 * elsewhere only with evidence (a stored `content_type` or a media file
 * extension). Metadata subtrees deeper down, and anything past the walk's
 * depth, are kept as they are, unfolded.
 */
export function foldFalFiles(payload: unknown): {
	draft: unknown
	files: Map<string, FalFile>
} {
	const files = new Map<string, FalFile>()
	const fold = (value: unknown, depth: number, trusted: boolean): unknown => {
		if (depth > MAX_MEDIA_WALK_DEPTH || !value || typeof value !== 'object')
			return value
		if (Array.isArray(value))
			return value.map((item) => fold(item, depth + 1, trusted))
		const file = falFileOf(value)
		if (file && (trusted || hasExplicitMediaEvidence(file))) {
			if (!files.has(file.url)) files.set(file.url, file)
			return file.url
		}
		return Object.fromEntries(
			Object.entries(value).map(([key, child]) => [
				key,
				IGNORED_METADATA_KEYS.has(key)
					? child
					: fold(child, depth + 1, KNOWN_MEDIA_KEYS.has(key)),
			]),
		)
	}
	const draft =
		!payload || typeof payload !== 'object' || Array.isArray(payload)
			? fold(payload, 0, false)
			: Object.fromEntries(
					Object.entries(payload).flatMap(([key, child]) =>
						IGNORED_METADATA_KEYS.has(key)
							? []
							: [[key, fold(child, 1, KNOWN_MEDIA_KEYS.has(key))]],
					),
				)
	return { draft, files }
}

/**
 * Whether a failed result is the request's own fault (fal refused the input,
 * billed $0): such a task fails for good. Anything else is ours and retryable.
 */
export const isInputRefusal = (error: string) =>
	/Unexpected status code: 4\d\d/u.test(error)

// ---- Webhook signature ------------------------------------------------------

let jwks: { keys: CryptoKey[]; at: number } | null = null

async function publicKeys(refresh: boolean) {
	const age = jwks ? Date.now() - jwks.at : Infinity
	// A refresh (for a rotated key) at most once a minute, so forged
	// deliveries cannot make every request fetch the JWKS.
	if (jwks && age < (refresh ? JWKS_REFRESH_MIN_MS : JWKS_TTL_MS))
		return jwks.keys
	const response = await fetch(JWKS_URL, {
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
 * Whether a webhook delivery is fal's: its signature over the request id, user
 * id, timestamp and body hash checks against fal's keys, and the timestamp is
 * recent. A key rotation is picked up by one JWKS refresh.
 */
export async function verifyWebhook(
	request: Pick<Request, 'headers'>,
	body: Uint8Array<ArrayBuffer>,
	now = Date.now(),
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
		for (const key of await publicKeys(refresh))
			if (await crypto.subtle.verify('Ed25519', key, signature, message))
				return true
	}
	return false
}

// ---- External catalog, OpenAPI specs & live pricing -------------------------

function authHeaders(key: string | undefined): Record<string, string> {
	return key ? { Authorization: `Key ${key}` } : {}
}

/**
 * Searches fal's external catalog (`GET /v1/models`) and maps entries to pica's
 * `ModelSummary` shape under the `fal/<endpoint>` namespace.
 */
export async function searchModels(
	key: string | undefined,
	params: {
		query?: string | undefined
		task?: ModelSummary['task'] | undefined
		limit: number
	},
): Promise<ModelSummary[]> {
	const url = new URL(`${API_BASE}/models`)
	url.searchParams.set('status', 'active')
	url.searchParams.set('limit', String(Math.min(50, Math.max(1, params.limit))))
	if (params.query?.trim()) url.searchParams.set('q', params.query.trim())
	if (params.task && params.task !== 'other')
		url.searchParams.set('category', params.task)

	const response = await fetch(url.toString(), {
		headers: authHeaders(key),
		signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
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
		const id = `fal/${entry.endpoint_id}`
		if (!isExternalModelId(id)) continue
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
			id,
			description,
			task,
			status: meta.status === 'deprecated' ? 'deprecated' : 'active',
			tier: 'external',
		})
		if (items.length >= params.limit) break
	}
	return items
}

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
 * self-contained JSON Schema object so clients (`jsonSchemaToTs`) can render it
 * without needing the enclosing OpenAPI document. Also flattens single-entry
 * `allOf` wrappers that Pydantic emits for enum fields with defaults.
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
		if (
			resolvedTarget &&
			typeof resolvedTarget === 'object' &&
			!Array.isArray(resolvedTarget)
		) {
			return {
				...(resolvedTarget as Record<string, unknown>),
				...resolvedSiblings,
			}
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
		out.allOf[0] &&
		typeof out.allOf[0] === 'object' &&
		!Array.isArray(out.allOf[0])
	) {
		const { allOf, ...rest } = out
		return { ...(allOf[0] as Record<string, unknown>), ...rest }
	}
	return out
}

const specCache = new Map<string, { model: Model; expiresAt: number }>()

/**
 * Fetches an external fal endpoint's queue OpenAPI document and extracts its
 * input JSON Schema (with local `$ref`s resolved). Returns `null` when fal
 * reports the endpoint does not exist.
 */
export async function fetchSpec(
	endpoint: string,
	key?: string | undefined,
): Promise<Model | null> {
	const now = Date.now()
	const cached = specCache.get(endpoint)
	if (cached && cached.expiresAt > now) return cached.model

	const url = `${OPENAPI_BASE}?endpoint_id=${encodeURIComponent(endpoint)}`
	const response = await fetch(url, {
		headers: authHeaders(key),
		signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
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
	const doc = (await response.json()) as Record<string, unknown>
	const paths =
		doc.paths && typeof doc.paths === 'object' && !Array.isArray(doc.paths)
			? (doc.paths as Record<string, unknown>)
			: {}

	const extractPostSchema = (pathItem: unknown): unknown => {
		const post = (pathItem as { post?: unknown } | null)?.post
		const body = (post as { requestBody?: unknown } | null)?.requestBody
		const content = (body as { content?: unknown } | null)?.content
		const appJson = (
			content as Record<string, { schema?: unknown }> | undefined
		)?.['application/json']
		return appJson?.schema
	}

	let rawSchema = extractPostSchema(paths[`/${endpoint}`])
	if (!rawSchema) {
		for (const pathItem of Object.values(paths)) {
			const candidate = extractPostSchema(pathItem)
			if (candidate) {
				rawSchema = candidate
				break
			}
		}
	}
	if (!rawSchema || typeof rawSchema !== 'object') return null

	const resolved = resolveSchemaRefs(rawSchema, doc)
	if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved))
		return null

	// The result: the queue's `GET …/requests/{request_id}` answer.
	const extractResultSchema = (pathItem: unknown): unknown => {
		const get = (pathItem as { get?: unknown } | null)?.get
		const responses = (get as { responses?: unknown } | null)?.responses
		const ok = (responses as Record<string, unknown> | undefined)?.['200']
		const content = (ok as { content?: unknown } | null)?.content
		return (content as Record<string, { schema?: unknown }> | undefined)?.[
			'application/json'
		]?.schema
	}
	const resultPath =
		paths[`/${endpoint}/requests/{request_id}`] ??
		Object.entries(paths).find(
			([path, item]) =>
				path.endsWith('/requests/{request_id}') && extractResultSchema(item),
		)?.[1]
	const rawResult = extractResultSchema(resultPath)
	const resolvedResult =
		rawResult && typeof rawResult === 'object'
			? resolveSchemaRefs(rawResult, doc)
			: null

	const info = (doc.info ?? {}) as {
		description?: unknown
		'x-fal-metadata'?: {
			category?: unknown
			about?: unknown
		}
	}
	const meta = info['x-fal-metadata']
	const description =
		typeof meta?.about === 'string' && meta.about.trim()
			? meta.about.trim()
			: typeof info.description === 'string' && info.description.trim()
				? info.description.trim()
				: endpoint

	const model: Model = {
		id: `fal/${endpoint}`,
		description,
		task: normalizeTask(meta?.category),
		status: 'active',
		tier: 'external',
		inputSchema: resolved as Record<string, unknown>,
		...(resolvedResult &&
		typeof resolvedResult === 'object' &&
		!Array.isArray(resolvedResult)
			? {
					outputSchema: {
						...(resolvedResult as Record<string, unknown>),
						description:
							"fal's result schema; pica folds each file object to assets://<key> and leaves out logs, timings and other request metadata",
					},
				}
			: {}),
	}
	if (specCache.size >= SPEC_CACHE_MAX_ENTRIES) {
		const oldest = specCache.keys().next().value
		if (oldest !== undefined) specCache.delete(oldest)
	}
	specCache.set(endpoint, { model, expiresAt: now + SPEC_CACHE_TTL_MS })
	return model
}

export type ExternalPrice = {
	unitPrice: number
	unit: string
	currency: string
}

/**
 * Queries fal's live pricing API (`GET /v1/models/pricing?endpoint_id=...`).
 * Requires `FAL_KEY`. Returns `null` when no price exists for the endpoint.
 */
export async function fetchPricing(
	endpoint: string,
	key: string,
): Promise<ExternalPrice | null> {
	const url = `${API_BASE}/models/pricing?endpoint_id=${encodeURIComponent(endpoint)}`
	const response = await fetch(url, {
		headers: authHeaders(key),
		signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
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
