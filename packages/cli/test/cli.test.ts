import type { CatalogSnapshot } from '@celados/pica-core/catalog'

import { identityOf } from '@celados/pica-core/identity'
import { falModelToCatalog } from '@celados/pica-fal/catalog'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import falFixtures from '../../fal/test/fixtures/openapi-samples.json' with { type: 'json' }
import { buildCatalogDbFile, writeCacheState } from '../src/catalog/cache.ts'
import { executeQuery } from '../src/catalog/db.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'
import { catalogTestOptions } from './query-options.ts'

// The bundle users install: `bun run test` builds it first.
const BIN = join(import.meta.dir, '..', 'dist', 'pica')

const tempDir = mkdtempSync(join(tmpdir(), 'pica-cli-test-'))
afterAll(() => rmSync(tempDir, { recursive: true, force: true }))

describe('spec(id) (catalog-only, no key or vendor calls)', () => {
	const docs = falFixtures as Record<string, Record<string, unknown>>
	const cacheDir = join(tempDir, 'peek-cache')
	const vectorize = falModelToCatalog({
		entry: {
			endpointId: 'fal-ai/recraft/vectorize',
			displayName: 'Recraft Vectorize',
			category: 'image-to-image',
			description: 'Convert raster images to SVG.',
			tags: ['svg'],
			releasedAt: null,
			updatedAt: null,
			retiresAt: null,
			replacement: null,
			family: 'recraft',
			kind: 'inference',
			license: 'commercial',
			popularityRank: 1,
		},
		openapi: docs['fal-ai/recraft/vectorize']!,
		price: { unitPrice: 0.01, unit: 'image', currency: 'USD' },
	})!
	const router = falModelToCatalog({
		entry: {
			endpointId: 'openrouter/router/openai/v1/chat/completions',
			displayName: 'OpenRouter',
			category: 'other',
			description: 'Chat completions router.',
			tags: [],
			releasedAt: null,
			updatedAt: null,
			retiresAt: null,
			replacement: null,
			family: null,
			kind: 'inference',
			license: null,
			popularityRank: 2,
		},
		openapi: docs['openrouter/router/openai/v1/chat/completions']!,
		price: null,
	})!

	const snapshot: CatalogSnapshot = {
		version: 1,
		generatedAt: '2026-12-30T00:00:00.000Z',
		models: [vectorize, router],
	}
	const sha = 'a'.repeat(64)
	buildCatalogDbFile(snapshot, sha, cacheDir, BUILTIN_VENDORS)
	writeCacheState(cacheDir, {
		sha256: sha,
		generatedAt: snapshot.generatedAt,
		checkedAt: Date.parse('2026-12-30T01:59:30.000Z'),
		missingCheckedAt: Date.parse('2026-12-30T01:59:30.000Z'),
		backoffUntil: null,
		consecutiveFailures: 0,
		lastError: null,
	})

	test('renders one or multiple models from the local catalog with catalog price and zero network calls', async () => {
		let fetchCalls = 0
		const { rows } = await executeQuery(
			'SELECT spec(id) AS decl FROM models ORDER BY popularity_rank',
			catalogTestOptions({
				cacheDir,
				skipBackgroundRefresh: true,
				fetch: async () => {
					fetchCalls += 1
					throw new Error('must not fetch')
				},
			}),
		)
		const output = (rows as { decl: string }[])
			.map((row) => row.decl)
			.join('\n\n')
		expect(fetchCalls).toBe(0)
		expect(output).toContain(
			'// fal:fal-ai/recraft/vectorize · image-to-image · $0.01 / image',
		)
		expect(output).toContain(
			'generate("fal:fal-ai/recraft/vectorize", params: Params, { take? }): Promise<Job<Response>>',
		)
		expect(output).toContain('image_url: File | string')
		expect(output).toContain('image: File')
		expect(output).toContain(
			'type Response = unknown // Response schema not published by provider',
		)
	})

	test('an id written into spec() that does not exist is an error, whatever stands beside it', async () => {
		const asked = (sql: string, error?: string) =>
			executeQuery(
				sql,
				catalogTestOptions({
					cacheDir,
					skipBackgroundRefresh: true,
					missingCooldownMs: 60_000,
					now: () =>
						Date.parse(error ? '2026-12-30T03:00:00Z' : '2026-12-30T02:00:00Z'),
					fetch: async () => {
						throw new Error(error ?? 'must not hit network inside cooldown')
					},
				}),
			).then(
				(result) => result.notice ?? 'no notice',
				(cause: { body: { message: string; hint: string } }) =>
					`${cause.body.message} ${cause.body.hint}`,
			)
		const typo = 'There is no model fal:fal-ai/recraft/vectrize.'
		for (const spec of [
			"(SELECT name FROM models WHERE id = 'fal:no/such'), spec('fal:fal-ai/recraft/vectrize')",
			'spec("fal:fal-ai/recraft/vectrize")',
		])
			expect(await asked(`SELECT ${spec}`)).toStartWith(typo)
		// Why a newer catalog could not be looked at is part of the answer.
		expect(
			await asked("SELECT spec('fal:fal-ai/recraft/vectrize')", 'no route'),
		).toContain('no route')
	})

	test('suggests similar local catalog ids and reports catalog age when missing', async () => {
		try {
			await executeQuery(
				"SELECT spec('fal:fal-ai/recraft/vectrize')",
				catalogTestOptions({
					cacheDir,
					skipBackgroundRefresh: true,
					missingCooldownMs: 60_000,
					now: () => Date.parse('2026-12-30T02:00:00.000Z'),
					fetch: async () => {
						throw new Error('must not hit network inside cooldown')
					},
				}),
			)
			expect.unreachable('should have thrown MODEL_NOT_FOUND')
		} catch (error) {
			const detail = error as {
				body?: { hint?: string; did_you_mean?: string[] }
			}
			expect(detail.body?.did_you_mean).toContain(
				'fal:fal-ai/recraft/vectorize',
			)
			expect(detail.body?.hint).toContain('fal:fal-ai/recraft/vectorize')
			expect(detail.body?.hint).toContain('2026-12-30T00:00:00.000Z')
			expect(detail.body?.hint).toContain('2h ago')
		}
	})
})

describe('bundle isolation and job identity stability', () => {
	test('CLI bundle contains no packages/catalog builder code and no shipped snapshot', () => {
		const cliPkg = JSON.parse(
			readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8'),
		) as { dependencies?: Record<string, string> }
		expect(cliPkg.dependencies?.['@celados/pica-catalog']).toBeUndefined()

		const bundle = readFileSync(BIN, 'utf8')
		for (const forbidden of [
			'collectFalCatalogIncremental',
			'collectHiggsfieldCatalogIncremental',
			'R2CatalogStore',
			'assertCatalogKey',
			'parseOpenApiSpec',
			'parseHiggsfieldModel',
			'suggestHiggsfieldModels',
			'R2_SECRET_ACCESS_KEY',
		]) {
			expect(bundle).not.toContain(forbidden)
		}
	})

	test('job identity hashes remain identical to pre-change golden IDs', async () => {
		const falJob = await identityOf({
			model: 'fal:acme/draw',
			input: { prompt: 'a boat' },
			take: 0,
		})
		expect(falJob.id).toBe('job_vne542chhd7wf4ve93zdv8g1vf')
		expect(falJob.identity).toBe(
			'dd5c5209918b4fc7936e48fedda201dbe7be5505083cf50d9fdc6ed2143acc5f',
		)

		const hfJob = await identityOf({
			model: 'hf:draw',
			input: { prompt: 'a boat' },
			take: 0,
		})
		expect(hfJob.id).toBe('job_4w5dngayr0g6wnaj6c79q3699a')
		expect(hfJob.identity).toBe(
			'270adac15ec0206e5552330e9b8cc94a807598c3aa5fca6ffaa87d01a15edb16',
		)
	})
})
