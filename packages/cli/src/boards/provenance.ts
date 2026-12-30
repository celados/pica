import { isRecord, pointerOf } from '@celados/pica-core/pointer'
import * as v from 'valibot'

import { mask } from '../secrets.ts'

/** Where a file value inside a script came from. */
const StepSourceSchema = v.object({
	kind: v.literal('step'),
	step: v.pipe(v.number(), v.integer(), v.minValue(1)),
	pointer: v.string(),
})

const InputFileSourceSchema = v.object({
	kind: v.literal('file'),
	from: v.pipe(v.string(), v.nonEmpty()),
})

const JobFileSourceSchema = v.object({
	kind: v.literal('job'),
	jobId: v.pipe(v.string(), v.nonEmpty()),
	pointer: v.string(),
})

const FileSourceSchema = v.variant('kind', [
	StepSourceSchema,
	InputFileSourceSchema,
	JobFileSourceSchema,
])

export type FileSource = v.InferOutput<typeof FileSourceSchema>

const JobSourceSchema = v.variant('kind', [
	v.object({
		kind: v.literal('step'),
		step: v.pipe(v.number(), v.integer(), v.minValue(1)),
	}),
	v.object({
		kind: v.literal('job'),
		jobId: v.pipe(v.string(), v.nonEmpty()),
	}),
])

export type JobSource = v.InferOutput<typeof JobSourceSchema>

const SHA256_HEX = /^[0-9a-f]{64}$/u

/**
 * How a file argument is stored inside `node.params` in `boards.db`.
 * Uses `$source` (never `$file`) so recorded params cannot be mistaken for
 * ledger input `FileRef`s.
 */
const RecordedFileSchema = v.object({
	$source: FileSourceSchema,
	sha256: v.optional(v.pipe(v.string(), v.regex(SHA256_HEX))),
})

type RecordedFile = v.InferOutput<typeof RecordedFileSchema>

type Edge = {
	from: FileSource
	fromSha256: string | null
	toStep: number
	toPointer: string
}

/** Parses a guest-supplied `$source` payload, returning null if malformed. */
export function parseFileSource(value: unknown): FileSource | null {
	const parsed = v.safeParse(FileSourceSchema, value)
	return parsed.success ? parsed.output : null
}

/** Parses a guest-supplied `$jobSource` payload, returning null if malformed. */
export function parseJobSource(value: unknown): JobSource | null {
	const parsed = v.safeParse(JobSourceSchema, value)
	return parsed.success ? parsed.output : null
}

/** Recognizes a `RecordedFile` stored inside `node.params`. */
export function isRecordedFile(value: unknown): value is RecordedFile {
	if (!isRecord(value) || !Object.hasOwn(value, '$source')) return false
	return v.safeParse(RecordedFileSchema, value).success
}

/** Builds a `RecordedFile` for `node.params`. */
export function recordedFile(
	source: FileSource,
	sha256?: string,
): RecordedFile {
	return sha256 !== undefined
		? { $source: source, sha256 }
		: { $source: source }
}

/**
 * Derives every incoming file edge of a node directly from its stored `params`
 * in deterministic sorted-key order. Edges are never stored separately.
 */
export function extractEdges(toStep: number, params: unknown): Edge[] {
	const edges: Edge[] = []
	const visit = (value: unknown, path: (string | number)[]): void => {
		if (Array.isArray(value)) {
			for (let i = 0; i < value.length; i += 1) visit(value[i], [...path, i])
			return
		}
		if (!isRecord(value)) return
		if (isRecordedFile(value)) {
			edges.push({
				from: value.$source,
				fromSha256: value.sha256 ?? null,
				toStep,
				toPointer: pointerOf(path),
			})
			return
		}
		for (const key of Object.keys(value).sort()) {
			visit(value[key], [...path, key])
		}
	}
	visit(params, [])
	return edges
}

/** Compact label for one source in the `pica plan` report (masked for output). */
export function formatSourceLabel(source: FileSource): string {
	switch (source.kind) {
		case 'step':
			return source.pointer
				? `#${source.step}${source.pointer}`
				: `#${source.step}`
		case 'file': {
			const masked = mask(source.from)
			return masked.includes("'")
				? `file(${JSON.stringify(masked)})`
				: `file('${masked}')`
		}
		case 'job':
			return source.pointer ? `${source.jobId}${source.pointer}` : source.jobId
		default: {
			const _exhaustive: never = source
			return _exhaustive
		}
	}
}
