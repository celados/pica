import { describe, expect, it } from 'bun:test'

import { jsonSchemaToTs, renderSpec } from '../src/spec.ts'

describe('jsonSchemaToTs', () => {
	it('places required fields first, preserves vendor order within groups, and renders File | string for params', () => {
		const ts = jsonSchemaToTs(
			{
				type: 'object',
				required: ['prompt', 'image_url'],
				properties: {
					duration: { type: 'integer', minimum: 2, maximum: 10 },
					prompt: { type: 'string' },
					images: { type: 'array', items: { type: 'string', format: 'file' } },
					image_url: { type: 'string', format: 'file' },
				},
			},
			'Params',
		)
		expect(ts).toBe(
			[
				'type Params = {',
				'  prompt: string',
				'  image_url: File | string',
				'  duration?: number // range: 2~10',
				'  images?: (File | string)[]',
				'}',
			].join('\n'),
		)
	})

	it('drops null from anyOf in params, but keeps | null and renders File in responses', () => {
		const paramsTs = jsonSchemaToTs(
			{
				type: 'object',
				required: ['size'],
				properties: {
					size: { enum: ['small', 'large'], default: 'small' },
					seed: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
				},
			},
			'Params',
		)
		expect(paramsTs).toContain('size: "small" | "large" // default: "small"')
		expect(paramsTs).toContain('seed?: number')
		expect(paramsTs).not.toContain('null')

		const responseTs = jsonSchemaToTs(
			{
				type: 'object',
				required: ['layers', 'description'],
				properties: {
					draft_id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
					layers: {
						type: 'array',
						items: {
							type: 'object',
							format: 'file',
							properties: { url: { type: 'string' } },
						},
					},
					description: { type: ['string', 'null'] },
					last_frame: {
						anyOf: [
							{
								type: 'object',
								format: 'file',
								properties: { url: { type: 'string' } },
							},
							{ type: 'null' },
						],
					},
				},
			},
			'Response',
		)
		expect(responseTs).toBe(
			[
				'type Response = {',
				'  layers: File[]',
				'  description: string | null',
				'  draft_id?: string | null',
				'  last_frame?: File | null',
				'}',
			].join('\n'),
		)
	})

	it('renders const literals, tuples, and merges anyOf object variants', () => {
		const ts = jsonSchemaToTs(
			{
				anyOf: [
					{
						properties: {
							prompt: { type: 'string' },
							aspect_ratio: { const: 'auto' },
							box: {
								type: 'array',
								items: { type: 'number' },
								minItems: 4,
								maxItems: 4,
							},
						},
						required: ['prompt', 'aspect_ratio'],
					},
					{
						properties: { prompt: { type: 'string' } },
						required: ['prompt'],
					},
				],
			},
			'Params',
		)
		expect(ts).toContain('  prompt: string')
		expect(ts).toContain('  aspect_ratio?: "auto"')
		expect(ts).toContain('  box?: [number, number, number, number]')
	})

	it('renders an input with no properties as an empty object', () => {
		expect(jsonSchemaToTs({ type: 'object' }, 'Params')).toBe(
			'type Params = {}',
		)
	})

	it('omits always-refused { not: {} } properties from rendered TypeScript', () => {
		const ts = jsonSchemaToTs(
			{
				type: 'object',
				properties: {
					prompt: { type: 'string' },
					folder_id: { not: {}, errorMessage: 'not allowed' },
				},
			},
			'Params',
		)
		expect(ts).toBe(['type Params = {', '  prompt?: string', '}'].join('\n'))
	})

	it('formats one-sided and exclusive numeric bounds explicitly without dangling tilde', () => {
		const ts = jsonSchemaToTs(
			{
				type: 'object',
				properties: {
					max_only: { type: 'integer', maximum: 14142 },
					min_only: { type: 'number', minimum: 0 },
					exclusive_min: { type: 'number', exclusiveMinimum: 0 },
					exclusive_max: { type: 'number', exclusiveMaximum: 100 },
					open_closed: {
						type: 'integer',
						exclusiveMinimum: 0,
						maximum: 14142,
					},
					closed_open: { type: 'number', minimum: 0, exclusiveMaximum: 1 },
					both_closed: { type: 'integer', minimum: 2, maximum: 10 },
				},
			},
			'Params',
		)
		expect(ts).toContain('max_only?: number // range: <=14142')
		expect(ts).toContain('min_only?: number // range: >=0')
		expect(ts).toContain('exclusive_min?: number // range: >0')
		expect(ts).toContain('exclusive_max?: number // range: <100')
		expect(ts).toContain('open_closed?: number // range: >0, <=14142')
		expect(ts).toContain('closed_open?: number // range: >=0, <1')
		expect(ts).toContain('both_closed?: number // range: 2~10')
		expect(ts).not.toMatch(/range:\s*~|~\s*$/mu)
	})

	it('reconciles generic ImageSize bounds with stricter parent max edge description and x-fal limits', () => {
		const sunburst = jsonSchemaToTs(
			{
				type: 'object',
				properties: {
					image_size: {
						description:
							'Concrete sizes must have both dimensions as multiples of 16, max edge 3840px, aspect ratio <= 3:1.',
						default: 'landscape_4_3',
						anyOf: [
							{
								type: 'object',
								properties: {
									width: {
										type: 'integer',
										description: 'The width of the generated image.',
										default: 512,
										exclusiveMinimum: 0,
										maximum: 14142,
									},
									height: {
										type: 'integer',
										description: 'The height of the generated image.',
										default: 512,
										exclusiveMinimum: 0,
										maximum: 14142,
									},
								},
							},
							{ type: 'string', enum: ['landscape_4_3', 'auto'] },
						],
					},
				},
			},
			'Params',
		)
		expect(sunburst).toContain(
			'width?: number // The width of the generated image., default: 512, range: >0, <=3840',
		)
		expect(sunburst).toContain(
			'height?: number // The height of the generated image., default: 512, range: >0, <=3840',
		)
		expect(sunburst).not.toContain('14142')
		expect(sunburst).not.toContain('~3840')

		const xfal = jsonSchemaToTs(
			{
				type: 'object',
				properties: {
					image_size: {
						description: 'Output size.',
						'x-fal': {
							min_width: 256,
							max_width: 3200,
							min_height: 256,
							max_height: 3200,
						},
						anyOf: [
							{
								type: 'object',
								properties: {
									width: {
										type: 'integer',
										exclusiveMinimum: 0,
										maximum: 14142,
									},
									height: {
										type: 'integer',
										exclusiveMinimum: 0,
										maximum: 14142,
									},
								},
							},
							{ type: 'string', enum: ['auto'] },
						],
					},
				},
			},
			'Params',
		)
		expect(xfal).toContain('width?: number // range: 256~3200')
		expect(xfal).toContain('height?: number // range: 256~3200')
	})
})

describe('renderSpec', () => {
	it('renders copyable generate header with price, Params, and Response', () => {
		const text = renderSpec(
			{
				id: 'fal:fal-ai/recraft/vectorize',
				description: 'Vectorizes a raster image to SVG.',
				task: 'image-to-image',
				status: 'active',
				inputSchema: {
					type: 'object',
					required: ['image_url'],
					properties: {
						enable_safety_checker: { type: 'boolean', default: true },
						image_url: {
							type: 'string',
							format: 'file',
							description: 'Source raster image',
						},
					},
				},
				outputSchema: {
					type: 'object',
					required: ['image'],
					properties: {
						image: {
							type: 'object',
							format: 'file',
							description: 'Vectorized SVG output',
							properties: { url: { type: 'string' } },
						},
					},
				},
			},
			{ price: '$0.01 / image' },
		)
		expect(text).toBe(
			[
				'// fal:fal-ai/recraft/vectorize · image-to-image · $0.01 / image',
				'// Vectorizes a raster image to SVG.',
				'generate("fal:fal-ai/recraft/vectorize", params: Params, { take? }): Promise<Job<Response>>',
				'',
				'type Params = {',
				'  image_url: File | string // Source raster image',
				'  enable_safety_checker?: boolean // default: true',
				'}',
				'',
				'type Response = {',
				'  image: File // Vectorized SVG output',
				'}',
			].join('\n'),
		)
	})

	it('explicitly states Response is unknown when no response schema is published', () => {
		const text = renderSpec({
			id: 'fal:openrouter/router/openai/v1/chat/completions',
			description: 'OpenAI-compatible router.',
			task: 'other',
			status: 'active',
			inputSchema: {
				type: 'object',
				properties: { prompt: { type: 'string' } },
			},
			outputSchema: { type: 'object', additionalProperties: true },
		})
		expect(text).toContain(
			'type Response = unknown // Response schema not published by provider',
		)
	})
})
