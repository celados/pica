// The REPL host. A script may catch one failure only: a job that failed for
// good (`JOB_FAILED`), since it fails the same way in every run. Everything
// else ends the run here, out of the script's reach: a caught "not finished
// yet" would send the script on to its fallback model, and pay for it.
import type { JobRequest } from '@celados/pica-core/identity'

import { domainError } from '@celados/argc'
import { ReplError, type Call, type ReplHost } from '@celados/argc-repl'
import { isFileRef } from '@celados/pica-core/file'
import { identityOf } from '@celados/pica-core/identity'
import { isRecord } from '@celados/pica-core/pointer'

import type { Bench } from '../bench.ts'
import type { Outcome, Run } from '../run/executor.ts'

import { adviceOf, openBench, turnMs, usdOf, viewOf } from '../bench.ts'
import { ConfigError } from '../config/define.ts'
import { exportFile, exportJob } from '../export.ts'
import { mask } from '../secrets.ts'
import { ScriptFiles } from './files.ts'
import { RESERVED, prelude, VIEW } from './guest.ts'
import { lintScript } from './lint.ts'
import { rerunOf } from './program.ts'

type Turn = {
	bench: Bench
	run: Run
	files: ScriptFiles
	/** Jobs this run asked for, to notice one asked for twice. */
	asked: Set<string>
}

/** The program being run; a failed run says how to run it again. */
let program = ''

const CONTRACT = 'pica.d.ts::generate'

const badArguments = (message: string, hint: string) =>
	domainError('INVALID_CALL', message, { hint })

/** Any failure as the one that ends the run, with its own words where they are ours. */
function failureOf(cause: unknown): ReplError {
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

/** The script's params with every file as its hash. */
async function resolveFiles(
	turn: Turn,
	value: unknown,
	at: string,
	signal: AbortSignal,
): Promise<unknown> {
	if (Array.isArray(value))
		return await Promise.all(
			value.map(
				async (item, index) =>
					await resolveFiles(turn, item, `${at}[${index}]`, signal),
			),
		)
	if (!isRecord(value)) return value
	if (typeof value.$from === 'string')
		return { $file: await turn.files.hashOf(value.$from, signal) }
	if (isFileRef(value)) return { $file: value.$file }
	if (typeof value.$job === 'string')
		throw badArguments(
			`${at} is a whole job, not a file.`,
			'Pass one file of it: job.result.<field>, or job.assets[0].',
		)
	const entries = await Promise.all(
		Object.entries(value).map(
			async ([key, item]) =>
				[key, await resolveFiles(turn, item, `${at}.${key}`, signal)] as const,
		),
	)
	// A field set to undefined was not given.
	return Object.fromEntries(entries.filter(([, item]) => item !== undefined))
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

/** A finished job for the script; anything else stops the run or fails the job. */
function settle(call: Call<Turn>, outcome: Outcome) {
	const { bench, run } = call.context
	switch (outcome.kind) {
		case 'done': {
			const view = viewOf(bench, outcome)
			return { $job: view.id, ...view }
		}
		case 'failed':
			throw domainError('JOB_FAILED', outcome.message, {
				hint: `It fails the same way each time. Change the parameters or the model. To pay for the same again: pica job.retry ${outcome.attemptId}`,
				job: outcome.jobId,
				attempt: outcome.attemptId,
			})
		case 'stopped': {
			const { stop } = outcome
			run.seal(stop)
			return call.end(
				new ReplError(stop.code, mask(stop.message), {
					ref: CONTRACT,
					hint: adviceOf(stop, rerunOf(program)),
					retryable: stop.code === 'PENDING',
					data: {
						job: stop.jobId,
						...(stop.attemptId ? { attempt: stop.attemptId } : {}),
					},
				}),
			)
		}
		default: {
			const _exhaustive: never = outcome
			return _exhaustive
		}
	}
}

async function generate(call: Call<Turn>, args: readonly unknown[]) {
	const turn = call.context
	const [model, params, options] = args
	if (typeof model !== 'string' || !isRecord(params ?? {}))
		throw badArguments(
			'generate(model, params, { take? }) takes a model id and an object.',
			"For example: generate('fal:fal-ai/flux/schnell', { prompt: '…' })",
		)
	const request: JobRequest = {
		model,
		input: (await resolveFiles(
			turn,
			params ?? {},
			'params',
			call.signal,
		)) as Record<string, unknown>,
		take: takeOf(options),
	}
	const { id } = await identityOf(request)
	if (turn.asked.has(id))
		call.notice(
			`${id} was asked for twice and is one job. For another draw: generate(model, params, { take: ${request.take + 1} }).`,
		)
	turn.asked.add(id)
	const { ledger } = turn.bench
	const before = ledger.current(id)
	// What was accepted once stays valid, whatever the vendor changes later.
	if (!before) await turn.bench.validate(request, call.signal)
	call.check()
	const outcome = await turn.run.generate(request)
	if (outcome.kind === 'done' && before?.id !== outcome.attemptId) {
		const usd = usdOf(outcome.costNanoUsd)
		call.notice(`${id} is new${usd === null ? '' : `, $${usd}`}.`)
	}
	return settle(call, outcome)
}

async function dispatch(
	op: string,
	args: readonly unknown[],
	call: Call<Turn>,
): Promise<unknown> {
	const { bench, files, run } = call.context
	switch (op) {
		case 'generate':
			return await generate(call, args)
		case 'job': {
			const id = String(args[0])
			if (!bench.ledger.request(id))
				throw domainError('JOB_NOT_FOUND', `There is no ${id} here.`, {
					hint: "Find it: pica query --sql 'SELECT id, model, prompt FROM jobs ORDER BY created_at DESC LIMIT 20'",
				})
			return settle(call, await run.follow(id))
		}
		case 'job.pull': {
			const [id, dir] = args as [string, string | undefined]
			const attempt = bench.ledger.current(id)
			if (attempt?.state !== 'done') throw new Error(`${id} is not finished.`)
			const pulled = await exportJob(
				bench,
				{ id, result: attempt.result },
				dir ?? undefined,
				files.read,
			)
			return pulled.map(({ sha256, ...file }) => ({ ...file, $file: sha256 }))
		}
		case 'file.pull': {
			const [ref, to] = args as [Record<string, string>, unknown]
			if (typeof to !== 'string' || !to)
				throw badArguments(
					'file.pull(path) takes the path to write.',
					'job.pull() names the files itself.',
				)
			const hash = ref.$file ?? (await files.hashOf(ref.$from!, call.signal))
			const { sha256, ...file } = await exportFile(bench, hash, to, files.read)
			return { ...file, $file: sha256 }
		}
		default:
			throw new ReplError('UNKNOWN_OPERATION', `Unknown operation ${op}.`)
	}
}

const isJobFailure = (cause: unknown) =>
	(cause as { body?: { code?: unknown } } | null)?.body?.code === 'JOB_FAILED'

const host: ReplHost<Turn> = {
	async context() {
		const bench = await openBench(process.cwd())
		const run = bench.run()
		// Whatever this machine paid for is brought home by whoever runs next.
		void run.harvest().catch(() => {})
		return { bench, run, files: new ScriptFiles(bench), asked: new Set() }
	},
	mask,
	lint(input) {
		program = input.code
		lintScript(input.ast)
	},
	get limits() {
		const ms = turnMs()
		// After an end, jobs already sent are still followed until the deadline.
		return { timeoutMs: ms, endGraceMs: ms, maxCalls: 4096 }
	},
	describeError: failureOf,
	sandboxHint:
		"A script has no imports, files or network: generate(), file('./path' or 'https://…') and job() are all there is.",
	guest: {
		prelude,
		reserved: RESERVED,
		view: VIEW,
		async dispatch(op, args, call) {
			try {
				return await dispatch(op, args, call)
			} catch (cause) {
				if (isJobFailure(cause)) throw cause
				const failure = failureOf(cause)
				call.context.run.seal({ code: 'NOT_SENT', message: failure.message })
				return call.end(failure)
			}
		},
	},
}

export default host
