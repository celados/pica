/** File types: what a URL, an extension or the bytes say a file is. */

const TYPE_BY_EXTENSION: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.gif': 'image/gif',
	'.avif': 'image/avif',
	'.mp4': 'video/mp4',
	'.mov': 'video/quicktime',
	'.webm': 'video/webm',
	'.mp3': 'audio/mpeg',
	'.wav': 'audio/wav',
	'.ogg': 'audio/ogg',
	'.m4a': 'audio/mp4',
	'.flac': 'audio/flac',
	'.weba': 'audio/webm',
	'.glb': 'model/gltf-binary',
	'.pdf': 'application/pdf',
}

/**
 * The file extensions a media type may be saved under, its canonical one
 * first: a path whose extension is not listed for the type a model produced
 * is a mismatch (`image/png` never lands in `.jpg`). Every pair of
 * `TYPE_BY_EXTENSION` is listed here.
 */
const EXTENSIONS_BY_TYPE: Record<string, readonly string[]> = {
	'image/png': ['.png'],
	'image/jpeg': ['.jpg', '.jpeg'],
	'image/webp': ['.webp'],
	'image/gif': ['.gif'],
	'image/avif': ['.avif'],
	'video/mp4': ['.mp4'],
	'video/quicktime': ['.mov'],
	'video/webm': ['.webm'],
	'audio/mpeg': ['.mp3'],
	'audio/wav': ['.wav'],
	'audio/ogg': ['.ogg'],
	'audio/mp4': ['.m4a', '.mp4'],
	'audio/flac': ['.flac'],
	'audio/webm': ['.weba', '.webm'],
	'model/gltf-binary': ['.glb'],
	'application/pdf': ['.pdf'],
	'text/plain': ['.txt'],
	'application/json': ['.json'],
}

/** The canonical extension (`.png`) for a content type, or null when pica stores no such type. */
export const extensionOf = (contentType: string): string | null =>
	EXTENSIONS_BY_TYPE[normalizeMediaType(contentType)]?.[0] ?? null

/** Whether a file extension (`.jpeg`, any case) may hold this content type. */
export const isExtensionOf = (extension: string, contentType: string) =>
	EXTENSIONS_BY_TYPE[normalizeMediaType(contentType)]?.includes(
		extension.toLowerCase(),
	) ?? false

/** Non-canonical audio MIME aliases providers emit, mapped to standard allowlisted types. */
const MEDIA_TYPE_ALIASES: Record<string, string> = {
	'audio/mp3': 'audio/mpeg',
	'audio/x-wav': 'audio/wav',
	'audio/wave': 'audio/wav',
	'audio/x-flac': 'audio/flac',
	'audio/x-m4a': 'audio/mp4',
}

/**
 * Safe media types accepted by the streaming provider-output ingest Worker
 * (images, video, audio). Excludes HTML, SVG, scripts and generic binaries.
 */
const INGEST_MEDIA_TYPES = new Set([
	'image/png',
	'image/jpeg',
	'image/webp',
	'image/gif',
	'image/avif',
	'video/mp4',
	'video/webm',
	'video/quicktime',
	'audio/mpeg',
	'audio/wav',
	'audio/ogg',
	'audio/mp4',
	'audio/flac',
	'audio/webm',
])

/**
 * The types storage accepts, as bare lowercase media types: what models take
 * (images, video, audio, 3D, PDF) and plain data. Anything a browser would run
 * on the assets domain (HTML, SVG, scripts, executables) is refused.
 */
const UPLOAD_TYPES = new Set([
	...Object.values(TYPE_BY_EXTENSION),
	...INGEST_MEDIA_TYPES,
	'text/plain',
	'application/json',
])

/** The bare media type of a Content-Type (`image/png; x=y` → `image/png`). */
export const mediaTypeOf = (contentType: string) =>
	(contentType.split(';')[0] ?? '').trim().toLowerCase()

/** Canonicalizes a Content-Type and maps safe provider audio aliases (`audio/x-wav` → `audio/wav`). */
export const normalizeMediaType = (contentType: string) => {
	const bare = mediaTypeOf(contentType)
	return MEDIA_TYPE_ALIASES[bare] ?? bare
}

/** Whether storage accepts this type; compare `mediaTypeOf` values. */
export const isUploadType = (contentType: string) =>
	UPLOAD_TYPES.has(normalizeMediaType(contentType))

/** Whether the streaming ingest Worker accepts this media Content-Type. */
export const isIngestMediaType = (contentType: string) =>
	INGEST_MEDIA_TYPES.has(mediaTypeOf(contentType))

/**
 * Reads pixel dimensions from a PNG, JPEG, or WebP header when a provider
 * omits `width`/`height` in its callback payload. Works on a prefix buffer
 * (e.g. the first chunk) without buffering the entire file. Returns null on
 * any other format or truncated header.
 */
export function imageDimensionsOf(
	bytes: Uint8Array,
): { width: number; height: number } | null {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
	// PNG: 8-byte signature + IHDR chunk at bytes 12..23
	if (
		bytes.byteLength >= 24 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a &&
		bytes[12] === 0x49 &&
		bytes[13] === 0x48 &&
		bytes[14] === 0x44 &&
		bytes[15] === 0x52
	) {
		const width = view.getUint32(16, false)
		const height = view.getUint32(20, false)
		return width > 0 && height > 0 ? { width, height } : null
	}
	// JPEG: SOI (0xFF 0xD8) followed by marker segments until SOF
	if (bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
		let offset = 2
		while (offset + 3 < bytes.byteLength) {
			if (bytes[offset] !== 0xff) break
			while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1
			if (offset >= bytes.byteLength) break
			const marker = bytes[offset++]!
			if (marker === 0xd9 || marker === 0xda) break
			if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
			if (offset + 2 > bytes.byteLength) break
			const segmentLength = view.getUint16(offset, false)
			if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) break
			const isSof =
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb) ||
				(marker >= 0xcd && marker <= 0xcf)
			if (isSof && segmentLength >= 7) {
				const height = view.getUint16(offset + 3, false)
				const width = view.getUint16(offset + 5, false)
				return width > 0 && height > 0 ? { width, height } : null
			}
			offset += segmentLength
		}
		return null
	}
	// WebP: RIFF....WEBP followed by VP8X / VP8L / VP8 chunk
	if (
		bytes.byteLength >= 30 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		const chunk = String.fromCharCode(
			bytes[12]!,
			bytes[13]!,
			bytes[14]!,
			bytes[15]!,
		)
		if (chunk === 'VP8X') {
			const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1
			const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1
			return width > 0 && height > 0 ? { width, height } : null
		}
		if (chunk === 'VP8L' && bytes[20] === 0x2f) {
			const bits = view.getUint32(21, true)
			const width = (bits & 0x3fff) + 1
			const height = ((bits >>> 14) & 0x3fff) + 1
			return width > 0 && height > 0 ? { width, height } : null
		}
		if (chunk === 'VP8 ') {
			const width = view.getUint16(26, true) & 0x3fff
			const height = view.getUint16(28, true) & 0x3fff
			return width > 0 && height > 0 ? { width, height } : null
		}
	}
	return null
}

/**
 * The type a URL implies from its extension, or application/octet-stream when
 * it implies none. A server fetch prefers the response's Content-Type.
 */
export const typeOfUrl = (url: string) => {
	const path = new URL(url).pathname.toLowerCase()
	const dot = path.lastIndexOf('.')
	return (
		(dot >= 0 && TYPE_BY_EXTENSION[path.slice(dot)]) ||
		'application/octet-stream'
	)
}
