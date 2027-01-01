import { domainError } from '@celados/argc'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
	constants,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	rmSync,
	utimesSync,
} from 'node:fs'
import { join } from 'node:path'

import type { Vendor, VendorAccount } from '../vendors/vendor.ts'

import { cacheDir } from '../paths.ts'
import {
	checkCatalogForMissing,
	ensureCatalogDb,
	insertCatalogModels,
	type EnsureCatalogOptions,
} from './cache.ts'
import {
	CATALOG_DDL,
	CATALOG_INDEXES,
	CATALOG_TABLE_VERSION,
} from './schema.ts'
import {
	fingerprint,
	prune,
	readSource,
	type Slice,
	unavailable,
} from './source.ts'

type OpenCatalogOptions = EnsureCatalogOptions & {
	rates: ReadonlyMap<string, number>
	accounts?: readonly VendorAccount[]
	missingCooldownMs?: number
	skipBackgroundRefresh?: boolean
	/** Plan and execution need only the named provider. SQL needs the union. */
	target?: string
	namedIds?: readonly string[]
}

export type CatalogSession = {
	readonly dbPath: string
	readonly derived: boolean
	readonly cacheDir: string
	readonly generatedAt: string | null
	readonly notice: string
	readonly publicCatalog: boolean
	refreshForMissing(
		ids: readonly string[],
	): Promise<{ checked: boolean; updated: boolean; error?: string }>
	close(): void
}

const isPublic = (vendor: Vendor) => vendor.catalog?.kind === 'published'

function inline(vendor: Vendor, rates: ReadonlyMap<string, number>): Slice {
	const rate = rates.get(vendor.prefix) ?? null
	const digest = fingerprint(
		JSON.stringify(
			vendor.models.map((m) => [m, vendor.defaultCallUsd(m, rate)]),
		),
	)
	return {
		prefix: vendor.prefix,
		digest,
		generatedAt: null,
		read: () => vendor.models,
	}
}

type Base = { dbPath: string; generatedAt: string | null }

function materialize(
	options: OpenCatalogOptions,
	base: Base | null,
	slices: Slice[],
	root: string,
) {
	if (!slices.length && base) return base.dbPath
	const dir = join(root, 'views')
	mkdirSync(dir, { recursive: true })
	const key = fingerprint(
		JSON.stringify([
			options.tableVersion ?? CATALOG_TABLE_VERSION,
			base?.dbPath,
			slices.map((s) => [s.prefix, s.digest]),
			[...options.rates],
		]),
	)
	const path = join(dir, key + '.db')
	if (existsSync(path)) {
		const now = new Date()
		utimesSync(path, now, now)
		return path
	}
	const tmp = join(dir, randomUUID() + '.tmp')
	try {
		if (base) copyFileSync(base.dbPath, tmp, constants.COPYFILE_FICLONE)
		const db = new Database(tmp, { strict: true })
		try {
			db.run('PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF;')
			if (!base) db.run(CATALOG_DDL)
			db.transaction(() => {
				const meta = db.query(
					'INSERT OR REPLACE INTO catalog_meta (key,value) VALUES (?,?)',
				)
				for (const slice of slices) {
					insertCatalogModels(db, slice.read(), options.vendors, options.rates)
					if (slice.generatedAt)
						meta.run('generated_at:' + slice.prefix, slice.generatedAt)
				}
				const updateRate = db.query(
					'UPDATE models SET default_usd=round(default_credits * ?,6) WHERE provider=? AND default_usd IS NULL AND default_credits IS NOT NULL',
				)
				for (const [prefix, rate] of options.rates) updateRate.run(rate, prefix)
				db.run(
					"INSERT OR REPLACE INTO catalog_meta (key,value) SELECT 'model_count',count(*) FROM models",
				)
			})()
			if (!base) db.run(CATALOG_INDEXES)
		} finally {
			db.close()
		}
		// A concurrent builder may have published the same view. Never replace
		// an open SQLite file: macOS invalidates its readers on unlink.
		try {
			linkSync(tmp, path)
		} catch (error) {
			if (!existsSync(path)) throw error
		}
		prune(dir, key + '.db')
		return path
	} finally {
		rmSync(tmp, { force: true })
	}
}

export async function openCatalog(
	options: OpenCatalogOptions,
): Promise<CatalogSession> {
	const root = options.cacheDir ?? cacheDir()
	const vendors = options.vendors.filter(
		(v) => !options.target || v.prefix === options.target,
	)
	if (options.target && !vendors.length)
		throw domainError(
			'PROVIDER_MISSING',
			`No provider serves ${options.target}.`,
			{ hint: 'Check the model prefix and your providers in pica.config.ts.' },
		)
	const sources = vendors.filter((v) => !isPublic(v))
	const slices = new Map<string, Slice>()
	const failures = new Map<string, unknown>()
	const load = async (vendor: Vendor, missing = false) => {
		try {
			const slice = vendor.catalog
				? await readSource({
						vendor,
						root,
						accounts: options.accounts,
						missing,
						cooldown: options.missingCooldownMs,
						skipBackgroundRefresh: options.skipBackgroundRefresh,
					})
				: inline(vendor, options.rates)
			slices.set(vendor.prefix, slice)
			failures.delete(vendor.prefix)
		} catch (error) {
			failures.set(vendor.prefix, error)
		}
	}
	let base: Base | null = null
	const published = vendors.filter(isPublic)
	const wantsPublic =
		!sources.length ||
		!options.accounts ||
		published.some(
			(v) =>
				options.accounts?.some((a) => a.kind === v.prefix) ||
				options.namedIds?.some((id) => id.startsWith(v.prefix + ':')),
		)
	const extensionReads = Promise.all(sources.map((v) => load(v)))
	if (published.length) {
		try {
			base = await ensureCatalogDb({
				...options,
				silent: options.silent ?? sources.length > 0,
				cachedOnly: !wantsPublic,
			})
		} catch (error) {
			if (!sources.length) throw error
			if (wantsPublic)
				for (const vendor of published) failures.set(vendor.prefix, error)
		}
	}
	await extensionReads
	if (!base && !slices.size)
		throw (
			failures.get(sources[0]?.prefix ?? '') ??
			unavailable(options.target ?? 'models')
		)
	const build = () =>
		materialize(
			options,
			base,
			sources.flatMap((v) => slices.get(v.prefix) ?? []),
			root,
		)
	let path = build()
	return {
		get dbPath() {
			return path
		},
		derived: sources.length > 0,
		cacheDir: root,
		publicCatalog: base !== null && wantsPublic,
		get generatedAt() {
			return (
				base?.generatedAt ?? slices.values().next().value?.generatedAt ?? null
			)
		},
		get notice() {
			return [
				...[...failures.keys()].map(
					(p) => `${p} catalog unavailable. Results omit its models.`,
				),
				...[...slices.values()].map((s) => s.notice),
			]
				.filter(Boolean)
				.join(' ')
		},
		async refreshForMissing(ids) {
			const prefixes = new Set(ids.map((id) => id.split(':')[0]))
			for (const prefix of failures.keys())
				if (prefixes.has(prefix)) throw unavailable(prefix)
			let checked = false
			let error: string | undefined
			for (const vendor of sources) {
				if (!prefixes.has(vendor.prefix) || !vendor.catalog) continue
				await load(vendor, true)
				const slice = slices.get(vendor.prefix)
				checked ||= !!slice?.refreshed
				error ??= slice?.refreshError
				if (failures.has(vendor.prefix)) throw unavailable(vendor.prefix)
			}
			if (!base && published.some((v) => prefixes.has(v.prefix))) {
				base = await ensureCatalogDb(options)
				checked = true
			} else if (
				base &&
				(published.some((v) => prefixes.has(v.prefix)) ||
					(wantsPublic && ids.some((id) => !id.includes(':'))))
			) {
				const check = await checkCatalogForMissing({
					...options,
					cacheDir: root,
					cooldownMs: options.missingCooldownMs,
				})
				checked ||= check.checked
				if (check.updated) base = await ensureCatalogDb(options)
				else error ??= check.error
			}
			const old = path
			if (checked) path = build()
			return { checked, updated: path !== old, ...(error ? { error } : {}) }
		},
		close() {
			slices.clear()
		},
	}
}

/** Pin one catalog per provider for concurrent calls within a script. */
export function catalogSessions(options: OpenCatalogOptions) {
	const sessions = new Map<string, Promise<CatalogSession>>()
	return {
		open(id: string) {
			const target = id.split(':')[0]!
			let entry = sessions.get(target)
			if (!entry) {
				entry = openCatalog({ ...options, target })
				sessions.set(target, entry)
			}
			return entry
		},
		close() {
			sessions.clear()
		},
	}
}
