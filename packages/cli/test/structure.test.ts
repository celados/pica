import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { executeQuery } from '../src/catalog/db.ts'
import { CATALOG_DDL } from '../src/catalog/schema.ts'
import { tableColumns } from '../src/tables.ts'
import { catalogTestOptions } from './query-options.ts'

const ask = async (sql: string) =>
	(await executeQuery(sql, catalogTestOptions())).rows as Record<
		string,
		unknown
	>[]

const failure = async (sql: string) =>
	await executeQuery(sql, catalogTestOptions()).then(
		() => expect.unreachable('should have failed'),
		(error: { body: { message: string; hint: string } }) => error.body,
	)

test('SQL answers which tables there are, with their comments, loading none', async () => {
	const tables = await ask('SELECT name, sql FROM sqlite_master')
	expect(tables.map((each) => each.name)).toEqual([
		'models',
		'model_fields',
		'examples',
		'models_fts',
		'jobs',
		'attempts',
		'files',
		'job_files',
		'spend',
		'jobs_fts',
		'accounts',
		'config',
		'reviews',
	])
	const [models] = await ask(
		"SELECT sql FROM sqlite_schema WHERE name = 'models'",
	)
	expect(models!.sql).toContain("SELECT spec('<id>')")
	expect(models!.sql).toContain('-- 1 = most popular in provider listing')
	for (const sql of [
		'PRAGMA table_info(accounts)',
		"SELECT name FROM pragma_table_info('accounts')",
	])
		expect((await ask(sql)).map((each) => each.name)).toEqual([
			...tableColumns().get('accounts')!,
		])
})

test('what SQLite keeps behind an index is not counted, sorted or limited in', async () => {
	const count = tableColumns().size
	for (const sql of [
		'SELECT count(*) AS n FROM sqlite_schema',
		'-- how many\nWITH t AS (SELECT name FROM sqlite_master) SELECT count(*) AS n FROM t',
	])
		expect(await ask(sql)).toEqual([{ n: count }])
	expect(await ask('SELECT name FROM sqlite_schema LIMIT 8')).toHaveLength(8)
})

test('a word that only looks like a table loads nothing', async () => {
	// The options here fail when the config or the accounts are read.
	expect(
		await ask(
			"WITH config AS (SELECT 1 AS n), accounts AS (SELECT 2 AS n) SELECT config.n + accounts.n AS n FROM config, accounts WHERE 'config' <> 'accounts'",
		),
	).toEqual([{ n: 3 }])
	await expect(ask('SELECT * FROM config')).rejects.toThrow(
		'must not load the config',
	)
})

test('the structure is not mixed with rows, which it would show as none', async () => {
	const { message, hint } = await failure(
		'SELECT s.name, (SELECT count(*) FROM jobs) FROM sqlite_schema s',
	)
	expect(message).toContain('separate queries')
	expect(hint).toContain('single quotes')
})

test('the documented catalog columns are the ones of the cached database', () => {
	const db = new Database(':memory:')
	db.run(CATALOG_DDL)
	for (const table of ['models', 'model_fields', 'examples', 'models_fts']) {
		const real = db
			.query('SELECT name FROM pragma_table_info(?)')
			.all(table) as { name: string }[]
		expect(
			tableColumns()
				.get(table)!
				.filter((name) => name !== 'rank'),
		).toEqual(real.map((each) => each.name))
	}
	db.close()
})
