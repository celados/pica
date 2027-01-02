// fal + published static catalog as the CLI sees them: R2 catalog package,
// live prices, uploads, a queue that charges once per request it receives,
// its request list, and the files it serves.
import type { CatalogModel, CatalogSnapshot } from '@celados/pica-core/catalog'

import { falModelToCatalog } from '@celados/pica-fal/catalog'
import { higgsfieldModelToCatalog } from '@celados/pica-higgsfield/catalog'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { FakeS3 } from './fake-s3.ts'

const PIXEL = readFileSync(join(import.meta.dir, 'pixel.png'))

const fileObj = {
	type: 'object',
	required: ['url'],
	properties: {
		url: { type: 'string' },
		content_type: { type: 'string' },
	},
}

const specOf = (
	endpoint: string,
	input: Record<string, unknown>,
	required: string[],
	output?: Record<string, unknown> | null,
) => ({
	paths: {
		[`/${endpoint}`]: {
			post: {
				requestBody: {
					content: {
						'application/json': {
							schema: { type: 'object', properties: input, required },
						},
					},
				},
			},
		},
		...(output === null
			? {}
			: {
					[`/${endpoint}/requests/{request_id}`]: {
						get: {
							responses: {
								200: {
									content: {
										'application/json': {
											schema: output ?? {
												type: 'object',
												properties: {
													images: { type: 'array', items: fileObj },
												},
											},
										},
									},
								},
							},
						},
					},
				}),
	},
})

const prompt = { type: 'string' }
const SPECS: Record<string, unknown> = {
	'acme/draw': specOf('acme/draw', { prompt }, ['prompt']),
	'acme/edit': specOf('acme/edit', { prompt, image_url: { type: 'string' } }, [
		'prompt',
		'image_url',
	]),
	'acme/draw-exact': specOf(
		'acme/draw-exact',
		{ prompt, num_images: { type: 'integer', default: 1 } },
		['prompt'],
		{
			type: 'object',
			properties: {
				images: { type: 'array', items: fileObj },
				seed: { type: 'integer' },
				description: { anyOf: [{ type: 'string' }, { type: 'null' }] },
			},
		},
	),
	'acme/video': specOf(
		'acme/video',
		{
			prompt,
			image_url: { type: 'string' },
			duration: { type: 'integer', default: 5 },
		},
		['prompt', 'image_url'],
		{
			type: 'object',
			properties: {
				video: fileObj,
				seed: { type: 'integer' },
			},
		},
	),
	'acme/layers': specOf(
		'acme/layers',
		{ prompt, max_images: { type: 'integer', default: 6 } },
		['prompt'],
		{
			type: 'object',
			properties: {
				images: { type: 'array', items: fileObj },
			},
		},
	),
	'acme/unpriced': specOf('acme/unpriced', { prompt }, ['prompt']),
	'acme/noprice': specOf('acme/noprice', { prompt }, ['prompt']),
	'acme/sized': specOf('acme/sized', { prompt, image_size: {} }, ['prompt']),
	'acme/opaque': specOf('acme/opaque', { prompt }, ['prompt'], null),
	'alibaba/happy-wan/edit-video': specOf(
		'alibaba/happy-wan/edit-video',
		{
			prompt,
			video_url: { type: 'string' },
			resolution: { type: 'string', default: '1080p' },
		},
		['prompt', 'video_url'],
		{
			type: 'object',
			properties: { video: fileObj },
		},
	),
}

const PRICES: Record<string, { unit_price: number; unit: string } | null> = {
	'acme/video': { unit_price: 0.05, unit: 'videos' },
	'acme/unpriced': { unit_price: 0.05, unit: 'units' },
	'acme/noprice': null,
	'acme/sized': { unit_price: 0.01, unit: 'megapixels' },
}

function buildFakeCatalogPackage(): {
	sha256: string
	zstdBytes: Uint8Array
	manifestJson: string
} {
	const models: CatalogModel[] = []
	let rank = 1
	for (const [endpoint, doc] of Object.entries(SPECS)) {
		const custom = Object.hasOwn(PRICES, endpoint)
			? PRICES[endpoint]
			: { unit_price: 0.01, unit: 'images' }
		const built = falModelToCatalog({
			entry: {
				endpointId: endpoint,
				displayName: endpoint,
				category: endpoint.includes('video')
					? 'image-to-video'
					: 'text-to-image',
				description: `Fake fal model ${endpoint}`,
				tags: ['fake'],
				releasedAt: '2026-12-01T00:00:00.000Z',
				updatedAt: '2026-12-20T00:00:00.000Z',
				retiresAt: null,
				replacement: null,
				family: 'acme',
				kind: 'inference',
				license: 'commercial',
				popularityRank: rank++,
			},
			openapi: doc as Record<string, unknown>,
			price: custom
				? {
						unitPrice: custom.unit_price,
						unit: custom.unit,
						currency: 'USD',
					}
				: null,
		})
		if (built) models.push(built)
	}
	for (const [modelId, medias] of Object.entries({
		draw: [],
		trace: [{ roles: ['image'], required: 'required' }],
	})) {
		const built = higgsfieldModelToCatalog({
			modelId,
			raw: {
				id: modelId,
				name: modelId,
				output_type: 'image',
				parameters: [],
				medias,
				aspect_ratios: ['1:1'],
			},
			defaultCredits: 0.5,
		})
		if (built) models.push(built)
	}

	const snapshot: CatalogSnapshot = {
		version: 1,
		generatedAt: '2026-12-30T00:00:00.000Z',
		models,
	}
	const zstdBytes = new Uint8Array(
		Bun.zstdCompressSync(new TextEncoder().encode(JSON.stringify(snapshot))),
	)
	const sha256 = createHash('sha256').update(zstdBytes).digest('hex')
	const manifestJson = JSON.stringify({
		format: 1,
		sha256,
		size: zstdBytes.byteLength,
		generatedAt: snapshot.generatedAt,
		url: `https://static.celados.com/pica/catalog/v1/${sha256}.json.zst`,
		models: {
			fal: models.filter((m) => m.provider === 'fal').length,
			hf: models.filter((m) => m.provider === 'hf').length,
		},
	})
	return { sha256, zstdBytes, manifestJson }
}

const FAKE_CATALOG = buildFakeCatalogPackage()

const given = (answer: Response | 'cut') =>
	answer === 'cut'
		? new Response(
				new ReadableStream({
					start: (controller) => controller.error(new Error('cut')),
				}),
			)
		: answer

type Sent = {
	id: string
	endpoint: string
	input: Record<string, unknown>
	at: string
}

export class FakeFal {
	/** Every request that was received, and so charged. */
	readonly sent: Sent[] = []
	/** Paid requests that met the fault. */
	faulted = 0
	/** While set, a request stays in the queue. */
	working = false
	/** While set, a request arrives but its answer does not. */
	mute = false
	/** While set, a request is taken and this comes back for a receipt. */
	garble: (() => Response | 'cut') | null = null
	/** Keys of accounts without money. */
	readonly broke = new Set<string>()
	/** Keys refused by fal's pricing/auth APIs. */
	readonly invalidKeys = new Set<string>()
	/** When true, result downloads from fal CDN return 404 (expired). */
	filesGone = false
	/** Optional delay before returning the submit receipt (ms). */
	submitDelayMs = 0
	/** One service that misbehaves: `<METHOD> <host>/<path>` it applies to. */
	fault: {
		at: RegExp
		answer: (request: string) => Response | 'cut'
	} | null = null
	/** Optional in-process S3/R2 fake for `*.r2.cloudflarestorage.com` hosts. */
	s3: FakeS3 | null = null
	readonly #server = Bun.serve({
		// Only here: on every interface, another program may hold this port on loopback.
		hostname: '127.0.0.1',
		port: 0,
		idleTimeout: 0,
		fetch: async (request) => await this.#answer(request),
	})
	#onSent: (() => void)[] = []
	#uploads = 0

	get url() {
		return `http://127.0.0.1:${this.#server.port}`
	}

	get uploads() {
		return this.#uploads
	}

	stop() {
		void this.#server.stop(true)
	}

	/** Resolves once this many requests were received. */
	async received(count: number) {
		while (this.sent.length < count)
			await new Promise<void>((resolve) => this.#onSent.push(resolve))
	}

	async #answer(request: Request): Promise<Response> {
		const url = new URL(request.url)
		const asked = `${request.method} ${url.pathname.slice(1)}`
		if (this.fault?.at.test(asked)) {
			// It arrived all the same.
			if (request.method === 'POST' && url.pathname.includes('/queue.fal.run/'))
				this.faulted += 1
			return given(this.fault.answer(asked))
		}
		const [, host, ...rest] = url.pathname.split('/')
		const path = rest.join('/')
		const endpoint = url.searchParams.get('endpoint_id') ?? ''
		switch (host) {
			case 'static.celados.com':
				if (path === 'pica/catalog/v1/latest.json') {
					return new Response(FAKE_CATALOG.manifestJson, {
						headers: {
							'content-type': 'application/json',
							'cache-control': 'no-cache',
						},
					})
				}
				if (path === `pica/catalog/v1/${FAKE_CATALOG.sha256}.json.zst`) {
					return new Response(FAKE_CATALOG.zstdBytes.slice(), {
						headers: { 'content-type': 'application/zstd' },
					})
				}
				return new Response('not found', { status: 404 })
			case 'fal.ai':
				return SPECS[endpoint]
					? Response.json(SPECS[endpoint])
					: new Response('', { status: 404 })
			case 'api.fal.ai':
				if (path.endsWith('/pricing')) {
					const key = request.headers.get('authorization')?.slice('Key '.length)
					if (key !== undefined && this.invalidKeys.has(key))
						return Response.json({ detail: 'Invalid API key' }, { status: 401 })
					const custom = Object.hasOwn(PRICES, endpoint)
						? PRICES[endpoint]
						: { unit_price: 0.01, unit: 'images' }
					return Response.json({
						prices: custom
							? [
									{
										endpoint_id: endpoint,
										unit_price: custom.unit_price,
										unit: custom.unit,
										currency: 'USD',
									},
								]
							: [],
					})
				}
				if (path.endsWith('/by-endpoint'))
					return Response.json({
						items: this.sent
							.filter((each) => each.endpoint === endpoint)
							.map((each) => ({
								request_id: each.id,
								sent_at: each.at,
								json_input: each.input,
							})),
						has_more: false,
					})
				return Response.json({ models: [] })
			case 'rest.fal.ai': {
				if (path === 'billing/user_balance') {
					const key = request.headers
						.get('authorization')
						?.replace(/^Key /u, '')
					return key !== undefined && this.invalidKeys.has(key)
						? Response.json({ detail: 'No user found' }, { status: 401 })
						: Response.json(9.75)
				}
				const name = `up_${++this.#uploads}.png`
				return Response.json({
					upload_url: `https://v3.fal.media/put/${name}`,
					file_url: `https://v3.fal.media/${name}`,
				})
			}
			case 'v3.fal.media':
				if (request.method === 'PUT') return new Response('')
				if (this.filesGone) return new Response('gone', { status: 404 })
				return new Response(PIXEL, { headers: { 'content-type': 'image/png' } })
			case 'queue.fal.run':
				return await this.#queue(request, path)
			default:
				if (this.s3 && host?.endsWith('.r2.cloudflarestorage.com')) {
					return await this.s3.handle(request, host, `/${path}`)
				}
				return new Response(`Unexpected host ${host}`, { status: 500 })
		}
	}

	async #queue(request: Request, path: string): Promise<Response> {
		if (request.method === 'POST') {
			const input = (await request.json()) as Record<string, unknown>
			const key = request.headers.get('authorization')?.slice('Key '.length)
			if (key !== undefined && this.broke.has(key))
				return Response.json({ detail: 'Exhausted balance' }, { status: 403 })
			if (input.prompt === 'refuse me')
				return Response.json({ detail: 'not this prompt' }, { status: 422 })
			if (input.prompt === 'too late')
				return Response.json(
					{
						detail: 'This endpoint is deprecated and no longer available.',
					},
					{ status: 404 },
				)
			const id = `req_${this.sent.length + 1}`
			this.sent.push({
				id,
				endpoint: path,
				input,
				at: new Date().toISOString(),
			})
			for (const go of this.#onSent.splice(0)) go()
			if (this.garble) return given(this.garble())
			if (this.mute) return await new Promise<Response>(() => {})
			if (this.submitDelayMs > 0) await Bun.sleep(this.submitDelayMs)
			const at = `https://queue.fal.run/${path}/requests/${id}`
			return Response.json({
				request_id: id,
				status_url: `${at}/status`,
				response_url: at,
			})
		}
		if (path.endsWith('/status'))
			return Response.json({
				status: this.working ? 'IN_PROGRESS' : 'COMPLETED',
			})
		const id = path.split('/').at(-1)
		if (path.startsWith('acme/video/')) {
			return Response.json({
				video: {
					url: `https://v3.fal.media/${id}.png`,
					content_type: 'image/png',
				},
				seed: 42,
			})
		}
		const sent = this.sent.find((each) => each.id === id)
		const count =
			typeof sent?.input.num_images === 'number' && sent.input.num_images > 0
				? sent.input.num_images
				: 1
		return Response.json({
			images: Array.from({ length: count }, (_, index) => ({
				url: `https://v3.fal.media/${id}-${index}.png`,
				content_type: 'image/png',
			})),
		})
	}
}
