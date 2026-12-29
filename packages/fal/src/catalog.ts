import type { CatalogModel, CatalogSnapshot } from '@celados/pica-core/catalog'

import {
	deriveMedia,
	extractExamples,
	extractFields,
	isExternalPriceQuotable,
	sortSnapshot,
} from '@celados/pica-core/catalog'
import { isRecord } from '@celados/pica-core/pointer'
import { normalizeTask } from '@celados/pica-core/types'

import {
	fetchOpenApiBatch,
	fetchOpenApiDoc,
	fetchPricing,
	fetchPricingBatch,
	listActiveModels,
	sanitizeError,
	type ExternalPrice,
	type FalCatalogEntry,
	type FetchLike,
} from './client.ts'
import { parseOpenApiSpec } from './openapi.ts'
import { hasPricingSupplement } from './pricing.ts'

export type CatalogFailure = {
	endpoint: string
	stage: 'openapi' | 'pricing'
	reason: string
}

export type CollectFalCatalogOptions = {
	apiKey: string
	fetch?: FetchLike
	signal?: AbortSignal
	now?: () => Date
	/** Concurrency for batch OpenAPI / pricing fetches. Defaults to 3. */
	concurrency?: number
	/** Delay in ms between batch launches to stay under fal rate limits. Defaults to 250. */
	paceMs?: number
	onProgress?: (event: {
		phase: 'list' | 'openapi' | 'pricing'
		done: number
		total?: number
	}) => void
}

export type CollectFalCatalogResult = {
	snapshot: CatalogSnapshot
	listed: number
	pricedCount: number
	failures: CatalogFailure[]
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

/**
 * Converts one listed fal model + its OpenAPI document + optional unit price
 * into a provider-neutral `CatalogModel`. Pure function, testable offline.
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
		tags: entry.tags,
		family: entry.family,
		kind: entry.kind,
		license: entry.license,
		fields,
		examples,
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
 * Reads every active fal model (all pages), its OpenAPI schema and live unit
 * price using free read-only endpoints, with pacing and per-model failure
 * reporting.
 */
export async function collectFalCatalog(
	options: CollectFalCatalogOptions,
): Promise<CollectFalCatalogResult> {
	const concurrency = Math.max(1, options.concurrency ?? 3)
	const paceMs = Math.max(0, options.paceMs ?? 250)
	const now = options.now ?? (() => new Date())
	const reqOpts = { fetch: options.fetch, signal: options.signal }
	const failures: CatalogFailure[] = []

	// Phase 1: list all active models across every page.
	const listed = await listActiveModels(options.apiKey, {
		...reqOpts,
		paceMs: Math.min(paceMs, 200),
		onPage: (info) => {
			options.onProgress?.({ phase: 'list', done: info.count })
		},
	})

	// Phase 2: fetch OpenAPI schemas in batches of 10, falling back to single
	// fetches for any missing endpoint or failed batch.
	const openapiDocs = new Map<string, Record<string, unknown>>()
	const openapiChunks = chunksOf(
		listed.map((entry) => entry.endpointId),
		OPENAPI_CHUNK_SIZE,
	)
	let openapiDone = 0

	await runPaced(
		openapiChunks,
		{ concurrency, paceMs, signal: options.signal },
		async (chunk) => {
			let batchDocs: Map<string, Record<string, unknown>> | null = null
			try {
				batchDocs = await fetchOpenApiBatch(chunk, options.apiKey, reqOpts)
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
					const single = await fetchOpenApiDoc(
						endpoint,
						options.apiKey,
						reqOpts,
					)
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
						reason: sanitizeError(error, options.apiKey),
					})
				}
			}
			openapiDone += chunk.length
			options.onProgress?.({
				phase: 'openapi',
				done: openapiDone,
				total: listed.length,
			})
		},
	)

	// Phase 3: fetch unit prices in batches of 50, falling back to single fetches
	// only if a batch request errors.
	const prices = new Map<string, ExternalPrice>()
	const endpointsWithSpec = listed
		.map((entry) => entry.endpointId)
		.filter((endpoint) => openapiDocs.has(endpoint))
	const pricingChunks = chunksOf(endpointsWithSpec, PRICING_CHUNK_SIZE)
	let pricingDone = 0

	await runPaced(
		pricingChunks,
		{ concurrency: Math.min(concurrency, 2), paceMs, signal: options.signal },
		async (chunk) => {
			try {
				const batch = await fetchPricingBatch(chunk, options.apiKey, reqOpts)
				for (const [endpoint, price] of batch) {
					prices.set(endpoint, price)
				}
			} catch {
				for (const endpoint of chunk) {
					try {
						const single = await fetchPricing(endpoint, options.apiKey, reqOpts)
						if (single) prices.set(endpoint, single)
					} catch (error) {
						failures.push({
							endpoint,
							stage: 'pricing',
							reason: sanitizeError(error, options.apiKey),
						})
					}
				}
			}
			pricingDone += chunk.length
			options.onProgress?.({
				phase: 'pricing',
				done: pricingDone,
				total: endpointsWithSpec.length,
			})
		},
	)

	// Assemble provider-neutral models in deterministic order.
	const models: CatalogModel[] = []
	for (const entry of listed) {
		const doc = openapiDocs.get(entry.endpointId)
		if (!doc) continue
		const model = falModelToCatalog({
			entry,
			openapi: doc,
			price: prices.get(entry.endpointId) ?? null,
		})
		if (!model) {
			failures.push({
				endpoint: entry.endpointId,
				stage: 'openapi',
				reason: 'OpenAPI document has no parseable input schema',
			})
			continue
		}
		models.push(model)
	}

	const pricedCount = models.filter((m) => m.unitPrice !== null).length
	const snapshot = sortSnapshot({
		version: 1,
		generatedAt: now().toISOString(),
		models,
	})

	return {
		snapshot,
		listed: listed.length,
		pricedCount,
		failures,
	}
}
