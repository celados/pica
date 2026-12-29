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
	/** `fal:<model>:<YYYY-MM-DD>`: changes whenever a rate changes. */
	version: string
	source: { provider: 'fal'; url: string; verifiedAt: string }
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
	second: 'second',
	seconds: 'second',
}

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
 * bills by a unit pica cannot meter from the input and delivery (megapixels,
 * tokens, characters, minutes, `units`): such a model needs a pricing
 * supplement or returns `price: null`.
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
		rates: [{ meter, unitUsd: args.price.unitPrice }],
	}
}

const externalMeterOf = (card: RateCard) => card.rates[0]!.meter

/**
 * A fal request's usage from live unit pricing:
 * - per-image: `num_images` (`exact`), `max_images` (`upper`), or 1 (`estimate`
 *   when no count is stated).
 * - per-second: explicit positive `duration` / `seconds` (`exact`), or null.
 * - per-request: 1 (`exact`).
 */
export function externalEstimate(
	card: RateCard,
	input: Record<string, unknown>,
): Estimate | null {
	const meter = externalMeterOf(card)
	if (meter === 'image') {
		const numImages = positiveCount(input.num_images)
		if (numImages !== null)
			return { usage: [{ meter, quantity: numImages }], bound: 'exact' }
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
			: { usage: [{ meter, quantity }], bound: 'exact' }
	}
	return { usage: [{ meter, quantity: 1 }], bound: 'exact' }
}

/**
 * A fal request's delivered usage: images by files delivered; a request
 * or the requested seconds otherwise (fal bills the duration asked for).
 */
export function externalMeasure(
	card: RateCard,
	estimatedUsage: readonly Usage[],
	outcome: Outcome,
): Usage[] {
	if (card.rates.length === 1 && card.rates[0]!.tier === undefined) {
		const meter = card.rates[0]!.meter
		if (meter === 'image') return [{ meter, quantity: outcome.files.length }]
	}
	return estimatedUsage.map((usage) => ({ ...usage }))
}
