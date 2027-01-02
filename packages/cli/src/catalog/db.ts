import type { Model } from '@celados/pica-core/types'

import { domainError } from '@celados/argc'
import { isRecord } from '@celados/pica-core/pointer'
import { formatUnitPrice } from '@celados/pica-core/pricing'
import { renderSpecs } from '@celados/pica-core/spec'
import { normalizeTask } from '@celados/pica-core/types'
import { falPriceLabel } from '@celados/pica-fal/pricing'
import { Database } from 'bun:sqlite'

import type { LocalFiles } from '../files/local.ts'
import type { Ledger } from '../ledger/ledger.ts'
import type { Vendor, VendorAccount } from '../vendors/vendor.ts'

import { insertReviews } from '../boards/table.ts'
import { openViews } from '../ledger/views.ts'
import { modelNotFound } from '../similar.ts'
import { isIndexInternal, openStructure } from '../tables.ts'
import {
	maybeSpawnBackgroundRefresh,
	type EnsureCatalogOptions,
} from './cache.ts'
import { openCatalog, type CatalogSession } from './merged.ts'
import {
	inspectSqlTables,
	isCatalogTable,
	isReadOnlyStatement,
	queryErrorHint,
} from './schema.ts'

/** Maximum number of distinct `spec(id)` declarations rendered in one query output. */
export const MAX_SPEC_DECLARATIONS = 10

export type CatalogModelRecord = {
	model: Model
	provider: string
	category: string | null
	unitPrice: number | null
	unit: string | null
	defaultUsd: number | null
	defaultCredits: number | null
	quotable: boolean
	generatedAt: string | null
}

type SpecRow = {
	id: string
	provider: string
	description: string
	task: string
	category: string | null
	unit_price: number | null
	unit: string | null
	default_usd: number | null
	default_credits: number | null
	quotable: number
	retires_at: string | null
	replacement: string | null
	input_schema: string | null
	output_schema: string | null
}

function parseJsonSchema(text: string | null): Record<string, unknown> | null {
	if (!text) return null
	try {
		const parsed: unknown = JSON.parse(text)
		return isRecord(parsed) ? parsed : null
	} catch {
		return null
	}
}

function priceLabelOf(entry: CatalogModelRecord): string | null {
	if (entry.provider === 'fal') {
		return falPriceLabel({
			endpoint: entry.model.id.startsWith('fal:')
				? entry.model.id.slice('fal:'.length)
				: entry.model.id,
			quotable: entry.quotable,
			unitPrice: entry.unitPrice,
			unit: entry.unit,
			defaultUsd: entry.defaultUsd,
		})
	}
	if (!entry.quotable) {
		if (entry.unitPrice !== null && entry.unit !== null) {
			return `unquotable (list: ${formatUnitPrice({ unitPrice: entry.unitPrice, unit: entry.unit })})`
		}
		if (entry.defaultCredits !== null) {
			return `unquotable (list: ${entry.defaultCredits} credits)`
		}
		return 'unquotable'
	}
	if (entry.unitPrice !== null && entry.unit !== null) {
		return formatUnitPrice({
			unitPrice: entry.unitPrice,
			unit: entry.unit,
		})
	}
	if (entry.defaultCredits !== null) {
		return `${entry.defaultCredits} credits`
	}
	if (entry.defaultUsd !== null) {
		return formatUnitPrice({
			unitPrice: entry.defaultUsd,
			unit: 'request',
		})
	}
	return null
}

/**
 * Renders one catalog model to its TypeScript declaration using `renderSpecs`
 * and the catalog's price, for `spec(id)`.
 */
function renderCatalogSpec(entry: CatalogModelRecord): string {
	const price = priceLabelOf(entry)
	const prices = new Map<string, string | null>([[entry.model.id, price]])
	return renderSpecs([entry.model], { prices })
}

const retirementNote = (row: SpecRow): string =>
	row.retires_at
		? `Retires ${row.retires_at.slice(0, 10)}${row.replacement ? `; use ${row.replacement}` : ''}.`
		: ''

function rowToCatalogRecord(
	row: SpecRow,
	generatedAt: string | null,
): CatalogModelRecord | null {
	const inputSchema = parseJsonSchema(row.input_schema)
	if (!inputSchema) return null
	const outputSchema = parseJsonSchema(row.output_schema)
	const model: Model = {
		id: row.id,
		description: [retirementNote(row), row.description]
			.filter(Boolean)
			.join(' '),
		task: normalizeTask(row.task),
		status: 'active',
		inputSchema,
		...(outputSchema ? { outputSchema } : {}),
	}
	return {
		model,
		provider: row.provider,
		category: row.category,
		unitPrice: row.unit_price,
		unit: row.unit,
		defaultUsd: row.default_usd,
		defaultCredits: row.default_credits,
		quotable: row.quotable !== 0,
		generatedAt,
	}
}

const SPEC_LOOKUP_SQL = `
SELECT m.id, m.provider, m.description, m.task, m.category,
       m.unit_price, m.unit, m.default_usd, m.default_credits, m.quotable, m.retires_at, m.replacement,
       s.input_schema, s.output_schema
FROM models m
LEFT JOIN model_schemas s ON s.model = m.id
WHERE m.id = ?
`

function readSnapshotAt(db: Database): string | null {
	try {
		const row = db
			.query("SELECT value FROM catalog_meta WHERE key = 'generated_at'")
			.get() as { value?: unknown } | null
		return typeof row?.value === 'string' ? row.value : null
	} catch {
		return null
	}
}

/** Looks up one model (with its schemas and catalog price) from a local catalog SQLite file. */
export function lookupCatalogModel(
	dbPath: string,
	id: string,
): CatalogModelRecord | null {
	const db = new Database(dbPath, { readonly: true, strict: true })
	try {
		const row = db.query(SPEC_LOOKUP_SQL).get(id) as SpecRow | null
		if (!row) return null
		return rowToCatalogRecord(row, readSnapshotAt(db))
	} finally {
		db.close()
	}
}

/** Checks whether any of `ids` are absent from the local catalog DB. */
function findMissingModelIds(dbPath: string, ids: readonly string[]): string[] {
	if (ids.length === 0) return []
	const db = new Database(dbPath, { readonly: true, strict: true })
	try {
		const stmt = db.query('SELECT 1 FROM models WHERE id = ?')
		return ids.filter((id) => stmt.get(id) === null)
	} finally {
		db.close()
	}
}

/**
 * One price to compare every model by: what the catalog has in credits counts
 * in dollars at the rate this folder's config gives each vendor.
 */
function priceInUsd(
	db: Database,
	catalog: 'main' | 'cat',
	rates: ReadonlyMap<string, number>,
): void {
	const entries = [...rates.entries()].filter(
		([prefix, rate]) =>
			/^[a-z][a-z0-9-]*$/u.test(prefix) && Number.isFinite(rate) && rate >= 0,
	)
	if (entries.length === 0) return
	const cases = entries
		.map(
			([prefix, rate]) =>
				`WHEN '${prefix}' THEN round(default_credits * ${rate}, 6)`,
		)
		.join(' ')
	const columns = db
		.query<{ name: string }, []>(`PRAGMA ${catalog}.table_info(models)`)
		.all()
		.map(({ name }) =>
			name === 'default_usd'
				? `coalesce(default_usd, CASE provider ${cases} END) AS default_usd`
				: name,
		)
	db.run(
		`CREATE TEMP VIEW models AS SELECT ${columns.join(', ')} FROM ${catalog}.models`,
	)
}

type SpecFunctionHandle = {
	renderedToId: Map<string, string>
	close: () => void
}

/**
 * Registers synchronous `spec(id)` on `db`, backed by a separate read-only
 * SQLite connection so SQLite never rejects re-entrant calls inside `WHERE`,
 * `ORDER BY`, joins, or full-table scans. Caches rendered specs per id for the
 * lifetime of the query.
 */
function attachSpecFunction(
	db: Database,
	dbPath: string,
	tempViewRates: ReadonlyMap<string, number>,
): SpecFunctionHandle {
	const specDb = new Database(dbPath, { readonly: true, strict: true })
	if (tempViewRates.size > 0) priceInUsd(specDb, 'main', tempViewRates)
	const stmt = specDb.query(SPEC_LOOKUP_SQL)
	const cache = new Map<string, string | null>()
	const renderedToId = new Map<string, string>()

	db.function('spec', (id: unknown) => {
		if (typeof id !== 'string' || id.length === 0) return null
		const cached = cache.get(id)
		if (cached !== undefined) return cached

		const row = stmt.get(id) as SpecRow | null
		if (!row) {
			cache.set(id, null)
			return null
		}
		const record = rowToCatalogRecord(row, null)
		if (!record) {
			cache.set(id, null)
			return null
		}
		const rendered = renderCatalogSpec(record)
		cache.set(id, rendered)
		renderedToId.set(rendered, id)
		return rendered
	})

	return {
		renderedToId,
		close: () => {
			try {
				specDb.close()
			} catch {
				// ignore
			}
		},
	}
}

/**
 * Caps output declarations at `MAX_SPEC_DECLARATIONS` distinct models without
 * limiting SQL evaluation and without failing the query.
 */
function capSpecOutput(
	rows: unknown[],
	renderedToId: ReadonlyMap<string, string>,
): {
	rows: unknown[]
	omittedSpecs: string[]
	hint?: string
} {
	if (renderedToId.size === 0 || rows.length === 0) {
		return { rows, omittedSpecs: [] }
	}

	const shownIds = new Set<string>()
	const omittedIds = new Set<string>()
	const outRows: unknown[] = []

	for (const row of rows) {
		if (!isRecord(row)) {
			outRows.push(row)
			continue
		}
		let modified = false
		const nextRow: Record<string, unknown> = { ...row }
		for (const [col, val] of Object.entries(row)) {
			if (typeof val !== 'string') continue
			const modelId = renderedToId.get(val)
			if (!modelId) continue
			if (shownIds.has(modelId)) continue
			if (shownIds.size < MAX_SPEC_DECLARATIONS) {
				shownIds.add(modelId)
				continue
			}
			omittedIds.add(modelId)
			nextRow[col] =
				`${modelId} (omitted: at most ${MAX_SPEC_DECLARATIONS} per query)`
			modified = true
		}
		outRows.push(modified ? nextRow : row)
	}

	if (omittedIds.size === 0) return { rows: outRows, omittedSpecs: [] }

	const omittedSpecs = [...omittedIds]
	const total = shownIds.size + omittedSpecs.length
	const next = omittedSpecs
		.slice(0, MAX_SPEC_DECLARATIONS)
		.map((id) => `'${id}'`)
		.join(', ')
	return {
		rows: outRows,
		omittedSpecs,
		hint: `Showing ${shownIds.size} of ${total} distinct declarations. The next: SELECT spec(id) FROM models WHERE id IN (${next})`,
	}
}

type QueryResult = {
	snapshot_at?: string
	notice?: string
	omitted_specs?: string[]
	hint?: string
	rows: unknown[]
}

type ExecuteQueryOptions = {
	accounts?: readonly VendorAccount[]
	openLedgerAndFiles: () => { ledger: Ledger; files: LocalFiles }
	/** Reads the configured accounts into the database; asked only when named. */
	addAccounts: (db: Database) => Promise<void>
	/** Writes what `pica.config.ts` says into the database; asked only when named. */
	addConfig: (db: Database) => Promise<void>
	/** What one credit costs in USD per vendor prefix; asked for every question about models. */
	usdPerCredit?: () => Promise<ReadonlyMap<string, number>>
	/** Active vendors for SQL model-id recognition, suggestions and indexing. */
	vendors: readonly Vendor[]
	/** Extra notice shown on catalog queries (e.g. when pica.config.ts could not be loaded). */
	catalogNotice?: string
	/** Optional cache overrides (for tests). */
	catalog?: Omit<EnsureCatalogOptions, 'vendors'> & {
		checkIntervalMs?: number
		missingCooldownMs?: number
		/** Skip spawning detached background refresh in unit tests. */
		skipBackgroundRefresh?: boolean
	}
}

/** Has `sqlite_schema` leave out what SQLite keeps behind a full-text index. */
function withoutInternals(sql: string): string {
	const start = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/u.exec(sql)![0]
		.length
	const body = sql.slice(start)
	const first = /^(?:select|with(?:\s+recursive)?)\b/iu.exec(body)?.[0]
	if (first === undefined) return sql
	const own = ['sqlite_schema', 'sqlite_master']
		.map(
			(name) =>
				`${name} AS (SELECT * FROM main.sqlite_schema WHERE NOT is_internal(name))`,
		)
		.join(', ')
	return /^with/iu.test(first)
		? `WITH RECURSIVE ${own}, ${body.slice(first.length)}`
		: `WITH ${own} ${body}`
}

/** Answers which tables and columns there are, without loading any of them. */
function askStructure(
	sql: string,
	usage: ReturnType<typeof inspectSqlTables>,
	vendors: readonly Vendor[],
): QueryResult {
	if (usage.firstKeyword !== 'pragma' && usage.referencedTables.length > 0)
		throw domainError(
			'SQL_ERROR',
			`Ask for the structure and for the rows of ${usage.referencedTables.join(', ')} in separate queries.`,
			{
				hint: "A table's name as text takes single quotes: SELECT sql FROM sqlite_schema WHERE name = 'models'",
			},
		)
	const db = openStructure()
	try {
		return {
			rows: db
				.query(withoutInternals(sql))
				.all()
				.filter(
					(row) => !isRecord(row) || !Object.values(row).some(isIndexInternal),
				),
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		throw domainError(
			'SQL_ERROR',
			message,
			queryErrorHint(sql, message, vendors),
		)
	} finally {
		db.close()
	}
}

/**
 * Executes a read-only SQL query over the local model catalog cache and/or this
 * machine's ledger, accounts and config. Loads the catalog only when named (or
 * when `spec(...)` is called), and the others only when named. A question about
 * the structure is answered from the documented tables, whatever is loaded.
 */
export async function executeQuery(
	sql: string,
	options: ExecuteQueryOptions,
): Promise<QueryResult> {
	try {
		return await runQuery(sql, options, new Set())
	} catch (error) {
		if (!(error instanceof MissingTables)) throw error
		return await runQuery(sql, options, error.tables)
	}
}

/**
 * Tables that cost something to load, a vendor's answer or a config that may be
 * broken. SQLite says when one is really read; a word in the text is no proof.
 */
const COSTLY_TABLES = ['accounts', 'config', 'reviews'] as const
type CostlyTable = (typeof COSTLY_TABLES)[number]

class MissingTables extends Error {
	constructor(readonly tables: ReadonlySet<CostlyTable>) {
		super(`not loaded yet: ${[...tables].join(', ')}`)
	}
}

async function runQuery(
	sql: string,
	options: ExecuteQueryOptions,
	loaded: ReadonlySet<CostlyTable>,
): Promise<QueryResult> {
	const { vendors } = options
	const usage = inspectSqlTables(sql, vendors)
	if (!usage.firstKeyword) {
		throw domainError('SQL_ERROR', 'SQL query is empty.', {
			hint: 'Pass a SELECT or WITH query. Tables and examples: pica query --help',
		})
	}
	if (usage.hasMultipleStatements) {
		throw domainError(
			'SQL_ERROR',
			'Multiple SQL statements are not allowed in one query.',
			{
				hint: 'Pass a single read-only SELECT or WITH query. Tables and examples: pica query --help',
			},
		)
	}
	if (!isReadOnlyStatement(usage.firstKeyword)) {
		throw domainError(
			'SQL_ERROR',
			`Only read-only SELECT or WITH queries are allowed (got "${usage.firstKeyword.toUpperCase()}").`,
			{
				hint: '`pica query` is read-only. Tables and examples: pica query --help',
			},
		)
	}

	if (usage.asksStructure) return askStructure(sql, usage, vendors)

	const openMemory = async () => {
		let opened: Database
		if (usage.usesLedger) {
			const { ledger, files } = options.openLedgerAndFiles()
			opened = openViews(ledger, files)
		} else opened = new Database(':memory:', { strict: true })
		if (loaded.has('reviews')) insertReviews(opened)
		if (loaded.has('accounts')) await options.addAccounts(opened)
		if (loaded.has('config')) await options.addConfig(opened)
		return opened
	}

	let db: Database | null = null
	let specHandle: SpecFunctionHandle | null = null
	let session: CatalogSession | null = null
	let snapshotAt: string | null = null
	let notice: string | undefined

	try {
		if (usage.usesCatalog) {
			if (options.catalogNotice) notice = options.catalogNotice
			const rates =
				(await options.usdPerCredit?.()) ?? new Map<string, number>()
			session = await openCatalog({
				...options.catalog,
				accounts: options.accounts,
				namedIds: [...usage.namedModelIds, ...usage.specLiterals],
				vendors,
				rates,
			})

			// If the SQL names explicit model IDs not in the local catalog yet, check
			// `latest.json` now with a short limit (at most once a minute) and re-derive.
			const missing = findMissingModelIds(session.dbPath, [
				...new Set([...usage.namedModelIds, ...usage.specLiterals]),
			])
			if (missing.length > 0) {
				const check = await session.refreshForMissing(missing)
				if (check.error) {
					const errNote = `Catalog check for ${missing.join(', ')} failed (${check.error}); queried local catalog instead.`
					notice = notice ? `${notice} ${errNote}` : errNote
				}
				const catalog = {
					dbPath: session.dbPath,
					generatedAt: session.generatedAt,
				}
				const unknown = findMissingModelIds(session.dbPath, missing)
				const answerOf = (id: string) =>
					modelNotFound(catalog, id, {
						now: options.catalog?.now?.(),
						checkFailed: check.error,
						vendors,
					})
				const asked = unknown.find((id) => usage.specLiterals.includes(id))
				if (asked !== undefined) throw answerOf(asked)
				// Beside past work or accounts, `<prefix>:<name>` may be an account.
				const onlyModels = usage.referencedTables.every((name) =>
					isCatalogTable(name),
				)
				if (unknown[0] !== undefined && onlyModels) {
					const { body } = answerOf(unknown[0])
					notice ??= `${body.message} ${body.hint}`
				}
			}

			if (session.notice)
				notice = [notice, session.notice].filter(Boolean).join(' ')
			// Without extensions, nothing is copied on disk: apply the lightweight
			// TEMP VIEW to both the query and `spec()` connections. With extensions,
			// the derived copy already has `default_usd` baked into `models`.
			const tempViewRates = session.derived ? new Map<string, number>() : rates
			if (usage.usesLedger || loaded.size > 0) {
				db = await openMemory()
				// A plain path: SQLite on Linux is built without file: URIs.
				db.query('ATTACH DATABASE ? AS cat').run(session.dbPath)
				if (tempViewRates.size > 0) priceInUsd(db, 'cat', tempViewRates)
				db.run('PRAGMA query_only = ON;')
				const metaRow = db
					.query(
						"SELECT value FROM cat.catalog_meta WHERE key = 'generated_at'",
					)
					.get() as { value?: unknown } | null
				snapshotAt = typeof metaRow?.value === 'string' ? metaRow.value : null
			} else {
				db = new Database(session.dbPath, { readonly: true, strict: true })
				if (tempViewRates.size > 0) priceInUsd(db, 'main', tempViewRates)
				snapshotAt = readSnapshotAt(db)
			}

			snapshotAt ??= session.generatedAt
			if (usage.usesSpec) {
				specHandle = attachSpecFunction(db, session.dbPath, tempViewRates)
			}
		} else {
			db = await openMemory()
		}

		const rawRows = db.query(sql).all()
		const capped = specHandle
			? capSpecOutput(rawRows, specHandle.renderedToId)
			: { rows: rawRows, omittedSpecs: [] }

		if (
			usage.usesCatalog &&
			session?.publicCatalog &&
			!options.catalog?.skipBackgroundRefresh
		) {
			maybeSpawnBackgroundRefresh({
				cacheDir: session.cacheDir,
				now: options.catalog?.now,
				checkIntervalMs: options.catalog?.checkIntervalMs,
			})
		}

		return {
			...(snapshotAt ? { snapshot_at: snapshotAt } : {}),
			...(notice ? { notice } : {}),
			...(capped.omittedSpecs.length > 0
				? { omitted_specs: capped.omittedSpecs, hint: capped.hint }
				: {}),
			rows: capped.rows,
		}
	} catch (error) {
		if (error instanceof MissingTables) throw error
		if (
			isRecord(error) &&
			isRecord(error.body) &&
			typeof error.body.code === 'string'
		) {
			throw error
		}
		const message = error instanceof Error ? error.message : String(error)
		const missing = /no such table: (?:main\.)?(\w+)$/iu.exec(message)?.[1]
		if (COSTLY_TABLES.some((name) => name === missing && !loaded.has(name)))
			throw new MissingTables(
				new Set(
					COSTLY_TABLES.filter((name) => usage.referencedTables.includes(name)),
				),
			)
		throw domainError(
			'SQL_ERROR',
			message,
			queryErrorHint(sql, message, vendors),
		)
	} finally {
		specHandle?.close()
		db?.close()
		session?.close()
	}
}
