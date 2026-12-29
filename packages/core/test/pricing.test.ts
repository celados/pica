import { describe, expect, it } from 'bun:test'

import {
	costDrift,
	costNanoUsd,
	externalEstimate,
	externalMeasure,
	externalRateCard,
	quoteOf,
	type RateCard,
} from '../src/pricing.ts'

const NOW = new Date('2026-12-08T00:00:00Z')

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

describe('external fal rate cards', () => {
	it.each([
		['images', { num_images: 3 }, [{ meter: 'image', quantity: 3 }], 'exact'],
		['images', { max_images: 6 }, [{ meter: 'image', quantity: 6 }], 'upper'],
		['image', {}, [{ meter: 'image', quantity: 1 }], 'estimate'],
		['images', {}, [{ meter: 'image', quantity: 1 }], 'estimate'],
		['videos', {}, [{ meter: 'request', quantity: 1 }], 'exact'],
		[
			'seconds',
			{ duration: '5s' },
			[{ meter: 'second', quantity: 5 }],
			'exact',
		],
		['second', { seconds: 4.2 }, [{ meter: 'second', quantity: 5 }], 'exact'],
		['seconds', {}, null, null],
		['megapixels', { num_images: 2 }, null, null],
		[
			'megapixels',
			{ image_size: { width: 1536, height: 1024 }, num_images: 2 },
			[{ meter: 'megapixel', quantity: 4 }],
			'exact',
		],
		[
			'megapixels',
			{ image_size: 'square' },
			[{ meter: 'megapixel', quantity: 1 }],
			'estimate',
		],
		['1000 tokens', { duration: 5 }, null, null],
		[
			'1000 characters',
			{ text: 'hi' },
			[{ meter: 'character', quantity: 2 }],
			'exact',
		],
		['minutes', { duration: 30 }, null, null],
		['units', {}, null, null],
		['compute seconds', { duration: 5 }, null, null],
		['job', {}, null, null],
	] as const)(
		'meters fal unit %j with input %j as usage=%j bound=%j',
		(unit, input, usage, bound) => {
			const card = externalRateCard({
				endpoint: 'owner/model',
				price: { unitPrice: 0.1, unit },
				now: NOW,
			})
			const estimate = card && externalEstimate(card, { ...input })
			expect(estimate?.usage ?? null).toEqual(usage && [...usage])
			expect(estimate?.bound ?? null).toBe(bound)
		},
	)

	it('leans on a model default for the price only, and says so', () => {
		const card = externalRateCard({
			endpoint: 'owner/vid',
			price: { unitPrice: 0.1, unit: 'seconds' },
			now: NOW,
		})!
		expect(externalEstimate(card, {}, { duration: '5' })).toEqual({
			usage: [{ meter: 'second', quantity: 5 }],
			bound: 'estimate',
		})
		expect(externalEstimate(card, { duration: 8 }, { duration: '5' })).toEqual({
			usage: [{ meter: 'second', quantity: 8 }],
			bound: 'exact',
		})
	})

	it('measures delivered images by file count and preserves non-image usage', () => {
		const imageCard = externalRateCard({
			endpoint: 'owner/img',
			price: { unitPrice: 0.05, unit: 'image' },
			now: NOW,
		})!
		expect(
			externalMeasure(imageCard, [{ meter: 'image', quantity: 1 }], {
				files: [{}, {}, {}],
			}),
		).toEqual([{ meter: 'image', quantity: 3 }])

		const secCard = externalRateCard({
			endpoint: 'owner/vid',
			price: { unitPrice: 0.1, unit: 'seconds' },
			now: NOW,
		})!
		expect(
			externalMeasure(secCard, [{ meter: 'second', quantity: 5 }], {
				files: [{ durationSeconds: 5.1 }],
			}),
		).toEqual([{ meter: 'second', quantity: 5 }])
	})
})
