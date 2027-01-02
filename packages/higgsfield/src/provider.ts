import type { RateCard } from '@celados/pica-core/pricing'
import type {
	Balance,
	Prepared,
	PreparedRequest,
	Provider,
	ProviderRequest,
	SubmitTurn,
	Submitted,
	Wire,
} from '@celados/pica-core/provider'
import type { CallOutcome, McpCall } from '@celados/pica-mcpx/transport'

import { isFileRef } from '@celados/pica-core/file'
import { extensionOf, normalizeMediaType } from '@celados/pica-core/media-type'
import { isRecord } from '@celados/pica-core/pointer'
import { costNanoUsd, quoteOf } from '@celados/pica-core/pricing'
import { isSafePublicHttpsUrl } from '@celados/pica-core/public-url'
import { messageOf } from '@celados/pica-core/words'

import { parseJobStatus } from './delivery.ts'
import {
	isHiggsfieldOutputType,
	isValidHiggsfieldModel,
	type HiggsfieldOutputType,
} from './schema.ts'
import { withContext } from './tools.ts'

// Higgsfield `Provider` adapter (`hf:<account>`, prefix `hf`).
// Web APIs only: the transport `call(tool, input, signal)` is injected.

const SUBMIT_TIMEOUT_MS = 45_000
const READ_TIMEOUT_MS = 30_000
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
	call: McpCall
	/** Conversion factor from Higgsfield credits to USD. */
	usdPerCredit: number
	/** Injectable fetch for presigned HTTP PUT uploads (defaults to global fetch). */
	fetch?: FetchLike
	/** Injectable clock for rate card dates and cache TTLs. */
	now?: () => Date
	/** How long a free read may take: a quote, the balance, a job's status. */
	readTimeoutMs?: number
}

export function probeHiggsfield(
	call: McpCall,
	signal: AbortSignal,
): Promise<CallOutcome> {
	return withContext(call)(
		'models_explore',
		{ action: 'list', limit: 1 },
		signal,
	)
}

type PreparedHiggsfieldRequest = {
	model: string
	outputType: HiggsfieldOutputType
	input: Record<string, unknown>
	/** What the vendor said it costs; null when it could not say. */
	credits: number | null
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

const NOT_TAKEN_RE = /no\s+job\s+(?:was\s+)?submitted/iu

/**
 * Something broke on the way, whatever else the text speaks of: "timeout waiting
 * for concurrent job status" is no refusal, and sending again may pay twice.
 */
const UNCLEAR_ERROR_RE =
	/time[ds]?[\s-]*out|connection\s+(?:was\s+)?(?:reset|closed|lost|refused|aborted)|socket|\becon\w+|aborted|internal\s+(?:server\s+)?error|upstream|gateway|unavailable|failed\s+to\s+(?:read|fetch|record|charge|save)/iu

const ACCOUNT_ERROR_RE =
	/insufficient\s+credit|not enough credit|out of credit|credits?\s+(?:exhausted|shortfall|balance|required|limit)|payment\s+required|show_plans_and_credits|unauthorized|unauthenticated|sign\s+in|reauth|login\s+required|account\s+(?:locked|suspended|disabled)|workspace\s+credit\s+limit/iu

const BUSY_ERROR_RE =
	/rate\s*limit|too many (?:requests|concurrent)|concurren(?:t|cy)\s+(?:\w+\s+)?limit|limit\s+(?:of|for|on)\s+concurrent|parallel\s+(?:limit|jobs?|generations?)|queue\s+(?:full|limit)/iu

const REJECTED_ERROR_RE =
	/invalid\s+(?:request|param|input|argument|value|model|aspect|duration|media)|unknown\s+model|not\s+in\s+allowed\s+options|missing\s+required|unsupported|validation\s+(?:error|failed)|no\s+job\s+submitted|cannot\s+be\s+combined|mutually\s+exclusive|must\s+be\b|bad\s+request|content\s+policy|safety\s+system|\bnsfw\b|prohibited/iu

const MAX_SAID = 400

/** What comes after it is advice on Higgsfield's own tools, of no use here. */
const firstParagraphOf = (message: string) =>
	message
		.replace(/^\[account [^\]]*\]\s*/u, '')
		.split(/\n\s*\n/u)[0]!
		.replaceAll(/\s+/gu, ' ')
		.trim()
		.slice(0, MAX_SAID)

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
	const credits = prepared.credits
	return {
		model,
		outputType,
		input,
		credits: typeof credits === 'number' ? credits : null,
	}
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

function mediaKindOf(
	contentType: string,
): 'image' | 'video' | 'audio' | 'file' {
	const mime = normalizeMediaType(contentType)
	if (mime.startsWith('image/')) return 'image'
	if (mime.startsWith('video/')) return 'video'
	if (mime.startsWith('audio/')) return 'audio'
	return 'file'
}

type UploadSlot = { uploadUrl: string; mediaId: string; url?: string }

/** `media_upload` answers `{ uploads: [{ upload_url, media_id, url, … }] }`. */
function uploadSlotOf(value: unknown): UploadSlot {
	const slot =
		isRecord(value) && Array.isArray(value.uploads) ? value.uploads[0] : null
	if (
		!isRecord(slot) ||
		typeof slot.upload_url !== 'string' ||
		!isSafePublicHttpsUrl(slot.upload_url) ||
		typeof slot.media_id !== 'string'
	)
		throw new Error('media_upload did not return an upload_url and a media_id')
	return {
		uploadUrl: slot.upload_url,
		mediaId: slot.media_id,
		...(typeof slot.url === 'string' && isSafePublicHttpsUrl(slot.url)
			? { url: slot.url }
			: {}),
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
	call: McpCall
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

		const init = uploadSlotOf(initOutcome.value)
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
				type: mediaKindOf(file.contentType),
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

		const media: UploadedMedia = {
			mediaId: init.mediaId,
			...(init.url ? { url: init.url } : {}),
		}
		uploaded.set(sha256, media)
		return { ok: true, media }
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

/** `generate_*` answers `{ results: [{ id, status: 'pending', … }] }`, one per output. */
function jobIdOf(value: Record<string, unknown>): string | null {
	const first = Array.isArray(value.results) ? value.results[0] : null
	return isRecord(first) &&
		typeof first.id === 'string' &&
		UUID_PATTERN.test(first.id)
		? first.id
		: null
}

/** `… backend request failed (404): …`: the vendor's own HTTP status. */
const BACKEND_STATUS_RE = /backend request failed \((\d{3})\)/iu

function classifyToolError(message: string): Submitted {
	const status = Number(BACKEND_STATUS_RE.exec(message)?.[1])
	// Their own server failing may have happened after it took the job.
	if (status >= 500) return { kind: 'unknown', reason: message }
	if (UNCLEAR_ERROR_RE.test(message) && !NOT_TAKEN_RE.test(message))
		return { kind: 'unknown', reason: message }
	if (status === 401 || status === 402 || status === 403)
		return { kind: 'account', message }
	if (ACCOUNT_ERROR_RE.test(message)) return { kind: 'account', message }
	if (status === 429 || BUSY_ERROR_RE.test(message))
		return { kind: 'busy', message }
	if (status >= 400 || REJECTED_ERROR_RE.test(message))
		return { kind: 'rejected', message }
	// Unrecognized tool error after the gate: could have submitted, never retry.
	return { kind: 'unknown', reason: message }
}

function parseSubmitOutcome(outcome: CallOutcome): Submitted {
	switch (outcome.kind) {
		case 'not_run':
			switch (outcome.reason) {
				case 'auth':
				case 'missing':
					return { kind: 'account', message: outcome.message }
				case 'connect':
					return { kind: 'busy', message: outcome.message }
				case 'invalid':
					// Not the vendor's verdict on the request, which would be kept as
					// final: the tool changed, and the same request works again once
					// Pica fits it.
					return {
						kind: 'account',
						scope: 'request',
						message: `Pica's call does not fit Higgsfield's tool, so nothing was sent; a newer Pica may: ${outcome.message}`,
					}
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
				const jobId = jobIdOf(val)
				if (jobId) return { kind: 'accepted', ticket: { id: jobId } }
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

function outputTypeOf(request: ProviderRequest): HiggsfieldOutputType | null {
	if (isHiggsfieldOutputType(request.category)) return request.category
	const props = isRecord(request.outputSchema?.properties)
		? request.outputSchema.properties
		: null
	const typeNode = props && isRecord(props.type) ? props.type : null
	if (typeNode && isHiggsfieldOutputType(typeNode.const)) return typeNode.const
	return null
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
	const { usdPerCredit } = options
	const call = withContext(options.call)
	if (!Number.isFinite(usdPerCredit) || usdPerCredit < 0) {
		throw new Error('usdPerCredit must be a non-negative finite number')
	}
	const fetchImpl = options.fetch ?? fetch
	const now = options.now ?? (() => new Date())
	const readTimeoutMs = options.readTimeoutMs ?? READ_TIMEOUT_MS

	/** A free read. One that hangs must not use up the time of the whole run. */
	const read = async (
		tool: string,
		input: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<CallOutcome> => {
		const limit = AbortSignal.timeout(readTimeoutMs)
		const outcome = await call(tool, input, AbortSignal.any([signal, limit]))
		return outcome.kind !== 'ok' && limit.aborted && !signal.aborted
			? {
					kind: 'uncertain',
					code: 'TIMEOUT',
					message: `Higgsfield did not answer within ${readTimeoutMs / 1000} s; try again.`,
				}
			: outcome
	}

	const prepare = async (
		request: ProviderRequest,
		signal: AbortSignal,
	): Promise<Prepared> => {
		const model = request.model
		if (!isValidHiggsfieldModel(model)) {
			throw new Error(`Invalid Higgsfield model: ${model}`)
		}
		const outputType = outputTypeOf(request)
		if (!outputType) {
			throw new Error(
				`Missing Higgsfield output type in catalog request for ${model}`,
			)
		}

		const preparedRequest: PreparedHiggsfieldRequest = {
			model,
			outputType,
			input: request.input,
			credits: null,
		}

		const { params: stripped, strippedFiles } = stripFilesForEstimate(
			request.input,
		)
		const estimateParams: Record<string, unknown> = {
			...stripped,
			model,
			...(outputType !== '3d' ? { use_unlim: false } : {}),
		}

		const outcome = await read(
			ESTIMATE_TOOL[outputType],
			{ params: estimateParams },
			signal,
		)
		if (outcome.kind === 'tool_error') {
			// It has no quote for this model, or something in the request is wrong.
			const said = firstParagraphOf(outcome.message)
			return {
				request: preparedRequest,
				price: null,
				unpriced: strippedFiles
					? `${said} (Asked without your files: they are uploaded only when it is sent.)`
					: said,
			}
		}
		if (outcome.kind !== 'ok') {
			throw new Error(`Higgsfield cost estimate failed: ${outcome.message}`)
		}

		const credits = estimateCreditsOf(outcome.value)
		if (credits === null) {
			return {
				request: preparedRequest,
				price: null,
				unpriced: `Higgsfield answered without a price: ${JSON.stringify(outcome.value).slice(0, MAX_SAID)}`,
			}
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
			request: { ...preparedRequest, credits },
			price: { quote, rateCard },
		}
	}

	const measure: Provider['measure'] = (price, _request, outcome) => {
		const credits = outcome.providerUsage?.credits
		if (typeof credits !== 'number' || !Number.isFinite(credits) || credits < 0)
			return null
		return costNanoUsd(price.rateCard, [{ meter: 'credit', quantity: credits }])
	}

	const balance = async (signal: AbortSignal): Promise<Balance> => {
		const outcome = await read('balance', {}, signal)
		if (outcome.kind === 'ok') {
			const value = isRecord(outcome.value) ? outcome.value : {}
			const { credits, subscription_plan_type: plan } = value
			if (typeof credits !== 'number' || !Number.isFinite(credits))
				return {
					kind: 'no_answer',
					reason: 'Higgsfield did not tell the credits left.',
				}
			return {
				kind: 'ok',
				usd: null,
				credits,
				plan: typeof plan === 'string' ? plan : null,
			}
		}
		return outcome.kind === 'not_run' && outcome.reason === 'auth'
			? { kind: 'account', message: outcome.message }
			: { kind: 'no_answer', reason: outcome.message }
	}

	/**
	 * What was let through on a balance, and when its answer came: one read before
	 * then may not show it, and jobs sent side by side would spend it twice.
	 */
	const promised = new Set<{ credits: number; answeredAt: number }>()
	let clock = 0

	/**
	 * One free read before the gate, or why this account cannot take the job.
	 * Signed out, no mcpx, no network: it shows here, while nothing is sent. It
	 * also opens the session, which can take 20 s the first time.
	 *
	 * And says so when the account cannot pay: what Higgsfield answers to a
	 * request it has no credits for is not known, and an answer nobody recognizes
	 * stops the job as `unknown` instead of passing it to the next account.
	 */
	const refusalOf = async (
		mine: { credits: number; answeredAt: number },
		credits: number | null,
		signal: AbortSignal,
	): Promise<Submitted | null> => {
		const askedAt = ++clock
		const outcome = await read('balance', {}, signal)
		switch (outcome.kind) {
			case 'uncertain':
				return { kind: 'busy', message: outcome.message }
			case 'not_run':
				return outcome.reason === 'connect'
					? { kind: 'busy', message: outcome.message }
					: { kind: 'account', message: outcome.message }
			case 'tool_error':
				return null
			case 'ok': {
				const told = isRecord(outcome.value) ? outcome.value.credits : null
				if (credits === null || typeof told !== 'number') return null
				// Jobs sent side by side would each find the same credits.
				const left = [...promised]
					.filter((each) => each.answeredAt > askedAt)
					.reduce((rest, each) => rest - each.credits, told)
				if (left >= credits) {
					promised.add(mine)
					return null
				}
				return {
					kind: 'account',
					scope: 'request',
					message: `Not enough credits: it costs ${credits}, ${left} are left.`,
				}
			}
			default: {
				const _exhaustive: never = outcome
				return _exhaustive
			}
		}
	}

	const submit = async (
		prepared: PreparedRequest,
		turn: SubmitTurn,
	): Promise<Submitted> => {
		const mine = {
			credits: parsePrepared(prepared).credits ?? 0,
			answeredAt: Infinity,
		}
		let answer: Submitted | null = null
		try {
			answer = await sendOnce(prepared, turn, mine)
			return answer
		} finally {
			mine.answeredAt = ++clock
			if (answer?.kind !== 'accepted' && answer?.kind !== 'unknown')
				promised.delete(mine)
		}
	}

	const sendOnce = async (
		prepared: PreparedRequest,
		turn: SubmitTurn,
		mine: { credits: number; answeredAt: number },
	): Promise<Submitted> => {
		const { model, outputType, input, credits } = parsePrepared(prepared)
		abortIfNeeded(turn.signal)

		const refusal = await refusalOf(mine, credits, turn.signal)
		if (refusal) return refusal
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
		return parseSubmitOutcome(outcome)
	}

	const poll: Provider['poll'] = async (_wire, ticket, signal) => {
		if (!ticket.id || !ticket.id.trim()) {
			return { kind: 'no_answer', reason: 'ticket is missing job id' }
		}
		let outcome: CallOutcome
		try {
			outcome = await read('job_status', { jobId: ticket.id }, signal)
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
		prepare,
		measure,
		submit,
		poll,
		// Checked with a paid request: neither the history nor `job_status` gives
		// back `run_id`, and both show rewritten params. Any match is a guess.
		recover: { kind: 'none' },
		balance,
	}
}
