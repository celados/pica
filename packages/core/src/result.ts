import { isFileRef, type FileRef } from './file.ts'
import { isRecord, parsePointer, pointerOf } from './pointer.ts'

/**
 * A result document: where its files are, by JSON Pointer in a deterministic
 * order, rewriting them, and naming them. Web APIs only.
 */

/** Every file of a document, at its RFC 6901 JSON Pointer; keys in sorted order. */
export function filesAt(
	doc: unknown,
	path: (string | number)[] = [],
): { pointer: string; file: FileRef & { extra?: unknown } }[] {
	if (isFileRef(doc)) return [{ pointer: pointerOf(path), file: doc }]
	if (Array.isArray(doc))
		return doc.flatMap((item, index) => filesAt(item, [...path, index]))
	if (!isRecord(doc)) return []
	return Object.keys(doc)
		.sort()
		.flatMap((key) => filesAt(doc[key], [...path, key]))
}

/**
 * The document with the values at the given pointers replaced; everything else
 * is copied as it is.
 */
export function replaceAt(
	doc: unknown,
	replacements: ReadonlyMap<string, unknown>,
): unknown {
	const visit = (value: unknown, path: (string | number)[]): unknown => {
		const pointer = pointerOf(path)
		if (replacements.has(pointer)) return replacements.get(pointer)
		if (Array.isArray(value))
			return value.map((item, index) => visit(item, [...path, index]))
		if (isRecord(value))
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [
					key,
					visit(item, [...path, key]),
				]),
			)
		return value
	}
	return visit(doc, [])
}

/** File stems longer than this are cut and suffixed with a short hash. */
const MAX_STEM = 100

/** FNV-1a, 32 bits as 8 hex digits: a short, stable, synchronous tag for a pointer. */
function shortHash(text: string) {
	let hash = 0x811c9dc5
	for (const char of new TextEncoder().encode(text)) {
		hash ^= char
		hash = Math.imul(hash, 0x01000193) >>> 0
	}
	return hash.toString(16).padStart(8, '0')
}

/** The stem before de-duplication: each segment cleaned, joined by `-`. */
function rawStemOf(pointer: string) {
	const segments = parsePointer(pointer) ?? [pointer]
	const stem =
		segments.length === 0
			? 'output'
			: segments
					.map((segment) => segment.replace(/[^A-Za-z0-9_]/gu, '_') || '_')
					.join('-')
	const named = stem === 'result' ? 'result_' : stem
	return named.length > MAX_STEM
		? `${named.slice(0, MAX_STEM - 9)}-${shortHash(pointer)}`
		: named
}

/**
 * A file name stem (no extension) for each media pointer of a result:
 * `/images/0` → `images-0`, `/layers/2/image` → `layers-2-image`. Characters
 * outside `[A-Za-z0-9_]` become `_`, so a stem is never `.`/`..` and holds no
 * separator; `result` (the result.json beside them) becomes `result_`; a stem
 * past 100 characters is cut and tagged with a hash of its pointer; stems
 * that collide after cleaning are each tagged with their pointer's hash.
 */
export function fileStemsOf(pointers: readonly string[]): Map<string, string> {
	const unique = [...new Set(pointers)]
	const raw = new Map(unique.map((pointer) => [pointer, rawStemOf(pointer)]))
	const counts = new Map<string, number>()
	for (const stem of raw.values()) counts.set(stem, (counts.get(stem) ?? 0) + 1)
	return new Map(
		unique.map((pointer) => {
			const stem = raw.get(pointer)!
			return [
				pointer,
				counts.get(stem)! > 1 ? `${stem}-${shortHash(pointer)}` : stem,
			]
		}),
	)
}
