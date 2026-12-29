/**
 * What a request costs at its provider: a frozen RateCard applied to Usage, in
 * USD. What anyone is charged (credits, markup) is not here.
 */

/** What a provider bills by. Minutes are seconds with `step: 60`. */
type Meter =
	| 'image'
	| 'megapixel'
	| 'second'
	| 'character'
	| 'token'
	| 'request'
	| 'credit'

export type Usage = {
	meter: Meter
	/** May be fractional (GPT Image's size scale); a rate's `step` rounds it up. */
	quantity: number
	/** A price tier of the meter (`high`, `1080p`, `input`); absent for a flat rate. */
	tier?: string
}

type Rate = {
	meter: Meter
	tier?: string
	unitUsd: number
	/** Bill in whole steps: `ceil(quantity / step) * step`. Absent: continuous. */
	step?: number
}

/** A provider's price list for one model, frozen on each task at submit. */
export type RateCard = {
	/** `<provider>:<model>:<YYYY-MM-DD>`: changes whenever a rate changes. */
	version: string
	source: { provider: string; url: string; verifiedAt: string }
	/** Per request, whatever the usage. */
	baseUsd: number
	rates: Rate[]
}

/**
 * How tight a quote is:
 * - `exact`: the cost if the request delivers what it asks for.
 * - `upper`: a provable ceiling (most layers, longest media).
 * - `estimate`: an informed guess (e.g. per-image pricing with no image count given);
 *   actual cost may exceed it.
 */
export type Bound = 'exact' | 'upper' | 'estimate'

/** The usage a request may reach, and how tight the bound is. */
export type Estimate = { usage: Usage[]; bound: Bound }

/** What is known of a media file: probed, or reported by the provider. */
export type MediaMeta = {
	durationSeconds?: number
	width?: number
	height?: number
	fps?: number
}

/**
 * What a request delivered: its distinct files in the order the task's
 * `outputs` first name them (one file named at two places counts once), each
 * by its JSON Pointer in the result (`/base`, `/images/0`), the result
 * document itself when it is held inline, and the provider's usage facts.
 */
export type Outcome = {
	files: MediaMeta[]
	filesByPointer?: Record<string, MediaMeta>
	result?: unknown
	providerUsage?: Record<string, number>
}

/** A Usage the rate card has no rate for: a bug, never priced as 0. */
class UnpricedUsageError extends Error {
	constructor(card: RateCard, usage: Usage) {
		super(
			`rate card ${card.version} has no rate for ${usage.meter}${usage.tier === undefined ? '' : `/${usage.tier}`}`,
		)
		this.name = 'UnpricedUsageError'
	}
}

const rateOf = (card: RateCard, usage: Usage): Rate => {
	const rate = card.rates.find(
		(r) => r.meter === usage.meter && r.tier === usage.tier,
	)
	if (!rate) throw new UnpricedUsageError(card, usage)
	return rate
}

const billed = (rate: Rate, quantity: number) =>
	rate.step === undefined
		? quantity
		: Math.ceil(Number((quantity / rate.step).toFixed(9))) * rate.step

/**
 * The provider's cost of this usage in nano-USD, an integer so sums do not
 * drift. Throws `UnpricedUsageError`.
 */
export const costNanoUsd = (card: RateCard, usage: readonly Usage[]): number =>
	Math.round(
		usage.reduce((sum, item) => {
			const rate = rateOf(card, item)
			return sum + rate.unitUsd * billed(rate, item.quantity)
		}, card.baseUsd) * 1e9,
	)

export type Quote = {
	nanoUsd: number
	/** The rate card priced on, `fal:<model>:<YYYY-MM-DD>`. */
	rateVersion: string
	/** What the request is metered as, by meter and price tier. */
	usage: Usage[]
	/** `exact`, `upper` (a provable ceiling), or `estimate` (may exceed). */
	bound: Bound
}

export const quoteOf = (card: RateCard, estimate: Estimate): Quote => ({
	nanoUsd: costNanoUsd(card, estimate.usage),
	rateVersion: card.version,
	usage: estimate.usage,
	bound: estimate.bound,
})

/**
 * How far the estimated cost is from the billed one, relative to the billed
 * one (`|estimated − billed| / billed`); null when nothing was billed.
 */
export const costDrift = (estimatedNanoUsd: number, billedNanoUsd: number) =>
	billedNanoUsd > 0
		? Math.abs(estimatedNanoUsd - billedNanoUsd) / billedNanoUsd
		: null

// --- live unit pricing (fal) ------------------------------------------------

/** One row of fal's pricing API. */
export type ExternalPrice = { unitPrice: number; unit: string }

/** fal's units pica can meter without knowing the model; anything else cannot be priced. */
const EXTERNAL_METERS: Record<string, Meter> = {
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
	price: ExternalPrice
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
