import type { CatalogSnapshot } from '@celados/pica-core/catalog'
import type { FetchLike } from '@celados/pica-fal/client'
import type { CallOutcome, McpCall } from '@celados/pica-mcpx/transport'

import { validateSchema } from '@celados/pica-core/schema'
import { renderSpec } from '@celados/pica-core/spec'
import {
	collectFalCatalogIncremental,
	falModelToCatalog,
	parseOpenApiSpec,
} from '@celados/pica-fal/catalog'
import {
	collectHiggsfieldCatalogIncremental,
	parseHiggsfieldModel,
	higgsfieldModelToCatalog,
} from '@celados/pica-higgsfield/catalog'
import { checkedCall } from '@celados/pica-higgsfield/rehearsal'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import falFixtures from '../../fal/test/fixtures/openapi-samples.json' with { type: 'json' }
import hfFixtures from '../../higgsfield/test/fixtures/higgsfield-samples.json' with { type: 'json' }
import hfTools from '../../higgsfield/test/fixtures/higgsfield-tools.json' with { type: 'json' }
import {
	alertFor,
	buildAlertPayload,
	failuresInARow,
	readAlertConfig,
} from '../src/alert.ts'
import {
	checkOverwriteSafety,
	diffCatalogModels,
	packCatalogPackage,
	parseBuildArgs,
	pruneOldPackages,
	publishCatalog,
	publishSeedDirectory,
	readSeedDir,
	unpackCatalogPackage,
} from '../src/build.ts'
import { assertNoAccountData } from '../src/scrub.ts'
import {
	assertCatalogKey,
	MemoryCatalogStore,
	packageKeyFor,
	R2CatalogStore,
} from '../src/store.ts'

const docs = falFixtures as Record<string, Record<string, unknown>>
const hfModels = hfFixtures.models as Record<string, Record<string, unknown>>
const hfEstimates = hfFixtures.estimates as Record<
	string,
	Record<string, unknown>
>

const tempDir = mkdtempSync(join(tmpdir(), 'pica-catalog-builder-'))
afterAll(() => rmSync(tempDir, { recursive: true, force: true }))

describe('OpenAPI and Higgsfield schema parsing', () => {
	test('marks fal native input/output file fields, exceptions, nullable responses, and unknown outputs', () => {
		const seedance = parseOpenApiSpec(
			'bytedance/seedance-2.5/image-to-video',
			docs['bytedance/seedance-2.5/image-to-video']!,
		)!
		expect(seedance.id).toBe('fal:bytedance/seedance-2.5/image-to-video')
		const seedanceRendered = renderSpec(seedance)
		expect(seedanceRendered).toContain('image_url: File | string')
		expect(seedanceRendered).toContain('end_image_url?: File | string')
		expect(seedanceRendered).toContain('video: File')
		expect(seedanceRendered).toContain('draft_id?: string | null')
		expect(seedanceRendered).toContain('last_frame?: File | null')
		expect(seedanceRendered.indexOf('image_url: File | string')).toBeLessThan(
			seedanceRendered.indexOf('prompt?: string'),
		)

		const fashn = parseOpenApiSpec(
			'fal-ai/fashn/tryon/v1.6',
			docs['fal-ai/fashn/tryon/v1.6']!,
		)!
		const fashnRendered = renderSpec(fashn)
		expect(fashnRendered).toContain('model_image: File | string')
		expect(fashnRendered).toContain('garment_image: File | string')

		const lipsync = parseOpenApiSpec(
			'fal-ai/sync-lipsync/v3',
			docs['fal-ai/sync-lipsync/v3']!,
		)!
		const lipsyncRendered = renderSpec(lipsync)
		expect(lipsyncRendered).toContain('bounding_boxes_url?: File | string')
		expect(lipsyncRendered).toContain('face_image?: File | string')

		const ffmpeg = parseOpenApiSpec(
			'fal-ai/ffmpeg-api/compose',
			docs['fal-ai/ffmpeg-api/compose']!,
		)!
		const ffmpegRendered = renderSpec(ffmpeg)
		expect(ffmpegRendered).toContain('url: File | string')
		expect(ffmpegRendered).toContain('video_url: File')
		expect(ffmpegRendered).toContain('thumbnail_url: File')

		const router = parseOpenApiSpec(
			'openrouter/router/openai/v1/chat/completions',
			docs['openrouter/router/openai/v1/chat/completions']!,
		)!
		expect(renderSpec(router)).toContain(
			'type Response = unknown // Response schema not published by provider',
		)
	})

	test('builds Higgsfield native schemas and enforces count/account refusals', () => {
		const img = parseHiggsfieldModel(
			'nano_banana_3',
			hfModels.nano_banana_3!,
		)!.model
		const imgTs = renderSpec(img)
		expect(imgTs).toContain('resolution?: "1k" | "2k" | "4k" | "8k"')
		expect(imgTs).toContain('rawUrl: File')
		expect(imgTs).not.toContain('folder_id')
		expect(imgTs).not.toContain('use_unlim')

		expect(
			parseHiggsfieldModel('auto', { ...hfModels.nano_banana_3, id: 'auto' }),
		).toBeNull()
		expect(parseHiggsfieldModel('../evil', hfModels.nano_banana_3!)).toBeNull()

		const issues = validateSchema(
			img.inputSchema,
			{ prompt: 'a cat', count: 3, folder_id: 'f1', use_unlim: true },
			{ rejectUnknown: true },
		)
		expect(issues).toHaveLength(3)
		expect(issues[0]!.message).toContain('take')
	})
})

describe('assertCatalogKey prefix guard', () => {
	test('allows keys under pica/catalog/ and refuses any key outside the prefix or with traversal', async () => {
		expect(assertCatalogKey('pica/catalog/v1/latest.json')).toBe(
			'pica/catalog/v1/latest.json',
		)
		for (const bad of [
			'pica/catalog/',
			'pica/other/latest.json',
			'other/latest.json',
			'/pica/catalog/v1/latest.json',
			'pica/catalog/../secret.json',
			'pica/catalog/v1//latest.json',
			'pica/catalog\\v1\\latest.json',
		]) {
			expect(() => assertCatalogKey(bad)).toThrow(/pica\/catalog\//u)
		}

		const mem = new MemoryCatalogStore()
		await expect(
			mem.putObject('outside/file.txt', new Uint8Array([1]), {
				contentType: 'text/plain',
				cacheControl: 'no-cache',
			}),
		).rejects.toThrow(/pica\/catalog\//u)
		await expect(mem.deleteObject('outside/file.txt')).rejects.toThrow(
			/pica\/catalog\//u,
		)

		const r2 = new R2CatalogStore({
			endpoint: 'https://r2.invalid',
			bucket: 'celados-static',
			accessKeyId: 'ak',
			secretAccessKey: 'sk',
			fetch: async () => {
				throw new Error('fetch must never be called for invalid keys')
			},
		})
		await expect(r2.deleteObject('other-app/asset.png')).rejects.toThrow(
			/pica\/catalog\//u,
		)
	})
})

describe('R2 conditional writes', () => {
	// R2 as measured on 2026-12-30: JSON is gzipped for any client that accepts
	// it, the ETag of that answer is weak, and `If-Match` compares strongly.
	function fakeR2(compress: (accept: string | null) => boolean): FetchLike {
		const etag = '"bd16ea34"'
		return async (_url, init) => {
			const headers = new Headers(init?.headers)
			if (init?.method === 'PUT') {
				return new Response(null, {
					status: headers.get('if-match') === etag ? 200 : 412,
					headers: { ETag: '"next"' },
				})
			}
			return Response.json(manifest, {
				headers: {
					ETag: compress(headers.get('accept-encoding')) ? `W/${etag}` : etag,
				},
			})
		}
	}
	const { manifestBytes } = packCatalogPackage({
		version: 1,
		generatedAt: '2026-12-30T00:00:00.000Z',
		models: [],
	})
	const manifest: unknown = JSON.parse(new TextDecoder().decode(manifestBytes))
	const storeOn = (fetch: FetchLike) =>
		new R2CatalogStore({
			endpoint: 'https://r2.invalid',
			bucket: 'celados-static',
			accessKeyId: 'ak',
			secretAccessKey: 'sk',
			fetch,
		})

	test('the ETag read from the manifest is accepted by the write that follows', async () => {
		const store = storeOn(fakeR2((accept) => accept !== 'identity'))
		const read = await store.getManifest()
		const put = await store.putManifestConditional(manifestBytes, read!.etag)
		expect(put.ok).toBe(true)
	})

	test('a weak ETag fails the read instead of posing as a lost race', async () => {
		const store = storeOn(fakeR2(() => true))
		await expect(store.getManifest()).rejects.toThrow(/weak ETag/u)
	})
})

describe('assertNoAccountData pre-upload scrub', () => {
	const cleanModel = higgsfieldModelToCatalog({
		modelId: 'nano_banana_3',
		raw: hfModels.nano_banana_3!,
		defaultCredits: 0.75,
	})!

	test('passes clean fal + hf models (including schema refusal rules for folder_id/workspace_id)', () => {
		const snapshot: CatalogSnapshot = {
			version: 1,
			generatedAt: '2026-12-30T00:00:00.000Z',
			models: [cleanModel],
		}
		const packed = packCatalogPackage(snapshot, {
			forbiddenValues: ['huodong.work', 'secret-fal-key'],
		})
		const unpacked = unpackCatalogPackage(packed.zstdBytes, packed.sha256)
		expect(unpacked.models).toHaveLength(1)
		expect(unpacked.models[0]!.inputSchema).toBeTruthy()
	})

	test('refuses account name, quote_ref, unlim, free_gens, workspace_id, and folder_id leaks', () => {
		const base: CatalogSnapshot = {
			version: 1,
			generatedAt: '2026-12-30T00:00:00.000Z',
			models: [cleanModel],
		}

		// Account name leak in description
		const withAcct: CatalogSnapshot = {
			...base,
			models: [{ ...cleanModel, description: 'Built by huodong.work' }],
		}
		expect(() =>
			assertNoAccountData({
				jsonText: JSON.stringify(withAcct),
				snapshot: withAcct,
				forbiddenValues: ['huodong.work'],
			}),
		).toThrow(/account or secret/iu)

		// quote_ref value leak
		const withQuoteRef: CatalogSnapshot = {
			...base,
			models: [
				{
					...cleanModel,
					description: 'quote:abc123456',
				},
			],
		}
		expect(() =>
			assertNoAccountData({
				jsonText: JSON.stringify(withQuoteRef),
				snapshot: withQuoteRef,
			}),
		).toThrow(/quote reference/iu)

		// Forbidden keys on model object
		for (const leak of [
			{ account: 'user@example.com' },
			{ quote_ref: 'q1' },
			{ unlim: { available: true } },
			{ free_gens: [] },
			{ workspace_id: 'ws_123' },
			{ folder_id: 'fld_123' },
		]) {
			const poisoned = {
				...base,
				models: [{ ...cleanModel, ...leak }],
			} as CatalogSnapshot
			expect(() =>
				assertNoAccountData({
					jsonText: JSON.stringify(poisoned),
					snapshot: poisoned,
				}),
			).toThrow(/account\/private data/iu)
		}
	})
})

describe('incremental builder, races, cut-short lists, and pruning', () => {
	function makeFalModel(
		endpoint: string,
		updatedAt: string,
		unitPrice: number | null,
	) {
		return falModelToCatalog({
			entry: {
				endpointId: endpoint,
				displayName: endpoint,
				category: 'image-to-image',
				description: `Model ${endpoint}`,
				tags: ['test'],
				releasedAt: '2026-12-01T00:00:00.000Z',
				updatedAt,
				retiresAt: null,
				replacement: null,
				family: 'acme',
				kind: 'inference',
				license: 'commercial',
				popularityRank: 1,
			},
			openapi: docs['fal-ai/recraft/vectorize']!,
			price:
				unitPrice !== null
					? { unitPrice, unit: 'image', currency: 'USD' }
					: null,
		})!
	}

	test('handles new, changed (updated_at moved), gone, unchanged (skipped schema fetch), and preserves prices on failed price read', async () => {
		const prevStay = makeFalModel('acme/stay', '2026-12-01T00:00:00Z', 0.05)
		const prevChanged = makeFalModel(
			'acme/changed',
			'2026-12-01T00:00:00Z',
			0.03,
		)
		const prevGone = makeFalModel('acme/gone', '2026-12-01T00:00:00Z', 0.02)

		const openapiRequested: string[] = []
		const mockFetch: FetchLike = async (input) => {
			const url = new URL(
				typeof input === 'string'
					? input
					: input instanceof URL
						? input.toString()
						: input.url,
			)
			if (
				url.pathname.endsWith('/v1/models') &&
				url.searchParams.get('expand') === 'openapi-3.0'
			) {
				const ids = url.searchParams.getAll('endpoint_id')
				openapiRequested.push(...ids)
				return Response.json({
					models: ids.map((id) => ({
						endpoint_id: id,
						openapi: docs['fal-ai/recraft/vectorize'],
					})),
				})
			}
			if (url.pathname.endsWith('/v1/models')) {
				return Response.json({
					models: [
						{
							endpoint_id: 'acme/stay',
							metadata: {
								display_name: 'acme/stay',
								category: 'image-to-image',
								description: 'Model acme/stay',
								updated_at: '2026-12-01T00:00:00Z',
								tags: ['test'],
								group: { key: 'acme' },
								kind: 'inference',
								license_type: 'commercial',
								status: 'active',
							},
						},
						{
							endpoint_id: 'acme/changed',
							metadata: {
								display_name: 'acme/changed',
								category: 'image-to-image',
								description: 'Updated description',
								updated_at: '2026-12-30T00:00:00Z',
								tags: ['test'],
								group: { key: 'acme' },
								kind: 'inference',
								license_type: 'commercial',
								status: 'active',
							},
						},
						{
							endpoint_id: 'acme/brand-new',
							metadata: {
								display_name: 'Brand New',
								category: 'image-to-image',
								description: 'New model today',
								updated_at: '2026-12-30T00:00:00Z',
								tags: ['new'],
								group: { key: 'acme' },
								kind: 'inference',
								license_type: 'commercial',
								status: 'active',
							},
						},
					],
					has_more: false,
				})
			}
			if (url.pathname.endsWith('/v1/models/pricing')) {
				// Simulate pricing outage: must NEVER erase known prices!
				return new Response('pricing unavailable', { status: 500 })
			}
			return new Response('not found', { status: 404 })
		}

		const res = await collectFalCatalogIncremental({
			previous: [prevStay, prevChanged, prevGone],
			apiKey: 'fake-key',
			fetch: mockFetch,
			paceMs: 0,
			maxWaitMs: 5,
		})

		expect(res.listComplete).toBe(true)
		// Only `acme/changed` (updated_at moved) and `acme/brand-new` fetched OpenAPI; `acme/stay` skipped!
		expect(openapiRequested.sort()).toEqual(['acme/brand-new', 'acme/changed'])
		// `acme/gone` dropped because list reached last page.
		expect(res.models.map((m) => m.id).sort()).toEqual([
			'fal:acme/brand-new',
			'fal:acme/changed',
			'fal:acme/stay',
		])
		// Previously known prices survived the pricing failure!
		expect(res.models.find((m) => m.id === 'fal:acme/stay')?.unitPrice).toBe(
			0.05,
		)
		expect(res.models.find((m) => m.id === 'fal:acme/changed')?.unitPrice).toBe(
			0.03,
		)
	})

	test('a schema that could not be read again keeps its old date, so the next run reads it', async () => {
		const prev = makeFalModel('acme/changed', '2026-12-01T00:00:00Z', 0.03)
		let broken = true
		const vendor: FetchLike = async (input) => {
			const url = new URL(input instanceof Request ? input.url : input)
			const asked =
				url.searchParams.has('expand') || url.pathname.includes('openapi')
			if (asked)
				return broken
					? new Response('no', { status: 500 })
					: Response.json({
							models: [
								{
									endpoint_id: 'acme/changed',
									openapi: docs['fal-ai/recraft/vectorize'],
								},
							],
						})
			return Response.json({
				models: [
					{
						endpoint_id: 'acme/changed',
						metadata: {
							display_name: 'acme/changed',
							category: 'image-to-image',
							updated_at: '2026-12-30T00:00:00Z',
							status: 'active',
						},
					},
				],
				has_more: false,
			})
		}
		const collect = (previous: CatalogSnapshot['models']) =>
			collectFalCatalogIncremental({
				previous,
				fetch: vendor,
				paceMs: 0,
				maxWaitMs: 5,
			})

		const cut = await collectFalCatalogIncremental({
			previous: [prev, { ...prev, id: 'fal:acme/unseen' }],
			fetch: async () => Response.json({ models: [], has_more: true }),
			paceMs: 0,
		})
		expect(cut.listComplete).toBe(false)
		expect(cut.models).toHaveLength(2)

		const failed = await collect([prev])
		expect(failed.models[0]!.inputSchema).toEqual(prev.inputSchema)
		expect(failed.models[0]!.updatedAt).toBe('2026-12-01T00:00:00Z')
		broken = false
		const read = await collect(failed.models)
		expect(read.fetchedSchemas).toBe(1)
		expect(read.models[0]!.updatedAt).toBe('2026-12-30T00:00:00Z')
	})

	test('takes the announced end of a model, and drops one that is past it or switched off', async () => {
		const listed = (
			endpoint_id: string,
			retires_at: string | null,
			replacement: string | null = null,
		) => ({
			endpoint_id,
			metadata: { updated_at: '2026-12-01T00:00:00Z', status: 'active' },
			retires_at,
			replacement,
		})
		const previous = [
			'acme/ends',
			'acme/ended',
			'acme/stays',
			'fal-ai/sana',
		].map((id) => makeFalModel(id, '2026-12-01T00:00:00Z', 0.05))
		const { models } = await collectFalCatalogIncremental({
			previous,
			paceMs: 0,
			maxWaitMs: 0,
			now: () => new Date('2026-12-30T00:00:00Z'),
			fetch: async () =>
				Response.json({
					models: [
						listed('acme/ends', '2026-12-31T08:00:00Z', 'acme/stays'),
						listed('acme/ended', '2026-12-29T08:00:00Z'),
						listed('acme/stays', null),
						listed('fal-ai/sana', null),
					],
					has_more: false,
				}),
		})
		expect(
			models.map(({ id, retiresAt, replacement }) => [
				id,
				retiresAt,
				replacement,
			]),
		).toEqual([
			['fal:acme/ends', '2026-12-31T08:00:00Z', 'fal:acme/stays'],
			['fal:acme/stays', null, null],
		])
	})

	test('every known price is read once a day, and a rate limit is not answered with more requests', async () => {
		const ids = Array.from(
			{ length: 1300 },
			(_, i) => `acme/m${String(i).padStart(4, '0')}`,
		)
		const one = makeFalModel('acme/m', '2026-12-01T00:00:00Z', 0.05)
		const previous = ids.map((id) => ({ ...one, id: `fal:${id}` }))
		let limited = false
		let asked: string[][] = []
		const vendor: FetchLike = async (input) => {
			const url = new URL(input instanceof Request ? input.url : input)
			if (!url.pathname.endsWith('/pricing'))
				return Response.json({
					models: ids.map((id) => ({
						endpoint_id: id,
						metadata: { updated_at: '2026-12-01T00:00:00Z', status: 'active' },
					})),
					has_more: false,
				})
			const batch = url.searchParams.getAll('endpoint_id')
			asked.push(batch)
			return limited
				? new Response('slow down', { status: 429 })
				: Response.json({
						prices: batch.map((id) => ({
							endpoint_id: id,
							unit_price: 0.07,
							unit: 'image',
							currency: 'USD',
						})),
					})
		}
		const run = (hour: number) =>
			collectFalCatalogIncremental({
				previous,
				apiKey: 'fake-key',
				fetch: vendor,
				paceMs: 0,
				maxWaitMs: 0,
				now: () => new Date(Date.UTC(2026, 11, 30, hour)),
			})

		for (let hour = 0; hour < 24; hour += 1) {
			const before = asked.length
			await run(hour)
			expect(asked.length - before).toBeLessThanOrEqual(2)
		}
		expect(asked.flat().sort()).toEqual(ids)

		limited = true
		asked = []
		const refused = await run(5)
		expect(asked).toHaveLength(1)
		expect(refused.failures).toHaveLength(50)
		expect(refused.models.every((model) => model.unitPrice === 0.05)).toBe(true)
	})

	test('cut-short list drops nothing and publishCatalog refuses to publish partial list', async () => {
		const prev1 = makeFalModel('acme/one', '2026-12-01T00:00:00Z', 0.01)
		const prev2 = makeFalModel('acme/two', '2026-12-01T00:00:00Z', 0.02)

		const cutShortFetch: FetchLike = async (input) => {
			const url = new URL(
				typeof input === 'string'
					? input
					: input instanceof URL
						? input.toString()
						: input.url,
			)
			if (url.pathname.endsWith('/v1/models')) {
				if (!url.searchParams.get('cursor')) {
					return Response.json({
						models: [
							{
								endpoint_id: 'acme/one',
								metadata: {
									display_name: 'acme/one',
									category: 'image-to-image',
									updated_at: '2026-12-01T00:00:00Z',
									status: 'active',
								},
							},
						],
						has_more: true,
						next_cursor: 'page2',
					})
				}
				return new Response('rate limited', { status: 429 })
			}
			return new Response('not found', { status: 404 })
		}

		// Collector keeps `acme/two` when list is cut short.
		const partial = await collectFalCatalogIncremental({
			previous: [prev1, prev2],
			fetch: cutShortFetch,
			paceMs: 0,
			maxWaitMs: 5,
		})
		expect(partial.listComplete).toBe(false)
		expect(partial.models.map((m) => m.id).sort()).toEqual([
			'fal:acme/one',
			'fal:acme/two',
		])

		// Publisher refuses to publish and leaves store intact.
		const store = new MemoryCatalogStore()
		const initial = packCatalogPackage({
			version: 1,
			generatedAt: '2026-12-29T00:00:00.000Z',
			models: [prev1, prev2],
		})
		await store.putObject(packageKeyFor(initial.sha256), initial.zstdBytes, {
			contentType: 'application/zstd',
			cacheControl: 'immutable',
		})
		await store.putManifestConditional(initial.manifestBytes, null)

		await expect(
			publishCatalog({
				vendors: ['fal'],
				store,
				falFetch: cutShortFetch,
				paceMs: 0,
				maxWaitMs: 5,
			}),
		).rejects.toThrow(/last page/iu)
		expect((await store.getManifest())!.manifest.sha256).toBe(initial.sha256)
	})

	test('Higgsfield incremental collector reuses inline list schemas and skips estimate for unchanged models', async () => {
		const prevNano = higgsfieldModelToCatalog({
			modelId: 'nano_banana_3',
			raw: hfModels.nano_banana_3!,
			defaultCredits: 0.75,
		})!

		const calledTools: string[] = []
		const mockCall: McpCall = async (tool, input): Promise<CallOutcome> => {
			calledTools.push(
				`${tool}:${String(input.action ?? (input.params as Record<string, unknown> | undefined)?.model ?? '')}`,
			)
			if (tool === 'models_explore' && input.action === 'list') {
				if (input.type === 'image') {
					return {
						kind: 'ok',
						value: {
							items: [hfModels.nano_banana_3!],
							has_more: false,
						},
					}
				}
				if (input.type === 'video') {
					return {
						kind: 'ok',
						value: {
							items: [hfModels.seedance_2_6!],
							has_more: false,
						},
					}
				}
				return { kind: 'ok', value: { items: [], has_more: false } }
			}
			if (tool === 'estimate_video_cost') {
				return { kind: 'ok', value: hfEstimates.seedance_2_6! }
			}
			return { kind: 'tool_error', message: `unexpected ${tool}` }
		}

		const res = await collectHiggsfieldCatalogIncremental({
			previous: [prevNano],
			call: checkedCall(hfTools, mockCall),
			paceMs: 0,
			// Slot 1 (06:00 UTC) so unchanged index 0 (`nano_banana_3`) is not due this run.
			now: () => new Date('2026-12-30T06:00:00Z'),
		})

		expect(res.listComplete).toBe(true)
		expect(res.models.map((m) => m.id).sort()).toEqual([
			'hf:nano_banana_3',
			'hf:seedance_2_6',
		])
		// Zero `get` calls; estimate called ONLY for the new video model, NOT unchanged `nano_banana_3`!
		expect(calledTools.some((t) => t.startsWith('models_explore:get'))).toBe(
			false,
		)
		expect(calledTools.filter((t) => t.startsWith('estimate_'))).toEqual([
			'estimate_video_cost:seedance_2_6',
		])
		expect(
			res.models.find((m) => m.id === 'hf:nano_banana_3')?.defaultCredits,
		).toBe(0.75)
		expect(
			res.models.find((m) => m.id === 'hf:seedance_2_6')?.defaultCredits,
		).toBe(35)
	})

	test('Higgsfield re-estimates unchanged models on a daily rhythm (1/4 per 6h run) and preserves credits on error', async () => {
		const rawIds = [
			'model_a',
			'model_b',
			'model_c',
			'model_d',
			'model_e',
			'model_f',
			'model_g',
			'model_h',
		]
		const rawItems = rawIds.map((id) => ({
			...hfModels.nano_banana_3!,
			id,
			name: id,
		}))
		const previous = rawItems.map((raw) =>
			higgsfieldModelToCatalog({
				modelId: raw.id,
				raw,
				defaultCredits: 1,
			})!,
		)

		let failEstimates = false
		const estimatedPerRun: string[][] = []
		let currentEstimated: string[] = []
		const mockCall: McpCall = async (tool, input): Promise<CallOutcome> => {
			if (tool === 'models_explore' && input.action === 'list') {
				if (input.type === 'image') {
					return { kind: 'ok', value: { items: rawItems, has_more: false } }
				}
				return { kind: 'ok', value: { items: [], has_more: false } }
			}
			if (tool === 'estimate_image_cost') {
				const model = String(
					(input.params as Record<string, unknown> | undefined)?.model ?? '',
				)
				currentEstimated.push(model)
				if (failEstimates) {
					return { kind: 'uncertain', message: 'temporary estimate outage' }
				}
				// Simulate a price move without any schema change.
				return { kind: 'ok', value: { cost: { credits_exact: 2.5 } } }
			}
			return { kind: 'tool_error', message: `unexpected ${tool}` }
		}

		// Across the four 6-hour slots (00, 06, 12, 18 UTC), every unchanged model
		// is re-estimated exactly once and picks up the new credit price.
		let rolling = previous
		for (const hour of [0, 6, 12, 18]) {
			currentEstimated = []
			const res = await collectHiggsfieldCatalogIncremental({
				previous: rolling,
				call: checkedCall(hfTools, mockCall),
				paceMs: 0,
				now: () => new Date(Date.UTC(2026, 11, 30, hour)),
			})
			expect(currentEstimated).toHaveLength(2)
			estimatedPerRun.push([...currentEstimated])
			rolling = res.models
		}
		expect(estimatedPerRun.flat().sort()).toEqual(rawIds)
		expect(rolling.every((m) => m.defaultCredits === 2.5)).toBe(true)

		// Failed estimates never erase previously known defaultCredits.
		failEstimates = true
		currentEstimated = []
		const failedRun = await collectHiggsfieldCatalogIncremental({
			previous: rolling,
			call: checkedCall(hfTools, mockCall),
			paceMs: 0,
			reestimateAll: true,
			now: () => new Date(Date.UTC(2026, 11, 30, 0)),
		})
		expect(currentEstimated.sort()).toEqual(rawIds)
		expect(failedRun.failures).toHaveLength(rawIds.length)
		expect(failedRun.models.every((m) => m.defaultCredits === 2.5)).toBe(true)
	})

	test('publishes nothing when only generatedAt changes, and recovers from lost ETag race without dropping either vendor', async () => {
		const falOld = makeFalModel('acme/one', '2026-12-01T00:00:00Z', 0.01)
		const hfOld = higgsfieldModelToCatalog({
			modelId: 'nano_banana_3',
			raw: hfModels.nano_banana_3!,
			defaultCredits: 0.75,
		})!
		const hfNew = higgsfieldModelToCatalog({
			modelId: 'seedance_2_6',
			raw: hfModels.seedance_2_6!,
			defaultCredits: 35,
		})!

		const store = new MemoryCatalogStore()
		const seed = packCatalogPackage({
			version: 1,
			generatedAt: '2026-12-29T00:00:00.000Z',
			models: [falOld, hfOld],
		})
		await store.putObject(packageKeyFor(seed.sha256), seed.zstdBytes, {
			contentType: 'application/zstd',
			cacheControl: 'immutable',
		})
		await store.putManifestConditional(seed.manifestBytes, null)

		// 1. Identical models with newer generatedAt -> no-op, no upload!
		const unchangedFetch: FetchLike = async (input) => {
			const url = new URL(
				typeof input === 'string'
					? input
					: input instanceof URL
						? input.toString()
						: input.url,
			)
			if (url.pathname.endsWith('/v1/models')) {
				return Response.json({
					models: [
						{
							endpoint_id: 'acme/one',
							metadata: {
								display_name: 'acme/one',
								category: 'image-to-image',
								description: 'Model acme/one',
								date: '2026-12-01T00:00:00.000Z',
								updated_at: '2026-12-01T00:00:00Z',
								tags: ['test'],
								group: { key: 'acme' },
								kind: 'inference',
								license_type: 'commercial',
								status: 'active',
							},
						},
					],
					has_more: false,
				})
			}
			return new Response('not found', { status: 404 })
		}
		const noop = await publishCatalog({
			vendors: ['fal'],
			store,
			falFetch: unchangedFetch,
			paceMs: 0,
			now: () => new Date('2026-12-30T05:00:00.000Z'),
		})
		expect(noop.changed).toBe(false)
		expect(noop.published).toBe(false)
		expect((await store.getManifest())!.manifest.sha256).toBe(seed.sha256)

		// 2. Concurrent hf publish lands right before fal's conditional manifest PUT!
		let racedOnce = false
		store.onBeforeManifestPut = () => {
			if (racedOnce) return
			racedOnce = true
			// Simulate concurrent hf publisher winning the manifest ETag.
			const concurrent = packCatalogPackage({
				version: 1,
				generatedAt: '2026-12-30T05:01:00.000Z',
				models: [falOld, hfOld, hfNew],
			})
			void store.putObject(
				packageKeyFor(concurrent.sha256),
				concurrent.zstdBytes,
				{ contentType: 'application/zstd', cacheControl: 'immutable' },
			)
			// Directly replace manifest with new ETag to simulate winner.
			store.objects.set('pica/catalog/v1/latest.json', {
				bytes: concurrent.manifestBytes,
				contentType: 'application/json; charset=utf-8',
				cacheControl: 'no-cache',
				etag: '"concurrent-winner-etag"',
				lastModified: Date.now(),
			})
		}

		const updatedFalFetch: FetchLike = async (input) => {
			const url = new URL(
				typeof input === 'string'
					? input
					: input instanceof URL
						? input.toString()
						: input.url,
			)
			if (
				url.pathname.endsWith('/v1/models') &&
				url.searchParams.get('expand') === 'openapi-3.0'
			) {
				const ids = url.searchParams.getAll('endpoint_id')
				return Response.json({
					models: ids.map((id) => ({
						endpoint_id: id,
						openapi: docs['fal-ai/recraft/vectorize'],
					})),
				})
			}
			if (url.pathname.endsWith('/v1/models')) {
				return Response.json({
					models: [
						{
							endpoint_id: 'acme/one',
							metadata: {
								display_name: 'acme/one',
								category: 'image-to-image',
								description: 'Model acme/one',
								date: '2026-12-01T00:00:00.000Z',
								updated_at: '2026-12-01T00:00:00Z',
								tags: ['test'],
								group: { key: 'acme' },
								kind: 'inference',
								license_type: 'commercial',
								status: 'active',
							},
						},
						{
							endpoint_id: 'acme/two',
							metadata: {
								display_name: 'acme/two',
								category: 'image-to-image',
								description: 'Model acme/two',
								updated_at: '2026-12-30T00:00:00Z',
								status: 'active',
							},
						},
					],
					has_more: false,
				})
			}
			return new Response('not found', { status: 404 })
		}

		const won = await publishCatalog({
			vendors: ['fal'],
			store,
			falFetch: updatedFalFetch,
			paceMs: 0,
			now: () => new Date('2026-12-30T05:02:00.000Z'),
		})
		expect(won.published).toBe(true)
		expect(won.attempts).toBe(2)

		// Final published package preserves BOTH the new fal model AND the concurrent hf model!
		const finalHead = (await store.getManifest())!
		expect(finalHead.manifest.models).toEqual({ fal: 2, hf: 2 })
		const finalPkg = unpackCatalogPackage(
			(await store.getObject(packageKeyFor(finalHead.manifest.sha256)))!,
			finalHead.manifest.sha256,
		)
		expect(finalPkg.models.map((m) => m.id)).toEqual([
			'fal:acme/one',
			'fal:acme/two',
			'hf:nano_banana_3',
			'hf:seedance_2_6',
		])
	})

	test('pruneOldPackages keeps newest 30 and never deletes the active package even if older', async () => {
		const store = new MemoryCatalogStore()
		const keys: string[] = []
		for (let i = 0; i < 35; i += 1) {
			const sha = i.toString(16).padStart(64, '0')
			const key = packageKeyFor(sha)
			keys.push(key)
			await store.putObject(key, new Uint8Array([i]), {
				contentType: 'application/zstd',
				cacheControl: 'immutable',
			})
		}
		// Make the very oldest package (index 0) the active one in latest.json.
		const activeKey = keys[0]!
		const deleted = await pruneOldPackages(store, activeKey, { keep: 30 })
		expect(deleted).toHaveLength(5)
		expect(deleted).not.toContain(activeKey)
		expect(await store.getObject(activeKey)).not.toBeNull()
		expect((await store.listPackages()).length).toBe(30)
	})

	test('dry-run with --out and publishSeedDirectory round-trip cleanly', async () => {
		const outDir = join(tempDir, 'seed-out')
		const falOne = makeFalModel('acme/one', '2026-12-01T00:00:00Z', 0.01)
		const mockFetch: FetchLike = async (input) => {
			const url = new URL(
				typeof input === 'string'
					? input
					: input instanceof URL
						? input.toString()
						: input.url,
			)
			if (
				url.pathname.endsWith('/v1/models') &&
				url.searchParams.get('expand') === 'openapi-3.0'
			) {
				return Response.json({
					models: [
						{
							endpoint_id: 'acme/one',
							openapi: docs['fal-ai/recraft/vectorize'],
						},
					],
				})
			}
			if (url.pathname.endsWith('/v1/models')) {
				return Response.json({
					models: [
						{
							endpoint_id: 'acme/one',
							metadata: {
								display_name: 'acme/one',
								category: 'image-to-image',
								updated_at: '2026-12-01T00:00:00Z',
								status: 'active',
							},
						},
					],
					has_more: false,
				})
			}
			return new Response('not found', { status: 404 })
		}

		const dry = await publishCatalog({
			vendors: ['fal'],
			store: null,
			initialSnapshot: {
				version: 1,
				generatedAt: '2026-12-28T00:00:00.000Z',
				models: [falOne],
			},
			falFetch: mockFetch,
			dryRun: true,
			outDir,
			paceMs: 0,
		})
		expect(dry.published).toBe(false)
		expect(readSeedDir(outDir)?.snapshot.models).toHaveLength(1)

		const store = new MemoryCatalogStore()
		const pub = await publishSeedDirectory({ dir: outDir, store })
		expect(pub.models).toEqual({ fal: 1, hf: 0 })
		expect((await store.getManifest())!.manifest.sha256).toBe(pub.sha256)
	})

	test('parseBuildArgs, diffCatalogModels, and checkOverwriteSafety cover edge cases', () => {
		expect(parseBuildArgs(['--only', 'fal', '--dry-run'])).toEqual({
			vendors: ['fal'],
			dryRun: true,
			force: false,
			reestimateAll: false,
			hfLogin: false,
			hfRefresh: false,
		})
		expect(
			parseBuildArgs(['--only', 'hf', '--dry-run', '--reestimate-all']),
		).toMatchObject({
			vendors: ['hf'],
			dryRun: true,
			reestimateAll: true,
		})
		expect(parseBuildArgs(['--hf-login'])).toMatchObject({ hfLogin: true })
		expect(parseBuildArgs(['--hf-refresh'])).toMatchObject({ hfRefresh: true })
		expect(parseBuildArgs(['--publish-dir=/tmp/seed'])).toMatchObject({
			publishDir: '/tmp/seed',
		})
		expect(() => parseBuildArgs(['--only', 'bogus'])).toThrow(
			/Unknown vendor/iu,
		)

		const m1 = makeFalModel('acme/a', '2026-12-01T00:00:00Z', 0.01)
		const diffSame = diffCatalogModels(
			{ version: 1, generatedAt: '2026-12-01T00:00:00Z', models: [m1] },
			{ version: 1, generatedAt: '2026-12-30T00:00:00Z', models: [m1] },
		)
		expect(diffSame.hasChanges).toBe(false)
		const at = (rank: number, unitPrice: number) => ({
			version: 1 as const,
			generatedAt: '2026-12-30T00:00:00Z',
			models: [{ ...m1, popularityRank: rank, unitPrice }],
		})
		expect(diffCatalogModels(at(1, 0.01), at(9, 0.01)).hasChanges).toBe(false)
		expect(diffCatalogModels(at(1, 0.01), at(9, 0.02)).changed).toEqual([m1.id])

		expect(
			checkOverwriteSafety({
				vendor: 'fal',
				listed: 10,
				parsed: 0,
				priced: 0,
				schemaFailures: 10,
				previous: null,
			}).ok,
		).toBe(false)
	})
})

describe('alerts of the hourly run', () => {
	test('counts failures up to the last good run and skips cancelled ones', () => {
		expect(
			failuresInARow([
				'failure',
				'cancelled',
				'timed_out',
				'success',
				'failure',
			]),
		).toBe(2)
		expect(failuresInARow([])).toBe(0)
	})

	test('speaks at the third failure, then once in 24 runs, and once when it is over', () => {
		const failing = (failedBefore: number, runNumber: number) =>
			alertFor({ ok: false, failedBefore, runNumber })
		expect([0, 1, 2, 3].map((n) => failing(n, 25))).toEqual([
			null,
			null,
			'failing',
			null,
		])
		// GitHub lists 100 runs a page: a count that stands still must not end it.
		const week = Array.from({ length: 168 }, (_, i) => failing(99, 1000 + i))
		expect(week.filter(Boolean)).toHaveLength(7)
		expect(alertFor({ ok: true, failedBefore: 2, runNumber: 1 })).toBeNull()
		expect(alertFor({ ok: true, failedBefore: 3, runNumber: 1 })).toBe(
			'recovered',
		)
	})

	test('supports separate alert series for fal and Higgsfield with independent keys, workflows, cadence, and next hint', () => {
		const falCfg = readAlertConfig({})
		expect(falCfg).toEqual({
			workflow: 'catalog.yml',
			key: 'pica-catalog',
			label: 'Pica model catalog',
			alertAfter: 3,
			remindEveryRuns: 24,
		})

		const hfCfg = readAlertConfig({
			ALERT_WORKFLOW: 'catalog-hf.yml',
			ALERT_KEY: 'pica-catalog-hf',
			ALERT_LABEL: 'Pica Higgsfield catalog',
			ALERT_AFTER_RUNS: '1',
			ALERT_REMIND_EVERY_RUNS: '4',
			ALERT_NEXT: 'bun run packages/catalog/src/main.ts --hf-login',
		})
		expect(hfCfg).toEqual({
			workflow: 'catalog-hf.yml',
			key: 'pica-catalog-hf',
			label: 'Pica Higgsfield catalog',
			alertAfter: 1,
			remindEveryRuns: 4,
			next: 'bun run packages/catalog/src/main.ts --hf-login',
		})

		// A changed tool stops every user: it is told at once, and when it is over.
		const { alertAfter } = hfCfg
		const first = { failedBefore: 0, runNumber: 1, alertAfter }
		expect(alertFor({ ok: false, ...first })).toBe('failing')
		expect(alertFor({ ok: true, ...first, failedBefore: 1 })).toBe('recovered')

		// Every 4 runs (daily on 6h schedule) reminds once a day across a week (28 runs).
		const hfWeek = Array.from({ length: 28 }, (_, i) =>
			alertFor({
				ok: false,
				failedBefore: 99,
				runNumber: 100 + i,
				remindEveryRuns: hfCfg.remindEveryRuns,
			}),
		)
		expect(hfWeek.filter(Boolean)).toHaveLength(7)

		const hfFailPayload = buildAlertPayload({
			config: hfCfg,
			alert: 'failing',
			failedBefore: 2,
			runId: '42',
			runAttempt: '1',
			runUrl: 'https://github.com/celados/pica/actions/runs/42',
		})
		expect(hfFailPayload).toMatchObject({
			kind: 'pica.catalog_stale',
			key: 'pica-catalog-hf',
			title: 'Pica Higgsfield catalog: 3 failed runs in a row',
			facts: { run_id: '42', workflow: 'catalog-hf.yml' },
			next: 'bun run packages/catalog/src/main.ts --hf-login',
		})
		expect(hfFailPayload.resolved).toBeUndefined()

		const hfRecoveredPayload = buildAlertPayload({
			config: hfCfg,
			alert: 'recovered',
			failedBefore: 3,
			runId: '43',
			runAttempt: '1',
			runUrl: 'https://github.com/celados/pica/actions/runs/43',
		})
		expect(hfRecoveredPayload).toMatchObject({
			kind: 'pica.catalog_stale',
			key: 'pica-catalog-hf',
			resolved: true,
		})
		expect(hfRecoveredPayload.next).toBeUndefined()

		const falFailPayload = buildAlertPayload({
			config: falCfg,
			alert: 'failing',
			failedBefore: 2,
			runId: '99',
			runAttempt: '1',
			runUrl: 'https://github.com/celados/pica/actions/runs/99',
		})
		expect(falFailPayload.key).toBe('pica-catalog')
		expect(falFailPayload.next).toBeUndefined()
	})
})
