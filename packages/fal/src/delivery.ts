import type { Delivered, OutputFile } from '@celados/pica-core/provider'

import { isRecord } from '@celados/pica-core/pointer'
import { isSafePublicHttpsUrl } from '@celados/pica-core/public-url'

// Which parts of a fal result are files.

const MAX_MEDIA_WALK_DEPTH = 12

/** fal's convention for a field that holds an address. */
export const URL_FIELD_NAME = /(?:^|_)(?:url|urls)$/iu

/** fal's keys that name media in a result: any `{ url }` under them is a file. */
const KNOWN_MEDIA_KEYS: ReadonlySet<string> = new Set([
	'images',
	'image',
	'videos',
	'video',
	'audios',
	'audio',
	'audio_file',
	'audio_files',
	'files',
	'file',
	'output',
	'outputs',
	'layers',
	'last_frame',
	'mask',
	'masks',
	'mesh',
	'model_mesh',
	'texture',
	'thumbnail',
])

const isFalMedia = (url: string) =>
	/^https:\/\/(?:[\w-]+\.)*fal\.media\//u.test(url)

/** The fields of fal's own `File`, `Image`, `VideoFile` and `AudioFile`. */
const FILE_KEYS: ReadonlySet<string> = new Set([
	'url',
	'content_type',
	'file_name',
	'file_size',
	'file_data',
	'width',
	'height',
	'fps',
	'duration',
	'num_frames',
	'channels',
	'sample_rate',
	'bitrate',
])

/** Extensions that clearly name web pages rather than downloadable artifacts. */
const WEBPAGE_EXTENSIONS: ReadonlySet<string> = new Set([
	'.html',
	'.htm',
	'.php',
	'.asp',
	'.aspx',
	'.jsp',
])

const FILE_EXT_PATTERN = /\.[a-z0-9]{1,12}$/iu
const MIME_PATTERN = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu

/** Whether a URL ends in a file's extension rather than a page's. */
export function hasFileExtension(url: string): boolean {
	try {
		const path = new URL(url).pathname.toLowerCase()
		const lastSegment = path.slice(path.lastIndexOf('/') + 1)
		const match = FILE_EXT_PATTERN.exec(lastSegment)
		if (!match) return false
		return !WEBPAGE_EXTENSIONS.has(match[0])
	} catch {
		return false
	}
}

/** Parses a `data:` URI (base64 or URL-encoded) into raw bytes and optional contentType. */
function parseDataUri(
	value: string,
): { contentType?: string; bytes: Uint8Array } | null {
	if (!value.startsWith('data:')) return null
	const comma = value.indexOf(',')
	if (comma < 0) return null
	const header = value.slice(5, comma)
	const payload = value.slice(comma + 1)
	const parts = header.split(';').filter((part) => part.length > 0)
	const isBase64 =
		parts.length > 0 && parts[parts.length - 1]!.toLowerCase() === 'base64'
	const metaParts = isBase64 ? parts.slice(0, -1) : parts
	const first = metaParts[0]?.trim().toLowerCase()
	const contentType = first && MIME_PATTERN.test(first) ? first : undefined

	try {
		if (isBase64) {
			const clean = payload.replace(/\s+/gu, '')
			const binary = atob(clean)
			const bytes = new Uint8Array(binary.length)
			for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
			return contentType ? { contentType, bytes } : { bytes }
		}
		const bytes = new TextEncoder().encode(decodeURIComponent(payload))
		return contentType ? { contentType, bytes } : { bytes }
	} catch {
		return null
	}
}

function extractFileObject(
	raw: Record<string, unknown>,
	trusted: boolean,
): OutputFile | null {
	if (typeof raw.url !== 'string') return null
	const url = raw.url
	const contentTypeRaw =
		typeof raw.content_type === 'string' && raw.content_type.trim().length > 0
			? raw.content_type.trim()
			: undefined

	const extraEntries = Object.entries(raw).filter(
		([k]) => k !== 'url' && k !== 'content_type',
	)
	const extra =
		extraEntries.length > 0 ? Object.fromEntries(extraEntries) : undefined

	if (url.startsWith('data:')) {
		const parsed = parseDataUri(url)
		if (!parsed) return null
		const contentType = contentTypeRaw ?? parsed.contentType
		return {
			bytes: parsed.bytes,
			...(contentType ? { contentType } : {}),
			...(extra ? { extra } : {}),
		}
	}

	if (!isSafePublicHttpsUrl(url)) return null

	const hasFileMetadata =
		(contentTypeRaw !== undefined &&
			MIME_PATTERN.test(contentTypeRaw.split(';')[0]?.trim() ?? '')) ||
		typeof raw.file_size === 'number' ||
		typeof raw.file_name === 'string'

	// Of fal's own `File` only the address is sure to come, in no form that tells.
	const isBare =
		Object.keys(raw).every((key) => FILE_KEYS.has(key)) &&
		('content_type' in raw || 'file_name' in raw || isFalMedia(url))
	if (!trusted && !hasFileMetadata && !isBare && !hasFileExtension(url))
		return null

	return {
		url,
		...(contentTypeRaw ? { contentType: contentTypeRaw } : {}),
		...(extra ? { extra } : {}),
	}
}

/**
 * Splits a fal result payload into core's `Delivered` shape:
 * - Keeps every other field: `metadata` or `timings` is what some models are asked for.
 * - Replaces every file object (no MIME allowlist: SVG etc. accepted), `data:` URI,
 *   and media-evidenced `*_url` string with `{ $output: n }` and puts its descriptor
 *   in `files[n]` with any extra vendor fields preserved in `extra`.
 */
export function extractFalDelivery(payload: unknown): Delivered {
	const files: OutputFile[] = []
	const pushFile = (file: OutputFile) => {
		const index = files.length
		files.push(file)
		return { $output: index }
	}

	const walk = (
		value: unknown,
		depth: number,
		key: string,
		trusted: boolean,
	): unknown => {
		if (depth > MAX_MEDIA_WALK_DEPTH) return value
		if (typeof value === 'string') {
			if (value.startsWith('data:')) {
				const parsed = parseDataUri(value)
				if (parsed) {
					return pushFile({
						bytes: parsed.bytes,
						...(parsed.contentType ? { contentType: parsed.contentType } : {}),
					})
				}
			}
			if (
				URL_FIELD_NAME.test(key) &&
				isSafePublicHttpsUrl(value) &&
				hasFileExtension(value)
			) {
				return pushFile({ url: value })
			}
			return value
		}
		if (!value || typeof value !== 'object') return value
		if (Array.isArray(value)) {
			return value.map((item) => walk(item, depth + 1, key, trusted))
		}
		const record = value as Record<string, unknown>
		const file = extractFileObject(record, trusted)
		if (file) return pushFile(file)
		return Object.fromEntries(
			Object.entries(record).map(([childKey, child]) => [
				childKey,
				walk(child, depth + 1, childKey, KNOWN_MEDIA_KEYS.has(childKey)),
			]),
		)
	}

	const data = walk(payload, 0, '', false)

	const providerUsage =
		isRecord(payload) &&
		typeof payload.duration === 'number' &&
		Number.isFinite(payload.duration)
			? { duration: payload.duration }
			: undefined

	return {
		data,
		files,
		...(providerUsage ? { providerUsage } : {}),
	}
}
