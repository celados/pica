// Shared validation, error classification and parameter resolution for `run` and `plan`.
import { domainError } from '@celados/argc'
import { ReplError } from '@celados/argc-repl'
import { isFileRef } from '@celados/pica-core/file'
import { isRecord, pointerOf } from '@celados/pica-core/pointer'

import type { FileSource, JobSource } from '../boards/provenance.ts'
import type { ScriptFiles } from './files.ts'

import { parseFileSource, recordedFile } from '../boards/provenance.ts'
import { ConfigError } from '../config/define.ts'
import { mask } from '../secrets.ts'

export const CONTRACT = 'pica.d.ts::generate'

export const SANDBOX_HINT =
	"A script has no imports, files or network: generate(), file('./path' or 'https://…') and job() are all there is."

export const badArguments = (message: string, hint: string) =>
	domainError('INVALID_CALL', message, { hint })

/** The vendor turned the model itself off, in its own words. */
const WITHDRAWN =
	/\b(?:endpoint|model|application)\b[^.]*\b(?:deprecated|no longer available|retired|sunset|discontinued)\b/iu

export const jobFailedError = (failed: {
	model: string | null
	jobId: string
	attemptId: string
	message: string
}) =>
	domainError(
		'JOB_FAILED',
		failed.model ? `${failed.model}: ${failed.message}` : failed.message,
		{
			hint: WITHDRAWN.test(failed.message)
				? 'The vendor turned this model off; no parameters bring it back. Pick another: pica query --sql "SELECT id, name, default_usd FROM models WHERE task = \'text-to-image\' ORDER BY popularity_rank LIMIT 5" (with your task)'
				: `It fails the same way each time. Change the parameters or the model. To pay for the same again: pica job.retry --attempt ${failed.attemptId}`,
			job: failed.jobId,
			attempt: failed.attemptId,
		},
	)

export const jobNotFoundError = (id: string) =>
	domainError('JOB_NOT_FOUND', `There is no ${id} here.`, {
		hint: "Find it: pica query --sql 'SELECT id, model, prompt FROM jobs ORDER BY created_at DESC LIMIT 20'",
	})

export const isJobFailure = (cause: unknown) =>
	(cause as { body?: { code?: unknown } } | null)?.body?.code === 'JOB_FAILED'

/** Any failure as the one that ends the run, with its own words where they are ours. */
export function failureOf(cause: unknown): ReplError {
	if (cause instanceof ReplError) return cause
	if (cause instanceof ConfigError)
		return new ReplError('CONFIG_INVALID', cause.message, {
			ref: 'config.d.ts::definePica',
			hint: "Its fields: pica @doc.peek 'config.d.ts'",
		})
	const body = (cause as { body?: Record<string, unknown> } | null)?.body
	const message = mask(cause instanceof Error ? cause.message : String(cause))
	return new ReplError(
		typeof body?.code === 'string' ? body.code : 'FAILED',
		message,
		{
			ref: CONTRACT,
			...(typeof body?.hint === 'string' ? { hint: body.hint } : {}),
		},
	)
}

function takeOf(options: unknown): number {
	if (options === undefined || options === null) return 0
	const known =
		isRecord(options) && Object.keys(options).every((k) => k === 'take')
	const take = isRecord(options) ? (options.take ?? 0) : null
	if (known && Number.isSafeInteger(take) && (take as number) >= 0)
		return take as number
	throw badArguments(
		'The third argument is { take?: 0, 1, 2, … }.',
		"The model's own parameters go in the second.",
	)
}

export function parseGenerateArgs(args: readonly unknown[]): {
	model: string
	params: Record<string, unknown>
	take: number
} {
	const [model, params, options] = args
	if (typeof model !== 'string' || !isRecord(params ?? {}))
		throw badArguments(
			'generate(model, params, { take? }) takes a model id and an object.',
			"For example: generate('fal:fal-ai/flux/schnell', { prompt: '…' })",
		)
	return {
		model,
		params: (params ?? {}) as Record<string, unknown>,
		take: takeOf(options),
	}
}

type ResolvedParams = {
	/** Clean params with only `{ $file }` — never carries provenance. */
	input: Record<string, unknown>
	/** Provenance-annotated params for `boards.db` (`{ $source, sha256? }`). */
	recorded: Record<string, unknown>
}

type PlaceholderResolution = {
	$file: string
	source: FileSource
}

async function resolveValue(
	files: ScriptFiles,
	value: unknown,
	at: string,
	signal: AbortSignal,
	placeholder?: (id: string) => PlaceholderResolution,
): Promise<{ input: unknown; recorded: unknown }> {
	if (Array.isArray(value)) {
		const items = await Promise.all(
			value.map(
				async (item, index) =>
					await resolveValue(
						files,
						item,
						`${at}[${index}]`,
						signal,
						placeholder,
					),
			),
		)
		return {
			input: items.map((item) => item.input),
			recorded: items.map((item) => item.recorded),
		}
	}
	if (!isRecord(value)) return { input: value, recorded: value }
	if (typeof value.$from === 'string') {
		const sha256 = await files.hashOf(value.$from, signal)
		const source = parseFileSource(value.$source) ?? {
			kind: 'file' as const,
			from: value.$from,
		}
		return {
			input: { $file: sha256 },
			recorded: recordedFile(source, sha256),
		}
	}
	if (isFileRef(value)) {
		const raw: Record<string, unknown> = value
		const source = parseFileSource(raw.$source) ?? {
			kind: 'file' as const,
			from: `sha256:${value.$file}`,
		}
		return {
			input: { $file: value.$file },
			recorded: recordedFile(source, value.$file),
		}
	}
	if (typeof value.$placeholder === 'string' && placeholder) {
		const resolved = placeholder(value.$placeholder)
		return {
			input: { $file: resolved.$file },
			recorded: recordedFile(resolved.source),
		}
	}
	if (typeof value.$job === 'string')
		throw badArguments(
			`${at} is a whole job, not a file.`,
			'Pass one file of it: job.result.<field>, or job.assets[0].',
		)
	const entries = await Promise.all(
		Object.entries(value).map(
			async ([key, item]) =>
				[
					key,
					await resolveValue(files, item, `${at}.${key}`, signal, placeholder),
				] as const,
		),
	)
	// A field set to undefined was not given.
	const defined = entries.filter(([, item]) => item.input !== undefined)
	return {
		input: Object.fromEntries(defined.map(([key, item]) => [key, item.input])),
		recorded: Object.fromEntries(
			defined.map(([key, item]) => [key, item.recorded]),
		),
	}
}

/**
 * Resolves the script's params into two strictly separated shapes:
 * - `input`: clean `{ $file }` refs for job identity, ledger and providers
 * - `recorded`: `{ $source, sha256? }` refs for `boards.db` and `plan` sources
 */
export async function resolveParams(
	files: ScriptFiles,
	params: Record<string, unknown>,
	at: string,
	signal: AbortSignal,
	placeholder?: (id: string) => PlaceholderResolution,
): Promise<ResolvedParams> {
	const resolved = await resolveValue(files, params, at, signal, placeholder)
	return {
		input: resolved.input as Record<string, unknown>,
		recorded: resolved.recorded as Record<string, unknown>,
	}
}

/** Builds a provenance `FileSource` for a file at `pointer` inside `jobSource`. */
export function fileSourceOf(
	jobSource: JobSource,
	pointer: string,
): FileSource {
	return jobSource.kind === 'step'
		? { kind: 'step', step: jobSource.step, pointer }
		: { kind: 'job', jobId: jobSource.jobId, pointer }
}

/**
 * Walks a finished job's `result`, converting each `FileRef` via `makeFile`
 * with its RFC 6901 JSON Pointer and collecting each distinct file once into
 * `assets` in first-seen order (matching 3.1.0 `filesOf(result)`), tagged with
 * the pointer of its first occurrence.
 */
export function hydrateJobResult(
	doc: unknown,
	makeFile: (sha256: string, pointer: string, extra?: unknown) => unknown,
): { result: unknown; assets: unknown[] } {
	const assets: unknown[] = []
	const seen = new Set<string>()
	const visit = (value: unknown, segments: (string | number)[]): unknown => {
		if (Array.isArray(value))
			return value.map((item, index) => visit(item, [...segments, index]))
		if (!isRecord(value)) return value
		if (isFileRef(value)) {
			const raw: Record<string, unknown> = value
			const pointer = pointerOf(segments)
			if (!seen.has(value.$file)) {
				seen.add(value.$file)
				assets.push(makeFile(value.$file, pointer))
			}
			return makeFile(value.$file, pointer, raw.extra)
		}
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				visit(item, [...segments, key]),
			]),
		)
	}
	return { result: visit(doc, []), assets }
}
