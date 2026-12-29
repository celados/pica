import { describe, expect, it } from 'bun:test'
import { readFile } from 'node:fs/promises'

import { memoryReader, probeMedia, type RangeReader } from '../src/probe.ts'

const fixture = async (name: string) =>
	new Uint8Array(await readFile(new URL(`./fixtures/${name}`, import.meta.url)))

describe('probeMedia', () => {
	it('reads size, frame rate and duration of video, with a trailing moov', async () => {
		const bytes = await fixture('clip.mp4')
		// The fixture's `moov` follows its `mdat`: found by a tail read.
		expect(
			new TextDecoder('latin1').decode(bytes).indexOf('moov'),
		).toBeGreaterThan(new TextDecoder('latin1').decode(bytes).indexOf('mdat'))
		const meta = await probeMedia('video/mp4', memoryReader(bytes))
		expect(meta).toMatchObject({ width: 64, height: 48 })
		expect(meta.durationSeconds).toBeCloseTo(2, 1)
		expect(meta.fps).toBeCloseTo(12, 0)
	})

	it('reads WebM', async () => {
		const meta = await probeMedia(
			'video/webm',
			memoryReader(await fixture('clip.webm')),
		)
		expect(meta).toMatchObject({ width: 64, height: 48 })
		expect(meta.durationSeconds).toBeCloseTo(2, 1)
		expect(meta.fps).toBeCloseTo(12, 0)
	})

	it.each([
		['audio/mpeg', 'tone.mp3', 1.52],
		['audio/wav', 'tone.wav', 1.5],
		['audio/ogg', 'tone.ogg', 1.5],
		['audio/flac', 'tone.flac', 1.5],
		['audio/mp4', 'tone.m4a', 1.5],
	])('reads the duration of %s', async (type, name, seconds) => {
		const meta = await probeMedia(type, memoryReader(await fixture(name)))
		expect(meta.durationSeconds).toBeCloseTo(seconds, 1)
		expect(meta).not.toHaveProperty('width')
		expect(meta).not.toHaveProperty('fps')
	})

	it('reads an image from its head alone', async () => {
		// 1x1 PNG
		const png = Uint8Array.from(
			atob(
				'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==',
			),
			(c) => c.charCodeAt(0),
		)
		expect(await probeMedia('image/png', memoryReader(png))).toEqual({
			width: 1,
			height: 1,
		})
	})

	it('reads a bounded part of a file far larger than it can use', async () => {
		const size = 1024 * 1024 * 1024
		let read = 0
		const huge: RangeReader = {
			size,
			read: async (start, end) => {
				expect(end).toBeLessThanOrEqual(size)
				read += end - start
				return new Uint8Array(end - start)
			},
		}
		await probeMedia('video/mp4', huge)
		await probeMedia('audio/mpeg', huge)
		expect(read).toBeLessThanOrEqual(2 * 32 * 1024 * 1024)
	})

	it('answers no facts for what it cannot read, and never throws', async () => {
		const junk = new Uint8Array(4096).fill(7)
		expect(await probeMedia('video/mp4', memoryReader(junk))).toEqual({})
		expect(
			await probeMedia('audio/mpeg', memoryReader(new Uint8Array())),
		).toEqual({})
		expect(await probeMedia('application/pdf', memoryReader(junk))).toEqual({})
		const failing: RangeReader = {
			size: 100,
			read: async () => {
				throw new Error('R2 unavailable')
			},
		}
		expect(await probeMedia('video/mp4', failing)).toEqual({})
		expect(await probeMedia('image/png', failing)).toEqual({})
	})
})
