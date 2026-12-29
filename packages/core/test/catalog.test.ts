import {
	deriveMedia,
	extractExamples,
	extractFields,
	isExternalPriceQuotable,
	parseCatalogManifest,
	parseCatalogSnapshot,
	sortSnapshot,
	type CatalogSnapshot,
} from '@celados/pica-core/catalog'
import { describe, expect, test } from 'bun:test'

describe('extractFields', () => {
	test('preserves native field names, vendor order, defaults, enums and file markers without exploding File internals', () => {
		const inputSchema = {
			type: 'object',
			required: ['prompt', 'image_url'],
			'x-fal-order-properties': [
				'image_url',
				'prompt',
				'mask_url',
				'output_format',
				'options',
				'loras',
			],
			properties: {
				prompt: {
					type: 'string',
					description: 'The text prompt\nwith newlines.',
				},
				image_url: {
					type: 'string',
					format: 'file',
					description: 'Input image URL.',
				},
				mask_url: {
					anyOf: [{ type: 'string', format: 'file' }, { type: 'null' }],
					description: 'Optional inpainting mask.',
				},
				output_format: {
					type: 'string',
					enum: ['png', 'jpeg', 'webp'],
					default: 'png',
				},
				options: {
					type: 'object',
					properties: {
						seed: { type: 'integer', default: 42 },
					},
				},
				loras: {
					type: 'array',
					items: {
						type: 'object',
						required: ['path'],
						properties: {
							path: { type: 'string' },
							scale: { type: 'number', default: 1 },
						},
					},
				},
			},
		}

		const fields = extractFields(inputSchema, 'params')
		// Required fields come first in x-fal-order-properties order.
		expect(fields.slice(0, 2).map((f) => f.path)).toEqual([
			'image_url',
			'prompt',
		])
		expect(fields.find((f) => f.path === 'prompt')).toMatchObject({
			dir: 'params',
			type: 'string',
			required: true,
			isFile: false,
			description: 'The text prompt with newlines.',
		})
		expect(fields.find((f) => f.path === 'mask_url')).toMatchObject({
			dir: 'params',
			type: 'File | string',
			required: false,
			isFile: true,
		})
		expect(fields.find((f) => f.path === 'output_format')).toMatchObject({
			defaultValue: '"png"',
			enumValues: '["png","jpeg","webp"]',
		})
		expect(fields.find((f) => f.path === 'options.seed')).toMatchObject({
			type: 'number',
			defaultValue: '42',
		})
		expect(fields.find((f) => f.path === 'loras[].path')).toMatchObject({
			type: 'string',
			required: true,
		})

		const outputSchema = {
			type: 'object',
			required: ['images'],
			properties: {
				images: {
					type: 'array',
					items: {
						type: 'object',
						format: 'file',
						properties: {
							url: { type: 'string' },
							width: { type: 'integer' },
						},
					},
				},
				description: {
					anyOf: [{ type: 'string' }, { type: 'null' }],
				},
			},
		}
		const responseFields = extractFields(outputSchema, 'response')
		expect(responseFields.map((f) => f.path)).toEqual(['images', 'description'])
		expect(responseFields[0]).toMatchObject({
			dir: 'response',
			type: 'File[]',
			isFile: true,
			required: true,
		})
		expect(responseFields[1]).toMatchObject({
			dir: 'response',
			type: 'string | null',
			isFile: false,
		})
	})

	test('skips { not: {} } refused properties', () => {
		const fields = extractFields(
			{
				type: 'object',
				properties: {
					prompt: { type: 'string' },
					use_unlim: { not: {}, errorMessage: 'account option' },
					folder_id: { not: {} },
				},
			},
			'params',
		)
		expect(fields.map((f) => f.path)).toEqual(['prompt'])
	})
})

describe('extractExamples', () => {
	test('extracts property examples and requestBody examples deterministically', () => {
		const inputSchema = {
			type: 'object',
			properties: {
				prompt: {
					type: 'string',
					examples: ['a red bicycle in rain', 'a red bicycle in rain'],
				},
				image_urls: {
					type: 'array',
					examples: [['https://example.com/a.png']],
				},
			},
		}
		const examples = extractExamples(inputSchema, [
			{ prompt: 'full body example', seed: 7 },
		])
		expect(examples).toEqual([
			{
				field: '*',
				prompt: 'full body example',
				value: '{"prompt":"full body example","seed":7}',
			},
			{
				field: 'image_urls',
				prompt: null,
				value: '["https://example.com/a.png"]',
			},
			{
				field: 'prompt',
				prompt: 'a red bicycle in rain',
				value: 'a red bicycle in rain',
			},
		])
	})
})

describe('deriveMedia', () => {
	test('combines task, raw category and file fields into canonical sorted takes/makes', () => {
		const fields = extractFields(
			{
				type: 'object',
				properties: {
					prompt: { type: 'string' },
					image_url: { type: 'string', format: 'file' },
					mask_url: { type: 'string', format: 'file' },
					pdf_url: { type: 'string', format: 'file' },
				},
			},
			'params',
		)
		const outFields = extractFields(
			{
				type: 'object',
				properties: {
					video: { type: 'object', format: 'file' },
				},
			},
			'response',
		)
		expect(
			deriveMedia({
				task: 'image-to-video',
				category: 'image-to-video',
				fields: [...fields, ...outFields],
			}),
		).toEqual({
			takes: ['text', 'image', 'document'],
			makes: ['video'],
		})

		// Un-normalized category like video-to-audio still populates takes/makes.
		expect(
			deriveMedia({
				task: 'other',
				category: 'video-to-audio',
				fields: [],
			}),
		).toEqual({
			takes: ['video'],
			makes: ['audio'],
		})
	})
})

describe('isExternalPriceQuotable', () => {
	test('matches pricing meter rules against input fields', () => {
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

describe('sortSnapshot', () => {
	test('sorts models by ASCII id and tags alphabetically', () => {
		const raw: CatalogSnapshot = {
			version: 1,
			generatedAt: '2026-12-30T00:00:00.000Z',
			models: [
				{
					id: 'hf:b',
					provider: 'hf',
					name: 'B',
					description: 'B',
					task: 'text-to-image',
					category: 'text-to-image',
					takes: ['image', 'text'],
					makes: ['image'],
					unitPrice: 0.02,
					unit: 'image',
					defaultCredits: null,
					quotable: true,
					popularityRank: 2,
					releasedAt: null,
					updatedAt: null,
					tags: ['Zebra', 'alpha', 'alpha'],
					family: null,
					kind: 'inference',
					license: null,
					fields: [],
					examples: [],
				},
				{
					id: 'fal:a',
					provider: 'fal',
					name: 'A',
					description: 'A',
					task: 'text-to-image',
					category: 'text-to-image',
					takes: ['text'],
					makes: ['image'],
					unitPrice: 0.01,
					unit: 'image',
					defaultCredits: null,
					quotable: true,
					popularityRank: 1,
					releasedAt: null,
					updatedAt: null,
					tags: [],
					family: null,
					kind: 'inference',
					license: null,
					fields: [],
					examples: [],
				},
			],
		}
		const sorted = sortSnapshot(raw)
		expect(sorted.models.map((m) => m.id)).toEqual(['fal:a', 'hf:b'])
		expect(sorted.models[1]!.takes).toEqual(['text', 'image'])
		expect(sorted.models[1]!.tags).toEqual(['alpha', 'zebra'])
	})
})

describe('catalog boundary parsers', () => {
	test('parseCatalogManifest accepts valid v1 manifest, ignores unknown fields, and refuses damaged or wrong format', () => {
		const valid = parseCatalogManifest({
			format: 1,
			sha256: 'a'.repeat(64),
			size: 12345,
			generatedAt: '2026-12-30T00:00:00.000Z',
			url: 'https://static.celados.com/pica/catalog/v1/aaa.json.zst',
			models: { fal: 1476, hf: 201 },
			futureOptionalField: { ignored: true },
		})
		expect(valid).toEqual({
			format: 1,
			sha256: 'a'.repeat(64),
			size: 12345,
			generatedAt: '2026-12-30T00:00:00.000Z',
			url: 'https://static.celados.com/pica/catalog/v1/aaa.json.zst',
			models: { fal: 1476, hf: 201 },
		})

		expect(() =>
			parseCatalogManifest({
				format: 2,
				sha256: 'a'.repeat(64),
				size: 10,
				generatedAt: '2026-12-30T00:00:00.000Z',
				url: 'https://static.celados.com/pica/catalog/v2/x.json.zst',
				models: {},
			}),
		).toThrow(/format/iu)

		expect(() =>
			parseCatalogManifest({
				format: 1,
				sha256: 'not-hex',
				size: 10,
				generatedAt: '2026-12-30T00:00:00.000Z',
				url: 'https://example.invalid/x.zst',
				models: {},
			}),
		).toThrow(/sha256/iu)

		expect(() => parseCatalogManifest(null)).toThrow(/object/iu)
	})

	test('parseCatalogSnapshot validates schema, ignores unknown fields, and refuses malformed payloads', () => {
		const parsed = parseCatalogSnapshot({
			version: 1,
			generatedAt: '2026-12-30T00:00:00.000Z',
			extraRootField: 'ok',
			models: [
				{
					id: 'fal:acme/draw',
					provider: 'fal',
					name: 'Acme Draw',
					description: 'Draw images.',
					task: 'text-to-image',
					category: 'text-to-image',
					takes: ['text', 'future-media'],
					makes: ['image'],
					unitPrice: 0.01,
					unit: 'image',
					defaultCredits: null,
					quotable: true,
					popularityRank: 1,
					releasedAt: null,
					updatedAt: null,
					tags: ['fast'],
					family: null,
					kind: 'inference',
					license: null,
					fields: [],
					examples: [],
					inputSchema: { type: 'object', properties: {} },
					outputSchema: null,
					futureModelField: 42,
				},
			],
		})
		expect(parsed.models).toHaveLength(1)
		expect(parsed.models[0]!.takes).toEqual(['text'])
		expect(parsed.models[0]!.inputSchema).toEqual({
			type: 'object',
			properties: {},
		})

		expect(() =>
			parseCatalogSnapshot({
				version: 2,
				generatedAt: '2026-12-30T00:00:00.000Z',
				models: [],
			}),
		).toThrow(/version/iu)

		expect(() =>
			parseCatalogSnapshot({
				version: 1,
				generatedAt: '2026-12-30T00:00:00.000Z',
				models: [{ id: 'fal:bad', inputSchema: 'not-an-object' }],
			}),
		).toThrow()
	})
})
