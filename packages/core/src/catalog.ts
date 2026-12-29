import {
	externalEstimate,
	externalMeasure,
	externalRateCard,
	quoteOf,
	type Estimate,
	type ExternalPrice,
	type MediaMeta,
	type Outcome,
	type Quote,
	type RateCard,
	type Usage,
} from './pricing.ts'
import { isSafePublicHttpsUrl } from './public-url.ts'
import { TASKS, type Issue, type Model, type ModelSummary } from './types.ts'

/**
 * The curated models and the rules around them: input and output schemas,
 * rate cards, how a request is validated and metered. Knows no account, no
 * credits and no provider protocol. Framework-free: Web APIs only.
 */

/** When the curated rate cards were last verified against fal's . */
export const RATE_VERSION = '2026-11-29'

/** The scheme of a media field that names an Asset in the workspace. */
const ASSET_SCHEME = 'assets://'
const EXTERNAL_PREFIX = 'fal/'
const EXTERNAL_ENDPOINT_MAX_LENGTH = 200
const EXTERNAL_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/u
const URL_LIKE_SCHEME = /^(?:https?|ftp|file|gopher|wss?):\/\//iu
const TASK_SET: ReadonlySet<string> = new Set(TASKS)

/** Maps a provider task/category string into pica's `TASKS` union, with `'other'` fallback. */
export const normalizeTask = (category: unknown): ModelSummary['task'] =>
	typeof category === 'string' && TASK_SET.has(category)
		? (category as ModelSummary['task'])
		: 'other'

/**
 * Validates an external `fal/<endpoint>` model id and returns the bare fal
 * endpoint path (e.g. `topaz/upscale/video/precision`), or null when invalid.
 * Enforces strict safe slug segments (`[a-z0-9._-]`), at least two segments,
 * and rejects `..`, empty/trailing slashes, query/hash/scheme injection.
 */
export function parseExternalEndpoint(id: string): string | null {
	if (!id.startsWith(EXTERNAL_PREFIX)) return null
	const endpoint = id.slice(EXTERNAL_PREFIX.length)
	if (
		endpoint.length === 0 ||
		endpoint.length > EXTERNAL_ENDPOINT_MAX_LENGTH ||
		endpoint.includes('..')
	)
		return null
	const segments = endpoint.split('/')
	if (segments.length < 2) return null
	for (const segment of segments) {
		if (!EXTERNAL_SEGMENT.test(segment)) return null
	}
	return endpoint
}

/** Whether a model id is a valid external `fal/<endpoint>` catalog reference. */
export const isExternalModelId = (id: string): boolean =>
	parseExternalEndpoint(id) !== null

function isAssetRef(value: string): boolean {
	if (!value.startsWith(ASSET_SCHEME)) return false
	const key = value.slice(ASSET_SCHEME.length)
	return key.length > 0 && !/[\s/?#]/u.test(key)
}

/** Whether a string is a valid `assets://<key>` or public `https://` URL. */
function isMediaRef(value: string): boolean {
	if (value.startsWith(ASSET_SCHEME)) return isAssetRef(value)
	return isSafePublicHttpsUrl(value)
}

/** A media field: an `assets://<key>` the workspace holds, or an https:// URL. */
const mediaRef = {
	type: 'string',
	format: 'media-ref',
	description: 'assets://<key> or https:// URL',
}

const GPT_IMAGE_MIN_PIXELS = 655_360
const GPT_IMAGE_MAX_PIXELS = 8_294_400
const GPT_IMAGE_MAX_ASPECT = 3

/**
 * GPT Image 2.6's input, ours (imported from fal's `openai/gpt-image-2.6/*`
 * OpenAPI, 2026-11-10). `images` given makes it an edit; quality, size and
 * format are parameters, not tiers. Left out: provider plumbing (`sync_mode`,
 * the safety switch) and SVG output.
 */
const gptImageInput = {
	type: 'object',
	additionalProperties: false,
	required: ['prompt'],
	dependentRequired: {
		mask: ['images'],
	},
	properties: {
		prompt: { type: 'string', minLength: 1, maxLength: 32000 },
		images: {
			type: 'array',
			items: mediaRef,
			minItems: 1,
			maxItems: 16,
			description: 'Reference images; given, the model edits them',
		},
		mask: {
			...mediaRef,
			description: 'Edit only: assets://<key> or https:// URL of a mask',
		},
		quality: {
			enum: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
			default: 'high',
		},
		reasoning_effort: {
			description: 'How much the model plans before rendering',
			enum: ['low', 'medium', 'high'],
			default: 'high',
		},
		image_size: {
			description:
				'A preset, or {width, height}: multiples of 16, edge ≤ 3840, aspect ≤ 3:1, 655,360–8,294,400 pixels; for a GIF, each frame’s size. Left out: 1024×768 (landscape_4_3), a GIF’s frames 288×288, an edit its reference’s size',
			anyOf: [
				{
					enum: [
						'square_hd',
						'square',
						'portrait_4_3',
						'portrait_16_9',
						'landscape_4_3',
						'landscape_16_9',
						'auto',
					],
				},
				{
					type: 'object',
					additionalProperties: false,
					required: ['width', 'height'],
					properties: {
						width: {
							type: 'integer',
							minimum: 16,
							maximum: 3840,
							multipleOf: 16,
						},
						height: {
							type: 'integer',
							minimum: 16,
							maximum: 3840,
							multipleOf: 16,
						},
					},
				},
			],
		},
		num_images: { type: 'integer', minimum: 1, maximum: 4, default: 1 },
		output_format: {
			description: "'gif' returns an animation",
			enum: ['png', 'jpeg', 'webp', 'gif'],
			default: 'png',
		},
		output_compression: {
			type: 'integer',
			minimum: 0,
			maximum: 100,
			description: 'jpeg and webp only',
		},
		background: { enum: ['auto', 'transparent', 'opaque'], default: 'auto' },
		frame_count: {
			type: 'integer',
			minimum: 2,
			maximum: 16,
			default: 9,
			description: 'gif only',
		},
		frame_duration_ms: {
			type: 'integer',
			minimum: 20,
			maximum: 2000,
			description: 'gif only',
		},
	},
}

const GPT_IMAGE_GIF_DEFAULT_FRAMES = 9
const GPT_IMAGE_VERIFIED_AT = '2026-12-09'

type GptImageQuality = 'low' | 'medium' | 'high' | 'auto' | 'xhigh' | 'max'
type Size = { width: number; height: number }

/**
 * USD per output image of 1024×1024 (one "unit" below) by `quality`: fal's
 * Billing Events for 65 live calls of 2026-12-09, Flare and Sunburst alike.
 * `auto` billed as `xhigh` both times it was tried.
 */
const GPT_IMAGE_UNIT_USD: Record<GptImageQuality, number> = {
	low: 0.02476,
	medium: 0.04353,
	high: 0.05263,
	auto: 0.09361,
	xhigh: 0.09361,
	max: 0.21062,
}

/**
 * OpenAI's quantization of the short edge (gpt-image-2's "quality axis
 * factor"). Fitted to bills where they tell apart: low 16 (28 sizes), medium
 * 24 (16:9), xhigh and auto 64 (3:1, 16:9). High and max are inferred (their
 * bills fit any multiple of 4 and of 16); each step is at most 1/(2·factor).
 */
const GPT_IMAGE_AXIS: Record<GptImageQuality, number> = {
	low: 16,
	medium: 24,
	high: 32,
	auto: 64,
	xhigh: 64,
	max: 96,
}

/** OpenAI's token area offset, in pixels. */
const GPT_IMAGE_AREA_OFFSET = 2_000_000

/** Text input $5/1M tokens; reference image input $8/1M tokens (fal's page). */
const GPT_IMAGE_TEXT_TOKEN_USD = 5e-6
const GPT_IMAGE_INPUT_TOKEN_USD = 8e-6
/** Text tokens a request carries besides its prompt's. */
const GPT_IMAGE_TEXT_OVERHEAD_TOKENS = 10
/** A reference image's tokens: one per 32×32 patch, at most this many. */
const GPT_IMAGE_INPUT_MAX_TOKENS = 1500

/** What fal renders for a preset (2026-12-09); `auto` is the model's pick. */
const GPT_IMAGE_PRESETS = {
	landscape_4_3: { width: 1024, height: 768 },
	portrait_4_3: { width: 768, height: 1024 },
	square_hd: { width: 1024, height: 1024 },
	square: { width: 816, height: 816 },
	landscape_16_9: { width: 1088, height: 608 },
	portrait_16_9: { width: 608, height: 1088 },
} satisfies Record<string, Size>

/** A GIF's frame per preset, and absent `image_size`: not the still sizes. */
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

/** A preset's size in `table`; null for anything else. */
const presetOf = (
	table: Readonly<Record<string, Size>>,
	key: unknown,
): Size | null =>
	typeof key === 'string' && Object.hasOwn(table, key)
		? (table[key] ?? null)
		: null

/** The most an output can cost: a square at the pixel ceiling (2880×2880). */
const GPT_IMAGE_LARGEST: Size = {
	width: Math.sqrt(GPT_IMAGE_MAX_PIXELS),
	height: Math.sqrt(GPT_IMAGE_MAX_PIXELS),
}

/**
 * GPT Image 2.6's rate card on fal, verified 2026-12-09 against Billing
 * Events (fal bills OpenAI's tokens in USD, rounded up to $0.0001):
 *   https://fal.ai/models/openai/gpt-image-2.6/flare/text-to-image
 *   https://fal.ai/models/openai/gpt-image-2.6/sunburst/text-to-image
 * An output image's tokens follow OpenAI's gpt-image-2 formula,
 *   factor × round(factor × short / long) × (2,000,000 + width × height),
 * so a wide image costs less than a square one of its area (2048×1024 at low
 * $0.0168, 1024×1024 $0.0248). Usage:
 *   image/<quality>    1024×1024 units: that formula over its value at
 *                      1024×1024, summed over the delivered images
 *   token/text         10 + ceil(UTF-8 bytes of prompt / 3): a CJK character
 *                      is a token, English runs about 4 bytes to one
 *   token/image-input  per reference image and mask: ceil(w/32) × ceil(h/32),
 *                      at most 1500; 1500 for one whose size is unknown
 * A GIF is one sheet of its frames, 4×2 or 2×4 cells for up to 8 frames, 3×3
 * for 9, 4×4 for 10 to 16, at most 3840 a side and 8,294,400 pixels for all
 * of a request's GIFs; it costs the still of that sheet.
 */
const gptImageRateCard = (tier: 'flare' | 'sunburst') => (): RateCard => ({
	version: `fal:gpt-image-2.6-${tier}:${GPT_IMAGE_VERIFIED_AT}`,
	source: {
		provider: 'fal',
		url: `https://fal.ai/models/openai/gpt-image-2.6/${tier}/text-to-image`,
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
})

const gptImageQuality = (input: Record<string, unknown>): GptImageQuality =>
	typeof input.quality === 'string' && input.quality in GPT_IMAGE_UNIT_USD
		? (input.quality as GptImageQuality)
		: 'high'

/** An output of `size` in 1024×1024 units at `quality`. */
function gptImageUnits(quality: GptImageQuality, size: Size) {
	const factor = GPT_IMAGE_AXIS[quality]
	const long = Math.max(size.width, size.height)
	const short = Math.min(size.width, size.height)
	const axis = Math.floor((2 * factor * short + long) / (2 * long))
	const tokens = (area: number, shortAxis: number) =>
		factor * shortAxis * (GPT_IMAGE_AREA_OFFSET + area)
	return tokens(size.width * size.height, axis) / tokens(1024 * 1024, factor)
}

/** A GIF sheet's grids, columns by rows, for its frame count. */
const gifGrids = (frames: number): [number, number][] =>
	frames <= 8
		? [
				[4, 2],
				[2, 4],
			]
		: frames === 9
			? [[3, 3]]
			: [[4, 4]]

/** A GIF of `frame`-sized frames in 1024×1024 units: the costlier sheet it may take. */
function gptImageGifUnits(gif: {
	quality: GptImageQuality
	frame: Size
	frames: number
	/** The request's GIFs, which share its pixel budget. */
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

const sizeOf = (value: unknown): Size | null => {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null
	const { width, height } = value as { width?: unknown; height?: unknown }
	return typeof width === 'number' &&
		typeof height === 'number' &&
		Number.isFinite(width) &&
		Number.isFinite(height) &&
		width > 0 &&
		height > 0
		? { width, height }
		: null
}

/**
 * The size each output takes, as the input fixes it: a GIF's frame, or a
 * still; null when the model picks (`auto`, or an edit without `image_size`,
 * which takes its reference's size).
 */
function gptImageRequestedSize(input: Record<string, unknown>): Size | null {
	const size = input.image_size
	if (input.output_format === 'gif')
		return sizeOf(size) ?? presetOf(GPT_IMAGE_GIF_FRAMES, size ?? 'default')
	if (size === undefined)
		return input.images === undefined ? GPT_IMAGE_PRESETS.landscape_4_3 : null
	return sizeOf(size) ?? presetOf(GPT_IMAGE_PRESETS, size)
}

const requestedImages = (input: Record<string, unknown>) =>
	typeof input.num_images === 'number' ? input.num_images : 1

/** One output of `size` (a GIF's: its frame) on this input, in 1024×1024 units. */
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

/** Usage for outputs of `units` 1024×1024 units in all, on this input. */
function gptImageUsage(
	input: Record<string, unknown>,
	units: number,
	assets: Readonly<Record<string, MediaMeta>> | undefined,
): Usage[] {
	const prompt = typeof input.prompt === 'string' ? input.prompt : ''
	const inputTokens = gptImageReferences(input).reduce<number>((sum, ref) => {
		const size = referenceSize(ref, assets)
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
				GPT_IMAGE_TEXT_OVERHEAD_TOKENS +
				Math.ceil(new TextEncoder().encode(prompt).byteLength / 3),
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

/** The images the model reads: references and the mask. */
const gptImageReferences = (input: Record<string, unknown>): unknown[] => [
	...(Array.isArray(input.images) ? input.images : []),
	...(input.mask === undefined ? [] : [input.mask]),
]

/** A reference's probed size: only an Asset has one. */
function referenceSize(
	ref: unknown,
	assets: Readonly<Record<string, MediaMeta>> | undefined,
): Size | null {
	const key = typeof ref === 'string' ? assetKeyOf(ref) : null
	return key === null ? null : sizeOf(assets?.[key])
}

/**
 * Reserves the requested size, the largest one when the model picks; exact
 * when the size and every reference's are known.
 */
function gptImageEstimate(
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
): Estimate {
	const requested = gptImageRequestedSize(input)
	return {
		usage: gptImageUsage(
			input,
			requestedImages(input) *
				gptImageOutputUnits(input, requested ?? GPT_IMAGE_LARGEST),
			assets,
		),
		bound:
			requested !== null &&
			gptImageReferences(input).every(
				(ref) => referenceSize(ref, assets) !== null,
			)
				? 'exact'
				: 'upper',
	}
}

/**
 * Charges the size the input fixed, which fal renders; when the model picked
 * (`auto`, an edit without `image_size`), each delivered image's probed size,
 * at most the largest reserved. An image of unknown size is charged as
 * reserved.
 */
function gptImageMeasure(
	outcome: Outcome,
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
): Usage[] {
	const requested = gptImageRequestedSize(input)
	const reserved = gptImageOutputUnits(input, requested ?? GPT_IMAGE_LARGEST)
	const units = outcome.files.reduce((sum, file) => {
		const delivered = requested === null ? sizeOf(file) : null
		return (
			sum +
			(delivered === null
				? reserved
				: Math.min(gptImageOutputUnits(input, delivered), reserved))
		)
	}, 0)
	return gptImageUsage(input, units, assets)
}

type SeedreamMode = 'generate' | 'edit' | 'layerize'

/** Narrowed pica default for Seedream 5.5 `layerize` (fal defaults to 30; allowed 2..100). */
export const SEEDREAM_LAYERIZE_DEFAULT_MAX_IMAGES = 8

const SEEDREAM_MIN_PIXELS = 921_600
const SEEDREAM_MAX_PIXELS = 4_624_220
const SEEDREAM_MAX_ASPECT = 16
const SEEDREAM_2K_AREA_THRESHOLD = 2_610_000
const SEEDREAM_STD_USD = 0.03
const SEEDREAM_2K_USD = 0.0405
const SEEDREAM_INPUT_IMAGE_USD = 0.012

const SEEDREAM_LAYERIZE_SIZES = new Set([
	'auto',
	'auto_1K',
	'auto_1.5K',
	'auto_2K',
])
const SEEDREAM_GENERATE_SIZES = new Set([
	'auto_1K',
	'auto_1.5K',
	'auto_2K',
	'square_hd',
	'square',
	'portrait_4_3',
	'portrait_16_9',
	'landscape_4_3',
	'landscape_16_9',
])

/**
 * Resolves the Seedream 5.5 mode shared by schema validation, pricing, and routing:
 * explicit `mode` wins; omitted defaults to `edit` when `images` is given, else `generate`.
 */
export function resolveSeedreamMode(
	input: Record<string, unknown>,
): SeedreamMode {
	if (
		input.mode === 'generate' ||
		input.mode === 'edit' ||
		input.mode === 'layerize'
	)
		return input.mode
	return input.images !== undefined ? 'edit' : 'generate'
}

/**
 * ByteDance Seedream 5.5's input, ours (imported from fal's
 * `bytedance/seedream/v5.5/{text-to-image,edit,layerize}` OpenAPI, 2026-11-29).
 * One curated model covers generate, edit, and layerize (`mode`). Left out:
 * provider plumbing (`sync_mode`, `enable_safety_checker`, `watermark`).
 */
const seedream55Input = {
	type: 'object',
	additionalProperties: false,
	properties: {
		mode: {
			enum: ['generate', 'edit', 'layerize'],
			description: 'Omitted: generate without images, edit with images',
		},
		prompt: {
			type: 'string',
			description:
				'Required for generate and edit; optional element instructions for layerize',
		},
		images: {
			type: 'array',
			items: mediaRef,
			minItems: 1,
			maxItems: 10,
			description: 'Reference images: 1–10 for edit, exactly 1 for layerize',
		},
		image_size: {
			description:
				'Preset (generate/edit default: auto_2K; layerize: auto, auto_1K, auto_1.5K, auto_2K, default: auto) or {width, height} (generate/edit only: 921,600–4,624,220 pixels, aspect 1:16–16:1)',
			anyOf: [
				{
					enum: [
						'auto',
						'auto_1K',
						'auto_1.5K',
						'auto_2K',
						'square_hd',
						'square',
						'portrait_4_3',
						'portrait_16_9',
						'landscape_4_3',
						'landscape_16_9',
					],
				},
				{
					type: 'object',
					additionalProperties: false,
					required: ['width', 'height'],
					properties: {
						width: { type: 'integer', minimum: 1, maximum: 14142 },
						height: { type: 'integer', minimum: 1, maximum: 14142 },
					},
				},
			],
		},
		num_images: {
			type: 'integer',
			minimum: 1,
			maximum: 6,
			default: 1,
			description: 'generate and edit only',
		},
		output_format: {
			enum: ['png', 'jpeg'],
			default: 'png',
		},
		background: {
			enum: ['auto', 'opaque', 'transparent'],
			default: 'auto',
			description:
				'generate and edit only; transparent requires output_format: png',
		},
		max_images: {
			type: 'integer',
			minimum: 2,
			maximum: 100,
			default: SEEDREAM_LAYERIZE_DEFAULT_MAX_IMAGES,
			description:
				'layerize only: maximum output images including the base image',
		},
		enable_text_recognition: {
			type: 'boolean',
			default: false,
			description: 'layerize only: include rich-text OCR on text layers',
		},
	},
}

/**
 * Seedream 5.5's rate card on fal, verified 2026-11-29:
 *   https://fal.ai/models/bytedance/seedream/v5.5/text-to-image
 *   https://fal.ai/models/bytedance/seedream/v5.5/edit
 *   https://fal.ai/models/bytedance/seedream/v5.5/layerize
 * Per output image: `standard` (1K, 1.5K, or a custom area ≤ 2,610,000 px)
 * $0.03, `2k` (`auto_2K`, the default, or a larger area) $0.0405; `input`
 * $0.012 per reference image.
 *
 * Usage:
 *   generate: image/<size> × images
 *   edit:     image/<size> × images, image/input × references × images
 *   layerize: image/<size> × images (reserved for `max_images`, default 8),
 *             image/input × 1. With `image_size: 'auto'` it reserves at `2k`
 *             and is charged `standard` when the delivered base image is no
 *             larger than 2,610,000 px.
 */
const seedreamRateCard = (): RateCard => ({
	version: `fal:seedream-5.5:${RATE_VERSION}`,
	source: {
		provider: 'fal',
		url: 'https://fal.ai/models/bytedance/seedream/v5.5/text-to-image',
		verifiedAt: RATE_VERSION,
	},
	baseUsd: 0,
	rates: [
		{ meter: 'image', tier: 'standard', unitUsd: SEEDREAM_STD_USD },
		{ meter: 'image', tier: '2k', unitUsd: SEEDREAM_2K_USD },
		{ meter: 'image', tier: 'input', unitUsd: SEEDREAM_INPUT_IMAGE_USD },
	],
})

function seedreamSizeTier(
	mode: SeedreamMode,
	size: unknown,
): 'standard' | '2k' {
	if (mode === 'layerize')
		return size === 'auto_1K' || size === 'auto_1.5K' ? 'standard' : '2k'
	if (size === undefined || size === 'auto_2K') return '2k'
	if (typeof size === 'string') return 'standard'
	if (size && typeof size === 'object' && !Array.isArray(size)) {
		const { width, height } = size as { width?: unknown; height?: unknown }
		if (typeof width === 'number' && typeof height === 'number')
			return width * height > SEEDREAM_2K_AREA_THRESHOLD ? '2k' : 'standard'
	}
	return '2k'
}

/** Seedream usage for `images` output images at `tier`. */
function seedreamUsage(
	input: Record<string, unknown>,
	images: number,
	tier: 'standard' | '2k',
): Usage[] {
	const mode = resolveSeedreamMode(input)
	const output: Usage = { meter: 'image', tier, quantity: images }
	if (mode === 'layerize')
		return [output, { meter: 'image', tier: 'input', quantity: 1 }]
	const references = Array.isArray(input.images) ? input.images.length : 0
	if (mode === 'edit' && references > 0)
		return [
			output,
			{ meter: 'image', tier: 'input', quantity: references * images },
		]
	return [output]
}

function seedreamEstimate(input: Record<string, unknown>): Estimate {
	const mode = resolveSeedreamMode(input)
	const tier = seedreamSizeTier(mode, input.image_size)
	if (mode === 'layerize') {
		const images =
			typeof input.max_images === 'number'
				? input.max_images
				: SEEDREAM_LAYERIZE_DEFAULT_MAX_IMAGES
		return { usage: seedreamUsage(input, images, tier), bound: 'upper' }
	}
	return {
		usage: seedreamUsage(input, requestedImages(input), tier),
		bound: 'exact',
	}
}

function seedreamMeasure(
	outcome: Outcome,
	input: Record<string, unknown>,
): Usage[] {
	const mode = resolveSeedreamMode(input)
	let tier = seedreamSizeTier(mode, input.image_size)
	const base = outcome.filesByPointer?.['/base']
	if (
		mode === 'layerize' &&
		(input.image_size === undefined || input.image_size === 'auto') &&
		base?.width !== undefined &&
		base.height !== undefined &&
		base.width * base.height <= SEEDREAM_2K_AREA_THRESHOLD
	)
		tier = 'standard'
	return seedreamUsage(input, outcome.files.length, tier)
}

type GeminiTtsTier = 'flash' | 'flash-lite'

const GEMINI_TTS_VOICES = [
	'Achernar',
	'Achird',
	'Algenib',
	'Algieba',
	'Alnilam',
	'Aoede',
	'Autonoe',
	'Callirrhoe',
	'Charon',
	'Despina',
	'Enceladus',
	'Erinome',
	'Fenrir',
	'Gacrux',
	'Iapetus',
	'Kore',
	'Laomedeia',
	'Leda',
	'Orus',
	'Pulcherrima',
	'Puck',
	'Rasalgethi',
	'Sadachbia',
	'Sadaltager',
	'Schedar',
	'Sulafat',
	'Umbriel',
	'Vindemiatrix',
	'Zephyr',
	'Zubenelgenubi',
]

/**
 * Gemini 3.8 Flash (Lite) TTS's input, ours (imported from fal's
 * `google/gemini-3.8-flash{,-lite}-tts` OpenAPI, 2026-12-08; both tiers take
 * the same input). Single-speaker only: fal's two-speaker dialogue
 * (`speakers` + `turns`) answered 422 "Gemini rejected the speech request"
 * on both tiers for every input tried on 2026-12-08, so it is left out until
 * it works (#2291). Left out too: `enable_safety_checker` (provider plumbing).
 */
const geminiTtsInput = {
	type: 'object',
	additionalProperties: false,
	required: ['prompt'],
	properties: {
		prompt: {
			type: 'string',
			minLength: 1,
			description:
				'The exact words to speak, billed per character; inline vocal events such as <laugh> or <sigh> are performed. The whole input is limited to 8,192 tokens.',
		},
		style_instructions: {
			type: 'string',
			minLength: 1,
			description:
				'How to deliver it ("calm documentary narrator"); not spoken, not billed',
		},
		voice: { enum: GEMINI_TTS_VOICES, default: 'Kore' },
	},
}

const GEMINI_TTS_VERIFIED = '2026-12-08'
/** fal's price per 1,000 spoken characters, by tier. */
const GEMINI_TTS_USD_PER_1K_CHARACTERS: Record<GeminiTtsTier, number> = {
	flash: 0.045,
	'flash-lite': 0.03,
}

/**
 * Gemini 3.8 Flash (Lite) TTS's rate card on fal, verified 2026-12-08 (fal
 * pricing API `unit_price` per `1000 characters`, continuous, no minimum):
 *   https://fal.ai/models/google/gemini-3.8-flash-tts       $0.045
 *   https://fal.ai/models/google/gemini-3.8-flash-lite-tts  $0.03
 * fal bills the spoken text only: `prompt`'s Unicode code points, inline
 * events such as `<laugh>` included, `style_instructions` excluded. Checked
 * against Billing Events of live calls: "Have a wonderful day!" 21, a
 * 16-character Chinese sentence 16 (not its 48 UTF-8 bytes), "Well <laugh>
 * that was fun." 26; a rejected request (422) billed 0.
 *
 * Usage: character × code points of `prompt`, known from the input, so the
 * estimate is exact and the measure is the same.
 */
const geminiTtsRateCard = (tier: GeminiTtsTier) => (): RateCard => ({
	version: `fal:gemini-3.8-${tier}-tts:${GEMINI_TTS_VERIFIED}`,
	source: {
		provider: 'fal',
		url: `https://fal.ai/models/google/gemini-3.8-${tier}-tts`,
		verifiedAt: GEMINI_TTS_VERIFIED,
	},
	baseUsd: 0,
	rates: [
		{
			meter: 'character',
			unitUsd: GEMINI_TTS_USD_PER_1K_CHARACTERS[tier] / 1000,
		},
	],
})

const geminiTtsUsage = (input: Record<string, unknown>): Usage[] => [
	{
		meter: 'character',
		quantity: typeof input.prompt === 'string' ? [...input.prompt].length : 0,
	},
]

const geminiTtsEstimate = (input: Record<string, unknown>): Estimate => ({
	usage: geminiTtsUsage(input),
	bound: 'exact',
})

const geminiTtsMeasure = (_outcome: Outcome, input: Record<string, unknown>) =>
	geminiTtsUsage(input)

// ---- HappyWan (Wan 4.0) ------------------------------------------------------

type HappyWanMode = 'generate' | 'extend' | 'edit'
/** fal's HappyWan endpoint a request runs on: `alibaba/happy-wan/<task>`. */
type HappyWanTask =
	| 'text-to-video'
	| 'image-to-video'
	| 'reference-to-video'
	| 'extend-video'
	| 'edit-video'

/** The longest output, and the most input video all clips of a request may total. */
const HAPPY_WAN_MAX_SECONDS = 45
/** fal's default output length when `duration` is left out. */
const HAPPY_WAN_DEFAULT_SECONDS = 5
const HAPPY_WAN_RESOLUTIONS = ['480p', '720p', '1080p'] as const
type HappyWanResolution = (typeof HAPPY_WAN_RESOLUTIONS)[number]
/** fal's list price per second, output and input video alike, at the output resolution. */
const HAPPY_WAN_USD_PER_SECOND: Record<HappyWanResolution, number> = {
	'480p': 0.05,
	'720p': 0.1,
	'1080p': 0.2,
}
const HAPPY_WAN_VERIFIED_AT = '2026-12-09'

/** The shortest input video clip fal takes. */
const HAPPY_WAN_MIN_CLIP_SECONDS = 2
/** Frame slack on an edit's reservation: its output follows the source, a frame or so longer. */
const HAPPY_WAN_EDIT_SLACK_SECONDS = 1

/** The HappyWan mode an input asks for: `mode`, generate when left out. */
const resolveHappyWanMode = (input: Record<string, unknown>): HappyWanMode =>
	input.mode === 'extend' || input.mode === 'edit' ? input.mode : 'generate'

const hasHappyWanFrames = (input: Record<string, unknown>) =>
	input.first_frame !== undefined || input.last_frame !== undefined

const hasHappyWanReferences = (input: Record<string, unknown>) =>
	input.images !== undefined ||
	input.videos !== undefined ||
	input.audios !== undefined

/**
 * The fal task an input runs, shared by validation and routing: extend and
 * edit are their own; generate is image-to-video with a first or last frame,
 * reference-to-video with references, text-to-video otherwise.
 */
export function resolveHappyWanTask(
	input: Record<string, unknown>,
): HappyWanTask {
	const mode = resolveHappyWanMode(input)
	if (mode !== 'generate') return `${mode}-video`
	if (hasHappyWanFrames(input)) return 'image-to-video'
	if (hasHappyWanReferences(input)) return 'reference-to-video'
	return 'text-to-video'
}

/**
 * HappyWan's input, ours (imported from fal's `alibaba/happy-wan/{text,image,
 * reference}-to-video`, `extend-video` and `edit-video` OpenAPI, 2026-12-09).
 * One curated model: `mode` picks generate, extend or edit, and a generate
 * input picks fal's endpoint by its media (frames → image-to-video,
 * references → reference-to-video, neither → text-to-video). Left out:
 * provider plumbing (`enable_safety_checker`).
 */
const happyWanInput = {
	type: 'object',
	additionalProperties: false,
	required: ['prompt'],
	properties: {
		mode: {
			enum: ['generate', 'extend', 'edit'],
			default: 'generate',
			description:
				'generate: from the prompt, first/last frames or references; extend: continue `video`, returning only the new segment; edit: rework `video`, the output as long as it',
		},
		prompt: {
			type: 'string',
			minLength: 1,
			maxLength: 25000,
			description:
				'Name references in list order: Image 1, Video 1 (in extend and edit, `video`), Audio 1',
		},
		video: {
			...mediaRef,
			description:
				'extend and edit only: assets://<key> of the source video (Video 1); its duration is billed',
		},
		first_frame: {
			...mediaRef,
			description: 'generate only: the first frame (image)',
		},
		last_frame: {
			...mediaRef,
			description: 'generate only: the last frame (image)',
		},
		images: {
			type: 'array',
			items: mediaRef,
			minItems: 1,
			maxItems: 50,
			description: 'generate and edit: reference images',
		},
		videos: {
			type: 'array',
			items: mediaRef,
			minItems: 1,
			maxItems: 10,
			description:
				'Reference videos, assets://<key> only, each 2–45 s at 24–60 fps; all input video together ≤ 45 s, its duration billed. generate: up to 10; extend and edit: up to 9 after `video`',
		},
		audios: {
			type: 'array',
			items: mediaRef,
			minItems: 1,
			maxItems: 10,
			description:
				'generate and edit: reference audio (wav or mp3), each 2–45 s, ≤ 45 s together',
		},
		resolution: { enum: [...HAPPY_WAN_RESOLUTIONS], default: '1080p' },
		aspect_ratio: {
			enum: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
			default: 'adaptive',
			description: 'generate only; adaptive follows the input media',
		},
		duration: {
			oneOf: [
				{ type: 'integer', minimum: 2, maximum: HAPPY_WAN_MAX_SECONDS },
				{ type: 'null' },
			],
			default: HAPPY_WAN_DEFAULT_SECONDS,
			description:
				'Output seconds (extend: of the new segment); null lets the model choose, reserved at 45. Not for edit, which follows the source',
		},
		audio: {
			type: 'boolean',
			default: true,
			description: 'Generate an audio track',
		},
	},
}

/**
 * HappyWan's rate card on fal (list price), verified 2026-12-09:
 *   https://fal.ai/models/alibaba/happy-wan/text-to-video
 *   https://fal.ai/models/alibaba/happy-wan/image-to-video
 *   https://fal.ai/models/alibaba/happy-wan/reference-to-video
 *   https://fal.ai/models/alibaba/happy-wan/extend-video
 *   https://fal.ai/models/alibaba/happy-wan/edit-video
 * Per second at the output resolution: 480p $0.05, 720p $0.10, 1080p $0.20,
 * for the output and for every input video (an extend's or edit's source and
 * reference videos). Images, audio and the audio track cost nothing.
 *
 * Usage:
 *   second/<resolution>        output seconds: the requested `duration`
 *                              (fal billed 2 for a 2 s request delivering
 *                              2.04 s); left to the model (null) or an
 *                              edit, the delivered length, reserved at 45 s
 *                              (an edit of a probed source: its length + 1 s)
 *   second/input-<resolution>  input video seconds, as probed (fal billed
 *                              2.0417 for a 2.041667 s clip); reserved at
 *                              45 s (fal's cap) while one is unknown
 */
const happyWanRateCard = (): RateCard => ({
	version: `fal:happy-wan:${HAPPY_WAN_VERIFIED_AT}`,
	source: {
		provider: 'fal',
		url: 'https://fal.ai/models/alibaba/happy-wan/reference-to-video',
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
})

const happyWanResolution = (input: Record<string, unknown>) =>
	HAPPY_WAN_RESOLUTIONS.find((r) => r === input.resolution) ?? '1080p'

/** The input videos a request sends fal: an extend's or edit's source, then its references. */
function happyWanInputVideos(input: Record<string, unknown>): unknown[] {
	const references = Array.isArray(input.videos) ? input.videos : []
	return resolveHappyWanMode(input) === 'generate' || input.video === undefined
		? references
		: [input.video, ...references]
}

/** The probed duration of an `assets://` input, or null when unknown. */
function probedSeconds(
	ref: unknown,
	assets: Readonly<Record<string, MediaMeta>> | undefined,
): number | null {
	const key = typeof ref === 'string' ? assetKeyOf(ref) : null
	const seconds = key === null ? undefined : assets?.[key]?.durationSeconds
	return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
		? seconds
		: null
}

/** Total input video seconds when every clip's is known, else null. */
function happyWanInputSeconds(
	input: Record<string, unknown>,
	assets: Readonly<Record<string, MediaMeta>> | undefined,
): number | null {
	let total = 0
	for (const video of happyWanInputVideos(input)) {
		const seconds = probedSeconds(video, assets)
		if (seconds === null) return null
		total += seconds
	}
	return total
}

/** The output seconds the input fixes: `duration`, or fal's default; null when the model picks. */
const happyWanRequestedSeconds = (input: Record<string, unknown>) =>
	resolveHappyWanMode(input) === 'edit' || input.duration === null
		? null
		: typeof input.duration === 'number'
			? input.duration
			: HAPPY_WAN_DEFAULT_SECONDS

function happyWanUsage(
	input: Record<string, unknown>,
	seconds: { outputSeconds: number; inputSeconds: number },
): Usage[] {
	const { outputSeconds, inputSeconds } = seconds
	const resolution = happyWanResolution(input)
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

function happyWanEstimate(
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
): Estimate {
	const requested = happyWanRequestedSeconds(input)
	const probed =
		happyWanInputVideos(input).length === 0
			? 0
			: happyWanInputSeconds(input, assets)
	const source =
		resolveHappyWanMode(input) === 'edit'
			? probedSeconds(input.video, assets)
			: null
	const outputSeconds =
		requested ??
		(source === null
			? HAPPY_WAN_MAX_SECONDS
			: Math.min(HAPPY_WAN_MAX_SECONDS, source + HAPPY_WAN_EDIT_SLACK_SECONDS))
	return {
		usage: happyWanUsage(input, {
			outputSeconds,
			inputSeconds: probed ?? HAPPY_WAN_MAX_SECONDS,
		}),
		bound: requested === null || probed === null ? 'upper' : 'exact',
	}
}

/**
 * Output seconds: the requested `duration` when the input fixes it; otherwise
 * what was delivered (fal's reported `duration`, else the probed file). Input
 * video seconds need every clip's probed duration: an unknown one cannot be
 * told (null).
 */
function happyWanMeasure(
	outcome: Outcome,
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
): Usage[] | null {
	const delivered =
		outcome.providerUsage?.duration ??
		outcome.filesByPointer?.['/video']?.durationSeconds
	const outputSeconds = happyWanRequestedSeconds(input) ?? delivered ?? null
	const inputSeconds = happyWanInputSeconds(input, assets)
	if (outputSeconds === null || inputSeconds === null) return null
	return happyWanUsage(input, { outputSeconds, inputSeconds })
}

/**
 * Cross-field constraints JSON Schema cannot express alone for HappyWan, and
 * fal's input video limits on the clips whose duration is probed.
 */
function validateHappyWan(
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
): Issue[] {
	if (
		input.mode !== undefined &&
		input.mode !== 'generate' &&
		input.mode !== 'extend' &&
		input.mode !== 'edit'
	)
		return []
	const mode = resolveHappyWanMode(input)
	const issues: Issue[] = []
	const notIn = (path: string) =>
		input[path] !== undefined &&
		issues.push({ path, message: `is not supported in ${mode} mode` })
	if (mode === 'generate') {
		notIn('video')
		if (hasHappyWanFrames(input) && hasHappyWanReferences(input))
			issues.push({
				path: input.first_frame !== undefined ? 'first_frame' : 'last_frame',
				message: 'cannot be combined with references (images, videos, audios)',
			})
	} else {
		if (input.video === undefined)
			issues.push({ path: 'video', message: `is required in ${mode} mode` })
		for (const path of ['first_frame', 'last_frame', 'aspect_ratio'])
			notIn(path)
		if (mode === 'extend') for (const path of ['images', 'audios']) notIn(path)
		if (mode === 'edit') notIn('duration')
		if (Array.isArray(input.videos) && input.videos.length > 9)
			issues.push({
				path: 'videos',
				message: `must have at most 9 items in ${mode} mode`,
			})
	}
	// Input video is billed by its probed duration: only an Asset has one.
	const notAsset = (value: unknown) =>
		typeof value === 'string' && assetKeyOf(value) === null
	const assetOnly = (path: string) =>
		issues.push({
			path,
			message:
				'must be an assets://<key> (upload or import it first): its duration is billed',
		})
	if (notAsset(input.video)) assetOnly('video')
	if (Array.isArray(input.videos))
		input.videos.forEach((video, index) => {
			if (notAsset(video)) assetOnly(`videos.${index}`)
		})
	// fal refuses (422) a clip outside 2–45 s or more than 45 s in all.
	const clips = [
		...(mode === 'generate' ? [] : [{ path: 'video', ref: input.video }]),
		...(Array.isArray(input.videos) ? input.videos : []).map((ref, index) => ({
			path: `videos.${index}`,
			ref,
		})),
	]
	let known = 0
	for (const { path, ref } of clips) {
		const seconds = probedSeconds(ref, assets)
		if (seconds === null) continue
		known += seconds
		if (seconds < HAPPY_WAN_MIN_CLIP_SECONDS || seconds > HAPPY_WAN_MAX_SECONDS)
			issues.push({
				path,
				message: `is ${seconds} s long; each clip must be ${HAPPY_WAN_MIN_CLIP_SECONDS}–${HAPPY_WAN_MAX_SECONDS} s`,
			})
	}
	if (known > HAPPY_WAN_MAX_SECONDS)
		issues.push({
			path: Array.isArray(input.videos) ? 'videos' : 'video',
			message: `input video totals ${known} s; at most ${HAPPY_WAN_MAX_SECONDS} s in all`,
		})
	return issues
}

// ---- Seedance 2.5 and Seedance 2.5 Flash -------------------------------------

/**
 * The two Seedance 2.5 models fal sells, each its own fal group and price:
 * `standard` is fal's `bytedance/seedance-2.5/us/*` (US-hosted, the only
 * non-Flash Seedance 2.5 fal offers), `flash` its `…/flash/*`.
 */
type SeedanceTier = 'standard' | 'flash'
type SeedanceMode = 'generate' | 'extend' | 'edit'
/** fal's Seedance 2.5 endpoint a request runs on: `bytedance/seedance-2.5/<us|flash>/<task>`. */
type SeedanceTask = 'text-to-video' | 'image-to-video' | 'reference-to-video'

const SEEDANCE_RESOLUTIONS = {
	standard: ['480p', '720p', '1080p', '4k'],
	flash: ['480p', '720p'],
} as const satisfies Record<SeedanceTier, readonly string[]>
type SeedanceResolution = (typeof SEEDANCE_RESOLUTIONS)['standard'][number]
const SEEDANCE_ASPECT_RATIOS = [
	'auto',
	'21:9',
	'16:9',
	'4:3',
	'1:1',
	'3:4',
	'9:16',
] as const
/** fal's reference limits per tier: images, videos (an extend's or edit's source included), audios. */
const SEEDANCE_MAX_REFERENCES = {
	standard: { images: 30, videos: 10, audios: 10 },
	flash: { images: 10, videos: 5, audios: 5 },
} as const satisfies Record<
	SeedanceTier,
	Record<'images' | 'videos' | 'audios', number>
>
const SEEDANCE_MIN_SECONDS = 4
const SEEDANCE_MAX_SECONDS = 30
/** pica's default output length; fal's own default is `auto` (the model picks, up to 30 s). */
export const SEEDANCE_DEFAULT_SECONDS = 5
/** Each reference clip (video or audio) fal takes is 1.8–30.2 s, and each kind ≤ 30.2 s in all. */
const SEEDANCE_MIN_CLIP_SECONDS = 1.8
const SEEDANCE_MAX_CLIP_SECONDS = 30.2
/**
 * fal delivers a requested `duration` one frame long (4 s → 97 frames,
 * 4.041667 s) and bills what it delivered; the reservation allows six frames.
 */
const SEEDANCE_SLACK_SECONDS = 0.25
/** fal's token count: output width × height × video seconds × 24 / 1024. */
const SEEDANCE_TOKENS_PER_PIXEL_SECOND = 24 / 1024
/**
 * The short side of an output at each resolution: delivered 480p 16:9 is
 * 854×480. The reservation assumes the widest aspect (21:9, short side × 7/3);
 * the measure reads the delivered size.
 */
const SEEDANCE_SHORT_SIDE: Record<SeedanceResolution, number> = {
	'480p': 480,
	'720p': 720,
	'1080p': 1080,
	'4k': 2160,
}
const SEEDANCE_WIDEST_ASPECT = 21 / 9
const SEEDANCE_VERIFIED_AT = '2026-12-09'
/**
 * fal's price per 1,000 tokens, by tier and resolution: `output` without any
 * reference video, `video` for the whole request once one is sent.
 */
const SEEDANCE_USD_PER_1K_TOKENS: {
	[T in SeedanceTier]: Record<
		(typeof SEEDANCE_RESOLUTIONS)[T][number],
		{ output: number; video: number }
	>
} = {
	standard: {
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

/** The Seedance mode an input asks for: `mode`, generate when left out. */
export const resolveSeedanceMode = (
	input: Record<string, unknown>,
): SeedanceMode =>
	input.mode === 'extend' || input.mode === 'edit' ? input.mode : 'generate'

const hasSeedanceFrames = (input: Record<string, unknown>) =>
	input.first_frame !== undefined || input.last_frame !== undefined

const hasSeedanceReferences = (input: Record<string, unknown>) =>
	input.images !== undefined ||
	input.videos !== undefined ||
	input.audios !== undefined

/**
 * The fal endpoint an input runs on, shared by validation and routing: extend
 * and edit are reference-to-video's `extension` and `editing` tasks; generate
 * is image-to-video with a first frame, reference-to-video with references,
 * text-to-video otherwise.
 */
export function resolveSeedanceTask(
	input: Record<string, unknown>,
): SeedanceTask {
	if (resolveSeedanceMode(input) !== 'generate') return 'reference-to-video'
	if (hasSeedanceFrames(input)) return 'image-to-video'
	if (hasSeedanceReferences(input)) return 'reference-to-video'
	return 'text-to-video'
}

/** The input videos a request sends fal, in prompt order: an extend's or edit's source, then its references. */
export function seedanceInputVideos(input: Record<string, unknown>): unknown[] {
	const references = Array.isArray(input.videos) ? input.videos : []
	return resolveSeedanceMode(input) === 'generate' || input.video === undefined
		? references
		: [input.video, ...references]
}

/**
 * Seedance 2.5's input, ours (imported from fal's `bytedance/seedance-2.5/
 * {us,flash}/{text,image,reference}-to-video` OpenAPI, 2026-12-09); the tiers
 * differ only in resolutions and reference counts. `mode` picks generate,
 * extend or edit, and a generate input picks fal's endpoint by its media.
 * Left out: draft mode (`draft`, a 480p preview completed later by its
 * `draft_id` on `us/draft/complete`), `return_last_frame` (a second output),
 * encoding plumbing (`codec`, `bitrate_mode`, `output_format`), `seed`,
 * `end_user_id`, and fal's `task: auto`.
 */
const seedanceInput = (tier: SeedanceTier) => {
	const max = SEEDANCE_MAX_REFERENCES[tier]
	return {
		type: 'object',
		additionalProperties: false,
		properties: {
			mode: {
				enum: ['generate', 'extend', 'edit'],
				default: 'generate',
				description:
					'generate: from the prompt, first/last frames or references; extend: continue `video`; edit: rework `video`, the output as long as it',
			},
			prompt: {
				type: 'string',
				minLength: 1,
				description:
					'Required without frames or references. Name references as @Image1, @Video1 (in extend and edit, `video`), @Audio1, in list order',
			},
			video: {
				...mediaRef,
				description:
					'extend and edit only: assets://<key> of the source video (@Video1), 1.8–30.2 s; its duration is billed',
			},
			first_frame: {
				...mediaRef,
				description: 'generate only: the first frame (image)',
			},
			last_frame: {
				...mediaRef,
				description: 'generate only, with first_frame: the last frame (image)',
			},
			images: {
				type: 'array',
				items: mediaRef,
				minItems: 1,
				maxItems: max.images,
				description: 'Reference images',
			},
			videos: {
				type: 'array',
				items: mediaRef,
				minItems: 1,
				maxItems: max.videos,
				description: `Reference videos, assets://<key> only, each 1.8–30.2 s, all input video together ≤ 30.2 s, its duration billed; extend and edit: up to ${max.videos - 1} after \`video\``,
			},
			audios: {
				type: 'array',
				items: mediaRef,
				minItems: 1,
				maxItems: max.audios,
				description:
					'Reference audio (mp3 or wav), each 1.8–30.2 s, ≤ 30.2 s together',
			},
			resolution: {
				enum: [...SEEDANCE_RESOLUTIONS[tier]],
				default: '720p',
			},
			aspect_ratio: {
				enum: [...SEEDANCE_ASPECT_RATIOS],
				default: 'auto',
				description:
					'generate from text or references only; frames, extend and edit follow the input media',
			},
			duration: {
				oneOf: [
					{
						type: 'integer',
						minimum: SEEDANCE_MIN_SECONDS,
						maximum: SEEDANCE_MAX_SECONDS,
					},
					{ type: 'null' },
				],
				default: SEEDANCE_DEFAULT_SECONDS,
				description:
					'Output seconds (extend: of the new segment); null lets the model choose, reserved at 30. Not for edit, which follows the source',
			},
			audio: {
				type: 'boolean',
				default: true,
				description:
					'Generate synchronized audio (effects, ambience, lip-synced speech); same price',
			},
		},
	}
}

/**
 * Seedance 2.5's rate card on fal, verified 2026-12-09 (fal pricing API
 * `unit_price` per `1000 tokens`: us $0.0214, flash $0.014; the per-resolution
 * and reference-video rates from the model pages):
 *   https://fal.ai/models/bytedance/seedance-2.5/us/reference-to-video
 *   https://fal.ai/models/bytedance/seedance-2.5/flash/reference-to-video
 * Per 1,000 tokens, tokens = output width × height × (input video seconds +
 * output seconds) × 24 / 1024. Standard: 480p/720p $0.0214, 1080p $0.0234,
 * 4k $0.0094; once any reference video is sent the whole request is billed
 * at 480p/720p $0.0128, 1080p $0.014, 4k $0.0058. Flash: $0.014, × 0.614
 * with reference video. Images, audio and the audio track cost nothing.
 * Checked against Billing Events of live 480p 16:9 `duration: 4` runs: both
 * tiers delivered 854×480 × 4.041667 s (97 frames) and billed 38.83 (×1,000
 * tokens), the delivered length, not the requested 4 s.
 *
 * Usage: token/<resolution> (no reference video) or token/video-<resolution>
 * (with one); reserved for the widest output (21:9) over the requested
 * seconds + six frames (30 s when the model picks; an edit: its probed source
 * + six frames, else 30.2 s) plus input video at its probed length (30.2 s
 * while one is unknown); charged on the delivered size and length.
 */
const seedanceRateCard = (tier: SeedanceTier) => (): RateCard => ({
	version: `fal:seedance-2.5${tier === 'flash' ? '-flash' : ''}:${SEEDANCE_VERIFIED_AT}`,
	source: {
		provider: 'fal',
		url: `https://fal.ai/models/bytedance/seedance-2.5/${tier === 'flash' ? 'flash' : 'us'}/reference-to-video`,
		verifiedAt: SEEDANCE_VERIFIED_AT,
	},
	baseUsd: 0,
	rates: Object.entries(SEEDANCE_USD_PER_1K_TOKENS[tier]).flatMap(
		([resolution, usd]) => [
			{ meter: 'token' as const, tier: resolution, unitUsd: usd.output / 1000 },
			{
				meter: 'token' as const,
				tier: `video-${resolution}`,
				unitUsd: usd.video / 1000,
			},
		],
	),
})

const seedanceResolution = (input: Record<string, unknown>) =>
	(Object.keys(SEEDANCE_SHORT_SIDE) as SeedanceResolution[]).find(
		(r) => r === input.resolution,
	) ?? '720p'

/** Total input video seconds when every clip's is known, else null. */
function seedanceInputSeconds(
	input: Record<string, unknown>,
	assets: Readonly<Record<string, MediaMeta>> | undefined,
): number | null {
	let total = 0
	for (const video of seedanceInputVideos(input)) {
		const seconds = probedSeconds(video, assets)
		if (seconds === null) return null
		total += seconds
	}
	return total
}

/** The output seconds the input fixes: `duration`, or pica's default; null when the model picks or an edit follows its source. */
const seedanceRequestedSeconds = (input: Record<string, unknown>) =>
	resolveSeedanceMode(input) === 'edit' || input.duration === null
		? null
		: typeof input.duration === 'number'
			? input.duration
			: SEEDANCE_DEFAULT_SECONDS

function seedanceUsage(
	input: Record<string, unknown>,
	args: { pixels: number; outputSeconds: number; inputSeconds: number },
): Usage[] {
	const resolution = seedanceResolution(input)
	const withVideo = seedanceInputVideos(input).length > 0
	return [
		{
			meter: 'token',
			tier: withVideo ? `video-${resolution}` : resolution,
			quantity:
				args.pixels *
				(args.inputSeconds + args.outputSeconds) *
				SEEDANCE_TOKENS_PER_PIXEL_SECOND,
		},
	]
}

function seedanceEstimate(
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
): Estimate {
	const short = SEEDANCE_SHORT_SIDE[seedanceResolution(input)]
	const pixels = short * Math.ceil(short * SEEDANCE_WIDEST_ASPECT)
	const requested = seedanceRequestedSeconds(input)
	const source =
		resolveSeedanceMode(input) === 'edit'
			? probedSeconds(input.video, assets)
			: null
	const outputSeconds =
		requested === null
			? resolveSeedanceMode(input) === 'edit'
				? // fal's output is 4–30 s whatever the source; an edit's is
					// assumed to follow its source (unverified by a run).
					Math.max(SEEDANCE_MIN_SECONDS, source ?? SEEDANCE_MAX_CLIP_SECONDS) +
					SEEDANCE_SLACK_SECONDS
				: SEEDANCE_MAX_SECONDS + SEEDANCE_SLACK_SECONDS
			: requested + SEEDANCE_SLACK_SECONDS
	const inputSeconds =
		seedanceInputVideos(input).length === 0
			? 0
			: (seedanceInputSeconds(input, assets) ?? SEEDANCE_MAX_CLIP_SECONDS)
	return {
		usage: seedanceUsage(input, { pixels, outputSeconds, inputSeconds }),
		bound: 'upper',
	}
}

/**
 * Tokens on the delivered video's probed size and length (fal reports
 * neither), plus every input clip's probed length; null when any is unknown.
 */
function seedanceMeasure(
	outcome: Outcome,
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
): Usage[] | null {
	const video = outcome.filesByPointer?.['/video']
	const inputSeconds = seedanceInputSeconds(input, assets)
	if (
		video?.width === undefined ||
		video.height === undefined ||
		video.durationSeconds === undefined ||
		inputSeconds === null
	)
		return null
	return seedanceUsage(input, {
		pixels: video.width * video.height,
		outputSeconds: video.durationSeconds,
		inputSeconds,
	})
}

/**
 * Cross-field constraints JSON Schema cannot express alone for Seedance 2.5,
 * and fal's clip limits on the inputs whose duration is probed.
 */
const validateSeedance =
	(tier: SeedanceTier) =>
	(
		input: Record<string, unknown>,
		assets?: Readonly<Record<string, MediaMeta>>,
	): Issue[] => {
		if (
			input.mode !== undefined &&
			input.mode !== 'generate' &&
			input.mode !== 'extend' &&
			input.mode !== 'edit'
		)
			return []
		const mode = resolveSeedanceMode(input)
		const issues: Issue[] = []
		const notIn = (path: string) =>
			input[path] !== undefined &&
			issues.push({ path, message: `is not supported in ${mode} mode` })
		if (mode === 'generate') {
			notIn('video')
			if (hasSeedanceFrames(input)) {
				if (hasSeedanceReferences(input))
					issues.push({
						path:
							input.first_frame !== undefined ? 'first_frame' : 'last_frame',
						message:
							'cannot be combined with references (images, videos, audios)',
					})
				if (input.first_frame === undefined)
					issues.push({
						path: 'last_frame',
						message: 'needs first_frame',
					})
				if (input.aspect_ratio !== undefined && input.aspect_ratio !== 'auto')
					issues.push({
						path: 'aspect_ratio',
						message: 'follows the first frame; leave it out or auto',
					})
			}
			if (resolveSeedanceTask(input) === 'text-to-video' && !input.prompt)
				issues.push({
					path: 'prompt',
					message: 'is required without frames or references',
				})
		} else {
			if (input.video === undefined)
				issues.push({ path: 'video', message: `is required in ${mode} mode` })
			for (const path of ['first_frame', 'last_frame', 'aspect_ratio'])
				notIn(path)
			if (mode === 'edit') notIn('duration')
			const most = SEEDANCE_MAX_REFERENCES[tier].videos - 1
			if (Array.isArray(input.videos) && input.videos.length > most)
				issues.push({
					path: 'videos',
					message: `must have at most ${most} items in ${mode} mode`,
				})
		}
		// Input video is billed by its probed duration: only an Asset has one.
		const notAsset = (value: unknown) =>
			typeof value === 'string' && assetKeyOf(value) === null
		const assetOnly = (path: string) =>
			issues.push({
				path,
				message:
					'must be an assets://<key> (upload or import it first): its duration is billed',
			})
		if (mode !== 'generate' && notAsset(input.video)) assetOnly('video')
		if (Array.isArray(input.videos))
			input.videos.forEach((video, index) => {
				if (notAsset(video)) assetOnly(`videos.${index}`)
			})
		// fal refuses (422) a clip outside 1.8–30.2 s, or more than 30.2 s of
		// video, or of audio, in all.
		const clipsOf = (kind: 'videos' | 'audios') => [
			...(kind === 'videos' && mode !== 'generate'
				? [{ path: 'video', ref: input.video }]
				: []),
			...(Array.isArray(input[kind]) ? (input[kind] as unknown[]) : []).map(
				(ref, index) => ({ path: `${kind}.${index}`, ref }),
			),
		]
		for (const kind of ['videos', 'audios'] as const) {
			let known = 0
			for (const { path, ref } of clipsOf(kind)) {
				const seconds = probedSeconds(ref, assets)
				if (seconds === null) continue
				known += seconds
				if (
					seconds < SEEDANCE_MIN_CLIP_SECONDS ||
					seconds > SEEDANCE_MAX_CLIP_SECONDS
				)
					issues.push({
						path,
						message: `is ${seconds} s long; each clip must be ${SEEDANCE_MIN_CLIP_SECONDS}–${SEEDANCE_MAX_CLIP_SECONDS} s`,
					})
			}
			if (known > SEEDANCE_MAX_CLIP_SECONDS)
				issues.push({
					path:
						kind === 'videos' && !Array.isArray(input.videos) ? 'video' : kind,
					message: `${kind === 'videos' ? 'input video' : 'input audio'} totals ${known} s; at most ${SEEDANCE_MAX_CLIP_SECONDS} s in all`,
				})
		}
		return issues
	}

// ---- Gemini Omni Flash 1.2 ----------------------------------------------------

/** fal's Gemini Omni Flash 1.2 endpoint a request runs on: `google/gemini-omni-flash/v1.2/<task>`. */
type GeminiOmniTask = 'text-to-video' | 'image-to-video' | 'reference-to-video'

const GEMINI_OMNI_RESOLUTIONS = ['360p', '720p', '1080p', '4k'] as const
type GeminiOmniResolution = (typeof GEMINI_OMNI_RESOLUTIONS)[number]
/** fal's output length limits, its default, and the cap with a last frame. */
const GEMINI_OMNI_MIN_SECONDS = 3
const GEMINI_OMNI_MAX_SECONDS = 15
export const GEMINI_OMNI_DEFAULT_SECONDS = 8
const GEMINI_OMNI_MAX_SECONDS_WITH_LAST_FRAME = 10
/** fal's limit on each reference video. */
const GEMINI_OMNI_MAX_CLIP_SECONDS = 15
const GEMINI_OMNI_VERIFIED_AT = '2026-12-09'
/** fal's list price per output second, by resolution (audio included). */
const GEMINI_OMNI_USD_PER_SECOND: Record<GeminiOmniResolution, number> = {
	'360p': 0.0273,
	'720p': 0.0819,
	'1080p': 0.1229,
	'4k': 0.2457,
}
/** fal's price per input token: $1.50 per million (text, image, video). */
const GEMINI_OMNI_USD_PER_TOKEN = 1.5 / 1_000_000
/**
 * fal bills tokens it does not report (the prompt, every image and reference
 * video, and the model's own thinking): pica charges them as estimated from
 * the input, calibrated on the live runs of 2026-12-09 (see the rate card).
 */
const GEMINI_OMNI_TOKENS = {
	/** Per request, a short prompt and no media: 5,422–5,747 billed. */
	base: 6000,
	/** Per first, last or reference image: 1,300–2,100 billed on top. */
	image: 2000,
	/** Per second of reference video: 2,457 billed. */
	videoSecond: 2500,
	/** Prompt characters per token. */
	promptChars: 4,
}

const hasGeminiOmniFrames = (input: Record<string, unknown>) =>
	input.first_frame !== undefined || input.last_frame !== undefined

const hasGeminiOmniReferences = (input: Record<string, unknown>) =>
	input.images !== undefined || input.videos !== undefined

/**
 * The fal endpoint an input runs on, shared by validation and routing:
 * image-to-video with frames, reference-to-video with references,
 * text-to-video otherwise.
 */
export function resolveGeminiOmniTask(
	input: Record<string, unknown>,
): GeminiOmniTask {
	if (hasGeminiOmniFrames(input)) return 'image-to-video'
	if (hasGeminiOmniReferences(input)) return 'reference-to-video'
	return 'text-to-video'
}

/**
 * Gemini Omni Flash 1.2's input, ours (imported from fal's
 * `google/gemini-omni-flash/v1.2/{text,image,reference}-to-video` OpenAPI,
 * 2026-12-09): an input picks fal's endpoint by its media. Native audio is
 * always generated; fal offers no switch.
 */
const geminiOmniInput = {
	type: 'object',
	additionalProperties: false,
	required: ['prompt'],
	properties: {
		prompt: {
			type: 'string',
			minLength: 1,
			maxLength: 20000,
			description:
				'Name references as <IMAGE_REF_0>, <VIDEO_REF_0>, in list order; with frames, how to animate or interpolate them',
		},
		first_frame: {
			...mediaRef,
			description: 'The first frame (image) to animate',
		},
		last_frame: {
			...mediaRef,
			description:
				'With first_frame: the last frame (image) to interpolate to; duration ≤ 10 s',
		},
		images: {
			type: 'array',
			items: mediaRef,
			minItems: 1,
			maxItems: 10,
			description: 'Reference images for subjects and settings',
		},
		videos: {
			type: 'array',
			items: mediaRef,
			minItems: 1,
			maxItems: 3,
			description:
				'Reference videos, assets://<key> only, each ≤ 15 s; billed as input tokens by duration',
		},
		resolution: {
			enum: [...GEMINI_OMNI_RESOLUTIONS],
			default: '720p',
			description: '360p for cheap drafts',
		},
		aspect_ratio: { enum: ['16:9', '9:16'], default: '16:9' },
		duration: {
			type: 'integer',
			minimum: GEMINI_OMNI_MIN_SECONDS,
			maximum: GEMINI_OMNI_MAX_SECONDS,
			default: GEMINI_OMNI_DEFAULT_SECONDS,
			description: 'Output seconds; at most 10 with last_frame',
		},
	},
}

/**
 * Gemini Omni Flash 1.2's rate card on fal, verified 2026-12-09 (fal pricing
 * API `unit_price` $0.0273 per `seconds` on all three endpoints, the 360p
 * rate; the other resolutions and the token rate from the model pages):
 *   https://fal.ai/models/google/gemini-omni-flash/v1.2/text-to-video
 *   https://fal.ai/models/google/gemini-omni-flash/v1.2/image-to-video
 *   https://fal.ai/models/google/gemini-omni-flash/v1.2/reference-to-video
 * Per output second: 360p $0.0273, 720p $0.0819, 1080p $0.1229, 4k $0.2457,
 * audio included; plus input tokens (text, image, video) at $1.50 per
 * million, and on reference-to-video the model's text and thought tokens.
 * Billing Events report the total as 360p-equivalent `seconds`. Live 3 s runs
 * delivered a 3.000 s video (72 frames at 24 fps; the audio track 3.029 s)
 * and billed 3 s at the resolution's rate plus 5,400–7,600 tokens' worth;
 * a 4 s run with two 3.03 s reference videos billed 21,600 tokens' worth.
 *
 * Usage:
 *   second/<resolution>  the requested `duration`, what fal bills
 *   token                fal reports none: estimated from the input
 *                        (`GEMINI_OMNI_TOKENS`), reference video by its
 *                        probed length, reserved at 15 s while one is
 *                        unknown; charged as estimated
 */
const geminiOmniRateCard = (): RateCard => ({
	version: `fal:gemini-omni-flash-1.2:${GEMINI_OMNI_VERIFIED_AT}`,
	source: {
		provider: 'fal',
		url: 'https://fal.ai/models/google/gemini-omni-flash/v1.2/reference-to-video',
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
})

/** Total reference video seconds when every clip's is known, else null. */
function geminiOmniVideoSeconds(
	input: Record<string, unknown>,
	assets: Readonly<Record<string, MediaMeta>> | undefined,
): number | null {
	let total = 0
	for (const video of Array.isArray(input.videos) ? input.videos : []) {
		const seconds = probedSeconds(video, assets)
		if (seconds === null) return null
		total += seconds
	}
	return total
}

function geminiOmniUsage(
	input: Record<string, unknown>,
	videoSeconds: number,
): Usage[] {
	const resolution =
		GEMINI_OMNI_RESOLUTIONS.find((r) => r === input.resolution) ?? '720p'
	const images =
		(input.first_frame === undefined ? 0 : 1) +
		(input.last_frame === undefined ? 0 : 1) +
		(Array.isArray(input.images) ? input.images.length : 0)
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

function geminiOmniEstimate(
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
): Estimate {
	const known = geminiOmniVideoSeconds(input, assets)
	const videos = Array.isArray(input.videos) ? input.videos.length : 0
	return {
		usage: geminiOmniUsage(
			input,
			known ?? videos * GEMINI_OMNI_MAX_CLIP_SECONDS,
		),
		bound: known === null ? 'upper' : 'exact',
	}
}

/** The requested seconds and the estimated tokens; null while a reference video's length is unknown. */
function geminiOmniMeasure(
	_outcome: Outcome,
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
): Usage[] | null {
	const videoSeconds = geminiOmniVideoSeconds(input, assets)
	return videoSeconds === null ? null : geminiOmniUsage(input, videoSeconds)
}

/**
 * Cross-field constraints JSON Schema cannot express alone for Gemini Omni
 * Flash 1.2, and fal's 15 s limit on each probed reference video.
 */
function validateGeminiOmni(
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
): Issue[] {
	const issues: Issue[] = []
	if (hasGeminiOmniFrames(input) && hasGeminiOmniReferences(input))
		issues.push({
			path: input.first_frame !== undefined ? 'first_frame' : 'last_frame',
			message: 'cannot be combined with references (images, videos)',
		})
	if (input.last_frame !== undefined) {
		if (input.first_frame === undefined)
			issues.push({ path: 'last_frame', message: 'needs first_frame' })
		const seconds =
			typeof input.duration === 'number'
				? input.duration
				: GEMINI_OMNI_DEFAULT_SECONDS
		if (seconds > GEMINI_OMNI_MAX_SECONDS_WITH_LAST_FRAME)
			issues.push({
				path: 'duration',
				message: `must be at most ${GEMINI_OMNI_MAX_SECONDS_WITH_LAST_FRAME} with last_frame`,
			})
	}
	if (Array.isArray(input.videos))
		input.videos.forEach((video, index) => {
			const path = `videos.${index}`
			if (typeof video === 'string' && assetKeyOf(video) === null)
				issues.push({
					path,
					message:
						'must be an assets://<key> (upload or import it first): its duration is billed',
				})
			const seconds = probedSeconds(video, assets)
			if (seconds !== null && seconds > GEMINI_OMNI_MAX_CLIP_SECONDS)
				issues.push({
					path,
					message: `is ${seconds} s long; each reference video must be at most ${GEMINI_OMNI_MAX_CLIP_SECONDS} s`,
				})
		})
	return issues
}

// ---- Nano Banana 2.1 ----------------------------------------------------------

type NanoBananaMode = 'generate' | 'edit'
type NanoBananaResolution = '1K' | '2K' | '4K'
type NanoBananaThinking = 'minimal' | 'medium' | 'high'

/** The Nano Banana mode an input asks for: reference images make it an edit. */
export const resolveNanoBananaMode = (
	input: Record<string, unknown>,
): NanoBananaMode => (input.images === undefined ? 'generate' : 'edit')

/**
 * Nano Banana 2.1's input, ours (imported from fal's `google/nano-banana-2.1`
 * and `google/nano-banana-2.1/edit` OpenAPI, 2026-12-09; the 14-reference
 * limit is the edit page's). One model: `images` given makes it an edit.
 * Left out: provider plumbing (`sync_mode`), the moderation knob
 * (`safety_tolerance`, fal's default), `limit_generations: false` (any number
 * of images and text per request), and context pica cannot meter from the
 * input (`enable_web_search`: search results as input tokens; edit's
 * `video_url` / `pdf_url`: up to 15 MB as input tokens).
 */
const nanoBananaInput = {
	type: 'object',
	additionalProperties: false,
	required: ['prompt'],
	properties: {
		prompt: { type: 'string', minLength: 3, maxLength: 50000 },
		images: {
			type: 'array',
			items: mediaRef,
			minItems: 1,
			maxItems: 14,
			description:
				'Reference images; given, the model edits or combines them (relight, restyle, fuse)',
		},
		system_prompt: {
			type: 'string',
			maxLength: 50000,
			description: 'A system instruction steering style across the request',
		},
		num_images: {
			type: 'integer',
			minimum: 1,
			maximum: 4,
			default: 1,
			description: 'Each image is its own generation',
		},
		aspect_ratio: {
			enum: [
				'auto',
				'21:9',
				'16:9',
				'3:2',
				'4:3',
				'5:4',
				'1:1',
				'4:5',
				'3:4',
				'2:3',
				'9:16',
				'4:1',
				'1:4',
				'8:1',
				'1:8',
			],
			default: 'auto',
			description: "'auto': from the prompt, or the input image's when editing",
		},
		resolution: {
			enum: ['1K', '2K', '4K'],
			default: '1K',
			description: 'About 1, 4 or 16 megapixels',
		},
		thinking_level: {
			enum: ['minimal', 'medium', 'high'],
			default: 'medium',
			description: 'How much the model reasons before rendering',
		},
		output_format: { enum: ['png', 'jpeg', 'webp'], default: 'png' },
	},
}

const NANO_BANANA_VERIFIED_AT = '2026-12-09'
/** fal's price per token, by kind: Google's token rates. */
const NANO_BANANA_USD_PER_TOKEN = {
	input: 1.764 / 1e6,
	text: 8.823 / 1e6,
	image: 35.294 / 1e6,
}
/** Google's output tokens per image at each resolution, whatever the aspect ratio. */
const NANO_BANANA_IMAGE_TOKENS: Record<NanoBananaResolution, number> = {
	'1K': 1120,
	'2K': 1680,
	'4K': 3780,
}
/** Input tokens per reference image. */
const NANO_BANANA_REFERENCE_TOKENS = 1120
/**
 * Thinking tokens allowed per image: `minimal` measured 0, `medium` measured
 * 463 on a one-line prompt (allowed about twice that), `high` unmeasured.
 */
const NANO_BANANA_THINKING_TOKENS: Record<NanoBananaThinking, number> = {
	minimal: 0,
	medium: 1000,
	high: 4000,
}

/**
 * Nano Banana 2.1's rate card on fal, verified 2026-12-09 (the pricing API
 * answers `unit_price` 1 per `units`: Billing Events' quantity is USD):
 *   https://fal.ai/models/google/nano-banana-2.1
 *   https://fal.ai/models/google/nano-banana-2.1/edit
 * Google's tokens: input (prompt, system prompt, reference images) $1.764,
 * output text and thinking $8.823, output image $35.294 per 1M. Each output
 * image is its own generation: the prompt, every reference and the thinking
 * count once per image. Checked against Billing Events of live calls: 1K,
 * `minimal`, 8:1, a 48-character prompt $0.039549 (1,120 image tokens and 11
 * input tokens); 1K, `medium` $0.043634 (463 thinking tokens more).
 *
 * fal's result reports no tokens, so usage is metered on allowances, per
 * delivered image:
 *   token/image = the resolution's image tokens (1,120, 1,680 or 3,780)
 *   token/input = UTF-8 bytes of prompt and system prompt (a byte-fallback
 *                 tokenizer's bound) + 1,120 per reference image
 *   token/text  = the thinking level's allowance (0, 1,000 or 4,000)
 * Cost reconciliation (`cost.drift`) tells when the allowances are off.
 */
const nanoBananaRateCard = (): RateCard => ({
	version: `fal:nano-banana-2.1:${NANO_BANANA_VERIFIED_AT}`,
	source: {
		provider: 'fal',
		url: 'https://fal.ai/models/google/nano-banana-2.1',
		verifiedAt: NANO_BANANA_VERIFIED_AT,
	},
	baseUsd: 0,
	rates: Object.entries(NANO_BANANA_USD_PER_TOKEN).map(([tier, unitUsd]) => ({
		meter: 'token' as const,
		tier,
		unitUsd,
	})),
})

const utf8Bytes = (value: unknown) =>
	typeof value === 'string' ? new TextEncoder().encode(value).length : 0

/** Nano Banana usage for `images` delivered output images. */
function nanoBananaUsage(
	input: Record<string, unknown>,
	images: number,
): Usage[] {
	const resolution =
		input.resolution === '2K' || input.resolution === '4K'
			? input.resolution
			: '1K'
	const thinking =
		input.thinking_level === 'minimal' || input.thinking_level === 'high'
			? input.thinking_level
			: 'medium'
	const references =
		resolveNanoBananaMode(input) === 'edit' && Array.isArray(input.images)
			? input.images.length
			: 0
	const inputTokens =
		utf8Bytes(input.prompt) +
		utf8Bytes(input.system_prompt) +
		references * NANO_BANANA_REFERENCE_TOKENS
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

const nanoBananaEstimate = (input: Record<string, unknown>): Estimate => ({
	usage: nanoBananaUsage(input, requestedImages(input)),
	bound: 'exact',
})

const nanoBananaMeasure = (outcome: Outcome, input: Record<string, unknown>) =>
	nanoBananaUsage(input, outcome.files.length)

// ---- Output schemas ---------------------------------------------------------
//
// A result is a document of its model's `outputSchema`; a media field is
// a `media-ref`: the provider's public https URL in the draft a route maps,
// `assets://<key>` once pica stored it. Nullable fields are `oneOf` with null
// (spec rendering keeps the `| null`; `anyOf` null stays fal's "optional").

/** A media field of a result. */
const mediaOutput = {
	type: 'string',
	format: 'media-ref',
	description: 'assets://<key>',
}

const nullable = (schema: Record<string, unknown>) => ({
	oneOf: [schema, { type: 'null' }],
})

/** One or more images: the GPT Image, Nano Banana and Seedream generate/edit result. */
const imagesOutput = {
	type: 'object',
	additionalProperties: false,
	required: ['images'],
	properties: {
		images: { type: 'array', items: mediaOutput, minItems: 1 },
	},
}

const box = (description: string) => ({
	type: 'array',
	items: { type: 'number' },
	minItems: 4,
	maxItems: 4,
	description,
})

const boundingBoxOutput = {
	type: 'object',
	additionalProperties: false,
	required: ['absolute', 'normalized'],
	properties: {
		absolute: box('[left, top, right, bottom] pixels of the base image'),
		normalized: box('[left, top, right, bottom] normalized to 0–1000'),
	},
}

const textStyleOutput = {
	type: 'object',
	additionalProperties: false,
	required: [
		'similar_font_family',
		'foreground_color',
		'bold',
		'italic',
		'underline',
		'strikethrough',
		'shadow',
		'translucent',
	],
	properties: {
		similar_font_family: { type: 'string' },
		foreground_color: nullable({ type: 'string' }),
		bold: { type: 'boolean' },
		italic: { type: 'boolean' },
		underline: { type: 'boolean' },
		strikethrough: { type: 'boolean' },
		shadow: { type: 'boolean' },
		translucent: { type: 'boolean' },
	},
}

const textRecognitionOutput = {
	type: 'object',
	additionalProperties: false,
	required: ['text', 'lines'],
	properties: {
		text: { type: 'string' },
		lines: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['bounding_box', 'runs'],
				properties: {
					bounding_box: boundingBoxOutput,
					runs: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: false,
							required: ['text', 'style'],
							properties: {
								text: { type: 'string' },
								style: textStyleOutput,
							},
						},
					},
				},
			},
		},
	},
}

/** Seedream 5.5 layerize: the base image, then each layer above it in z-order. */
const layerizeOutput = {
	type: 'object',
	additionalProperties: false,
	required: ['base', 'layers'],
	properties: {
		base: { ...mediaOutput, description: 'assets://<key>: the base image' },
		layers: {
			type: 'array',
			description: 'The layers above the base, in z-order',
			items: {
				type: 'object',
				additionalProperties: false,
				required: [
					'image',
					'zIndex',
					'boundingBox',
					'name',
					'description',
					'textRecognition',
				],
				properties: {
					image: mediaOutput,
					zIndex: { type: 'integer', minimum: 1 },
					boundingBox: boundingBoxOutput,
					name: nullable({ type: 'string' }),
					description: nullable({ type: 'string' }),
					textRecognition: nullable(textRecognitionOutput),
				},
			},
		},
	},
}

const seedreamOutput = { oneOf: [imagesOutput, layerizeOutput] }

const seedreamOutputFor = (input: Record<string, unknown>) =>
	resolveSeedreamMode(input) === 'layerize' ? layerizeOutput : imagesOutput

/** Speech: one audio file. fal returns no word timestamps, so no `words`. */
const speechOutput = {
	type: 'object',
	additionalProperties: false,
	required: ['audio'],
	properties: {
		audio: { ...mediaOutput, description: 'assets://<key>: WAV audio' },
	},
}

/** One video: the HappyWan and Seedance 2.5 result in every mode (an extend's is only the new segment). */
const videoOutput = {
	type: 'object',
	additionalProperties: false,
	required: ['video'],
	properties: { video: mediaOutput },
}

/** A curated model: what the API shows of it, and how it is validated and metered. */
type CuratedModel = {
	id: string
	description: string
	task: ModelSummary['task']
	status: 'active'
	inputSchema: Record<string, unknown>
	/** JSON Schema of the result, every mode of the model (`oneOf` across them). */
	outputSchema: Record<string, unknown>
	/**
	 * The one result schema this input produces, when the model has several
	 * modes; absent, `outputSchema`. Validation, the mock and manifest checks
	 * read it through `outputSchemaOf`.
	 */
	outputSchemaFor?: (input: Record<string, unknown>) => Record<string, unknown>
	/** The provider's price list this request is priced on, frozen on its task. */
	rateCard: (input: Record<string, unknown>) => RateCard
	/**
	 * The usage a request reserves for. `assets` (by Asset key, the part of a
	 * reference after `assets://`, as `assetRefsOf` yields it) carries
	 * the referenced media's probed facts when known; without it the estimate
	 * assumes the model's limits.
	 */
	estimate: (
		input: Record<string, unknown>,
		assets?: Readonly<Record<string, MediaMeta>>,
	) => Estimate
	/** The usage a request delivered; null when it cannot be told. */
	measure: (
		outcome: Outcome,
		input: Record<string, unknown>,
		assets?: Readonly<Record<string, MediaMeta>>,
	) => Usage[] | null
	/**
	 * Constraints the schema cannot express; `assets` as in `estimate`, given
	 * where the input's Assets are read (`jobs.submit`).
	 */
	validate?: (
		input: Record<string, unknown>,
		assets?: Readonly<Record<string, MediaMeta>>,
	) => Issue[]
}

/**
 * The curated models. A tier the vendor ships as its own model is its own id;
 * settings within a model are parameters. Rate cards trace to
 * verified fal.ai rate cards (`RATE_VERSION`).
 */
export const CATALOG: readonly CuratedModel[] = [
	{
		id: 'pica/openai/gpt-image-2.6-flare',
		description:
			'GPT Image 2.6 Flare: fast text-to-image and image editing, transparent backgrounds and GIF.',
		task: 'text-to-image',
		status: 'active',
		inputSchema: gptImageInput,
		outputSchema: imagesOutput,
		rateCard: gptImageRateCard('flare'),
		estimate: gptImageEstimate,
		measure: gptImageMeasure,
		validate: validateGptImage,
	},
	{
		id: 'pica/openai/gpt-image-2.6-sunburst',
		description:
			'GPT Image 2.6 Sunburst: the higher-fidelity tier, text-to-image and image editing.',
		task: 'text-to-image',
		status: 'active',
		inputSchema: gptImageInput,
		outputSchema: imagesOutput,
		rateCard: gptImageRateCard('sunburst'),
		estimate: gptImageEstimate,
		measure: gptImageMeasure,
		validate: validateGptImage,
	},
	{
		id: 'pica/bytedance/seedream-5.5',
		description:
			'ByteDance Seedream 5.5: text-to-image, multi-image editing, transparent backgrounds, and layered decomposition with bounding boxes and OCR.',
		task: 'text-to-image',
		status: 'active',
		inputSchema: seedream55Input,
		outputSchema: seedreamOutput,
		outputSchemaFor: seedreamOutputFor,
		rateCard: seedreamRateCard,
		estimate: seedreamEstimate,
		measure: seedreamMeasure,
		validate: validateSeedream55,
	},
	{
		id: 'pica/google/gemini-3.8-flash-tts',
		description:
			'Gemini 3.8 Flash TTS: the most natural Chinese and English narration, 30 voices steered by style instructions.',
		task: 'text-to-speech',
		status: 'active',
		inputSchema: geminiTtsInput,
		outputSchema: speechOutput,
		rateCard: geminiTtsRateCard('flash'),
		estimate: geminiTtsEstimate,
		measure: geminiTtsMeasure,
	},
	{
		id: 'pica/google/gemini-3.8-flash-lite-tts',
		description:
			'Gemini 3.8 Flash Lite TTS: the cheaper Gemini TTS tier for drafts and bulk narration, same voices and controls.',
		task: 'text-to-speech',
		status: 'active',
		inputSchema: geminiTtsInput,
		outputSchema: speechOutput,
		rateCard: geminiTtsRateCard('flash-lite'),
		estimate: geminiTtsEstimate,
		measure: geminiTtsMeasure,
	},
	{
		id: 'pica/alibaba/happy-wan',
		description:
			'Alibaba HappyWan (Wan 4.0): long takes up to 45 s from text, frames or up to 70 image, video and audio references, plus video extend and edit.',
		task: 'text-to-video',
		status: 'active',
		inputSchema: happyWanInput,
		outputSchema: videoOutput,
		rateCard: happyWanRateCard,
		estimate: happyWanEstimate,
		measure: happyWanMeasure,
		validate: validateHappyWan,
	},
	{
		id: 'pica/bytedance/seedance-2.5',
		description:
			'ByteDance Seedance 2.5: up to 30 s narrative video with native audio from text, frames or up to 50 image, video and audio references (real-person performance), plus video extend and edit, up to 4K.',
		task: 'text-to-video',
		status: 'active',
		inputSchema: seedanceInput('standard'),
		outputSchema: videoOutput,
		rateCard: seedanceRateCard('standard'),
		estimate: seedanceEstimate,
		measure: seedanceMeasure,
		validate: validateSeedance('standard'),
	},
	{
		id: 'pica/bytedance/seedance-2.5-flash',
		description:
			'ByteDance Seedance 2.5 Flash: the cheaper, faster Seedance 2.5 tier at 480p/720p for drafts, face swaps and bulk takes; same modes, up to 20 references.',
		task: 'text-to-video',
		status: 'active',
		inputSchema: seedanceInput('flash'),
		outputSchema: videoOutput,
		rateCard: seedanceRateCard('flash'),
		estimate: seedanceEstimate,
		measure: seedanceMeasure,
		validate: validateSeedance('flash'),
	},
	{
		id: 'pica/google/gemini-omni-flash-1.2',
		description:
			'Google Gemini Omni Flash 1.2: flat 2D, clay and paper-craft video that follows annotated diagrams and step instructions best; 3–15 s with native audio, 360p drafts very cheap.',
		task: 'text-to-video',
		status: 'active',
		inputSchema: geminiOmniInput,
		outputSchema: videoOutput,
		rateCard: geminiOmniRateCard,
		estimate: geminiOmniEstimate,
		measure: geminiOmniMeasure,
		validate: validateGeminiOmni,
	},
	{
		id: 'pica/google/nano-banana-2.1',
		description:
			'Google Nano Banana 2.1: relighting that never moves the composition, reasoning over up to 14 references, 1:8–8:1 aspect ratios and multilingual text, at 1K–4K.',
		task: 'text-to-image',
		status: 'active',
		inputSchema: nanoBananaInput,
		outputSchema: imagesOutput,
		rateCard: nanoBananaRateCard,
		estimate: nanoBananaEstimate,
		measure: nanoBananaMeasure,
	},
]

export type CatalogEntry = CuratedModel

export const findModel = (id: string) => CATALOG.find((m) => m.id === id)

/** A catalogue entry without its metering or validator: what the API shows of a model. */
export const specOf = ({
	rateCard: _rateCard,
	estimate: _estimate,
	measure: _measure,
	validate: _validate,
	outputSchemaFor: _outputSchemaFor,
	...model
}: CatalogEntry): Model => ({ ...model, tier: 'curated' })

/** Summary only: what `models.search` shows; the schema comes from `models.specs`. */
export const summaryOf = ({
	id,
	description,
	task,
	status,
}: CatalogEntry): ModelSummary => ({
	id,
	description,
	task,
	status,
	tier: 'curated',
})

/** A request priced: its quote, and the card and usage its task freezes. */
export type Pricing = {
	quote: Quote
	rateCard: RateCard
	estimatedUsage: Usage[]
}

const pricingFrom = (rateCard: RateCard, estimate: Estimate): Pricing => ({
	quote: quoteOf(rateCard, estimate),
	rateCard,
	estimatedUsage: estimate.usage,
})

/** A curated request priced; `assets` as in `CuratedModel.estimate`. */
export const pricingOf = (
	entry: CatalogEntry,
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
): Pricing => pricingFrom(entry.rateCard(input), entry.estimate(input, assets))

/**
 * An external `fal/<endpoint>` request priced from fal's live price, or null
 * when pica cannot meter it: see `externalRateCard` and `externalEstimate`.
 */
export function externalPricingOf(args: {
	endpoint: string
	price: ExternalPrice
	input: Record<string, unknown>
	now: Date
}): Pricing | null {
	const rateCard = externalRateCard(args)
	if (!rateCard) return null
	const estimate = externalEstimate(rateCard, args.input)
	return estimate ? pricingFrom(rateCard, estimate) : null
}

/**
 * The usage a request delivered, by its model: the catalog's `measure` for a
 * curated model, `externalMeasure` for a `fal/…` one.
 */
export function measureOf(args: {
	model: string
	rateCard: RateCard
	estimatedUsage: readonly Usage[]
	input: Record<string, unknown>
	outcome: Outcome
	assets?: Readonly<Record<string, MediaMeta>>
}): Usage[] | null {
	const entry = findModel(args.model)
	if (entry) return entry.measure(args.outcome, args.input, args.assets)
	return externalMeasure(args.rateCard, args.estimatedUsage, args.outcome)
}

type Schema = {
	type?: string
	format?: string
	enum?: readonly unknown[]
	anyOf?: readonly Schema[]
	oneOf?: readonly Schema[]
	required?: readonly string[]
	dependentRequired?: Record<string, readonly string[]>
	properties?: Record<string, Schema>
	additionalProperties?: boolean
	items?: Schema
	minimum?: number
	maximum?: number
	multipleOf?: number
	minLength?: number
	maxLength?: number
	minItems?: number
	maxItems?: number
}
/**
 * Which references a `media-ref` field takes. An input names its media either
 * way; a provider's result draft only by a public https URL (an `assets://`
 * there would be a key injected upstream, maybe someone else's); a stored
 * result only by the Assets pica stored.
 */
type MediaPhase = 'input' | 'draft' | 'result'

const MEDIA_RULES: Record<
	MediaPhase,
	{ test: (value: string) => boolean; message: string }
> = {
	input: {
		test: isMediaRef,
		message: 'must be an assets://<key> or https:// URL',
	},
	draft: {
		test: isSafePublicHttpsUrl,
		message: 'must be a public https:// URL',
	},
	result: { test: isAssetRef, message: 'must be an assets://<key>' },
}

const describe = (value: unknown) => JSON.stringify(value)

/** Own properties only: `constructor` or `__proto__` never resolve to Object.prototype's. */
const ownProperty = (
	properties: Record<string, Schema> | undefined,
	key: string,
): Schema | undefined =>
	properties && Object.hasOwn(properties, key) ? properties[key] : undefined

/** Problems with one value against the JSON Schema subset the catalog uses. */
function check(
	schema: Schema,
	value: unknown,
	path: string,
	media: MediaPhase = 'input',
): Issue[] {
	const at = (message: string) => [{ path, message }]
	if (schema.anyOf) {
		const results = schema.anyOf.map((variant) =>
			check(variant, value, path, media),
		)
		return results.some((issues) => issues.length === 0)
			? []
			: at('matches none of the allowed forms')
	}
	if (schema.oneOf) {
		const matching = schema.oneOf.filter(
			(variant) => check(variant, value, path, media).length === 0,
		).length
		if (matching === 1) return []
		return at(
			matching === 0
				? 'matches none of the allowed forms'
				: 'matches more than one of the allowed forms',
		)
	}
	if (schema.enum)
		return schema.enum.includes(value)
			? []
			: at(`must be one of ${schema.enum.map(describe).join(', ')}`)
	switch (schema.type) {
		case 'null':
			return value === null ? [] : at('must be null')
		case 'string': {
			if (typeof value !== 'string') return at('must be a string')
			if (schema.minLength !== undefined && value.length < schema.minLength)
				return at(`must be at least ${schema.minLength} characters`)
			if (schema.maxLength !== undefined && value.length > schema.maxLength)
				return at(`must be at most ${schema.maxLength} characters`)
			if (schema.format === 'media-ref' && !MEDIA_RULES[media].test(value))
				return at(MEDIA_RULES[media].message)
			return []
		}
		case 'integer':
		case 'number': {
			if (typeof value !== 'number' || !Number.isFinite(value))
				return at('must be a number')
			if (schema.type === 'integer' && !Number.isInteger(value))
				return at('must be an integer')
			if (
				(schema.minimum !== undefined && value < schema.minimum) ||
				(schema.maximum !== undefined && value > schema.maximum)
			)
				return at(
					`must be from ${schema.minimum ?? '-∞'} to ${schema.maximum ?? '∞'}`,
				)
			if (schema.multipleOf !== undefined && value % schema.multipleOf !== 0)
				return at(`must be a multiple of ${schema.multipleOf}`)
			return []
		}
		case 'boolean':
			return typeof value === 'boolean' ? [] : at('must be true or false')
		case 'array': {
			if (!Array.isArray(value)) return at('must be an array')
			if (
				schema.minItems !== undefined &&
				schema.minItems === schema.maxItems &&
				value.length !== schema.minItems
			)
				return at(`must have exactly ${schema.minItems} items`)
			if (schema.minItems !== undefined && value.length < schema.minItems)
				return at(`must have at least ${schema.minItems} items`)
			if (schema.maxItems !== undefined && value.length > schema.maxItems)
				return at(`must have at most ${schema.maxItems} items`)
			const items = schema.items
			return items
				? value.flatMap((item, index) =>
						check(
							items,
							item,
							path ? `${path}.${index}` : String(index),
							media,
						),
					)
				: []
		}
		case 'object': {
			if (!value || typeof value !== 'object' || Array.isArray(value))
				return at('must be an object')
			const record = value as Record<string, unknown>
			const child = (key: string) => (path ? `${path}.${key}` : key)
			const issues: Issue[] = []
			for (const key of schema.required ?? [])
				if (!Object.hasOwn(record, key) || record[key] === undefined)
					issues.push({ path: child(key), message: 'is required' })
			for (const [key, item] of Object.entries(record)) {
				const property = ownProperty(schema.properties, key)
				if (property) {
					if (item !== undefined)
						issues.push(...check(property, item, child(key), media))
				} else if (schema.additionalProperties === false)
					issues.push({
						path: child(key),
						message:
							media === 'input'
								? 'is not an input of this model'
								: "is not a field of this model's output",
					})
			}
			for (const [key, deps] of Object.entries(
				schema.dependentRequired ?? {},
			)) {
				if (record[key] === undefined) continue
				for (const dep of deps)
					if (record[dep] === undefined)
						issues.push({ path: child(key), message: `requires ${dep}` })
			}
			return issues
		}
		default:
			return []
	}
}

/** Cross-field constraints JSON Schema cannot express alone for GPT Image 2.6. */
function validateGptImage(input: Record<string, unknown>): Issue[] {
	const size = input.image_size
	if (!size || typeof size !== 'object' || Array.isArray(size)) return []
	const { width, height } = size as { width?: unknown; height?: unknown }
	if (
		typeof width !== 'number' ||
		typeof height !== 'number' ||
		!Number.isInteger(width) ||
		!Number.isInteger(height) ||
		width < 16 ||
		height < 16 ||
		width > 3840 ||
		height > 3840 ||
		width % 16 !== 0 ||
		height % 16 !== 0
	)
		return []
	const issues: Issue[] = []
	const pixels = width * height
	if (pixels < GPT_IMAGE_MIN_PIXELS || pixels > GPT_IMAGE_MAX_PIXELS)
		issues.push({
			path: 'image_size',
			message: 'must be between 655,360 and 8,294,400 pixels',
		})
	if (Math.max(width, height) > GPT_IMAGE_MAX_ASPECT * Math.min(width, height))
		issues.push({
			path: 'image_size',
			message: `aspect ratio must be at most ${GPT_IMAGE_MAX_ASPECT}:1`,
		})
	return issues
}

/** Cross-field constraints JSON Schema cannot express alone for Seedream 5.5. */
function validateSeedream55(input: Record<string, unknown>): Issue[] {
	// If `mode` itself is invalid, schema check already reported it.
	if (
		input.mode !== undefined &&
		input.mode !== 'generate' &&
		input.mode !== 'edit' &&
		input.mode !== 'layerize'
	)
		return []

	const mode = resolveSeedreamMode(input)
	const issues: Issue[] = []

	if (mode !== 'layerize') {
		if (input.prompt === undefined)
			issues.push({ path: 'prompt', message: 'is required' })
		else if (typeof input.prompt === 'string' && input.prompt.length === 0)
			issues.push({ path: 'prompt', message: 'must be at least 1 characters' })
	}

	if (mode === 'generate') {
		if (input.images !== undefined)
			issues.push({
				path: 'images',
				message: 'is not allowed in generate mode',
			})
	} else if (mode === 'edit') {
		if (input.images === undefined)
			issues.push({ path: 'images', message: 'is required in edit mode' })
	} else {
		// layerize
		if (input.images === undefined)
			issues.push({ path: 'images', message: 'is required in layerize mode' })
		else if (Array.isArray(input.images) && input.images.length > 1)
			issues.push({
				path: 'images',
				message: 'must have exactly 1 image in layerize mode',
			})
	}

	if (mode === 'layerize') {
		if (input.num_images !== undefined)
			issues.push({
				path: 'num_images',
				message: 'is not supported in layerize mode (use max_images)',
			})
		if (input.background !== undefined)
			issues.push({
				path: 'background',
				message: 'is not supported in layerize mode',
			})
	} else {
		if (input.max_images !== undefined)
			issues.push({
				path: 'max_images',
				message: 'is only supported in layerize mode',
			})
		if (input.enable_text_recognition !== undefined)
			issues.push({
				path: 'enable_text_recognition',
				message: 'is only supported in layerize mode',
			})
		if (
			input.background === 'transparent' &&
			input.output_format !== undefined &&
			input.output_format !== 'png'
		)
			issues.push({
				path: 'background',
				message: '"transparent" requires output_format "png"',
			})
	}

	const size = input.image_size
	if (size !== undefined) {
		if (mode === 'layerize') {
			const isKnownNonLayerizeString =
				typeof size === 'string' && SEEDREAM_GENERATE_SIZES.has(size)
			const isValidObjectSize =
				size !== null &&
				typeof size === 'object' &&
				!Array.isArray(size) &&
				check(
					seedream55Input.properties.image_size as Schema,
					size,
					'image_size',
				).length === 0
			if (
				(isKnownNonLayerizeString && !SEEDREAM_LAYERIZE_SIZES.has(size)) ||
				isValidObjectSize
			) {
				issues.push({
					path: 'image_size',
					message:
						'in layerize mode must be one of "auto", "auto_1K", "auto_1.5K", "auto_2K"',
				})
			}
		} else if (size === 'auto') {
			issues.push({
				path: 'image_size',
				message: '"auto" is only supported in layerize mode',
			})
		} else if (size && typeof size === 'object' && !Array.isArray(size)) {
			const { width, height } = size as { width?: unknown; height?: unknown }
			if (
				typeof width === 'number' &&
				typeof height === 'number' &&
				Number.isInteger(width) &&
				Number.isInteger(height) &&
				width >= 1 &&
				height >= 1 &&
				width <= 14142 &&
				height <= 14142
			) {
				const pixels = width * height
				if (pixels < SEEDREAM_MIN_PIXELS || pixels > SEEDREAM_MAX_PIXELS)
					issues.push({
						path: 'image_size',
						message: 'must be between 921,600 and 4,624,220 pixels',
					})
				if (
					Math.max(width, height) >
					SEEDREAM_MAX_ASPECT * Math.min(width, height)
				)
					issues.push({
						path: 'image_size',
						message: `aspect ratio must be at most ${SEEDREAM_MAX_ASPECT}:1`,
					})
			}
		}
	}

	return issues
}

/** Problems with an input against the model's schema, by path. Empty when valid. */
export const validateInput = (
	entry: CatalogEntry,
	input: Record<string, unknown>,
	assets?: Readonly<Record<string, MediaMeta>>,
) => [
	...check(entry.inputSchema as Schema, input, ''),
	...(entry.validate?.(input, assets) ?? []),
]

/** The result schema a curated request produces (`outputSchemaFor`, else `outputSchema`). */
export const outputSchemaOf = (
	entry: CatalogEntry,
	input: Record<string, unknown>,
): Record<string, unknown> =>
	entry.outputSchemaFor?.(input) ?? entry.outputSchema

/**
 * Problems with a result document against an output schema, by path. A
 * `draft` (what a route mapped from the provider's payload) names media only
 * by public https URLs; a `result` (what a caller sees) only by `assets://`.
 */
export const validateOutput = (
	schema: Record<string, unknown>,
	value: unknown,
	phase: 'draft' | 'result',
) => check(schema as Schema, value, '', phase)

/** The Asset key of an `assets://<key>` reference, or null for anything else. */
export const assetKeyOf = (value: string): string | null =>
	isAssetRef(value) ? value.slice(ASSET_SCHEME.length) : null

/**
 * SSRF and reference hygiene for external `fal/…` inputs (where pica does not
 * own the model schema): recursively rejects non-https URLs, private/loopback/
 * metadata hosts, and malformed `assets://` refs at any depth.
 */
export function validateExternalInput(
	input: unknown,
	path = '',
	depth = 0,
): Issue[] {
	if (depth > 32) return [{ path, message: 'input nesting is too deep' }]
	if (typeof input === 'string') {
		const trimmed = input.trim()
		if (trimmed.startsWith(ASSET_SCHEME)) {
			return isAssetRef(input)
				? []
				: [{ path, message: 'must be a valid assets://<key> reference' }]
		}
		if (URL_LIKE_SCHEME.test(trimmed)) {
			return isSafePublicHttpsUrl(input)
				? []
				: [{ path, message: 'must be a public https:// URL' }]
		}
		return []
	}
	if (Array.isArray(input)) {
		return input.flatMap((item, index) =>
			validateExternalInput(
				item,
				path ? `${path}.${index}` : String(index),
				depth + 1,
			),
		)
	}
	if (input && typeof input === 'object') {
		const issues: Issue[] = []
		for (const [key, item] of Object.entries(input)) {
			const childPath = path ? `${path}.${key}` : key
			if (key === 'sync_mode' && item === true) {
				issues.push({
					path: childPath,
					message: 'sync_mode must be false; pica requires URL outputs',
				})
				continue
			}
			issues.push(...validateExternalInput(item, childPath, depth + 1))
		}
		return issues
	}
	return []
}

/**
 * Every `assets://<key>` string in an input, with its path (`images.0`): the
 * stored media a request reads.
 */
export function assetRefsOf(
	input: unknown,
	path = '',
): { path: string; key: string }[] {
	if (typeof input === 'string')
		return input.startsWith(ASSET_SCHEME)
			? [{ path, key: input.slice(ASSET_SCHEME.length) }]
			: []
	if (Array.isArray(input))
		return input.flatMap((item, index) =>
			assetRefsOf(item, path ? `${path}.${index}` : String(index)),
		)
	if (input && typeof input === 'object')
		return Object.entries(input).flatMap(([key, item]) =>
			assetRefsOf(item, path ? `${path}.${key}` : key),
		)
	return []
}
