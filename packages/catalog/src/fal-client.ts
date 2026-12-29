import { isRecord } from '@celados/pica-core/pointer'
import {
	detailOf,
	isValidEndpoint,
	sanitizeError,
	type ExternalPrice,
	type RequestOptions,
} from '@celados/pica-fal/client'

// Free read-only fal catalog HTTP endpoints for CI building (list, OpenAPI,
// batch pricing). Never imported by the CLI bundle.

const API_BASE = 'https://api.fal.ai/v1'
const OPENAPI_BASE = 'https://fal.ai/api/openapi/queue/openapi.json'
const CATALOG_LIST_PAGE_SIZE = 100
const CATALOG_LIST_MAX_PAGES = 200
const OPENAPI_BATCH_MAX = 10
const PRICING_BATCH_MAX = 50

export type FalCatalogEntry = {
	endpointId: string
	displayName: string
	category: string | null
	description: string
	tags: readonly string[]
	releasedAt: string | null
	updatedAt: string | null
	retiresAt: string | null
	/** Endpoint, without the provider prefix. */
	replacement: string | null
	family: string | null
	kind: string | null
	license: string | null
	popularityRank: number
}

type FalListPartialResult = {
	entries: FalCatalogEntry[]
	/** True only when the list reached its final page (`has_more !== true`). */
	complete: boolean
	error?: string
}

function combineSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs)
	return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function authHeaders(key: string | undefined): Record<string, string> {
	return key ? { Authorization: `Key ${key}` } : {}
}

function trimOrNull(value: unknown): string | null {
	return typeof value === 'string' && value.trim().length > 0
		? value.trim()
		: null
}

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
	const timeoutMs = options.timeoutMs ?? 20_000
	const maxWaitMs = options.maxWaitMs ?? 16_000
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
		await new Promise((done) => setTimeout(done, delayMs))
		options.signal?.throwIfAborted()
	}
}

/**
 * Endpoints fal lists as active, with a price and no retirement date, that
 * answer every request with "This endpoint is deprecated and no longer
 * available." Remove one when fal delists it.
 */
const SWITCHED_OFF: ReadonlySet<string> = new Set([
	'fal-ai/sana', // answered so twice on 2026-12-30
])

function parseFalCatalogEntry(
	raw: Record<string, unknown>,
	popularityRank: number,
	now: Date,
): FalCatalogEntry | null {
	if (typeof raw.endpoint_id !== 'string') return null
	const endpointId = raw.endpoint_id
	if (!isValidEndpoint(endpointId) || SWITCHED_OFF.has(endpointId)) return null
	const retiresAt = trimOrNull(raw.retires_at)
	if (retiresAt !== null && Date.parse(retiresAt) <= now.getTime()) return null
	const replacement = trimOrNull(raw.replacement)

	const meta = isRecord(raw.metadata) ? raw.metadata : {}
	if (meta.status === 'deprecated') return null
	const group = isRecord(meta.group) ? meta.group : null
	const tags = Array.isArray(meta.tags)
		? meta.tags
				.filter((t): t is string => typeof t === 'string')
				.map((t) => t.trim())
				.filter(Boolean)
		: []
	const displayName = trimOrNull(meta.display_name) ?? endpointId
	const description = trimOrNull(meta.description) ?? displayName

	return {
		endpointId,
		displayName,
		category: trimOrNull(meta.category),
		description,
		tags,
		releasedAt: trimOrNull(meta.date),
		updatedAt: trimOrNull(meta.updated_at),
		retiresAt,
		replacement:
			replacement !== null && isValidEndpoint(replacement) ? replacement : null,
		family: trimOrNull(group?.key),
		kind: trimOrNull(meta.kind),
		license: trimOrNull(meta.license_type),
		popularityRank,
	}
}

/**
 * Paginates `GET /v1/models?status=active` while keeping every entry learned
 * before any rate limit, timeout or network error. Only sets `complete: true`
 * when the final page was read cleanly.
 */
export async function listActiveModelsPartial(
	key: string | undefined,
	options: RequestOptions & {
		paceMs?: number
		maxWaitMs?: number
		now?: () => Date
		onPage?: (info: { page: number; count: number }) => void
	} = {},
): Promise<FalListPartialResult> {
	const entries: FalCatalogEntry[] = []
	const seenIds = new Set<string>()
	const seenCursors = new Set<string>()
	let cursor: string | null = null
	const paceMs = options.paceMs ?? (key ? 250 : 1_000)
	const maxWaitMs = options.maxWaitMs ?? 16_000
	const now = options.now?.() ?? new Date()

	for (let page = 1; page <= CATALOG_LIST_MAX_PAGES; page += 1) {
		if (options.signal?.aborted) {
			return {
				entries,
				complete: false,
				error: sanitizeError(options.signal.reason ?? 'aborted', key),
			}
		}
		const url = new URL(`${API_BASE}/models`)
		url.searchParams.set('status', 'active')
		url.searchParams.set('limit', String(CATALOG_LIST_PAGE_SIZE))
		if (cursor !== null) url.searchParams.set('cursor', cursor)

		let response: Response
		try {
			response = await readPatiently(url.toString(), authHeaders(key), {
				...options,
				timeoutMs: 20_000,
				maxWaitMs,
				retryTransient: true,
			})
		} catch (error) {
			return {
				entries,
				complete: false,
				error: sanitizeError(error, key),
			}
		}
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			return {
				entries,
				complete: false,
				error: sanitizeError(
					`fal catalog list HTTP ${response.status}: ${detailOf(text)}`,
					key,
				),
			}
		}
		let body: {
			models?: unknown
			has_more?: unknown
			next_cursor?: unknown
		}
		try {
			body = (await response.json()) as {
				models?: unknown
				has_more?: unknown
				next_cursor?: unknown
			}
		} catch (error) {
			return {
				entries,
				complete: false,
				error: sanitizeError(error, key),
			}
		}
		const rawModels = Array.isArray(body.models) ? body.models : []
		for (const raw of rawModels) {
			if (!isRecord(raw) || typeof raw.endpoint_id !== 'string') continue
			if (seenIds.has(raw.endpoint_id)) continue
			const parsed = parseFalCatalogEntry(raw, entries.length + 1, now)
			if (!parsed) continue
			seenIds.add(parsed.endpointId)
			entries.push(parsed)
		}

		options.onPage?.({ page, count: entries.length })

		if (body.has_more === false) return { entries, complete: true }
		if (
			typeof body.next_cursor !== 'string' ||
			body.next_cursor.length === 0 ||
			seenCursors.has(body.next_cursor)
		) {
			return {
				entries,
				complete: false,
				error: 'fal catalog list stopped without saying it was the last page',
			}
		}
		seenCursors.add(body.next_cursor)
		cursor = body.next_cursor
		if (paceMs > 0) {
			await new Promise((done) => setTimeout(done, paceMs))
		}
	}

	return {
		entries,
		complete: false,
		error: `fal catalog list exceeded ${CATALOG_LIST_MAX_PAGES} pages`,
	}
}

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

/** Null when fal refuses the batch, which one bad id is enough for. */
export async function fetchPricingBatch(
	endpoints: readonly string[],
	key: string,
	options: RequestOptions & { maxWaitMs?: number } = {},
): Promise<Map<string, ExternalPrice> | null> {
	const batch = endpoints.slice(0, PRICING_BATCH_MAX)
	const out = new Map<string, ExternalPrice>()
	if (batch.length === 0) return out

	const url = new URL(`${API_BASE}/models/pricing`)
	for (const endpoint of batch) url.searchParams.append('endpoint_id', endpoint)

	const response = await readPatiently(url.toString(), authHeaders(key), {
		...options,
		timeoutMs: 20_000,
		maxWaitMs: options.maxWaitMs ?? 16_000,
		retryTransient: true,
	})
	if ([400, 404, 422].includes(response.status)) {
		await response.text().catch(() => '')
		return null
	}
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
