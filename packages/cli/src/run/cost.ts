import type { MediaMeta } from '@celados/pica-core/pricing'

import { costNanoUsd, externalMeasure } from '@celados/pica-core/pricing'

import type { Attempt, Draft } from '../ledger/ledger.ts'

/**
 * What a delivery cost: what the provider said, else its files measured on
 * the rate card frozen when it was claimed. Null when neither can tell, and
 * the budget keeps counting the quote.
 */
export function deliveredNanoUsd(
	price: Attempt['price'],
	draft: Draft,
	files: MediaMeta[],
): number | null {
	if (draft.costNanoUsd !== undefined) return draft.costNanoUsd
	if (!price) return null
	return costNanoUsd(
		price.rateCard,
		externalMeasure(price.rateCard, price.quote.usage, {
			files,
			result: draft.data,
			...(draft.providerUsage ? { providerUsage: draft.providerUsage } : {}),
		}),
	)
}
