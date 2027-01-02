// The script run host. A script may catch one failure only: a job that failed for
// good (`JOB_FAILED`), since it fails the same way in every run. Everything
// else ends the run here, out of the script's reach: a caught "not finished
// yet" would send the script on to its fallback model, and pay for it.
import type { JobRequest } from '@celados/pica-core/identity'

import { ReplError, type Call, type ReplHost } from '@celados/argc-repl'
import { filesOf } from '@celados/pica-core/file'
import { identityOf } from '@celados/pica-core/identity'
import { filesAt } from '@celados/pica-core/result'
import { randomUUID } from 'node:crypto'

import type { Bench } from '../bench.ts'
import type { EndReason } from '../boards/fingerprint.ts'
import type { JobSource } from '../boards/provenance.ts'
import type { StatementInfo } from '../boards/statements.ts'
import type { BoardStoreOptions } from '../boards/store.ts'
import type { Attempt } from '../ledger/ledger.ts'
import type { Outcome, Run } from '../run/executor.ts'

import {
	adviceOf,
	nano,
	openBench,
	storedFile,
	turnMs,
	usdOf,
} from '../bench.ts'
import { parseFileSource, parseJobSource } from '../boards/provenance.ts'
import { TraceRecorder } from '../boards/recorder.ts'
import { extractStatements, nextSite, titleOf } from '../boards/statements.ts'
import { exportFile, exportJob } from '../export.ts'
import { mask } from '../secrets.ts'
import {
	badArguments,
	CONTRACT,
	failureOf,
	fileSourceOf,
	hydrateJobResult,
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

export type RunTraceState = {
	recorder: TraceRecorder | null
	bench: Bench | null
	finished: boolean
}

type RunHostOptions = {
	cwd?: string
	board?: string | undefined
	state?: RunTraceState
	onTrace?: (recorder: TraceRecorder) => Promise<void>
	/** Set to false to run with graph recording disabled (for parity tests). */
	record?: boolean
	boardsDbPath?: string
	boardStoreOptions?: BoardStoreOptions
	/** Test seam: provide an in-memory bench instead of opening config/ledger on disk. */
	openBench?: (cwd: string) => Promise<Bench>
	/** Test seam: skip background harvest of unrelated jobs in isolated tests. */
	skipHarvest?: boolean
}

type NodeSlot = {
	/** 1-based node seq assigned when first registered (stays fixed even if an earlier duplicate arrives later). */
	seq: number
	/** Smallest call-order sequence seen for this job id: owns line, variable, title and recorded params. */
	ownerCallSeq: number
	recorded: boolean
}

type Turn = {
	bench: Bench
	run: Run
	files: ScriptFiles
	/** What this run put where: two things at one path would lose the first. */
	written: Map<string, string>
	recorder: TraceRecorder | null
	statements: StatementInfo[]
	/** Distinct job id -> node slot in this trace. */
	nodeByJobId: Map<string, NodeSlot>
	/** Latest attempt notified by the executor per seq, in case it arrives before `recordNode`. */
	attemptBySeq: Map<number, Attempt>
	nextSeq: number
	board: string | undefined
}

/** Classifies a run turn's ending for `boards.db`. */
function runEndOf(error: ReplError | undefined): {
	endReason: EndReason
	endCode: string | null
} {
	if (!error) return { endReason: 'done', endCode: null }
	if (error.code === 'BUDGET_EXCEEDED')
		return { endReason: 'budget', endCode: error.code }
	if (error.code === 'PENDING' || error.code === 'INTERRUPTED')
		return { endReason: 'interrupted', endCode: error.code }
	return { endReason: 'error', endCode: error.code }
}

/** Finalizes the trace recorded for a `run` turn, if one was opened. */
export function finishRunTrace(
	state: RunTraceState,
	error: ReplError | undefined,
): void {
	if (state.finished) return
	state.finished = true
	try {
		if (!state.recorder) return
		const { endReason, endCode } = runEndOf(error)
		state.recorder.finish({
			endReason,
			endCode,
			stoppedAt: null,
			ledger: state.bench?.ledger ?? null,
		})
	} finally {
		state.bench?.close?.()
	}
}

function guestJobView(
	bench: Bench,
	done: Outcome & { kind: 'done' },
	jobSource: JobSource,
) {
	const fileOf = (sha256: string, pointer: string, extra?: unknown) => {
		const { sha256: $file, ...facts } = storedFile(bench, sha256)
		return {
			...(extra as object | undefined),
			...facts,
			$file,
			$source: fileSourceOf(jobSource, pointer),
		}
	}
	const { result, assets } = hydrateJobResult(done.result, fileOf)
	return {
		$job: done.jobId,
		$jobSource: jobSource,
		id: done.jobId,
		result,
		assets,
		costUsd: usdOf(done.costNanoUsd),
	}
}

/** A finished job for the script; anything else stops the run or fails the job. */
function settle(
	call: Call<Turn>,
	outcome: Outcome,
	code: string,
	jobSource: JobSource,
) {
	const { bench, run, board } = call.context
	switch (outcome.kind) {
		case 'done':
			return guestJobView(bench, outcome, jobSource)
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
					hint: adviceOf(stop, rerunOf(code, board)),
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
	// Assign call-order seq immediately so independent calls never wait in line.
	const candidateSeq = ++turn.nextSeq
	const stmt = nextSite(turn.statements[call.statement])
	const { model, params, take } = parseGenerateArgs(args)
	const resolved = await resolveParams(
		turn.files,
		params,
		'params',
		call.signal,
	)
	const request: JobRequest = { model, input: resolved.input, take }
	const { id } = await identityOf(request)

	// Claim the job id synchronously before any await, just like `asked`.
	// The earliest call in call order owns line, variable, title and recorded params.
	const existing = turn.nodeByJobId.get(id)
	const duplicate = existing !== undefined
	let slot: NodeSlot
	if (duplicate) {
		slot = existing
		if (candidateSeq < slot.ownerCallSeq) slot.ownerCallSeq = candidateSeq
		call.notice(
			`${id} was asked for twice and is one job. For another draw: generate(model, params, { take: ${request.take + 1} }).`,
		)
	} else {
		slot = { seq: candidateSeq, ownerCallSeq: candidateSeq, recorded: false }
		turn.nodeByJobId.set(id, slot)
	}
	const { seq } = slot

	const { ledger } = turn.bench
	const before = ledger.current(id)
	// What was accepted once stays valid, whatever the vendor changes later.
	if (!before) await turn.bench.validate(request, call.signal)
	call.check()

	const { recorder } = turn
	if (recorder) {
		const statement = Number.isInteger(call.statement) ? call.statement : null
		const line = stmt?.line ?? null
		const variable = stmt?.variable ?? null
		const title = titleOf(stmt, resolved.input)
		if (!slot.recorded) {
			slot.recorded = true
			const known = turn.attemptBySeq.get(seq) ?? before
			recorder.recordNode({
				seq,
				model,
				take,
				params: resolved.recorded,
				statement,
				line,
				variable,
				title,
				planKind: null,
				quoteNanoUsd: known?.price?.quote.nanoUsd ?? null,
				quoteBound: known?.price?.quote.bound ?? null,
				unpricedReason: null,
				allowedUnpriced: turn.bench.budget.allowUnpriced.includes(model),
				dependsOnUpstream: false,
				jobId: id,
				attemptId: known?.id ?? null,
			})
		} else if (slot.ownerCallSeq === candidateSeq) {
			recorder.updateNodeOrigin({
				seq,
				params: resolved.recorded,
				statement,
				line,
				variable,
				title,
			})
		}
	}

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
	return settle(call, outcome, code, { kind: 'step', step: seq })
}

async function dispatch(
	op: string,
	args: readonly unknown[],
	call: Call<Turn>,
	code: string,
): Promise<unknown> {
	const { bench, files, run, written } = call.context
	const touched = { read: files.read, written }
	switch (op) {
		case 'generate':
			return await generate(call, args, code)
		case 'job': {
			const id = String(args[0])
			if (!bench.ledger.request(id)) throw jobNotFoundError(id)
			return settle(call, await run.follow(id), code, {
				kind: 'job',
				jobId: id,
			})
		}
		case 'job.pull': {
			const [id, dir, rawJobSource] = args as [
				string,
				string | undefined,
				unknown,
			]
			const attempt = bench.ledger.current(id)
			if (attempt?.state !== 'done') throw new Error(`${id} is not finished.`)
			const jobSource = parseJobSource(rawJobSource) ?? {
				kind: 'job' as const,
				jobId: id,
			}
			const pointers = filesAt(attempt.result).map((each) => each.pointer)
			const pulled = await exportJob(
				bench,
				{ id, result: attempt.result },
				dir ?? undefined,
				touched,
			)
			return pulled.map(({ sha256, ...file }, index) => ({
				...file,
				$file: sha256,
				...(pointers[index] !== undefined
					? { $source: fileSourceOf(jobSource, pointers[index]!) }
					: {}),
			}))
		}
		case 'file.pull': {
			const [ref, to] = args as [Record<string, unknown>, unknown]
			if (typeof to !== 'string' || !to)
				throw badArguments(
					'file.pull(path) takes the path to write.',
					'job.pull() names the files itself.',
				)
			const hash =
				typeof ref.$file === 'string'
					? ref.$file
					: await files.hashOf(String(ref.$from), call.signal)
			const source =
				parseFileSource(ref.$source) ??
				(typeof ref.$from === 'string'
					? { kind: 'file' as const, from: ref.$from }
					: { kind: 'file' as const, from: `sha256:${hash}` })
			const { sha256, ...file } = await exportFile(bench, hash, to, touched)
			return { ...file, $file: sha256, $source: source }
		}
		default:
			throw new ReplError('UNKNOWN_OPERATION', `Unknown operation ${op}.`)
	}
}

export function createRunHost(
	code: string,
	options: RunHostOptions = {},
): ReplHost<Turn> {
	let statements: StatementInfo[] = []
	return {
		async context() {
			const cwd = options.cwd ?? process.cwd()
			const bench = await (options.openBench ?? openBench)(cwd)
			const nodeByJobId = new Map<string, NodeSlot>()
			const attemptBySeq = new Map<number, Attempt>()
			const runId = `run_${randomUUID()}`
			// Open the recorder before `bench.run()` so a locked `boards.db`
			// never consumes the run's wait deadline.
			const recorder =
				options.record !== false
					? new TraceRecorder({
							command: 'run',
							code,
							cwd,
							projectConfigPath: bench.projectConfig,
							perRunNanoUsd: nano(bench.budget.perRunUsd),
							boardName: options.board,
							runId,
							...(options.boardsDbPath ? { dbPath: options.boardsDbPath } : {}),
							...(options.boardStoreOptions
								? { storeOptions: options.boardStoreOptions }
								: {}),
						})
					: null
			if (recorder) await options.onTrace?.(recorder)
			const run = bench.run({
				runId,
				onAttempt: (attempt) => {
					const slot = nodeByJobId.get(attempt.jobId)
					if (!slot || !recorder) return
					attemptBySeq.set(slot.seq, attempt)
					recorder.updateNodeAttempt({
						seq: slot.seq,
						jobId: attempt.jobId,
						attemptId: attempt.id,
						quoteNanoUsd: attempt.price?.quote.nanoUsd ?? null,
						quoteBound: attempt.price?.quote.bound ?? null,
					})
				},
			})
			if (options.state) {
				options.state.bench = bench
				options.state.recorder = recorder
			}
			// Whatever this machine paid for is brought home by whoever runs next.
			if (!options.skipHarvest) {
				void run.harvest().catch(() => {})
			}
			return {
				bench,
				run,
				files: new ScriptFiles(bench),
				written: new Map(),
				recorder,
				statements,
				nodeByJobId,
				attemptBySeq,
				nextSeq: 0,
				board: options.board,
			}
		},
		mask,
		lint(input) {
			lintScript(input.ast)
			try {
				statements = extractStatements(input.code, input.ast)
			} catch {
				statements = []
			}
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
