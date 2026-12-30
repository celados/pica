import { filesAt } from '@celados/pica-core/result'
import { Database } from 'bun:sqlite'

import type { LocalFiles } from '../files/local.ts'
import type { Ledger } from './ledger.ts'

import { LEDGER_TABLES_SQL } from '../tables.ts'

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
function populateViews(db: Database, ledger: Ledger, files: LocalFiles): void {
	db.run(LEDGER_TABLES_SQL)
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
