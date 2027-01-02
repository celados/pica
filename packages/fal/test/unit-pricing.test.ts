import { extractFields } from '@celados/pica-core/catalog'
import { describe, expect, it } from 'bun:test'

import {
	externalEstimate,
	externalMeasure,
	externalRateCard,
	isExternalPriceQuotable,
} from '../src/unit-pricing.ts'

const NOW = new Date('2026-12-08T00:00:00Z')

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
		['minutes', { duration: 30 }, [{ meter: 'second', quantity: 30 }], 'exact'],
		[
			'minutes',
			{ music_length_ms: 30_000 },
			[{ meter: 'second', quantity: 30 }],
			'exact',
		],
		[
			'minutes',
			{
				composition_plan: {
					chunks: [{ duration_ms: 15_000 }, { duration_ms: 45_000 }],
				},
			},
			[{ meter: 'second', quantity: 60 }],
			'exact',
		],
		[
			'seconds',
			{ duration_seconds: 12.5 },
			[{ meter: 'second', quantity: 12.5 }],
			'exact',
		],
		['minutes', {}, null, null],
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
		// A result whose files were not found was paid for all the same.
		expect(
			externalMeasure(imageCard, [{ meter: 'image', quantity: 2 }], {
				files: [],
			}),
		).toEqual([{ meter: 'image', quantity: 2 }])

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

describe('isExternalPriceQuotable', () => {
	it('matches pricing meter rules against input fields', () => {
		const durationFields = extractFields(
			{ type: 'object', properties: { duration: { type: 'number' } } },
			'params',
		)
		const emptyFields = extractFields(
			{ type: 'object', properties: { prompt: { type: 'string' } } },
			'params',
		)
		expect(
			isExternalPriceQuotable({
				endpoint: 'a/b',
				unitPrice: 0.03,
				unit: 'images',
				fields: emptyFields,
			}),
		).toBe(true)
		expect(
			isExternalPriceQuotable({
				endpoint: 'a/b',
				unitPrice: 0.05,
				unit: 'seconds',
				fields: durationFields,
			}),
		).toBe(true)
		expect(
			isExternalPriceQuotable({
				endpoint: 'a/b',
				unitPrice: 0.05,
				unit: 'seconds',
				fields: emptyFields,
			}),
		).toBe(false)
		const durationMsFields = extractFields(
			{
				type: 'object',
				properties: { music_length_ms: { type: 'integer' } },
			},
			'params',
		)
		const durationSecondsFields = extractFields(
			{
				type: 'object',
				properties: { duration_seconds: { type: 'number' } },
			},
			'params',
		)
		expect(
			isExternalPriceQuotable({
				endpoint: 'a/b',
				unitPrice: 0.6,
				unit: 'minutes',
				fields: durationMsFields,
			}),
		).toBe(true)
		expect(
			isExternalPriceQuotable({
				endpoint: 'a/b',
				unitPrice: 0.6,
				unit: 'minutes',
				fields: emptyFields,
			}),
		).toBe(false)
		expect(
			isExternalPriceQuotable({
				endpoint: 'a/b',
				unitPrice: 0.002,
				unit: 'seconds',
				fields: durationSecondsFields,
			}),
		).toBe(true)
		expect(
			isExternalPriceQuotable({
				endpoint: 'a/b',
				unitPrice: 1,
				unit: 'units',
				fields: emptyFields,
			}),
		).toBe(false)
	})
})

describe('what came back is billed by what it is', () => {
	const pixels = externalRateCard({
		endpoint: 'owner/img',
		price: { unitPrice: 0.01, unit: 'megapixels' },
		now: NOW,
	})!
	const quoted = [{ meter: 'megapixel' as const, quantity: 9 }]

	it.each([
		[
			'each by its whole megapixels',
			[
				[1024, 1024],
				[1025, 1024],
			],
			3,
		],
		['a small one as one', [[10, 10]], 1],
		// What is not known counts as it was quoted.
		[
			'one without a height',
			[
				[1024, 1024],
				[1024, undefined],
			],
			9,
		],
		['none', [], 9],
	])('%s', (_, sizes, quantity) => {
		const files = sizes.map(([width, height]) => ({
			...(width === undefined ? {} : { width }),
			...(height === undefined ? {} : { height }),
		}))
		expect(externalMeasure(pixels, quoted, { files })).toEqual([
			{ meter: 'megapixel', quantity },
		])
	})

	it.each([
		['minute', 0.6, { meter: 'second', unitUsd: 0.01 }],
		['minutes', 0.6, { meter: 'second', unitUsd: 0.01 }],
		['seconds', 0.6, { meter: 'second', unitUsd: 0.6 }],
		['1000 characters', 0.1, { meter: 'character', unitUsd: 0.0001 }],
	])('a price per %s', (unit, unitPrice, rate) => {
		const card = externalRateCard({
			endpoint: 'owner/x',
			price: { unitPrice, unit },
			now: NOW,
		})!
		expect(card.rates).toHaveLength(1)
		expect(card.rates[0]!.meter).toBe(rate.meter as never)
		expect(card.rates[0]!.unitUsd).toBeCloseTo(rate.unitUsd, 12)
	})

	it.each([
		['a negative price', -1, 'images'],
		['no number', Number.NaN, 'images'],
		['a unit nobody knows', 1, 'compute units'],
	])('no card for %s', (_, unitPrice, unit) => {
		expect(
			externalRateCard({
				endpoint: 'owner/x',
				price: { unitPrice, unit },
				now: NOW,
			}),
		).toBeNull()
	})

	it.each([
		['megapixels', ['image_size'], true],
		['megapixels', ['width', 'height'], true],
		['megapixels', ['width'], false],
		['megapixels', ['prompt'], false],
		['1000 characters', ['text'], true],
		['1000 characters', ['voice'], false],
	])('a price per %s can be told from %p: %p', (unit, names, told) => {
		const properties = Object.fromEntries(
			names.map((name) => [name, { type: 'string' }]),
		)
		expect(
			isExternalPriceQuotable({
				endpoint: 'a/b',
				unitPrice: 0.01,
				unit,
				fields: extractFields({ type: 'object', properties }, 'params'),
			}),
		).toBe(told)
	})
})
