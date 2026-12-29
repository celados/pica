import { assetKeyOf, validateOutput } from './catalog.ts'
import { isRecord, parsePointer, pointerOf } from './pointer.ts'

/**
 * A result document:
 * finding its media by JSON Pointer, in an order every implementation agrees
 * on, rewriting them, and naming them as files. Framework-free; the backend,
 * the mock and the CLI share it.
 *
 * Order: a curated model's result is walked by its output schema, objects in
 * `properties` declaration order, depth first, arrays by index; any other
 * result (an external `fal/…` model's) by key in lexicographic order.
 */

/** One media string in a document, at its RFC 6901 JSON Pointer. */
export type MediaAt = { pointer: string; value: string }

/** Deeper than any result a model returns; a guard against hostile nesting. */
const MAX_DEPTH = 64

/** How to find media: by a curated output schema, or by a test on each string. */
type MediaRule =
	| { schema: Record<string, unknown>; phase: 'draft' | 'result' }
	| { isMedia: (value: string) => boolean }

/** The branch of a `oneOf`/`anyOf` the value takes, if any. */
function branchOf(
	variants: readonly Record<string, unknown>[],
	value: unknown,
	phase: 'draft' | 'result',
) {
	return variants.find(
		(variant) => validateOutput(variant, value, phase).length === 0,
	)
}

/** Every media string in a document, in the deterministic order (see the header). */
export function mediaOf(doc: unknown, rule: MediaRule): MediaAt[] {
	const found: MediaAt[] = []
	const bySchema = (
		schema: Record<string, unknown>,
		value: unknown,
		path: (string | number)[],
		phase: 'draft' | 'result',
	): void => {
		if (path.length > MAX_DEPTH) return
		const variants = (schema.oneOf ?? schema.anyOf) as
			| Record<string, unknown>[]
			| undefined
		if (variants) {
			const branch = branchOf(variants, value, phase)
			if (branch) bySchema(branch, value, path, phase)
			return
		}
		if (schema.format === 'media-ref' && typeof value === 'string') {
			found.push({ pointer: pointerOf(path), value })
			return
		}
		const items = schema.items as Record<string, unknown> | undefined
		if (schema.type === 'array' && items && Array.isArray(value)) {
			value.forEach((item, index) =>
				bySchema(items, item, [...path, index], phase),
			)
			return
		}
		const properties = schema.properties as
			| Record<string, Record<string, unknown>>
			| undefined
		if (schema.type === 'object' && properties && isRecord(value))
			for (const key of Object.keys(properties))
				if (Object.hasOwn(value, key))
					bySchema(properties[key]!, value[key], [...path, key], phase)
	}
	const byValue = (
		isMedia: (value: string) => boolean,
		value: unknown,
		path: (string | number)[],
	): void => {
		if (path.length > MAX_DEPTH) return
		if (typeof value === 'string') {
			if (isMedia(value)) found.push({ pointer: pointerOf(path), value })
		} else if (Array.isArray(value))
			value.forEach((item, index) => byValue(isMedia, item, [...path, index]))
		else if (isRecord(value))
			for (const key of Object.keys(value).sort())
				byValue(isMedia, value[key], [...path, key])
	}
	if ('schema' in rule) bySchema(rule.schema, doc, [], rule.phase)
	else byValue(rule.isMedia, doc, [])
	return found
}

/**
 * The document with the strings at the given pointers replaced (by a string,
 * or by any value: the CLI's result.yaml puts a file's facts there);
 * everything else is copied as it is. A pointer that names no string changes
 * nothing.
 */
export function replaceAt(
	doc: unknown,
	replacements: ReadonlyMap<string, unknown>,
): unknown {
	const visit = (value: unknown, path: (string | number)[]): unknown => {
		if (typeof value === 'string') {
			const pointer = pointerOf(path)
			return replacements.has(pointer) ? replacements.get(pointer) : value
		}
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
 * A result's `outputs`: the Asset keys (bare, without `assets://`) of every media
 * in its result, in the deterministic order. `schema` is the curated model's
 * `outputSchemaOf(entry, input)`; absent (an external model), every
 * `assets://` string counts.
 */
export const outputsOf = (
	result: unknown,
	schema?: Record<string, unknown>,
): string[] =>
	mediaOf(
		result,
		schema
			? { schema, phase: 'result' }
			: { isMedia: (value) => assetKeyOf(value) !== null },
	).flatMap((media) => {
		const key = assetKeyOf(media.value)
		return key === null ? [] : [key]
	})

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
 * separator; `result` (the result.yaml beside them) becomes `result_`; a stem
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
