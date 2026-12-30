import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	unlinkSync,
} from 'node:fs'
import { join } from 'node:path'

import type { Vendor } from '../vendors/vendor.ts'

import {
	checkCatalogForMissing,
	ensureCatalogDb,
	insertCatalogModels,
	isAlive,
	type EnsureCatalogOptions,
} from './cache.ts'

const DERIVED_RE = /^derived-(\d+)-[0-9a-f]+\.db(?:-(?:wal|shm|journal))?$/u

type OpenCatalogOptions = EnsureCatalogOptions & {
	/** First configured `usdPerCredit` per credit-priced vendor prefix. */
	rates: ReadonlyMap<string, number>
	missingCooldownMs?: number
}

export type CatalogSession = {
	/** Path to the ONE SQLite catalog file used by this command. */
	readonly dbPath: string
	/** True when `dbPath` is a per-command derived copy (with extension models and baked USD prices). */
	readonly derived: boolean
	readonly cacheDir: string
	readonly generatedAt: string | null
	/** Refreshes the base snapshot (rate-limited) and re-derives if the base changed. */
	refreshForMissing(): Promise<{
		checked: boolean
		updated: boolean
		error?: string
	}>
	/** Removes the derived copy (if any) and unregisters signal/exit handlers. Idempotent. */
	close(): void
}

export const hasExtensionModels = (vendors: readonly Vendor[]): boolean =>
	vendors.some((each) => each.models.length > 0)

function removeDbFile(dbPath: string): void {
	for (const suffix of ['', '-wal', '-shm', '-journal']) {
		try {
			unlinkSync(`${dbPath}${suffix}`)
		} catch {
			// Already removed or never created.
		}
	}
}

/**
 * Removes derived catalog copies left behind by killed processes, without
 * touching any file owned by a process that is still running.
 */
export function cleanupOrphanDerived(dir: string): void {
	if (!existsSync(dir)) return
	let names: string[]
	try {
		names = readdirSync(dir)
	} catch {
		return
	}
	for (const name of names) {
		const match = DERIVED_RE.exec(name)
		if (!match) continue
		const pid = Number(match[1]!)
		if (pid === process.pid || isAlive(pid)) continue
		try {
			unlinkSync(join(dir, name))
		} catch {
			// Another process removed it first.
		}
	}
}

function readGeneratedAt(dbPath: string): string | null {
	const db = new Database(dbPath, { readonly: true, strict: true })
	try {
		const row = db
			.query<{ value?: unknown }, []>(
				"SELECT value FROM catalog_meta WHERE key = 'generated_at'",
			)
			.get()
		return typeof row?.value === 'string' ? row.value : null
	} catch {
		return null
	} finally {
		db.close()
	}
}

function deriveCatalogDb(args: {
	baseDbPath: string
	cacheDir: string
	vendors: readonly Vendor[]
	rates: ReadonlyMap<string, number>
}): string {
	mkdirSync(args.cacheDir, { recursive: true })
	const derivedPath = join(
		args.cacheDir,
		`derived-${process.pid}-${randomUUID().replaceAll('-', '')}.db`,
	)
	// On APFS / Btrfs / XFS this is a zero-block copy-on-write clone; on ext4/tmpfs
	// Node/Bun automatically falls back to a regular copy.
	copyFileSync(args.baseDbPath, derivedPath, constants.COPYFILE_FICLONE)

	const db = new Database(derivedPath, { strict: true })
	try {
		db.run('PRAGMA journal_mode = DELETE;')
		db.run('PRAGMA synchronous = OFF;')
		const extensionModels = args.vendors.flatMap((each) => each.models)
		db.transaction(() => {
			const deleteModel = db.query('DELETE FROM models WHERE id = ?')
			const deleteSchema = db.query('DELETE FROM model_schemas WHERE model = ?')
			const deleteFields = db.query('DELETE FROM model_fields WHERE model = ?')
			const deleteExamples = db.query('DELETE FROM examples WHERE model = ?')
			const deleteFts = db.query('DELETE FROM models_fts WHERE id = ?')
			for (const model of extensionModels) {
				deleteModel.run(model.id)
				deleteSchema.run(model.id)
				deleteFields.run(model.id)
				deleteExamples.run(model.id)
				deleteFts.run(model.id)
			}
			insertCatalogModels(db, extensionModels, args.vendors, args.rates)
			// Bake first-account credit-to-USD rates into snapshot models (e.g. hf)
			// so `models.default_usd` and `spec(id)` read the exact same table.
			const updateRate = db.query(
				`UPDATE models
				 SET default_usd = round(default_credits * ?, 6)
				 WHERE provider = ? AND default_usd IS NULL AND default_credits IS NOT NULL`,
			)
			for (const [prefix, rate] of args.rates) {
				if (!Number.isFinite(rate) || rate < 0) continue
				updateRate.run(rate, prefix)
			}
			const countRow = db
				.query<{ n: number }, []>('SELECT count(*) AS n FROM models')
				.get()
			if (countRow) {
				db.query(
					"INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('model_count', ?)",
				).run(String(countRow.n))
			}
		})()
	} catch (error) {
		try {
			db.close()
		} catch {
			// ignore
		}
		removeDbFile(derivedPath)
		throw error
	}
	db.close()
	return derivedPath
}

/**
 * Opens the ONE catalog database for a command:
 * - Without extension models: returns the cached base snapshot path directly
 *   (zero file copy).
 * - With extension models: copies the base snapshot into a per-command
 *   `derived-<pid>-<rand>.db`, inserts extension models and bakes first-account
 *   credit prices once, and deletes the copy on `close()`, process exit, or
 *   SIGINT/SIGTERM.
 */
export async function openCatalog(
	options: OpenCatalogOptions,
): Promise<CatalogSession> {
	const ensured = await ensureCatalogDb(options)
	cleanupOrphanDerived(ensured.cacheDir)

	const derived = hasExtensionModels(options.vendors)
	let currentPath = derived
		? deriveCatalogDb({
				baseDbPath: ensured.dbPath,
				cacheDir: ensured.cacheDir,
				vendors: options.vendors,
				rates: options.rates,
			})
		: ensured.dbPath
	let generatedAt = ensured.generatedAt
	let closed = false

	const cleanup = () => {
		if (closed) return
		closed = true
		if (derived) removeDbFile(currentPath)
	}

	const onExit = () => cleanup()
	const onSigInt = () => {
		cleanup()
		detachHandlers()
		if (process.listenerCount('SIGINT') === 0) {
			process.kill(process.pid, 'SIGINT')
		}
	}
	const onSigTerm = () => {
		cleanup()
		detachHandlers()
		if (process.listenerCount('SIGTERM') === 0) {
			process.kill(process.pid, 'SIGTERM')
		}
	}
	const detachHandlers = () => {
		process.off('exit', onExit)
		process.off('SIGINT', onSigInt)
		process.off('SIGTERM', onSigTerm)
	}

	if (derived) {
		process.on('exit', onExit)
		process.on('SIGINT', onSigInt)
		process.on('SIGTERM', onSigTerm)
	}

	return {
		get dbPath() {
			return currentPath
		},
		derived,
		cacheDir: ensured.cacheDir,
		get generatedAt() {
			return generatedAt
		},
		async refreshForMissing() {
			const check = await checkCatalogForMissing({
				vendors: options.vendors,
				cacheDir: ensured.cacheDir,
				baseUrl: options.baseUrl,
				tableVersion: options.tableVersion,
				fetch: options.fetch,
				now: options.now,
				cooldownMs: options.missingCooldownMs,
			})
			if (!check.updated) {
				return {
					checked: check.checked,
					updated: false,
					...(check.error ? { error: check.error } : {}),
				}
			}
			generatedAt = readGeneratedAt(check.dbPath)
			if (derived) {
				const previous = currentPath
				currentPath = deriveCatalogDb({
					baseDbPath: check.dbPath,
					cacheDir: ensured.cacheDir,
					vendors: options.vendors,
					rates: options.rates,
				})
				removeDbFile(previous)
			} else {
				currentPath = check.dbPath
			}
			return { checked: true, updated: true }
		},
		close() {
			cleanup()
			if (derived) detachHandlers()
		},
	}
}
