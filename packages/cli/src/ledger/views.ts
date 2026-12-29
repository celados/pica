import { filesAt } from '@celados/pica-core/result'
import { Database } from 'bun:sqlite'

import type { LocalFiles } from '../files/local.ts'
import type { Ledger } from './ledger.ts'

/** What `pica query` reads from this machine's ledger, and what its help prints. */
export const VIEWS = `-- Past work on this machine (loaded only when named; copied to memory)
CREATE TABLE jobs (
	id TEXT, model TEXT, take INTEGER,
	prompt TEXT, -- input.prompt, when there is one
	input TEXT, -- JSON; a file is {"$file": sha256}
	state TEXT, -- claimed | sending | unknown | accepted | delivering | done | failed; null: given up, not asked for again
	attempt TEXT, -- the attempt that speaks for it
	result TEXT, -- JSON as the provider gave it, files as above
	cost_usd REAL, -- all its attempts; the quote where the cost is not known
	created_at TEXT -- ISO 8601, UTC
);
CREATE TABLE attempts (
	id TEXT, job TEXT, provider TEXT, run TEXT, state TEXT,
	failure_kind TEXT, -- rejected | busy | account | failed; only failed may have been charged
	failure TEXT,
	trouble TEXT, -- why the last read failed, while it still goes on
	quoted_usd REAL, cost_usd REAL,
	claimed_at TEXT, sent_at TEXT, settled_at TEXT, dismissed_at TEXT
);
CREATE TABLE files (
	sha256 TEXT, path TEXT, content_type TEXT, bytes INTEGER,
	width INTEGER, height INTEGER, duration_seconds REAL, fps REAL, created_at TEXT
);
CREATE TABLE job_files (
	job TEXT, role TEXT, -- input | output
	pointer TEXT, -- where in input or result: /images/0
	sha256 TEXT
);
CREATE VIEW spend AS SELECT date(a.claimed_at, 'localtime') AS day, j.model,
	a.provider, count(*) AS attempts, sum(coalesce(a.cost_usd, a.quoted_usd)) AS usd
	FROM attempts a JOIN jobs j ON j.id = a.job GROUP BY 1, 2, 3;
CREATE VIRTUAL TABLE jobs_fts USING fts5(id UNINDEXED, model, prompt, tokenize='porter unicode61'); -- full-text search over past prompts`

type Value = string | number | null

const isoOf = (time: Value | undefined) =>
	typeof time === 'number' ? new Date(time).toISOString() : null
const usdOf = (nano: Value | undefined) =>
	typeof nano === 'number' ? nano / 1e9 : null
const parsed = (json: Value | undefined): unknown =>
	typeof json === 'string' ? JSON.parse(json) : null

/**
 * Populates the ledger tables, `spend` view and `jobs_fts` index into an
 * in-memory SQLite database. Whatever a query does, the ledger on disk is never
 * touched.
 */
export function populateViews(
	db: Database,
	ledger: Ledger,
	files: LocalFiles,
): void {
	db.run(VIEWS)
	const insert = (table: string, rows: Value[][]) => {
		if (!rows[0]) return
		const row = db.query(
			`INSERT INTO ${table} VALUES (${rows[0].map(() => '?').join(', ')})`,
		)
		for (const values of rows) row.run(...values)
	}
	const { jobs, attempts, files: stored } = ledger.tables()
	const current = new Map(
		attempts.flatMap((each) =>
			each.dismissed_at === null ? [[each.job_id, each] as const] : [],
		),
	)
	const spent = new Map<Value | undefined, number>()
	for (const { job_id, cost_nano_usd, quoted_nano_usd } of attempts)
		spent.set(
			job_id!,
			(spent.get(job_id!) ?? 0) + Number(cost_nano_usd ?? quoted_nano_usd),
		)
	const uses: Value[][] = []
	const use = (job: Value, role: string, doc: unknown) => {
		for (const { pointer, file } of filesAt(doc))
			uses.push([job, role, pointer, file.$file])
	}
	const ftsRows: Value[][] = []
	db.transaction(() => {
		insert(
			'jobs',
			jobs.map((job) => {
				const attempt = current.get(job.id!)
				const input = parsed(job.input) as { prompt?: unknown }
				use(job.id!, 'input', input)
				use(job.id!, 'output', parsed(attempt?.result))
				const prompt = typeof input.prompt === 'string' ? input.prompt : null
				ftsRows.push([job.id!, job.model!, prompt ?? ''])
				return [
					job.id!,
					job.model!,
					job.take!,
					prompt,
					job.input!,
					attempt?.state ?? null,
					attempt?.id ?? null,
					attempt?.result ?? null,
					usdOf(spent.get(job.id)),
					isoOf(job.created_at),
				]
			}),
		)
		insert('jobs_fts', ftsRows)
		insert(
			'attempts',
			attempts.map((each) => {
				const failure = parsed(each.failure) as Record<string, string> | null
				const trouble = parsed(each.trouble) as Record<string, string> | null
				return [
					each.id!,
					each.job_id!,
					each.provider!,
					each.run_id!,
					each.state!,
					failure?.kind ?? null,
					failure?.message ?? null,
					trouble?.message ?? null,
					usdOf(each.quoted_nano_usd),
					usdOf(each.cost_nano_usd),
					isoOf(each.claimed_at),
					isoOf(each.sent_at),
					isoOf(each.settled_at),
					isoOf(each.dismissed_at),
				]
			}),
		)
		insert(
			'files',
			stored.map((file) => [
				file.sha256!,
				files.pathOf(String(file.sha256)),
				file.content_type!,
				file.bytes!,
				file.width!,
				file.height!,
				file.duration_seconds!,
				file.fps!,
				isoOf(file.created_at),
			]),
		)
		insert('job_files', uses)
	})()
}

/**
 * The ledger as tables to ask anything of, copied to memory: whatever a query
 * does, the ledger is not touched.
 */
export function openViews(ledger: Ledger, files: LocalFiles): Database {
	const db = new Database(':memory:', { strict: true })
	populateViews(db, ledger, files)
	return db
}
