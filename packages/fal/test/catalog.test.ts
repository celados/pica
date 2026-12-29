import type { FetchLike } from '@celados/pica-fal/client'

import { collectFalCatalog, falModelToCatalog } from '@celados/pica-fal/catalog'
import { describe, expect, test } from 'bun:test'

import fixtures from './fixtures/openapi-samples.json' with { type: 'json' }

const docs = fixtures as Record<string, Record<string, unknown>>

describe('falModelToCatalog', () => {
	test('extracts provider-neutral catalog model from OpenAPI fixture', () => {
		const model = falModelToCatalog({
			entry: {
				endpointId: 'fal-ai/recraft/vectorize',
				displayName: 'Recraft Vectorize',
				category: 'image-to-image',
				description: 'Convert raster images into clean SVG vectors.',
				tags: ['svg', 'vector'],
				releasedAt: '2026-01-10T00:00:00.000Z',
				updatedAt: '2026-02-01T00:00:00.000Z',
				family: 'recraft',
				kind: 'inference',
				license: 'commercial',
				popularityRank: 12,
			},
			openapi: docs['fal-ai/recraft/vectorize']!,
			price: { unitPrice: 0.01, unit: 'image', currency: 'USD' },
		})

		expect(model).not.toBeNull()
		expect(model).toMatchObject({
			id: 'fal:fal-ai/recraft/vectorize',
			provider: 'fal',
			name: 'Recraft Vectorize',
			task: 'image-to-image',
			takes: ['image'],
			makes: ['image'],
			unitPrice: 0.01,
			unit: 'image',
			quotable: true,
			popularityRank: 12,
		})
		expect(
			model!.fields.find((f) => f.dir === 'params' && f.path === 'image_url'),
		).toMatchObject({
			isFile: true,
			required: true,
		})
		expect(
			model!.fields.find((f) => f.dir === 'response' && f.path === 'image'),
		).toMatchObject({
			isFile: true,
		})
	})

	test('marks supplemented endpoints quotable even when live unit is units', () => {
		const model = falModelToCatalog({
			entry: {
				endpointId: 'bytedance/seedream/v5.5/text-to-image',
				displayName: 'Seedream 5.5',
				category: 'text-to-image',
				description: 'Seedream 5.5 image generator.',
				tags: [],
				releasedAt: null,
				updatedAt: null,
				family: 'seedream',
				kind: 'inference',
				license: 'commercial',
				popularityRank: 5,
			},
			openapi: docs['fal-ai/recraft/vectorize']!,
			price: { unitPrice: 1, unit: 'units', currency: 'USD' },
		})
		expect(model?.quotable).toBe(true)
	})
})

describe('collectFalCatalog', () => {
	test('paginates all pages, handles 429, falls back from failed batches, and reports failed models without leaking secrets', async () => {
		const SECRET = 'super-secret-fal-key'
		let listCalls = 0
		let batchOpenApiHit429 = false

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
				if (!batchOpenApiHit429) {
					batchOpenApiHit429 = true
					return new Response('rate limited', {
						status: 429,
						headers: { 'Retry-After': '0.01' },
					})
				}
				const ids = url.searchParams.getAll('endpoint_id')
				// Omit `acme/broken` from batch so it exercises fallback to single fetchOpenApiDoc.
				return Response.json({
					models: ids
						.filter((id) => id !== 'acme/broken')
						.map((id) => ({
							endpoint_id: id,
							openapi: docs['fal-ai/recraft/vectorize'],
						})),
				})
			}
			if (url.pathname.endsWith('/v1/models')) {
				listCalls += 1
				const cursor = url.searchParams.get('cursor')
				if (!cursor) {
					return Response.json({
						models: [
							{
								endpoint_id: 'zeta/second',
								metadata: {
									display_name: 'Zeta',
									category: 'image-to-image',
									description: 'Zeta model',
									status: 'active',
								},
							},
							{
								endpoint_id: 'acme/broken',
								metadata: {
									display_name: 'Broken',
									category: 'text-to-image',
									status: 'active',
								},
							},
						],
						has_more: true,
						next_cursor: 'page2',
					})
				}
				return Response.json({
					models: [
						{
							endpoint_id: 'alpha/first',
							metadata: {
								display_name: 'Alpha',
								category: 'image-to-image',
								description: 'Alpha model',
								status: 'active',
							},
						},
					],
					has_more: false,
				})
			}
			if (url.pathname.endsWith('/openapi.json')) {
				// Simulate a failure that tries to echo the secret in the error.
				return new Response(`not found for ${SECRET}`, { status: 404 })
			}
			if (url.pathname.endsWith('/v1/models/pricing')) {
				const ids = url.searchParams.getAll('endpoint_id')
				return Response.json({
					prices: ids.map((id) => ({
						endpoint_id: id,
						unit_price: id === 'alpha/first' ? 0.02 : 0.05,
						unit: 'image',
						currency: 'USD',
					})),
				})
			}
			return new Response('unexpected', { status: 500 })
		}

		const result = await collectFalCatalog({
			apiKey: SECRET,
			fetch: mockFetch,
			paceMs: 0,
			concurrency: 2,
			now: () => new Date('2026-12-30T00:00:00.000Z'),
		})

		expect(listCalls).toBe(2)
		expect(result.listed).toBe(3)
		expect(result.pricedCount).toBe(2)
		// Sorted deterministically by id despite reverse list order.
		expect(result.snapshot.models.map((m) => m.id)).toEqual([
			'fal:alpha/first',
			'fal:zeta/second',
		])
		// Preserves 1-based list order in popularityRank.
		expect(result.snapshot.models.map((m) => [m.id, m.popularityRank])).toEqual(
			[
				['fal:alpha/first', 3],
				['fal:zeta/second', 1],
			],
		)
		expect(result.failures).toHaveLength(1)
		expect(result.failures[0]).toMatchObject({
			endpoint: 'acme/broken',
			stage: 'openapi',
		})
		expect(JSON.stringify(result.failures)).not.toContain(SECRET)
	})
})
