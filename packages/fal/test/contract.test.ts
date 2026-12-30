import type { ProviderRequest } from '@celados/pica-core/provider'
import type { Stage, StageHooks } from '@celados/pica-testkit/contract'

import { providerContract } from '@celados/pica-testkit/contract'

import type { FetchLike } from '../src/client.ts'

import { createFalProvider } from '../src/provider.ts'

type Paid = { id: string; input: unknown }

/** fal's own answers, as seen from its queue, history, storage and billing. */
function stage(hooks: StageHooks): Stage {
	const { secret } = hooks
	const taken: Paid[] = []
	let next: Parameters<Stage['answer']>[0] = 'accepts'
	let state: Parameters<Stage['read']>[0] = 'waiting'
	let account: Parameters<Stage['account']>[0] = 'fine'

	const say = (status: number, detail: string) =>
		Response.json({ detail: `${detail} (key ${secret})` }, { status })

	const submitted = (body: string): Response => {
		const refusals: Partial<Record<typeof next, Response>> = {
			rejects: say(422, 'not this prompt'),
			'is busy': say(429, 'too many requests'),
			'refuses the account': say(403, 'Exhausted balance'),
		}
		const refusal = refusals[next]
		if (refusal) return refusal
		const id = `req-${taken.length + 1}`
		taken.push({ id, input: JSON.parse(body) })
		if (next === 'is cut off') throw new Error(`reset with ${secret}`)
		if (next === 'breaks') return say(503, 'service down')
		if (next === 'mumbles') return new Response('<html>')
		const at = `https://queue.fal.run/acme/draw/requests/${id}`
		return Response.json({
			request_id: id,
			status_url: `${at}/status`,
			response_url: at,
		})
	}

	const result = (path: string): Response => {
		if (state === 'broken') return say(502, 'bad gateway')
		if (path.endsWith('/status'))
			return Response.json({
				status:
					state === 'waiting'
						? 'IN_PROGRESS'
						: state === 'unreadable'
							? 'SOMETHING_NEW'
							: 'COMPLETED',
			})
		return state === 'failed'
			? say(422, 'the content was refused')
			: Response.json({
					images: ['a', 'b'].map((name) => ({
						url: `https://v3.fal.media/files/${name}.png`,
						content_type: 'image/png',
					})),
					seed: 7,
				})
	}

	const fetch: FetchLike = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input)
		init?.signal?.throwIfAborted()
		if (url.host === 'queue.fal.run') {
			if (init?.method !== 'POST') return result(url.pathname)
			hooks.onPaid()
			return submitted(String(init.body))
		}
		if (url.pathname.endsWith('/user_balance'))
			return account === 'fine'
				? new Response('9.75')
				: say(account === 'refused' ? 401 : 503, 'no')
		if (url.pathname.endsWith('/pricing'))
			return Response.json({
				prices: [
					{ endpoint_id: 'acme/draw', unit_price: 0.01, unit: 'images' },
				],
			})
		if (url.pathname.endsWith('/by-endpoint')) {
			if (state === 'broken') return say(502, 'bad gateway')
			return Response.json({
				items: taken.map(({ id, input: json_input }) => ({
					request_id: id,
					sent_at: new Date().toISOString(),
					status_code: state === 'failed' ? 422 : 200,
					json_input,
				})),
				has_more: false,
			})
		}
		if (url.pathname.endsWith('/upload/initiate')) {
			hooks.onUpload()
			return Response.json({
				upload_url: 'https://v3.fal.media/put/1',
				file_url: 'https://v3.fal.media/files/input.png',
			})
		}
		return new Response(null)
	}

	const request = (prompt: string): ProviderRequest => ({
		model: 'acme/draw',
		take: 0,
		input: { prompt, num_images: 2, image_url: { $file: hooks.sha256 } },
		files: {},
	})
	return {
		provider: createFalProvider({ account: 'main', apiKey: secret, fetch }),
		request: request('a cat'),
		other: request('a dog'),
		answer: (value) => (next = value),
		read: (value) => (state = value),
		account: (value) => (account = value),
	}
}

providerContract('fal', stage)
