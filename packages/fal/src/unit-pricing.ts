import type { CatalogField } from '@celados/pica-core/catalog'
import type {
	Estimate,
	Outcome,
	RateCard,
	Usage,
} from '@celados/pica-core/pricing'

import { isRecord } from '@celados/pica-core/pointer'

import type { ExternalPrice } from './client.ts'

/** fal's units pica can meter without knowing the model; anything else cannot be priced. */
const EXTERNAL_METERS: Record<string, Usage['meter']> = {
	image: 'image',
	images: 'image',
	// One video per request.
	video: 'request',
	videos: 'request',
	generation: 'request',
	generations: 'request',
	request: 'request',
	requests: 'request',
	second: 'second',
	seconds: 'second',
	minute: 'second',
	minutes: 'second',
	megapixel: 'megapixel',
	megapixels: 'megapixel',
	'1000 characters': 'character',
}

/** fal's named image sizes are all at most 1024 × 1024. */
const NAMED_SIZE =
	/^(?:square|square_hd|portrait_4_3|portrait_16_9|landscape_4_3|landscape_16_9)$/u

/** fal bills every image by whole megapixels, one at least. */
const megapixelsOf = (width: unknown, height: unknown): number | null =>
	typeof width === 'number' && typeof height === 'number'
		? Math.max(1, Math.ceil((width * height) / 1024 ** 2))
		: null

const TEXT_FIELDS = ['text', 'prompt', 'input', 'script'] as const

const DURATION_SECOND_FIELDS = ['duration', 'seconds'] as const
const DURATION_EXACT_SECOND_FIELDS = ['duration_seconds'] as const
const DURATION_MS_FIELDS = ['duration_ms', 'music_length_ms'] as const

const DURATION_FIELDS: ReadonlySet<string> = new Set([
	...DURATION_SECOND_FIELDS,
	...DURATION_EXACT_SECOND_FIELDS,
	...DURATION_MS_FIELDS,
	'composition_plan',
])

function positiveSeconds(value: unknown, ceil = true): number | null {
	const parsed =
		typeof value === 'number'
			? value
			: typeof value === 'string'
				? /^\s*(\d+(?:\.\d+)?)\s*s?\s*$/iu.exec(value)?.[1]
				: undefined
	const seconds = typeof parsed === 'string' ? Number(parsed) : parsed
	if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0)
		return null
	if (!ceil) return seconds
	const ceiled = Math.ceil(seconds)
	return Number.isSafeInteger(ceiled) ? ceiled : null
}

function positiveMsToSeconds(value: unknown): number | null {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
		return null
	return value / 1000
}

function compositionPlanSeconds(plan: unknown): number | null {
	if (!plan || typeof plan !== 'object') return null
	const obj = plan as Record<string, unknown>
	const list = Array.isArray(obj.chunks)
		? obj.chunks
		: Array.isArray(obj.sections)
			? obj.sections
			: null
	if (!list || list.length === 0) return null
	let totalMs = 0
	for (const item of list) {
		if (!item || typeof item !== 'object') return null
		const ms = (item as Record<string, unknown>).duration_ms
		if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
		totalMs += ms
	}
	return totalMs > 0 ? totalMs / 1000 : null
}

function durationFromObject(
	obj: Record<string, unknown>,
	ceilSeconds: boolean,
): number | null {
	for (const field of DURATION_SECOND_FIELDS) {
		const seconds = positiveSeconds(obj[field], ceilSeconds)
		if (seconds !== null) return seconds
	}
	for (const field of DURATION_EXACT_SECOND_FIELDS) {
		const seconds = positiveSeconds(obj[field], false)
		if (seconds !== null) return seconds
	}
	for (const field of DURATION_MS_FIELDS) {
		const seconds = positiveMsToSeconds(obj[field])
		if (seconds !== null) return seconds
	}
	return compositionPlanSeconds(obj.composition_plan)
}

const positiveCount = (value: unknown): number | null =>
	typeof value === 'number' && Number.isInteger(value) && value > 0
		? value
		: null

/**
 * The frozen card for a fal endpoint, from fal's live price. Null when fal
 * bills by a unit pica cannot meter from the input and delivery (tokens,
 * compute seconds, `units`): such a model needs a pricing supplement
 * or returns `price: null`.
 */
export function externalRateCard(args: {
	endpoint: string
	price: Pick<ExternalPrice, 'unitPrice' | 'unit'>
	now: Date
}): RateCard | null {
	const normalizedUnit = args.price.unit.trim().toLowerCase()
	const meter = EXTERNAL_METERS[normalizedUnit]
	if (!meter) return null
	if (!Number.isFinite(args.price.unitPrice) || args.price.unitPrice < 0)
		return null
	const day = args.now.toISOString().slice(0, 10)
	const isMinute = normalizedUnit === 'minute' || normalizedUnit === 'minutes'
	return {
		version: `fal:${args.endpoint}:${day}`,
		source: {
			provider: 'fal',
			url: `https://fal.ai/models/${args.endpoint}`,
			verifiedAt: day,
		},
		baseUsd: 0,
		rates: [
			{
				meter,
				unitUsd:
					meter === 'character'
						? args.price.unitPrice / 1000
						: isMinute
							? args.price.unitPrice / 60
							: args.price.unitPrice,
			},
		],
	}
}

const externalMeterOf = (card: RateCard) => card.rates[0]!.meter

/**
 * A fal request's usage from live unit pricing:
 * - per-image: `num_images` (`exact`), `max_images` (`upper`), or 1 (`estimate`
 *   when no count is stated).
 * - per-second: explicit positive `duration` / `seconds` (`exact`), or null.
 * - per-megapixel: whole megapixels of `image_size` times the image count.
 * - per-character: the text's length (`exact`).
 * - per-request: 1 (`exact`).
 *
 * `defaults` are the model's own, used for the price alone: what is sent stays
 * as the caller wrote it. A quote that leans on one is an `estimate`.
 */
export function externalEstimate(
	card: RateCard,
	given: Record<string, unknown>,
	defaults: Record<string, unknown> = {},
): Estimate | null {
	const meter = externalMeterOf(card)
	const input = { ...defaults, ...given }
	const boundOf = (...fields: string[]) =>
		fields.every((field) => given[field] !== undefined)
			? ('exact' as const)
			: ('estimate' as const)
	if (meter === 'megapixel') {
		const size = input.image_size
		const each =
			typeof size === 'string'
				? NAMED_SIZE.test(size)
					? 1
					: null
				: size && typeof size === 'object'
					? megapixelsOf(
							(size as Record<string, unknown>).width,
							(size as Record<string, unknown>).height,
						)
					: megapixelsOf(input.width, input.height)
		if (!each) return null
		return {
			usage: [
				{ meter, quantity: each * (positiveCount(input.num_images) ?? 1) },
			],
			bound: boundOf('image_size', 'num_images'),
		}
	}
	if (meter === 'character') {
		const text = TEXT_FIELDS.map((field) => given[field]).find(
			(value) => typeof value === 'string',
		)
		return typeof text === 'string'
			? { usage: [{ meter, quantity: text.length }], bound: 'exact' }
			: null
	}
	if (meter === 'image') {
		const numImages = positiveCount(input.num_images)
		if (numImages !== null)
			return {
				usage: [{ meter, quantity: numImages }],
				bound: boundOf('num_images'),
			}
		const maxImages = positiveCount(input.max_images)
		if (maxImages !== null)
			return { usage: [{ meter, quantity: maxImages }], bound: 'upper' }
		return { usage: [{ meter, quantity: 1 }], bound: 'estimate' }
	}
	if (meter === 'second') {
		const fromGiven = durationFromObject(given, true)
		if (fromGiven !== null) {
			return {
				usage: [{ meter, quantity: fromGiven }],
				bound: 'exact',
			}
		}
		const fromDefaults = durationFromObject(defaults, true)
		return fromDefaults === null
			? null
			: {
					usage: [{ meter, quantity: fromDefaults }],
					bound: 'estimate',
				}
	}
	return { usage: [{ meter, quantity: 1 }], bound: 'exact' }
}

/**
 * What to state so that `externalEstimate` can work the price out: only what
 * this model takes, or that nothing in its parameters tells.
 */
export function externalAdvice(
	card: RateCard,
	inputSchema: Record<string, unknown> | undefined,
): string {
	const names = isRecord(inputSchema?.properties)
		? Object.keys(inputSchema.properties)
		: []
	switch (externalMeterOf(card)) {
		case 'megapixel':
			if (names.includes('image_size'))
				return "state image_size as { width, height } or a named size like 'square_hd'"
			return 'the size of what it makes is not in the parameters'
		case 'second': {
			const takes = names.filter((name) => DURATION_FIELDS.has(name))
			return takes.length > 0
				? `state the duration: ${takes.join(' or ')}`
				: 'the duration is not in the parameters'
		}
		case 'character':
			return 'the text to bill is not in the parameters'
		default:
			return 'quantity not fixed in the parameters'
	}
}

/**
 * A fal request's delivered usage: images by files delivered, megapixels by
 * their sizes; a request or the requested seconds otherwise (fal bills the
 * duration asked for).
 */
export function externalMeasure(
	card: RateCard,
	estimatedUsage: readonly Usage[],
	outcome: Outcome,
): Usage[] {
	const meter = externalMeterOf(card)
	// No file found does not say that nothing was made, let alone that it was free.
	if (meter === 'image' && outcome.files.length > 0)
		return [{ meter, quantity: outcome.files.length }]
	if (meter === 'megapixel') {
		const each = outcome.files.map((file) =>
			megapixelsOf(file.width, file.height),
		)
		if (each.length > 0 && each.every((size) => size !== null))
			return [{ meter, quantity: each.reduce((sum, size) => sum + size, 0) }]
	}
	return estimatedUsage.map((usage) => ({ ...usage }))
}

export function isExternalPriceQuotable(args: {
	endpoint: string
	unitPrice: number | null
	unit: string | null
	fields: readonly CatalogField[]
}): boolean {
	if (args.unitPrice === null || args.unit === null) return false
	const card = externalRateCard({
		endpoint: args.endpoint,
		price: { unitPrice: args.unitPrice, unit: args.unit },
		now: new Date(0),
	})
	if (!card) return false
	const meter = card.rates[0]?.meter
	if (!meter) return false
	if (meter === 'request' || meter === 'image') return true

	const topParams = new Set(
		args.fields
			.filter((f) => f.dir === 'params' && !f.path.includes('.'))
			.map((f) => f.path),
	)
	if (meter === 'second') {
		if (
			topParams.has('duration') ||
			topParams.has('seconds') ||
			topParams.has('duration_seconds') ||
			topParams.has('duration_ms') ||
			topParams.has('music_length_ms')
		) {
			return true
		}
		if (
			topParams.has('composition_plan') &&
			args.fields.some(
				(f) =>
					f.dir === 'params' &&
					f.path.startsWith('composition_plan.') &&
					f.path.endsWith('.duration_ms'),
			)
		) {
			return true
		}
		return false
	}
	if (meter === 'megapixel') {
		return (
			topParams.has('image_size') ||
			(topParams.has('width') && topParams.has('height'))
		)
	}
	if (meter === 'character') {
		for (const name of TEXT_FIELDS) {
			if (topParams.has(name)) return true
		}
		return false
	}
	return false
}
