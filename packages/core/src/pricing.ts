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
	/** The rate card priced on, `<provider>:<model>:<YYYY-MM-DD>`. */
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

export function formatUnitPrice(price: {
	unitPrice: number
	unit: string
}): string {
	const unit = price.unit.trim()
	const formatted =
		price.unitPrice === 0
			? '$0'
			: price.unitPrice < 0.01
				? `$${Number(price.unitPrice.toPrecision(3))}`
				: `$${Number(price.unitPrice.toFixed(4))}`
	return unit ? `${formatted} / ${unit}` : formatted
}
