import type { CatalogMedia, CatalogModel } from '@celados/pica-core/catalog'
import type { HiggsfieldOutputType } from '@celados/pica-higgsfield/schema'
import type { HiggsfieldCall } from '@celados/pica-higgsfield/transport'

import { canonical } from '@celados/pica-core/canonical'
import {
	deriveMedia,
	extractFields,
	sortMedia,
} from '@celados/pica-core/catalog'
import { isRecord } from '@celados/pica-core/pointer'
import { isValidHiggsfieldModel } from '@celados/pica-higgsfield/schema'

import { parseHiggsfieldModel } from './higgsfield-schema.ts'

// Higgsfield model catalog collector for CI / scheduled host.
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
// Higgsfield runs every 6 hours (4 slots per UTC day). Re-estimating one
// quarter of unchanged models per run refreshes every model's default credits
// once a day even when its schema never moves, without hammering estimate_* on
// every run.
const ESTIMATE_SLOTS_PER_DAY = 4
const HOURS_PER_ESTIMATE_SLOT = 24 / ESTIMATE_SLOTS_PER_DAY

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

type HiggsfieldCatalogFailure = {
	modelId: string
	stage: 'list' | 'get' | 'estimate'
	reason: string
}

type CollectHiggsfieldIncrementalOptions = {
	/** Previously published Higgsfield models. */
	previous: readonly CatalogModel[]
	call: HiggsfieldCall
	signal?: AbortSignal
	concurrency?: number
	paceMs?: number
	/** Whether to probe `estimate_*_cost` for new/changed/due models. Defaults to true. */
	estimateCosts?: boolean
	/** When true, also re-probes `estimate_*_cost` for all unchanged models. Defaults to false. */
	reestimateAll?: boolean
	/** Picks this 6-hour slot's daily share of unchanged models to re-estimate. */
	now?: () => Date
	onProgress?: (event: {
		phase: 'list' | 'get' | 'estimate'
		done: number
		total?: number
	}) => void
}

type CollectHiggsfieldIncrementalResult = {
	models: CatalogModel[]
	listed: number
	listComplete: boolean
	listError?: string
	quotedCount: number
	failures: HiggsfieldCatalogFailure[]
}

const sanitizeReason = (reason: string): string =>
	reason
		.replace(/\[account\s+[^\]]+\]\s*/giu, '')
		.replace(/\s+/gu, ' ')
		.trim()

const schemaKeyOf = (
	inputSchema: Record<string, unknown> | null | undefined,
	outputSchema: Record<string, unknown> | null | undefined,
): string =>
	canonical({
		inputSchema: inputSchema ?? null,
		outputSchema: outputSchema ?? null,
	})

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
		inputSchema: described.model.inputSchema,
		outputSchema: described.model.outputSchema ?? null,
	}
}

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

type HiggsfieldListItem = { id: string; raw: Record<string, unknown> }

async function listHiggsfieldModelsPartial(
	call: HiggsfieldCall,
	options: {
		signal: AbortSignal
		onPage?: (info: { count: number }) => void
	},
): Promise<{
	items: HiggsfieldListItem[]
	complete: boolean
	error?: string
}> {
	const seenIds = new Set<string>()
	const items: HiggsfieldListItem[] = []

	for (const type of OUTPUT_TYPES) {
		let after: string | undefined
		for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
			if (options.signal.aborted) {
				return {
					items,
					complete: false,
					error: sanitizeReason(String(options.signal.reason ?? 'aborted')),
				}
			}
			const outcome = await call(
				'models_explore',
				{
					action: 'list',
					type,
					limit: LIST_PAGE_LIMIT,
					...(after ? { after } : {}),
				},
				options.signal,
			)
			if (outcome.kind !== 'ok') {
				return {
					items,
					complete: false,
					error: `Higgsfield models_explore(list, type=${type}) failed: ${sanitizeReason(outcome.message)}`,
				}
			}
			const value = outcome.value
			if (!isRecord(value) || !Array.isArray(value.items)) {
				return {
					items,
					complete: false,
					error: `Higgsfield models_explore(list, type=${type}) returned an unexpected payload`,
				}
			}
			for (const item of value.items) {
				if (!isRecord(item) || typeof item.id !== 'string') continue
				if (!isValidHiggsfieldModel(item.id)) continue
				if (seenIds.has(item.id)) continue
				seenIds.add(item.id)
				items.push({ id: item.id, raw: item })
			}
			options.onPage?.({ count: items.length })
			const nextToken =
				typeof value.next_page_token === 'string' &&
				value.next_page_token.length > 0
					? value.next_page_token
					: undefined
			if (value.has_more !== true) break
			if (!nextToken || nextToken === after || page + 1 === MAX_LIST_PAGES)
				return {
					items,
					complete: false,
					error: `Higgsfield models_explore(list, type=${type}) stopped before its last page`,
				}
			after = nextToken
		}
	}

	return { items, complete: true }
}

/**
 * Incrementally collects Higgsfield's catalog starting from `previous`:
 * - Reuses full inline schemas returned by `models_explore(list)` (falling back
 *   to `models_explore(get)` only when a list entry lacks schema fields and is
 *   not already cached).
 * - Calls `estimate_*_cost` for new/schema-changed models AND for this 6-hour
 *   slot's quarter of unchanged models (or all when `reestimateAll` is set),
 *   so price changes that happen without a schema change are picked up once a
 *   day.
 * - Never erases a known price or schema, and never drops unseen models unless
 *   the list reached its final page across all 4 output types.
 */
export async function collectHiggsfieldCatalogIncremental(
	options: CollectHiggsfieldIncrementalOptions,
): Promise<CollectHiggsfieldIncrementalResult> {
	const concurrency = Math.max(1, options.concurrency ?? 4)
	const paceMs = Math.max(0, options.paceMs ?? 100)
	const estimateCosts = options.estimateCosts ?? true
	const reestimateAll = options.reestimateAll ?? false
	const signal = options.signal ?? new AbortController().signal
	const failures: HiggsfieldCatalogFailure[] = []

	const prevById = new Map<string, CatalogModel>()
	for (const model of options.previous) {
		if (model.provider === 'hf') prevById.set(model.id, model)
	}

	const list = await listHiggsfieldModelsPartial(options.call, {
		signal,
		onPage: (info) => options.onProgress?.({ phase: 'list', done: info.count }),
	})
	if (!list.complete && list.error) {
		failures.push({ modelId: '*', stage: 'list', reason: list.error })
	}

	const parsedItems = new Map<
		string,
		{
			raw: Record<string, unknown>
			outputType: HiggsfieldOutputType
			changed: boolean
		}
	>()
	const needsGet: string[] = []

	for (const item of list.items) {
		const prev = prevById.get(`hf:${item.id}`)
		const parsed = parseHiggsfieldModel(item.id, item.raw)
		if (parsed) {
			const changed =
				!prev ||
				!prev.inputSchema ||
				schemaKeyOf(prev.inputSchema, prev.outputSchema) !==
					schemaKeyOf(parsed.model.inputSchema, parsed.model.outputSchema)
			parsedItems.set(item.id, {
				raw: item.raw,
				outputType: parsed.outputType,
				changed,
			})
		} else if (!prev || !prev.inputSchema) {
			needsGet.push(item.id)
		}
	}

	// Only call `models_explore(get)` for minimal list items that lack cached schemas.
	if (needsGet.length > 0) {
		let getDone = 0
		await runPaced(
			needsGet,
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
						parsedItems.set(modelId, {
							raw: outcome.value,
							outputType: parsed.outputType,
							changed: true,
						})
					}
				}
				getDone += 1
				options.onProgress?.({
					phase: 'get',
					done: getDone,
					total: needsGet.length,
				})
			},
		)
	}

	// Probe `estimate_*_cost` for new/changed models plus this 6-hour slot's
	// quarter of unchanged models (or all when `reestimateAll` is set).
	// Prices can move without a schema change, so every unchanged model is
	// re-estimated once a day across the 4 UTC slots (00/06/12/18).
	const creditsByModel = new Map<string, number>()
	if (estimateCosts) {
		const slot = Math.floor(
			(options.now?.() ?? new Date()).getUTCHours() / HOURS_PER_ESTIMATE_SLOT,
		)
		const changedIds: string[] = []
		const unchangedIds: string[] = []
		for (const [id, entry] of parsedItems) {
			if (entry.changed) changedIds.push(id)
			else unchangedIds.push(id)
		}
		unchangedIds.sort()
		const dueUnchanged = reestimateAll
			? unchangedIds
			: unchangedIds.filter(
					(_, index) => index % ESTIMATE_SLOTS_PER_DAY === slot,
				)
		const toEstimate = [...changedIds, ...dueUnchanged]
		let estDone = 0

		await runPaced(
			toEstimate,
			{ concurrency, paceMs, signal },
			async (modelId) => {
				const entry = parsedItems.get(modelId)!
				const input = buildDefaultEstimateInput({
					modelId,
					outputType: entry.outputType,
					raw: entry.raw,
				})
				const outcome = await options.call(
					ESTIMATE_TOOL[entry.outputType],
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
					total: toEstimate.length,
				})
			},
		)
	}

	// Assemble models, preserving previous prices/schemas on failure and never
	// dropping unseen models on a cut-short list.
	const models: CatalogModel[] = []
	const seenIds = new Set<string>()
	for (const item of list.items) {
		const fullId = `hf:${item.id}`
		seenIds.add(fullId)
		const prev = prevById.get(fullId)
		const parsed = parsedItems.get(item.id)
		if (parsed) {
			const credits =
				creditsByModel.get(item.id) ?? prev?.defaultCredits ?? null
			const converted = higgsfieldModelToCatalog({
				modelId: item.id,
				raw: parsed.raw,
				defaultCredits: credits,
			})
			if (converted) {
				models.push(converted)
				continue
			}
		}
		if (prev) models.push(prev)
	}

	if (!list.complete) {
		for (const [id, prev] of prevById) {
			if (!seenIds.has(id)) models.push(prev)
		}
	}

	const quotedCount = models.filter((m) => m.defaultCredits !== null).length
	return {
		models,
		listed: list.items.length,
		listComplete: list.complete,
		...(list.error ? { listError: list.error } : {}),
		quotedCount,
		failures,
	}
}
