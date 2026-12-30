import type { CatalogModel, CatalogSnapshot } from '@celados/pica-core/catalog'

import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildCatalogDbFile, writeCacheState } from '../src/catalog/cache.ts'
import { executeQuery } from '../src/catalog/db.ts'
import { cleanupOrphanDerived, openCatalog } from '../src/catalog/merged.ts'
import { higgsfield, vendorsOfConfig } from '../src/config/define.ts'
import { defineProvider } from '../src/extension/define.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'
import { usdPerCreditByVendor } from '../src/vendors/vendor.ts'
import { catalogTestOptions } from './query-options.ts'

const tempDir = mkdtempSync(join(tmpdir(), 'pica-merged-cat-'))
afterAll(() => rmSync(tempDir, { recursive: true, force: true }))

const BASE_MODELS: CatalogModel[] = [
	{
		id: 'fal:acme/sculpt-3d',
		provider: 'fal',
		name: 'Fal Sculpt 3D',
		description: 'Turns a photograph into a textured 3D ceramic mesh.',
		task: 'image-to-3d',
		category: 'image-to-3d',
		takes: ['image'],
		makes: ['3d'],
		unitPrice: 0.08,
		unit: 'request',
		defaultCredits: null,
		quotable: true,
		popularityRank: 1,
		releasedAt: null,
		updatedAt: null,
		tags: ['3d', 'ceramic'],
		family: 'sculpt',
		kind: 'inference',
		license: 'commercial',
		fields: [],
		examples: [],
		inputSchema: {
			type: 'object',
			required: ['image_url'],
			properties: { image_url: { type: 'string', format: 'file' } },
		},
		outputSchema: {
			type: 'object',
			properties: { mesh_url: { type: 'string', format: 'file' } },
		},
	},
	{
		id: 'hf:ceramic-draw',
		provider: 'hf',
		name: 'HF Ceramic Draw',
		description: 'Draws a ceramic bowl in studio light.',
		task: 'text-to-image',
		category: 'image',
		takes: ['text'],
		makes: ['image'],
		unitPrice: null,
		unit: null,
		defaultCredits: 4,
		quotable: true,
		popularityRank: 2,
		releasedAt: null,
		updatedAt: null,
		tags: ['ceramic'],
		family: 'hf',
		kind: 'inference',
		license: null,
		fields: [],
		examples: [],
		inputSchema: {
			type: 'object',
			required: ['prompt'],
			properties: { prompt: { type: 'string' } },
		},
		outputSchema: {
			type: 'object',
			properties: { rawUrl: { type: 'string', format: 'file' } },
		},
	},
]

const BASE_SNAPSHOT: CatalogSnapshot = {
	version: 1,
	generatedAt: '2026-12-30T00:00:00.000Z',
	models: BASE_MODELS,
}

const tripo = defineProvider({
	prefix: 'tripo',
	name: 'Tripo',
	settings: { apiKey: 'secret' },
	baseUrl: 'http://127.0.0.1:1/v3',
	models: [
		{
			id: 'image-to-model',
			name: 'Tripo Ceramic 3D',
			description: 'Generates a high-detail 3D ceramic mesh from one image.',
			task: 'image-to-3d',
			input: {
				type: 'object',
				required: ['model', 'image_url'],
				properties: {
					model: { type: 'string' },
					image_url: { type: 'string', format: 'file' },
					quality: { type: 'string', enum: ['standard', 'hd'] },
				},
			},
			output: {
				type: 'object',
				properties: { model_url: { type: 'string', format: 'file' } },
			},
			// Default call: required parameters only -> default_usd is populated
			example: { model: 'v2.5', image_url: 'https://example.invalid/a.png' },
			price: ({ input }) => ({
				credits: input.quality === 'hd' ? 40 : 20,
				bound: 'exact',
			}),
		},
		{
			id: 'non-default-example',
			name: 'Tripo HD Example',
			description: 'Example sets an optional parameter so default_usd is null.',
			task: 'text-to-3d',
			input: {
				type: 'object',
				required: ['prompt'],
				properties: {
					prompt: { type: 'string' },
					quality: { type: 'string', enum: ['standard', 'hd'] },
				},
			},
			// Includes optional `quality` -> NOT a default call, default_usd must be NULL
			example: { prompt: 'a ceramic vase', quality: 'hd' },
			price: () => ({ credits: 30, bound: 'exact' }),
		},
		{
			id: 'free-usd',
			name: 'Tripo Free USD',
			description: 'Costs $0 in USD.',
			task: 'text-to-3d',
			input: {
				type: 'object',
				required: ['prompt'],
				properties: { prompt: { type: 'string' } },
			},
			example: { prompt: 'a cube' },
			price: () => ({ usd: 0, bound: 'exact' }),
		},
		{
			id: 'unpriced-model',
			name: 'Tripo Unpriced',
			description: 'Has a throwing price function.',
			task: 'text-to-3d',
			input: {
				type: 'object',
				required: ['prompt'],
				properties: { prompt: { type: 'string' } },
			},
			example: { prompt: 'anything' },
			price: () => {
				throw new Error('cannot price')
			},
		},
	],
	submit: ({ model, input }) => ({ path: `/gen/${model}`, json: input }),
	answer: () => undefined,
	poll: async () => ({ kind: 'waiting' }),
})

function seedCache(snapshot: CatalogSnapshot = BASE_SNAPSHOT) {
	const cacheDir = mkdtempSync(join(tempDir, 'cache-'))
	const sha = createHash('sha256')
		.update(JSON.stringify(snapshot))
		.digest('hex')
	const baseDbPath = buildCatalogDbFile(
		snapshot,
		sha,
		cacheDir,
		BUILTIN_VENDORS,
	)
	writeCacheState(cacheDir, {
		sha256: sha,
		generatedAt: snapshot.generatedAt,
		checkedAt: Date.now(),
		missingCheckedAt: Date.now(),
		backoffUntil: null,
		consecutiveFailures: 0,
		lastError: null,
	})
	return { cacheDir, baseDbPath, sha }
}

const derivedFilesIn = (dir: string) =>
	readdirSync(dir).filter((name) => name.startsWith('derived-'))

describe('merged catalog (step 4)', () => {
	test('without extensions nothing is copied; with extensions a derived copy is created, used, and deleted even on error', async () => {
		const { cacheDir, baseDbPath } = seedCache()

		// Without extensions: zero copy
		const noExt = await openCatalog({
			vendors: BUILTIN_VENDORS,
			rates: new Map([['hf', 0.05]]),
			cacheDir,
		})
		expect(noExt.derived).toBe(false)
		expect(noExt.dbPath).toBe(baseDbPath)
		expect(derivedFilesIn(cacheDir)).toEqual([])
		noExt.close()
		expect(existsSync(baseDbPath)).toBe(true)

		// With extensions: copy is created, used, and removed on close
		const acc = tripo({ apiKey: 'env:K', usdPerCredit: 0.01 })
		const vendors = vendorsOfConfig({ providers: [acc] }, BUILTIN_VENDORS)
		const rates = usdPerCreditByVendor([acc], vendors)

		const withExt = await openCatalog({ vendors, rates, cacheDir })
		expect(withExt.derived).toBe(true)
		expect(withExt.dbPath).not.toBe(baseDbPath)
		expect(derivedFilesIn(cacheDir)).toHaveLength(1)
		withExt.close()
		expect(derivedFilesIn(cacheDir)).toEqual([])
		expect(existsSync(baseDbPath)).toBe(true)

		// After a query error (SQL_ERROR or MODEL_NOT_FOUND), the copy is still removed
		await expect(
			executeQuery('SELECT * FROM nonexistent_table', {
				...catalogTestOptions({ cacheDir, skipBackgroundRefresh: true }),
				vendors,
				usdPerCredit: async () => rates,
			}),
		).rejects.toThrow()
		expect(derivedFilesIn(cacheDir)).toEqual([])

		await expect(
			executeQuery("SELECT spec('tripo:typo')", {
				...catalogTestOptions({
					cacheDir,
					skipBackgroundRefresh: true,
					missingCooldownMs: 60_000,
				}),
				vendors,
				usdPerCredit: async () => rates,
			}),
		).rejects.toThrow()
		expect(derivedFilesIn(cacheDir)).toEqual([])
	})

	test('orphan cleanup removes files from dead PIDs without touching live PIDs', () => {
		const { cacheDir } = seedCache()
		const deadFile = join(cacheDir, 'derived-999999999-deadbeef.db')
		const liveFile = join(cacheDir, `derived-${process.pid}-cafebabe.db`)
		writeFileSync(deadFile, 'orphan')
		writeFileSync(liveFile, 'in-use')

		cleanupOrphanDerived(cacheDir)
		expect(existsSync(deadFile)).toBe(false)
		expect(existsSync(liveFile)).toBe(true)
		rmSync(liveFile, { force: true })
	})

	test('prices use the first account rate, default_usd respects default-call & zero rules, and FTS5 ranks extensions with built-ins', async () => {
		const { cacheDir } = seedCache()
		// First account is 0.01 (tripo) and 0.05 (hf); second accounts have much higher rates and MUST NOT win.
		const providers = [
			tripo({ account: 'first', apiKey: 'env:K1', usdPerCredit: 0.01 }),
			tripo({ account: 'second', apiKey: 'env:K2', usdPerCredit: 0.99 }),
			higgsfield({ account: 'first', usdPerCredit: 0.05 }),
			higgsfield({ account: 'second', usdPerCredit: 0.99 }),
		]
		const vendors = vendorsOfConfig({ providers }, BUILTIN_VENDORS)
		const rates = usdPerCreditByVendor(providers, vendors)

		const rows = (
			await executeQuery(
				'SELECT id, takes, makes, default_usd, default_credits, quotable FROM models ORDER BY id',
				{
					...catalogTestOptions({ cacheDir, skipBackgroundRefresh: true }),
					vendors,
					usdPerCredit: async () => rates,
				},
			)
		).rows
		expect(rows).toEqual([
			{
				id: 'fal:acme/sculpt-3d',
				takes: 'image',
				makes: '3d',
				default_usd: 0.08,
				default_credits: null,
				quotable: 1,
			},
			{
				id: 'hf:ceramic-draw',
				takes: 'text',
				makes: 'image',
				default_usd: 0.2, // 4 * 0.05 (first account, NOT 0.99)
				default_credits: 4,
				quotable: 1,
			},
			{
				id: 'tripo:free-usd',
				takes: 'text',
				makes: '3d',
				default_usd: 0, // $0 shows 0, not null
				default_credits: null,
				quotable: 1,
			},
			{
				id: 'tripo:image-to-model',
				takes: 'image',
				// '3d' from task + 'file' from output schema's model_url field
				makes: '3d,file',
				default_usd: 0.2, // 20 * 0.01 (first account, NOT 0.99)
				default_credits: 20,
				quotable: 1,
			},
			{
				id: 'tripo:non-default-example',
				takes: 'text',
				makes: '3d',
				default_usd: null, // example sets optional `quality`
				default_credits: null,
				quotable: 1,
			},
			{
				id: 'tripo:unpriced-model',
				takes: 'text',
				makes: '3d',
				default_usd: null, // throwing price
				default_credits: null,
				quotable: 0,
			},
		])

		// usdPerCredit: 0 shows default_usd = 0 (not null) for credit-priced extension models
		const freeProviders = [
			tripo({ account: 'unlim', apiKey: 'env:K', usdPerCredit: 0 }),
		]
		const freeVendors = vendorsOfConfig(
			{ providers: freeProviders },
			BUILTIN_VENDORS,
		)
		const freeRates = usdPerCreditByVendor(freeProviders, freeVendors)
		const freeRow = (
			await executeQuery(
				"SELECT default_usd, default_credits FROM models WHERE id = 'tripo:image-to-model'",
				{
					...catalogTestOptions({ cacheDir, skipBackgroundRefresh: true }),
					vendors: freeVendors,
					usdPerCredit: async () => freeRates,
				},
			)
		).rows
		expect(freeRow).toEqual([{ default_usd: 0, default_credits: 20 }])

		// spec(id) works on USD-priced $0 extension model and credit-priced model
		const specs = (
			await executeQuery(
				"SELECT id, spec(id) AS decl FROM models WHERE id IN ('tripo:free-usd', 'tripo:image-to-model') ORDER BY id",
				{
					...catalogTestOptions({ cacheDir, skipBackgroundRefresh: true }),
					vendors,
					usdPerCredit: async () => rates,
				},
			)
		).rows as { id: string; decl: string }[]
		expect(specs[0]!.decl).toContain('$0 / request')
		expect(specs[1]!.decl).toContain('20 credits')

		// Full-text search ranks extension models alongside fal and hf
		const search = (
			await executeQuery(
				"SELECT m.id FROM models_fts f JOIN models m ON m.id = f.id WHERE models_fts MATCH 'ceramic' ORDER BY f.rank",
				{
					...catalogTestOptions({ cacheDir, skipBackgroundRefresh: true }),
					vendors,
					usdPerCredit: async () => rates,
				},
			)
		).rows as { id: string }[]
		const foundIds = search.map((r) => r.id)
		expect(foundIds).toContain('fal:acme/sculpt-3d')
		expect(foundIds).toContain('hf:ceramic-draw')
		expect(foundIds).toContain('tripo:image-to-model')

		// Similar names suggest extension models from the same DB
		await expect(
			executeQuery("SELECT spec('image-to-model')", {
				...catalogTestOptions({
					cacheDir,
					skipBackgroundRefresh: true,
					missingCooldownMs: 60_000,
				}),
				vendors,
				usdPerCredit: async () => rates,
			}),
		).rejects.toMatchObject({
			body: { did_you_mean: ['tripo:image-to-model'] },
		})

		expect(derivedFilesIn(cacheDir)).toEqual([])
	})

	test('refreshing the base snapshot mid-command re-derives once more with both new base and extension models', async () => {
		const { cacheDir } = seedCache()
		const updatedSnapshot: CatalogSnapshot = {
			version: 1,
			generatedAt: '2026-12-30T01:00:00.000Z',
			models: [
				...BASE_MODELS,
				{
					...BASE_MODELS[0]!,
					id: 'fal:acme/brand-new',
					name: 'Brand New Fal',
				},
			],
		}
		const pkgBytes = Bun.zstdCompressSync(
			new TextEncoder().encode(JSON.stringify(updatedSnapshot)),
		)
		const newSha = createHash('sha256').update(pkgBytes).digest('hex')
		const srv = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch(req) {
				const url = new URL(req.url)
				if (url.pathname === '/latest.json') {
					return Response.json({
						format: 1,
						sha256: newSha,
						size: pkgBytes.byteLength,
						generatedAt: updatedSnapshot.generatedAt,
						url: `${url.origin}/${newSha}.json.zst`,
						models: { fal: 2, hf: 1 },
					})
				}
				if (url.pathname === `/${newSha}.json.zst`) {
					return new Response(pkgBytes)
				}
				return new Response('not found', { status: 404 })
			},
		})
		try {
			const acc = tripo({ apiKey: 'env:K', usdPerCredit: 0.01 })
			const vendors = vendorsOfConfig({ providers: [acc] }, BUILTIN_VENDORS)
			const rates = usdPerCreditByVendor([acc], vendors)

			const res = await executeQuery(
				"SELECT id FROM models WHERE id IN ('fal:acme/brand-new', 'tripo:image-to-model') ORDER BY id",
				{
					...catalogTestOptions({
						cacheDir,
						baseUrl: `http://127.0.0.1:${srv.port}/`,
						missingCooldownMs: 0,
						skipBackgroundRefresh: true,
					}),
					vendors,
					usdPerCredit: async () => rates,
				},
			)
			expect(res.rows).toEqual([
				{ id: 'fal:acme/brand-new' },
				{ id: 'tripo:image-to-model' },
			])
			expect(res.snapshot_at).toBe('2026-12-30T01:00:00.000Z')
			expect(derivedFilesIn(cacheDir)).toEqual([])
		} finally {
			void srv.stop(true)
		}
	})

	test('SIGINT deletes the derived copy before exiting', async () => {
		const { cacheDir } = seedCache()
		const scriptPath = join(tempDir, 'sigint-holder.ts')
		const mergedPath = new URL('../src/catalog/merged.ts', import.meta.url)
			.pathname
		const definePath = new URL('../src/extension/define.ts', import.meta.url)
			.pathname
		const configPath = new URL('../src/config/define.ts', import.meta.url)
			.pathname
		const builtinsPath = new URL('../src/vendors/builtins.ts', import.meta.url)
			.pathname
		const vendorPath = new URL('../src/vendors/vendor.ts', import.meta.url)
			.pathname
		writeFileSync(
			scriptPath,
			`
import { openCatalog } from ${JSON.stringify(mergedPath)}
import { defineProvider } from ${JSON.stringify(definePath)}
import { vendorsOfConfig } from ${JSON.stringify(configPath)}
import { BUILTIN_VENDORS } from ${JSON.stringify(builtinsPath)}
import { usdPerCreditByVendor } from ${JSON.stringify(vendorPath)}

const p = defineProvider({
	prefix: 'sig',
	name: 'Sig',
	settings: { apiKey: 'secret' },
	baseUrl: 'https://sig.example',
	headers: ({ apiKey }) => ({ authorization: 'Bearer ' + apiKey }),
	models: [
		{
			id: 'm',
			name: 'M',
			description: 'test',
			task: 'text-to-image',
			input: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
			example: { prompt: 'hi' },
			price: () => ({ credits: 1, bound: 'exact' }),
		},
	],
	submit: ({ model, input }) => ({ path: '/s/' + model, json: input }),
	answer: () => undefined,
	poll: async () => ({ kind: 'waiting' }),
})
const acc = p({ apiKey: 'env:K', usdPerCredit: 0.01 })
const vendors = vendorsOfConfig({ providers: [acc] }, BUILTIN_VENDORS)
const rates = usdPerCreditByVendor([acc], vendors)
const session = await openCatalog({
	cacheDir: ${JSON.stringify(cacheDir)},
	offline: true,
	skipBackgroundRefresh: true,
	vendors,
	rates,
})
console.log(session.dbPath)
setInterval(() => {}, 1000)
`,
		)

		const proc = Bun.spawn([process.execPath, scriptPath], {
			stdout: 'pipe',
			stderr: 'pipe',
		})
		const reader = proc.stdout.getReader()
		const chunk = await reader.read()
		reader.releaseLock()
		const dbPath = new TextDecoder().decode(chunk.value).trim()
		if (dbPath.length === 0) {
			const stderr = await new Response(proc.stderr).text()
			throw new Error(`sigint-holder exited early: ${stderr}`)
		}
		expect(existsSync(dbPath)).toBe(true)

		proc.kill('SIGINT')
		await proc.exited
		expect(existsSync(dbPath)).toBe(false)
		expect(derivedFilesIn(cacheDir)).toEqual([])
	})
})
