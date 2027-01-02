import type { CatalogModel, CatalogSnapshot } from '@celados/pica-core/catalog'

import { extractFields } from '@celados/pica-core/catalog'
import {
	defaultCallUsd,
	hasPricingSupplement,
	SUPPLEMENTED_ENDPOINTS,
	supplementPricing,
	unitPriceQuote,
} from '@celados/pica-fal/pricing'
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildCatalogDbFile, writeCacheState } from '../src/catalog/cache.ts'
import { executeQuery } from '../src/catalog/db.ts'
import { formatPlanReport, type PlanState } from '../src/script/plan-host.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'

const tempDir = mkdtempSync(join(tmpdir(), 'pica-pricing-consistency-'))

afterAll(() => {
	rmSync(tempDir, { recursive: true, force: true })
})

function makeFalModel(args: {
	endpoint: string
	task?: CatalogModel['task']
	unitPrice: number | null
	unit: string | null
	inputSchema: Record<string, unknown>
	staleQuotable?: boolean
}): CatalogModel {
	const fields = extractFields(args.inputSchema, 'params')
	return {
		id: `fal:${args.endpoint}`,
		provider: 'fal',
		name: args.endpoint,
		description: `Test model ${args.endpoint}`,
		task: args.task ?? 'text-to-audio',
		category: args.task ?? 'text-to-audio',
		takes: ['text'],
		makes: ['audio'],
		unitPrice: args.unitPrice,
		unit: args.unit,
		defaultCredits: null,
		quotable: args.staleQuotable ?? false,
		popularityRank: 1,
		releasedAt: null,
		updatedAt: null,
		tags: [],
		family: null,
		kind: 'inference',
		license: null,
		fields,
		examples: [],
		inputSchema: args.inputSchema,
		outputSchema: {
			type: 'object',
			properties: { audio: { type: 'string', format: 'file' } },
		},
	}
}

/** Synthesizes valid quotable input parameters from a model's JSON Schema without calling any API. */
function sampleInputForSchema(
	schema: Record<string, unknown>,
): Record<string, unknown> {
	const props = (schema.properties ?? {}) as Record<
		string,
		Record<string, unknown>
	>
	const out: Record<string, unknown> = {}
	for (const [key, prop] of Object.entries(props)) {
		if (
			key === 'prompt' ||
			key === 'text' ||
			key === 'input' ||
			key === 'script'
		)
			out[key] = 'hello world'
		else if (
			key === 'duration' ||
			key === 'seconds' ||
			key === 'duration_seconds'
		)
			out[key] = 10
		else if (key === 'duration_ms' || key === 'music_length_ms')
			out[key] = 30_000
		else if (key === 'image_size') out[key] = { width: 1024, height: 1024 }
		else if (key === 'width' || key === 'height') out[key] = 1024
		else if (key === 'num_images') out[key] = 1
		else if (prop.default !== undefined && prop.default !== 'auto')
			out[key] = prop.default
	}
	return out
}

describe('pica#50: single source of pricing truth across spec(), models.quotable, and pica plan', () => {
	const models: CatalogModel[] = [
		// Minute-billed with music_length_ms and composition_plan (was quotable=0!)
		makeFalModel({
			endpoint: 'elevenlabs/music/v2.5',
			unitPrice: 0.6,
			unit: 'minutes',
			staleQuotable: false,
			inputSchema: {
				type: 'object',
				properties: {
					prompt: { type: 'string' },
					music_length_ms: {
						anyOf: [
							{ type: 'integer', minimum: 3000, maximum: 600000 },
							{ type: 'null' },
						],
					},
					composition_plan: {
						anyOf: [
							{
								type: 'object',
								properties: {
									chunks: {
										type: 'array',
										items: {
											type: 'object',
											properties: {
												text: { type: 'string' },
												duration_ms: {
													type: 'integer',
													minimum: 3000,
													maximum: 120000,
												},
											},
											required: ['text', 'duration_ms'],
										},
									},
								},
								required: ['chunks'],
							},
							{ type: 'null' },
						],
					},
				},
			},
		}),
		// Minute-billed with duration (seconds)
		makeFalModel({
			endpoint: 'cassetteai/music-generator',
			unitPrice: 0.02,
			unit: 'minutes',
			staleQuotable: false,
			inputSchema: {
				type: 'object',
				required: ['prompt', 'duration'],
				properties: {
					prompt: { type: 'string' },
					duration: { type: 'integer', minimum: 10, maximum: 180 },
				},
			},
		}),
		// Second-billed with duration_seconds
		makeFalModel({
			endpoint: 'elevenlabs/sound-effects/v3',
			unitPrice: 0.002,
			unit: 'seconds',
			staleQuotable: false,
			inputSchema: {
				type: 'object',
				required: ['text'],
				properties: {
					text: { type: 'string' },
					duration_seconds: {
						anyOf: [
							{ type: 'number', minimum: 0.5, maximum: 30 },
							{ type: 'null' },
						],
					},
				},
			},
		}),
		// Minute-billed WITHOUT any duration parameter -> truly unquotable
		makeFalModel({
			endpoint: 'fal-ai/vibevoice',
			unitPrice: 0.04,
			unit: 'minutes',
			staleQuotable: false,
			inputSchema: {
				type: 'object',
				required: ['script'],
				properties: { script: { type: 'string' } },
			},
		}),
		// Opaque units without supplement -> truly unquotable
		makeFalModel({
			endpoint: 'acme/opaque-units',
			unitPrice: 0.05,
			unit: 'units',
			staleQuotable: false,
			inputSchema: {
				type: 'object',
				required: ['prompt'],
				properties: { prompt: { type: 'string' } },
			},
		}),
		// Supplement-priced model whose raw unit is "1 / units"
		makeFalModel({
			endpoint: 'openai/gpt-image-2.6/sunburst/text-to-image',
			task: 'text-to-image',
			unitPrice: 1,
			unit: 'units',
			staleQuotable: true,
			inputSchema: {
				type: 'object',
				required: ['prompt'],
				properties: {
					prompt: { type: 'string' },
					quality: { type: 'string', default: 'high' },
				},
			},
		}),
		// Supplement-priced TTS model whose raw unit is "1 / units" and required prompt has no default
		makeFalModel({
			endpoint: 'google/gemini-3.8-flash-tts',
			task: 'text-to-speech',
			unitPrice: 1,
			unit: 'units',
			staleQuotable: true,
			inputSchema: {
				type: 'object',
				required: ['prompt'],
				properties: { prompt: { type: 'string' } },
			},
		}),
		// Paid character-billed model whose schema has an empty default string -> must NOT become default_usd = 0
		makeFalModel({
			endpoint: 'acme/paid-tts-empty-default',
			task: 'text-to-speech',
			unitPrice: 0.05,
			unit: '1000 characters',
			staleQuotable: true,
			inputSchema: {
				type: 'object',
				required: ['text'],
				properties: { text: { type: 'string', default: '' } },
			},
		}),
		// Explicitly free model (unitPrice === 0) -> default_usd = 0 IS justified
		makeFalModel({
			endpoint: 'acme/free-model',
			task: 'text-to-image',
			unitPrice: 0,
			unit: 'images',
			staleQuotable: true,
			inputSchema: {
				type: 'object',
				required: ['prompt'],
				properties: { prompt: { type: 'string' } },
			},
		}),
	]

	test('quotes minute-billed and duration_seconds models accurately and agrees across spec(), models.quotable, and plan pricing', async () => {
		const cacheDir = mkdtempSync(join(tempDir, 'catalog-'))
		const snapshot: CatalogSnapshot = {
			version: 1,
			generatedAt: '2027-01-01T00:00:00.000Z',
			models,
		}
		const sha = 'c'.repeat(64)
		const dbPath = buildCatalogDbFile(snapshot, sha, cacheDir, BUILTIN_VENDORS)
		writeCacheState(cacheDir, {
			sha256: sha,
			generatedAt: snapshot.generatedAt,
			checkedAt: Date.now(),
			missingCheckedAt: Date.now(),
			backoffUntil: null,
			consecutiveFailures: 0,
			lastError: null,
		})

		const db = new Database(dbPath, { readonly: true })
		const rows = db
			.query(
				'SELECT id, unit_price, unit, default_usd, quotable FROM models ORDER BY id',
			)
			.all() as Array<{
			id: string
			unit_price: number | null
			unit: string | null
			default_usd: number | null
			quotable: number
		}>
		db.close()

		const byId = new Map(rows.map((r) => [r.id, r]))
		expect(byId.get('fal:elevenlabs/music/v2.5')?.quotable).toBe(1)
		expect(byId.get('fal:cassetteai/music-generator')?.quotable).toBe(1)
		expect(byId.get('fal:elevenlabs/sound-effects/v3')?.quotable).toBe(1)
		expect(byId.get('fal:fal-ai/vibevoice')?.quotable).toBe(0)
		expect(byId.get('fal:acme/opaque-units')?.quotable).toBe(0)
		// pica#52: paid character-billed models with missing/empty prompt default must have default_usd = null, never 0
		expect(byId.get('fal:google/gemini-3.8-flash-tts')?.default_usd).toBeNull()
		expect(byId.get('fal:acme/paid-tts-empty-default')?.default_usd).toBeNull()
		// Explicitly free model (unit_price === 0) keeps default_usd = 0
		expect(byId.get('fal:acme/free-model')?.default_usd).toBe(0)

		// pica#52: catalog-wide invariant — no model without explicit free pricing may have default_usd === 0
		for (const row of rows) {
			if (row.default_usd === 0) {
				expect(row.unit_price).toBe(0)
			}
		}
		for (const endpoint of SUPPLEMENTED_ENDPOINTS) {
			const def = defaultCallUsd({
				id: `fal:${endpoint}`,
				unitPrice: 1,
				unit: 'units',
				inputSchema: { type: 'object', properties: {} },
			})
			expect(def, endpoint).not.toBe(0)
		}

		// Verify 30s of elevenlabs/music/v2.5 ($0.6/min) quotes to $0.30 via both music_length_ms and composition_plan
		const musicModel = models[0]!
		const qMs = unitPriceQuote({
			endpoint: 'elevenlabs/music/v2.5',
			price: { unitPrice: 0.6, unit: 'minutes', currency: 'USD', live: true },
			input: { prompt: 'jazz', music_length_ms: 30_000 },
			inputSchema: musicModel.inputSchema ?? undefined,
			now: new Date('2027-01-01T00:00:00Z'),
		})
		expect(qMs?.quote.nanoUsd).toBe(300_000_000)

		const qPlan = unitPriceQuote({
			endpoint: 'elevenlabs/music/v2.5',
			price: { unitPrice: 0.6, unit: 'minutes', currency: 'USD', live: true },
			input: {
				composition_plan: {
					chunks: [
						{ text: 'verse', duration_ms: 15_000 },
						{ text: 'chorus', duration_ms: 15_000 },
					],
				},
			},
			inputSchema: musicModel.inputSchema ?? undefined,
			now: new Date('2027-01-01T00:00:00Z'),
		})
		expect(qPlan?.quote.nanoUsd).toBe(300_000_000)

		// Assert 3-way consistency for every model in the catalog
		const res = await executeQuery(
			'SELECT id, quotable, spec(id) AS decl FROM models ORDER BY id',
			{
				vendors: BUILTIN_VENDORS,
				openLedgerAndFiles: () => {
					throw new Error('should not open ledger')
				},
				addAccounts: async () => {},
				addConfig: async () => {},
				catalog: {
					cacheDir,
					skipBackgroundRefresh: true,
				},
			},
		)

		for (const row of res.rows as Array<{
			id: string
			quotable: number
			decl: string
		}>) {
			const header = row.decl.split('\n')[0] ?? ''
			const model = models.find((m) => m.id === row.id)!
			const endpoint = row.id.slice('fal:'.length)
			const sample = sampleInputForSchema(model.inputSchema ?? {})
			const planQuote = hasPricingSupplement(endpoint)
				? supplementPricing(endpoint, sample)
				: model.unitPrice !== null && model.unit !== null
					? unitPriceQuote({
							endpoint,
							price: {
								unitPrice: model.unitPrice,
								unit: model.unit,
								currency: 'USD',
								live: false,
							},
							input: sample,
							inputSchema: model.inputSchema ?? undefined,
							now: new Date(0),
						})
					: null

			if (row.quotable === 1) {
				expect(header).not.toContain('unquotable')
				expect(header).not.toContain('/ units')
				expect(header).toMatch(/\$/u)
				expect(planQuote).not.toBeNull()
			} else {
				expect(header).toContain('unquotable')
				expect(planQuote).toBeNull()
			}
		}
	})

	test('pica plan budget summary never claims fits perRunUsd or fits perDayUsd when any step is unpriced', () => {
		const fakeState = {
			steps: [
				{
					seq: 1,
					nodeSeq: 1,
					jobId: 'job_1',
					model: 'fal:acme/opaque-units',
					kind: 'known',
					duplicate: false,
					ledgerState: null,
					quote: null,
					quotePending: false,
					priceUnread: false,
					allowedUnpriced: false,
					unpricedReason: 'billed by units ($0.05 / units)',
					dependsOnUpstream: false,
					sources: [],
				},
			],
			stopped: null,
			env: {
				config: {
					budget: { perRunUsd: 5, perDayUsd: 20, allowUnpriced: [] },
				},
				ledger: {
					spentSince: () => 0,
				},
			},
		} as unknown as PlanState

		const report = formatPlanReport(fakeState)
		expect(report).toContain('1 unpriced')
		expect(report).not.toContain('fits perRunUsd')
		expect(report).not.toContain('fits perDayUsd')
	})
})
