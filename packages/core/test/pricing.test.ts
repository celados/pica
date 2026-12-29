import { describe, expect, it } from 'bun:test'

import { CATALOG, pricingOf } from '../src/catalog.ts'
import {
	costDrift,
	costNanoUsd,
	externalEstimate,
	externalRateCard,
	type MediaMeta,
} from '../src/pricing.ts'

/** Whole cents, rounded up: the unit the HappyWan cases are written in. */
const cents = (nanoUsd: number) => Math.ceil(nanoUsd / 1e7)

const NOW = new Date('2026-12-08T00:00:00Z')

/** Probed input Assets the inputs below reference, by key. */
const ASSETS = {
	clip: { durationSeconds: 12.5 },
	clip2: { durationSeconds: 8 },
}

/** Inputs that reach every tier each curated model's estimate and measure can name. */
const INPUTS: Record<string, Record<string, unknown>[]> = {
	'pica/openai/gpt-image-2.6-flare': [
		...['low', 'medium', 'high', 'auto', 'xhigh', 'max'].map((quality) => ({
			prompt: 'x',
			quality,
			num_images: 4,
		})),
		{ prompt: 'x', output_format: 'gif', frame_count: 4 },
		{
			prompt: 'x',
			images: ['https://example.com/a.png'],
			image_size: { width: 2048, height: 2048 },
			num_images: 2,
		},
	],
	'pica/openai/gpt-image-2.6-sunburst': [
		{ prompt: 'x', quality: 'max', num_images: 3 },
		{ prompt: 'x', images: ['https://example.com/a.png'], num_images: 2 },
	],
	'pica/bytedance/seedream-5.5': [
		{ prompt: 'x', num_images: 3 },
		{ prompt: 'x', image_size: 'auto_1K', num_images: 2 },
		{ prompt: 'x', image_size: { width: 1500, height: 1500 } },
		{
			prompt: 'x',
			images: ['https://example.com/a.png', 'https://example.com/b.png'],
			num_images: 2,
		},
		{ mode: 'layerize', images: ['https://example.com/a.png'] },
		{
			mode: 'layerize',
			images: ['https://example.com/a.png'],
			image_size: 'auto_1.5K',
			max_images: 5,
		},
	],
	'pica/google/gemini-3.8-flash-tts': [
		{ prompt: 'Have a wonderful day!', style_instructions: 'cheerful' },
	],
	'pica/google/gemini-3.8-flash-lite-tts': [{ prompt: '今天天气很好。' }],
	'pica/alibaba/happy-wan': [
		{ prompt: 'x' },
		{ prompt: 'x', resolution: '480p', duration: 45 },
		{
			prompt: 'x',
			first_frame: 'https://example.com/a.png',
			resolution: '720p',
			duration: null,
		},
		{
			prompt: 'x',
			images: ['https://example.com/a.png'],
			videos: ['assets://clip', 'assets://clip2'],
			audios: ['https://example.com/a.mp3'],
			resolution: '480p',
		},
		{
			mode: 'extend',
			prompt: 'x',
			video: 'assets://clip',
			videos: ['assets://clip2'],
			resolution: '720p',
			duration: 10,
		},
		{ mode: 'edit', prompt: 'x', video: 'assets://clip' },
	],
	'pica/bytedance/seedance-2.5': [
		...['480p', '720p', '1080p', '4k'].map((resolution) => ({
			prompt: 'x',
			resolution,
		})),
		{ prompt: 'x', resolution: '1080p', duration: null, aspect_ratio: '21:9' },
		{ first_frame: 'https://example.com/a.png', resolution: '480p' },
		...['480p', '720p', '1080p', '4k'].map((resolution) => ({
			prompt: 'x',
			images: ['https://example.com/a.png'],
			videos: ['assets://clip', 'assets://clip2'],
			audios: ['https://example.com/a.mp3'],
			resolution,
		})),
		{ mode: 'extend', prompt: 'x', video: 'assets://clip', duration: 4 },
		{ mode: 'edit', prompt: 'x', video: 'assets://clip', resolution: '4k' },
	],
	'pica/bytedance/seedance-2.5-flash': [
		{ prompt: 'x', resolution: '480p' },
		{ prompt: 'x', duration: 30 },
		{
			prompt: 'x',
			videos: ['assets://clip'],
			resolution: '480p',
		},
		{ mode: 'edit', prompt: 'x', video: 'assets://clip2' },
	],
	'pica/google/gemini-omni-flash-1.2': [
		...['360p', '720p', '1080p', '4k'].map((resolution) => ({
			prompt: 'x',
			resolution,
		})),
		{
			prompt: 'x',
			first_frame: 'https://example.com/a.png',
			last_frame: 'https://example.com/b.png',
			duration: 10,
		},
		{
			prompt: 'x',
			images: ['https://example.com/a.png'],
			videos: ['assets://clip', 'assets://clip2'],
			duration: 15,
		},
	],
	'pica/google/nano-banana-2.1': [
		{ prompt: 'a red apple', thinking_level: 'minimal' },
		{ prompt: 'a red apple', resolution: '2K', num_images: 4 },
		{
			prompt: 'relight at sunset',
			images: ['https://example.com/a.png', 'https://example.com/b.png'],
			system_prompt: 'keep the composition',
			resolution: '4K',
			thinking_level: 'high',
			num_images: 2,
		},
	],
}

/**
 * What a model delivers in the invariant below: by default an image or a
 * file of no known size, and a 1024×1024 13 s file. Seedance is metered on
 * its video's delivered size, which never exceeds what its resolution
 * reserves: a 480p 16:9 four-second video as fal delivers it.
 */
const SEEDANCE_DELIVERED = [
	{ width: 854, height: 480, durationSeconds: 4.041667 },
]
const DELIVERED: Record<string, MediaMeta[]> = {
	'pica/bytedance/seedance-2.5': SEEDANCE_DELIVERED,
	'pica/bytedance/seedance-2.5-flash': SEEDANCE_DELIVERED,
}

const requestedOutputs = (input: Record<string, unknown>) =>
	typeof input.max_images === 'number'
		? input.max_images
		: input.mode === 'layerize'
			? 8
			: typeof input.num_images === 'number'
				? input.num_images
				: 1

describe('curated rate cards', () => {
	it('price every usage their estimate and measure name, and never cost more than the quote', () => {
		expect(Object.keys(INPUTS).sort()).toEqual(
			CATALOG.map((entry) => entry.id).sort(),
		)
		for (const entry of CATALOG) {
			for (const input of INPUTS[entry.id]!) {
				const { rateCard, estimatedUsage, quote } = pricingOf(
					entry,
					input,
					ASSETS,
				)
				// costNanoUsd throws on a usage the card has no rate for.
				expect(costNanoUsd(rateCard, estimatedUsage)).toBe(quote.nanoUsd)
				const requested = requestedOutputs(input)
				for (let delivered = 1; delivered <= requested; delivered += 1) {
					for (const base of DELIVERED[entry.id] ?? [
						{ durationSeconds: 5 },
						{ width: 1024, height: 1024, durationSeconds: 13 },
					]) {
						const measured = entry.measure(
							{
								files: Array.from({ length: delivered }, (_, index) =>
									index === 0 ? base : {},
								),
								filesByPointer: { '/video': base },
							},
							input,
							ASSETS,
						)!
						expect(costNanoUsd(rateCard, measured)).toBeLessThanOrEqual(
							quote.nanoUsd,
						)
					}
				}
			}
		}
	})
})

describe('Gemini 3.8 Flash TTS', () => {
	// Live calls of 2026-12-08 and what fal's Billing Events charged each.
	it.each([
		[
			'gemini-3.8-flash-tts',
			{
				prompt: 'Have a wonderful day!',
				style_instructions: 'cheerful and friendly',
			},
			945_000,
		],
		[
			'gemini-3.8-flash-tts',
			{ prompt: '今天天气很好，我们去公园散步吧。' },
			720_000,
		],
		[
			'gemini-3.8-flash-tts',
			{ prompt: 'Well <laugh> that was fun.' },
			1_170_000,
		],
		['gemini-3.8-flash-lite-tts', { prompt: 'Have a wonderful day!' }, 630_000],
	])('%s %j costs what fal billed: %i nano-USD', (model, input, billed) => {
		const entry = CATALOG.find((m) => m.id === `pica/google/${model}`)!
		const { rateCard, estimatedUsage, quote } = pricingOf(entry, input)
		expect(quote.bound).toBe('exact')
		expect(costNanoUsd(rateCard, estimatedUsage)).toBe(billed)
	})
})

describe('GPT Image 2.6 metering', () => {
	const PROMPTS: Record<string, string> = {
		apple: 'a red apple on a table',
		green: 'make the apple green',
		spin: 'a red apple spinning',
		x: 'x',
		long: 'a red apple on a wooden kitchen table in soft morning light, with a ceramic bowl of green pears behind it, a folded linen napkin, scattered crumbs, a window with sheer curtains, photographed on medium format film with shallow depth of field and natural colors',
		cjk: '一个放在木桌上的红苹果，柔和的晨光，旁边有一碗绿色的梨子和一块折叠的亚麻餐巾，窗外是薄纱窗帘，中画幅胶片拍摄，浅景深，自然色彩。一个放在木桌上的红苹果，柔和的晨光，旁边有一碗绿色的梨子和一块折叠的亚麻餐巾，窗外是薄纱窗帘，中画幅胶片拍摄，浅景深，自然色彩。',
	}

	// Live calls of 2026-12-09 and what fal's Billing Events charged (USD):
	// tier, quality, image_size (- left out), options (gif=<frame_count>, n=
	// num_images, effort=reasoning_effort, refs=reference sizes, Assets),
	// delivered sizes (a GIF's: its frame).
	const BILLED = `
flare     low     -               prompt=apple                           1024x768             0.0170
flare     low     square_hd       prompt=apple                           1024x1024            0.0248
flare     low     1024x1024       prompt=apple,effort=low                1024x1024            0.0248
flare     low     1024x1024       prompt=long                            1024x1024            0.0251
flare     medium  1024x1024       prompt=apple                           1024x1024            0.0436
flare     high    1024x1024       prompt=apple                           1024x1024            0.0528
flare     auto    1024x1024       prompt=apple                           1024x1024            0.0938
flare     xhigh   1024x1024       prompt=apple                           1024x1024            0.0938
flare     max     1024x1024       prompt=apple                           1024x1024            0.2108
flare     low     2048x2048       prompt=apple                           2048x2048            0.0501
flare     low     1536x1024       prompt=apple                           1536x1024            0.0200
flare     low     1024x1024       prompt=apple,n=2                       1024x1024+1024x1024  0.0495
flare     low     1024x1024       prompt=green,refs=1024x1024            1024x1024            0.0331
flare     low     1024x1024       prompt=green,refs=1024x1024+1024x1024  1024x1024            0.0413
sunburst  low     1024x1024       prompt=apple                           1024x1024            0.0248
sunburst  high    1024x1024       prompt=apple                           1024x1024            0.0528
sunburst  low     1024x1024       prompt=green,refs=1024x1024            1024x1024            0.0331
flare     low     1024x1536       prompt=apple                           1024x1536            0.0200
flare     low     2048x1024       prompt=apple                           2048x1024            0.0168
flare     low     1536x1536       prompt=apple                           1536x1536            0.0353
flare     low     1280x1280       prompt=apple                           1280x1280            0.0295
flare     low     816x816         prompt=apple                           816x816              0.0217
flare     low     3840x2160       prompt=apple                           3840x2160            0.0469
flare     low     1920x1088       prompt=apple                           1920x1088            0.0188
flare     low     1024x768        prompt=apple                           1024x768             0.0170
flare     low     landscape_16_9  prompt=apple                           1088x608             0.0122
flare     low     portrait_16_9   prompt=apple                           608x1088             0.0122
flare     low     square          prompt=apple                           816x816              0.0217
flare     medium  -               prompt=apple                           1024x768             0.0299
flare     high    -               prompt=apple                           1024x768             0.0362
flare     medium  2048x2048       prompt=apple                           2048x2048            0.0884
flare     low     -               prompt=spin,gif=4                      288x288              0.0111
flare     low     -               prompt=spin,gif=-                      288x288              0.0224
flare     low     1024x1024       prompt=green,refs=2048x2048            1024x1024            0.0370
flare     low     1024x1024       prompt=green,refs=1024x768             1024x1024            0.0310
flare     low     -               prompt=green,refs=1024x1024            1024x1024            0.0331
flare     low     1280x1024       prompt=apple                           1280x1024            0.0219
flare     low     1792x1024       prompt=apple                           1792x1024            0.0176
flare     low     2560x1024       prompt=apple                           2560x1024            0.0141
flare     low     3072x1024       prompt=apple                           3072x1024            0.0131
flare     low     2304x768        prompt=apple                           2304x768             0.0097
flare     low     1040x1024       prompt=apple                           1040x1024            0.0250
flare     low     1152x864        prompt=apple                           1152x864             0.0183
flare     low     3840x1280       prompt=apple                           3840x1280            0.0176
flare     low     2880x2880       prompt=apple                           2880x2880            0.0832
flare     low     auto            prompt=apple                           1312x1199            0.0272
flare     low     1024x1024       prompt=green,refs=3840x2160            1024x1024            0.0369
flare     low     1024x1024       prompt=green,refs=1536x1536            1024x1024            0.0370
flare     low     -               prompt=green,refs=3840x2160            3840x2160            0.0590
flare     low     -               prompt=spin,gif=2                      288x288              0.0111
flare     low     -               prompt=spin,gif=16                     288x288              0.0271
flare     low     816x816         prompt=spin,gif=4                      816x816              0.0298
flare     low     landscape_16_9  prompt=spin,gif=4                      1024x576             0.0477
flare     low     -               prompt=spin,gif=4,n=2                  288x288+288x288      0.0219
flare     medium  -               prompt=spin,gif=4                      288x288              0.0192
flare     medium  landscape_16_9  prompt=apple                           1088x608             0.0207
flare     xhigh   2304x768        prompt=apple                           2304x768             0.0381
flare     auto    landscape_16_9  prompt=apple                           1088x608             0.0461
sunburst  max     landscape_16_9  prompt=apple                           1088x608             0.1036
flare     high    1024x1024       prompt=green,refs=1024x1024            1024x1024            0.0611
flare     low     1024x1024       prompt=cjk                             1024x1024            0.0254
flare     low     landscape_4_3   prompt=spin,gif=4                      1024x768             0.0462
flare     low     square          prompt=spin,gif=4                      512x512              0.0169
flare     low     auto            prompt=spin,gif=4                      512x512              0.0169
flare     low     1024x768        prompt=x,gif=9                         1024x768             0.0552`

	const sizeOf = (size: string) => {
		const [width, height] = size.split('x').map(Number)
		return { width: width!, height: height! }
	}
	const calls = BILLED.trim()
		.split('\n')
		.map((line) => {
			const [tier, quality, size, options, delivered, usd] = line.split(/ +/)
			const option: Record<string, string | undefined> = Object.fromEntries(
				options!.split(',').map((pair) => pair.split('=')),
			)
			const refs: string[] = option.refs?.split('+') ?? []
			const input: Record<string, unknown> = {
				prompt: PROMPTS[option.prompt!],
				quality,
				...(size === '-'
					? {}
					: { image_size: /^\d+x\d+$/.test(size!) ? sizeOf(size!) : size }),
				...(option.gif === undefined
					? {}
					: {
							output_format: 'gif',
							...(option.gif === '-'
								? {}
								: { frame_count: Number(option.gif) }),
						}),
				...(option.n === undefined ? {} : { num_images: Number(option.n) }),
				...(option.effort === undefined
					? {}
					: { reasoning_effort: option.effort }),
				...(refs.length === 0
					? {}
					: { images: refs.map((ref) => `assets://ref-${ref}`) }),
			}
			const assets = Object.fromEntries(
				refs.map((ref) => [`ref-${ref}`, sizeOf(ref)]),
			)
			return [line, tier!, input, assets, delivered!, Number(usd)] as const
		})

	it.each(calls)(
		'%s: the charged cost is what fal billed, within 1%',
		(_line, tier, input, assets, delivered, billed) => {
			const entry = CATALOG.find(
				(m) => m.id === `pica/openai/gpt-image-2.6-${tier}`,
			)!
			const { rateCard, estimatedUsage, quote } = pricingOf(
				entry,
				input,
				assets,
			)
			const measured = entry.measure(
				{ files: delivered.split('+').map(sizeOf) },
				input,
				assets,
			)!
			const cost = costNanoUsd(rateCard, measured)
			// fal rounds a request's bill up to $0.0001.
			const falRounded = Math.ceil(cost / 100_000) / 10_000
			expect(Math.abs(falRounded - billed) / billed).toBeLessThanOrEqual(0.01)
			if (quote.bound === 'exact')
				expect(costNanoUsd(rateCard, estimatedUsage)).toBe(cost)
		},
	)
})

describe('Nano Banana 2.1 metering', () => {
	const entry = CATALOG.find((m) => m.id === 'pica/google/nano-banana-2.1')!
	const prompt = 'A small red apple on a white table, studio light'

	// Live 1K text-to-image calls of 2026-12-09 and what fal's Billing Events
	// charged: the minimal-thinking one (1,120 image tokens, 11 input tokens)
	// over only by the prompt's UTF-8 byte allowance, the medium one (463
	// thinking tokens) by its 1,000-token thinking allowance.
	it.each([
		[
			'minimal, 8:1',
			{ prompt, thinking_level: 'minimal', aspect_ratio: '8:1' },
			39_548_684,
			1.01,
		],
		['medium (default)', { prompt }, 43_633_733, 1.12],
	])('%s costs at least what fal billed', (_, input, billed, over) => {
		const { rateCard, estimatedUsage, quote } = pricingOf(entry, input)
		expect(quote.bound).toBe('exact')
		const ratio = costNanoUsd(rateCard, estimatedUsage)! / billed
		expect(ratio).toBeGreaterThanOrEqual(1)
		expect(ratio).toBeLessThan(over)
	})

	// fal's published examples: one image from a short prompt, thinking left
	// out (minimal), text-to-image and an edit with two 1K references.
	it.each([
		['1K', 0, 0.04],
		['2K', 0, 0.059],
		['4K', 0, 0.134],
		['1K', 2, 0.044],
		['4K', 2, 0.138],
	])('%s with %i references costs fal’s $%f', (resolution, references, usd) => {
		const input = {
			prompt: 'x'.repeat(100),
			resolution,
			thinking_level: 'minimal',
			...(references === 0
				? {}
				: { images: Array.from({ length: references }, () => 'assets://ref') }),
		}
		const { rateCard, estimatedUsage } = pricingOf(entry, input)
		expect(costNanoUsd(rateCard, estimatedUsage)! / 1e9).toBeCloseTo(usd, 3)
	})

	it('charges the prompt, every reference and the thinking once per delivered image', () => {
		const input = {
			prompt,
			images: ['assets://a', 'assets://b'],
			num_images: 3,
			resolution: '2K',
		}
		const { rateCard, quote } = pricingOf(entry, input)
		const measured = (images: number) =>
			entry.measure(
				{ files: Array.from({ length: images }, () => ({})) },
				input,
			)!
		expect(costNanoUsd(rateCard, measured(3))).toBe(quote.nanoUsd)
		expect(costNanoUsd(rateCard, measured(3))).toBe(
			3 * costNanoUsd(rateCard, measured(1))!,
		)
	})
})

describe('HappyWan metering', () => {
	const happyWan = CATALOG.find(
		(entry) => entry.id === 'pica/alibaba/happy-wan',
	)!
	const delivered = (durationSeconds: number) => ({
		files: [{ durationSeconds }],
		filesByPointer: { '/video': { durationSeconds } },
		providerUsage: { duration: durationSeconds },
	})

	// fal per second at the output resolution, output and input video alike:
	// 480p $0.05, 720p $0.10, 1080p $0.20; in cents.
	it.each([
		[
			'the requested duration, not the 2.04 s the frames last',
			{ prompt: 'x', resolution: '480p', duration: 2 },
			{ cents: 10, bound: 'exact' },
			2.041667,
			10,
		],
		[
			'45 s reserved when the model picks the length, the delivered length charged',
			{ prompt: 'x', duration: null },
			{ cents: 900, bound: 'upper' },
			8.041667,
			161,
		],
		[
			'probed reference video seconds on top of the output',
			{ prompt: 'x', resolution: '720p', videos: ['assets://clip'] },
			{ cents: 175, bound: 'exact' },
			5.041667,
			175,
		],
		[
			'45 s of input video reserved while a clip is unprobed, which settles as a fallback (unmeasured)',
			{ prompt: 'x', resolution: '720p', videos: ['assets://unprobed'] },
			{ cents: 500, bound: 'upper' },
			5.041667,
			null,
		],
		[
			"an edit's output reserved at its probed source + 1 s and charged as delivered, its source on top",
			{ mode: 'edit', prompt: 'x', resolution: '480p', video: 'assets://clip' },
			{ cents: 130, bound: 'upper' },
			12.5,
			125,
		],
		[
			'an edit of an unprobed source reserved at 45 s',
			{
				mode: 'edit',
				prompt: 'x',
				resolution: '480p',
				video: 'assets://unprobed',
			},
			{ cents: 450, bound: 'upper' },
			12.5,
			null,
		],
		[
			"an extend's source and reference videos with the new segment",
			{
				mode: 'extend',
				prompt: 'x',
				resolution: '480p',
				video: 'assets://clip',
				videos: ['assets://clip2'],
				duration: 3,
			},
			{ cents: 118, bound: 'exact' },
			3.041667,
			118,
		],
	] as const)('charges %s', (_, input, reserved, deliveredSeconds, charged) => {
		const { rateCard, quote } = pricingOf(happyWan, { ...input }, ASSETS)
		expect({ cents: cents(quote.nanoUsd), bound: quote.bound }).toEqual(
			reserved,
		)
		const measured = happyWan.measure(
			delivered(deliveredSeconds),
			{ ...input },
			ASSETS,
		)
		expect(measured && cents(costNanoUsd(rateCard, measured))).toBe(charged)
	})
})

describe('external fal rate cards', () => {
	it.each([
		['images', { num_images: 3 }, [{ meter: 'image', quantity: 3 }]],
		['image', {}, [{ meter: 'image', quantity: 1 }]],
		['videos', {}, [{ meter: 'request', quantity: 1 }]],
		['seconds', { duration: '5s' }, [{ meter: 'second', quantity: 5 }]],
		['second', { seconds: 4.2 }, [{ meter: 'second', quantity: 5 }]],
		['seconds', {}, null],
		['megapixels', { num_images: 2 }, null],
		['1000 tokens', { duration: 5 }, null],
		['1000 characters', { text: 'hi' }, null],
		['minutes', { duration: 30 }, null],
		['units', {}, null],
		['compute seconds', { duration: 5 }, null],
		['job', {}, null],
	] as const)('meter fal unit %j with input %j as %j', (unit, input, usage) => {
		const card = externalRateCard({
			endpoint: 'owner/model',
			price: { unitPrice: 0.1, unit },
			now: NOW,
		})
		const estimate = card && externalEstimate(card, { ...input })
		expect(estimate?.usage ?? null).toEqual(usage && [...usage])
	})
})

describe('Seedance 2.5 metering', () => {
	const entryOf = (id: string) => CATALOG.find((entry) => entry.id === id)!
	const delivered = (
		width: number,
		height: number,
		durationSeconds: number,
	) => {
		const video = { width, height, durationSeconds }
		return { files: [video], filesByPointer: { '/video': video } }
	}
	/** The 480p clip of the first run below, as an input. */
	const assets = {
		boat: { width: 854, height: 480, durationSeconds: 4.041667 },
		short: { durationSeconds: 2 },
	}

	// Live 480p runs of 2026-12-09: what was delivered (probed) and what fal's
	// Billing Events charged. Tokens: width × height × (input + output
	// seconds) × 24 / 1024 on the delivered video.
	it.each([
		[
			'flash text-to-video',
			'pica/bytedance/seedance-2.5-flash',
			{ prompt: 'x', resolution: '480p', duration: 4, aspect_ratio: '16:9' },
			4.041667,
			543_620_000,
		],
		[
			'us text-to-video',
			'pica/bytedance/seedance-2.5',
			{ prompt: 'x', resolution: '480p', duration: 4, aspect_ratio: '16:9' },
			4.041667,
			830_962_000,
		],
		[
			'flash extend (the source billed, at × 0.614)',
			'pica/bytedance/seedance-2.5-flash',
			{
				mode: 'extend',
				prompt: 'x',
				video: 'assets://boat',
				resolution: '480p',
				duration: 4,
			},
			3.916667,
			660_996_001,
		],
		[
			'us reference video (the whole request at $0.0128)',
			'pica/bytedance/seedance-2.5',
			{
				prompt: 'x',
				videos: ['assets://boat'],
				resolution: '480p',
				duration: 4,
				aspect_ratio: '16:9',
			},
			4.041667,
			992_018_400,
		],
	])(
		'%s costs what fal billed within 1%%, under its reservation',
		(_, model, input, seconds, billed) => {
			const entry = entryOf(model)
			const { rateCard, quote } = pricingOf(entry, input, assets)
			expect(quote.bound).toBe('upper')
			const measured = entry.measure(
				delivered(854, 480, seconds),
				input,
				assets,
			)!
			expect(costDrift(costNanoUsd(rateCard, measured), billed)).toBeLessThan(
				0.01,
			)
			expect(costNanoUsd(rateCard, measured)).toBeLessThanOrEqual(quote.nanoUsd)
		},
	)

	// in cents; tokens reserved for 21:9, the widest output.
	it.each([
		[
			'the requested seconds and six frames',
			{ prompt: 'x', resolution: '720p', duration: 10 },
			// 720 × 1680 × 10.25 s × 24 / 1024 tokens × $0.0214 / 1,000
			{ meter: 'token', tier: '720p', quantity: 290_587.5 },
		],
		[
			'30 s and six frames when the model picks the length',
			{ prompt: 'x', resolution: '1080p', duration: null },
			{
				meter: 'token',
				tier: '1080p',
				quantity: 1080 * 2520 * 30.25 * 0.0234375,
			},
		],
		[
			"an edit of a source shorter than fal's 4 s minimum output at 4 s",
			{
				mode: 'edit',
				prompt: 'x',
				video: 'assets://short',
				resolution: '480p',
			},
			{
				meter: 'token',
				tier: 'video-480p',
				quantity: 480 * 1120 * (4.25 + 2) * 0.0234375,
			},
		],
		[
			"an edit at its probed source's length, the source billed at the reference-video rate",
			{ mode: 'edit', prompt: 'x', video: 'assets://boat', resolution: '4k' },
			{
				meter: 'token',
				tier: 'video-4k',
				quantity: 2160 * 5040 * (4.291667 + 4.041667) * 0.0234375,
			},
		],
		[
			'30.2 s of input video while a clip is unprobed',
			{ prompt: 'x', videos: ['assets://unknown'], resolution: '480p' },
			{
				meter: 'token',
				tier: 'video-480p',
				quantity: 480 * 1120 * (5.25 + 30.2) * 0.0234375,
			},
		],
	] as const)('reserves %s', (_, input, usage) => {
		const { estimatedUsage } = pricingOf(
			entryOf('pica/bytedance/seedance-2.5'),
			{ ...input },
			assets,
		)
		expect(estimatedUsage).toEqual([
			{ ...usage, quantity: expect.closeTo(usage.quantity, 0) },
		])
	})

	it('cannot measure without the delivered size or an input clip’s length', () => {
		const entry = entryOf('pica/bytedance/seedance-2.5')
		expect(
			entry.measure(
				{
					files: [{ durationSeconds: 4 }],
					filesByPointer: { '/video': { durationSeconds: 4 } },
				},
				{ prompt: 'x' },
			),
		).toBeNull()
		expect(
			entry.measure(delivered(854, 480, 4), {
				prompt: 'x',
				videos: ['assets://unknown'],
			}),
		).toBeNull()
	})
})

describe('Gemini Omni Flash 1.2 metering', () => {
	const entry = CATALOG.find(
		(model) => model.id === 'pica/google/gemini-omni-flash-1.2',
	)!
	const dog = 'https://example.com/dog.png'
	/** The 360p clip of the first run below, as an input. */
	const assets = { fox: { durationSeconds: 3.029333 } }
	const delivered = { files: [], filesByPointer: {} }

	// Live 3–4 s runs of 2026-12-09 and what fal's Billing Events charged:
	// the requested seconds at the resolution's rate plus tokens fal does not
	// report, which pica estimates from the input.
	it.each([
		[
			'text-to-video 360p',
			{
				prompt:
					'A flat 2D paper-craft fox hops across a folded paper meadow, clay texture, soft light.',
				resolution: '360p',
				duration: 3,
			},
			90_032_970,
		],
		[
			'text-to-video 720p (the same tokens)',
			{
				prompt:
					'A flat 2D paper-craft fox hops across a folded paper meadow, clay texture, soft light.',
				resolution: '720p',
				duration: 3,
			},
			254_320_794,
		],
		[
			'image-to-video',
			{
				prompt: 'The dog turns its head and wags its tail.',
				first_frame: dog,
				resolution: '360p',
				duration: 3,
			},
			93_212_219,
		],
		[
			'reference-to-video with an image',
			{
				prompt:
					'The dog from <IMAGE_REF_0> runs through a clay-animation park.',
				images: [dog],
				resolution: '360p',
				duration: 3,
			},
			91_998_134,
		],
		[
			'reference-to-video with two reference videos',
			{
				prompt:
					'The fox from <VIDEO_REF_0> meets the dog from <IMAGE_REF_0> in a clay park.',
				images: [dog],
				videos: ['assets://fox', 'assets://fox'],
				resolution: '360p',
				duration: 4,
			},
			141_634_366,
		],
	])('%s costs what fal billed within 3%%, as quoted', (_, input, billed) => {
		const { rateCard, quote } = pricingOf(entry, input, assets)
		expect(quote.bound).toBe('exact')
		const measured = entry.measure(delivered, input, assets)!
		expect(costDrift(costNanoUsd(rateCard, measured), billed)).toBeLessThan(
			0.03,
		)
		expect(costNanoUsd(rateCard, measured)).toBe(quote.nanoUsd)
	})

	it("reserves an unprobed reference video at fal's 15 s cap and cannot measure it", () => {
		const unprobed = { prompt: 'x', videos: ['assets://unprobed'] }
		const { quote } = pricingOf(entry, unprobed, assets)
		const longest = pricingOf(
			entry,
			{ prompt: 'x', videos: ['assets://longest'] },
			{ longest: { durationSeconds: 15 } },
		).quote
		expect(quote).toEqual({ ...longest, bound: 'upper' })
		expect(entry.measure(delivered, unprobed, assets)).toBeNull()
	})
})
