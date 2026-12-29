import type { CatalogSnapshot } from '@celados/pica-core/catalog'

import { afterAll, describe, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	deterministicGzip,
	executeQuery,
	serializeCatalogDb,
} from '../src/catalog/db.ts'
import { inspectSqlTables, queryErrorHint } from '../src/catalog/schema.ts'
import {
	checkOverwriteSafety,
	mergeCatalogSnapshots,
	parseSyncArgs,
} from '../src/catalog/sync.ts'
import { LocalFiles } from '../src/files/local.ts'
import { Ledger } from '../src/ledger/ledger.ts'

const BIN = join(import.meta.dir, '..', 'dist', 'pica')
const DIST_DIR = join(import.meta.dir, '..', 'dist')

const tempDir = mkdtempSync(join(tmpdir(), 'pica-catalog-test-'))
afterAll(() => rmSync(tempDir, { recursive: true, force: true }))

const SAMPLE_SNAPSHOT: CatalogSnapshot = {
	version: 1,
	generatedAt: '2026-12-30T00:00:00.000Z',
	models: [
		{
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
			defaultCredits: null,
			quotable: true,
			popularityRank: 2,
			releasedAt: '2026-12-20T00:00:00.000Z',
			updatedAt: '2026-12-22T00:00:00.000Z',
			tags: ['fast', 'video'],
			family: 'acme-i2v',
			kind: 'inference',
			license: 'commercial',
			fields: [
				{
					dir: 'params',
					path: 'image_url',
					type: 'File | string',
					required: true,
					isFile: true,
					defaultValue: null,
					enumValues: null,
					description: 'Starting frame image.',
				},
				{
					dir: 'params',
					path: 'prompt',
					type: 'string',
					required: true,
					isFile: false,
					defaultValue: null,
					enumValues: null,
					description: 'Motion prompt.',
				},
				{
					dir: 'response',
					path: 'video',
					type: 'File',
					required: true,
					isFile: true,
					defaultValue: null,
					enumValues: null,
					description: 'Generated video.',
				},
			],
			examples: [
				{
					field: 'prompt',
					prompt: 'A paper boat drifting across a moonlit pond',
					value: 'A paper boat drifting across a moonlit pond',
				},
			],
		},
		{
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
			defaultCredits: null,
			quotable: true,
			popularityRank: 1,
			releasedAt: '2026-12-10T00:00:00.000Z',
			updatedAt: '2026-12-15T00:00:00.000Z',
			tags: ['inpainting', 'transparent background'],
			family: 'acme-edit',
			kind: 'inference',
			license: 'commercial',
			fields: [
				{
					dir: 'params',
					path: 'image_url',
					type: 'File | string',
					required: true,
					isFile: true,
					defaultValue: null,
					enumValues: null,
					description: 'Base image.',
				},
				{
					dir: 'params',
					path: 'mask_url',
					type: 'File | string',
					required: false,
					isFile: true,
					defaultValue: null,
					enumValues: null,
					description: 'Binary mask image.',
				},
				{
					dir: 'params',
					path: 'output_format',
					type: 'string',
					required: false,
					isFile: false,
					defaultValue: '"png"',
					enumValues: '["png","webp"]',
					description: 'Output image format.',
				},
			],
			examples: [
				{
					field: 'prompt',
					prompt: 'Replace the background with a starry mountain sky',
					value: 'Replace the background with a starry mountain sky',
				},
			],
		},
		{
			id: 'hf:studio/motion-v1',
			provider: 'hf',
			name: 'Studio Motion v1',
			description: 'Provider-neutral second provider entry.',
			task: 'image-to-video',
			category: 'video',
			takes: ['text', 'image'],
			makes: ['video'],
			unitPrice: null,
			unit: null,
			defaultCredits: 12.5,
			quotable: true,
			popularityRank: null,
			releasedAt: null,
			updatedAt: null,
			tags: ['cinema'],
			family: 'Studio',
			kind: 'inference',
			license: null,
			fields: [],
			examples: [],
		},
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

describe('inspectSqlTables', () => {
	test('ignores table names inside single-quoted string literals and SQL comments', () => {
		expect(
			inspectSqlTables(
				"SELECT id FROM jobs WHERE prompt LIKE '%models%' -- model_fields",
			),
		).toMatchObject({
			usesCatalog: false,
			usesLedger: true,
			referencedTables: ['jobs'],
		})
		expect(
			inspectSqlTables(
				'/* jobs */ SELECT id FROM "models" WHERE task = \'text-to-image\'',
			),
		).toMatchObject({
			usesCatalog: true,
			usesLedger: false,
			referencedTables: ['models'],
		})
		expect(
			inspectSqlTables(
				'SELECT j.id, m.name FROM jobs j JOIN models m ON m.id = j.model',
			),
		).toMatchObject({
			usesCatalog: true,
			usesLedger: true,
		})
	})
})

describe('executeQuery lazy loading, FTS5 and provider neutrality', () => {
	const sampleDbBytes = serializeCatalogDb(SAMPLE_SNAPSHOT)

	test('catalog-only query never opens ledger and returns snapshot_at', () => {
		let ledgerCalls = 0
		const result = executeQuery(
			"SELECT id, provider, unit_price, default_credits FROM models WHERE task = 'image-to-video' AND quotable = 1 ORDER BY provider, id",
			{
				openLedgerAndFiles: () => {
					ledgerCalls += 1
					return makeTestLedger()
				},
				loadCatalog: () => sampleDbBytes,
			},
		)
		expect(ledgerCalls).toBe(0)
		expect(result.snapshot_at).toBe('2026-12-30T00:00:00.000Z')
		expect(result.rows).toEqual([
			{
				id: 'fal:acme/i2v-fast',
				provider: 'fal',
				unit_price: 0.04,
				default_credits: null,
			},
			{
				id: 'hf:studio/motion-v1',
				provider: 'hf',
				unit_price: null,
				default_credits: 12.5,
			},
		])
	})

	test('ledger-only query never loads catalog and omits snapshot_at', () => {
		let catalogCalls = 0
		const { ledger, files } = makeTestLedger()
		const result = executeQuery(
			"SELECT j.id, j.prompt FROM jobs_fts f JOIN jobs j ON j.id = f.id WHERE jobs_fts MATCH 'bicycle'",
			{
				openLedgerAndFiles: () => ({ ledger, files }),
				loadCatalog: () => {
					catalogCalls += 1
					return sampleDbBytes
				},
			},
		)
		expect(catalogCalls).toBe(0)
		expect(result.snapshot_at).toBeUndefined()
		expect(result.rows).toEqual([
			{ id: 'job_test1', prompt: 'a red bicycle on a misty hill' },
		])
	})

	test('joined query loads both catalog and ledger together', () => {
		const { ledger, files } = makeTestLedger()
		const result = executeQuery(
			'SELECT j.id, m.name, m.task FROM jobs j JOIN models m ON m.id = j.model',
			{
				openLedgerAndFiles: () => ({ ledger, files }),
				loadCatalog: () => sampleDbBytes,
			},
		)
		expect(result.snapshot_at).toBe('2026-12-30T00:00:00.000Z')
		expect(result.rows).toEqual([
			{ id: 'job_test1', name: 'Acme Fast I2V', task: 'image-to-video' },
		])
	})

	test('models_fts searches names, descriptions, tags and vendor examples', () => {
		const byExample = executeQuery(
			"SELECT m.id FROM models_fts f JOIN models m ON m.id = f.id WHERE models_fts MATCH 'moonlit'",
			{
				openLedgerAndFiles: () => makeTestLedger(),
				loadCatalog: () => sampleDbBytes,
			},
		)
		expect(byExample.rows).toEqual([{ id: 'fal:acme/i2v-fast' }])

		const byTag = executeQuery(
			`SELECT m.id FROM models_fts f JOIN models m ON m.id = f.id WHERE models_fts MATCH '"transparent background"'`,
			{
				openLedgerAndFiles: () => makeTestLedger(),
				loadCatalog: () => sampleDbBytes,
			},
		)
		expect(byTag.rows).toEqual([{ id: 'fal:acme/inpaint' }])
	})

	test('rejects write statements cleanly', () => {
		expect(() =>
			executeQuery('DELETE FROM models', {
				openLedgerAndFiles: () => makeTestLedger(),
				loadCatalog: () => sampleDbBytes,
			}),
		).toThrow(/read-only/iu)
	})
})

describe('queryErrorHint', () => {
	test('suggests closest column for typos and semantic aliases', () => {
		const priceGuess = queryErrorHint(
			'SELECT price FROM models',
			'no such column: price',
		)
		expect(priceGuess.did_you_mean).toContain('unit_price')
		expect(priceGuess.did_you_mean).toContain('default_credits')
		expect(priceGuess.hint).toContain('unit_price')

		const creditGuess = queryErrorHint(
			'SELECT credits FROM models',
			'no such column: credits',
		)
		expect(creditGuess.did_you_mean).toContain('default_credits')

		const typo = queryErrorHint(
			'SELECT m.unit_pric FROM models m',
			'no such column: m.unit_pric',
		)
		expect(typo.did_you_mean).toContain('unit_price')
	})

	test('explains FTS5 hyphen/colon syntax pitfalls and MATCH misuse', () => {
		const hyphen = queryErrorHint(
			"SELECT id FROM models_fts WHERE models_fts MATCH 'text-to-image'",
			'no such column: to',
		)
		expect(hyphen.hint).toContain('double quotes')
		expect(hyphen.hint).toContain('"text-to-image"')

		const wrongTable = queryErrorHint(
			"SELECT id FROM models WHERE models MATCH 'mask'",
			'unable to use function MATCH in the requested context',
		)
		expect(wrongTable.hint).toContain('models_fts')
	})

	test('suggests closest table name on typo', () => {
		const tbl = queryErrorHint('SELECT * FROM model', 'no such table: model')
		expect(tbl.did_you_mean).toEqual(['models'])
	})
})

describe('checkOverwriteSafety, mergeCatalogSnapshots, parseSyncArgs and deterministicGzip', () => {
	test('parses --only and --force flags', () => {
		expect(parseSyncArgs([])).toEqual({ vendors: ['fal', 'hf'], force: false })
		expect(parseSyncArgs(['--only', 'hf'])).toEqual({
			vendors: ['hf'],
			force: false,
		})
		expect(parseSyncArgs(['--only=fal', '--force'])).toEqual({
			vendors: ['fal'],
			force: true,
		})
		expect(() => parseSyncArgs(['--only', 'bogus'])).toThrow(/Unknown vendor/iu)
		expect(() => parseSyncArgs(['--only'])).toThrow(/requires a vendor/iu)
		expect(() => parseSyncArgs(['--unknown'])).toThrow(/Unknown argument/iu)
	})

	test('mergeCatalogSnapshots refreshes one vendor while preserving the other verbatim', () => {
		const updatedHf = {
			...SAMPLE_SNAPSHOT.models[2]!,
			id: 'hf:studio/motion-v2',
			defaultCredits: 18,
		}
		const merged = mergeCatalogSnapshots({
			previous: SAMPLE_SNAPSHOT,
			refreshed: new Map([['hf', [updatedHf]]]),
			generatedAt: '2026-12-30T02:00:00.000Z',
		})
		expect(merged.generatedAt).toBe('2026-12-30T02:00:00.000Z')
		expect(merged.models.map((m) => m.id)).toEqual([
			'fal:acme/i2v-fast',
			'fal:acme/inpaint',
			'hf:studio/motion-v2',
		])
		// Preserved fal rows are untouched.
		expect(merged.models[0]).toEqual(SAMPLE_SNAPSHOT.models[0])
		expect(merged.models[1]).toEqual(SAMPLE_SNAPSHOT.models[1])
	})

	test('counts failures and retention per vendor so a broken vendor cannot hide behind another', () => {
		expect(
			checkOverwriteSafety({
				vendor: 'fal',
				listed: 100,
				parsed: 0,
				priced: 0,
				schemaFailures: 100,
				previous: SAMPLE_SNAPSHOT,
			}).ok,
		).toBe(false)

		expect(
			checkOverwriteSafety({
				vendor: 'hf',
				listed: 100,
				parsed: 85,
				priced: 80,
				schemaFailures: 15,
				previous: null,
			}),
		).toMatchObject({ ok: false })

		// 1000 healthy fal models + 100 hf models in previous snapshot:
		// dropping hf from 100 -> 50 MUST fail even though 1050/1100 > 80%.
		const prevMixed: CatalogSnapshot = {
			...SAMPLE_SNAPSHOT,
			models: [
				...Array.from({ length: 1000 }, (_, i) => ({
					...SAMPLE_SNAPSHOT.models[0]!,
					id: `fal:acme/m${i}`,
				})),
				...Array.from({ length: 100 }, (_, i) => ({
					...SAMPLE_SNAPSHOT.models[2]!,
					id: `hf:studio/m${i}`,
					defaultCredits: i < 80 ? 10 : null,
					quotable: i < 80,
				})),
			],
		}

		// Sharp hf model count drop caught despite 1000 fal rows.
		expect(
			checkOverwriteSafety({
				vendor: 'hf',
				listed: 50,
				parsed: 50,
				priced: 50,
				schemaFailures: 0,
				previous: prevMixed,
			}),
		).toMatchObject({ ok: false })

		// Sharp hf credit-quoted drop (80 -> 40) caught even when model count holds.
		expect(
			checkOverwriteSafety({
				vendor: 'hf',
				listed: 100,
				parsed: 100,
				priced: 40,
				schemaFailures: 0,
				previous: prevMixed,
			}),
		).toMatchObject({ ok: false })

		// Healthy hf refresh passes cleanly.
		expect(
			checkOverwriteSafety({
				vendor: 'hf',
				listed: 100,
				parsed: 98,
				priced: 78,
				schemaFailures: 2,
				previous: prevMixed,
			}),
		).toEqual({ ok: true })

		// --force overrides drop checks.
		expect(
			checkOverwriteSafety({
				vendor: 'hf',
				listed: 50,
				parsed: 50,
				priced: 50,
				schemaFailures: 0,
				previous: prevMixed,
				force: true,
			}),
		).toEqual({ ok: true })
	})

	test('deterministicGzip produces identical bytes across calls', () => {
		const payload = new TextEncoder().encode(JSON.stringify(SAMPLE_SNAPSHOT))
		const a = deterministicGzip(payload)
		const b = deterministicGzip(payload)
		expect(Buffer.compare(a, b)).toBe(0)
	})
})

describe('built CLI catalog integration', () => {
	async function runBuilt(binPath: string, args: string[]) {
		const proc = Bun.spawn([process.execPath, binPath, ...args], {
			stdout: 'pipe',
			stderr: 'pipe',
			env: {
				...process.env,
				PICA_HOME: join(tempDir, 'cli-home'),
			},
		})
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		])
		return { stdout, stderr, exitCode }
	}

	test('pica query --help documents catalog tables, columns and examples', async () => {
		const res = await runBuilt(BIN, ['query', '--help'])
		expect(res.exitCode).toBe(0)
		expect(res.stdout).toContain('CREATE TABLE models')
		expect(res.stdout).toContain('CREATE TABLE model_fields')
		expect(res.stdout).toContain('CREATE TABLE examples')
		expect(res.stdout).toContain('models_fts')
		expect(res.stdout).toContain('jobs_fts')
		expect(res.stdout).toContain('0.05')
		expect(res.stdout).toContain('default_credits')
		expect(res.stdout).toContain('mask')
	})

	test('copying dist/ elsewhere still runs catalog queries with both fal and hf models', async () => {
		const copiedDist = join(tempDir, 'copied-dist')
		cpSync(DIST_DIR, copiedDist, { recursive: true })
		const res = await runBuilt(join(copiedDist, 'pica'), [
			'query',
			'SELECT provider, count(*) AS n FROM models GROUP BY provider ORDER BY provider',
		])
		expect(res.exitCode).toBe(0)
		expect(res.stdout).toContain('snapshot_at:')
		const falMatch = /provider:\s*fal[\s,]+n:\s*(\d+)/u.exec(res.stdout)
		const hfMatch = /provider:\s*hf[\s,]+n:\s*(\d+)/u.exec(res.stdout)
		expect(Number(falMatch?.[1] ?? 0)).toBeGreaterThan(500)
		expect(Number(hfMatch?.[1] ?? 0)).toBeGreaterThan(50)
	})

	test('guide.md includes Find a model section', async () => {
		const res = await runBuilt(BIN, ['@doc.peek', 'guide.md'])
		expect(res.exitCode).toBe(0)
		expect(res.stdout).toContain('Find a model')
		expect(res.stdout).toContain('models_fts')
	})
})
