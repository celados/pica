import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'

import type { Ledger } from '../ledger/ledger.ts'
import type {
	EndReason,
	FingerprintNode,
	RunNodeOutcome,
	StoppedAt,
} from './fingerprint.ts'
import type { NodeRecord } from './store.ts'

import { dataDir } from '../paths.ts'
import { mask } from '../secrets.ts'
import { traceFingerprint } from './fingerprint.ts'
import {
	BoardStore,
	defaultBoardName,
	resolveBoardRoot,
	type BoardStoreOptions,
} from './store.ts'

// The detached reader has no access to configuration or resolved secrets.
// Redact while those are in scope, keeping the original inputs for identity.
function displayParams(params: Record<string, unknown>) {
	return JSON.stringify(params, (_, value: unknown) =>
		typeof value === 'string' ? mask(value) : value,
	)
}

type RecorderOptions = {
	command: 'plan' | 'run'
	code: string
	cwd: string
	projectConfigPath: string | null
	perRunNanoUsd: number
	boardName?: string | undefined
	runId: string | null
	pid?: number
	now?: () => number
	dbPath?: string
	storeOptions?: BoardStoreOptions
}

type RecordedNodeEntry = {
	seq: number
	statement: number | null
	model: string
	take: number
	params: Record<string, unknown>
	planKind: NodeRecord['planKind']
	quoteNanoUsd: number | null
	quoteBound: NodeRecord['quoteBound']
	unpricedReason: string | null
	dependsOnUpstream: boolean
	jobId: string | null
	attemptId: string | null
}

/**
 * Fault-tolerant trace recorder for `boards.db`.
 * Every operation swallows storage errors, disables further writes, and stores
 * at most one masked notice line so recording can never affect `plan` or `run`.
 */
export class TraceRecorder {
	#store: BoardStore | null = null
	#traceId: string | null = null
	readonly boardId: string | null = null
	#disabled = false
	#notice: string | null = null
	readonly #command: 'plan' | 'run'
	readonly #codeSha256: string
	readonly #now: () => number
	readonly #nodes = new Map<number, RecordedNodeEntry>()

	constructor(options: RecorderOptions) {
		this.#command = options.command
		this.#codeSha256 = createHash('sha256').update(options.code).digest('hex')
		this.#now = options.now ?? (() => Date.now())
		try {
			const dbPath = options.dbPath ?? join(dataDir(), 'boards.db')
			const cwd = realpathSync(options.cwd)
			const root = resolveBoardRoot(cwd, options.projectConfigPath)
			const custom = options.boardName?.trim()
			const name = custom || defaultBoardName(root)
			const store = new BoardStore(dbPath, options.storeOptions)
			this.#store = store
			const now = this.#now()
			const board = store.ensureBoard(root, name, now)
			this.boardId = board.id
			const trace = store.startTrace({
				boardId: board.id,
				command: options.command,
				code: mask(options.code),
				codeSha256: this.#codeSha256,
				cwd,
				perRunNanoUsd: options.perRunNanoUsd,
				runId: options.runId,
				pid: options.pid ?? process.pid,
				startedAt: now,
			})
			this.#traceId = trace.id
		} catch (error) {
			this.#fail(error)
		}
	}

	/** At most one notice line if `boards.db` could not be opened or written. */
	get notice(): string | null {
		return this.#notice
	}

	/** The recorded trace id, or null when recording was disabled. */
	get traceId(): string | null {
		return this.#traceId
	}

	recordNode(args: {
		seq: number
		model: string
		take: number
		params: Record<string, unknown>
		statement: number | null
		line: number | null
		variable: string | null
		title: string | null
		planKind: NodeRecord['planKind']
		quoteNanoUsd: number | null
		quoteBound: NodeRecord['quoteBound']
		unpricedReason: string | null
		allowedUnpriced: boolean
		dependsOnUpstream: boolean
		jobId: string | null
		attemptId: string | null
	}): void {
		if (this.#disabled || !this.#store || !this.#traceId) return
		const prev = this.#nodes.get(args.seq)
		this.#nodes.set(args.seq, {
			seq: args.seq,
			statement: args.statement,
			model: args.model,
			take: args.take,
			params: args.params,
			planKind: args.planKind ?? prev?.planKind ?? null,
			quoteNanoUsd: args.quoteNanoUsd ?? prev?.quoteNanoUsd ?? null,
			quoteBound: args.quoteBound ?? prev?.quoteBound ?? null,
			unpricedReason: args.unpricedReason,
			dependsOnUpstream: args.dependsOnUpstream,
			jobId: args.jobId ?? prev?.jobId ?? null,
			attemptId: args.attemptId ?? prev?.attemptId ?? null,
		})
		try {
			this.#store.recordNode({
				traceId: this.#traceId,
				seq: args.seq,
				model: args.model,
				take: args.take,
				paramsJson: displayParams(args.params),
				statement: args.statement,
				line: args.line,
				variable: args.variable,
				title: args.title === null ? null : mask(args.title),
				planKind: args.planKind,
				quoteNanoUsd: args.quoteNanoUsd,
				quoteBound: args.quoteBound,
				unpricedReason: args.unpricedReason,
				allowedUnpriced: args.allowedUnpriced,
				dependsOnUpstream: args.dependsOnUpstream,
				jobId: args.jobId,
				attemptId: args.attemptId,
			})
		} catch (error) {
			this.#fail(error)
		}
	}

	/** Overwrites statement, line, variable, title and params when an earlier duplicate call resolves later. */
	updateNodeOrigin(args: {
		seq: number
		params: Record<string, unknown>
		statement: number | null
		line: number | null
		variable: string | null
		title: string | null
	}): void {
		if (this.#disabled || !this.#store || !this.#traceId) return
		const entry = this.#nodes.get(args.seq)
		if (entry) {
			entry.params = args.params
			entry.statement = args.statement
		}
		try {
			this.#store.updateNodeOrigin({
				traceId: this.#traceId,
				seq: args.seq,
				paramsJson: displayParams(args.params),
				statement: args.statement,
				line: args.line,
				variable: args.variable,
				title: args.title === null ? null : mask(args.title),
			})
		} catch (error) {
			this.#fail(error)
		}
	}

	updateNodeAttempt(args: {
		seq: number
		jobId: string | null
		attemptId: string | null
		quoteNanoUsd?: number | null
		quoteBound?: NodeRecord['quoteBound']
	}): void {
		if (this.#disabled || !this.#store || !this.#traceId) return
		const entry = this.#nodes.get(args.seq)
		if (entry) {
			if (args.jobId !== null) entry.jobId = args.jobId
			if (args.attemptId !== null) entry.attemptId = args.attemptId
			if (args.quoteNanoUsd !== undefined && args.quoteNanoUsd !== null)
				entry.quoteNanoUsd = args.quoteNanoUsd
			if (args.quoteBound !== undefined && args.quoteBound !== null)
				entry.quoteBound = args.quoteBound
		}
		try {
			this.#store.updateNodeAttempt({
				traceId: this.#traceId,
				seq: args.seq,
				jobId: args.jobId,
				attemptId: args.attemptId,
				...(args.quoteNanoUsd !== undefined
					? { quoteNanoUsd: args.quoteNanoUsd }
					: {}),
				...(args.quoteBound !== undefined
					? { quoteBound: args.quoteBound }
					: {}),
			})
		} catch (error) {
			this.#fail(error)
		}
	}

	finish(args: {
		endReason: EndReason
		endCode: string | null
		stoppedAt: StoppedAt | null
		ledger?: Pick<Ledger, 'attempt'> | null
		/** When true (e.g. a quote did not finish in time), fingerprint stays null so it never matches. */
		incomplete?: boolean
	}): void {
		if (this.#disabled || !this.#store || !this.#traceId) {
			this.close()
			return
		}
		try {
			let fingerprint: string | null = null
			if (!args.incomplete) {
				const nodes: FingerprintNode[] = [...this.#nodes.values()].map(
					(entry) => {
						let outcome: RunNodeOutcome | null = null
						if (this.#command === 'run') {
							const attempt =
								entry.attemptId && args.ledger
									? args.ledger.attempt(entry.attemptId)
									: null
							if (attempt?.state === 'done') {
								outcome = { state: 'done', result: attempt.result }
							} else if (attempt?.state === 'failed') {
								outcome = {
									state: 'failed',
									kind: attempt.failure.kind,
									message: attempt.failure.message,
								}
							} else {
								outcome = {
									state: 'pending',
									attemptState: attempt?.state ?? null,
								}
							}
						}
						return {
							seq: entry.seq,
							statement: entry.statement,
							model: entry.model,
							take: entry.take,
							params: entry.params,
							planKind: entry.planKind,
							quoteNanoUsd: entry.quoteNanoUsd,
							quoteBound: entry.quoteBound,
							unpricedReason: entry.unpricedReason,
							dependsOnUpstream: entry.dependsOnUpstream,
							outcome,
						}
					},
				)
				fingerprint = traceFingerprint({
					command: this.#command,
					codeSha256: this.#codeSha256,
					endReason: args.endReason,
					endCode: args.endCode,
					stoppedAt: args.stoppedAt,
					nodes,
				})
			}
			this.#store.finishTrace({
				traceId: this.#traceId,
				endedAt: this.#now(),
				endReason: args.endReason,
				endCode: args.endCode,
				stoppedAt: args.stoppedAt,
				fingerprint,
			})
		} catch (error) {
			this.#fail(error)
		} finally {
			this.close()
		}
	}

	close(): void {
		if (!this.#store) return
		try {
			this.#store.close()
		} catch {
			// Closing must never affect the command.
		} finally {
			this.#store = null
		}
	}

	#fail(error: unknown): void {
		this.#disabled = true
		if (this.#notice === null) {
			const detail = mask(
				error instanceof Error ? error.message : String(error),
			)
			this.#notice = `Board recording skipped: ${detail}`
		}
		this.close()
	}
}
