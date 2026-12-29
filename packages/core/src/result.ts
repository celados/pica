import { isRecord, parsePointer, pointerOf } from './pointer.ts'
import { isOutputRef, validateSchema } from './schema.ts'

/**
 * A result document:
 * finding its file references by JSON Pointer in a deterministic order,
 * rewriting them, and naming them as files. Web APIs only.
 */

/** One value in a document, at its RFC 6901 JSON Pointer. */
export type MediaAt<T = unknown> = { pointer: string; value: T }

/** Deeper than any result a model returns; a guard against hostile nesting. */
const MAX_DEPTH = 64

/** How to find files: by a native output schema (`format: file`), or by a predicate. */
type MediaRule =
	| { schema: Record<string, unknown> }
	| { isMedia: (value: unknown) => boolean }

/** Every matched file in a document, in deterministic order. */
export function mediaOf(doc: unknown, rule: MediaRule): MediaAt[] {
	const found: MediaAt[] = []
	const bySchema = (
		schema: Record<string, unknown>,
		value: unknown,
		path: (string | number)[],
	): void => {
		if (path.length > MAX_DEPTH) return
		const variants = (schema.oneOf ?? schema.anyOf) as
			| Record<string, unknown>[]
			| undefined
		if (variants) {
			const branch = variants.find(
				(variant) => validateSchema(variant, value).length === 0,
			)
			if (branch) bySchema(branch, value, path)
			return
		}
		if (schema.format === 'file') {
			found.push({ pointer: pointerOf(path), value })
			return
		}
		const items = schema.items as Record<string, unknown> | undefined
		if (schema.type === 'array' && items && Array.isArray(value)) {
			value.forEach((item, index) => bySchema(items, item, [...path, index]))
			return
		}
		const properties = schema.properties as
			| Record<string, Record<string, unknown>>
			| undefined
		if (properties && isRecord(value))
			for (const key of Object.keys(properties))
				if (Object.hasOwn(value, key))
					bySchema(properties[key]!, value[key], [...path, key])
	}
	const byValue = (
		isMedia: (value: unknown) => boolean,
		value: unknown,
		path: (string | number)[],
	): void => {
		if (path.length > MAX_DEPTH) return
		if (isMedia(value)) {
			found.push({ pointer: pointerOf(path), value })
			return
		}
		if (Array.isArray(value))
			value.forEach((item, index) => byValue(isMedia, item, [...path, index]))
		else if (isRecord(value))
			for (const key of Object.keys(value).sort())
				byValue(isMedia, value[key], [...path, key])
	}
	if ('schema' in rule) bySchema(rule.schema, doc, [])
	else byValue(rule.isMedia, doc, [])
	return found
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

/**
 * Every `{ $output: n }` placeholder in a delivered result, in deterministic
 * key order, with its pointer and index in `Delivered.files`.
 */
export const outputsOf = (
	result: unknown,
): { pointer: string; index: number }[] =>
	mediaOf(result, { isMedia: isOutputRef }).map((entry) => ({
		pointer: entry.pointer,
		index: (entry.value as { $output: number }).$output,
	}))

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
