/**
 * RFC 6901 JSON Pointers into a result document, reading own properties
 * only: a pointer never reaches `Object.prototype`.
 */

/** Segments a pointer may never take: they reach Object.prototype, not the document. */
const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set([
	'__proto__',
	'constructor',
	'prototype',
])

export const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/u

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value)

/** A pointer from its segments: `['layers', 0, 'image']` → `/layers/0/image`. */
export const pointerOf = (segments: readonly (string | number)[]) =>
	segments
		.map(
			(segment) =>
				`/${String(segment).replace(/~/gu, '~0').replace(/\//gu, '~1')}`,
		)
		.join('')

/**
 * A pointer's segments, or null when it is malformed or names a segment that
 * reaches the prototype (`__proto__`, `constructor`, `prototype`).
 */
export function parsePointer(pointer: string): string[] | null {
	if (pointer === '') return []
	if (!pointer.startsWith('/')) return null
	const segments = pointer
		.slice(1)
		.split('/')
		.map((segment) => segment.replace(/~1/gu, '/').replace(/~0/gu, '~'))
	return segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment))
		? null
		: segments
}

/** The value a pointer names, reading own properties only; `found: false` when it names nothing. */
export function valueAt(
	doc: unknown,
	pointer: string,
): { found: true; value: unknown } | { found: false } {
	const segments = parsePointer(pointer)
	if (!segments) return { found: false }
	let current = doc
	for (const segment of segments) {
		if (Array.isArray(current)) {
			if (!ARRAY_INDEX.test(segment)) return { found: false }
			const index = Number(segment)
			if (index >= current.length) return { found: false }
			current = current[index]
		} else if (isRecord(current) && Object.hasOwn(current, segment)) {
			current = current[segment]
		} else return { found: false }
	}
	return { found: true, value: current }
}
