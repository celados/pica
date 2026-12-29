import type { RateCard } from '@celados/pica-core/pricing'
import type {
	Prepared,
	PreparedRequest,
	Provider,
	ProviderRequest,
	SubmitTurn,
	Submitted,
	Ticket,
	Wire,
} from '@celados/pica-core/provider'
import type { Model } from '@celados/pica-core/types'

import { isFileRef } from '@celados/pica-core/file'
import { extensionOf, normalizeMediaType } from '@celados/pica-core/media-type'
import { isRecord } from '@celados/pica-core/pointer'
import { costNanoUsd, quoteOf } from '@celados/pica-core/pricing'
import { isSafePublicHttpsUrl } from '@celados/pica-core/public-url'

import type { CallOutcome, HiggsfieldCall } from './transport.ts'

import { extractHiggsfieldDelivery, parseJobStatus } from './delivery.ts'
import {
	isHiggsfieldOutputType,
	isValidHiggsfieldModel,
	parseHiggsfieldModel,
	type DescribedHiggsfieldModel,
	type HiggsfieldOutputType,
} from './schema.ts'

// Higgsfield `Provider` adapter (`hf:<account>`, prefix `hf`).
// Web APIs only: the transport `call(tool, input, signal)` is injected.

const SPEC_CACHE_TTL_MS = 5 * 60_000
const SPEC_CACHE_MAX_ENTRIES = 100
const SUBMIT_TIMEOUT_MS = 45_000
const SIGNED_URL_TTL_SECONDS = 24 * 60 * 60
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024
const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

export type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>

export type HiggsfieldProviderOptions = {
	/** Account label (e.g. `'main'`), forming `Provider.id = 'hf:<account>'`. */
	account: string
	/** Injected transport bound to this single account. */
	call: HiggsfieldCall
	/** Conversion factor from Higgsfield credits to USD. */
	usdPerCredit: number
	/** Injectable fetch for presigned HTTP PUT uploads (defaults to global fetch). */
	fetch?: FetchLike
	/** Injectable clock for rate card dates and cache TTLs. */
	now?: () => Date
}

type PreparedHiggsfieldRequest = {
	model: string
	outputType: HiggsfieldOutputType
	input: Record<string, unknown>
}

const GENERATE_TOOL: Readonly<Record<HiggsfieldOutputType, string>> = {
	image: 'generate_image',
	video: 'generate_video',
	audio: 'generate_audio',
	'3d': 'generate_3d',
}

const ESTIMATE_TOOL: Readonly<Record<HiggsfieldOutputType, string>> = {
	image: 'estimate_image_cost',
	video: 'estimate_video_cost',
	audio: 'estimate_audio_cost',
	'3d': 'estimate_3d_cost',
}

const ACCOUNT_ERROR_RE =
	/insufficient\s+credit|not enough credit|out of credit|credits?\s+(?:exhausted|shortfall|balance|required|limit)|billing|payment\s+required|show_plans_and_credits|unauthorized|unauthenticated|sign\s+in|reauth|login\s+required|account\s+(?:locked|suspended|disabled)|workspace\s+credit\s+limit/iu

const BUSY_ERROR_RE =
	/rate\s*limit|too many requests|concurrent|concurrency|parallel\s+(?:limit|jobs?|generations?)|queue\s+(?:full|limit)|try\s+again\s+later|\b429\b|overloaded|temporarily\s+unavailable/iu

const REJECTED_ERROR_RE =
	/invalid\s+(?:request|param|input|argument|value|model|aspect|duration|media)|unknown\s+model|not\s+in\s+allowed\s+options|missing\s+required|unsupported|validation\s+(?:error|failed)|no\s+job\s+submitted|cannot\s+be\s+combined|mutually\s+exclusive|must\s+be\b|bad\s+request|\b400\b|\b422\b|content\s+policy|safety\s+system|\bnsfw\b|prohibited/iu

const MODEL_NOT_FOUND_RE = /model\s+not\s+found|unknown\s+model|not\s+found/iu

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error)

function abortIfNeeded(signal: AbortSignal): void {
	if (signal.aborted) {
		throw signal.reason ?? new DOMException('Aborted', 'AbortError')
	}
}

function parsePrepared(prepared: PreparedRequest): PreparedHiggsfieldRequest {
	const model = prepared.model
	const outputType = prepared.outputType
	const input = prepared.input
	if (typeof model !== 'string' || !isValidHiggsfieldModel(model)) {
		throw new Error(`Invalid prepared Higgsfield model: ${String(model)}`)
	}
	if (!isHiggsfieldOutputType(outputType)) {
		throw new Error(
			`Invalid prepared Higgsfield outputType: ${String(outputType)}`,
		)
	}
	if (!isRecord(input)) {
		throw new Error('Prepared Higgsfield request input must be an object')
	}
	return { model, outputType, input }
}

/**
 * Strips unuploaded `{ $file }` references from input before calling
 * `estimate_*_cost` (prepare must upload nothing). Reports whether any file
 * was stripped so the quote bound degrades from `exact` to `estimate`.
 */
function stripFilesForEstimate(input: Record<string, unknown>): {
	params: Record<string, unknown>
	strippedFiles: boolean
} {
	let strippedFiles = false
	const out: Record<string, unknown> = {}

	for (const entry of Object.entries(input)) {
		const key = entry[0]
		const value = entry[1]
		if (key === 'medias' && Array.isArray(value)) {
			const kept: unknown[] = []
			for (const item of value) {
				if (isRecord(item) && isFileRef(item.value)) {
					strippedFiles = true
					continue
				}
				kept.push(item)
			}
			if (kept.length > 0) out.medias = kept
			continue
		}
		if (isFileRef(value)) {
			strippedFiles = true
			continue
		}
		if (Array.isArray(value)) {
			const kept: unknown[] = []
			for (const item of value) {
				if (isFileRef(item)) {
					strippedFiles = true
					continue
				}
				kept.push(item)
			}
			if (kept.length > 0 || value.length === 0) out[key] = kept
			continue
		}
		out[key] = value
	}

	return { params: out, strippedFiles }
}

function estimateCreditsOf(value: unknown): number | null {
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

function confirmTypeOf(
	contentType: string,
	serverType: unknown,
): 'image' | 'video' | 'audio' | 'file' {
	if (
		serverType === 'image' ||
		serverType === 'video' ||
		serverType === 'audio' ||
		serverType === 'file'
	) {
		return serverType
	}
	const mime = normalizeMediaType(contentType)
	if (mime.startsWith('image/')) return 'image'
	if (mime.startsWith('video/')) return 'video'
	if (mime.startsWith('audio/')) return 'audio'
	return 'file'
}

function parseMediaUploadResponse(value: unknown): {
	uploadUrl: string
	mediaId: string
	url?: string
	type?: unknown
} {
	const root = isRecord(value) ? value : null
	const first =
		root && Array.isArray(root.uploads) && isRecord(root.uploads[0])
			? root.uploads[0]
			: root && Array.isArray(root.files) && isRecord(root.files[0])
				? root.files[0]
				: root
	if (!first) throw new Error('media_upload returned an invalid payload')

	const uploadUrl =
		typeof first.upload_url === 'string'
			? first.upload_url
			: typeof first.uploadUrl === 'string'
				? first.uploadUrl
				: null
	const mediaId =
		typeof first.media_id === 'string'
			? first.media_id
			: typeof first.id === 'string'
				? first.id
				: null
	const url =
		typeof first.url === 'string'
			? first.url
			: typeof first.file_url === 'string'
				? first.file_url
				: typeof first.public_url === 'string'
					? first.public_url
					: undefined

	if (!uploadUrl || !isSafePublicHttpsUrl(uploadUrl)) {
		throw new Error('media_upload did not return a safe HTTPS upload_url')
	}
	if (!mediaId) {
		throw new Error('media_upload did not return a media_id')
	}
	return {
		uploadUrl,
		mediaId,
		...(url && isSafePublicHttpsUrl(url) ? { url } : {}),
		type: first.type,
	}
}

function parseMediaConfirmResponse(
	value: unknown,
	fallbackMediaId: string,
	fallbackUrl?: string,
): { mediaId: string; url?: string } {
	const root = isRecord(value) ? value : null
	const first =
		root && Array.isArray(root.confirmed) && isRecord(root.confirmed[0])
			? root.confirmed[0]
			: root && Array.isArray(root.medias) && isRecord(root.medias[0])
				? root.medias[0]
				: root
	const mediaId =
		(first && typeof first.media_id === 'string' && first.media_id) ||
		(first && typeof first.id === 'string' && first.id) ||
		fallbackMediaId
	const rawUrl =
		(first && typeof first.url === 'string' && first.url) ||
		(first && typeof first.file_url === 'string' && first.file_url) ||
		fallbackUrl
	return {
		mediaId,
		...(rawUrl && isSafePublicHttpsUrl(rawUrl) ? { url: rawUrl } : {}),
	}
}

async function readStreamBytes(
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal,
): Promise<Uint8Array> {
	const reader = stream.getReader()
	const chunks: Uint8Array[] = []
	let total = 0
	const onAbort = () => {
		void reader.cancel(signal.reason).catch(() => {})
	}
	signal.addEventListener('abort', onAbort, { once: true })
	try {
		for (;;) {
			abortIfNeeded(signal)
			const next = await reader.read()
			if (next.done) break
			total += next.value.byteLength
			if (total > MAX_UPLOAD_BYTES) {
				throw new Error(`Input file exceeds upload limit (${MAX_UPLOAD_BYTES})`)
			}
			chunks.push(next.value)
		}
	} finally {
		signal.removeEventListener('abort', onAbort)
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

type UploadedMedia = { mediaId: string; url?: string }

type ResolvedInputs =
	| { ok: true; input: Record<string, unknown> }
	| { ok: false; submitted: Submitted }

/**
 * Uploads every `{ $file }` needed for this submit to this single account
 * (`media_upload` → HTTP `PUT` → `media_confirm`), deduplicated by sha256.
 * `medias[].value` receives `media_id`; URL fields receive a signed or uploaded
 * HTTPS URL. Runs strictly before the gate so failures cost nothing.
 */
async function resolveInputFiles(args: {
	input: Record<string, unknown>
	turn: SubmitTurn
	call: HiggsfieldCall
	fetchImpl: FetchLike
}): Promise<ResolvedInputs> {
	const { input, turn, call, fetchImpl } = args
	const uploaded = new Map<string, UploadedMedia>()
	const signedUrls = new Map<string, string>()

	const uploadOnce = async (
		sha256: string,
	): Promise<
		{ ok: true; media: UploadedMedia } | { ok: false; submitted: Submitted }
	> => {
		const existing = uploaded.get(sha256)
		if (existing) return { ok: true, media: existing }
		abortIfNeeded(turn.signal)

		const file = turn.files[sha256]
		if (!file) throw new Error(`Missing input file for sha256 ${sha256}`)

		const ext = extensionOf(file.contentType) ?? '.bin'
		const filename = `${sha256.slice(0, 16)}${ext}`

		const initOutcome = await call(
			'media_upload',
			{
				method: 'upload_url',
				filename,
				content_type: file.contentType,
			},
			turn.signal,
		)
		if (initOutcome.kind === 'not_run') {
			if (initOutcome.reason === 'auth' || initOutcome.reason === 'missing') {
				return {
					ok: false,
					submitted: { kind: 'account', message: initOutcome.message },
				}
			}
			throw new Error(initOutcome.message)
		}
		if (initOutcome.kind !== 'ok') {
			throw new Error(`Higgsfield media_upload failed: ${initOutcome.message}`)
		}

		const init = parseMediaUploadResponse(initOutcome.value)
		abortIfNeeded(turn.signal)

		const stream = await file.open()
		const bytes = await readStreamBytes(stream, turn.signal)
		abortIfNeeded(turn.signal)

		const body = new Uint8Array(bytes.byteLength)
		body.set(bytes)
		const putResponse = await fetchImpl(init.uploadUrl, {
			method: 'PUT',
			headers: { 'Content-Type': file.contentType },
			body,
			signal: turn.signal,
			redirect: 'error',
		})
		if (!putResponse.ok) {
			const detail = await putResponse.text().catch(() => '')
			throw new Error(
				`Higgsfield media upload PUT failed (HTTP ${putResponse.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`,
			)
		}
		abortIfNeeded(turn.signal)

		const confirmOutcome = await call(
			'media_confirm',
			{
				type: confirmTypeOf(file.contentType, init.type),
				media_id: init.mediaId,
			},
			turn.signal,
		)
		if (confirmOutcome.kind === 'not_run') {
			if (
				confirmOutcome.reason === 'auth' ||
				confirmOutcome.reason === 'missing'
			) {
				return {
					ok: false,
					submitted: { kind: 'account', message: confirmOutcome.message },
				}
			}
			throw new Error(confirmOutcome.message)
		}
		if (confirmOutcome.kind !== 'ok') {
			throw new Error(
				`Higgsfield media_confirm failed: ${confirmOutcome.message}`,
			)
		}

		const confirmed = parseMediaConfirmResponse(
			confirmOutcome.value,
			init.mediaId,
			init.url,
		)
		uploaded.set(sha256, confirmed)
		return { ok: true, media: confirmed }
	}

	const urlForFile = async (
		sha256: string,
	): Promise<
		{ ok: true; url: string } | { ok: false; submitted: Submitted }
	> => {
		const cached = signedUrls.get(sha256)
		if (cached) return { ok: true, url: cached }
		abortIfNeeded(turn.signal)

		const file = turn.files[sha256]
		if (!file) throw new Error(`Missing input file for sha256 ${sha256}`)
		if (file.sign) {
			const signed = await file.sign(SIGNED_URL_TTL_SECONDS)
			abortIfNeeded(turn.signal)
			signedUrls.set(sha256, signed)
			return { ok: true, url: signed }
		}

		const result = await uploadOnce(sha256)
		if (!result.ok) return result
		if (!result.media.url) {
			throw new Error(
				`Higgsfield media_upload for ${sha256.slice(0, 12)} did not return a public URL`,
			)
		}
		signedUrls.set(sha256, result.media.url)
		return { ok: true, url: result.media.url }
	}

	let refusal: Submitted | null = null

	const rewrite = async (
		value: unknown,
		inMediasValue: boolean,
	): Promise<unknown> => {
		if (refusal) return value
		if (isFileRef(value)) {
			if (inMediasValue) {
				const result = await uploadOnce(value.$file)
				if (!result.ok) {
					refusal = result.submitted
					return value
				}
				return result.media.mediaId
			}
			const result = await urlForFile(value.$file)
			if (!result.ok) {
				refusal = result.submitted
				return value
			}
			return result.url
		}
		if (Array.isArray(value)) {
			const out: unknown[] = []
			for (const item of value) {
				out.push(await rewrite(item, false))
				if (refusal) return out
			}
			return out
		}
		if (isRecord(value)) {
			const out: Record<string, unknown> = {}
			for (const entry of Object.entries(value)) {
				const key = entry[0]
				const child = entry[1]
				if (key === 'medias' && Array.isArray(child)) {
					const items: unknown[] = []
					for (const mediaItem of child) {
						if (isRecord(mediaItem)) {
							const nextItem: Record<string, unknown> = {}
							for (const mEntry of Object.entries(mediaItem)) {
								nextItem[mEntry[0]] = await rewrite(
									mEntry[1],
									mEntry[0] === 'value',
								)
								if (refusal) return out
							}
							items.push(nextItem)
						} else {
							items.push(await rewrite(mediaItem, false))
						}
						if (refusal) return out
					}
					out.medias = items
				} else {
					out[key] = await rewrite(child, false)
					if (refusal) return out
				}
			}
			return out
		}
		return value
	}

	const resolved = (await rewrite(input, false)) as Record<string, unknown>
	if (refusal) return { ok: false, submitted: refusal }
	return { ok: true, input: resolved }
}

function extractJobId(value: unknown): string | null {
	if (!isRecord(value)) return null
	const direct = [value.job_id, value.jobId, value.id]
	for (const candidate of direct) {
		if (typeof candidate === 'string' && UUID_PATTERN.test(candidate.trim())) {
			return candidate.trim()
		}
	}
	for (const nestedKey of ['generation', 'job']) {
		const nested = value[nestedKey]
		if (isRecord(nested)) {
			const id = extractJobId(nested)
			if (id) return id
		}
	}
	if (isRecord(value.wait_args) && Array.isArray(value.wait_args.jobs)) {
		const first = value.wait_args.jobs[0]
		if (isRecord(first)) {
			const id = extractJobId(first)
			if (id) return id
		}
	}
	if (Array.isArray(value.jobs) && isRecord(value.jobs[0])) {
		const id = extractJobId(value.jobs[0])
		if (id) return id
	}
	if (
		Array.isArray(value.job_ids) &&
		typeof value.job_ids[0] === 'string' &&
		UUID_PATTERN.test(value.job_ids[0].trim())
	) {
		return value.job_ids[0].trim()
	}
	return null
}

function classifyToolError(message: string): Submitted {
	if (ACCOUNT_ERROR_RE.test(message)) return { kind: 'account', message }
	if (BUSY_ERROR_RE.test(message)) return { kind: 'busy', message }
	if (REJECTED_ERROR_RE.test(message)) return { kind: 'rejected', message }
	// Unrecognized tool error after the gate: could have submitted, never retry.
	return { kind: 'unknown', reason: message }
}

function parseSubmitOutcome(
	outcome: CallOutcome,
	usdPerCredit: number,
): Submitted {
	switch (outcome.kind) {
		case 'not_run':
			switch (outcome.reason) {
				case 'auth':
				case 'missing':
					return { kind: 'account', message: outcome.message }
				case 'connect':
					return { kind: 'busy', message: outcome.message }
				case 'invalid':
					return { kind: 'rejected', message: outcome.message }
				default: {
					const _exhaustive: never = outcome.reason
					return _exhaustive
				}
			}
		case 'uncertain':
			return { kind: 'unknown', reason: outcome.message }
		case 'tool_error':
			return classifyToolError(outcome.message)
		case 'ok': {
			const val = outcome.value
			if (isRecord(val)) {
				// Higgsfield returns `unlim_choice` without submitting a job.
				if ('unlim_choice' in val || val.status === 'unlim_choice') {
					return {
						kind: 'rejected',
						message:
							'Higgsfield returned unlim_choice instead of submitting a job.',
					}
				}
				const jobId = extractJobId(val)
				if (jobId) {
					const generation = isRecord(val.generation) ? val.generation : null
					if (
						generation &&
						typeof generation.status === 'string' &&
						generation.status.toLowerCase() === 'completed'
					) {
						const delivered = extractHiggsfieldDelivery(
							generation,
							usdPerCredit,
						)
						if (delivered.files.length > 0) {
							return { kind: 'done', ...delivered }
						}
					}
					const ticket: Ticket = { id: jobId }
					return { kind: 'accepted', ticket }
				}
				// Billing/recovery refusal returned as structured data without a job id.
				if (
					val.recovery_tool === 'show_plans_and_credits' ||
					(typeof val.error === 'string' && ACCOUNT_ERROR_RE.test(val.error))
				) {
					return {
						kind: 'account',
						message:
							typeof val.message === 'string'
								? val.message
								: typeof val.error === 'string'
									? val.error
									: 'Higgsfield account has insufficient credits.',
					}
				}
			}
			return {
				kind: 'unknown',
				reason:
					'Higgsfield generate response did not contain a recognizable job id.',
			}
		}
		default: {
			const _exhaustive: never = outcome
			return _exhaustive
		}
	}
}

/**
 * Creates a `Provider` adapter for Higgsfield (`hf:<account>`, prefix `hf`).
 * All MCP calls go through the injected `call(tool, input, signal)` transport.
 */
export function createHiggsfieldProvider(
	options: HiggsfieldProviderOptions,
): Provider {
	const account = options.account.trim()
	if (!account) throw new Error('Higgsfield account name must not be empty')
	const { call, usdPerCredit } = options
	if (!Number.isFinite(usdPerCredit) || usdPerCredit < 0) {
		throw new Error('usdPerCredit must be a non-negative finite number')
	}
	const fetchImpl = options.fetch ?? fetch
	const now = options.now ?? (() => new Date())
	const modelCache = new Map<
		string,
		{ described: DescribedHiggsfieldModel; expiresAt: number }
	>()

	const describeDetailed = async (
		model: string,
		signal: AbortSignal,
	): Promise<DescribedHiggsfieldModel | null> => {
		if (!isValidHiggsfieldModel(model)) return null
		const ts = now().getTime()
		const cached = modelCache.get(model)
		if (cached && cached.expiresAt > ts) return cached.described

		const outcome = await call(
			'models_explore',
			{ action: 'get', model_id: model },
			signal,
		)
		if (outcome.kind === 'tool_error') {
			if (MODEL_NOT_FOUND_RE.test(outcome.message)) return null
			throw new Error(`Higgsfield models_explore failed: ${outcome.message}`)
		}
		if (outcome.kind !== 'ok') {
			throw new Error(`Higgsfield models_explore failed: ${outcome.message}`)
		}

		const described = parseHiggsfieldModel(model, outcome.value)
		if (!described) return null

		if (modelCache.size >= SPEC_CACHE_MAX_ENTRIES) {
			const oldest = modelCache.keys().next().value
			if (oldest !== undefined) modelCache.delete(oldest)
		}
		modelCache.set(model, { described, expiresAt: ts + SPEC_CACHE_TTL_MS })
		return described
	}

	const describe = async (
		model: string,
		signal: AbortSignal,
	): Promise<Model | null> => {
		const described = await describeDetailed(model, signal)
		return described ? described.model : null
	}

	const prepare = async (
		request: ProviderRequest,
		signal: AbortSignal,
	): Promise<Prepared> => {
		const model = request.model
		if (!isValidHiggsfieldModel(model)) {
			throw new Error(`Invalid Higgsfield model: ${model}`)
		}
		const described = await describeDetailed(model, signal)
		if (!described) {
			throw new Error(`Unknown Higgsfield model: ${model}`)
		}

		const preparedRequest: PreparedHiggsfieldRequest = {
			model,
			outputType: described.outputType,
			input: request.input,
		}

		const { params: stripped, strippedFiles } = stripFilesForEstimate(
			request.input,
		)
		const estimateParams: Record<string, unknown> = {
			...stripped,
			model,
			...(described.outputType !== '3d' ? { use_unlim: false } : {}),
		}
		const estimateInput: Record<string, unknown> = {
			params: estimateParams,
			...(described.outputType === 'audio'
				? { context: 'pica cost estimate' }
				: {}),
		}

		const outcome = await call(
			ESTIMATE_TOOL[described.outputType],
			estimateInput,
			signal,
		)
		if (outcome.kind === 'tool_error') {
			// Model does not support cost estimation or requires uploaded media first.
			return { request: preparedRequest, price: null }
		}
		if (outcome.kind !== 'ok') {
			throw new Error(`Higgsfield cost estimate failed: ${outcome.message}`)
		}

		const credits = estimateCreditsOf(outcome.value)
		if (credits === null) {
			return { request: preparedRequest, price: null }
		}

		const day = now().toISOString().slice(0, 10)
		const rateCard: RateCard = {
			version: `hf:${model}:${day}`,
			source: {
				provider: 'hf',
				url: `https://higgsfield.ai/models/${model}`,
				verifiedAt: day,
			},
			baseUsd: 0,
			rates: [{ meter: 'credit', unitUsd: usdPerCredit }],
		}
		const quote = quoteOf(rateCard, {
			usage: [{ meter: 'credit', quantity: credits }],
			bound: strippedFiles ? 'estimate' : 'exact',
		})
		return {
			request: preparedRequest,
			price: { quote, rateCard },
		}
	}

	const measure: Provider['measure'] = (price, _request, outcome) => {
		const credits = outcome.providerUsage?.credits
		if (typeof credits !== 'number' || !Number.isFinite(credits) || credits < 0)
			return null
		return costNanoUsd(price.rateCard, [{ meter: 'credit', quantity: credits }])
	}

	const submit = async (
		prepared: PreparedRequest,
		turn: SubmitTurn,
	): Promise<Submitted> => {
		const { model, outputType, input } = parsePrepared(prepared)
		abortIfNeeded(turn.signal)

		const resolved = await resolveInputFiles({
			input,
			turn,
			call,
			fetchImpl,
		})
		if (!resolved.ok) return resolved.submitted

		abortIfNeeded(turn.signal)

		// Prepare every value synchronously before the gate so zero awaits occur
		// between `turn.send(wire)` and starting the paid generate call.
		const tool = GENERATE_TOOL[outputType]
		const sendParams: Record<string, unknown> = {
			...resolved.input,
			model,
			...(outputType !== '3d' ? { use_unlim: false } : {}),
		}
		const generateInput: Record<string, unknown> = { params: sendParams }
		const wire: Wire = {
			model,
			outputType,
			tool,
			input: resolved.input,
		}
		// Once sent, the request must never be aborted by `turn.signal`.
		const submitSignal = AbortSignal.timeout(SUBMIT_TIMEOUT_MS)

		turn.send(wire)
		let callPromise: Promise<CallOutcome>
		try {
			callPromise = call(tool, generateInput, submitSignal)
		} catch (error) {
			return { kind: 'unknown', reason: messageOf(error) }
		}

		let outcome: CallOutcome
		try {
			outcome = await callPromise
		} catch (error) {
			return { kind: 'unknown', reason: messageOf(error) }
		}
		return parseSubmitOutcome(outcome, usdPerCredit)
	}

	const poll: Provider['poll'] = async (_wire, ticket, signal) => {
		if (!ticket.id || !ticket.id.trim()) {
			return { kind: 'no_answer', reason: 'ticket is missing job id' }
		}
		let outcome: CallOutcome
		try {
			outcome = await call('job_status', { jobId: ticket.id }, signal)
		} catch (error) {
			return { kind: 'no_answer', reason: messageOf(error) }
		}
		if (outcome.kind !== 'ok') {
			return { kind: 'no_answer', reason: outcome.message }
		}
		return parseJobStatus(outcome.value, usdPerCredit)
	}

	return {
		id: `hf:${account}`,
		prefix: 'hf',
		describe,
		prepare,
		measure,
		submit,
		poll,
		recover: {
			kind: 'lookup',
			// Read-only inspection of `show_generations` and `job_status` (including
			// `raw_data: true`) shows no `run_id` field and server-normalized `params`
			// (filled defaults, coerced media roles, random seed). Nothing identifies
			// a submitted request reliably without risking a wrong claim; returning []
			// keeps an ambiguous submit in `unknown`.
			lookup: async () => [],
		},
	}
}
