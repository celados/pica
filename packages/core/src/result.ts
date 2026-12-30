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

/**
 * Walks a frozen result document alongside a fresh delivery, verifying that
 * every container, key, array length, primitive kind and file position matches.
 */
function matchShape(
	frozenDoc: unknown,
	fresh: { data: unknown; files: readonly FreshFile[] },
	isFrozenFile: (value: unknown) => boolean,
	onFile: (
		frozenFile: unknown,
		freshFile: FreshFile,
		pointer: string,
	) => string | null,
): string | null {
	const matchedFresh = new Set<number>()
	const visit = (
		frozenNode: unknown,
		freshNode: unknown,
		path: (string | number)[],
	): string | null => {
		const at = () => pointerOf(path) || '/'
		if (isFrozenFile(frozenNode)) {
			if (!isOutputRef(freshNode)) return `missing file at ${at()}`
			const file = fresh.files[freshNode.$output]
			if (!file) return `missing file ${freshNode.$output} at ${at()}`
			matchedFresh.add(freshNode.$output)
			return onFile(frozenNode, file, at())
		}
		if (isOutputRef(freshNode)) return `unexpected file at ${at()}`
		if (Array.isArray(frozenNode)) {
			if (!Array.isArray(freshNode)) return `different shape at ${at()}`
			if (frozenNode.length !== freshNode.length)
				return `different length at ${at()}`
			for (let i = 0; i < frozenNode.length; i += 1) {
				const err = visit(frozenNode[i], freshNode[i], [...path, i])
				if (err) return err
			}
			return null
		}
		if (isRecord(frozenNode)) {
			if (!isRecord(freshNode)) return `different shape at ${at()}`
			const frozenKeys = Object.keys(frozenNode)
			const freshKeys = Object.keys(freshNode)
			if (frozenKeys.length !== freshKeys.length)
				return `different shape at ${at()}`
			for (const key of frozenKeys) {
				if (!Object.hasOwn(freshNode, key)) return `different shape at ${at()}`
				const err = visit(frozenNode[key], freshNode[key], [...path, key])
				if (err) return err
			}
			return null
		}
		if (frozenNode === null)
			return freshNode === null ? null : `different shape at ${at()}`
		return freshNode !== null && typeof frozenNode === typeof freshNode
			? null
			: `different shape at ${at()}`
	}
	const error = visit(frozenDoc, fresh.data, [])
	if (error) return error
	if (matchedFresh.size !== fresh.files.length) return 'unexpected extra files'
	return null
}

/**
 * Matches a fresh delivery against a frozen `delivering` draft by each file's
 * JSON Pointer in the result. Returns only the replacement URLs for URL-backed
 * draft slots; shape, file list, metadata and cost stay frozen in the draft.
 */
export function matchDeliveredUrls(
	draft: {
		data: unknown
		files: readonly ({ url: string } | { sha256: string })[]
	},
	fresh: { data: unknown; files: readonly FreshFile[] },
): MatchedUrls<number> {
	const urls = new Map<number, string>()
	const seen = new Set<number>()
	const error = matchShape(draft.data, fresh, isOutputRef, (node, file, at) => {
		const index = (node as { $output: number }).$output
		const existing = draft.files[index]
		if (!existing) return `missing draft file ${index} at ${at}`
		seen.add(index)
		if (!('url' in existing)) return null
		if (!('url' in file) || typeof file.url !== 'string' || !file.url)
			return `missing address at ${at}`
		const prev = urls.get(index)
		if (prev !== undefined && prev !== file.url)
			return `conflicting addresses at ${at}`
		urls.set(index, file.url)
		return null
	})
	if (error) return { ok: false, reason: error }
	for (let i = 0; i < draft.files.length; i += 1) {
		if (!seen.has(i)) return { ok: false, reason: `missing file ${i}` }
		if ('url' in draft.files[i]! && !urls.has(i))
			return { ok: false, reason: `missing address for file ${i}` }
	}
	return { ok: true, urls }
}

/**
 * Matches a fresh delivery against a finished `done` result document by JSON
 * Pointer, returning a fresh download URL for each `$file` hash that has one.
 */
export function matchResultUrls(
	result: unknown,
	fresh: { data: unknown; files: readonly FreshFile[] },
): MatchedUrls<string> {
	const urls = new Map<string, string>()
	const error = matchShape(result, fresh, isFileRef, (node, file) => {
		const sha256 = (node as FileRef).$file
		if (
			!urls.has(sha256) &&
			'url' in file &&
			typeof file.url === 'string' &&
			file.url
		)
			urls.set(sha256, file.url)
		return null
	})
	return error ? { ok: false, reason: error } : { ok: true, urls }
}
