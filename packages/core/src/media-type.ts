/** File types: what a URL, an extension or the bytes say a file is. */

const TYPE_BY_EXTENSION: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.gif': 'image/gif',
	'.avif': 'image/avif',
	'.svg': 'image/svg+xml',
	'.bmp': 'image/bmp',
	'.tif': 'image/tiff',
	'.tiff': 'image/tiff',
	'.mp4': 'video/mp4',
	'.mov': 'video/quicktime',
	'.webm': 'video/webm',
	'.mp3': 'audio/mpeg',
	'.wav': 'audio/wav',
	'.ogg': 'audio/ogg',
	'.m4a': 'audio/mp4',
	'.aac': 'audio/aac',
	'.flac': 'audio/flac',
	'.weba': 'audio/webm',
	'.glb': 'model/gltf-binary',
	'.gltf': 'model/gltf+json',
	'.fbx': 'model/fbx',
	'.stl': 'model/stl',
	'.ply': 'model/ply',
	'.blend': 'model/vnd.blender',
	'.mtl': 'model/mtl',
	'.splat': 'application/x-splat',
	'.safetensors': 'application/x-safetensors',
	'.3mf': 'model/3mf',
	'.obj': 'model/obj',
	'.usdz': 'model/vnd.usdz+zip',
	'.pdf': 'application/pdf',
	'.vtt': 'text/vtt',
	'.srt': 'application/x-subrip',
	'.txt': 'text/plain',
	'.json': 'application/json',
	'.zip': 'application/zip',
}

/**
 * The file extensions a media type may be saved under, its canonical one
 * first. Every pair of `TYPE_BY_EXTENSION` is listed here.
 */
const EXTENSIONS_BY_TYPE: Record<string, readonly string[]> = {
	'image/png': ['.png'],
	'image/jpeg': ['.jpg', '.jpeg'],
	'image/webp': ['.webp'],
	'image/gif': ['.gif'],
	'image/avif': ['.avif'],
	'image/svg+xml': ['.svg'],
	'image/bmp': ['.bmp'],
	'image/tiff': ['.tiff', '.tif'],
	'video/mp4': ['.mp4'],
	'video/quicktime': ['.mov'],
	'video/webm': ['.webm'],
	'audio/mpeg': ['.mp3'],
	'audio/wav': ['.wav'],
	'audio/ogg': ['.ogg'],
	'audio/mp4': ['.m4a', '.mp4'],
	'audio/aac': ['.aac'],
	'audio/flac': ['.flac'],
	'audio/webm': ['.weba', '.webm'],
	'model/gltf-binary': ['.glb'],
	'model/gltf+json': ['.gltf'],
	'model/fbx': ['.fbx'],
	'model/stl': ['.stl'],
	'model/ply': ['.ply'],
	'model/vnd.blender': ['.blend'],
	'model/mtl': ['.mtl'],
	'application/x-splat': ['.splat'],
	'application/x-safetensors': ['.safetensors'],
	'model/3mf': ['.3mf'],
	'model/obj': ['.obj'],
	'model/vnd.usdz+zip': ['.usdz'],
	'application/pdf': ['.pdf'],
	'text/vtt': ['.vtt'],
	'application/x-subrip': ['.srt'],
	'text/plain': ['.txt'],
	'application/json': ['.json'],
	'application/zip': ['.zip'],
}

/** The canonical extension (`.png`) for a content type, or null when unknown. */
export const extensionOf = (contentType: string): string | null =>
	EXTENSIONS_BY_TYPE[normalizeMediaType(contentType)]?.[0] ?? null

/** Whether a file extension (`.jpeg`, any case) matches this content type. */
export const isExtensionOf = (extension: string, contentType: string) =>
	EXTENSIONS_BY_TYPE[normalizeMediaType(contentType)]?.includes(
		extension.toLowerCase(),
	) ?? false

/** Non-canonical MIME aliases providers emit, mapped to canonical types. */
const MEDIA_TYPE_ALIASES: Record<string, string> = {
	'audio/mp3': 'audio/mpeg',
	'audio/x-wav': 'audio/wav',
	'audio/wave': 'audio/wav',
	'audio/x-flac': 'audio/flac',
	'audio/x-m4a': 'audio/mp4',
	'image/jpg': 'image/jpeg',
	// What S3 and its lookalikes answer for an upload nobody typed.
	'binary/octet-stream': 'application/octet-stream',
}

/** The bare media type of a Content-Type (`image/png; x=y` → `image/png`). */
export const mediaTypeOf = (contentType: string) =>
	(contentType.split(';')[0] ?? '').trim().toLowerCase()

/** Canonicalizes a Content-Type and maps provider MIME aliases (`audio/x-wav` → `audio/wav`). */
export const normalizeMediaType = (contentType: string) => {
	const bare = mediaTypeOf(contentType)
	return MEDIA_TYPE_ALIASES[bare] ?? bare
}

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

const MEDIA_RE = /^(?:image|video|audio|model)\//u
/** What servers call the page they send instead of a file. */
const PAGE_RE =
	/^(?:text\/(?:html|plain|xml)|application\/(?:json|xml|problem\+json))$/u

/** Formats that say at once what they are: where, and with which letters. */
const SIGNATURES: readonly (readonly [string, RegExp])[] = [
	['image/png', /^\u0089PNG\r\n\u001A\n/u],
	['image/jpeg', /^\u00FF\u00D8\u00FF/u],
	['image/gif', /^GIF8[79]a/u],
	['image/webp', /^RIFF[^]{4}WEBP/u],
	['audio/wav', /^RIFF[^]{4}WAVE/u],
	['audio/flac', /^fLaC/u],
	['model/gltf-binary', /^glTF/u],
]
/** As many first bytes as `typeOfFile` looks at. */
export const SIGNATURE_BYTES = 12

/** What the first bytes of a file say it is, or null when they leave it open. */
function typeOfBytes(head: Uint8Array): string | null {
	const text = String.fromCharCode(...head.subarray(0, SIGNATURE_BYTES))
	return SIGNATURES.find(([, sign]) => sign.test(text))?.[0] ?? null
}

/**
 * What a file is. Its first bytes (`head`) know best: vendors send a PNG and
 * call it a JPEG. Then the declared type, unless it says nothing, or calls a
 * picture a page; then what the URL's extension says.
 */
export function typeOfFile(hint: {
	contentType?: string
	url?: string
	head: Uint8Array
}) {
	const seen = typeOfBytes(hint.head)
	if (seen) return seen
	const declared = normalizeMediaType(hint.contentType ?? '')
	const named = hint.url ? typeOfUrl(hint.url) : 'application/octet-stream'
	if (!declared || declared === 'application/octet-stream') return named
	return PAGE_RE.test(declared) && MEDIA_RE.test(named) ? named : declared
}
