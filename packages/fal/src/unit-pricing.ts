import type { CatalogField } from '@celados/pica-core/catalog'
import type {
	Estimate,
	Outcome,
	RateCard,
	Usage,
} from '@celados/pica-core/pricing'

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

function positiveSeconds(value: unknown): number | null {
	const parsed =
		typeof value === 'number'
			? value
			: typeof value === 'string'
				? /^\s*(\d+(?:\.\d+)?)\s*s?\s*$/iu.exec(value)?.[1]
				: undefined
	const seconds = typeof parsed === 'string' ? Number(parsed) : parsed
	if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0)
		return null
	const ceiled = Math.ceil(seconds)
	return Number.isSafeInteger(ceiled) ? ceiled : null
}

const positiveCount = (value: unknown): number | null =>
	typeof value === 'number' && Number.isInteger(value) && value > 0
		? value
		: null

/**
 * The frozen card for a fal endpoint, from fal's live price. Null when fal
 * bills by a unit pica cannot meter from the input and delivery (tokens,
 * minutes, compute seconds, `units`): such a model needs a pricing supplement
 * or returns `price: null`.
 */
export function externalRateCard(args: {
	endpoint: string
	price: Pick<ExternalPrice, 'unitPrice' | 'unit'>
	now: Date
}): RateCard | null {
	const meter = EXTERNAL_METERS[args.price.unit.trim().toLowerCase()]
	if (!meter) return null
	if (!Number.isFinite(args.price.unitPrice) || args.price.unitPrice < 0)
		return null
	const day = args.now.toISOString().slice(0, 10)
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
		const quantity =
			positiveSeconds(input.duration) ?? positiveSeconds(input.seconds)
		return quantity === null
			? null
			: {
					usage: [{ meter, quantity }],
					bound:
						given.duration === undefined && given.seconds === undefined
							? 'estimate'
							: 'exact',
				}
	}
	return { usage: [{ meter, quantity: 1 }], bound: 'exact' }
}

/** What to state so that `externalEstimate` can work the price out. */
export function externalAdvice(card: RateCard): string {
	switch (externalMeterOf(card)) {
		case 'megapixel':
			return "state image_size as { width, height } or a named size like 'square_hd'"
		case 'second':
			return 'state the duration in seconds'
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
	if (meter === 'image') return [{ meter, quantity: outcome.files.length }]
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
		return topParams.has('duration') || topParams.has('seconds')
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
