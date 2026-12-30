import { isFileRef, type FileRef } from './file.ts'
import { isRecord, parsePointer, pointerOf } from './pointer.ts'
import { isOutputRef } from './schema.ts'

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

export type MatchedUrls<K> =
	| { ok: true; urls: Map<K, string> }
	| { ok: false; reason: string }

type FreshFile = { url: string } | { bytes: Uint8Array }

/** Every `{ $output: n }` marker in a delivery, at its RFC 6901 JSON Pointer; keys in sorted order. */
function outputsAt(
	doc: unknown,
	path: (string | number)[] = [],
): { pointer: string; index: number }[] {
	if (isOutputRef(doc))
		return [{ pointer: pointerOf(path), index: doc.$output }]
	if (Array.isArray(doc))
		return doc.flatMap((item, index) => outputsAt(item, [...path, index]))
	if (!isRecord(doc)) return []
	return Object.keys(doc)
		.sort()
		.flatMap((key) => outputsAt(doc[key], [...path, key]))
}

/**
 * Matches a fresh delivery against a frozen result by the set of file places
 * (JSON Pointers) alone; non-file fields are ignored because everything except
 * the addresses stays frozen from the first success.
 */
function matchByPlace<K>(
	frozenPlaces: readonly { pointer: string; key: K }[],
	fresh: { data: unknown; files: readonly FreshFile[] },
	options: {
		needsUrl: (key: K) => boolean
		allowDifferentUrlsForSameKey?: boolean
	},
): MatchedUrls<K> {
	const freshPlaces = outputsAt(fresh.data)
	if (
		frozenPlaces.length !== freshPlaces.length ||
		frozenPlaces.some((each, i) => each.pointer !== freshPlaces[i]!.pointer)
	)
		return { ok: false, reason: 'file places differ' }
	const urls = new Map<K, string>()
	const matchedFresh = new Set<number>()
	for (let i = 0; i < frozenPlaces.length; i += 1) {
		const { pointer, key } = frozenPlaces[i]!
		const freshIndex = freshPlaces[i]!.index
		const file = fresh.files[freshIndex]
		if (!file)
			return {
				ok: false,
				reason: `missing file ${freshIndex} at ${pointer || '/'}`,
			}
		matchedFresh.add(freshIndex)
		if (!options.needsUrl(key)) continue
		if (!('url' in file) || typeof file.url !== 'string' || !file.url) {
			if (options.allowDifferentUrlsForSameKey) continue
			return { ok: false, reason: `missing address at ${pointer || '/'}` }
		}
		const prev = urls.get(key)
		if (prev !== undefined && prev !== file.url) {
			if (options.allowDifferentUrlsForSameKey) continue
			return { ok: false, reason: `conflicting addresses at ${pointer || '/'}` }
		}
		urls.set(key, file.url)
	}
	if (matchedFresh.size !== fresh.files.length)
		return { ok: false, reason: 'unexpected extra files' }
	return { ok: true, urls }
}

/**
 * Matches a fresh delivery against a frozen `delivering` draft by each file's
 * JSON Pointer in the result. Returns only the replacement URLs for URL-backed
 * draft slots; file list, metadata and cost stay frozen in the draft.
 */
export function matchDeliveredUrls(
	draft: {
		data: unknown
		files: readonly ({ url: string } | { sha256: string })[]
	},
	fresh: { data: unknown; files: readonly FreshFile[] },
): MatchedUrls<number> {
	const places = outputsAt(draft.data)
	const seen = new Set(places.map((each) => each.index))
	for (let i = 0; i < draft.files.length; i += 1) {
		if (!seen.has(i)) return { ok: false, reason: `missing file ${i}` }
	}
	for (const { pointer, index } of places) {
		if (!draft.files[index])
			return {
				ok: false,
				reason: `missing draft file ${index} at ${pointer || '/'}`,
			}
	}
	return matchByPlace(
		places.map(({ pointer, index }) => ({ pointer, key: index })),
		fresh,
		{ needsUrl: (index) => 'url' in draft.files[index]! },
	)
}

/**
 * Matches a fresh delivery against a finished `done` result document by JSON
 * Pointer, returning a fresh download URL for each `$file` hash that has one.
 */
export function matchResultUrls(
	result: unknown,
	fresh: { data: unknown; files: readonly FreshFile[] },
): MatchedUrls<string> {
	return matchByPlace(
		filesAt(result).map(({ pointer, file }) => ({ pointer, key: file.$file })),
		fresh,
		{ needsUrl: () => true, allowDifferentUrlsForSameKey: true },
	)
}
