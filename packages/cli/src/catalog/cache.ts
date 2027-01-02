import type {
	CatalogManifest,
	CatalogModel,
	CatalogSnapshot,
} from '@celados/pica-core/catalog'

import { domainError } from '@celados/argc'
import {
	CATALOG_DEFAULT_BASE_URL,
	parseCatalogManifest,
	parseCatalogSnapshot,
} from '@celados/pica-core/catalog'
import { isRecord } from '@celados/pica-core/pointer'
import { Database } from 'bun:sqlite'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import type { Vendor } from '../vendors/vendor.ts'

import { cacheDir } from '../paths.ts'
import { BUILTIN_VENDORS } from '../vendors/builtins.ts'
import { vendorOf } from '../vendors/vendor.ts'
import {
	CATALOG_DDL,
	CATALOG_INDEXES,
	CATALOG_TABLE_VERSION,
} from './schema.ts'

type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>

// Local model catalog cache under `$XDG_CACHE_HOME/pica`:
// - `package.json.zst`: verified zstd JSON package downloaded from R2
// - `catalog-v<TABLE_VERSION>-<random>.db`: SQLite tables, the newest one is
//   current. Every build is a new file: macOS fails each later read of a
//   database whose file was replaced or removed (SQLITE_IOERR_VNODE)
// - `state.json`: last check timestamp, sha256, backoff, missing-id cooldown
// - `refresh.lock`: single-flight lock for detached hourly refresh worker

const DEFAULT_CHECK_INTERVAL_MS = 60 * 60 * 1000
const DEFAULT_MISSING_COOLDOWN_MS = 60 * 1000
const SPAWN_GRACE_MS = 10 * 1000
const LOCK_STALE_MS = 2 * 60 * 1000
const WORKER_TIMEOUT_MS = 60 * 1000
const BASE_BACKOFF_MS = 60 * 1000
const MAX_BACKOFF_MS = 60 * 60 * 1000
/** How long a reader may keep a database that a newer one took over from. */
const SUPERSEDED_GRACE_MS = 60 * 60 * 1000

const PACKAGE_FILE = 'package.json.zst'
const STATE_FILE = 'state.json'
const LOCK_FILE = 'refresh.lock'

type CatalogCacheState = {
	notice?: string
	inputDigest?: string
	sha256: string | null
	generatedAt: string | null
	checkedAt: number
	missingCheckedAt: number
	backoffUntil: number | null
	consecutiveFailures: number
	lastError: string | null
}

type RefreshLockPayload = {
	pid: number
	token: string
	startedAt: number
	phase: 'spawning' | 'running'
}

type LockSnapshot = {
	ino: bigint
	dev: bigint
	payload: RefreshLockPayload
}

const truthyEnv = (raw: string | undefined): boolean => {
	const v = raw?.trim().toLowerCase()
	return v === '1' || v === 'true' || v === 'yes'
}

const falsyEnv = (raw: string | undefined): boolean => {
	const v = raw?.trim().toLowerCase()
	return v === '0' || v === 'false' || v === 'no'
}

export function isCatalogOffline(): boolean {
	return truthyEnv(process.env.PICA_OFFLINE)
}

function isCatalogRefreshDisabled(): boolean {
	return (
		isCatalogOffline() ||
		truthyEnv(process.env.PICA_NO_REFRESH) ||
		falsyEnv(process.env.PICA_CATALOG_REFRESH)
	)
}

function catalogBaseUrl(override?: string): string {
	const raw =
		override?.trim() ||
		process.env.PICA_CATALOG_URL?.trim() ||
		CATALOG_DEFAULT_BASE_URL
	return raw.endsWith('/') ? raw : `${raw}/`
}

function checkIntervalMs(override?: number): number {
	if (override !== undefined) return override
	const env = Number(process.env.PICA_CATALOG_CHECK_INTERVAL_MS)
	return Number.isFinite(env) && env >= 0 ? env : DEFAULT_CHECK_INTERVAL_MS
}

function missingCooldownMs(override?: number): number {
	if (override !== undefined) return override
	const env = Number(process.env.PICA_CATALOG_MISSING_COOLDOWN_MS)
	return Number.isFinite(env) && env >= 0 ? env : DEFAULT_MISSING_COOLDOWN_MS
}

type CatalogDbFile = {
	path: string
	tableVersion: number
	builtAt: number
}

/** Every catalog database in `dir`, newest first, whatever its table version. */
function catalogDbFiles(dir: string): CatalogDbFile[] {
	if (!existsSync(dir)) return []
	return readdirSync(dir)
		.flatMap((name) => {
			const version = /^catalog-v(\d+)(?:-[0-9a-f]+)?\.db$/u.exec(name)?.[1]
			if (version === undefined) return []
			const path = join(dir, name)
			const stat = statSync(path, { throwIfNoEntry: false })
			return stat
				? [{ path, tableVersion: Number(version), builtAt: stat.mtimeMs }]
				: []
		})
		.toSorted((a, b) => b.builtAt - a.builtAt)
}

/** The current database: the newest readable one of this table version. */
function currentCatalogDb(dir: string, tableVersion: number) {
	for (const file of catalogDbFiles(dir)) {
		if (file.tableVersion !== tableVersion) continue
		const meta = readDbMeta(file.path)
		if (meta?.tableVersion === tableVersion) return { path: file.path, ...meta }
	}
	return null
}

export function catalogDbPath(
	dir: string,
	tableVersion = CATALOG_TABLE_VERSION,
): string | null {
	return currentCatalogDb(dir, tableVersion)?.path ?? null
}

/** Removes databases that were taken over from long enough ago that no one reads them. */
function removeSupersededDbs(dir: string): void {
	const files = catalogDbFiles(dir)
	for (const [index, file] of files.entries()) {
		const successor = files[index - 1]
		if (!successor || Date.now() - successor.builtAt < SUPERSEDED_GRACE_MS)
			continue
		try {
			unlinkSync(file.path)
		} catch {
			// Another process removed it first.
		}
	}
}

function isAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return (error as { code?: unknown }).code === 'EPERM'
	}
}

export function atomicWriteFile(path: string, data: Uint8Array | string): void {
	const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
	writeFileSync(tmp, data)
	renameSync(tmp, path)
}

export function readCacheState(dir: string): CatalogCacheState {
	const path = join(dir, STATE_FILE)
	try {
		const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
		if (!isRecord(raw)) throw new Error('bad state')
		return {
			...(typeof raw.notice === 'string' ? { notice: raw.notice } : {}),
			...(typeof raw.inputDigest === 'string'
				? { inputDigest: raw.inputDigest }
				: {}),
			sha256: typeof raw.sha256 === 'string' ? raw.sha256 : null,
			generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : null,
			checkedAt: typeof raw.checkedAt === 'number' ? raw.checkedAt : 0,
			missingCheckedAt:
				typeof raw.missingCheckedAt === 'number' ? raw.missingCheckedAt : 0,
			backoffUntil:
				typeof raw.backoffUntil === 'number' ? raw.backoffUntil : null,
			consecutiveFailures:
				typeof raw.consecutiveFailures === 'number' &&
				raw.consecutiveFailures >= 0
					? raw.consecutiveFailures
					: 0,
			lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
		}
	} catch {
		return {
			sha256: null,
			generatedAt: null,
			checkedAt: 0,
			missingCheckedAt: 0,
			backoffUntil: null,
			consecutiveFailures: 0,
			lastError: null,
		}
	}
}

export function writeCacheState(dir: string, state: CatalogCacheState): void {
	mkdirSync(dir, { recursive: true })
	atomicWriteFile(join(dir, STATE_FILE), `${JSON.stringify(state)}\n`)
}

function backoffMsFor(failures: number): number {
	const exp = Math.max(0, Math.min(10, failures - 1))
	return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exp)
}

/** SQLite sorts NULL first, which made `ORDER BY popularity_rank` begin with the models nobody ranked. */
const UNRANKED = 1_000_000

const defaultUsdOf = (
	model: CatalogModel,
	vendors: readonly Vendor[],
	rates: ReadonlyMap<string, number>,
) =>
	vendorOf(vendors, model.provider)?.defaultCallUsd(
		model,
		rates.get(model.provider) ?? null,
	) ?? null

/**
 * Inserts catalog models into `models`, `model_schemas`, `model_fields`,
 * `examples`, and `models_fts`. Shared by base snapshot builds and per-command
 * derived catalogs for extensions.
 */
export function insertCatalogModels(
	db: Database,
	models: readonly CatalogModel[],
	vendors: readonly Vendor[],
	rates: ReadonlyMap<string, number> = new Map(),
): void {
	const insertModel = db.query(
		`INSERT INTO models (
			id, provider, name, description, task, category,
			takes, makes, unit_price, unit, default_usd, default_credits, quotable, popularity_rank,
			released_at, updated_at, retires_at, replacement, tags, family, kind, license
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
	const insertSchema = db.query(
		'INSERT INTO model_schemas (model, input_schema, output_schema) VALUES (?, ?, ?)',
	)
	const insertField = db.query(
		`INSERT INTO model_fields (
			model, dir, path, type, required, is_file,
			default_value, enum_values, description
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
	const insertExample = db.query(
		'INSERT INTO examples (model, field, prompt, value) VALUES (?, ?, ?, ?)',
	)
	const insertFts = db.query(
		'INSERT INTO models_fts (id, name, description, tags, examples) VALUES (?, ?, ?, ?, ?)',
	)

	for (const model of models) {
		const tagsText = model.tags.length > 0 ? model.tags.join(',') : null
		const defaultUsd = defaultUsdOf(model, vendors, rates)
		const vendor = vendorOf(vendors, model.provider)
		const hasRate = rates.has(model.provider)
		const baseQuotable = vendor?.isQuotable
			? vendor.isQuotable(model)
			: model.quotable
		const quotable =
			baseQuotable &&
			!(
				vendor !== undefined &&
				vendor.models.length > 0 &&
				model.defaultCredits !== null &&
				defaultUsd === null &&
				!hasRate
			)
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
			defaultUsd,
			model.defaultCredits ?? null,
			quotable ? 1 : 0,
			model.popularityRank ?? UNRANKED,
			model.releasedAt,
			model.updatedAt,
			model.retiresAt ?? null,
			model.replacement ?? null,
			tagsText,
			model.family,
			model.kind,
			model.license,
		)

		if (model.inputSchema) {
			insertSchema.run(
				model.id,
				JSON.stringify(model.inputSchema),
				model.outputSchema ? JSON.stringify(model.outputSchema) : null,
			)
		}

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
}

/**
 * Builds a complete SQLite catalog database in `dir` under a new name and
 * returns its path. It gets that name only once it is whole, and the database
 * it takes over from stays, so readers never see half a file or lose theirs.
 */
export function buildCatalogDbFile(
	snapshot: CatalogSnapshot,
	sha256: string,
	dir: string,
	vendors: readonly Vendor[],
	tableVersion = CATALOG_TABLE_VERSION,
): string {
	const destPath = join(
		dir,
		`catalog-v${tableVersion}-${randomUUID().replaceAll('-', '')}.db`,
	)
	mkdirSync(dir, { recursive: true })
	const tmpPath = `${destPath}.tmp-${process.pid}`
	const db = new Database(tmpPath, { strict: true })
	try {
		db.run('PRAGMA page_size = 4096;')
		db.run('PRAGMA journal_mode = DELETE;')
		db.run('PRAGMA synchronous = OFF;')
		db.run(CATALOG_DDL)

		const insertMeta = db.query(
			'INSERT INTO catalog_meta (key, value) VALUES (?, ?)',
		)

		db.transaction(() => {
			insertMeta.run('format_version', String(snapshot.version))
			insertMeta.run('table_version', String(tableVersion))
			insertMeta.run('sha256', sha256)
			insertMeta.run('generated_at', snapshot.generatedAt)
			insertMeta.run('model_count', String(snapshot.models.length))
			insertCatalogModels(db, snapshot.models, vendors)
		})()

		db.run(CATALOG_INDEXES)
		db.run("INSERT INTO models_fts(models_fts) VALUES ('optimize');")
	} catch (error) {
		try {
			db.close()
		} catch {
			// ignore close error
		}
		try {
			unlinkSync(tmpPath)
		} catch {
			// ignore cleanup error
		}
		throw error
	}
	db.close()
	renameSync(tmpPath, destPath)

	removeSupersededDbs(dir)
	return destPath
}

function decodeAndVerifyPackage(
	zstdBytes: Uint8Array,
	expectedSha256?: string,
	expectedSize?: number,
): { snapshot: CatalogSnapshot; sha256: string } {
	if (expectedSize !== undefined && zstdBytes.byteLength !== expectedSize) {
		throw new Error(
			`Catalog package size mismatch: expected ${expectedSize} bytes, got ${zstdBytes.byteLength}`,
		)
	}
	const actualSha256 = createHash('sha256').update(zstdBytes).digest('hex')
	if (expectedSha256 !== undefined && actualSha256 !== expectedSha256) {
		throw new Error(
			`Catalog package sha256 mismatch: expected ${expectedSha256}, got ${actualSha256}`,
		)
	}
	const decompressed = Bun.zstdDecompressSync(zstdBytes)
	const parsed: unknown = JSON.parse(new TextDecoder().decode(decompressed))
	const snapshot = parseCatalogSnapshot(parsed)
	return { snapshot, sha256: actualSha256 }
}

function resolvePackageUrl(manifest: CatalogManifest, baseUrl: string): string {
	// If `PICA_CATALOG_URL` points to a custom origin (e.g. local test server)
	// while `manifest.url` still names the default host, fetch the filename from `baseUrl`.
	try {
		const base = new URL(baseUrl)
		const resolved = new URL(manifest.url, base)
		if (
			resolved.origin !== base.origin &&
			baseUrl !== CATALOG_DEFAULT_BASE_URL
		) {
			return new URL(`${manifest.sha256}.json.zst`, base).toString()
		}
		return resolved.toString()
	} catch {
		return new URL(`${manifest.sha256}.json.zst`, baseUrl).toString()
	}
}

async function fetchManifest(
	baseUrl: string,
	options: { fetch?: FetchLike; signal?: AbortSignal; timeoutMs?: number },
): Promise<CatalogManifest> {
	const fetchImpl = options.fetch ?? fetch
	const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000)
	const signal = options.signal
		? AbortSignal.any([options.signal, timeout])
		: timeout
	const url = new URL('latest.json', baseUrl).toString()
	const response = await fetchImpl(url, {
		method: 'GET',
		headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
		signal,
	})
	if (!response.ok) {
		const text = await response.text().catch(() => '')
		throw new Error(
			`HTTP ${response.status} fetching ${url}${text ? `: ${text.slice(0, 120)}` : ''}`,
		)
	}
	return parseCatalogManifest(await response.json())
}

async function fetchAndVerifyPackage(
	manifest: CatalogManifest,
	baseUrl: string,
	options: { fetch?: FetchLike; signal?: AbortSignal; timeoutMs?: number },
): Promise<{
	zstdBytes: Uint8Array
	snapshot: CatalogSnapshot
	sha256: string
}> {
	const fetchImpl = options.fetch ?? fetch
	const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000)
	const signal = options.signal
		? AbortSignal.any([options.signal, timeout])
		: timeout
	const url = resolvePackageUrl(manifest, baseUrl)
	const response = await fetchImpl(url, { method: 'GET', signal })
	if (!response.ok) {
		const text = await response.text().catch(() => '')
		throw new Error(
			`HTTP ${response.status} downloading ${url}${text ? `: ${text.slice(0, 120)}` : ''}`,
		)
	}
	const zstdBytes = new Uint8Array(await response.arrayBuffer())
	const { snapshot, sha256 } = decodeAndVerifyPackage(
		zstdBytes,
		manifest.sha256,
		manifest.size,
	)
	return { zstdBytes, snapshot, sha256 }
}

function readDbMeta(dbPath: string): {
	sha256: string | null
	generatedAt: string | null
	tableVersion: number | null
} | null {
	if (!existsSync(dbPath)) return null
	let db: Database | null = null
	try {
		db = new Database(dbPath, { readonly: true, strict: true })
		const rows = db.query('SELECT key, value FROM catalog_meta').all() as {
			key: string
			value: string
		}[]
		const map = new Map(rows.map((r) => [r.key, r.value]))
		const tv = Number(map.get('table_version'))
		return {
			sha256: map.get('sha256') ?? null,
			generatedAt: map.get('generated_at') ?? null,
			tableVersion: Number.isInteger(tv) ? tv : null,
		}
	} catch {
		return null
	} finally {
		try {
			db?.close()
		} catch {
			// ignore
		}
	}
}

export type EnsureCatalogOptions = {
	cachedOnly?: boolean
	vendors: readonly Vendor[]
	cacheDir?: string
	baseUrl?: string
	tableVersion?: number
	fetch?: FetchLike
	now?: () => number
	/** Suppress the one-line stderr notice on first download (for internal callers). */
	silent?: boolean
	/** Custom writer for the one-line first-download stderr message. */
	stderr?: (line: string) => void
}

type EnsureCatalogResult = {
	dbPath: string
	cacheDir: string
	sha256: string | null
	generatedAt: string | null
	state: CatalogCacheState
	downloaded: boolean
	rebuilt: boolean
}

/**
 * Ensures the local SQLite catalog database exists and matches this CLI's
 * table version:
 * 1. If a valid database of this table version exists, returns the newest.
 * 2. Else if `package.json.zst` already exists on disk (e.g. CLI upgraded
 *    table version), rebuilds the database locally with zero download.
 * 3. Else downloads from R2 (`latest.json` + `<sha256>.json.zst`), printing
 *    one line to stderr, and fails clearly when offline or unreachable.
 */
export async function ensureCatalogDb(
	options: EnsureCatalogOptions,
): Promise<EnsureCatalogResult> {
	const dir = options.cacheDir ?? cacheDir()
	const tableVersion = options.tableVersion ?? CATALOG_TABLE_VERSION
	const pkgPath = join(dir, PACKAGE_FILE)
	const now = options.now ?? Date.now

	const current = currentCatalogDb(dir, tableVersion)
	if (current) {
		const state = readCacheState(dir)
		return {
			dbPath: current.path,
			cacheDir: dir,
			sha256: current.sha256 ?? state.sha256,
			generatedAt: current.generatedAt ?? state.generatedAt,
			state,
			downloaded: false,
			rebuilt: false,
		}
	}

	// Rebuild from already-cached package without downloading when table version changed.
	if (existsSync(pkgPath)) {
		try {
			const zstdBytes = new Uint8Array(readFileSync(pkgPath))
			const state = readCacheState(dir)
			const { snapshot, sha256 } = decodeAndVerifyPackage(
				zstdBytes,
				state.sha256 ?? undefined,
			)
			const dbPath = buildCatalogDbFile(
				snapshot,
				sha256,
				dir,
				options.vendors,
				tableVersion,
			)
			const updatedState: CatalogCacheState = {
				...state,
				sha256,
				generatedAt: snapshot.generatedAt,
			}
			writeCacheState(dir, updatedState)
			return {
				dbPath,
				cacheDir: dir,
				sha256,
				generatedAt: snapshot.generatedAt,
				state: updatedState,
				downloaded: false,
				rebuilt: true,
			}
		} catch {
			// Local package is damaged; fall through to download a fresh copy.
		}
	}

	// First use with nothing cached on this machine.
	const baseUrl = catalogBaseUrl(options.baseUrl)
	if (options.cachedOnly)
		throw domainError('CATALOG_UNAVAILABLE', 'Public catalog not cached.')
	if (isCatalogOffline()) {
		throw domainError(
			'CATALOG_UNAVAILABLE',
			'No model catalog is cached on this machine and PICA_OFFLINE is set.',
			{
				hint: `Connect to the network, unset PICA_OFFLINE, and re-run to download the catalog from ${baseUrl} (cached under ${dir}).`,
			},
		)
	}

	if (!options.silent) {
		const writeStderr =
			options.stderr ?? ((line: string) => process.stderr.write(line))
		writeStderr('Downloading model catalog...\n')
	}

	try {
		const manifest = await fetchManifest(baseUrl, {
			fetch: options.fetch,
			timeoutMs: 15_000,
		})
		const { zstdBytes, snapshot, sha256 } = await fetchAndVerifyPackage(
			manifest,
			baseUrl,
			{ fetch: options.fetch, timeoutMs: 30_000 },
		)
		mkdirSync(dir, { recursive: true })
		atomicWriteFile(pkgPath, zstdBytes)
		const dbPath = buildCatalogDbFile(
			snapshot,
			sha256,
			dir,
			options.vendors,
			tableVersion,
		)
		const ts = now()
		const nextState: CatalogCacheState = {
			sha256,
			generatedAt: snapshot.generatedAt,
			checkedAt: ts,
			missingCheckedAt: ts,
			backoffUntil: null,
			consecutiveFailures: 0,
			lastError: null,
		}
		writeCacheState(dir, nextState)
		return {
			dbPath,
			cacheDir: dir,
			sha256,
			generatedAt: snapshot.generatedAt,
			state: nextState,
			downloaded: true,
			rebuilt: false,
		}
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error)
		throw domainError(
			'CATALOG_UNAVAILABLE',
			`Could not download the model catalog from ${baseUrl}: ${reason}`,
			{
				hint: `Check network access to ${baseUrl} (or set PICA_CATALOG_URL to a reachable mirror) and run the command again.`,
			},
		)
	}
}

type RefreshCatalogResult =
	| { ok: true; updated: false; sha256: string; generatedAt: string }
	| {
			ok: true
			updated: true
			/** The new database; a path from before still reads the old catalog. */
			dbPath: string
			sha256: string
			generatedAt: string
	  }
	| { ok: false; error: string }

/**
 * Checks `latest.json`, downloads `<sha256>.json.zst` ONLY when the hash
 * differs, verifies sha256/size/schema, swaps `package.json.zst`,
 * builds a new database, and records backoff on any error or damaged package
 * (leaving the existing local catalog untouched).
 */
export async function refreshCatalogNow(options: {
	vendors: readonly Vendor[]
	cacheDir?: string
	baseUrl?: string
	tableVersion?: number
	fetch?: FetchLike
	signal?: AbortSignal
	now?: () => number
	manifestTimeoutMs?: number
	packageTimeoutMs?: number
	recordMissingCheck?: boolean
}): Promise<RefreshCatalogResult> {
	const dir = options.cacheDir ?? cacheDir()
	const tableVersion = options.tableVersion ?? CATALOG_TABLE_VERSION
	const pkgPath = join(dir, PACKAGE_FILE)
	const baseUrl = catalogBaseUrl(options.baseUrl)
	const now = options.now ?? Date.now
	const state = readCacheState(dir)
	const current = currentCatalogDb(dir, tableVersion)
	const currentSha = current?.sha256 ?? state.sha256

	try {
		const manifest = await fetchManifest(baseUrl, {
			fetch: options.fetch,
			signal: options.signal,
			timeoutMs: options.manifestTimeoutMs ?? 15_000,
		})
		const ts = now()

		if (
			currentSha !== null &&
			manifest.sha256 === currentSha &&
			current !== null
		) {
			writeCacheState(dir, {
				...state,
				sha256: currentSha,
				generatedAt: state.generatedAt ?? manifest.generatedAt,
				checkedAt: ts,
				...(options.recordMissingCheck ? { missingCheckedAt: ts } : {}),
				backoffUntil: null,
				consecutiveFailures: 0,
				lastError: null,
			})
			return {
				ok: true,
				updated: false,
				sha256: currentSha,
				generatedAt: state.generatedAt ?? manifest.generatedAt,
			}
		}

		const { zstdBytes, snapshot, sha256 } = await fetchAndVerifyPackage(
			manifest,
			baseUrl,
			{
				fetch: options.fetch,
				signal: options.signal,
				timeoutMs: options.packageTimeoutMs ?? 30_000,
			},
		)

		mkdirSync(dir, { recursive: true })
		atomicWriteFile(pkgPath, zstdBytes)
		const dbPath = buildCatalogDbFile(
			snapshot,
			sha256,
			dir,
			options.vendors,
			tableVersion,
		)

		writeCacheState(dir, {
			sha256,
			generatedAt: snapshot.generatedAt,
			checkedAt: ts,
			missingCheckedAt: options.recordMissingCheck
				? ts
				: state.missingCheckedAt,
			backoffUntil: null,
			consecutiveFailures: 0,
			lastError: null,
		})
		return {
			ok: true,
			updated: true,
			dbPath,
			sha256,
			generatedAt: snapshot.generatedAt,
		}
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error)
		const ts = now()
		const failures = state.consecutiveFailures + 1
		writeCacheState(dir, {
			...state,
			...(options.recordMissingCheck ? { missingCheckedAt: ts } : {}),
			backoffUntil: ts + backoffMsFor(failures),
			consecutiveFailures: failures,
			lastError: reason,
		})
		return { ok: false, error: reason }
	}
}

/**
 * Checks `latest.json` synchronously with a short limit when a command asks for
 * a model id not in the local catalog, rate-limited to at most once a minute.
 */
export async function checkCatalogForMissing(options: {
	vendors: readonly Vendor[]
	cacheDir?: string
	baseUrl?: string
	tableVersion?: number
	fetch?: FetchLike
	now?: () => number
	cooldownMs?: number
}): Promise<
	| { checked: boolean; updated: false; error?: string }
	| { checked: true; updated: true; dbPath: string; error?: undefined }
> {
	if (isCatalogOffline()) return { checked: false, updated: false }
	const dir = options.cacheDir ?? cacheDir()
	const now = options.now ?? Date.now
	const ts = now()
	const state = readCacheState(dir)
	const cooldown = missingCooldownMs(options.cooldownMs)
	const lastCheck = Math.max(state.checkedAt, state.missingCheckedAt)
	if (lastCheck > 0 && ts - lastCheck < cooldown) {
		return { checked: false, updated: false }
	}

	const res = await refreshCatalogNow({
		cacheDir: dir,
		baseUrl: options.baseUrl,
		tableVersion: options.tableVersion,
		vendors: options.vendors,
		fetch: options.fetch,
		now,
		manifestTimeoutMs: 4_000,
		packageTimeoutMs: 8_000,
		recordMissingCheck: true,
	})
	if (!res.ok) return { checked: true, updated: false, error: res.error }
	return res.updated
		? { checked: true, updated: true, dbPath: res.dbPath }
		: { checked: true, updated: false }
}

// ---- Single-flight cross-process lock & detached hourly worker --------------

function readLockSnapshot(lockPath: string): LockSnapshot | null {
	try {
		const st = statSync(lockPath, { bigint: true })
		const raw: unknown = JSON.parse(readFileSync(lockPath, 'utf8'))
		if (
			!isRecord(raw) ||
			typeof raw.pid !== 'number' ||
			typeof raw.token !== 'string' ||
			typeof raw.startedAt !== 'number' ||
			(raw.phase !== 'spawning' && raw.phase !== 'running')
		) {
			return null
		}
		return {
			ino: st.ino,
			dev: st.dev,
			payload: {
				pid: raw.pid,
				token: raw.token,
				startedAt: raw.startedAt,
				phase: raw.phase,
			},
		}
	} catch {
		return null
	}
}

function unlinkIfUnchanged(lockPath: string, expected: LockSnapshot): boolean {
	try {
		const current = readLockSnapshot(lockPath)
		if (
			!current ||
			current.ino !== expected.ino ||
			current.dev !== expected.dev ||
			current.payload.token !== expected.payload.token
		) {
			return false
		}
		unlinkSync(lockPath)
		return true
	} catch {
		return false
	}
}

/**
 * Atomically claims `refresh.lock` using `O_CREAT | O_EXCL` (`wx`), taking over
 * a dead or stale lock only after verifying `(ino, dev)` and `token`.
 */
export function tryAcquireRefreshLock(
	dir: string,
	options: {
		pid?: number
		phase?: 'spawning' | 'running'
		now?: () => number
	} = {},
): LockSnapshot | null {
	mkdirSync(dir, { recursive: true })
	const lockPath = join(dir, LOCK_FILE)
	const pid = options.pid ?? process.pid
	const phase = options.phase ?? 'spawning'
	const now = options.now ?? Date.now

	for (let attempt = 0; attempt < 3; attempt += 1) {
		const ts = now()
		const payload: RefreshLockPayload = {
			pid,
			token: randomUUID(),
			startedAt: ts,
			phase,
		}
		try {
			writeFileSync(lockPath, JSON.stringify(payload), {
				encoding: 'utf8',
				flag: 'wx',
			})
			const st = statSync(lockPath, { bigint: true })
			return { ino: st.ino, dev: st.dev, payload }
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null
		}

		const existing = readLockSnapshot(lockPath)
		if (!existing) {
			// Corrupt or just-removed lockfile; clean up if still unparseable.
			try {
				unlinkSync(lockPath)
			} catch {
				// ignore
			}
			continue
		}

		const age = ts - existing.payload.startedAt
		const active =
			existing.payload.phase === 'spawning'
				? age >= 0 && age < SPAWN_GRACE_MS
				: isAlive(existing.payload.pid) && age >= 0 && age < LOCK_STALE_MS

		if (active) return null
		unlinkIfUnchanged(lockPath, existing)
	}
	return null
}

function adoptRefreshLock(
	dir: string,
	token: string,
	now = Date.now,
): LockSnapshot | null {
	const lockPath = join(dir, LOCK_FILE)
	const current = readLockSnapshot(lockPath)
	if (!current || current.payload.token !== token) return null
	const updated: RefreshLockPayload = {
		pid: process.pid,
		token,
		startedAt: now(),
		phase: 'running',
	}
	atomicWriteFile(lockPath, JSON.stringify(updated))
	try {
		const st = statSync(lockPath, { bigint: true })
		return { ino: st.ino, dev: st.dev, payload: updated }
	} catch {
		return null
	}
}

export function releaseRefreshLock(dir: string, held: LockSnapshot): void {
	unlinkIfUnchanged(join(dir, LOCK_FILE), held)
}

function isCatalogCheckDue(
	state: CatalogCacheState,
	now: number,
	intervalOverride?: number,
): boolean {
	if (state.backoffUntil !== null && now < state.backoffUntil) return false
	const interval = checkIntervalMs(intervalOverride)
	return now - state.checkedAt >= interval
}

/**
 * Starts a detached background refresh worker of the same CLI binary when the
 * last check is over an hour old (and not in backoff or disabled). Returns true
 * when a worker was spawned.
 */
export function maybeSpawnBackgroundRefresh(
	options: {
		cacheDir?: string
		now?: () => number
		checkIntervalMs?: number
		extensionPrefix?: string
	} = {},
): boolean {
	if (isCatalogRefreshDisabled()) return false
	const dir = options.cacheDir ?? cacheDir()
	const now = options.now ?? Date.now
	const state = readCacheState(dir)
	if (!isCatalogCheckDue(state, now(), options.checkIntervalMs)) return false

	const scriptPath = process.argv[1]
	if (!scriptPath || !existsSync(scriptPath)) return false

	const lock = tryAcquireRefreshLock(dir, { phase: 'spawning', now })
	if (!lock) return false

	const runtimeArgs = process.execArgv.filter(
		(arg) => arg !== '-e' && arg !== '--eval',
	)
	try {
		const child = spawn(
			process.execPath,
			[...runtimeArgs, scriptPath, '--catalog-refresh'],
			{
				detached: true,
				stdio: 'ignore',
				env: {
					...process.env,
					PICA_CACHE_DIR: dir,
					PICA_REFRESH_TOKEN: lock.payload.token,
					PICA_REFRESH_EXTENSION: options.extensionPrefix ?? '',
				},
			},
		)
		child.unref()
		return true
	} catch {
		releaseRefreshLock(dir, lock)
		return false
	}
}

/**
 * Detached background refresh entrypoint (`pica --catalog-refresh`).
 * Silent, single-flight, bounded by a hard timeout, never fails loudly.
 */
export async function runRefreshWorker(): Promise<number> {
	if (isCatalogRefreshDisabled()) return 0
	const dir = cacheDir()
	const token = process.env.PICA_REFRESH_TOKEN?.trim()
	const held = token
		? (adoptRefreshLock(dir, token) ??
			tryAcquireRefreshLock(dir, { phase: 'running' }))
		: tryAcquireRefreshLock(dir, { phase: 'running' })
	if (!held) return 0

	const timeoutMs = Number(process.env.PICA_REFRESH_TIMEOUT_MS)
	const signal = AbortSignal.timeout(
		Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : WORKER_TIMEOUT_MS,
	)

	try {
		const prefix = process.env.PICA_REFRESH_EXTENSION
		if (prefix) {
			const { refreshExtension } = await import('./source.ts')
			await refreshExtension(prefix, dir, signal)
			return 0
		}
		await refreshCatalogNow({
			vendors: BUILTIN_VENDORS,
			cacheDir: dir,
			signal,
			manifestTimeoutMs: 15_000,
			packageTimeoutMs: 30_000,
		})
	} catch {
		// Never write to terminal or crash loudly from background refresh.
	} finally {
		releaseRefreshLock(dir, held)
	}
	return 0
}

/** Human-readable catalog age for `MODEL_NOT_FOUND` hints (e.g. "12m ago", "2h ago"). */
export function formatCatalogAge(
	generatedAt: string | null,
	nowMs = Date.now(),
): string {
	if (!generatedAt) return 'unknown age'
	const ts = Date.parse(generatedAt)
	if (Number.isNaN(ts)) return generatedAt
	const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000))
	if (diffSec < 60) return `${diffSec}s ago`
	const diffMin = Math.floor(diffSec / 60)
	if (diffMin < 60) return `${diffMin}m ago`
	const diffHours = Math.floor(diffMin / 60)
	if (diffHours < 48) return `${diffHours}h ago`
	const diffDays = Math.floor(diffHours / 24)
	return `${diffDays}d ago`
}
