import { describe, expect, it } from 'bun:test'

import { extensionOf, isExtensionOf, typeOfUrl } from '../src/media-type.ts'
import { parsePointer, valueAt } from '../src/pointer.ts'
import {
	filesAt,
	fileStemsOf,
	matchDeliveredUrls,
	matchResultUrls,
	replaceAt,
} from '../src/result.ts'

describe('filesAt and replaceAt', () => {
	it('finds every file in deterministic key order', () => {
		const file = (digit: string) => ({ $file: digit.repeat(64) })
		const result = {
			video: { ...file('2'), extra: { codec: 'h264' } },
			audio: { clip: file('0'), note: 'plain' },
			frames: [file('1'), file('2')],
			seed: 3,
		}
		expect(filesAt(result)).toEqual([
			{ pointer: '/audio/clip', file: file('0') },
			{ pointer: '/frames/0', file: file('1') },
			{ pointer: '/frames/1', file: file('2') },
			{ pointer: '/video', file: result.video },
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

describe('matchDeliveredUrls and matchResultUrls', () => {
	it('matches replacement addresses by field position even when $output indices are reordered', () => {
		const draft = {
			data: {
				primary: { $output: 0 },
				layers: [{ image: { $output: 1 }, z: 1 }],
				seed: 7,
			},
			files: [
				{ url: 'https://cdn.example/p?sig=1' },
				{ url: 'https://cdn.example/l?sig=1' },
			],
		}
		const fresh = {
			data: {
				layers: [{ z: 99, image: { $output: 0 } }],
				primary: { $output: 1 },
				seed: 42,
			},
			files: [
				{ url: 'https://cdn.example/l?sig=2' },
				{ url: 'https://cdn.example/p?sig=2' },
			],
		}
		const matched = matchDeliveredUrls(draft, fresh)
		expect(matched).toEqual({
			ok: true,
			urls: new Map([
				[0, 'https://cdn.example/p?sig=2'],
				[1, 'https://cdn.example/l?sig=2'],
			]),
		})
	})

	it('keeps already-ingested sha256 slots untouched while matching URL slots', () => {
		const draft = {
			data: { a: { $output: 0 }, b: { $output: 1 } },
			files: [{ sha256: 'a'.repeat(64) }, { url: 'https://cdn.example/b?1' }],
		}
		const fresh = {
			data: { a: { $output: 0 }, b: { $output: 1 } },
			files: [
				{ bytes: new Uint8Array([1, 2, 3]) },
				{ url: 'https://cdn.example/b?2' },
			],
		}
		expect(matchDeliveredUrls(draft, fresh)).toEqual({
			ok: true,
			urls: new Map([[1, 'https://cdn.example/b?2']]),
		})
	})

	it('ignores harmless non-file field additions, removals, or type changes on re-read', () => {
		const draft = {
			data: {
				out: [{ $output: 0 }, { $output: 1 }],
				seed: 1,
				timings: { s: 1 },
			},
			files: [
				{ url: 'https://cdn.example/0?1' },
				{ url: 'https://cdn.example/1?1' },
			],
		}
		expect(
			matchDeliveredUrls(draft, {
				data: {
					out: [{ $output: 0 }, { $output: 1 }],
					seed: 'one',
					signed_at: 12345,
				},
				files: [
					{ url: 'https://cdn.example/0?2' },
					{ url: 'https://cdn.example/1?2' },
				],
			}),
		).toEqual({
			ok: true,
			urls: new Map([
				[0, 'https://cdn.example/0?2'],
				[1, 'https://cdn.example/1?2'],
			]),
		})
	})

	it('rejects missing files, extra files, moved file places, and missing URLs', () => {
		const draft = {
			data: { out: [{ $output: 0 }, { $output: 1 }], seed: 1 },
			files: [
				{ url: 'https://cdn.example/0?1' },
				{ url: 'https://cdn.example/1?1' },
			],
		}
		// Fewer files
		expect(
			matchDeliveredUrls(draft, {
				data: { out: [{ $output: 0 }], seed: 1 },
				files: [{ url: 'https://cdn.example/0?2' }],
			}).ok,
		).toBe(false)
		// Extra file in array
		expect(
			matchDeliveredUrls(draft, {
				data: {
					out: [{ $output: 0 }, { $output: 1 }, { $output: 2 }],
					seed: 1,
				},
				files: [
					{ url: 'https://cdn.example/0?2' },
					{ url: 'https://cdn.example/1?2' },
					{ url: 'https://cdn.example/2?2' },
				],
			}).ok,
		).toBe(false)
		// Dangling extra file in files array
		expect(
			matchDeliveredUrls(draft, {
				data: { out: [{ $output: 0 }, { $output: 1 }], seed: 1 },
				files: [
					{ url: 'https://cdn.example/0?2' },
					{ url: 'https://cdn.example/1?2' },
					{ url: 'https://cdn.example/extra?2' },
				],
			}).ok,
		).toBe(false)
		// Moved file field name
		expect(
			matchDeliveredUrls(draft, {
				data: { images: [{ $output: 0 }, { $output: 1 }], seed: 1 },
				files: [
					{ url: 'https://cdn.example/0?2' },
					{ url: 'https://cdn.example/1?2' },
				],
			}).ok,
		).toBe(false)
		// Inline bytes instead of URL for URL-backed slot
		expect(
			matchDeliveredUrls(draft, {
				data: { out: [{ $output: 0 }, { $output: 1 }], seed: 1 },
				files: [
					{ bytes: new Uint8Array([1]) },
					{ url: 'https://cdn.example/1?2' },
				],
			}).ok,
		).toBe(false)
	})

	it('matches finished done results by pointer for missing-byte recovery', () => {
		const a = 'a'.repeat(64)
		const b = 'b'.repeat(64)
		const result = {
			out: [
				{ $file: a, extra: { at: 0 } },
				{ $file: b, extra: { at: 1 } },
			],
			seed: 1,
		}
		const matched = matchResultUrls(result, {
			data: { out: [{ $output: 1 }, { $output: 0 }], seed: 1 },
			files: [
				{ url: 'https://cdn.example/b?2' },
				{ url: 'https://cdn.example/a?2' },
			],
		})
		expect(matched).toEqual({
			ok: true,
			urls: new Map([
				[a, 'https://cdn.example/a?2'],
				[b, 'https://cdn.example/b?2'],
			]),
		})
		expect(
			matchResultUrls(result, {
				data: { out: [{ $output: 0 }], seed: 1 },
				files: [{ url: 'https://cdn.example/a?2' }],
			}).ok,
		).toBe(false)
	})
})
