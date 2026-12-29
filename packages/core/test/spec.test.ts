import { describe, expect, it } from 'bun:test'

import { findModel, specOf } from '../src/catalog.ts'
import { jsonSchemaToTs, renderSpec } from '../src/spec.ts'

describe('jsonSchemaToTs', () => {
	it('writes required fields bare and optional ones with ?, with ranges as comments', () => {
		const ts = jsonSchemaToTs({
			type: 'object',
			required: ['prompt'],
			properties: {
				prompt: { type: 'string' },
				duration: { type: 'integer', minimum: 2, maximum: 10 },
				images: { type: 'array', items: { type: 'string' } },
			},
		})
		expect(ts).toBe(
			[
				'type Input = {',
				'  prompt: string',
				'  duration?: number // range: 2~10',
				'  images?: string[]',
				'}',
			].join('\n'),
		)
	})

	it('writes an enum as its literal values, and anyOf as a union without null', () => {
		const ts = jsonSchemaToTs({
			type: 'object',
			required: ['size'],
			properties: {
				size: { enum: ['small', 'large'], default: 'small' },
				seed: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
			},
		})
		expect(ts).toContain('size: "small" | "large" // default: "small"')
		expect(ts).toContain('seed?: number')
	})

	it('merges anyOf object variants, keeping only the fields every variant requires', () => {
		const ts = jsonSchemaToTs({
			anyOf: [
				{
					properties: { prompt: { type: 'string' }, image: { type: 'string' } },
					required: ['prompt', 'image'],
				},
				{ properties: { prompt: { type: 'string' } }, required: ['prompt'] },
			],
		})
		expect(ts).toContain('  prompt: string')
		expect(ts).toContain('  image?: string')
	})

	it('renders an input with no properties as an empty object', () => {
		expect(jsonSchemaToTs({ type: 'object' })).toBe('type Input = {}')
	})

	it('writes a result union per mode, nested objects, tuples and nullable fields under its own name', () => {
		const seedream = specOf(findModel('pica/bytedance/seedream-5.5')!)
		const ts = jsonSchemaToTs(seedream.outputSchema!, 'Output')
		expect(ts.split('\n').slice(0, 8)).toEqual([
			'type Output =',
			'  | {',
			'    images: string[]',
			'  }',
			'  | {',
			'    base: string // assets://<key>: the base image',
			'    layers: {',
			'      image: string // assets://<key>',
		])
		expect(ts).toContain('      zIndex: number // range: 1~')
		expect(ts).toContain(
			'        absolute: [number, number, number, number] // [left, top, right, bottom] pixels of the base image',
		)
		expect(ts).toContain('      name: string | null')
		expect(ts).toContain('    }[] // The layers above the base, in z-order')
	})
})

describe('renderSpec', () => {
	it('is the id, the task and status, the description, then the input as a code block', () => {
		const text = renderSpec({
			id: 'pica/tencent/hunyuan-3d',
			description: 'A single image to a textured 3D model.',
			task: 'image-to-3d',
			status: 'deprecated',
			tier: 'curated',
			inputSchema: {
				type: 'object',
				required: ['prompt'],
				properties: { prompt: { type: 'string' } },
			},
		})
		expect(text).toBe(
			[
				'## pica/tencent/hunyuan-3d',
				'image-to-3d · deprecated',
				'',
				'A single image to a textured 3D model.',
				'',
				'```ts',
				'type Input = {',
				'  prompt: string',
				'}',
				'```',
			].join('\n'),
		)
	})
})
