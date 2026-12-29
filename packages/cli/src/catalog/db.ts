import type { CatalogSnapshot } from '@celados/pica-core/catalog'

import { domainError } from '@celados/argc'
import { Database } from 'bun:sqlite'
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { LocalFiles } from '../files/local.ts'
import type { Ledger } from '../ledger/ledger.ts'

import { openViews, populateViews } from '../ledger/views.ts'
import {
	CATALOG_DDL,
	CATALOG_INDEXES,
	inspectSqlTables,
	isReadOnlyStatement,
	queryErrorHint,
} from './schema.ts'

/**
 * Deterministic gzip: clears header mtime (bytes 4..7) and OS byte (byte 9)
 * so identical payload bytes always produce identical `.gz` files across runs
 * and platforms.
 */
export function deterministicGzip(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	const copy = new Uint8Array(bytes)
	const out = new Uint8Array(Bun.gzipSync(copy, { level: 9 }))
	if (out.byteLength >= 10 && out[0] === 0x1f && out[1] === 0x8b) {
		out[4] = 0
		out[5] = 0
		out[6] = 0
		out[7] = 0
		out[8] = 0
		out[9] = 0xff
	}
	return out
}

/** Reads a gzipped JSON `CatalogSnapshot` from disk. */
export function readSnapshotFile(path: string): CatalogSnapshot {
	const compressed = readFileSync(path)
	const json = new TextDecoder().decode(Bun.gunzipSync(compressed))
	const parsed = JSON.parse(json) as CatalogSnapshot
	if (
		!parsed ||
		parsed.version !== 1 ||
		typeof parsed.generatedAt !== 'string' ||
		!Array.isArray(parsed.models)
	) {
		throw new Error(`Invalid catalog snapshot format at ${path}`)
	}
	return {
		...parsed,
		models: parsed.models.map((model) => ({
			...model,
			defaultCredits: model.defaultCredits ?? null,
		})),
	}
}

/** Atomically writes a gzipped JSON `CatalogSnapshot` to disk. */
export function writeSnapshotFile(
	path: string,
	snapshot: CatalogSnapshot,
): number {
	mkdirSync(dirname(path), { recursive: true })
	const json = JSON.stringify(snapshot)
	const gz = deterministicGzip(new TextEncoder().encode(json))
	const tmp = `${path}.tmp-${process.pid}`
	writeFileSync(tmp, gz)
	renameSync(tmp, path)
	return gz.byteLength
}

/**
 * Compiles a provider-neutral `CatalogSnapshot` into a compact serialized
 * SQLite database buffer with indexes and pre-built FTS5 (`models_fts`).
 */
export function serializeCatalogDb(snapshot: CatalogSnapshot): Uint8Array {
	const db = new Database(':memory:', { strict: true })
	try {
		db.run('PRAGMA page_size = 4096;')
		db.run(CATALOG_DDL)

		const insertMeta = db.query(
			'INSERT INTO catalog_meta (key, value) VALUES (?, ?)',
		)
		const insertModel = db.query(
			`INSERT INTO models (
				id, provider, name, description, task, category,
				takes, makes, unit_price, unit, default_credits, quotable, popularity_rank,
				released_at, updated_at, tags, family, kind, license
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		const insertField = db.query(
			`INSERT INTO model_fields (
				model, dir, path, type, required, is_file,
				default_value, enum_values, description
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		const insertExample = db.query(
			`INSERT INTO examples (model, field, prompt, value) VALUES (?, ?, ?, ?)`,
		)
		const insertFts = db.query(
			`INSERT INTO models_fts (id, name, description, tags, examples) VALUES (?, ?, ?, ?, ?)`,
		)

		db.transaction(() => {
			insertMeta.run('format_version', String(snapshot.version))
			insertMeta.run('generated_at', snapshot.generatedAt)
			insertMeta.run('model_count', String(snapshot.models.length))

			for (const model of snapshot.models) {
				const tagsText = model.tags.length > 0 ? model.tags.join(',') : null
				insertModel.run(
					model.id,
					model.provider,
					model.name,
					model.description,
					model.task,
					model.category,
					model.takes.join(','),
					model.makes.join(','),
					model.unitPrice,
					model.unit,
					model.defaultCredits ?? null,
					model.quotable ? 1 : 0,
					model.popularityRank,
					model.releasedAt,
					model.updatedAt,
					tagsText,
					model.family,
					model.kind,
					model.license,
				)

				for (const field of model.fields) {
					insertField.run(
						model.id,
						field.dir,
						field.path,
						field.type,
						field.required ? 1 : 0,
						field.isFile ? 1 : 0,
						field.defaultValue,
						field.enumValues,
						field.description,
					)
				}

				const exampleTexts: string[] = []
				for (const ex of model.examples) {
					insertExample.run(model.id, ex.field, ex.prompt, ex.value)
					if (ex.prompt) exampleTexts.push(ex.prompt)
				}

				insertFts.run(
					model.id,
					model.name,
					model.description,
					model.tags.join(' '),
					exampleTexts.join('\n'),
				)
			}
		})()

		db.run(CATALOG_INDEXES)
		db.run("INSERT INTO models_fts(models_fts) VALUES ('optimize');")
		db.run('VACUUM;')
		return db.serialize()
	} finally {
		db.close()
	}
}

/**
 * Resolves the shipped `catalog.db.gz` asset beside `dist/pica` (or falls back
 * to compiling `packages/cli/catalog/snapshot.json.gz` when running from source
 * in tests).
 */
function loadShippedCatalogDbBytes(): Uint8Array {
	const here = dirname(fileURLToPath(import.meta.url))
	const sidecar = join(here, 'catalog.db.gz')
	if (existsSync(sidecar)) {
		return Bun.gunzipSync(readFileSync(sidecar))
	}
	const distAsset = join(here, '..', '..', 'dist', 'catalog.db.gz')
	if (existsSync(distAsset)) {
		return Bun.gunzipSync(readFileSync(distAsset))
	}
	const sourceSnapshot = join(here, '..', '..', 'catalog', 'snapshot.json.gz')
	if (existsSync(sourceSnapshot)) {
		return serializeCatalogDb(readSnapshotFile(sourceSnapshot))
	}
	throw new Error(
		'Catalog snapshot not found beside pica (expected catalog.db.gz). Rebuild with `bun run build`.',
	)
}

/** Reads `generated_at` from an open catalog SQLite database. */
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

type QueryResult = {
	snapshot_at?: string
	rows: unknown[]
}

type ExecuteQueryOptions = {
	openLedgerAndFiles: () => { ledger: Ledger; files: LocalFiles }
	loadCatalog?: () => Uint8Array
}

/**
 * Executes a read-only SQL query over the model catalog and/or this machine's
 * ledger. Loads the catalog only when the SQL names a catalog table, and loads
 * the ledger only when the SQL names a ledger table.
 */
export function executeQuery(
	sql: string,
	options: ExecuteQueryOptions,
): QueryResult {
	const usage = inspectSqlTables(sql)
	if (!usage.firstKeyword) {
		throw domainError('SQL_ERROR', 'SQL query is empty.', {
			hint: 'Pass a SELECT or WITH query. Tables and examples: pica query --help',
		})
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

	const loadCatalog = options.loadCatalog ?? loadShippedCatalogDbBytes
	let db: Database
	let snapshotAt: string | null = null

	if (usage.usesCatalog && !usage.usesLedger) {
		db = Database.deserialize(loadCatalog(), { readonly: true })
		snapshotAt = readSnapshotAt(db)
	} else if (!usage.usesCatalog && usage.usesLedger) {
		const { ledger, files } = options.openLedgerAndFiles()
		db = openViews(ledger, files)
	} else if (usage.usesCatalog && usage.usesLedger) {
		db = Database.deserialize(loadCatalog())
		snapshotAt = readSnapshotAt(db)
		const { ledger, files } = options.openLedgerAndFiles()
		populateViews(db, ledger, files)
	} else {
		db = new Database(':memory:', { strict: true })
	}

	try {
		const rows = db.query(sql).all()
		return snapshotAt ? { snapshot_at: snapshotAt, rows } : { rows }
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		throw domainError('SQL_ERROR', message, queryErrorHint(sql, message))
	} finally {
		db.close()
	}
}
