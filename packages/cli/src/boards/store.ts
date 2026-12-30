import { Database, SQLiteError } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import type { EndReason, StoppedAt } from './fingerprint.ts'

import { Reviews } from './reviews.ts'
import { BOARD_SCHEMA, BOARD_SCHEMA_VERSION, REVIEWS_V2 } from './schema.ts'

type BoardRecord = {
	id: string
	root: string
	name: string
	createdAt: number
	updatedAt: number
}

type TraceRecord = {
	id: string
	boardId: string
	command: 'plan' | 'run'
	code: string
	codeSha256: string
	cwd: string
	perRunNanoUsd: number
	runId: string | null
	pid: number
	fingerprint: string | null
	stoppedAt: StoppedAt | null
	startedAt: number
	endedAt: number | null
	endReason: EndReason | null
	endCode: string | null
}

export type NodeRecord = {
	traceId: string
	seq: number
	model: string
	take: number
	params: Record<string, unknown>
	statement: number | null
	line: number | null
	variable: string | null
	title: string | null
	planKind: 'hit' | 'running' | 'known' | 'estimated' | 'failed' | null
	quoteNanoUsd: number | null
	quoteBound: 'exact' | 'upper' | 'estimate' | null
	unpricedReason: string | null
	allowedUnpriced: boolean
	dependsOnUpstream: boolean
	jobId: string | null
	attemptId: string | null
}

export type BoardStoreOptions = {
	readOnly?: boolean
	busyTimeoutMs?: number
}

const DEFAULT_BUSY_MS = 1000

const useWal = (db: Database, timeoutMs: number) => {
	const until = performance.now() + timeoutMs
	for (;;) {
		try {
			db.run('PRAGMA journal_mode = WAL')
			return
		} catch (error) {
			const busy =
				error instanceof SQLiteError && error.code?.startsWith('SQLITE_BUSY')
			if (!busy || performance.now() > until) throw error
			Bun.sleepSync(5)
		}
	}
}

/**
 * Resolves the board's `root` directory per live-review §5:
 * project `pica.config.ts` directory -> nearest Git root -> current directory.
 */
export function resolveBoardRoot(
	cwd: string,
	projectConfigPath: string | null,
): string {
	if (projectConfigPath !== null) {
		return realpathSync(dirname(projectConfigPath))
	}
	const start = realpathSync(cwd)
	for (let dir = start; ; dir = dirname(dir)) {
		if (existsSync(join(dir, '.git'))) return dir
		const parent = dirname(dir)
		if (parent === dir) return start
	}
}

/** Default board name: the basename of its `root` directory. */
export function defaultBoardName(root: string): string {
	return basename(root) || root
}

/** Recognizes running, killed, or ended traces (live-review §5). */
export function traceStatus(
	trace: Pick<TraceRecord, 'endedAt' | 'endReason' | 'pid'>,
	alive: (pid: number) => boolean = isAlive,
): 'running' | 'killed' | EndReason {
	if (trace.endReason !== null) return trace.endReason
	return alive(trace.pid) ? 'running' : 'killed'
}

export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM'
	}
}

type BoardRow = {
	id: string
	root: string
	name: string
	created_at: number
	updated_at: number
}

type TraceRow = {
	id: string
	board_id: string
	command: 'plan' | 'run'
	code: string
	code_sha256: string
	cwd: string
	per_run_nano_usd: number
	run_id: string | null
	pid: number
	fingerprint: string | null
	stopped_at: string | null
	started_at: number
	ended_at: number | null
	end_reason: EndReason | null
	end_code: string | null
}

type NodeRow = {
	trace_id: string
	seq: number
	model: string
	take: number
	params: string
	statement: number | null
	line: number | null
	variable: string | null
	title: string | null
	plan_kind: NodeRecord['planKind']
	quote_nano_usd: number | null
	quote_bound: NodeRecord['quoteBound']
	unpriced_reason: string | null
	allowed_unpriced: number
	depends_on_upstream: number
	job_id: string | null
	attempt_id: string | null
}

const boardOf = (row: BoardRow): BoardRecord => ({
	id: row.id,
	root: row.root,
	name: row.name,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
})

const traceOf = (row: TraceRow): TraceRecord => ({
	id: row.id,
	boardId: row.board_id,
	command: row.command,
	code: row.code,
	codeSha256: row.code_sha256,
	cwd: row.cwd,
	perRunNanoUsd: row.per_run_nano_usd,
	runId: row.run_id,
	pid: row.pid,
	fingerprint: row.fingerprint,
	stoppedAt:
		row.stopped_at === null ? null : (JSON.parse(row.stopped_at) as StoppedAt),
	startedAt: row.started_at,
	endedAt: row.ended_at,
	endReason: row.end_reason,
	endCode: row.end_code,
})

const nodeOf = (row: NodeRow): NodeRecord => ({
	traceId: row.trace_id,
	seq: row.seq,
	model: row.model,
	take: row.take,
	params: JSON.parse(row.params) as Record<string, unknown>,
	statement: row.statement,
	line: row.line,
	variable: row.variable,
	title: row.title,
	planKind: row.plan_kind,
	quoteNanoUsd: row.quote_nano_usd,
	quoteBound: row.quote_bound,
	unpricedReason: row.unpriced_reason,
	allowedUnpriced: row.allowed_unpriced === 1,
	dependsOnUpstream: row.depends_on_upstream === 1,
	jobId: row.job_id,
	attemptId: row.attempt_id,
})

/** SQLite store for `boards.db` (boards, traces, nodes and reviews). */
export class BoardStore {
	readonly #db: Database
	readonly reviews: Reviews

	constructor(path: string, options: BoardStoreOptions = {}) {
		const busyMs = options.busyTimeoutMs ?? DEFAULT_BUSY_MS
		if (options.readOnly) {
			this.#db = new Database(path, { readonly: true, strict: true })
			this.#db.run(`PRAGMA busy_timeout = ${busyMs}`)
			const version = this.#db
				.query<{ user_version: number }, []>('PRAGMA user_version')
				.get()?.user_version
			if (
				version === undefined ||
				version < 1 ||
				version > BOARD_SCHEMA_VERSION
			) {
				this.#db.close()
				throw new Error(
					`boards.db at ${path} was written by another version of pica (${version}).`,
				)
			}
			this.reviews = new Reviews(this.#db)
			return
		}
		if (path !== ':memory:') {
			mkdirSync(dirname(path), { recursive: true })
		}
		this.#db = new Database(path, { create: true, strict: true })
		try {
			this.#db.run(`PRAGMA busy_timeout = ${busyMs}`)
			if (path !== ':memory:') useWal(this.#db, busyMs)
			this.#db.run('PRAGMA foreign_keys = ON')
			this.#db
				.transaction(() => {
					const version = this.#db
						.query<{ user_version: number }, []>('PRAGMA user_version')
						.get()?.user_version
					if (version === BOARD_SCHEMA_VERSION) return
					if (version !== 0 && version !== 1)
						throw new Error(
							`boards.db at ${path} was written by a newer version of pica (${version}).`,
						)
					if (version === 0) this.#db.run(BOARD_SCHEMA)
					this.#db.run(REVIEWS_V2)
					this.#db.run(`PRAGMA user_version = ${BOARD_SCHEMA_VERSION}`)
				})
				.immediate()
		} catch (error) {
			this.#db.close()
			throw error
		}
		this.reviews = new Reviews(this.#db)
	}

	close(): void {
		this.#db.close()
	}

	ensureBoard(root: string, name: string, now: number): BoardRecord {
		return this.#db
			.transaction(() => {
				const existing = this.#db
					.query<BoardRow, [string, string]>(
						'SELECT * FROM board WHERE root = ? AND name = ?',
					)
					.get(root, name)
				if (existing) {
					this.#db.run('UPDATE board SET updated_at = ? WHERE id = ?', [
						now,
						existing.id,
					])
					return boardOf({ ...existing, updated_at: now })
				}
				const id = `brd_${randomUUID()}`
				this.#db.run(
					`INSERT INTO board (id, root, name, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?)`,
					[id, root, name, now, now],
				)
				return { id, root, name, createdAt: now, updatedAt: now }
			})
			.immediate()
	}

	startTrace(args: {
		boardId: string
		command: 'plan' | 'run'
		code: string
		codeSha256: string
		cwd: string
		perRunNanoUsd: number
		runId: string | null
		pid: number
		startedAt: number
	}): TraceRecord {
		const id = `trc_${randomUUID()}`
		this.#db.run(
			`INSERT INTO trace (
				id, board_id, command, code, code_sha256, cwd, per_run_nano_usd, run_id, pid, started_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				id,
				args.boardId,
				args.command,
				args.code,
				args.codeSha256,
				args.cwd,
				args.perRunNanoUsd,
				args.runId,
				args.pid,
				args.startedAt,
			],
		)
		return {
			id,
			boardId: args.boardId,
			command: args.command,
			code: args.code,
			codeSha256: args.codeSha256,
			cwd: args.cwd,
			perRunNanoUsd: args.perRunNanoUsd,
			runId: args.runId,
			pid: args.pid,
			fingerprint: null,
			stoppedAt: null,
			startedAt: args.startedAt,
			endedAt: null,
			endReason: null,
			endCode: null,
		}
	}

	recordNode(args: {
		traceId: string
		seq: number
		model: string
		take: number
		paramsJson: string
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
		this.#db.run(
			`INSERT INTO node (
				trace_id, seq, model, take, params, statement, line, variable, title,
				plan_kind, quote_nano_usd, quote_bound, unpriced_reason,
				allowed_unpriced, depends_on_upstream, job_id, attempt_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (trace_id, seq) DO UPDATE SET
				plan_kind = coalesce(excluded.plan_kind, plan_kind),
				quote_nano_usd = coalesce(excluded.quote_nano_usd, quote_nano_usd),
				quote_bound = coalesce(excluded.quote_bound, quote_bound),
				unpriced_reason = excluded.unpriced_reason,
				allowed_unpriced = excluded.allowed_unpriced,
				depends_on_upstream = excluded.depends_on_upstream,
				job_id = coalesce(excluded.job_id, job_id),
				attempt_id = coalesce(excluded.attempt_id, attempt_id)`,
			[
				args.traceId,
				args.seq,
				args.model,
				args.take,
				args.paramsJson,
				args.statement,
				args.line,
				args.variable,
				args.title,
				args.planKind,
				args.quoteNanoUsd,
				args.quoteBound,
				args.unpricedReason,
				args.allowedUnpriced ? 1 : 0,
				args.dependsOnUpstream ? 1 : 0,
				args.jobId,
				args.attemptId,
			],
		)
	}

	updateNodeOrigin(args: {
		traceId: string
		seq: number
		paramsJson: string
		statement: number | null
		line: number | null
		variable: string | null
		title: string | null
	}): void {
		this.#db.run(
			`UPDATE node SET
				params = ?,
				statement = ?,
				line = ?,
				variable = ?,
				title = ?
			 WHERE trace_id = ? AND seq = ?`,
			[
				args.paramsJson,
				args.statement,
				args.line,
				args.variable,
				args.title,
				args.traceId,
				args.seq,
			],
		)
	}

	updateNodeAttempt(args: {
		traceId: string
		seq: number
		jobId: string | null
		attemptId: string | null
		quoteNanoUsd?: number | null
		quoteBound?: NodeRecord['quoteBound']
	}): void {
		this.#db.run(
			`UPDATE node SET
				job_id = coalesce(?, job_id),
				attempt_id = coalesce(?, attempt_id),
				quote_nano_usd = coalesce(?, quote_nano_usd),
				quote_bound = coalesce(?, quote_bound)
			 WHERE trace_id = ? AND seq = ?`,
			[
				args.jobId,
				args.attemptId,
				args.quoteNanoUsd ?? null,
				args.quoteBound ?? null,
				args.traceId,
				args.seq,
			],
		)
	}

	finishTrace(args: {
		traceId: string
		endedAt: number
		endReason: EndReason
		endCode: string | null
		stoppedAt: StoppedAt | null
		fingerprint: string | null
	}): void {
		this.#db.run(
			`UPDATE trace SET
				ended_at = ?,
				end_reason = ?,
				end_code = ?,
				stopped_at = ?,
				fingerprint = ?
			 WHERE id = ?`,
			[
				args.endedAt,
				args.endReason,
				args.endCode,
				args.stoppedAt === null ? null : JSON.stringify(args.stoppedAt),
				args.fingerprint,
				args.traceId,
			],
		)
	}

	board(root: string, name: string): BoardRecord | null {
		const row = this.#db
			.query<BoardRow, [string, string]>(
				'SELECT * FROM board WHERE root = ? AND name = ?',
			)
			.get(root, name)
		return row ? boardOf(row) : null
	}

	dataVersion(): number {
		return this.#db
			.query<{ data_version: number }, []>('PRAGMA data_version')
			.get()!.data_version
	}

	active(): boolean {
		return this.#db
			.query<{ pid: number }, []>(
				'SELECT DISTINCT pid FROM trace WHERE end_reason IS NULL',
			)
			.all()
			.some((row) => isAlive(row.pid))
	}

	latest(boardId: string): string | null {
		return (
			this.#db
				.query<{ id: string }, [string]>(
					'SELECT id FROM trace WHERE board_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1',
				)
				.get(boardId)?.id ?? null
		)
	}

	previousCode(traceId: string) {
		return (
			this.#db
				.query<
					{ code: string },
					[string]
				>(`SELECT p.code FROM trace t JOIN trace p ON p.board_id=t.board_id
 WHERE t.id=? AND (p.started_at,p.rowid)<(t.started_at,t.rowid)
 ORDER BY p.started_at DESC,p.rowid DESC LIMIT 1`)
				.get(traceId)?.code ?? null
		)
	}

	page(boardId: string, traceId: string) {
		const row = this.#db
			.query<TraceRow & { name: string }, [string, string]>(
				'SELECT t.*, b.name FROM trace t JOIN board b ON b.id=t.board_id WHERE b.id=? AND t.id=?',
			)
			.get(boardId, traceId)
		return row ? { ...traceOf(row), name: row.name } : null
	}

	traces(boardId: string): TraceRecord[] {
		return this.#db
			.query<TraceRow, [string]>(
				'SELECT * FROM trace WHERE board_id = ? ORDER BY started_at ASC, rowid ASC',
			)
			.all(boardId)
			.map(traceOf)
	}

	nodes(traceId: string): NodeRecord[] {
		return this.#db
			.query<NodeRow, [string]>(
				'SELECT * FROM node WHERE trace_id = ? ORDER BY seq ASC',
			)
			.all(traceId)
			.map(nodeOf)
	}
}
