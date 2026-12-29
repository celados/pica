import { describe, expect, it } from 'bun:test'

import { findModel, outputSchemaOf, validateOutput } from '../src/catalog.ts'
import { extensionOf, isExtensionOf, typeOfUrl } from '../src/media-type.ts'
import { parsePointer, valueAt } from '../src/pointer.ts'
import { fileStemsOf, mediaOf, outputsOf, replaceAt } from '../src/result.ts'

const SEEDREAM = findModel('pica/bytedance/seedream-5.5')!
const LAYERIZE = outputSchemaOf(SEEDREAM, {
	mode: 'layerize',
	images: ['https://example.com/a.png'],
})
const FAL = 'https://v3b.fal.media/files'

const box = { absolute: [0, 0, 10, 10], normalized: [0, 0, 10, 10] }
const layer = (image: string, zIndex: number) => ({
	image,
	zIndex,
	boundingBox: box,
	name: null,
	description: null,
	textRecognition: null,
})

describe('validateOutput', () => {
	it('takes a draft only with public https media and a result only with assets://', () => {
		const schema = outputSchemaOf(SEEDREAM, { prompt: 'x' })
		const cases: [unknown, 'draft' | 'result', string[]][] = [
			[{ images: [`${FAL}/a.png`] }, 'draft', []],
			[
				{ images: ['assets://asset_x'] },
				'draft',
				['images.0: must be a public https:// URL'],
			],
			[
				{ images: ['https://169.254.169.254/a.png'] },
				'draft',
				['images.0: must be a public https:// URL'],
			],
			[{ images: ['assets://asset_x'] }, 'result', []],
			[
				{ images: [`${FAL}/a.png`] },
				'result',
				['images.0: must be an assets://<key>'],
			],
			[{ images: [] }, 'draft', ['images: must have at least 1 items']],
		]
		for (const [doc, phase, messages] of cases)
			expect(
				validateOutput(schema, doc, phase).map(
					(issue) => `${issue.path}: ${issue.message}`,
				),
			).toEqual(messages)
	})

	it('holds a layerize result to its shape: null only where nullable, four-number boxes, no stray or prototype keys', () => {
		const valid = { base: `${FAL}/b.png`, layers: [layer(`${FAL}/l.png`, 1)] }
		expect(validateOutput(LAYERIZE, valid, 'draft')).toEqual([])
		const broken: [unknown, string][] = [
			[
				{
					...valid,
					layers: [{ ...layer(`${FAL}/l.png`, 1), boundingBox: null }],
				},
				'layers.0.boundingBox: must be an object',
			],
			[
				{
					...valid,
					layers: [
						{
							...layer(`${FAL}/l.png`, 1),
							boundingBox: { ...box, absolute: [0, 0, 10] },
						},
					],
				},
				'layers.0.boundingBox.absolute: must have exactly 4 items',
			],
			[
				{ ...valid, layers: [{ ...layer(`${FAL}/l.png`, 1), name: 7 }] },
				'layers.0.name: matches none of the allowed forms',
			],
			[
				{ ...valid, layers: [layer(`${FAL}/l.png`, 0)] },
				'layers.0.zIndex: must be from 1 to ∞',
			],
			[{ layers: [] }, 'base: is required'],
			[
				JSON.parse(`{"base":"${FAL}/b.png","layers":[],"constructor":1}`),
				"constructor: is not a field of this model's output",
			],
		]
		for (const [doc, message] of broken)
			expect(
				validateOutput(LAYERIZE, doc, 'draft').map(
					(issue) => `${issue.path}: ${issue.message}`,
				),
			).toEqual([message])
	})

	it('takes exactly one branch of the static Seedream oneOf', () => {
		const images = { images: [`${FAL}/a.png`] }
		const layered = { base: `${FAL}/b.png`, layers: [] }
		expect(validateOutput(SEEDREAM.outputSchema, images, 'draft')).toEqual([])
		expect(validateOutput(SEEDREAM.outputSchema, layered, 'draft')).toEqual([])
		expect(
			validateOutput(SEEDREAM.outputSchema, { ...images, ...layered }, 'draft'),
		).toEqual([{ path: '', message: 'matches none of the allowed forms' }])
		expect(
			validateOutput({ oneOf: [{ type: 'string' }, {}] }, 'x', 'draft'),
		).toEqual([
			{ path: '', message: 'matches more than one of the allowed forms' },
		])
	})
})

describe('mediaOf and outputsOf', () => {
	it('orders a curated result by schema declaration, whatever the key order', () => {
		const result = {
			layers: [layer('assets://l1', 1), layer('assets://l2', 2)],
			base: 'assets://b',
		}
		expect(mediaOf(result, { schema: LAYERIZE, phase: 'result' })).toEqual([
			{ pointer: '/base', value: 'assets://b' },
			{ pointer: '/layers/0/image', value: 'assets://l1' },
			{ pointer: '/layers/1/image', value: 'assets://l2' },
		])
		expect(outputsOf(result, LAYERIZE)).toEqual(['b', 'l1', 'l2'])
	})

	it('orders an external result by key, and counts the same Asset at each place it appears', () => {
		const result = {
			video: 'assets://v',
			audio: { url: 'assets://a', note: 'https://example.com/x' },
			frames: ['assets://f0', 'assets://v'],
			seed: 3,
		}
		expect(outputsOf(result)).toEqual(['a', 'f0', 'v', 'v'])
	})

	it('rewrites the strings at the given pointers and copies the rest', () => {
		const draft = { base: `${FAL}/b.png`, layers: [layer(`${FAL}/b.png`, 1)] }
		const result = replaceAt(
			draft,
			new Map([
				['/base', 'assets://b'],
				['/layers/0/image', 'assets://b'],
			]),
		)
		expect(result).toEqual({
			base: 'assets://b',
			layers: [layer('assets://b', 1)],
		})
		expect(draft.base).toBe(`${FAL}/b.png`)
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
	it('names files by pointer, never as a path, result.yaml or a collision', () => {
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
	it('accepts every MIME-equivalent extension and refuses the rest', () => {
		expect(extensionOf('image/jpeg')).toBe('.jpg')
		expect(extensionOf('audio/x-wav')).toBe('.wav')
		expect(extensionOf('text/html')).toBeNull()
		expect(isExtensionOf('.JPEG', 'image/jpeg')).toBe(true)
		expect(isExtensionOf('.webm', 'audio/webm')).toBe(true)
		expect(isExtensionOf('.jpg', 'image/png')).toBe(false)
		// Every extension a URL implies a type from is an extension of that type.
		for (const extension of [
			'.png',
			'.jpg',
			'.jpeg',
			'.webp',
			'.gif',
			'.avif',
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
		])
			expect(
				isExtensionOf(extension, typeOfUrl(`https://x.test/a${extension}`)),
				extension,
			).toBe(true)
	})
})
