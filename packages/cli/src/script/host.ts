// The script run host. A script may catch one failure only: a job that failed for
// good (`JOB_FAILED`), since it fails the same way in every run. Everything
// else ends the run here, out of the script's reach: a caught "not finished
// yet" would send the script on to its fallback model, and pay for it.
import type { JobRequest } from '@celados/pica-core/identity'

import { ReplError, type Call, type ReplHost } from '@celados/argc-repl'
import { filesOf } from '@celados/pica-core/file'
import { identityOf } from '@celados/pica-core/identity'

import type { Bench } from '../bench.ts'
import type { Outcome, Run } from '../run/executor.ts'

import { adviceOf, openBench, turnMs, usdOf, viewOf } from '../bench.ts'
import { exportFile, exportJob } from '../export.ts'
import { mask } from '../secrets.ts'
import {
	badArguments,
	CONTRACT,
	failureOf,
	isJobFailure,
	jobFailedError,
	jobNotFoundError,
	parseGenerateArgs,
	resolveParams,
	SANDBOX_HINT,
} from './common.ts'
import { ScriptFiles } from './files.ts'
import { prelude, RESERVED, VIEW } from './guest.ts'
import { lintScript } from './lint.ts'
import { rerunOf } from './program.ts'

type Turn = {
	bench: Bench
	run: Run
	files: ScriptFiles
	/** Jobs this run asked for, to notice one asked for twice. */
	asked: Set<string>
}

/** A finished job for the script; anything else stops the run or fails the job. */
function settle(call: Call<Turn>, outcome: Outcome, code: string) {
	const { bench, run } = call.context
	switch (outcome.kind) {
		case 'done': {
			const view = viewOf(bench, outcome)
			return { $job: view.id, ...view }
		}
		case 'failed':
			throw jobFailedError({
				model: bench.ledger.request(outcome.jobId)?.model ?? null,
				jobId: outcome.jobId,
				attemptId: outcome.attemptId,
				message: outcome.message,
			})
		case 'stopped': {
			const { stop } = outcome
			run.seal(stop)
			return call.end(
				new ReplError(stop.code, mask(stop.message), {
					ref: CONTRACT,
					hint: adviceOf(stop, rerunOf(code)),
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

async function generate(
	call: Call<Turn>,
	args: readonly unknown[],
	code: string,
) {
	const turn = call.context
	const { model, params, take } = parseGenerateArgs(args)
	const request: JobRequest = {
		model,
		input: (await resolveParams(
			turn.files,
			params,
			'params',
			call.signal,
		)) as Record<string, unknown>,
		take,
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
	if (outcome.kind === 'done') {
		const { count, reason } = turn.run.uncopied(filesOf(outcome.result))
		if (count > 0)
			call.notice(
				`${id}: ${count} file(s) not copied to storage yet${reason ? ` (${mask(reason)})` : ''}. They are safe here; \`pica job.wait\` copies them.`,
			)
	}
	return settle(call, outcome, code)
}

async function dispatch(
	op: string,
	args: readonly unknown[],
	call: Call<Turn>,
	code: string,
): Promise<unknown> {
	const { bench, files, run } = call.context
	switch (op) {
		case 'generate':
			return await generate(call, args, code)
		case 'job': {
			const id = String(args[0])
			if (!bench.ledger.request(id)) throw jobNotFoundError(id)
			return settle(call, await run.follow(id), code)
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

export function createRunHost(code: string): ReplHost<Turn> {
	return {
		async context() {
			const bench = await openBench(process.cwd())
			const run = bench.run()
			// Whatever this machine paid for is brought home by whoever runs next.
			void run.harvest().catch(() => {})
			return { bench, run, files: new ScriptFiles(bench), asked: new Set() }
		},
		mask,
		lint(input) {
			lintScript(input.ast)
		},
		get limits() {
			const ms = turnMs()
			// After an end, jobs already sent are still followed until the deadline.
			return { timeoutMs: ms, endGraceMs: ms, maxCalls: 4096 }
		},
		describeError: failureOf,
		sandboxHint: SANDBOX_HINT,
		guest: {
			prelude,
			reserved: RESERVED,
			view: VIEW,
			async dispatch(op, args, call) {
				try {
					return await dispatch(op, args, call, code)
				} catch (cause) {
					if (isJobFailure(cause)) throw cause
					const failure = failureOf(cause)
					call.context.run.seal({ code: 'NOT_SENT', message: failure.message })
					return call.end(failure)
				}
			},
		},
	}
}
