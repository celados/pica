import type { CatalogModel } from '@celados/pica-core/catalog'

import {
	deriveMedia,
	extractExamples,
	extractFields,
} from '@celados/pica-core/catalog'
import { isRecord } from '@celados/pica-core/pointer'
import { normalizeTask } from '@celados/pica-core/types'

import {
	fetchOpenApiBatch,
	fetchOpenApiDoc,
	fetchPricingBatch,
	listActiveModelsPartial,
	type FalCatalogEntry,
} from './catalog-client.ts'
import { parseOpenApiSpec } from './catalog-openapi.ts'
import {
	fetchPricing,
	sanitizeError,
	type ExternalPrice,
	type FetchLike,
} from './client.ts'
import { hasPricingSupplement } from './pricing.ts'
import { isExternalPriceQuotable } from './unit-pricing.ts'

export { parseOpenApiSpec }

type FalCatalogFailure = {
	endpoint: string
	stage: 'list' | 'openapi' | 'pricing'
	reason: string
}

type CollectFalIncrementalOptions = {
	/** Previously published fal models (keyed by full id `fal:<endpoint>`). */
	previous: readonly CatalogModel[]
	/** Optional fal API key; without one, pricing endpoints are skipped and previous prices stay. */
	apiKey?: string
	fetch?: FetchLike
	signal?: AbortSignal
	/** Concurrency for batch OpenAPI / pricing fetches. */
	concurrency?: number
	/** Delay in ms between batch launches (list uses gentler pacing when keyless). */
	paceMs?: number
	/** Max retry wait in ms on 429/5xx. */
	maxWaitMs?: number
	/** Picks this hour's share of the prices. */
	now?: () => Date
	onProgress?: (event: {
		phase: 'list' | 'openapi' | 'pricing'
		done: number
		total?: number
	}) => void
}

type CollectFalIncrementalResult = {
	models: CatalogModel[]
	listed: number
	listComplete: boolean
	listError?: string
	fetchedSchemas: number
	schemaFailures: number
	failures: FalCatalogFailure[]
}

const OPENAPI_CHUNK_SIZE = 10
const PRICING_CHUNK_SIZE = 50

function extractRequestBodyExamples(doc: Record<string, unknown>): unknown[] {
	const paths = isRecord(doc.paths) ? doc.paths : {}
	const examples: unknown[] = []
	for (const pathItem of Object.values(paths)) {
		const post = isRecord(pathItem) ? pathItem.post : undefined
		const body = isRecord(post) ? post.requestBody : undefined
		const content = isRecord(body) ? body.content : undefined
		const appJson = isRecord(content) ? content['application/json'] : undefined
		if (!isRecord(appJson)) continue
		if (appJson.example !== undefined) examples.push(appJson.example)
		if (isRecord(appJson.examples)) {
			for (const entry of Object.values(appJson.examples)) {
				if (isRecord(entry) && entry.value !== undefined) {
					examples.push(entry.value)
				}
			}
		}
	}
	return examples
}

const retirementOf = (entry: FalCatalogEntry) => ({
	retiresAt: entry.retiresAt,
	replacement: entry.replacement && `fal:${entry.replacement}`,
})

/**
 * Converts one listed fal model + its OpenAPI document + optional unit price
 * into a provider-neutral `CatalogModel` including `inputSchema`/`outputSchema`.
 */
export function falModelToCatalog(args: {
	entry: FalCatalogEntry
	openapi: Record<string, unknown>
	price: ExternalPrice | null
}): CatalogModel | null {
	const { entry, openapi, price } = args
	const spec = parseOpenApiSpec(entry.endpointId, openapi)
	if (!spec) return null

	const paramFields = extractFields(spec.inputSchema, 'params')
	const responseFields = spec.outputSchema
		? extractFields(spec.outputSchema, 'response')
		: []
	const fields = [...paramFields, ...responseFields]

	const examples = extractExamples(
		spec.inputSchema,
		extractRequestBodyExamples(openapi),
	)

	const task =
		entry.category !== null ? normalizeTask(entry.category) : spec.task
	const { takes, makes } = deriveMedia({
		task,
		category: entry.category,
		fields,
	})

	const unitPrice = price ? price.unitPrice : null
	const unit = price ? price.unit : null
	const quotable =
		hasPricingSupplement(entry.endpointId) ||
		isExternalPriceQuotable({
			endpoint: entry.endpointId,
			unitPrice,
			unit,
			fields,
		})

	const description =
		entry.description !== entry.displayName &&
		entry.description !== entry.endpointId
			? entry.description
			: spec.description !== entry.endpointId
				? spec.description
				: entry.description

	return {
		id: `fal:${entry.endpointId}`,
		provider: 'fal',
		name: entry.displayName,
		description: description.replace(/\s+/gu, ' ').trim(),
		task,
		category: entry.category,
		takes,
		makes,
		unitPrice,
		unit,
		defaultCredits: null,
		quotable,
		popularityRank: entry.popularityRank,
		releasedAt: entry.releasedAt,
		updatedAt: entry.updatedAt,
		...retirementOf(entry),
		tags: entry.tags,
		family: entry.family,
		kind: entry.kind,
		license: entry.license,
		fields,
		examples,
		inputSchema: spec.inputSchema,
		outputSchema: spec.outputSchema ?? null,
	}
}

function mergeListMetadata(
	prev: CatalogModel,
	entry: FalCatalogEntry,
	price: ExternalPrice | null,
): CatalogModel {
	const unitPrice = price ? price.unitPrice : prev.unitPrice
	const unit = price ? price.unit : prev.unit
	const task =
		entry.category !== null ? normalizeTask(entry.category) : prev.task
	const quotable =
		hasPricingSupplement(entry.endpointId) ||
		isExternalPriceQuotable({
			endpoint: entry.endpointId,
			unitPrice,
			unit,
			fields: prev.fields,
		})
	const description =
		entry.description !== entry.displayName &&
		entry.description !== entry.endpointId
			? entry.description
			: prev.description
	return {
		...prev,
		name: entry.displayName,
		description: description.replace(/\s+/gu, ' ').trim(),
		task,
		category: entry.category,
		unitPrice,
		unit,
		quotable,
		popularityRank: entry.popularityRank,
		releasedAt: entry.releasedAt ?? prev.releasedAt,
		updatedAt: entry.updatedAt ?? prev.updatedAt,
		...retirementOf(entry),
		tags: entry.tags,
		family: entry.family,
		kind: entry.kind,
		license: entry.license,
	}
}

function chunksOf<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = []
	for (let i = 0; i < items.length; i += size) {
		out.push(items.slice(i, i + size))
	}
	return out
}

async function runPaced<T>(
	items: readonly T[],
	options: {
		concurrency: number
		paceMs: number
		signal?: AbortSignal
	},
	worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
	let next = 0
	const workers = Array.from(
		{ length: Math.min(options.concurrency, items.length) },
		async () => {
			while (true) {
				options.signal?.throwIfAborted()
				const index = next
				next += 1
				if (index >= items.length) break
				await worker(items[index]!, index)
				if (options.paceMs > 0 && next < items.length) {
					await new Promise((done) => setTimeout(done, options.paceMs))
				}
			}
		},
	)
	await Promise.all(workers)
}

/**
 * Incrementally collects fal's catalog starting from `previous`:
 * - Paginates the active list with pacing (keeping entries learned on cut-short).
 * - Fetches OpenAPI schemas ONLY for new models, models without `inputSchema`,
 *   or models whose `updatedAt` moved.
 * - With an `apiKey`, reads the prices of what it just fetched and of a 24th of
 *   the rest: prices move without `updated_at`, so each is read once a day.
 * - Never erases a known price or schema on failed reads, and never drops any
 *   existing model unless the list reached its last page.
 */
export async function collectFalCatalogIncremental(
	options: CollectFalIncrementalOptions,
): Promise<CollectFalIncrementalResult> {
	const apiKey = options.apiKey?.trim() || undefined
	const hasKey = Boolean(apiKey)
	const concurrency = Math.max(1, options.concurrency ?? (hasKey ? 3 : 1))
	const paceMs = Math.max(0, options.paceMs ?? (hasKey ? 250 : 1_000))
	const reqOpts = { fetch: options.fetch, signal: options.signal }
	const failures: FalCatalogFailure[] = []

	const prevById = new Map<string, CatalogModel>()
	for (const model of options.previous) {
		if (model.provider === 'fal') prevById.set(model.id, model)
	}

	// Phase 1: list active models.
	const list = await listActiveModelsPartial(apiKey, {
		...reqOpts,
		paceMs,
		...(options.now ? { now: options.now } : {}),
		...(options.maxWaitMs !== undefined
			? { maxWaitMs: options.maxWaitMs }
			: {}),
		onPage: (info) => {
			options.onProgress?.({ phase: 'list', done: info.count })
		},
	})
	if (!list.complete && list.error) {
		failures.push({ endpoint: '*', stage: 'list', reason: list.error })
	}

	// Phase 2: determine which models need an OpenAPI fetch.
	const needsSchema: FalCatalogEntry[] = []
	for (const entry of list.entries) {
		const prev = prevById.get(`fal:${entry.endpointId}`)
		if (!prev || !prev.inputSchema) {
			needsSchema.push(entry)
		} else if (entry.updatedAt !== null && entry.updatedAt !== prev.updatedAt) {
			needsSchema.push(entry)
		}
	}

	const openapiDocs = new Map<string, Record<string, unknown>>()
	if (needsSchema.length > 0) {
		const openapiChunks = chunksOf(
			needsSchema.map((entry) => entry.endpointId),
			OPENAPI_CHUNK_SIZE,
		)
		let openapiDone = 0
		await runPaced(
			openapiChunks,
			{ concurrency, paceMs, signal: options.signal },
			async (chunk) => {
				let batchDocs: Map<string, Record<string, unknown>> | null = null
				try {
					batchDocs = await fetchOpenApiBatch(chunk, apiKey, reqOpts)
				} catch {
					// Fall back to individual fetches below so one bad endpoint does not
					// drop the remaining 9.
				}
				for (const endpoint of chunk) {
					const doc = batchDocs?.get(endpoint)
					if (doc) {
						openapiDocs.set(endpoint, doc)
						continue
					}
					try {
						const single = await fetchOpenApiDoc(endpoint, apiKey, reqOpts)
						if (single) {
							openapiDocs.set(endpoint, single)
						} else {
							failures.push({
								endpoint,
								stage: 'openapi',
								reason: 'no OpenAPI document returned',
							})
						}
					} catch (error) {
						failures.push({
							endpoint,
							stage: 'openapi',
							reason: sanitizeError(error, apiKey),
						})
					}
				}
				openapiDone += chunk.length
				options.onProgress?.({
					phase: 'openapi',
					done: openapiDone,
					total: needsSchema.length,
				})
			},
		)
	}

	// Phase 3: prices, for what was just read and for this hour's share of the
	// rest. fal answers about ten pricing requests a minute per key, and the same
	// limit serves live quotes, so no run asks for all of them.
	const prices = new Map<string, ExternalPrice>()
	if (apiKey) {
		const hour = (options.now?.() ?? new Date()).getUTCHours()
		const known = list.entries.filter((entry) =>
			prevById.has(`fal:${entry.endpointId}`),
		)
		const due = new Set([
			...openapiDocs.keys(),
			...chunksOf(
				known.map((entry) => entry.endpointId).sort(),
				PRICING_CHUNK_SIZE,
			)
				.filter((_, index) => index % 24 === hour)
				.flat(),
		])
		const fail = (endpoint: string, error: unknown) =>
			failures.push({
				endpoint,
				stage: 'pricing',
				reason: sanitizeError(error, apiKey),
			})
		let pricingDone = 0
		await runPaced(
			chunksOf([...due], PRICING_CHUNK_SIZE),
			{ concurrency: 1, paceMs, signal: options.signal },
			async (chunk) => {
				try {
					const batch = await fetchPricingBatch(chunk, apiKey, {
						...reqOpts,
						...(options.maxWaitMs !== undefined
							? { maxWaitMs: options.maxWaitMs }
							: {}),
					})
					for (const [endpoint, price] of batch ?? [])
						prices.set(endpoint, price)
					// Only a refused batch is taken apart. One that ran into the limit
					// would become fifty more requests.
					for (const endpoint of batch ? [] : chunk) {
						const single = await fetchPricing(endpoint, apiKey, reqOpts)
						if (single) prices.set(endpoint, single)
					}
				} catch (error) {
					for (const endpoint of chunk)
						if (!prices.has(endpoint)) fail(endpoint, error)
				}
				pricingDone += chunk.length
				options.onProgress?.({
					phase: 'pricing',
					done: pricingDone,
					total: due.size,
				})
			},
		)
	}

	// Assemble resulting fal models:
	// - Never erase a known price or schema on failed reads.
	// - Drop unseen models ONLY when `list.complete` is true.
	const unread = new Set(needsSchema.map((entry) => entry.endpointId))
	const models: CatalogModel[] = []
	const seenIds = new Set<string>()
	for (const entry of list.entries) {
		const id = `fal:${entry.endpointId}`
		seenIds.add(id)
		const prev = prevById.get(id)
		const livePrice = prices.get(entry.endpointId) ?? null
		const effectivePrice: ExternalPrice | null =
			livePrice ??
			(prev && prev.unitPrice !== null && prev.unit !== null
				? { unitPrice: prev.unitPrice, unit: prev.unit, currency: 'USD' }
				: null)

		const doc = openapiDocs.get(entry.endpointId)
		if (doc) {
			const built = falModelToCatalog({
				entry,
				openapi: doc,
				price: effectivePrice,
			})
			if (built) {
				models.push(built)
				continue
			}
			failures.push({
				endpoint: entry.endpointId,
				stage: 'openapi',
				reason: 'OpenAPI document has no parseable input schema',
			})
		}

		// Preserve previous schema & price when unchanged or when schema re-fetch failed.
		if (prev) {
			const merged = mergeListMetadata(prev, entry, effectivePrice)
			// The new date is taken only with the new schema: else the next run
			// would see nothing to read and keep the old schema for good.
			models.push(
				unread.has(entry.endpointId)
					? { ...merged, updatedAt: prev.updatedAt }
					: merged,
			)
		}
	}

	if (!list.complete) {
		for (const [id, prev] of prevById) {
			if (!seenIds.has(id)) models.push(prev)
		}
	}

	return {
		models,
		listed: list.entries.length,
		listComplete: list.complete,
		...(list.error ? { listError: list.error } : {}),
		fetchedSchemas: openapiDocs.size,
		schemaFailures: failures.filter((f) => f.stage === 'openapi').length,
		failures,
	}
}
