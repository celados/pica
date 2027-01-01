import { describe, expect, it } from 'bun:test'

import {
	costDrift,
	costNanoUsd,
	formatUnitPrice,
	quoteOf,
	type RateCard,
} from '../src/pricing.ts'

describe('costNanoUsd and quoteOf', () => {
	const card: RateCard = {
		version: 'fal:test/model:2026-12-08',
		source: {
			provider: 'fal',
			url: 'https://fal.ai/models/test/model',
			verifiedAt: '2026-12-08',
		},
		baseUsd: 0.01,
		rates: [
			{ meter: 'image', unitUsd: 0.04 },
			{ meter: 'second', tier: '1080p', unitUsd: 0.1, step: 5 },
		],
	}

	it('sums baseUsd and stepped rates in integer nano-USD', () => {
		const quote = quoteOf(card, {
			usage: [
				{ meter: 'image', quantity: 2 },
				{ meter: 'second', tier: '1080p', quantity: 6 },
			],
			bound: 'exact',
		})
		// base 0.01 + 2*0.04 + ceil(6/5)*5*0.1 = 0.01 + 0.08 + 1.0 = $1.09
		expect(quote.nanoUsd).toBe(1_090_000_000)
		expect(quote.rateVersion).toBe(card.version)
		expect(quote.bound).toBe('exact')
	})

	it('throws when usage references a meter/tier absent from the rate card', () => {
		expect(() =>
			costNanoUsd(card, [{ meter: 'token', quantity: 100 }]),
		).toThrow(/has no rate for token/u)
	})

	it('computes relative cost drift, returning null for zero billed cost', () => {
		expect(costDrift(105, 100)).toBeCloseTo(0.05, 6)
		expect(costDrift(100, 0)).toBeNull()
	})

	it('prices credit-metered rate cards for non-fal providers', () => {
		const creditCard: RateCard = {
			version: 'hf:nano_banana_3:2026-12-29',
			source: {
				provider: 'hf',
				url: 'https://higgsfield.ai/models/nano_banana_3',
				verifiedAt: '2026-12-29',
			},
			baseUsd: 0,
			rates: [{ meter: 'credit', unitUsd: 0.02 }],
		}
		const quote = quoteOf(creditCard, {
			usage: [{ meter: 'credit', quantity: 0.75 }],
			bound: 'exact',
		})
		expect(quote.nanoUsd).toBe(15_000_000)
	})
})

describe('formatUnitPrice', () => {
	it('formats external unit prices cleanly', () => {
		expect(formatUnitPrice({ unitPrice: 0.04, unit: 'image' })).toBe(
			'$0.04 / image',
		)
		expect(
			formatUnitPrice({
				unitPrice: 0.0005,
				unit: '1000 tokens',
			}),
		).toBe('$0.0005 / 1000 tokens')
	})
})
