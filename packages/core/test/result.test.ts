import { describe, expect, it } from 'bun:test'

import { extensionOf, isExtensionOf, typeOfUrl } from '../src/media-type.ts'
import { parsePointer, valueAt } from '../src/pointer.ts'
import { fileStemsOf, mediaOf, outputsOf, replaceAt } from '../src/result.ts'

describe('mediaOf and outputsOf', () => {
	const layerSchema = {
		type: 'object',
		required: ['base', 'layers'],
		properties: {
			base: { type: 'string', format: 'file' },
			layers: {
				type: 'array',
				items: {
					type: 'object',
					required: ['image', 'z_index'],
					properties: {
						image: { type: 'object', format: 'file' },
						z_index: { type: 'integer' },
					},
				},
			},
		},
	}

	it('orders schema-matched files by schema declaration order', () => {
		const result = {
			layers: [
				{ image: { $output: 1 }, z_index: 1 },
				{ image: { $output: 2 }, z_index: 2 },
			],
			base: { $output: 0 },
		}
		expect(mediaOf(result, { schema: layerSchema })).toEqual([
			{ pointer: '/base', value: { $output: 0 } },
			{ pointer: '/layers/0/image', value: { $output: 1 } },
			{ pointer: '/layers/1/image', value: { $output: 2 } },
		])
	})

	it('finds every { $output: n } in deterministic key order', () => {
		const result = {
			video: { $output: 2 },
			audio: { clip: { $output: 0 }, note: 'plain' },
			frames: [{ $output: 1 }, { $output: 2 }],
			seed: 3,
		}
		expect(outputsOf(result)).toEqual([
			{ pointer: '/audio/clip', index: 0 },
			{ pointer: '/frames/0', index: 1 },
			{ pointer: '/frames/1', index: 2 },
			{ pointer: '/video', index: 2 },
		])
	})

	it('rewrites values at the given pointers and copies the rest', () => {
		const draft = {
			base: { $output: 0 },
			layers: [{ image: { $output: 1 }, z_index: 1 }],
		}
		const result = replaceAt(
			draft,
			new Map<string, unknown>([
				['/base', 'base.png'],
				['/layers/0/image', 'layers-0-image.png'],
			]),
		)
		expect(result).toEqual({
			base: 'base.png',
			layers: [{ image: 'layers-0-image.png', z_index: 1 }],
		})
		expect(draft.base).toEqual({ $output: 0 })
	})
})

describe('pointers', () => {
	it('reads own values only and refuses segments that reach the prototype', () => {
		const doc = { a: [{ 'b/c': 1 }], d: {} }
		expect(valueAt(doc, '/a/0/b~1c')).toEqual({ found: true, value: 1 })
		expect(valueAt(doc, '/a/1')).toEqual({ found: false })
		expect(valueAt(doc, '/a/01')).toEqual({ found: false })
		expect(valueAt(doc, '/d/toString')).toEqual({ found: false })
		expect(valueAt(doc, '/d/constructor')).toEqual({ found: false })
		expect(parsePointer('/__proto__/x')).toBeNull()
		expect(parsePointer('a')).toBeNull()
	})
})

describe('fileStemsOf', () => {
	it('names files by pointer, never as a path, result.json or a collision', () => {
		const long = `/${'x'.repeat(150)}`
		const stems = fileStemsOf([
			'/images/0',
			'/layers/2/image',
			'/result',
			'/../etc',
			'/a.b',
			'/a_b',
			long,
			'',
		])
		expect(stems.get('/images/0')).toBe('images-0')
		expect(stems.get('/layers/2/image')).toBe('layers-2-image')
		expect(stems.get('/result')).toBe('result_')
		expect(stems.get('/../etc')).toBe('__-etc')
		expect(stems.get('/a.b')).toMatch(/^a_b-[0-9a-f]{8}$/u)
		expect(stems.get('/a_b')).toMatch(/^a_b-[0-9a-f]{8}$/u)
		expect(stems.get('/a.b')).not.toBe(stems.get('/a_b'))
		expect(stems.get(long)).toHaveLength(100)
		expect(stems.get('')).toBe('output')
	})
})

describe('extensions', () => {
	it('supports SVG and common media types without rejecting non-web assets', () => {
		expect(extensionOf('image/jpeg')).toBe('.jpg')
		expect(extensionOf('image/svg+xml')).toBe('.svg')
		expect(extensionOf('audio/x-wav')).toBe('.wav')
		expect(extensionOf('text/html')).toBeNull()
		expect(isExtensionOf('.JPEG', 'image/jpeg')).toBe(true)
		expect(isExtensionOf('.svg', 'image/svg+xml')).toBe(true)
		expect(isExtensionOf('.webm', 'audio/webm')).toBe(true)
		expect(isExtensionOf('.jpg', 'image/png')).toBe(false)
		for (const extension of [
			'.png',
			'.jpg',
			'.jpeg',
			'.webp',
			'.gif',
			'.avif',
			'.svg',
			'.mp4',
			'.mov',
			'.webm',
			'.mp3',
			'.wav',
			'.ogg',
			'.m4a',
			'.flac',
			'.weba',
			'.glb',
			'.pdf',
			'.vtt',
			'.srt',
		])
			expect(
				isExtensionOf(extension, typeOfUrl(`https://x.test/a${extension}`)),
				extension,
			).toBe(true)
	})
})
