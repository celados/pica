import { describe, expect, it } from 'bun:test'

import { isFileRef } from '../src/file.ts'
import { closestName, isOutputRef, validateSchema } from '../src/schema.ts'

describe('validateSchema', () => {
	const schema = {
		type: 'object',
		required: ['prompt', 'image_url'],
		properties: {
			prompt: { type: 'string', minLength: 1 },
			image_url: { type: 'string', format: 'file' },
			num_images: { type: 'integer', minimum: 1, maximum: 4 },
			mode: { enum: ['fast', 'quality'] },
			tag: { const: 'v2' },
			note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
			box: {
				type: 'array',
				items: { type: 'number' },
				minItems: 4,
				maxItems: 4,
			},
		},
	}

	it('accepts valid native inputs with both string URLs and { $file } references', () => {
		expect(
			validateSchema(
				schema,
				{
					prompt: 'a cat',
					image_url: { $file: 'a'.repeat(64) },
					num_images: 2,
					mode: 'fast',
					tag: 'v2',
					note: null,
					box: [0, 0, 10, 10],
				},
				{ rejectUnknown: true },
			),
		).toEqual([])
		expect(
			validateSchema(schema, {
				prompt: 'a cat',
				image_url: 'https://example.com/cat.png',
			}),
		).toEqual([])
	})

	it('reports missing required fields, type mismatches, and suggests closest field names', () => {
		const issues = validateSchema(
			schema,
			{
				prompt: '',
				image_url: 42,
				num_image: 2,
				tag: 'v1',
				box: [1, 2, 3],
			},
			{ rejectUnknown: true },
		)
		expect(issues).toEqual([
			{ path: 'prompt', message: 'must be at least 1 characters' },
			{ path: 'image_url', message: 'must be a File or string' },
			{
				path: 'num_image',
				message: 'is not a known field (did you mean "num_images"?)',
			},
			{ path: 'tag', message: 'must be "v2"' },
			{ path: 'box', message: 'must have exactly 4 items' },
		])
	})

	it('rejects prototype keys when unknown properties are forbidden', () => {
		const doc = JSON.parse(
			'{"prompt":"ok","image_url":"https://x.test/a.png","constructor":1}',
		)
		const issues = validateSchema(schema, doc, { rejectUnknown: true })
		expect(issues).toEqual([
			{ path: 'constructor', message: 'is not a known field' },
		])
	})

	it('supports oneOf exclusivity and type arrays', () => {
		expect(validateSchema({ oneOf: [{ type: 'string' }, {}] }, 'x')).toEqual([
			{ path: '', message: 'matches more than one of the allowed forms' },
		])
		expect(validateSchema({ type: ['string', 'null'] }, null)).toEqual([])
		expect(validateSchema({ type: ['string', 'null'] }, 123)).toEqual([
			{ path: '', message: 'must be one of string, null' },
		])
	})

	it('knows the fields of the whole object inside a part that names only some', () => {
		// How fal describes the inputs of its Nano Banana edit models.
		const edit = {
			type: 'object',
			required: ['prompt'],
			properties: {
				prompt: { type: 'string' },
				image_urls: { type: 'array', items: { type: 'string' } },
				video_url: { type: 'string' },
			},
			anyOf: [
				{
					required: ['image_urls'],
					properties: { image_urls: { minItems: 1 } },
				},
				{
					required: ['video_url'],
					properties: { video_url: { minLength: 1 } },
				},
			],
		}
		const check = (value: unknown) =>
			validateSchema(edit, value, { rejectUnknown: true })
		expect(check({ prompt: 'x', image_urls: ['a'] })).toEqual([])
		expect(check({ prompt: 'x' })).toEqual([
			{ path: '', message: 'needs image_urls or video_url' },
		])
		expect(check({ prompt: 'x', image_urls: ['a'], imge: 1 })).toMatchObject([
			{ path: 'imge' },
		])

		const composed = {
			allOf: [
				{ type: 'object', properties: { a: { type: 'string' } } },
				{ type: 'object', properties: { b: { type: 'string' } } },
			],
		}
		expect(
			validateSchema(composed, { a: 'x', b: 'y' }, { rejectUnknown: true }),
		).toEqual([])
		expect(
			validateSchema(composed, { a: 'x', c: 'y' }, { rejectUnknown: true }),
		).not.toEqual([])
	})

	it('says why no alternative fits', () => {
		const size = {
			anyOf: [
				{ type: 'string', enum: ['square', 'wide'] },
				{
					type: 'object',
					properties: {
						width: { type: 'integer' },
						height: { type: 'integer' },
					},
				},
			],
		}
		expect(validateSchema(size, 'tall')).toEqual([
			{
				path: '',
				message: 'must be one of "square", "wide", or must be an object',
			},
		])
		expect(validateSchema(size, { width: 'x', height: 2 })).toEqual([
			{ path: 'width', message: 'must be a number' },
		])
	})

	it('enforces not schemas and custom errorMessage', () => {
		const restricted = {
			type: 'object',
			properties: {
				count: {
					const: 1,
					errorMessage: 'must be 1; use take for multiple draws',
				},
				folder_id: {
					not: {},
					errorMessage: 'is managed by account settings',
				},
			},
		}
		expect(validateSchema(restricted, { count: 1 })).toEqual([])
		expect(validateSchema(restricted, { count: 3, folder_id: 'f-1' })).toEqual([
			{ path: 'count', message: 'must be 1; use take for multiple draws' },
			{ path: 'folder_id', message: 'is managed by account settings' },
		])
	})
})

describe('ref guards and closestName', () => {
	it('recognizes $file and $output placeholders strictly', () => {
		const validHash = 'a'.repeat(64)
		expect(isFileRef({ $file: validHash })).toBe(true)
		expect(isFileRef({ $file: 'not-a-sha256' })).toBe(false)
		expect(isFileRef({ $file: '' })).toBe(false)
		expect(isOutputRef({ $output: 0 })).toBe(true)
		expect(isOutputRef({ $output: -1 })).toBe(false)
		expect(isOutputRef({ $output: 1.5 })).toBe(false)
	})

	it('finds close spelling mistakes and returns null for unrelated names', () => {
		const fields = ['image_url', 'num_images', 'aspect_ratio']
		expect(closestName('imag_url', fields)).toBe('image_url')
		expect(closestName('completely_unrelated_xyz', fields)).toBeNull()
	})
})
