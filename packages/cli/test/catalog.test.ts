import type { CatalogModel, CatalogSnapshot } from '@celados/pica-core/catalog'

import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, test } from 'bun:test'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { packCatalogPackage } from '../../catalog/src/build.ts'
import {
	buildCatalogDbFile,
	catalogDbPath,
	ensureCatalogDb,
	readCacheState,
	refreshCatalogNow,
	writeCacheState,
} from '../src/catalog/cache.ts'
import { executeQuery, MAX_SPEC_DECLARATIONS } from '../src/catalog/db.ts'
import { inspectSqlTables, queryErrorHint } from '../src/catalog/schema.ts'
import { LocalFiles } from '../src/files/local.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'

const BIN = join(import.meta.dir, '..', 'dist', 'pica')

const tempDir = mkdtempSync(join(tmpdir(), 'pica-catalog-cli-test-'))
afterAll(() => rmSync(tempDir, { recursive: true, force: true }))

function makeModel(
	overrides: Partial<CatalogModel> & Pick<CatalogModel, 'id' | 'provider'>,
): CatalogModel {
	const isHf = overrides.provider === 'hf'
	return {
		name: overrides.id,
		description: `Description for ${overrides.id}`,
		task: isHf ? 'image-to-video' : 'text-to-image',
		category: isHf ? 'video' : 'text-to-image',
		takes: ['text'],
		makes: [isHf ? 'video' : 'image'],
		unitPrice: isHf ? null : 0.02,
		unit: isHf ? null : 'image',
		defaultCredits: isHf ? 12.5 : null,
		quotable: true,
		popularityRank: isHf ? null : 1,
		releasedAt: '2026-12-20T00:00:00.000Z',
		updatedAt: '2026-12-22T00:00:00.000Z',
		tags: ['fast'],
		family: 'acme',
		kind: 'inference',
		license: 'commercial',
		fields: [
			{
				dir: 'params',
				path: 'prompt',
				type: 'string',
				required: true,
				isFile: false,
				defaultValue: null,
				enumValues: null,
				description: 'Text prompt.',
			},
		],
		examples: [
			{
				field: 'prompt',
				prompt: 'A paper boat drifting across a moonlit pond',
				value: 'A paper boat drifting across a moonlit pond',
			},
		],
		inputSchema: {
			type: 'object',
			required: ['prompt'],
			properties: {
				prompt: { type: 'string', description: 'Text prompt.' },
				mask_url: {
					type: 'string',
					format: 'file',
					description: 'Optional mask image.',
				},
			},
		},
		outputSchema: {
			type: 'object',
			required: ['image'],
			properties: {
				image: { type: 'string', format: 'file' },
			},
		},
		...overrides,
	}
}

const SAMPLE_SNAPSHOT: CatalogSnapshot = {
	version: 1,
	generatedAt: '2026-12-30T00:00:00.000Z',
	models: [
		makeModel({
			id: 'fal:acme/i2v-fast',
			provider: 'fal',
			name: 'Acme Fast I2V',
			description: 'Fast image-to-video animation model.',
			task: 'image-to-video',
			category: 'image-to-video',
			takes: ['text', 'image'],
			makes: ['video'],
			unitPrice: 0.04,
			unit: 'video',
			popularityRank: 2,
			tags: ['fast', 'video'],
		}),
		makeModel({
			id: 'fal:acme/inpaint',
			provider: 'fal',
			name: 'Acme Inpaint',
			description: 'Image editing with binary mask and transparent background.',
			task: 'image-to-image',
			category: 'image-to-image',
			takes: ['text', 'image'],
			makes: ['image'],
			unitPrice: 0.02,
			unit: 'image',
			popularityRank: 1,
			tags: ['inpainting', 'transparent background'],
		}),
		makeModel({
			id: 'hf:studio/motion-v1',
			provider: 'hf',
			name: 'Studio Motion v1',
			description: 'Provider-neutral second provider entry.',
			task: 'image-to-video',
			category: 'video',
			takes: ['text', 'image'],
			makes: ['video'],
			defaultCredits: 12.5,
			tags: ['cinema'],
		}),
	],
}

function makeTestLedger(): { ledger: Ledger; files: LocalFiles } {
	const dir = mkdtempSync(join(tempDir, 'ledger-'))
	const ledger = new Ledger(join(dir, 'ledger.db'))
	const files = new LocalFiles(join(dir, 'files'))
	const request = {
		model: 'fal:acme/i2v-fast',
		input: { prompt: 'a red bicycle on a misty hill' },
		take: 0,
	}
	ledger.claim({
		job: {
			id: 'job_test1',
			identity: 'id_test1',
			input: JSON.stringify(request.input),
		},
		request,
		provider: 'fal:main',
		price: null,
		runId: 'run_test1',
		owner: process.pid,
		replaces: null,
		now: Date.parse('2026-12-29T12:00:00.000Z'),
		budget: { perRunNanoUsd: 1e12, perDayNanoUsd: 1e12, dayStart: 0 },
	})
	return { ledger, files }
}

/** Local HTTP server serving `latest.json` and `<sha256>.json.zst` with fault injection. */
function startCatalogServer(initial: CatalogSnapshot) {
	let manifestHits = 0
	let packageHits = 0
	let delayManifestMs = 0
	let overrideManifest: Response | (() => Response) | null = null
	let overridePackage: Response | (() => Response) | null = null
	const packages = new Map<string, Uint8Array>()
	let currentManifestJson = ''
	let currentSha = ''

	const server = Bun.serve({
		// Only here: on every interface, another program may hold this port on loopback.
		hostname: '127.0.0.1',
		port: 0,
		async fetch(req) {
			const url = new URL(req.url)
			const name = url.pathname.replace(/^\/+/u, '')
			if (name === 'latest.json') {
				manifestHits += 1
				if (delayManifestMs > 0) await Bun.sleep(delayManifestMs)
				if (overrideManifest) {
					return typeof overrideManifest === 'function'
						? overrideManifest()
						: overrideManifest.clone()
				}
				return new Response(currentManifestJson, {
					headers: {
						'content-type': 'application/json',
						'cache-control': 'no-cache',
					},
				})
			}
			const pkg = packages.get(name)
			if (pkg) {
				packageHits += 1
				if (overridePackage) {
					return typeof overridePackage === 'function'
						? overridePackage()
						: overridePackage.clone()
				}
				return new Response(pkg.slice(), {
					headers: { 'content-type': 'application/zstd' },
				})
			}
			return new Response('not found', { status: 404 })
		},
	})

	const baseUrl = `http://127.0.0.1:${server.port}/`
	const publish = (snapshot: CatalogSnapshot) => {
		const packed = packCatalogPackage(snapshot, { baseUrl })
		packages.set(`${packed.sha256}.json.zst`, packed.zstdBytes)
		currentSha = packed.sha256
		currentManifestJson = new TextDecoder().decode(packed.manifestBytes)
		return packed
	}
	publish(initial)

	return {
		baseUrl,
		publish,
		get manifestHits() {
			return manifestHits
		},
		get packageHits() {
			return packageHits
		},
		get currentSha() {
			return currentSha
		},
		resetHits() {
			manifestHits = 0
			packageHits = 0
		},
		setDelay(ms: number) {
			delayManifestMs = ms
		},
		setOverrideManifest(fn: Response | (() => Response) | null) {
			overrideManifest = fn
		},
		setOverridePackage(fn: Response | (() => Response) | null) {
			overridePackage = fn
		},
		stop() {
			void server.stop(true)
		},
	}
}

async function runBuilt(
	args: string[],
	env: Record<string, string | undefined>,
) {
	const proc = Bun.spawn([process.execPath, BIN, ...args], {
		stdout: 'pipe',
		stderr: 'pipe',
		env: { ...process.env, ...env },
	})
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])
	return { stdout, stderr, exitCode }
}

describe('inspectSqlTables & queryErrorHint', () => {
	test('detects catalog tables, spec() calls, named model ids, and multi-statement queries', () => {
		expect(
			inspectSqlTables(
				"SELECT id FROM jobs WHERE prompt LIKE '%models%' -- model_fields",
				BUILTIN_VENDORS,
			),
		).toMatchObject({
			usesCatalog: false,
			usesLedger: true,
			usesSpec: false,
			namedModelIds: [],
			hasMultipleStatements: false,
		})
		expect(
			inspectSqlTables("SELECT spec('fal:acme/draw') AS decl", BUILTIN_VENDORS),
		).toMatchObject({
			usesCatalog: true,
			usesLedger: false,
			usesSpec: true,
			namedModelIds: ['fal:acme/draw'],
		})
		expect(
			inspectSqlTables(
				"SELECT id FROM models WHERE id LIKE 'hf:nano_%' OR id = 'hf:nano_banana_3'",
				BUILTIN_VENDORS,
			),
		).toMatchObject({
			usesCatalog: true,
			namedModelIds: ['hf:nano_banana_3'],
		})
		expect(
			inspectSqlTables('SELECT 1; DROP TABLE models', BUILTIN_VENDORS),
		).toMatchObject({
			hasMultipleStatements: true,
		})
		expect(inspectSqlTables('SELECT 1;', BUILTIN_VENDORS)).toMatchObject({
			hasMultipleStatements: false,
		})
	})

	test('gives actionable hints for typos, aliases, and FTS5 syntax', () => {
		const priceGuess = queryErrorHint(
			'SELECT price FROM models',
			'no such column: price',
			BUILTIN_VENDORS,
		)
		expect(priceGuess.did_you_mean).toContain('unit_price')
		expect(priceGuess.did_you_mean).toContain('default_credits')

		const hyphen = queryErrorHint(
			"SELECT id FROM models_fts WHERE models_fts MATCH 'text-to-image'",
			'no such column: to',
			BUILTIN_VENDORS,
		)
		expect(hyphen.hint).toContain('double quotes')
	})
})

describe('spec(id) SQL function, lazy loading, and 10-declaration output cap', () => {
	const manyModels: CatalogModel[] = Array.from({ length: 15 }, (_, i) =>
		makeModel({
			id: `fal:acme/model-${String(i + 1).padStart(2, '0')}`,
			provider: 'fal',
			name: `Model ${i + 1}`,
			popularityRank: i + 1,
			...(i === 14
				? {
						retiresAt: '2027-02-01T08:00:00.000Z',
						replacement: 'fal:acme/model-01',
					}
				: {}),
		}),
	)
	const manySnapshot: CatalogSnapshot = {
		version: 1,
		generatedAt: '2026-12-30T00:00:00.000Z',
		models: [...SAMPLE_SNAPSHOT.models, ...manyModels],
	}
	const cacheDir = mkdtempSync(join(tempDir, 'spec-cache-'))
	const sha = 'b'.repeat(64)
	buildCatalogDbFile(manySnapshot, sha, cacheDir, BUILTIN_VENDORS)
	writeCacheState(cacheDir, {
		sha256: sha,
		generatedAt: manySnapshot.generatedAt,
		checkedAt: Date.now(),
		missingCheckedAt: Date.now(),
		backoffUntil: null,
		consecutiveFailures: 0,
		lastError: null,
	})

	test('models nobody ranked come last when ordered by popularity', async () => {
		const res = await executeQuery(
			'SELECT provider FROM models ORDER BY popularity_rank',
			{
				vendors: BUILTIN_VENDORS,
				openLedgerAndFiles: makeTestLedger,
				addAccounts: async () => {},
				addConfig: async () => {},
				catalog: { cacheDir, skipBackgroundRefresh: true },
			},
		)
		const providers = res.rows.map(
			(row) => (row as { provider: string }).provider,
		)
		expect(providers[0]).toBe('fal')
		expect(providers.at(-1)).toBe('hf')
	})

	test('ledger-only query never opens catalog or hits network even when cache is empty and offline', async () => {
		const emptyCache = mkdtempSync(join(tempDir, 'empty-ledger-cache-'))
		const { ledger, files } = makeTestLedger()
		let fetchCalls = 0
		const res = await executeQuery(
			"SELECT j.id, j.prompt FROM jobs_fts f JOIN jobs j ON j.id = f.id WHERE jobs_fts MATCH 'bicycle'",
			{
				vendors: BUILTIN_VENDORS,
				openLedgerAndFiles: () => ({ ledger, files }),
				addAccounts: async () => {},
				addConfig: async () => {},
				catalog: {
					cacheDir: emptyCache,
					skipBackgroundRefresh: true,
					fetch: async () => {
						fetchCalls += 1
						throw new Error('must not hit network')
					},
				},
			},
		)
		expect(fetchCalls).toBe(0)
		expect(res.snapshot_at).toBeUndefined()
		expect(res.rows).toEqual([
			{ id: 'job_test1', prompt: 'a red bicycle on a misty hill' },
		])
	})

	test('spec(id) works in SELECT, WHERE, ORDER BY, joins with ledger, and across all models; an unknown one in a row is NULL', async () => {
		const { ledger, files } = makeTestLedger()

		// An id from a row, such as a past job of a model since removed -> NULL
		const unknown = await executeQuery(
			"SELECT spec(id) AS s FROM (SELECT 'gone:' || 'model' AS id)",
			{
				vendors: BUILTIN_VENDORS,
				openLedgerAndFiles: () => ({ ledger, files }),
				addAccounts: async () => {},
				addConfig: async () => {},
				catalog: {
					cacheDir,
					skipBackgroundRefresh: true,
					missingCooldownMs: 60_000,
				},
			},
		)
		expect(unknown.rows).toEqual([{ s: null }])

		const ending = await executeQuery(
			"SELECT replacement, spec(id) AS s FROM models WHERE retires_at < '2028'",
			{
				vendors: BUILTIN_VENDORS,
				openLedgerAndFiles: () => ({ ledger, files }),
				addAccounts: async () => {},
				addConfig: async () => {},
				catalog: { cacheDir, skipBackgroundRefresh: true },
			},
		)
		expect(ending.rows).toEqual([
			{
				replacement: 'fal:acme/model-01',
				s: expect.stringContaining(
					'Retires 2027-02-01; use fal:acme/model-01.',
				),
			},
		])

		// WHERE + ORDER BY + all models evaluated (no re-entrancy failure!)
		const allWhere = await executeQuery(
			"SELECT id FROM models WHERE spec(id) LIKE '%mask_url%' ORDER BY spec(id)",
			{
				vendors: BUILTIN_VENDORS,
				openLedgerAndFiles: () => ({ ledger, files }),
				addAccounts: async () => {},
				addConfig: async () => {},
				catalog: { cacheDir, skipBackgroundRefresh: true },
			},
		)
		// All 18 models have mask_url in their schema; output has no declarations so all 18 rows stay intact!
		expect(allWhere.rows).toHaveLength(18)
		expect(allWhere.omitted_specs).toBeUndefined()

		// Join ledger jobs with catalog spec(j.model)
		const joined = await executeQuery(
			'SELECT j.id, m.name, spec(j.model) AS decl FROM jobs j JOIN models m ON m.id = j.model',
			{
				vendors: BUILTIN_VENDORS,
				openLedgerAndFiles: () => ({ ledger, files }),
				addAccounts: async () => {},
				addConfig: async () => {},
				catalog: { cacheDir, skipBackgroundRefresh: true },
			},
		)
		expect(joined.snapshot_at).toBe('2026-12-30T00:00:00.000Z')
		expect(joined.rows).toHaveLength(1)
		const decl = (joined.rows[0] as { decl: string }).decl
		expect(decl).toContain(
			'// fal:acme/i2v-fast · image-to-video · $0.04 / video',
		)
		expect(decl).toContain('mask_url?: File | string')

		// The catalog is attached beside the ledger, and still cannot be written.
		await expect(
			executeQuery(
				'WITH mine AS (SELECT id FROM jobs) DELETE FROM cat.models WHERE id NOT IN mine',
				{
					vendors: BUILTIN_VENDORS,
					openLedgerAndFiles: () => ({ ledger, files }),
					addAccounts: async () => {},
					addConfig: async () => {},
					catalog: { cacheDir, skipBackgroundRefresh: true },
				},
			),
		).rejects.toThrow(/readonly/u)

		// hf model renders with default credits
		const hfSpec = await executeQuery(
			"SELECT spec('hf:studio/motion-v1') AS decl",
			{
				vendors: BUILTIN_VENDORS,
				openLedgerAndFiles: () => ({ ledger, files }),
				addAccounts: async () => {},
				addConfig: async () => {},
				catalog: { cacheDir, skipBackgroundRefresh: true },
			},
		)
		expect((hfSpec.rows[0] as { decl: string }).decl).toContain(
			'// hf:studio/motion-v1 · image-to-video · 12.5 credits',
		)
	})

	test('caps output at 10 distinct declarations and names the query for the rest', async () => {
		const res = await executeQuery(
			"SELECT id, spec(id) AS decl FROM models WHERE id LIKE 'fal:acme/model-%' ORDER BY id",
			{
				vendors: BUILTIN_VENDORS,
				openLedgerAndFiles: () => makeTestLedger(),
				addAccounts: async () => {},
				addConfig: async () => {},
				catalog: { cacheDir, skipBackgroundRefresh: true },
			},
		)
		expect(res.rows).toHaveLength(15)
		expect(res.omitted_specs).toHaveLength(15 - MAX_SPEC_DECLARATIONS)
		expect(res.hint).toContain('Showing 10 of 15')
		expect(res.hint).toContain('SELECT spec(id) FROM models WHERE id IN (')

		const rows = res.rows as { id: string; decl: string }[]
		for (let i = 0; i < 10; i += 1) {
			expect(rows[i]!.decl).toContain('type Params =')
		}
		for (let i = 10; i < 15; i += 1) {
			expect(rows[i]!.decl).toContain(rows[i]!.id)
			expect(rows[i]!.decl).not.toContain('type Params =')
		}
	})
})

describe('R2 catalog download, offline, hourly refresh, locking, damaged package, missing id, table version', () => {
	test('first download prints one stderr line, caches under XDG_CACHE_HOME/pica, and later queries hit disk only', async () => {
		const srv = startCatalogServer(SAMPLE_SNAPSHOT)
		try {
			const dir = mkdtempSync(join(tempDir, 'first-dl-'))
			const env = {
				PICA_HOME: join(dir, 'home'),
				XDG_CACHE_HOME: join(dir, 'xdg-cache'),
				PICA_CATALOG_URL: srv.baseUrl,
				PICA_NO_REFRESH: '1',
			}

			const first = await runBuilt(
				['query', '--sql', 'SELECT count(*) AS n FROM models'],
				env,
			)
			expect(first.exitCode).toBe(0)
			expect(first.stderr.trim()).toBe('Downloading model catalog...')
			expect(first.stdout).toContain('n: 3')
			expect(first.stdout).toContain('snapshot_at: 2026-12-30T00:00:00.000Z')
			expect(srv.manifestHits).toBe(1)
			expect(srv.packageHits).toBe(1)
			expect(
				existsSync(join(dir, 'xdg-cache', 'pica', 'package.json.zst')),
			).toBe(true)

			// Second query uses local cache with ZERO HTTP requests and empty stderr!
			const second = await runBuilt(
				['query', '--sql', 'SELECT id FROM models ORDER BY id'],
				env,
			)
			expect(second.exitCode).toBe(0)
			expect(second.stderr).toBe('')
			expect(srv.manifestHits).toBe(1)
			expect(srv.packageHits).toBe(1)
		} finally {
			srv.stop()
		}
	})

	test('offline first use fails clearly with CATALOG_UNAVAILABLE and actionable hint', async () => {
		const dir = mkdtempSync(join(tempDir, 'offline-'))
		const res = await runBuilt(
			['query', '--sql', 'SELECT count(*) FROM models'],
			{
				PICA_HOME: join(dir, 'home'),
				XDG_CACHE_HOME: join(dir, 'xdg-cache'),
				PICA_OFFLINE: '1',
			},
		)
		expect(res.exitCode).toBe(1)
		expect(res.stderr).toContain('CATALOG_UNAVAILABLE')
		expect(res.stderr).toContain('PICA_OFFLINE')
	})

	test('new CLI table version rebuilds SQLite from already-cached package.json.zst without downloading', async () => {
		const srv = startCatalogServer(SAMPLE_SNAPSHOT)
		try {
			const cacheDir = mkdtempSync(join(tempDir, 'table-ver-'))
			const first = await ensureCatalogDb({
				vendors: BUILTIN_VENDORS,
				cacheDir,
				baseUrl: srv.baseUrl,
				tableVersion: 2,
				silent: true,
			})
			expect(first.downloaded).toBe(true)
			expect(srv.manifestHits).toBe(1)
			expect(srv.packageHits).toBe(1)

			// Simulate a newer CLI bumping tableVersion to 3: must rebuild locally with ZERO HTTP hits!
			const upgraded = await ensureCatalogDb({
				vendors: BUILTIN_VENDORS,
				cacheDir,
				baseUrl: srv.baseUrl,
				tableVersion: 3,
				silent: true,
			})
			expect(upgraded.downloaded).toBe(false)
			expect(upgraded.rebuilt).toBe(true)
			expect(catalogDbPath(cacheDir, 3)).toBe(upgraded.dbPath)
			expect(srv.manifestHits).toBe(1)
			expect(srv.packageHits).toBe(1)
		} finally {
			srv.stop()
		}
	})

	test('a new catalog leaves the database others are reading alone, and old ones go later', () => {
		const cacheDir = mkdtempSync(join(tempDir, 'takeover-'))
		const databases = () =>
			readdirSync(cacheDir).filter((name) => name.endsWith('.db'))
		const build = (sha: string) =>
			buildCatalogDbFile(
				SAMPLE_SNAPSHOT,
				sha.repeat(64),
				cacheDir,
				BUILTIN_VENDORS,
			)

		const first = build('a')
		const reader = new Database(first, { readonly: true, strict: true })
		const firstFile = statSync(first).ino
		const second = build('b')
		expect(catalogDbPath(cacheDir)).toBe(second)
		// macOS fails this read when the file under the reader was replaced.
		expect(reader.query('SELECT count(*) AS n FROM models').get()).toEqual({
			n: SAMPLE_SNAPSHOT.models.length,
		})
		expect(statSync(first).ino).toBe(firstFile)
		reader.close()

		// The first was taken over from two hours ago, the second only now.
		const hoursAgo = (hours: number) => Date.now() / 1000 - hours * 3600
		utimesSync(first, hoursAgo(9), hoursAgo(9))
		utimesSync(second, hoursAgo(2), hoursAgo(2))
		const third = build('c')
		expect(databases().toSorted()).toEqual(
			[basename(second), basename(third)].toSorted(),
		)
		expect(catalogDbPath(cacheDir)).toBe(third)

		// A damaged newest one does not hide the good one before it.
		writeFileSync(third, 'not a database')
		expect(catalogDbPath(cacheDir)).toBe(second)
	})

	test('damaged or wrong-format package is refused, local DB stays intact, and backoff is recorded', async () => {
		const srv = startCatalogServer(SAMPLE_SNAPSHOT)
		try {
			const cacheDir = mkdtempSync(join(tempDir, 'damaged-'))
			await ensureCatalogDb({
				vendors: BUILTIN_VENDORS,
				cacheDir,
				baseUrl: srv.baseUrl,
				silent: true,
			})
			const originalSha = readCacheState(cacheDir).sha256

			// Serve a wrong-format manifest (format: 2)
			srv.setOverrideManifest(() =>
				Response.json({
					format: 2,
					sha256: 'c'.repeat(64),
					size: 100,
					generatedAt: '2026-12-31T00:00:00.000Z',
					url: `${srv.baseUrl}${'c'.repeat(64)}.json.zst`,
					models: { fal: 1 },
				}),
			)
			const wrongFmt = await refreshCatalogNow({
				vendors: BUILTIN_VENDORS,
				cacheDir,
				baseUrl: srv.baseUrl,
			})
			expect(wrongFmt.ok).toBe(false)
			expect(readCacheState(cacheDir).sha256).toBe(originalSha)
			expect(readCacheState(cacheDir).consecutiveFailures).toBe(1)
			expect(readCacheState(cacheDir).backoffUntil).toBeGreaterThan(Date.now())

			// Serve a valid manifest pointing to corrupted zstd bytes (sha256 mismatch)
			const updated = srv.publish({
				version: 1,
				generatedAt: '2026-12-31T00:00:00.000Z',
				models: [
					...SAMPLE_SNAPSHOT.models,
					makeModel({ id: 'fal:acme/new-one', provider: 'fal' }),
				],
			})
			srv.setOverrideManifest(null)
			srv.setOverridePackage(() => new Response(new Uint8Array([1, 2, 3, 4])))
			const damaged = await refreshCatalogNow({
				vendors: BUILTIN_VENDORS,
				cacheDir,
				baseUrl: srv.baseUrl,
			})
			expect(damaged.ok).toBe(false)
			expect(readCacheState(cacheDir).sha256).toBe(originalSha)
			expect(readCacheState(cacheDir).sha256).not.toBe(updated.sha256)

			// Local DB still answers cleanly with original 3 models!
			const q = await executeQuery('SELECT count(*) AS n FROM models', {
				vendors: BUILTIN_VENDORS,
				openLedgerAndFiles: () => makeTestLedger(),
				addAccounts: async () => {},
				addConfig: async () => {},
				catalog: { cacheDir, skipBackgroundRefresh: true },
			})
			expect(q.rows).toEqual([{ n: 3 }])
		} finally {
			srv.stop()
		}
	})

	test('hourly background refresh updates catalog atomically, two processes start one check, and a killed refresh is taken over', async () => {
		const srv = startCatalogServer(SAMPLE_SNAPSHOT)
		try {
			const dir = mkdtempSync(join(tempDir, 'bg-refresh-'))
			const cache = join(dir, 'xdg-cache', 'pica')
			const env = {
				PICA_HOME: join(dir, 'home'),
				XDG_CACHE_HOME: join(dir, 'xdg-cache'),
				PICA_CATALOG_URL: srv.baseUrl,
				PICA_CATALOG_CHECK_INTERVAL_MS: '3600000',
			}

			// 1. Seed initial cache.
			const init = await runBuilt(
				['query', '--sql', 'SELECT count(*) AS n FROM models'],
				{ ...env, PICA_NO_REFRESH: '1' },
			)
			expect(init.exitCode).toBe(0)
			expect(init.stdout).toContain('n: 3')
			srv.resetHits()

			// 2. Publish a newer catalog on the server and make local state stale (> 1h old).
			srv.publish({
				version: 1,
				generatedAt: '2026-12-30T03:00:00.000Z',
				models: [
					...SAMPLE_SNAPSHOT.models,
					makeModel({ id: 'fal:acme/released-today', provider: 'fal' }),
				],
			})
			const oldState = readCacheState(cache)
			writeCacheState(cache, {
				...oldState,
				checkedAt: Date.now() - 2 * 60 * 60 * 1000,
			})

			// 3. Fire TWO queries simultaneously -> both answer immediately with old data (3),
			//    and ONLY ONE detached refresh worker hits the server!
			srv.setDelay(250)
			const [q1, q2] = await Promise.all([
				runBuilt(['query', '--sql', 'SELECT count(*) AS n FROM models'], env),
				runBuilt(['query', '--sql', 'SELECT count(*) AS n FROM models'], env),
			])
			expect(q1.exitCode).toBe(0)
			expect(q2.exitCode).toBe(0)
			expect(q1.stdout).toContain('n: 3')
			expect(q2.stdout).toContain('n: 3')
			expect(q1.stderr).toBe('')
			expect(q2.stderr).toBe('')

			// Wait for the single detached refresh worker to finish.
			const deadline = Date.now() + 8_000
			while (Date.now() < deadline) {
				if (readCacheState(cache).sha256 === srv.currentSha) break
				await Bun.sleep(50)
			}
			expect(readCacheState(cache).sha256).toBe(srv.currentSha)
			expect(srv.manifestHits).toBe(1)
			expect(srv.packageHits).toBe(1)

			// Next query sees the new model!
			const q3 = await runBuilt(
				['query', '--sql', 'SELECT count(*) AS n FROM models'],
				env,
			)
			expect(q3.stdout).toContain('n: 4')
			expect(q3.stdout).toContain('snapshot_at: 2026-12-30T03:00:00.000Z')

			// 4. Simulate a killed refresh worker (dead PID holding refresh.lock) -> next stale query takes it over!
			srv.setDelay(0)
			srv.resetHits()
			srv.publish({
				version: 1,
				generatedAt: '2026-12-30T05:00:00.000Z',
				models: [
					...SAMPLE_SNAPSHOT.models,
					makeModel({ id: 'fal:acme/released-today', provider: 'fal' }),
					makeModel({ id: 'fal:acme/after-takeover', provider: 'fal' }),
				],
			})
			writeCacheState(cache, {
				...readCacheState(cache),
				checkedAt: Date.now() - 2 * 60 * 60 * 1000,
			})
			mkdirSync(cache, { recursive: true })
			writeFileSync(
				join(cache, 'refresh.lock'),
				JSON.stringify({
					pid: 99999999,
					token: 'dead-worker-token',
					startedAt: Date.now(),
					phase: 'running',
				}),
			)

			const q4 = await runBuilt(
				['query', '--sql', 'SELECT count(*) AS n FROM models'],
				env,
			)
			expect(q4.exitCode).toBe(0)
			const deadline2 = Date.now() + 8_000
			while (Date.now() < deadline2) {
				if (readCacheState(cache).sha256 === srv.currentSha) break
				await Bun.sleep(50)
			}
			expect(readCacheState(cache).sha256).toBe(srv.currentSha)
			const q5 = await runBuilt(
				['query', '--sql', 'SELECT count(*) AS n FROM models'],
				env,
			)
			expect(q5.stdout).toContain('n: 5')
		} finally {
			srv.stop()
		}
	})

	test('missing model id in SQL checks latest.json at most once a minute and finds newly published models', async () => {
		const srv = startCatalogServer(SAMPLE_SNAPSHOT)
		try {
			const dir = mkdtempSync(join(tempDir, 'missing-id-'))
			const cache = join(dir, 'xdg-cache', 'pica')
			const env = {
				PICA_HOME: join(dir, 'home'),
				XDG_CACHE_HOME: join(dir, 'xdg-cache'),
				PICA_CATALOG_URL: srv.baseUrl,
				PICA_NO_REFRESH: '1',
			}

			// Seed initial cache
			await runBuilt(['query', '--sql', 'SELECT count(*) FROM models'], env)
			srv.resetHits()

			// Publish a new model on server
			srv.publish({
				version: 1,
				generatedAt: '2026-12-30T04:00:00.000Z',
				models: [
					...SAMPLE_SNAPSHOT.models,
					makeModel({ id: 'fal:acme/brand-new', provider: 'fal' }),
				],
			})

			// Within 1 minute of last check -> rate-limited, does NOT hit server yet!
			const tooSoon = await runBuilt(
				['query', '--sql', "SELECT spec('fal:acme/brand-new') AS decl"],
				env,
			)
			expect(tooSoon.exitCode).toBe(1)
			expect(tooSoon.stderr).toContain('MODEL_NOT_FOUND')
			expect(srv.manifestHits).toBe(0)

			// Move last check > 1 minute ago -> immediately checks latest.json, downloads, and returns spec!
			const st = readCacheState(cache)
			writeCacheState(cache, {
				...st,
				checkedAt: Date.now() - 120_000,
				missingCheckedAt: Date.now() - 120_000,
			})
			const found = await runBuilt(
				['query', '--sql', "SELECT spec('fal:acme/brand-new') AS decl"],
				env,
			)
			expect(found.exitCode).toBe(0)
			expect(found.stdout).toContain('fal:acme/brand-new')
			expect(found.stdout).toContain('type Params =')
			expect(srv.manifestHits).toBe(1)
			expect(srv.packageHits).toBe(1)

			// A model that does not exist: an error for spec(), a notice for a filter.
			const typo = await runBuilt(
				['query', '--sql', "SELECT spec('fal:acme/inpaint-typo')"],
				env,
			)
			expect(typo.exitCode).toBe(1)
			expect(typo.stderr).toContain('MODEL_NOT_FOUND')
			expect(typo.stderr).toContain('fal:acme/inpaint')
			expect(typo.stderr).toContain('2026-12-30T04:00:00.000Z')
			const filtered = await runBuilt(
				[
					'query',
					'--sql',
					"SELECT name FROM models WHERE id = 'fal:acme/inpaint-typo'",
				],
				env,
			)
			expect(filtered.exitCode).toBe(0)
			expect(filtered.stdout).toContain('There is no model')
			for (const id of ['acme/brand-new', 'fal/acme/brand-new']) {
				const bare = await runBuilt(
					['query', '--sql', `SELECT spec('${id}')`],
					env,
				)
				expect(bare.stderr).toContain('Did you mean fal:acme/brand-new?')
			}
		} finally {
			srv.stop()
		}
	})

	test('pica query --help and guide.md document spec(id)', async () => {
		const dir = mkdtempSync(join(tempDir, 'docs-'))
		const env = { PICA_HOME: join(dir, 'home'), PICA_OFFLINE: '1' }

		const help = await runBuilt(['query', '--help'], env)
		expect(help.exitCode).toBe(0)
		expect(help.stdout).toContain('spec(id)')
		expect(help.stdout).toContain('SELECT id, spec(id)')
		expect(help.stdout).toContain('CREATE TABLE models')
		expect(help.stdout).toContain('models_fts')

		const guide = await runBuilt(['@doc.peek', 'guide.md'], env)
		expect(guide.exitCode).toBe(0)
		expect(guide.stdout).toContain('spec(id)')
		expect(guide.stdout).toContain('models_fts')
	})

	test('cleanly handles deleted cache directory by re-downloading on next use', async () => {
		const srv = startCatalogServer(SAMPLE_SNAPSHOT)
		try {
			const dir = mkdtempSync(join(tempDir, 'del-cache-'))
			const cache = join(dir, 'xdg-cache', 'pica')
			const env = {
				PICA_HOME: join(dir, 'home'),
				XDG_CACHE_HOME: join(dir, 'xdg-cache'),
				PICA_CATALOG_URL: srv.baseUrl,
				PICA_NO_REFRESH: '1',
			}
			const r1 = await runBuilt(
				['query', '--sql', 'SELECT count(*) AS n FROM models'],
				env,
			)
			expect(r1.exitCode).toBe(0)
			expect(srv.packageHits).toBe(1)

			// Delete the SQLite DB file while keeping package.json.zst -> rebuilds with zero download!
			unlinkSync(catalogDbPath(cache)!)
			const r2 = await runBuilt(
				['query', '--sql', 'SELECT count(*) AS n FROM models'],
				env,
			)
			expect(r2.exitCode).toBe(0)
			expect(r2.stdout).toContain('n: 3')
			expect(srv.packageHits).toBe(1)

			// Delete the entire cache dir -> downloads cleanly again!
			rmSync(cache, { recursive: true, force: true })
			const r3 = await runBuilt(
				['query', '--sql', 'SELECT count(*) AS n FROM models'],
				env,
			)
			expect(r3.exitCode).toBe(0)
			expect(r3.stderr.trim()).toBe('Downloading model catalog...')
			expect(srv.packageHits).toBe(2)
		} finally {
			srv.stop()
		}
	})
})
