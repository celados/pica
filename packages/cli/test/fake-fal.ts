// fal as the CLI sees it: public schemas, prices, uploads, a queue that charges
// once per request it receives, its request list, and the files it serves.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const PIXEL = readFileSync(join(import.meta.dir, 'pixel.png'))

const image = { type: 'object', properties: { url: { type: 'string' } } }

const specOf = (
	endpoint: string,
	input: Record<string, unknown>,
	required: string[],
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
		[`/${endpoint}/requests/{request_id}`]: {
			get: {
				responses: {
					200: {
						content: {
							'application/json': {
								schema: {
									type: 'object',
									properties: { images: { type: 'array', items: image } },
								},
							},
						},
					},
				},
			},
		},
	},
})

const prompt = { type: 'string' }
const SPECS: Record<string, unknown> = {
	'acme/draw': specOf('acme/draw', { prompt }, ['prompt']),
	'acme/edit': specOf('acme/edit', { prompt, image_url: { type: 'string' } }, [
		'prompt',
		'image_url',
	]),
}

type Sent = {
	id: string
	endpoint: string
	input: Record<string, unknown>
	at: string
}

export class FakeFal {
	/** Every request that was received, and so charged. */
	readonly sent: Sent[] = []
	/** While set, a request stays in the queue. */
	working = false
	/** While set, a request arrives but its answer does not. */
	mute = false
	/** Keys of accounts without money. */
	readonly broke = new Set<string>()
	readonly #server = Bun.serve({
		port: 0,
		idleTimeout: 0,
		fetch: async (request) => await this.#answer(request),
	})
	#onSent: (() => void)[] = []
	#uploads = 0

	get url() {
		return `http://127.0.0.1:${this.#server.port}`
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
		const [, host, ...rest] = url.pathname.split('/')
		const path = rest.join('/')
		const endpoint = url.searchParams.get('endpoint_id') ?? ''
		switch (host) {
			case 'fal.ai':
				return SPECS[endpoint]
					? Response.json(SPECS[endpoint])
					: new Response('', { status: 404 })
			case 'api.fal.ai':
				if (path.endsWith('/pricing'))
					return Response.json({
						prices: [
							{
								endpoint_id: endpoint,
								unit_price: 0.01,
								unit: 'images',
								currency: 'USD',
							},
						],
					})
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
				const name = `up_${++this.#uploads}.png`
				return Response.json({
					upload_url: `https://v3.fal.media/put/${name}`,
					file_url: `https://v3.fal.media/${name}`,
				})
			}
			case 'v3.fal.media':
				return request.method === 'PUT'
					? new Response('')
					: new Response(PIXEL, { headers: { 'content-type': 'image/png' } })
			case 'queue.fal.run':
				return await this.#queue(request, path)
			default:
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
			const id = `req_${this.sent.length + 1}`
			this.sent.push({
				id,
				endpoint: path,
				input,
				at: new Date().toISOString(),
			})
			for (const go of this.#onSent.splice(0)) go()
			if (this.mute) return await new Promise<Response>(() => {})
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
		return Response.json({
			images: [
				{ url: `https://v3.fal.media/${id}.png`, content_type: 'image/png' },
			],
		})
	}
}
