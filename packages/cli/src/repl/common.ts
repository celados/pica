// Shared validation, error classification and parameter resolution for `repl` and `plan`.
import { domainError } from '@celados/argc'
import { ReplError } from '@celados/argc-repl'
import { isFileRef } from '@celados/pica-core/file'
import { isRecord } from '@celados/pica-core/pointer'

import type { ScriptFiles } from './files.ts'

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

/** The script's params with every file as its hash (or placeholder in `plan`). */
export async function resolveParams(
	files: ScriptFiles,
	value: unknown,
	at: string,
	signal: AbortSignal,
	placeholder?: (id: string) => Record<string, unknown>,
): Promise<unknown> {
	if (Array.isArray(value))
		return await Promise.all(
			value.map(
				async (item, index) =>
					await resolveParams(
						files,
						item,
						`${at}[${index}]`,
						signal,
						placeholder,
					),
			),
		)
	if (!isRecord(value)) return value
	if (typeof value.$from === 'string')
		return { $file: await files.hashOf(value.$from, signal) }
	if (isFileRef(value)) return { $file: value.$file }
	if (typeof value.$placeholder === 'string' && placeholder)
		return placeholder(value.$placeholder)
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
					await resolveParams(files, item, `${at}.${key}`, signal, placeholder),
				] as const,
		),
	)
	// A field set to undefined was not given.
	return Object.fromEntries(entries.filter(([, item]) => item !== undefined))
}
