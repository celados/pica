import { isRecord } from './pointer.ts'

/**
 * A file inside a JSON document: its content hash where the vendor would have
 * a URL. A value that says itself that it is a file, so nothing has to guess
 * from a field's name.
 */
export type FileRef = { $file: string }

const SHA256 = /^[0-9a-f]{64}$/u

export const isFileRef = (value: unknown): value is FileRef =>
	isRecord(value) && typeof value.$file === 'string' && SHA256.test(value.$file)

/** The document with every value `replace` answers for swapped; `undefined` keeps it. */
export function replaceValues(
	doc: unknown,
	replace: (value: Record<string, unknown>) => unknown,
): unknown {
	if (Array.isArray(doc)) return doc.map((item) => replaceValues(item, replace))
	if (!isRecord(doc)) return doc
	const swapped = replace(doc)
	if (swapped !== undefined) return swapped
	return Object.fromEntries(
		Object.entries(doc).map(([key, item]) => [
			key,
			replaceValues(item, replace),
		]),
	)
}

/** The hashes of every file in a document, each once, in the order they appear. */
export function filesOf(doc: unknown): string[] {
	const found = new Set<string>()
	replaceValues(doc, (value) => {
		if (!isFileRef(value)) return undefined
		found.add(value.$file)
		return value
	})
	return [...found]
}
