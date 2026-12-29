import {
	FLAC,
	Input,
	MATROSKA,
	MP3,
	MP4,
	CustomSource,
	OGG,
	QTFF,
	WAVE,
	WEBM,
} from 'mediabunny'

import type { MediaMeta } from './pricing.ts'

import { imageDimensionsOf } from './media-type.ts'

// Media probing: what a
// stored file's duration, size and frame rate are, read through ranges so the
// caller never holds the whole file. Web APIs only: it runs in the pica Worker
// (R2 `get` with a range) and in a Convex action (bytes already in memory).
//
// A probe never throws: a file it cannot read, a format it does not know or a
// read past its budget answers what was learned so far, usually `{}`, and the
// Asset is ready all the same.

/** Where a file's bytes come from: its length, and `[start, end)` of them. */
export type RangeReader = {
	size: number
	read(start: number, end: number): Promise<Uint8Array>
}

/** The most one probe reads: heads, a trailing `moov`, a duration scan. */
const PROBE_MAX_BYTES = 32 * 1024 * 1024
/** Enough of an image's head for `imageDimensionsOf`. */
const IMAGE_HEAD_BYTES = 256 * 1024
/** Packets sampled to estimate a video's frame rate. */
const FPS_SAMPLE_PACKETS = 120

const FORMATS = [MP4, QTFF, MATROSKA, WEBM, MP3, WAVE, OGG, FLAC]

/** A reader over bytes already in memory. */
export const memoryReader = (bytes: Uint8Array): RangeReader => ({
	size: bytes.byteLength,
	read: async (start, end) => bytes.subarray(start, end),
})

const positive = (n: unknown): n is number =>
	typeof n === 'number' && Number.isFinite(n) && n > 0

const round = (n: number, places: number) => {
	const scale = 10 ** places
	return Math.round(n * scale) / scale
}

/** Duration, size and frame rate of the file `reader` reads, as far as they can be read. */
export async function probeMedia(
	contentType: string,
	reader: RangeReader,
): Promise<MediaMeta> {
	try {
		if (contentType.startsWith('image/')) return await probeImage(reader)
		if (contentType.startsWith('video/') || contentType.startsWith('audio/'))
			return await probeTimed(reader)
	} catch {
		// Unreadable: no facts.
	}
	return {}
}

async function probeImage(reader: RangeReader): Promise<MediaMeta> {
	if (reader.size <= 0) return {}
	const head = await reader.read(0, Math.min(reader.size, IMAGE_HEAD_BYTES))
	return imageDimensionsOf(head) ?? {}
}

async function probeTimed(reader: RangeReader): Promise<MediaMeta> {
	if (reader.size <= 0) return {}
	let budget = PROBE_MAX_BYTES
	const input = new Input({
		formats: FORMATS,
		source: new CustomSource({
			getSize: () => reader.size,
			read: async (start, end) => {
				budget -= end - start
				if (budget < 0) throw new Error('probe read budget exceeded')
				return await reader.read(start, end)
			},
			prefetchProfile: 'network',
		}),
	})
	const meta: { -readonly [K in keyof MediaMeta]: MediaMeta[K] } = {}
	try {
		// Each fact is its own try: a file with a readable header and a broken
		// tail still yields its size.
		const video = await input.getPrimaryVideoTrack().catch(() => null)
		if (video) {
			const width = await video.getDisplayWidth()
			const height = await video.getDisplayHeight()
			if (positive(width) && positive(height)) {
				meta.width = width
				meta.height = height
			}
			const stats = await video
				.computePacketStats(FPS_SAMPLE_PACKETS)
				.catch(() => null)
			if (stats && positive(stats.averagePacketRate))
				meta.fps = round(stats.averagePacketRate, 3)
		}
		const duration =
			(await input.getDurationFromMetadata().catch(() => null)) ??
			(await input.computeDuration().catch(() => null))
		if (positive(duration)) meta.durationSeconds = round(duration, 3)
	} finally {
		input.dispose()
	}
	return meta
}
