import type { Model } from '@celados/pica-core/types'

import { describe, expect, test } from 'bun:test'

import { buildPlaceholders } from '../src/script/placeholder.ts'

const fileSchema = {
	type: 'object',
	format: 'file',
	properties: { url: { type: 'string' }, file_name: { type: 'string' } },
}

const makeModel = (
	inputSchema: Record<string, unknown>,
	outputSchema?: Record<string, unknown>,
): Model => ({
	id: 'fal:test/model',
	description: 'test',
	task: 'text-to-image',
	status: 'active',
	inputSchema,
	...(outputSchema ? { outputSchema } : {}),
})

const counter = () => {
	let n = 0
	return () => `ph_${++n}`
}

describe('buildPlaceholders', () => {
	test('sizes file arrays from params first, then input defaults', () => {
		const model = makeModel(
			{
				type: 'object',
				properties: {
					prompt: { type: 'string' },
					num_images: { type: 'integer', default: 2 },
				},
			},
			{
				type: 'object',
				properties: {
					images: { type: 'array', items: fileSchema },
					seed: { type: 'integer' },
				},
			},
		)

		const fromDefault = buildPlaceholders(model, { prompt: 'x' }, counter())
		expect(fromDefault.result).toMatchObject({
			kind: 'object',
			props: {
				images: { kind: 'array', items: [{ kind: 'file' }, { kind: 'file' }] },
				seed: { kind: 'trap', path: 'result.seed' },
			},
		})
		expect(fromDefault.assets).toMatchObject({
			kind: 'array',
			items: [{ kind: 'file' }, { kind: 'file' }],
		})

		const fromParam = buildPlaceholders(
			model,
			{ prompt: 'x', num_images: 3 },
			counter(),
		)
		expect(fromParam.placeholderIds).toHaveLength(3)
	})

	test('treats max_images and uncounted arrays as unknown-length arrays', () => {
		const model = makeModel(
			{
				type: 'object',
				properties: {
					prompt: { type: 'string' },
					max_images: { type: 'integer', default: 6 },
				},
			},
			{
				type: 'object',
				properties: {
					images: { type: 'array', items: fileSchema },
				},
			},
		)

		const built = buildPlaceholders(
			model,
			{ prompt: 'x', max_images: 4 },
			counter(),
		)
		expect(built.result).toMatchObject({
			kind: 'object',
			props: {
				images: {
					kind: 'unknown-array',
					path: 'result.images',
					guaranteed: [{ kind: 'file', path: 'result.images[0]' }],
				},
			},
		})
		expect(built.assets).toMatchObject({ kind: 'unknown-array' })
	})

	test('unwraps nullable files and traps non-file nested objects and arrays', () => {
		const model = makeModel(
			{ type: 'object', properties: { prompt: { type: 'string' } } },
			{
				type: 'object',
				properties: {
					video: fileSchema,
					last_frame: { anyOf: [fileSchema, { type: 'null' }] },
					description: { anyOf: [{ type: 'string' }, { type: 'null' }] },
					usage: {
						type: 'object',
						properties: { cost: { type: 'number' } },
					},
					tags: { type: 'array', items: { type: 'string' } },
				},
			},
		)

		const built = buildPlaceholders(model, { prompt: 'x' }, counter())
		expect(built.result).toMatchObject({
			kind: 'object',
			props: {
				video: { kind: 'file', path: 'result.video' },
				last_frame: { kind: 'file', path: 'result.last_frame' },
				description: { kind: 'trap', path: 'result.description' },
				usage: { kind: 'trap', path: 'result.usage' },
				tags: { kind: 'trap', path: 'result.tags' },
			},
		})
	})

	test('traps result and assets when outputSchema is missing or opaque', () => {
		const missing = buildPlaceholders(
			makeModel({ type: 'object', properties: {} }),
			{},
			counter(),
		)
		expect(missing.result).toEqual({ kind: 'trap', path: 'result' })
		expect(missing.assets).toEqual({ kind: 'trap', path: 'assets' })

		const opaque = buildPlaceholders(
			makeModel(
				{ type: 'object', properties: {} },
				{ type: 'object', additionalProperties: true },
			),
			{},
			counter(),
		)
		expect(opaque.result).toEqual({ kind: 'trap', path: 'result' })
		expect(opaque.assets).toEqual({ kind: 'trap', path: 'assets' })
	})
})
