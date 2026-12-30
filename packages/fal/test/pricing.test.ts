import {
	costDrift,
	costNanoUsd,
	type MediaMeta,
} from '@celados/pica-core/pricing'
import { describe, expect, it } from 'bun:test'

import {
	defaultCallUsd,
	formatExternalPrice,
	measureSupplement,
	SUPPLEMENTED_ENDPOINTS,
	supplementPricing,
} from '../src/pricing.ts'
import { createFalProvider } from '../src/provider.ts'

const cents = (nanoUsd: number) => Math.ceil(nanoUsd / 1e7)

const hash = (char: string) => char.repeat(64)
const fileRef = (char: string) => ({ $file: hash(char) })

const FILES: Record<string, MediaMeta> = {
	[hash('a')]: { durationSeconds: 12.5 },
	[hash('b')]: { durationSeconds: 8 },
	[hash('c')]: { width: 854, height: 480, durationSeconds: 4.041667 },
	[hash('d')]: { durationSeconds: 2 },
	[hash('e')]: { durationSeconds: 3.029333 },
	[hash('f')]: { width: 1024, height: 1024 },
}

describe('supplement registry', () => {
	it('prices every supplemented endpoint and never exceeds its quote on delivery', () => {
		const sampleInputs: Record<string, Record<string, unknown>> = {
			'openai/gpt-image-2.6/flare/text-to-image': {
				prompt: 'x',
				quality: 'high',
				num_images: 2,
			},
			'openai/gpt-image-2.6/flare/edit': {
				prompt: 'x',
				image_urls: [fileRef('f')],
				num_images: 2,
			},
			'openai/gpt-image-2.6/sunburst/text-to-image': {
				prompt: 'x',
				quality: 'max',
			},
			'openai/gpt-image-2.6/sunburst/edit': {
				prompt: 'x',
				image_urls: [fileRef('f')],
			},
			'bytedance/seedream/v5.5/text-to-image': { prompt: 'x', num_images: 2 },
			'bytedance/seedream/v5.5/edit': {
				prompt: 'x',
				image_urls: [fileRef('f')],
			},
			'bytedance/seedream/v5.5/layerize': {
				image_url: fileRef('f'),
				max_images: 6,
			},
			'google/gemini-3.8-flash-tts': { prompt: 'Hello world' },
			'google/gemini-3.8-flash-lite-tts': { prompt: '你好世界' },
			'alibaba/happy-wan/text-to-video': { prompt: 'x', duration: 5 },
			'alibaba/happy-wan/image-to-video': {
				prompt: 'x',
				start_image_url: fileRef('f'),
				duration: null,
			},
			'alibaba/happy-wan/reference-to-video': {
				prompt: 'x',
				reference_video_urls: [fileRef('a')],
				resolution: '480p',
			},
			'alibaba/happy-wan/extend-video': {
				prompt: 'x',
				video_url: fileRef('a'),
				duration: 5,
			},
			'alibaba/happy-wan/edit-video': {
				prompt: 'x',
				video_url: fileRef('a'),
				resolution: '720p',
			},
			'bytedance/seedance-2.5/us/text-to-video': {
				prompt: 'x',
				resolution: '480p',
				duration: '4',
			},
			'bytedance/seedance-2.5/us/image-to-video': {
				image_url: fileRef('f'),
				resolution: '480p',
				duration: '4',
			},
			'bytedance/seedance-2.5/us/reference-to-video': {
				prompt: 'x',
				video_urls: [fileRef('c')],
				resolution: '480p',
				duration: '4',
			},
			'bytedance/seedance-2.5/flash/text-to-video': {
				prompt: 'x',
				resolution: '480p',
				duration: '4',
			},
			'bytedance/seedance-2.5/flash/image-to-video': {
				image_url: fileRef('f'),
				resolution: '480p',
				duration: '4',
			},
			'bytedance/seedance-2.5/flash/reference-to-video': {
				prompt: 'x',
				video_urls: [fileRef('c')],
				resolution: '480p',
				duration: '4',
			},
			'google/gemini-omni-flash/v1.2/text-to-video': {
				prompt: 'x',
				resolution: '360p',
				duration: 4,
			},
			'google/gemini-omni-flash/v1.2/image-to-video': {
				prompt: 'x',
				image_url: fileRef('f'),
				duration: 4,
			},
			'google/gemini-omni-flash/v1.2/reference-to-video': {
				prompt: 'x',
				reference_video_urls: [fileRef('e')],
				duration: 4,
			},
			'google/nano-banana-2.1': { prompt: 'a red apple', num_images: 2 },
			'google/nano-banana-2.1/edit': {
				prompt: 'relight',
				image_urls: [fileRef('f')],
			},
		}

		expect(Object.keys(sampleInputs).sort()).toEqual(
			[...SUPPLEMENTED_ENDPOINTS].sort(),
		)

		for (const endpoint of SUPPLEMENTED_ENDPOINTS) {
			const input = sampleInputs[endpoint]!
			const priced = supplementPricing(endpoint, input, FILES)
			expect(priced, endpoint).not.toBeNull()
			const { rateCard, estimatedUsage, quote } = priced!
			expect(costNanoUsd(rateCard, estimatedUsage)).toBe(quote.nanoUsd)
			const base: MediaMeta = {
				width: 854,
				height: 480,
				durationSeconds: 4.041667,
			}
			const measured = measureSupplement(
				endpoint,
				{ files: [base], filesByPointer: { '/video': base } },
				input,
				FILES,
			)
			expect(measured, endpoint).not.toBeNull()
			expect(costNanoUsd(rateCard, measured!)).toBeLessThanOrEqual(
				quote.nanoUsd,
			)
		}
	})

	it('returns null for uncalibrated native options rather than guessing', () => {
		expect(
			supplementPricing('openai/gpt-image-2.6/flare/text-to-image', {
				prompt: 'x',
				output_format: 'svg',
			}),
		).toBeNull()
		expect(
			supplementPricing('openai/gpt-image-2.6/flare/edit', {
				prompt: 'x',
				encrypted_edit_state: 'opaque',
			}),
		).toBeNull()
		expect(
			supplementPricing('google/gemini-3.8-flash-tts', {
				prompt: 'x',
				turns: [{ speaker: 'A', text: 'hi' }],
			}),
		).toBeNull()
		expect(
			supplementPricing('bytedance/seedance-2.5/us/image-to-video', {
				image_url: fileRef('f'),
				draft: true,
			}),
		).toBeNull()
		expect(
			supplementPricing('google/nano-banana-2.1', {
				prompt: 'x',
				limit_generations: false,
			}),
		).toBeNull()
		expect(
			supplementPricing('google/nano-banana-2.1/edit', {
				prompt: 'x',
				enable_web_search: true,
			}),
		).toBeNull()
		expect(
			supplementPricing('google/nano-banana-2.1/edit', {
				prompt: 'x',
				video_url: fileRef('a'),
			}),
		).toBeNull()
	})
})

describe('Gemini 3.8 Flash TTS native pricing', () => {
	it.each([
		[
			'google/gemini-3.8-flash-tts',
			{
				prompt: 'Have a wonderful day!',
				style_instructions: 'cheerful and friendly',
			},
			945_000,
		],
		[
			'google/gemini-3.8-flash-tts',
			{ prompt: '今天天气很好，我们去公园散步吧。' },
			720_000,
		],
		[
			'google/gemini-3.8-flash-tts',
			{ prompt: 'Well <laugh> that was fun.' },
			1_170_000,
		],
		[
			'google/gemini-3.8-flash-lite-tts',
			{ prompt: 'Have a wonderful day!' },
			630_000,
		],
	])('%s %j matches billed %i nano-USD', (endpoint, input, billed) => {
		const priced = supplementPricing(endpoint, input)!
		expect(priced.quote.bound).toBe('exact')
		expect(priced.quote.nanoUsd).toBe(billed)
	})
})

describe('GPT Image 2.6 native pricing (65 calibrated bills)', () => {
	const PROMPTS: Record<string, string> = {
		apple: 'a red apple on a table',
		green: 'make the apple green',
		spin: 'a red apple spinning',
		x: 'x',
		long: 'a red apple on a wooden kitchen table in soft morning light, with a ceramic bowl of green pears behind it, a folded linen napkin, scattered crumbs, a window with sheer curtains, photographed on medium format film with shallow depth of field and natural colors',
		cjk: '一个放在木桌上的红苹果，柔和的晨光，旁边有一碗绿色的梨子和一块折叠的亚麻餐巾，窗外是薄纱窗帘，中画幅胶片拍摄，浅景深，自然色彩。一个放在木桌上的红苹果，柔和的晨光，旁边有一碗绿色的梨子和一块折叠的亚麻餐巾，窗外是薄纱窗帘，中画幅胶片拍摄，浅景深，自然色彩。',
	}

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

	const parseSize = (size: string) => {
		const [width, height] = size.split('x').map(Number)
		return { width: width!, height: height! }
	}

	const calls = BILLED.trim()
		.split('\n')
		.map((line, idx) => {
			const [tier, quality, size, options, delivered, usd] = line.split(/ +/)
			const option: Record<string, string | undefined> = Object.fromEntries(
				options!.split(',').map((pair) => pair.split('=')),
			)
			const refs = option.refs?.split('+') ?? []
			const endpoint = `openai/gpt-image-2.6/${tier}/${refs.length > 0 ? 'edit' : 'text-to-image'}`
			const files: Record<string, MediaMeta> = {}
			const imageUrls = refs.map((ref, refIdx) => {
				const h =
					`${idx.toString(16).padStart(4, '0')}${refIdx.toString(16).padStart(4, '0')}`.padEnd(
						64,
						'0',
					)
				files[h] = parseSize(ref)
				return { $file: h }
			})
			const input: Record<string, unknown> = {
				prompt: PROMPTS[option.prompt!],
				quality,
				...(size === '-'
					? {}
					: { image_size: /^\d+x\d+$/u.test(size!) ? parseSize(size!) : size }),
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
				...(imageUrls.length === 0 ? {} : { image_urls: imageUrls }),
			}
			return [line, endpoint, input, files, delivered!, Number(usd)] as const
		})

	it.each(calls)(
		'%s: within 1% of fal bill',
		(_line, endpoint, input, files, delivered, billed) => {
			const priced = supplementPricing(endpoint, input, files)!
			const measured = measureSupplement(
				endpoint,
				{ files: delivered.split('+').map(parseSize) },
				input,
				files,
			)!
			const cost = costNanoUsd(priced.rateCard, measured)
			const falRounded = Math.ceil(cost / 100_000) / 10_000
			expect(Math.abs(falRounded - billed) / billed).toBeLessThanOrEqual(0.01)
			if (priced.quote.bound === 'exact') {
				expect(priced.quote.nanoUsd).toBe(cost)
			}
		},
	)
})

describe('Seedance 2.5 native pricing', () => {
	const delivered = (
		width: number,
		height: number,
		durationSeconds: number,
	) => {
		const video = { width, height, durationSeconds }
		return { files: [video], filesByPointer: { '/video': video } }
	}

	it.each([
		[
			'bytedance/seedance-2.5/flash/text-to-video',
			{ prompt: 'x', resolution: '480p', duration: '4', aspect_ratio: '16:9' },
			4.041667,
			543_620_000,
		],
		[
			'bytedance/seedance-2.5/us/text-to-video',
			{ prompt: 'x', resolution: '480p', duration: '4', aspect_ratio: '16:9' },
			4.041667,
			830_962_000,
		],
		[
			'bytedance/seedance-2.5/flash/reference-to-video',
			{
				task: 'extension',
				prompt: 'x',
				video_urls: [fileRef('c')],
				resolution: '480p',
				duration: '4',
			},
			3.916667,
			660_996_001,
		],
		[
			'bytedance/seedance-2.5/us/reference-to-video',
			{
				task: 'reference',
				prompt: 'x',
				video_urls: [fileRef('c')],
				resolution: '480p',
				duration: '4',
			},
			4.041667,
			992_018_400,
		],
	])('%s matches billed within 1%', (endpoint, input, seconds, billed) => {
		const priced = supplementPricing(endpoint, input, FILES)!
		expect(priced.quote.bound).toBe('upper')
		const measured = measureSupplement(
			endpoint,
			delivered(854, 480, seconds),
			input,
			FILES,
		)!
		const cost = costNanoUsd(priced.rateCard, measured)
		expect(costDrift(cost, billed)).toBeLessThan(0.01)
		expect(cost).toBeLessThanOrEqual(priced.quote.nanoUsd)
	})

	it('defaults omitted duration to fal native auto (30s upper bound)', () => {
		const priced = supplementPricing(
			'bytedance/seedance-2.5/us/text-to-video',
			{ prompt: 'x', resolution: '720p' },
		)!
		expect(priced.estimatedUsage[0]?.quantity).toBeCloseTo(
			720 * 1680 * 30.25 * (24 / 1024),
			0,
		)
	})
})

describe('HappyWan, Gemini Omni Flash 1.2, Nano Banana 2.1, Seedream 5.5', () => {
	it('prices HappyWan edit-video and extend-video with native parameters', () => {
		const edit = supplementPricing(
			'alibaba/happy-wan/edit-video',
			{ prompt: 'x', resolution: '480p', video_url: fileRef('a') },
			FILES,
		)!
		expect({
			cents: cents(edit.quote.nanoUsd),
			bound: edit.quote.bound,
		}).toEqual({ cents: 130, bound: 'upper' })

		const ext = supplementPricing(
			'alibaba/happy-wan/extend-video',
			{
				prompt: 'x',
				resolution: '480p',
				video_url: fileRef('a'),
				reference_video_urls: [fileRef('b')],
				duration: 3,
			},
			FILES,
		)!
		expect({ cents: cents(ext.quote.nanoUsd), bound: ext.quote.bound }).toEqual(
			{ cents: 118, bound: 'exact' },
		)
	})

	it('prices Gemini Omni Flash 1.2 within 3% of calibrated bills', () => {
		const priced = supplementPricing(
			'google/gemini-omni-flash/v1.2/reference-to-video',
			{
				prompt:
					'The fox from <VIDEO_REF_0> meets the dog from <IMAGE_REF_0> in a clay park.',
				image_urls: [fileRef('f')],
				reference_video_urls: [fileRef('e'), fileRef('e')],
				resolution: '360p',
				duration: 4,
			},
			FILES,
		)!
		expect(priced.quote.bound).toBe('exact')
		expect(costDrift(priced.quote.nanoUsd, 141_634_366)).toBeLessThan(0.03)
	})

	it('prices Nano Banana 2.1 native endpoints', () => {
		const priced = supplementPricing('google/nano-banana-2.1/edit', {
			prompt: 'x'.repeat(100),
			resolution: '4K',
			thinking_level: 'minimal',
			image_urls: [fileRef('f'), fileRef('f')],
		})!
		expect(priced.quote.nanoUsd / 1e9).toBeCloseTo(0.138, 3)
	})

	it('uses fal native default max_images=30 for Seedream 5.5 layerize when omitted', () => {
		const priced = supplementPricing('bytedance/seedream/v5.5/layerize', {
			image_url: fileRef('f'),
		})!
		expect(priced.quote.bound).toBe('upper')
		expect(priced.estimatedUsage).toEqual([
			{ meter: 'image', tier: '2k', quantity: 30 },
			{ meter: 'image', tier: 'input', quantity: 1 },
		])
	})

	it('formats external unit prices cleanly', () => {
		expect(
			formatExternalPrice({ unitPrice: 0.04, unit: 'image', currency: 'USD' }),
		).toBe('$0.04 / image')
		expect(
			formatExternalPrice({
				unitPrice: 0.0005,
				unit: '1000 tokens',
				currency: 'USD',
			}),
		).toBe('$0.0005 / 1000 tokens')
	})
})

describe('what one default call costs', () => {
	const usdOf = (
		unitPrice: number | null,
		unit: string | null,
		defaults: Record<string, unknown> = {},
		endpoint = 'acme/model',
	) =>
		defaultCallUsd({
			endpoint,
			unitPrice,
			unit,
			inputSchema: {
				properties: Object.fromEntries(
					Object.entries(defaults).map(([name, value]) => [
						name,
						{ default: value },
					]),
				),
			},
		})

	it('is the unit price times what the defaults ask for', () => {
		expect(usdOf(0.05, 'videos')).toBe(0.05)
		expect(usdOf(0.02, 'images', { num_images: 4 })).toBe(0.08)
		expect(usdOf(0.05, 'seconds', { duration: '5' })).toBe(0.25)
		expect(usdOf(0.003, 'megapixels', { image_size: 'landscape_4_3' })).toBe(
			0.003,
		)
	})

	it('is null when the parameters decide it, or pica cannot tell', () => {
		expect(usdOf(0.05, 'seconds', { duration: 'auto' })).toBeNull()
		expect(usdOf(0.05, 'seconds')).toBeNull()
		expect(usdOf(0.1, '1000 characters')).toBeNull()
		expect(usdOf(0.1, 'compute seconds')).toBeNull()
		expect(usdOf(null, null)).toBeNull()
	})

	it('is what a request with only a prompt is quoted, supplements included', async () => {
		const endpoint = 'bytedance/seedream/v5.5/text-to-image'
		const provider = createFalProvider({ account: 'main', apiKey: 'key' })
		const { price } = await provider.prepare(
			{ model: endpoint, take: 0, input: { prompt: 'a cat' }, files: {} },
			AbortSignal.timeout(1000),
		)
		// The unit fal publishes for it says nothing by itself.
		expect(usdOf(0.03, 'units', {}, endpoint)).toBe(price!.quote.nanoUsd / 1e9)
	})
})
