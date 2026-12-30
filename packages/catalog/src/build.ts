import type {
	CatalogManifest,
	CatalogModel,
	CatalogSnapshot,
} from '@celados/pica-core/catalog'
import type { FetchLike } from '@celados/pica-fal/client'
import type { HiggsfieldCall } from '@celados/pica-higgsfield/transport'

import { canonical } from '@celados/pica-core/canonical'
import {
	CATALOG_DEFAULT_BASE_URL,
	CATALOG_FORMAT,
	parseCatalogManifest,
	parseCatalogSnapshot,
	sortSnapshot,
} from '@celados/pica-core/catalog'
import { createHash } from 'node:crypto'
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { collectFalCatalogIncremental } from './fal.ts'
import { collectHiggsfieldCatalogIncremental } from './higgsfield.ts'
import { assertNoAccountData } from './scrub.ts'
import { KEEP_PACKAGES, packageKeyFor, type CatalogStore } from './store.ts'

const CATALOG_VENDORS = ['fal', 'hf'] as const
type CatalogVendor = (typeof CATALOG_VENDORS)[number]

type SafetyCheckResult = { ok: true } | { ok: false; reasons: string[] }

type CatalogDiff = {
	added: string[]
	changed: string[]
	gone: string[]
	hasChanges: boolean
}

type PackedCatalog = {
	snapshot: CatalogSnapshot
	jsonText: string
	zstdBytes: Uint8Array
	sha256: string
	manifest: CatalogManifest
	manifestBytes: Uint8Array
}

const MAX_FAILURE_RATIO = 0.1
const MIN_RETAINED_RATIO = 0.8
const ZSTD_LEVEL = 19
const MAX_RACE_ATTEMPTS = 3

const isCatalogVendor = (value: string): value is CatalogVendor =>
	value === 'fal' || value === 'hf'

const isPricedModel = (model: CatalogModel): boolean =>
	model.unitPrice !== null || model.defaultCredits !== null

const normalizeBaseUrl = (raw: string): string =>
	raw.endsWith('/') ? raw : `${raw}/`

type BuildCliArgs = {
	vendors: CatalogVendor[]
	dryRun: boolean
	force: boolean
	reestimateAll: boolean
	hfLogin: boolean
	hfRefresh: boolean
	outDir?: string
	seedDir?: string
	publishDir?: string
}

/** Parses CLI flags for `packages/catalog/src/main.ts`. */
export function parseBuildArgs(argv: readonly string[]): BuildCliArgs {
	let dryRun = false
	let force = false
	let reestimateAll = false
	let hfLogin = false
	let hfRefresh = false
	let outDir: string | undefined
	let seedDir: string | undefined
	let publishDir: string | undefined
	const selected: CatalogVendor[] = []

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]!
		if (arg === '--dry-run') {
			dryRun = true
			continue
		}
		if (arg === '--force') {
			force = true
			continue
		}
		if (arg === '--reestimate-all') {
			reestimateAll = true
			continue
		}
		if (arg === '--hf-login') {
			hfLogin = true
			continue
		}
		if (arg === '--hf-refresh') {
			hfRefresh = true
			continue
		}
		if (arg === '--only' || arg.startsWith('--only=')) {
			const raw = arg === '--only' ? argv[++i] : arg.slice('--only='.length)
			if (!raw) {
				throw new Error(
					`--only requires a vendor (${CATALOG_VENDORS.join(' or ')}).`,
				)
			}
			for (const part of raw.split(',')) {
				const trimmed = part.trim().toLowerCase()
				if (!isCatalogVendor(trimmed)) {
					throw new Error(
						`Unknown vendor "${part}" for --only (expected ${CATALOG_VENDORS.join(' or ')}).`,
					)
				}
				if (!selected.includes(trimmed)) selected.push(trimmed)
			}
			continue
		}
		if (arg === '--out' || arg.startsWith('--out=')) {
			const raw = arg === '--out' ? argv[++i] : arg.slice('--out='.length)
			if (!raw) throw new Error('--out requires a directory path.')
			outDir = raw
			continue
		}
		if (arg === '--seed' || arg.startsWith('--seed=')) {
			const raw = arg === '--seed' ? argv[++i] : arg.slice('--seed='.length)
			if (!raw) throw new Error('--seed requires a directory path.')
			seedDir = raw
			continue
		}
		if (arg === '--publish-dir' || arg.startsWith('--publish-dir=')) {
			const raw =
				arg === '--publish-dir' ? argv[++i] : arg.slice('--publish-dir='.length)
			if (!raw) throw new Error('--publish-dir requires a directory path.')
			publishDir = raw
			continue
		}
		throw new Error(
			`Unknown argument "${arg}". Usage: bun run packages/catalog/src/main.ts [--only fal|hf] [--dry-run] [--force] [--reestimate-all] [--seed <dir>] [--out <dir>] [--publish-dir <dir>] [--hf-login] [--hf-refresh]`,
		)
	}

	return {
		vendors: selected.length > 0 ? selected : ['fal'],
		dryRun,
		force,
		reestimateAll,
		hfLogin,
		hfRefresh,
		...(outDir ? { outDir } : {}),
		...(seedDir ? { seedDir } : {}),
		...(publishDir ? { publishDir } : {}),
	}
}

/**
 * Guards against overwriting a vendor's healthy rows with a partial/broken run.
 * Counts failures and retention per vendor so one broken vendor cannot hide
 * behind another.
 */
export function checkOverwriteSafety(args: {
	vendor: CatalogVendor
	listed: number
	parsed: number
	priced: number
	schemaFailures: number
	previous: CatalogSnapshot | null
	/** When false (e.g. keyless fal dry-run with no prior prices), skip price drop guard. */
	expectPrices?: boolean
	force?: boolean
}): SafetyCheckResult {
	const prefix = `[${args.vendor}]`
	if (args.parsed === 0) {
		return {
			ok: false,
			reasons: [
				`${prefix} 0 models were parsed; refusing to publish an empty vendor slice.`,
			],
		}
	}
	if (args.force) return { ok: true }

	const reasons: string[] = []
	if (args.listed > 0) {
		const failureRatio = args.schemaFailures / args.listed
		if (failureRatio > MAX_FAILURE_RATIO) {
			reasons.push(
				`${prefix} Too many schema failures: ${args.schemaFailures}/${args.listed} (${(failureRatio * 100).toFixed(1)}% > ${(MAX_FAILURE_RATIO * 100).toFixed(0)}% limit).`,
			)
		}
	}

	const prevVendorModels = args.previous
		? args.previous.models.filter((m) => m.provider === args.vendor)
		: []

	if (prevVendorModels.length > 0) {
		const prevCount = prevVendorModels.length
		if (args.parsed < Math.floor(prevCount * MIN_RETAINED_RATIO)) {
			reasons.push(
				`${prefix} Model count dropped sharply: ${args.parsed} vs previous ${prevCount} (below ${(MIN_RETAINED_RATIO * 100).toFixed(0)}% threshold).`,
			)
		}
		const prevPriced = prevVendorModels.filter(isPricedModel).length
		if (
			args.expectPrices !== false &&
			prevPriced > 0 &&
			args.priced < Math.floor(prevPriced * MIN_RETAINED_RATIO)
		) {
			reasons.push(
				`${prefix} Priced/quoted model count dropped sharply: ${args.priced} vs previous ${prevPriced} (below ${(MIN_RETAINED_RATIO * 100).toFixed(0)}% threshold).`,
			)
		}
	}

	return reasons.length === 0 ? { ok: true } : { ok: false, reasons }
}

/**
 * Merges refreshed vendor slices into an existing snapshot, preserving rows of
 * vendors not in `refreshed` verbatim and sorting deterministically.
 */
function mergeCatalogSnapshots(args: {
	previous: CatalogSnapshot | null
	refreshed: ReadonlyMap<CatalogVendor, readonly CatalogModel[]>
	generatedAt: string
}): CatalogSnapshot {
	const preserved = args.previous
		? args.previous.models.filter(
				(model) =>
					!isCatalogVendor(model.provider) ||
					!args.refreshed.has(model.provider),
			)
		: []
	const combined: CatalogModel[] = [...preserved]
	for (const models of args.refreshed.values()) {
		combined.push(...models)
	}
	return sortSnapshot({
		version: 1,
		generatedAt: args.generatedAt,
		models: combined,
	})
}

/**
 * What counts as a change, since each publish makes every CLI download the
 * package again. A rank alone does not: fal's order moves every hour, and new
 * ranks ride along with the next real change. Nor does a field that is null on
 * one side and absent on the other: a published package reads back with nulls
 * its collector never wrote.
 */
const contentOf = (model: CatalogModel): string =>
	canonical(
		Object.fromEntries(
			Object.entries(model).filter(
				([field, value]) => field !== 'popularityRank' && value != null,
			),
		),
	)

/**
 * Diffs two snapshots by model content only (`generatedAt` is ignored so a run
 * with no actual catalog changes publishes nothing).
 */
export function diffCatalogModels(
	previous: CatalogSnapshot | null,
	next: CatalogSnapshot,
): CatalogDiff {
	const prevMap = new Map<string, string>()
	for (const model of previous?.models ?? []) {
		prevMap.set(model.id, contentOf(model))
	}
	const nextMap = new Map<string, string>()
	for (const model of next.models) {
		nextMap.set(model.id, contentOf(model))
	}

	const added: string[] = []
	const changed: string[] = []
	const gone: string[] = []

	for (const [id, nextCanon] of nextMap) {
		const prevCanon = prevMap.get(id)
		if (prevCanon === undefined) added.push(id)
		else if (prevCanon !== nextCanon) changed.push(id)
	}
	for (const id of prevMap.keys()) {
		if (!nextMap.has(id)) gone.push(id)
	}

	added.sort()
	changed.sort()
	gone.sort()
	return {
		added,
		changed,
		gone,
		hasChanges: added.length > 0 || changed.length > 0 || gone.length > 0,
	}
}

/** Compresses a validated `CatalogSnapshot` to high-level zstd + manifest. */
export function packCatalogPackage(
	snapshot: CatalogSnapshot,
	options: {
		baseUrl?: string
		forbiddenValues?: readonly string[]
	} = {},
): PackedCatalog {
	const sorted = sortSnapshot(snapshot)
	const jsonText = JSON.stringify(sorted)
	assertNoAccountData({
		jsonText,
		snapshot: sorted,
		forbiddenValues: options.forbiddenValues,
	})

	const zstdBytes = new Uint8Array(
		Bun.zstdCompressSync(new TextEncoder().encode(jsonText), {
			level: ZSTD_LEVEL,
		}),
	)
	const sha256 = createHash('sha256').update(zstdBytes).digest('hex')
	const counts: Record<string, number> = {}
	for (const vendor of CATALOG_VENDORS) counts[vendor] = 0
	for (const model of sorted.models) {
		counts[model.provider] = (counts[model.provider] ?? 0) + 1
	}

	const baseUrl = normalizeBaseUrl(options.baseUrl ?? CATALOG_DEFAULT_BASE_URL)
	const manifest = parseCatalogManifest({
		format: CATALOG_FORMAT,
		sha256,
		size: zstdBytes.byteLength,
		generatedAt: sorted.generatedAt,
		url: `${baseUrl}${sha256}.json.zst`,
		models: counts,
	})
	const manifestBytes = new TextEncoder().encode(
		`${JSON.stringify(manifest, null, 2)}\n`,
	)

	return {
		snapshot: sorted,
		jsonText,
		zstdBytes,
		sha256,
		manifest,
		manifestBytes,
	}
}

/** Verifies sha256, decompresses zstd, and parses a catalog package at the boundary. */
export function unpackCatalogPackage(
	zstdBytes: Uint8Array,
	expectedSha256: string,
): CatalogSnapshot {
	const actualSha256 = createHash('sha256').update(zstdBytes).digest('hex')
	if (actualSha256 !== expectedSha256) {
		throw new Error(
			`Catalog package sha256 mismatch: expected ${expectedSha256}, got ${actualSha256}`,
		)
	}
	const decompressed = Bun.zstdDecompressSync(zstdBytes)
	const parsed: unknown = JSON.parse(new TextDecoder().decode(decompressed))
	return parseCatalogSnapshot(parsed)
}

/** Keeps the newest `keep` packages and never deletes `activeKey`. */
export async function pruneOldPackages(
	store: CatalogStore,
	activeKey: string,
	options: { keep?: number; signal?: AbortSignal } = {},
): Promise<string[]> {
	const keep = Math.max(1, options.keep ?? KEEP_PACKAGES)
	const packages = await store.listPackages(options.signal)
	packages.sort(
		(a, b) =>
			b.lastModified - a.lastModified ||
			(a.key < b.key ? 1 : a.key > b.key ? -1 : 0),
	)

	const protectedKeys = new Set<string>([activeKey])
	for (const pkg of packages) {
		if (protectedKeys.size >= keep) break
		protectedKeys.add(pkg.key)
	}

	const deleted: string[] = []
	for (const pkg of packages) {
		if (protectedKeys.has(pkg.key)) continue
		await store.deleteObject(pkg.key, options.signal)
		deleted.push(pkg.key)
	}
	return deleted
}

/** Reads a previously saved seed directory (`latest.json` + `<sha256>.json.zst`). */
export function readSeedDir(dir: string): {
	manifest: CatalogManifest
	snapshot: CatalogSnapshot
	zstdBytes: Uint8Array
} | null {
	const manifestPath = join(dir, 'latest.json')
	if (!existsSync(manifestPath)) return null
	const manifest = parseCatalogManifest(
		JSON.parse(readFileSync(manifestPath, 'utf8')),
	)
	const pkgPath = join(dir, `${manifest.sha256}.json.zst`)
	if (!existsSync(pkgPath)) {
		throw new Error(`Seed package missing: ${pkgPath}`)
	}
	const zstdBytes = new Uint8Array(readFileSync(pkgPath))
	const snapshot = unpackCatalogPackage(zstdBytes, manifest.sha256)
	return { manifest, snapshot, zstdBytes }
}

/** Atomically writes `<sha256>.json.zst` and `latest.json` into `dir`. */
function writeSeedDir(dir: string, packed: PackedCatalog): void {
	mkdirSync(dir, { recursive: true })
	const pkgPath = join(dir, `${packed.sha256}.json.zst`)
	const pkgTmp = `${pkgPath}.tmp-${process.pid}`
	writeFileSync(pkgTmp, packed.zstdBytes)
	renameSync(pkgTmp, pkgPath)

	const manifestPath = join(dir, 'latest.json')
	const manifestTmp = `${manifestPath}.tmp-${process.pid}`
	writeFileSync(manifestTmp, packed.manifestBytes)
	renameSync(manifestTmp, manifestPath)
}

type PublishCatalogOptions = {
	vendors: readonly CatalogVendor[]
	store: CatalogStore | null
	/** Fallback starting snapshot when `store` is null or empty (e.g. seed dir). */
	initialSnapshot?: CatalogSnapshot | null
	baseUrl?: string
	falApiKey?: string
	falFetch?: FetchLike
	hfCall?: HiggsfieldCall
	/** Extra forbidden values (account names, keys) checked by pre-upload scrub. */
	forbiddenValues?: readonly string[]
	dryRun?: boolean
	force?: boolean
	reestimateAll?: boolean
	outDir?: string
	concurrency?: number
	paceMs?: number
	maxWaitMs?: number
	keepPackages?: number
	now?: () => Date
	signal?: AbortSignal
	onProgress?: (message: string) => void
}

type PublishCatalogResult = {
	published: boolean
	changed: boolean
	diff: CatalogDiff
	packed: PackedCatalog
	pruned: string[]
	attempts: number
}

async function loadFromStore(
	store: CatalogStore,
	signal?: AbortSignal,
): Promise<{ snapshot: CatalogSnapshot; etag: string } | null> {
	const head = await store.getManifest(signal)
	if (!head) return null
	const bytes = await store.getObject(
		packageKeyFor(head.manifest.sha256),
		signal,
	)
	if (!bytes) {
		throw new Error(
			`Manifest references missing package ${head.manifest.sha256}.json.zst`,
		)
	}
	return {
		snapshot: unpackCatalogPackage(bytes, head.manifest.sha256),
		etag: head.etag,
	}
}

/**
 * Full incremental catalog build + publish pipeline:
 * 1. Load the published package (and its ETag) as the baseline.
 * 2. Refresh selected vendor(s) incrementally (new/updated schemas only).
 * 3. Enforce completeness (never drop on cut-short list) and overwrite safety.
 * 4. Diff content (`generatedAt` alone is no change); scrub final bytes.
 * 5. Upload immutable `<sha256>.json.zst`, then conditional PUT `latest.json`
 *    on the ETag read at the start (re-merging and retrying if another publisher
 *    won the race).
 * 6. Prune old packages beyond newest 30 (never deleting `latest.json`'s).
 */
export async function publishCatalog(
	options: PublishCatalogOptions,
): Promise<PublishCatalogResult> {
	const now = options.now ?? (() => new Date())
	const log = options.onProgress ?? (() => {})

	let current = options.store
		? await loadFromStore(options.store, options.signal)
		: null
	const initialPrevious = current?.snapshot ?? options.initialSnapshot ?? null

	const refreshed = new Map<CatalogVendor, readonly CatalogModel[]>()
	const safetyReasons: string[] = []

	if (options.vendors.includes('fal')) {
		log('Collecting fal catalog (incremental free reads)...')
		const result = await collectFalCatalogIncremental({
			previous: initialPrevious?.models ?? [],
			apiKey: options.falApiKey,
			fetch: options.falFetch,
			signal: options.signal,
			concurrency: options.concurrency,
			paceMs: options.paceMs,
			maxWaitMs: options.maxWaitMs,
			now,
			onProgress: (ev) => {
				if (ev.phase === 'list') {
					log(`  [fal list] ${ev.done} active models`)
				} else if (
					ev.done === ev.total ||
					ev.done % 200 < (ev.phase === 'openapi' ? 10 : 50)
				) {
					log(`  [fal ${ev.phase}] ${ev.done}/${ev.total ?? '?'}`)
				}
			},
		})
		if (!result.listComplete) {
			throw new Error(
				`[fal] List did not reach its last page (${result.listError ?? 'cut short'}); refusing to drop models or publish partial catalog.`,
			)
		}
		const schemaFailures = result.failures.filter(
			(f) => f.stage === 'openapi',
		).length
		const safety = checkOverwriteSafety({
			vendor: 'fal',
			listed: result.listed,
			parsed: result.models.length,
			priced: result.pricedCount,
			schemaFailures,
			previous: initialPrevious,
			expectPrices:
				Boolean(options.falApiKey?.trim()) ||
				(initialPrevious?.models.some(
					(m) => m.provider === 'fal' && m.unitPrice !== null,
				) ??
					false),
			force: options.force,
		})
		if (!safety.ok) safetyReasons.push(...safety.reasons)
		else refreshed.set('fal', result.models)
	}

	if (options.vendors.includes('hf')) {
		if (!options.hfCall) {
			throw new Error('Higgsfield transport is required for --only hf.')
		}
		log('Collecting Higgsfield catalog (incremental free reads)...')
		const result = await collectHiggsfieldCatalogIncremental({
			previous: initialPrevious?.models ?? [],
			call: options.hfCall,
			signal: options.signal,
			concurrency: options.concurrency,
			paceMs: options.paceMs,
			reestimateAll: options.reestimateAll,
			now,
			onProgress: (ev) => {
				if (ev.phase === 'list') {
					log(`  [hf list] ${ev.done} models`)
				} else if (ev.done === ev.total || ev.done % 25 === 0) {
					log(`  [hf ${ev.phase}] ${ev.done}/${ev.total ?? '?'}`)
				}
			},
		})
		if (!result.listComplete) {
			throw new Error(
				`[hf] List did not reach its last page (${result.listError ?? 'cut short'}); refusing to drop models or publish partial catalog.`,
			)
		}
		const schemaFailures = result.failures.filter(
			(f) => f.stage === 'get',
		).length
		const safety = checkOverwriteSafety({
			vendor: 'hf',
			listed: result.listed,
			parsed: result.models.length,
			priced: result.quotedCount,
			schemaFailures,
			previous: initialPrevious,
			force: options.force,
		})
		if (!safety.ok) safetyReasons.push(...safety.reasons)
		else refreshed.set('hf', result.models)
	}

	if (safetyReasons.length > 0) {
		throw new Error(
			`Refusing to publish catalog:\n${safetyReasons.map((r) => `  * ${r}`).join('\n')}`,
		)
	}

	for (let attempt = 1; attempt <= MAX_RACE_ATTEMPTS; attempt += 1) {
		const baseSnapshot = current?.snapshot ?? options.initialSnapshot ?? null
		const merged = mergeCatalogSnapshots({
			previous: baseSnapshot,
			refreshed,
			generatedAt: now().toISOString(),
		})
		const diff = diffCatalogModels(baseSnapshot, merged)
		const packed = packCatalogPackage(merged, {
			baseUrl: options.baseUrl,
			forbiddenValues: options.forbiddenValues,
		})

		if (options.outDir) {
			writeSeedDir(options.outDir, packed)
		}

		if (!diff.hasChanges && current !== null) {
			return {
				published: false,
				changed: false,
				diff,
				packed,
				pruned: [],
				attempts: attempt,
			}
		}

		if (options.dryRun || !options.store) {
			return {
				published: false,
				changed: diff.hasChanges,
				diff,
				packed,
				pruned: [],
				attempts: attempt,
			}
		}

		const pkgKey = packageKeyFor(packed.sha256)
		await options.store.putObject(
			pkgKey,
			packed.zstdBytes,
			{
				contentType: 'application/zstd',
				cacheControl: 'public, max-age=31536000, immutable',
			},
			options.signal,
		)

		const putManifest = await options.store.putManifestConditional(
			packed.manifestBytes,
			current?.etag ?? null,
			options.signal,
		)

		if (putManifest.ok) {
			let pruned: string[] = []
			try {
				pruned = await pruneOldPackages(options.store, pkgKey, {
					keep: options.keepPackages,
					signal: options.signal,
				})
			} catch (error) {
				log(
					`Warning: pruning old packages failed: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
			return {
				published: true,
				changed: true,
				diff,
				packed,
				pruned,
				attempts: attempt,
			}
		}

		// Lost conditional PUT race: reload the newly published manifest/package
		// and re-merge our refreshed vendor slice(s) on top of it.
		log(
			`Manifest ETag changed during publish (attempt ${attempt}/${MAX_RACE_ATTEMPTS}); reloading and retrying...`,
		)
		current = await loadFromStore(options.store, options.signal)
	}

	throw new Error(
		`Failed to publish catalog after ${MAX_RACE_ATTEMPTS} conditional PUT conflicts.`,
	)
}

/**
 * Publishes a prebuilt seed directory (`latest.json` + `<sha256>.json.zst`)
 * directly to R2 after verifying sha256, schema, and account-data scrub.
 */
export async function publishSeedDirectory(args: {
	dir: string
	store: CatalogStore
	baseUrl?: string
	forbiddenValues?: readonly string[]
	signal?: AbortSignal
}): Promise<{ sha256: string; size: number; models: Record<string, number> }> {
	const seed = readSeedDir(args.dir)
	if (!seed) {
		throw new Error(`No latest.json found in seed directory: ${args.dir}`)
	}
	const packed = packCatalogPackage(seed.snapshot, {
		baseUrl: args.baseUrl,
		forbiddenValues: args.forbiddenValues,
	})
	const current = await args.store.getManifest(args.signal)
	const pkgKey = packageKeyFor(packed.sha256)
	await args.store.putObject(
		pkgKey,
		packed.zstdBytes,
		{
			contentType: 'application/zstd',
			cacheControl: 'public, max-age=31536000, immutable',
		},
		args.signal,
	)
	const put = await args.store.putManifestConditional(
		packed.manifestBytes,
		current?.etag ?? null,
		args.signal,
	)
	if (!put.ok) {
		throw new Error(
			'Manifest ETag changed while publishing seed; re-run or publish incrementally.',
		)
	}
	return {
		sha256: packed.sha256,
		size: packed.zstdBytes.byteLength,
		models: packed.manifest.models,
	}
}
