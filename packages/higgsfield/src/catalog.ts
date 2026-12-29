import type {
	CatalogMedia,
	CatalogModel,
	CatalogSnapshot,
} from '@celados/pica-core/catalog'

import {
	deriveMedia,
	extractFields,
	sortMedia,
	sortSnapshot,
} from '@celados/pica-core/catalog'
import { isRecord } from '@celados/pica-core/pointer'

import type { HiggsfieldCall } from './transport.ts'

import {
	isValidHiggsfieldModel,
	parseHiggsfieldModel,
	type HiggsfieldOutputType,
} from './schema.ts'

// Higgsfield model catalog collector (Web APIs only: transport is injected).
// Only invokes free read-only tools: `models_explore` and `estimate_*_cost`.
// Never copies account-scoped fields (`unlim`, `free_gens`, `quote_ref`, etc.).

const OUTPUT_TYPES: readonly HiggsfieldOutputType[] = [
	'image',
	'video',
	'audio',
	'3d',
]

const ESTIMATE_TOOL: Readonly<Record<HiggsfieldOutputType, string>> = {
	image: 'estimate_image_cost',
	video: 'estimate_video_cost',
	audio: 'estimate_audio_cost',
	'3d': 'estimate_3d_cost',
}

const LIST_PAGE_LIMIT = 100
const MAX_LIST_PAGES = 50

const ROLE_IMAGE_RE =
	/(?:^|_)(?:image|images|mask|frame|photo|avatar|face|portrait|still)(?:$|_)/iu
const ROLE_VIDEO_RE = /(?:^|_)(?:video|videos|motion|clip)(?:$|_)/iu
const ROLE_AUDIO_RE =
	/(?:^|_)(?:audio|audios|voice|speech|sound|music|vocal)(?:$|_)/iu
const ROLE_THREE_D_RE = /(?:^|_)(?:3d|mesh|glb|model)(?:$|_)/iu

const SKIP_ESTIMATE_PARAM_NAMES: ReadonlySet<string> = new Set([
	'model',
	'count',
	'batch_size',
	'folder_id',
	'workspace_id',
	'run_id',
	'preset_session_id',
	'drama_ads_id',
	'use_unlim',
	'use_free_gens',
	'use_credits',
	'continue_usage_limit',
	'use_free_upscale',
])

const URL_PARAM_RE = /(?:^|_)url(?:s)?$/iu

export type HiggsfieldCatalogFailure = {
	modelId: string
	stage: 'get' | 'estimate'
	reason: string
}

export type CollectHiggsfieldCatalogOptions = {
	/** Injected read-only transport (e.g. `mcpxCall({ account })`). */
	call: HiggsfieldCall
	signal?: AbortSignal
	now?: () => Date
	/** Concurrency for `models_explore(get)` and `estimate_*_cost`. Defaults to 4. */
	concurrency?: number
	/** Delay in ms between requests per worker. Defaults to 100. */
	paceMs?: number
	/** Whether to probe `estimate_*_cost` for `defaultCredits`. Defaults to true. */
	estimateCosts?: boolean
	onProgress?: (event: {
		phase: 'list' | 'get' | 'estimate'
		done: number
		total?: number
	}) => void
}

export type CollectHiggsfieldCatalogResult = {
	snapshot: CatalogSnapshot
	listed: number
	quotedCount: number
	failures: HiggsfieldCatalogFailure[]
}

const sanitizeReason = (reason: string): string =>
	reason
		.replace(/\[account\s+[^\]]+\]\s*/giu, '')
		.replace(/\s+/gu, ' ')
		.trim()

function inferMediaFromRoles(raw: Record<string, unknown>): {
	media: CatalogMedia[]
	hasMedias: boolean
} {
	const rawMedias = Array.isArray(raw.medias) ? raw.medias.filter(isRecord) : []
	if (rawMedias.length === 0) return { media: [], hasMedias: false }

	const found = new Set<CatalogMedia>()
	for (const entry of rawMedias) {
		const roles = Array.isArray(entry.roles) ? entry.roles : []
		for (const role of roles) {
			if (typeof role !== 'string') continue
			if (ROLE_THREE_D_RE.test(role)) found.add('3d')
			else if (ROLE_VIDEO_RE.test(role)) found.add('video')
			else if (ROLE_AUDIO_RE.test(role)) found.add('audio')
			else if (ROLE_IMAGE_RE.test(role)) found.add('image')
		}
		if (roles.length === 0 && typeof entry.type === 'string') {
			if (entry.type === 'image') found.add('image')
			else if (entry.type === 'video') found.add('video')
			else if (entry.type === 'audio') found.add('audio')
			else if (entry.type === '3d') found.add('3d')
		}
	}
	return { media: [...found], hasMedias: true }
}

/**
 * Converts one Higgsfield `models_explore({ action: 'get', model_id })`
 * payload + optional default-request credit estimate into a provider-neutral
 * `CatalogModel`. Pure function, testable offline.
 *
 * Strictly ignores account-scoped keys (`unlim`, `free_gens`, etc.).
 */
export function higgsfieldModelToCatalog(args: {
	modelId: string
	raw: unknown
	defaultCredits: number | null
}): CatalogModel | null {
	const { modelId, raw, defaultCredits } = args
	if (!isRecord(raw)) return null
	const described = parseHiggsfieldModel(modelId, raw)
	if (!described) return null

	const paramFields = extractFields(described.model.inputSchema, 'params')
	const responseFields = described.model.outputSchema
		? extractFields(described.model.outputSchema, 'response')
		: []
	const fields = [...paramFields, ...responseFields]

	const derived = deriveMedia({
		task: described.model.task,
		category: null,
		fields,
	})

	const roleMedia = inferMediaFromRoles(raw)
	const takesSet = new Set<CatalogMedia>(derived.takes)
	for (const m of roleMedia.media) takesSet.add(m)

	const hasModelUrl3d =
		described.outputType === '3d' &&
		paramFields.some((f) => f.isFile && f.path === 'model_url')
	if (hasModelUrl3d) takesSet.add('3d')

	// Drop generic `'file'` when every file param was accounted for by medias
	// roles or 3D `model_url`.
	const hasUnresolvedFileParam = paramFields.some(
		(f) =>
			f.isFile &&
			f.path !== 'medias[].value' &&
			!(described.outputType === '3d' && f.path === 'model_url'),
	)
	if (
		takesSet.has('file') &&
		!hasUnresolvedFileParam &&
		(roleMedia.media.length > 0 || hasModelUrl3d)
	) {
		takesSet.delete('file')
	}

	const makesSet = new Set<CatalogMedia>(derived.makes)
	makesSet.add(described.outputType)

	const credits =
		defaultCredits !== null &&
		Number.isFinite(defaultCredits) &&
		defaultCredits >= 0
			? defaultCredits
			: null

	const name =
		typeof raw.name === 'string' && raw.name.trim().length > 0
			? raw.name.replace(/\s+/gu, ' ').trim()
			: modelId

	const family =
		typeof raw.provider_name === 'string' && raw.provider_name.trim().length > 0
			? raw.provider_name.replace(/\s+/gu, ' ').trim()
			: null

	const tags = Array.isArray(raw.tags)
		? raw.tags
				.filter((t): t is string => typeof t === 'string')
				.map((t) => t.trim().toLowerCase())
				.filter(Boolean)
		: []

	return {
		id: described.model.id,
		provider: 'hf',
		name,
		description: described.model.description.replace(/\s+/gu, ' ').trim(),
		task: described.model.task,
		category: described.outputType,
		takes: sortMedia(takesSet),
		makes: sortMedia(makesSet),
		unitPrice: null,
		unit: null,
		defaultCredits: credits,
		quotable: credits !== null,
		popularityRank: null,
		releasedAt: null,
		updatedAt: null,
		tags,
		family,
		kind: 'inference',
		license: null,
		fields,
		examples: [],
	}
}

/**
 * Builds the default non-unlim parameter payload for `estimate_*_cost`,
 * supplying only schema-defined defaults/mins/first-options for required
 * non-file parameters (never inventing opaque IDs or fake URLs).
 */
function buildDefaultEstimateInput(args: {
	modelId: string
	outputType: HiggsfieldOutputType
	raw: Record<string, unknown>
}): Record<string, unknown> {
	const { modelId, outputType, raw } = args
	const params: Record<string, unknown> = {
		model: modelId,
		...(outputType !== '3d' ? { use_unlim: false } : {}),
	}
	if (outputType === 'audio') {
		params.prompt = 'test'
	}

	const rawParams = Array.isArray(raw.parameters)
		? raw.parameters.filter(isRecord)
		: []
	for (const param of rawParams) {
		if (param.required !== 'required') continue
		if (typeof param.name !== 'string' || param.name.length === 0) continue
		const name = param.name
		if (SKIP_ESTIMATE_PARAM_NAMES.has(name) || URL_PARAM_RE.test(name)) continue

		if (param.default !== undefined && param.default !== null) {
			params[name] = param.default
		} else if (Array.isArray(param.options) && param.options.length > 0) {
			params[name] = param.options[0]
		} else if (
			param.type === 'number' &&
			typeof param.min === 'number' &&
			Number.isFinite(param.min)
		) {
			params[name] = param.min
		} else if (param.type === 'bool' || param.type === 'boolean') {
			params[name] = false
		}
	}

	return {
		params,
		...(outputType === 'audio' ? { context: 'pica catalog' } : {}),
	}
}

function extractEstimatedCredits(value: unknown): number | null {
	if (!isRecord(value)) return null
	const cost = isRecord(value.cost) ? value.cost : value
	const candidate = cost.credits_exact ?? cost.credits
	if (
		typeof candidate === 'number' &&
		Number.isFinite(candidate) &&
		candidate >= 0
	) {
		return candidate
	}
	return null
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
 * Lists every Higgsfield model across all output types and pages, fetches each
 * model's schema with `models_explore(get)`, and probes `estimate_*_cost` for
 * default-request credits. Free read-only tools only.
 */
export async function collectHiggsfieldCatalog(
	options: CollectHiggsfieldCatalogOptions,
): Promise<CollectHiggsfieldCatalogResult> {
	const concurrency = Math.max(1, options.concurrency ?? 4)
	const paceMs = Math.max(0, options.paceMs ?? 100)
	const now = options.now ?? (() => new Date())
	const estimateCosts = options.estimateCosts ?? true
	const signal = options.signal ?? new AbortController().signal
	const failures: HiggsfieldCatalogFailure[] = []

	// Phase 1: list every page across every output type.
	const seenIds = new Set<string>()
	const listedIds: string[] = []

	for (const type of OUTPUT_TYPES) {
		let after: string | undefined
		for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
			signal.throwIfAborted()
			const outcome = await options.call(
				'models_explore',
				{
					action: 'list',
					type,
					limit: LIST_PAGE_LIMIT,
					...(after ? { after } : {}),
				},
				signal,
			)
			if (outcome.kind !== 'ok') {
				throw new Error(
					`Higgsfield models_explore(list, type=${type}) failed: ${sanitizeReason(outcome.message)}`,
				)
			}
			const value = outcome.value
			if (!isRecord(value) || !Array.isArray(value.items)) {
				throw new Error(
					`Higgsfield models_explore(list, type=${type}) returned an unexpected payload`,
				)
			}
			for (const item of value.items) {
				if (!isRecord(item) || typeof item.id !== 'string') continue
				if (!isValidHiggsfieldModel(item.id)) continue
				if (seenIds.has(item.id)) continue
				seenIds.add(item.id)
				listedIds.push(item.id)
			}
			options.onProgress?.({ phase: 'list', done: listedIds.length })
			const nextToken =
				typeof value.next_page_token === 'string' &&
				value.next_page_token.length > 0
					? value.next_page_token
					: undefined
			if (value.has_more !== true || !nextToken || nextToken === after) break
			after = nextToken
		}
	}

	// Phase 2: fetch full model metadata via `models_explore(get)` for every id.
	const fetchedRaw = new Map<string, Record<string, unknown>>()
	const outputTypes = new Map<string, HiggsfieldOutputType>()
	let getDone = 0

	await runPaced(
		listedIds,
		{ concurrency, paceMs, signal },
		async (modelId) => {
			const outcome = await options.call(
				'models_explore',
				{ action: 'get', model_id: modelId },
				signal,
			)
			if (outcome.kind !== 'ok') {
				failures.push({
					modelId,
					stage: 'get',
					reason: sanitizeReason(outcome.message),
				})
			} else if (!isRecord(outcome.value)) {
				failures.push({
					modelId,
					stage: 'get',
					reason: 'models_explore(get) returned non-object payload',
				})
			} else {
				const parsed = parseHiggsfieldModel(modelId, outcome.value)
				if (!parsed) {
					failures.push({
						modelId,
						stage: 'get',
						reason: 'models_explore(get) payload has no parseable schema',
					})
				} else {
					fetchedRaw.set(modelId, outcome.value)
					outputTypes.set(modelId, parsed.outputType)
				}
			}
			getDone += 1
			options.onProgress?.({
				phase: 'get',
				done: getDone,
				total: listedIds.length,
			})
		},
	)

	// Phase 3: probe default-request credits via `estimate_*_cost`.
	const creditsByModel = new Map<string, number>()
	if (estimateCosts) {
		const validIds = listedIds.filter((id) => fetchedRaw.has(id))
		let estDone = 0

		await runPaced(
			validIds,
			{ concurrency, paceMs, signal },
			async (modelId) => {
				const raw = fetchedRaw.get(modelId)!
				const outputType = outputTypes.get(modelId)!
				const input = buildDefaultEstimateInput({ modelId, outputType, raw })
				const outcome = await options.call(
					ESTIMATE_TOOL[outputType],
					input,
					signal,
				)
				if (outcome.kind === 'ok') {
					const credits = extractEstimatedCredits(outcome.value)
					if (credits !== null) creditsByModel.set(modelId, credits)
				} else if (
					outcome.kind === 'uncertain' ||
					(outcome.kind === 'not_run' && outcome.reason !== 'invalid')
				) {
					failures.push({
						modelId,
						stage: 'estimate',
						reason: sanitizeReason(outcome.message),
					})
				}
				estDone += 1
				options.onProgress?.({
					phase: 'estimate',
					done: estDone,
					total: validIds.length,
				})
			},
		)
	}

	// Assemble provider-neutral models in deterministic order.
	const models: CatalogModel[] = []
	for (const modelId of listedIds) {
		const raw = fetchedRaw.get(modelId)
		if (!raw) continue
		const model = higgsfieldModelToCatalog({
			modelId,
			raw,
			defaultCredits: creditsByModel.get(modelId) ?? null,
		})
		if (!model) {
			failures.push({
				modelId,
				stage: 'get',
				reason: 'models_explore(get) payload could not be converted',
			})
			continue
		}
		models.push(model)
	}

	const quotedCount = models.filter((m) => m.defaultCredits !== null).length
	const snapshot = sortSnapshot({
		version: 1,
		generatedAt: now().toISOString(),
		models,
	})

	return {
		snapshot,
		listed: listedIds.length,
		quotedCount,
		failures,
	}
}
