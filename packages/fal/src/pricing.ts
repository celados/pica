import type { CatalogModel } from '@celados/pica-core/catalog'
import type {
	Estimate,
	MediaMeta,
	Outcome,
	Quote,
	RateCard,
	Usage,
} from '@celados/pica-core/pricing'
import type { FileFacts } from '@celados/pica-core/provider'

import { isFileRef } from '@celados/pica-core/file'
import { isRecord } from '@celados/pica-core/pointer'
import { formatUnitPrice, quoteOf } from '@celados/pica-core/pricing'

import type { ExternalPrice } from './client.ts'

import {
	externalAdvice,
	externalEstimate,
	externalRateCard,
	isExternalPriceQuotable,
} from './unit-pricing.ts'

/**
 * Per-endpoint pricing supplements for fal models whose live pricing API unit
 * (`1000 tokens`, `1000 characters`, `units`, multi-tier `seconds`, …) cannot
 * be quoted from a single unit price alone.
 *
 * Every supplement operates on the endpoint's native fal parameters (with
 * files represented as `{ $file: sha256 }` and facts looked up in `files`).
 * When a caller passes a native parameter whose pricing was not calibrated
 * (e.g. GPT Image `output_format: 'svg'`, Gemini TTS multi-speaker `turns`,
 * Seedance `draft: true`, Nano Banana `limit_generations: false`), the
 * supplement returns `null` rather than guessing.
 */

type FilesMap = Readonly<Record<string, FileFacts | MediaMeta>>

type EndpointSupplement = {
	rateCard: () => RateCard
	estimate: (
		input: Record<string, unknown>,
		files?: FilesMap,
	) => Estimate | null
	measure: (
		outcome: Outcome,
		input: Record<string, unknown>,
		files?: FilesMap,
	) => Usage[] | null
}

type Size = { width: number; height: number }

function fileMetaOf(
	ref: unknown,
	files: FilesMap | undefined,
): MediaMeta | null {
	if (!files || !isFileRef(ref)) return null
	return files[ref.$file] ?? null
}

function sizeOf(value: unknown): Size | null {
	if (!isRecord(value)) return null
	const { width, height } = value
	return typeof width === 'number' &&
		typeof height === 'number' &&
		Number.isFinite(width) &&
		Number.isFinite(height) &&
		width > 0 &&
		height > 0
		? { width, height }
		: null
}

function probedSeconds(
	ref: unknown,
	files: FilesMap | undefined,
): number | null {
	const seconds = fileMetaOf(ref, files)?.durationSeconds
	return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
		? seconds
		: null
}

const requestedImages = (input: Record<string, unknown>) =>
	typeof input.num_images === 'number' &&
	Number.isInteger(input.num_images) &&
	input.num_images > 0
		? input.num_images
		: 1

const utf8Bytes = (value: unknown) =>
	typeof value === 'string' ? new TextEncoder().encode(value).byteLength : 0

// ---- GPT Image 2.6 (Flare / Sunburst × text-to-image / edit) ---------------

const GPT_IMAGE_VERIFIED_AT = '2026-12-09'
const GPT_IMAGE_MAX_PIXELS = 8_294_400
const GPT_IMAGE_GIF_DEFAULT_FRAMES = 9
const GPT_IMAGE_AREA_OFFSET = 2_000_000
const GPT_IMAGE_TEXT_TOKEN_USD = 5e-6
const GPT_IMAGE_INPUT_TOKEN_USD = 8e-6
const GPT_IMAGE_TEXT_OVERHEAD_TOKENS = 10
const GPT_IMAGE_INPUT_MAX_TOKENS = 1500

type GptImageQuality = 'low' | 'medium' | 'high' | 'auto' | 'xhigh' | 'max'

const GPT_IMAGE_UNIT_USD: Record<GptImageQuality, number> = {
	low: 0.02476,
	medium: 0.04353,
	high: 0.05263,
	auto: 0.09361,
	xhigh: 0.09361,
	max: 0.21062,
}

const GPT_IMAGE_AXIS: Record<GptImageQuality, number> = {
	low: 16,
	medium: 24,
	high: 32,
	auto: 64,
	xhigh: 64,
	max: 96,
}

const GPT_IMAGE_PRESETS = {
	landscape_4_3: { width: 1024, height: 768 },
	portrait_4_3: { width: 768, height: 1024 },
	square_hd: { width: 1024, height: 1024 },
	square: { width: 816, height: 816 },
	landscape_16_9: { width: 1088, height: 608 },
	portrait_16_9: { width: 608, height: 1088 },
} satisfies Record<string, Size>

const GPT_IMAGE_GIF_FRAMES = {
	landscape_4_3: { width: 1024, height: 768 },
	portrait_4_3: { width: 768, height: 1024 },
	square_hd: { width: 1024, height: 1024 },
	square: { width: 512, height: 512 },
	auto: { width: 512, height: 512 },
	landscape_16_9: { width: 1024, height: 576 },
	portrait_16_9: { width: 576, height: 1024 },
	default: { width: 288, height: 288 },
} satisfies Record<string, Size>

const GPT_IMAGE_LARGEST: Size = {
	width: Math.sqrt(GPT_IMAGE_MAX_PIXELS),
	height: Math.sqrt(GPT_IMAGE_MAX_PIXELS),
}

const presetOf = (
	table: Readonly<Record<string, Size>>,
	key: unknown,
): Size | null =>
	typeof key === 'string' && Object.hasOwn(table, key)
		? (table[key] ?? null)
		: null

const gptImageQuality = (input: Record<string, unknown>): GptImageQuality =>
	typeof input.quality === 'string' && input.quality in GPT_IMAGE_UNIT_USD
		? (input.quality as GptImageQuality)
		: 'high'

function gptImageUnits(quality: GptImageQuality, size: Size) {
	const factor = GPT_IMAGE_AXIS[quality]
	const long = Math.max(size.width, size.height)
	const short = Math.min(size.width, size.height)
	const axis = Math.floor((2 * factor * short + long) / (2 * long))
	const tokens = (area: number, shortAxis: number) =>
		factor * shortAxis * (GPT_IMAGE_AREA_OFFSET + area)
	return tokens(size.width * size.height, axis) / tokens(1024 * 1024, factor)
}

const gifGrids = (frames: number): [number, number][] =>
	frames <= 8
		? [
				[4, 2],
				[2, 4],
			]
		: frames === 9
			? [[3, 3]]
			: [[4, 4]]

function gptImageGifUnits(gif: {
	quality: GptImageQuality
	frame: Size
	frames: number
	gifs: number
}): number {
	const { quality, frame, gifs } = gif
	const sheets = gifGrids(gif.frames).map(([columns, rows]) => ({
		width: columns * frame.width,
		height: rows * frame.height,
	}))
	const fitting = sheets.filter(
		(sheet) =>
			Math.max(sheet.width, sheet.height) <= 3840 &&
			sheet.width * sheet.height * gifs <= GPT_IMAGE_MAX_PIXELS,
	)
	return Math.max(
		...(fitting.length > 0 ? fitting : sheets).map((sheet) =>
			gptImageUnits(quality, sheet),
		),
	)
}

function gptImageRequestedSize(
	input: Record<string, unknown>,
	isEdit: boolean,
): Size | null {
	const size = input.image_size
	if (input.output_format === 'gif')
		return sizeOf(size) ?? presetOf(GPT_IMAGE_GIF_FRAMES, size ?? 'default')
	if (size === undefined) return isEdit ? null : GPT_IMAGE_PRESETS.landscape_4_3
	return sizeOf(size) ?? presetOf(GPT_IMAGE_PRESETS, size)
}

function gptImageOutputUnits(input: Record<string, unknown>, size: Size) {
	const quality = gptImageQuality(input)
	if (input.output_format !== 'gif') return gptImageUnits(quality, size)
	const frames =
		typeof input.frame_count === 'number'
			? input.frame_count
			: GPT_IMAGE_GIF_DEFAULT_FRAMES
	return gptImageGifUnits({
		quality,
		frame: size,
		frames,
		gifs: requestedImages(input),
	})
}

function gptImageReferences(input: Record<string, unknown>): unknown[] {
	return [
		...(Array.isArray(input.image_urls) ? input.image_urls : []),
		...(input.mask_url === undefined || input.mask_url === null
			? []
			: [input.mask_url]),
		...(input.markup_image_url === undefined || input.markup_image_url === null
			? []
			: [input.markup_image_url]),
	]
}

function gptImageUsage(
	input: Record<string, unknown>,
	units: number,
	files: FilesMap | undefined,
): Usage[] {
	const prompt = typeof input.prompt === 'string' ? input.prompt : ''
	const inputTokens = gptImageReferences(input).reduce<number>((sum, ref) => {
		const size = sizeOf(fileMetaOf(ref, files))
		return (
			sum +
			(size
				? Math.min(
						GPT_IMAGE_INPUT_MAX_TOKENS,
						Math.ceil(size.width / 32) * Math.ceil(size.height / 32),
					)
				: GPT_IMAGE_INPUT_MAX_TOKENS)
		)
	}, 0)
	return [
		{ meter: 'image', tier: gptImageQuality(input), quantity: units },
		{
			meter: 'token',
			tier: 'text',
			quantity:
				GPT_IMAGE_TEXT_OVERHEAD_TOKENS + Math.ceil(utf8Bytes(prompt) / 3),
		},
		...(inputTokens > 0
			? [
					{
						meter: 'token' as const,
						tier: 'image-input',
						quantity: inputTokens,
					},
				]
			: []),
	]
}

function gptImageSupplement(
	tier: 'flare' | 'sunburst',
	mode: 'text-to-image' | 'edit',
): EndpointSupplement {
	const endpoint = `openai/gpt-image-2.6/${tier}/${mode}`
	const isEdit = mode === 'edit'
	const unsupported = (input: Record<string, unknown>) =>
		input.output_format === 'svg' ||
		(input.encrypted_edit_state !== undefined &&
			input.encrypted_edit_state !== null)

	return {
		rateCard: () => ({
			version: `fal:${endpoint}:${GPT_IMAGE_VERIFIED_AT}`,
			source: {
				provider: 'fal',
				url: `https://fal.ai/models/${endpoint}`,
				verifiedAt: GPT_IMAGE_VERIFIED_AT,
			},
			baseUsd: 0,
			rates: [
				...Object.entries(GPT_IMAGE_UNIT_USD).map(([quality, unitUsd]) => ({
					meter: 'image' as const,
					tier: quality,
					unitUsd,
				})),
				{ meter: 'token', tier: 'text', unitUsd: GPT_IMAGE_TEXT_TOKEN_USD },
				{
					meter: 'token',
					tier: 'image-input',
					unitUsd: GPT_IMAGE_INPUT_TOKEN_USD,
				},
			],
		}),
		estimate: (input, files) => {
			if (unsupported(input)) return null
			const requested = gptImageRequestedSize(input, isEdit)
			return {
				usage: gptImageUsage(
					input,
					requestedImages(input) *
						gptImageOutputUnits(input, requested ?? GPT_IMAGE_LARGEST),
					files,
				),
				bound:
					requested !== null &&
					gptImageReferences(input).every(
						(ref) => sizeOf(fileMetaOf(ref, files)) !== null,
					)
						? 'exact'
						: 'upper',
			}
		},
		measure: (outcome, input, files) => {
			if (unsupported(input)) return null
			const requested = gptImageRequestedSize(input, isEdit)
			const reserved = gptImageOutputUnits(
				input,
				requested ?? GPT_IMAGE_LARGEST,
			)
			const units = outcome.files.reduce((sum, file) => {
				const delivered = requested === null ? sizeOf(file) : null
				return (
					sum +
					(delivered === null
						? reserved
						: Math.min(gptImageOutputUnits(input, delivered), reserved))
				)
			}, 0)
			return gptImageUsage(input, units, files)
		},
	}
}

// ---- ByteDance Seedream 5.5 ------------------------------------------------

const SEEDREAM_VERIFIED_AT = '2026-11-29'
const SEEDREAM_2K_AREA_THRESHOLD = 2_610_000
const SEEDREAM_STD_USD = 0.03
const SEEDREAM_2K_USD = 0.0405
const SEEDREAM_INPUT_IMAGE_USD = 0.012
/** fal's native default for `layerize` `max_images` is 30. */
const SEEDREAM_LAYERIZE_NATIVE_DEFAULT_MAX_IMAGES = 30

function seedreamSizeTier(
	mode: 'text-to-image' | 'edit' | 'layerize',
	size: unknown,
): 'standard' | '2k' {
	if (mode === 'layerize')
		return size === 'auto_1K' || size === 'auto_1.5K' ? 'standard' : '2k'
	if (size === undefined || size === 'auto_2K') return '2k'
	if (typeof size === 'string') return 'standard'
	const parsed = sizeOf(size)
	if (parsed)
		return parsed.width * parsed.height > SEEDREAM_2K_AREA_THRESHOLD
			? '2k'
			: 'standard'
	return '2k'
}

function seedreamSupplement(
	mode: 'text-to-image' | 'edit' | 'layerize',
): EndpointSupplement {
	const endpoint = `bytedance/seedream/v5.5/${mode}`
	const usageFor = (
		input: Record<string, unknown>,
		images: number,
		tier: 'standard' | '2k',
	): Usage[] => {
		const output: Usage = { meter: 'image', tier, quantity: images }
		if (mode === 'layerize')
			return [output, { meter: 'image', tier: 'input', quantity: 1 }]
		const refs = Array.isArray(input.image_urls) ? input.image_urls.length : 0
		if (mode === 'edit' && refs > 0)
			return [
				output,
				{ meter: 'image', tier: 'input', quantity: refs * images },
			]
		return [output]
	}

	return {
		rateCard: () => ({
			version: `fal:${endpoint}:${SEEDREAM_VERIFIED_AT}`,
			source: {
				provider: 'fal',
				url: `https://fal.ai/models/${endpoint}`,
				verifiedAt: SEEDREAM_VERIFIED_AT,
			},
			baseUsd: 0,
			rates: [
				{ meter: 'image', tier: 'standard', unitUsd: SEEDREAM_STD_USD },
				{ meter: 'image', tier: '2k', unitUsd: SEEDREAM_2K_USD },
				{ meter: 'image', tier: 'input', unitUsd: SEEDREAM_INPUT_IMAGE_USD },
			],
		}),
		estimate: (input) => {
			const tier = seedreamSizeTier(mode, input.image_size)
			if (mode === 'layerize') {
				const images =
					typeof input.max_images === 'number' &&
					Number.isInteger(input.max_images) &&
					input.max_images > 0
						? input.max_images
						: SEEDREAM_LAYERIZE_NATIVE_DEFAULT_MAX_IMAGES
				return { usage: usageFor(input, images, tier), bound: 'upper' }
			}
			return {
				usage: usageFor(input, requestedImages(input), tier),
				bound: 'exact',
			}
		},
		measure: (outcome, input) => {
			let tier = seedreamSizeTier(mode, input.image_size)
			const base = outcome.files[0]
			if (
				mode === 'layerize' &&
				(input.image_size === undefined || input.image_size === 'auto') &&
				base?.width !== undefined &&
				base.height !== undefined &&
				base.width * base.height <= SEEDREAM_2K_AREA_THRESHOLD
			)
				tier = 'standard'
			return usageFor(input, outcome.files.length, tier)
		},
	}
}

// ---- Google Gemini 3.8 Flash (Lite) TTS ------------------------------------

const GEMINI_TTS_VERIFIED_AT = '2026-12-08'
const GEMINI_TTS_USD_PER_1K: Record<'flash' | 'flash-lite', number> = {
	flash: 0.045,
	'flash-lite': 0.03,
}

function geminiTtsSupplement(tier: 'flash' | 'flash-lite'): EndpointSupplement {
	const endpoint = `google/gemini-3.8-${tier}-tts`
	const isMultiSpeaker = (input: Record<string, unknown>) =>
		(Array.isArray(input.turns) && input.turns.length > 0) ||
		(Array.isArray(input.speakers) && input.speakers.length > 0)
	const usageOf = (input: Record<string, unknown>): Usage[] | null => {
		if (typeof input.prompt !== 'string') return null
		return [
			{
				meter: 'character',
				quantity: [...input.prompt].length,
			},
		]
	}

	return {
		rateCard: () => ({
			version: `fal:${endpoint}:${GEMINI_TTS_VERIFIED_AT}`,
			source: {
				provider: 'fal',
				url: `https://fal.ai/models/${endpoint}`,
				verifiedAt: GEMINI_TTS_VERIFIED_AT,
			},
			baseUsd: 0,
			rates: [
				{
					meter: 'character',
					unitUsd: GEMINI_TTS_USD_PER_1K[tier] / 1000,
				},
			],
		}),
		estimate: (input) => {
			if (isMultiSpeaker(input)) return null
			const usage = usageOf(input)
			return usage ? { usage, bound: 'exact' } : null
		},
		measure: (_outcome, input) => {
			if (isMultiSpeaker(input)) return null
			return usageOf(input)
		},
	}
}

// ---- Alibaba HappyWan (standard tier) --------------------------------------

const HAPPY_WAN_VERIFIED_AT = '2026-12-09'
const HAPPY_WAN_MAX_SECONDS = 45
const HAPPY_WAN_DEFAULT_SECONDS = 5
const HAPPY_WAN_EDIT_SLACK_SECONDS = 1
const HAPPY_WAN_RESOLUTIONS = ['480p', '720p', '1080p'] as const
type HappyWanResolution = (typeof HAPPY_WAN_RESOLUTIONS)[number]
const HAPPY_WAN_USD_PER_SECOND: Record<HappyWanResolution, number> = {
	'480p': 0.05,
	'720p': 0.1,
	'1080p': 0.2,
}

type HappyWanTask =
	| 'text-to-video'
	| 'image-to-video'
	| 'reference-to-video'
	| 'extend-video'
	| 'edit-video'

function happyWanSupplement(task: HappyWanTask): EndpointSupplement {
	const endpoint = `alibaba/happy-wan/${task}`
	const resolutionOf = (input: Record<string, unknown>): HappyWanResolution =>
		HAPPY_WAN_RESOLUTIONS.find((r) => r === input.resolution) ?? '1080p'

	const inputVideosOf = (input: Record<string, unknown>): unknown[] => {
		const refs = Array.isArray(input.reference_video_urls)
			? input.reference_video_urls
			: []
		return (task === 'extend-video' || task === 'edit-video') &&
			input.video_url !== undefined &&
			input.video_url !== null
			? [input.video_url, ...refs]
			: refs
	}

	const inputSecondsOf = (
		input: Record<string, unknown>,
		files: FilesMap | undefined,
	): number | null => {
		let total = 0
		for (const video of inputVideosOf(input)) {
			const seconds = probedSeconds(video, files)
			if (seconds === null) return null
			total += seconds
		}
		return total
	}

	const requestedSecondsOf = (input: Record<string, unknown>): number | null =>
		task === 'edit-video' || input.duration === null
			? null
			: typeof input.duration === 'number'
				? input.duration
				: HAPPY_WAN_DEFAULT_SECONDS

	const usageOf = (
		input: Record<string, unknown>,
		outputSeconds: number,
		inputSeconds: number,
	): Usage[] => {
		const resolution = resolutionOf(input)
		return [
			{ meter: 'second', tier: resolution, quantity: outputSeconds },
			...(inputSeconds > 0
				? [
						{
							meter: 'second' as const,
							tier: `input-${resolution}`,
							quantity: inputSeconds,
						},
					]
				: []),
		]
	}

	return {
		rateCard: () => ({
			version: `fal:${endpoint}:${HAPPY_WAN_VERIFIED_AT}`,
			source: {
				provider: 'fal',
				url: `https://fal.ai/models/${endpoint}`,
				verifiedAt: HAPPY_WAN_VERIFIED_AT,
			},
			baseUsd: 0,
			rates: HAPPY_WAN_RESOLUTIONS.flatMap((resolution) => [
				{
					meter: 'second' as const,
					tier: resolution,
					unitUsd: HAPPY_WAN_USD_PER_SECOND[resolution],
				},
				{
					meter: 'second' as const,
					tier: `input-${resolution}`,
					unitUsd: HAPPY_WAN_USD_PER_SECOND[resolution],
				},
			]),
		}),
		estimate: (input, files) => {
			const requested = requestedSecondsOf(input)
			const videos = inputVideosOf(input)
			const probed = videos.length === 0 ? 0 : inputSecondsOf(input, files)
			const source =
				task === 'edit-video' ? probedSeconds(input.video_url, files) : null
			const outputSeconds =
				requested ??
				(source === null
					? HAPPY_WAN_MAX_SECONDS
					: Math.min(
							HAPPY_WAN_MAX_SECONDS,
							source + HAPPY_WAN_EDIT_SLACK_SECONDS,
						))
			return {
				usage: usageOf(input, outputSeconds, probed ?? HAPPY_WAN_MAX_SECONDS),
				bound: requested === null || probed === null ? 'upper' : 'exact',
			}
		},
		measure: (outcome, input, files) => {
			const delivered =
				outcome.providerUsage?.duration ??
				outcome.filesByPointer?.['/video']?.durationSeconds ??
				outcome.files[0]?.durationSeconds
			const outputSeconds = requestedSecondsOf(input) ?? delivered ?? null
			const inputSeconds = inputSecondsOf(input, files)
			if (outputSeconds === null || inputSeconds === null) return null
			return usageOf(input, outputSeconds, inputSeconds)
		},
	}
}

// ---- ByteDance Seedance 2.5 (us / flash) -----------------------------------

const SEEDANCE_VERIFIED_AT = '2026-12-09'
const SEEDANCE_MIN_SECONDS = 4
const SEEDANCE_MAX_SECONDS = 30
const SEEDANCE_MAX_CLIP_SECONDS = 30.2
const SEEDANCE_SLACK_SECONDS = 0.25
const SEEDANCE_TOKENS_PER_PIXEL_SECOND = 24 / 1024
const SEEDANCE_WIDEST_ASPECT = 21 / 9

type SeedanceTier = 'us' | 'flash'
type SeedanceTask = 'text-to-video' | 'image-to-video' | 'reference-to-video'
type SeedanceResolution = '480p' | '720p' | '1080p' | '4k'

const SEEDANCE_SHORT_SIDE: Record<SeedanceResolution, number> = {
	'480p': 480,
	'720p': 720,
	'1080p': 1080,
	'4k': 2160,
}

const SEEDANCE_USD_PER_1K_TOKENS: Record<
	SeedanceTier,
	Partial<Record<SeedanceResolution, { output: number; video: number }>>
> = {
	us: {
		'480p': { output: 0.0214, video: 0.0128 },
		'720p': { output: 0.0214, video: 0.0128 },
		'1080p': { output: 0.0234, video: 0.014 },
		'4k': { output: 0.0094, video: 0.0058 },
	},
	flash: {
		'480p': { output: 0.014, video: 0.014 * 0.614 },
		'720p': { output: 0.014, video: 0.014 * 0.614 },
	},
}

function parseSeedanceDuration(value: unknown): number | null {
	if (value === undefined || value === null || value === 'auto') return null
	const parsed =
		typeof value === 'number'
			? value
			: typeof value === 'string' && /^\d+$/u.test(value)
				? Number(value)
				: Number.NaN
	return Number.isInteger(parsed) &&
		parsed >= SEEDANCE_MIN_SECONDS &&
		parsed <= SEEDANCE_MAX_SECONDS
		? parsed
		: null
}

function seedanceSupplement(
	tier: SeedanceTier,
	task: SeedanceTask,
): EndpointSupplement {
	const endpoint = `bytedance/seedance-2.5/${tier}/${task}`
	const tierRates = SEEDANCE_USD_PER_1K_TOKENS[tier]

	const resolutionOf = (input: Record<string, unknown>): SeedanceResolution => {
		if (typeof input.resolution === 'string' && input.resolution in tierRates) {
			return input.resolution as SeedanceResolution
		}
		return '720p'
	}

	const inputVideosOf = (input: Record<string, unknown>): unknown[] =>
		task === 'reference-to-video' && Array.isArray(input.video_urls)
			? input.video_urls
			: []

	const inputSecondsOf = (
		input: Record<string, unknown>,
		files: FilesMap | undefined,
	): number | null => {
		let total = 0
		for (const video of inputVideosOf(input)) {
			const seconds = probedSeconds(video, files)
			if (seconds === null) return null
			total += seconds
		}
		return total
	}

	const usageOf = (
		input: Record<string, unknown>,
		pixels: number,
		outputSeconds: number,
		inputSeconds: number,
	): Usage[] => {
		const resolution = resolutionOf(input)
		const withVideo = inputVideosOf(input).length > 0
		return [
			{
				meter: 'token',
				tier: withVideo ? `video-${resolution}` : resolution,
				quantity:
					pixels *
					(inputSeconds + outputSeconds) *
					SEEDANCE_TOKENS_PER_PIXEL_SECOND,
			},
		]
	}

	return {
		rateCard: () => ({
			version: `fal:${endpoint}:${SEEDANCE_VERIFIED_AT}`,
			source: {
				provider: 'fal',
				url: `https://fal.ai/models/${endpoint}`,
				verifiedAt: SEEDANCE_VERIFIED_AT,
			},
			baseUsd: 0,
			rates: Object.entries(tierRates).flatMap(([resolution, usd]) =>
				usd
					? [
							{
								meter: 'token' as const,
								tier: resolution,
								unitUsd: usd.output / 1000,
							},
							{
								meter: 'token' as const,
								tier: `video-${resolution}`,
								unitUsd: usd.video / 1000,
							},
						]
					: [],
			),
		}),
		estimate: (input, files) => {
			if (input.draft === true) return null
			const resolution = resolutionOf(input)
			const short = SEEDANCE_SHORT_SIDE[resolution]
			const pixels = short * Math.ceil(short * SEEDANCE_WIDEST_ASPECT)
			const isEditing =
				task === 'reference-to-video' && input.task === 'editing'
			const requested = isEditing ? null : parseSeedanceDuration(input.duration)
			const videos = inputVideosOf(input)
			const source =
				isEditing && videos.length > 0 ? probedSeconds(videos[0], files) : null
			const outputSeconds =
				requested === null
					? isEditing
						? Math.max(
								SEEDANCE_MIN_SECONDS,
								source ?? SEEDANCE_MAX_CLIP_SECONDS,
							) + SEEDANCE_SLACK_SECONDS
						: SEEDANCE_MAX_SECONDS + SEEDANCE_SLACK_SECONDS
					: requested + SEEDANCE_SLACK_SECONDS
			const inputSeconds =
				videos.length === 0
					? 0
					: (inputSecondsOf(input, files) ?? SEEDANCE_MAX_CLIP_SECONDS)
			return {
				usage: usageOf(input, pixels, outputSeconds, inputSeconds),
				bound: 'upper',
			}
		},
		measure: (outcome, input, files) => {
			if (input.draft === true) return null
			const video = outcome.filesByPointer?.['/video'] ?? outcome.files[0]
			const inputSeconds = inputSecondsOf(input, files)
			if (
				video?.width === undefined ||
				video.height === undefined ||
				video.durationSeconds === undefined ||
				inputSeconds === null
			)
				return null
			return usageOf(
				input,
				video.width * video.height,
				video.durationSeconds,
				inputSeconds,
			)
		},
	}
}

// ---- Google Gemini Omni Flash 1.2 ------------------------------------------

const GEMINI_OMNI_VERIFIED_AT = '2026-12-09'
const GEMINI_OMNI_DEFAULT_SECONDS = 8
const GEMINI_OMNI_MAX_CLIP_SECONDS = 15
const GEMINI_OMNI_RESOLUTIONS = ['360p', '720p', '1080p', '4k'] as const
type GeminiOmniResolution = (typeof GEMINI_OMNI_RESOLUTIONS)[number]
const GEMINI_OMNI_USD_PER_SECOND: Record<GeminiOmniResolution, number> = {
	'360p': 0.0273,
	'720p': 0.0819,
	'1080p': 0.1229,
	'4k': 0.2457,
}
const GEMINI_OMNI_USD_PER_TOKEN = 1.5 / 1_000_000
const GEMINI_OMNI_TOKENS = {
	base: 6000,
	image: 2000,
	videoSecond: 2500,
	promptChars: 4,
}

type GeminiOmniTask = 'text-to-video' | 'image-to-video' | 'reference-to-video'

function geminiOmniSupplement(task: GeminiOmniTask): EndpointSupplement {
	const endpoint = `google/gemini-omni-flash/v1.2/${task}`
	const refVideosOf = (input: Record<string, unknown>): unknown[] =>
		task === 'reference-to-video' && Array.isArray(input.reference_video_urls)
			? input.reference_video_urls
			: []

	const videoSecondsOf = (
		input: Record<string, unknown>,
		files: FilesMap | undefined,
	): number | null => {
		let total = 0
		for (const video of refVideosOf(input)) {
			const seconds = probedSeconds(video, files)
			if (seconds === null) return null
			total += seconds
		}
		return total
	}

	const usageOf = (
		input: Record<string, unknown>,
		videoSeconds: number,
	): Usage[] => {
		const resolution =
			GEMINI_OMNI_RESOLUTIONS.find((r) => r === input.resolution) ?? '720p'
		const images =
			(task === 'image-to-video'
				? (input.image_url !== undefined && input.image_url !== null ? 1 : 0) +
					(input.end_image_url !== undefined && input.end_image_url !== null
						? 1
						: 0)
				: 0) +
			(task === 'reference-to-video' && Array.isArray(input.image_urls)
				? input.image_urls.length
				: 0)
		const promptChars =
			typeof input.prompt === 'string' ? [...input.prompt].length : 0
		return [
			{
				meter: 'second',
				tier: resolution,
				quantity:
					typeof input.duration === 'number'
						? input.duration
						: GEMINI_OMNI_DEFAULT_SECONDS,
			},
			{
				meter: 'token',
				quantity:
					GEMINI_OMNI_TOKENS.base +
					images * GEMINI_OMNI_TOKENS.image +
					videoSeconds * GEMINI_OMNI_TOKENS.videoSecond +
					Math.ceil(promptChars / GEMINI_OMNI_TOKENS.promptChars),
			},
		]
	}

	return {
		rateCard: () => ({
			version: `fal:${endpoint}:${GEMINI_OMNI_VERIFIED_AT}`,
			source: {
				provider: 'fal',
				url: `https://fal.ai/models/${endpoint}`,
				verifiedAt: GEMINI_OMNI_VERIFIED_AT,
			},
			baseUsd: 0,
			rates: [
				...GEMINI_OMNI_RESOLUTIONS.map((resolution) => ({
					meter: 'second' as const,
					tier: resolution,
					unitUsd: GEMINI_OMNI_USD_PER_SECOND[resolution],
				})),
				{ meter: 'token', unitUsd: GEMINI_OMNI_USD_PER_TOKEN },
			],
		}),
		estimate: (input, files) => {
			const videos = refVideosOf(input)
			const known = videos.length === 0 ? 0 : videoSecondsOf(input, files)
			return {
				usage: usageOf(
					input,
					known ?? videos.length * GEMINI_OMNI_MAX_CLIP_SECONDS,
				),
				bound: known === null ? 'upper' : 'exact',
			}
		},
		measure: (_outcome, input, files) => {
			const seconds = videoSecondsOf(input, files)
			return seconds === null ? null : usageOf(input, seconds)
		},
	}
}

// ---- Google Nano Banana 2.1 ------------------------------------------------

const NANO_BANANA_VERIFIED_AT = '2026-12-09'
const NANO_BANANA_USD_PER_TOKEN = {
	input: 1.764 / 1e6,
	text: 8.823 / 1e6,
	image: 35.294 / 1e6,
}
const NANO_BANANA_IMAGE_TOKENS: Record<'1K' | '2K' | '4K', number> = {
	'1K': 1120,
	'2K': 1680,
	'4K': 3780,
}
const NANO_BANANA_REFERENCE_TOKENS = 1120
const NANO_BANANA_THINKING_TOKENS: Record<
	'minimal' | 'medium' | 'high',
	number
> = {
	minimal: 0,
	medium: 1000,
	high: 4000,
}

function nanoBananaSupplement(isEdit: boolean): EndpointSupplement {
	const endpoint = isEdit
		? 'google/nano-banana-2.1/edit'
		: 'google/nano-banana-2.1'
	const unsupported = (input: Record<string, unknown>) =>
		input.limit_generations === false ||
		input.enable_web_search === true ||
		(input.video_url !== undefined && input.video_url !== null) ||
		(input.pdf_url !== undefined && input.pdf_url !== null)

	const usageOf = (input: Record<string, unknown>, images: number): Usage[] => {
		const resolution =
			input.resolution === '2K' || input.resolution === '4K'
				? input.resolution
				: '1K'
		const thinking =
			input.thinking_level === 'minimal' || input.thinking_level === 'high'
				? input.thinking_level
				: 'medium'
		const refs =
			isEdit && Array.isArray(input.image_urls) ? input.image_urls.length : 0
		const inputTokens =
			utf8Bytes(input.prompt) +
			utf8Bytes(input.system_prompt) +
			refs * NANO_BANANA_REFERENCE_TOKENS
		return [
			{
				meter: 'token',
				tier: 'image',
				quantity: images * NANO_BANANA_IMAGE_TOKENS[resolution],
			},
			{ meter: 'token', tier: 'input', quantity: images * inputTokens },
			...(NANO_BANANA_THINKING_TOKENS[thinking] > 0
				? [
						{
							meter: 'token' as const,
							tier: 'text',
							quantity: images * NANO_BANANA_THINKING_TOKENS[thinking],
						},
					]
				: []),
		]
	}

	return {
		rateCard: () => ({
			version: `fal:${endpoint}:${NANO_BANANA_VERIFIED_AT}`,
			source: {
				provider: 'fal',
				url: `https://fal.ai/models/${endpoint}`,
				verifiedAt: NANO_BANANA_VERIFIED_AT,
			},
			baseUsd: 0,
			rates: Object.entries(NANO_BANANA_USD_PER_TOKEN).map(
				([tier, unitUsd]) => ({
					meter: 'token' as const,
					tier,
					unitUsd,
				}),
			),
		}),
		estimate: (input) => {
			if (unsupported(input)) return null
			return { usage: usageOf(input, requestedImages(input)), bound: 'exact' }
		},
		measure: (outcome, input) => {
			if (unsupported(input)) return null
			return usageOf(input, outcome.files.length)
		},
	}
}

// ---- Registry by native fal endpoint ---------------------------------------

const SUPPLEMENTS: Readonly<Record<string, EndpointSupplement>> = {
	'openai/gpt-image-2.6/flare/text-to-image': gptImageSupplement(
		'flare',
		'text-to-image',
	),
	'openai/gpt-image-2.6/flare/edit': gptImageSupplement('flare', 'edit'),
	'openai/gpt-image-2.6/sunburst/text-to-image': gptImageSupplement(
		'sunburst',
		'text-to-image',
	),
	'openai/gpt-image-2.6/sunburst/edit': gptImageSupplement('sunburst', 'edit'),
	'bytedance/seedream/v5.5/text-to-image': seedreamSupplement('text-to-image'),
	'bytedance/seedream/v5.5/edit': seedreamSupplement('edit'),
	'bytedance/seedream/v5.5/layerize': seedreamSupplement('layerize'),
	'google/gemini-3.8-flash-tts': geminiTtsSupplement('flash'),
	'google/gemini-3.8-flash-lite-tts': geminiTtsSupplement('flash-lite'),
	'alibaba/happy-wan/text-to-video': happyWanSupplement('text-to-video'),
	'alibaba/happy-wan/image-to-video': happyWanSupplement('image-to-video'),
	'alibaba/happy-wan/reference-to-video':
		happyWanSupplement('reference-to-video'),
	'alibaba/happy-wan/extend-video': happyWanSupplement('extend-video'),
	'alibaba/happy-wan/edit-video': happyWanSupplement('edit-video'),
	'bytedance/seedance-2.5/us/text-to-video': seedanceSupplement(
		'us',
		'text-to-video',
	),
	'bytedance/seedance-2.5/us/image-to-video': seedanceSupplement(
		'us',
		'image-to-video',
	),
	'bytedance/seedance-2.5/us/reference-to-video': seedanceSupplement(
		'us',
		'reference-to-video',
	),
	'bytedance/seedance-2.5/flash/text-to-video': seedanceSupplement(
		'flash',
		'text-to-video',
	),
	'bytedance/seedance-2.5/flash/image-to-video': seedanceSupplement(
		'flash',
		'image-to-video',
	),
	'bytedance/seedance-2.5/flash/reference-to-video': seedanceSupplement(
		'flash',
		'reference-to-video',
	),
	'google/gemini-omni-flash/v1.2/text-to-video':
		geminiOmniSupplement('text-to-video'),
	'google/gemini-omni-flash/v1.2/image-to-video':
		geminiOmniSupplement('image-to-video'),
	'google/gemini-omni-flash/v1.2/reference-to-video':
		geminiOmniSupplement('reference-to-video'),
	'google/nano-banana-2.1': nanoBananaSupplement(false),
	'google/nano-banana-2.1/edit': nanoBananaSupplement(true),
}

export const SUPPLEMENTED_ENDPOINTS: readonly string[] =
	Object.keys(SUPPLEMENTS)

export const hasPricingSupplement = (endpoint: string): boolean =>
	Object.hasOwn(SUPPLEMENTS, endpoint)

/**
 * Single source of truth for whether a fal model can be quoted before sending
 * (shared by catalog indexing, SQLite `models.quotable`, `spec()`, and `pica plan`).
 */
export function isFalModelQuotable(
	model: Pick<CatalogModel, 'id' | 'unitPrice' | 'unit' | 'fields'>,
): boolean {
	const endpoint = model.id.startsWith('fal:')
		? model.id.slice('fal:'.length)
		: model.id
	return (
		hasPricingSupplement(endpoint) ||
		isExternalPriceQuotable({
			endpoint,
			unitPrice: model.unitPrice,
			unit: model.unit,
			fields: model.fields,
		})
	)
}

const VARIABLE_BILLING_UNITS = new Set([
	'second',
	'seconds',
	'minute',
	'minutes',
	'megapixel',
	'megapixels',
	'1000 characters',
])

function supplementRateLabel(endpoint: string): string | null {
	const entry = Object.hasOwn(SUPPLEMENTS, endpoint)
		? SUPPLEMENTS[endpoint]
		: undefined
	if (!entry) return null
	const card = entry.rateCard()
	if (card.rates.length === 1) {
		const rate = card.rates[0]!
		if (rate.meter === 'character') {
			return formatUnitPrice({
				unitPrice: Number((rate.unitUsd * 1000).toPrecision(6)),
				unit: '1000 characters',
			})
		}
		return formatUnitPrice({ unitPrice: rate.unitUsd, unit: rate.meter })
	}
	return null
}

/**
 * Formats the header price label shown by `spec(id)` for a fal model from the
 * same pricing facts that govern `models.quotable` and `pica plan`.
 */
export function falPriceLabel(args: {
	endpoint: string
	quotable: boolean
	unitPrice: number | null
	unit: string | null
	defaultUsd: number | null
}): string {
	const rawList =
		args.unitPrice !== null && args.unit !== null
			? formatUnitPrice({ unitPrice: args.unitPrice, unit: args.unit })
			: null

	if (!args.quotable) {
		return rawList ? `unquotable (list: ${rawList})` : 'unquotable'
	}

	const defaultLabel =
		args.defaultUsd !== null && args.defaultUsd > 0
			? `default ${formatUnitPrice({ unitPrice: args.defaultUsd, unit: 'call' })}`
			: null

	if (hasPricingSupplement(args.endpoint)) {
		const hasExternalCard =
			args.unitPrice !== null &&
			args.unit !== null &&
			externalRateCard({
				endpoint: args.endpoint,
				price: { unitPrice: args.unitPrice, unit: args.unit },
				now: new Date(0),
			}) !== null
		if (hasExternalCard && rawList) {
			return defaultLabel ? `${rawList} (${defaultLabel})` : rawList
		}
		if (defaultLabel) return defaultLabel
		return supplementRateLabel(args.endpoint) ?? rawList ?? 'quotable'
	}

	if (rawList) {
		const normUnit = (args.unit ?? '').trim().toLowerCase()
		if (VARIABLE_BILLING_UNITS.has(normUnit) && defaultLabel) {
			return `${rawList} (${defaultLabel})`
		}
		return rawList
	}
	if (args.defaultUsd !== null) {
		return formatUnitPrice({ unitPrice: args.defaultUsd, unit: 'request' })
	}
	return 'quotable'
}

export type SupplementPricing = {
	quote: Quote
	rateCard: RateCard
	estimatedUsage: Usage[]
}

/** Prices a request using its endpoint supplement, or null when unpriceable. */
export function supplementPricing(
	endpoint: string,
	input: Record<string, unknown>,
	files?: FilesMap,
): SupplementPricing | null {
	const entry = Object.hasOwn(SUPPLEMENTS, endpoint)
		? SUPPLEMENTS[endpoint]
		: undefined
	if (!entry) return null
	const estimate = entry.estimate(input, files)
	if (!estimate) return null
	const rateCard = entry.rateCard()
	return {
		quote: quoteOf(rateCard, estimate),
		rateCard,
		estimatedUsage: estimate.usage,
	}
}

/** `live` is false for the catalog's price, which may be a day old. */
export type ReadPrice = ExternalPrice & { live: boolean }

/** What the model uses for a field the caller left out, by its own schema. */
function defaultsOf(
	schema: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const fields = isRecord(schema?.properties) ? schema.properties : {}
	return Object.fromEntries(
		Object.entries(fields).flatMap(([name, field]) =>
			isRecord(field) && field.default !== undefined && field.default !== null
				? [[name, field.default]]
				: [],
		),
	)
}

/** The quote fal's own price per unit gives, or null when it does not tell. */
export function unitPriceQuote(args: {
	endpoint: string
	price: ReadPrice
	input: Record<string, unknown>
	inputSchema: Record<string, unknown> | undefined
	now: Date
}): { quote: Quote; rateCard: RateCard } | null {
	const { endpoint, price, input, inputSchema, now } = args
	const rateCard = externalRateCard({ endpoint, price, now })
	if (!rateCard) return null
	const estimate = externalEstimate(rateCard, input, defaultsOf(inputSchema))
	if (!estimate) return null
	return {
		quote: quoteOf(
			rateCard,
			price.live ? estimate : { ...estimate, bound: 'estimate' },
		),
		rateCard,
	}
}

/** Whether a rate card actually declares zero price (explicitly free). */
function isFreeRateCard(card: RateCard): boolean {
	return card.baseUsd === 0 && card.rates.every((rate) => rate.unitUsd === 0)
}

/**
 * What one call costs with nothing stated but what the model demands, in USD:
 * the same quote a request gets. Null when the parameters decide it.
 */
export function defaultCallUsd(
	model: Pick<CatalogModel, 'id' | 'unitPrice' | 'unit' | 'inputSchema'>,
): number | null {
	const endpoint = model.id.slice('fal:'.length)
	const { unitPrice, unit } = model
	const inputSchema = model.inputSchema ?? undefined
	const priced = hasPricingSupplement(endpoint)
		? supplementPricing(endpoint, defaultsOf(inputSchema))
		: unitPrice === null || unit === null
			? null
			: unitPriceQuote({
					endpoint,
					price: { unitPrice, unit, currency: 'USD', live: false },
					input: {},
					inputSchema,
					now: new Date(0),
				})
	if (!priced) return null
	// Never report $0 as a default call price unless the rate card is actually free.
	if (priced.quote.nanoUsd === 0 && !isFreeRateCard(priced.rateCard)) {
		return null
	}
	return priced.quote.nanoUsd / 1e9
}

/** Measures delivered usage for an endpoint with a pricing supplement. */
export function measureSupplement(
	endpoint: string,
	outcome: Outcome,
	input: Record<string, unknown>,
	files?: FilesMap,
): Usage[] | null {
	const entry = Object.hasOwn(SUPPLEMENTS, endpoint)
		? SUPPLEMENTS[endpoint]
		: undefined
	if (!entry) return null
	return entry.measure(outcome, input, files)
}

export async function explainUnpriced(args: {
	model: string
	listPrice: Pick<ExternalPrice, 'unitPrice' | 'unit'> | null
	inputSchema?: Record<string, unknown>
	checkKey: () => Promise<void>
}): Promise<string> {
	if (hasPricingSupplement(args.model))
		return 'pricing supplement does not cover these parameters'
	await args.checkKey()
	const price = args.listPrice
	if (!price) return 'provider published no price'
	const card = externalRateCard({
		endpoint: args.model,
		price,
		now: new Date(),
	})
	const billed = `billed by ${price.unit} (${formatUnitPrice(price)})`
	return card ? `${billed}: ${externalAdvice(card, args.inputSchema)}` : billed
}
