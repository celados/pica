import type { HttpExtensionDefinition } from '@celados/pica/extension'

import { defineProvider, output, v } from '@celados/pica/extension'

const id = v.pipe(v.string(), v.nonEmpty())
const amount = v.pipe(v.number(), v.finite(), v.minValue(0))
const ok = v.literal(200)
const list = v.object({ code: ok, data: v.array(v.unknown()) })
const model = v.object({
	model_id: v.pipe(id, v.regex(/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)+$/u)),
	name: id,
	type: v.picklist(['text-to-image', 'text-to-video']),
	description: v.optional(v.string()),
	base_price: amount,
	api_schema: v.object({ api_schemas: v.array(v.unknown()) }),
})
const endpoint = v.object({
	type: v.literal('model_run'),
	method: v.literal('POST'),
	api_path: v.string(),
	request_schema: v.looseObject({
		properties: v.record(v.string(), v.record(v.string(), v.unknown())),
	}),
})
const price = v.object({
	code: ok,
	data: v.object({
		model_id: id,
		currency: v.literal('USD'),
		discounted_price: amount,
	}),
})
const ticket = v.object({ code: ok, data: v.object({ id }) })
const result = v.object({
	code: ok,
	data: v.looseObject({
		id,
		status: v.string(),
		error: v.optional(v.string()),
		outputs: v.nullish(v.array(v.string())),
	}),
})
const balance = v.object({ code: ok, data: v.object({ balance: amount }) })

const delivery = {
	type: 'object',
	required: ['id', 'status', 'outputs'],
	properties: {
		id: { type: 'string' },
		status: { type: 'string' },
		outputs: { type: 'array', items: { type: 'string', format: 'file' } },
	},
}

export const waveSpeedSite = {
	prefix: 'wavespeed',
	name: 'WaveSpeedAI',
	baseUrl: 'https://api.wavespeed.ai/api/v3',
	settings: { apiKey: 'secret' },
	headers: (settings) => ({ Authorization: `Bearer ${settings.apiKey}` }),
	catalog: {
		key: 'wavespeed-v3-text',
		async collect(ctx) {
			const rows = v.parse(list, await ctx.http.get('/models')).data
			return rows.flatMap((row) => {
				const parsed = v.safeParse(model, row)
				if (!parsed.success) return []
				const m = parsed.output
				for (const item of m.api_schema.api_schemas) {
					const entry = v.safeParse(endpoint, item)
					if (
						!entry.success ||
						entry.output.api_path !== `/api/v3/${m.model_id}`
					)
						continue
					const input = entry.output.request_schema
					const fields = input.properties
					if (fields.prompt?.type !== 'string') continue
					if (
						fields.enable_sync_mode?.default === true ||
						fields.enable_base64_output?.default === true
					)
						continue
					return [
						{
							id: m.model_id,
							name: m.name,
							description: m.description,
							task: m.type,
							unitPrice: m.base_price,
							unit: 'request',
							input,
							output: delivery,
						},
					]
				}
				return []
			})
		},
	},
	async quote(args, ctx) {
		const response = await ctx.http.postJson('/model/price', {
			model_id: args.model,
			input: args.input,
		})
		const parsed = v.safeParse(price, response)
		if (!parsed.success || parsed.output.data.model_id !== args.model)
			return null
		return { usd: parsed.output.data.discounted_price, bound: 'estimate' }
	},
	submit(args) {
		if (args.input.enable_sync_mode || args.input.enable_base64_output) {
			throw new Error(
				'This example requires asynchronous delivery by URL. Omit enable_sync_mode and enable_base64_output.',
			)
		}
		return { path: `/${args.model}`, json: args.input }
	},
	answer(response) {
		const parsed = v.safeParse(ticket, response.body)
		if (response.status === 200 && parsed.success)
			return { kind: 'accepted', id: parsed.output.data.id }
		return undefined
	},
	async poll(task, ctx) {
		const response = await ctx.http.get(
			`/predictions/${encodeURIComponent(task.id)}/result`,
		)
		const parsed = v.safeParse(result, response)
		if (!parsed.success || parsed.output.data.id !== task.id) return undefined
		const data = parsed.output.data
		switch (data.status) {
			case 'created':
			case 'processing':
				return { kind: 'waiting' }
			case 'failed':
			case 'cancelled':
			case 'timeout':
			case 'deleted':
				return { kind: 'failed', message: data.error || data.status }
			case 'completed':
				if (!data.outputs?.length) return undefined
				return {
					kind: 'done',
					data: { ...data, outputs: data.outputs.map((url) => output(url)) },
				}
			default:
				return undefined
		}
	},
	async balance(ctx) {
		const parsed = v.parse(balance, await ctx.http.get('/balance'))
		return { usd: parsed.data.balance }
	},
	samples: {
		answer: {
			accepted: {
				id: 'task-1',
				status: 200,
				body: { code: 200, data: { id: 'task-1', status: 'created' } },
			},
		},
		poll: {
			waiting: { code: 200, data: { id: 'task-1', status: 'processing' } },
			failed: {
				code: 200,
				data: { id: 'task-1', status: 'failed', error: 'Task failed' },
			},
			done: {
				code: 200,
				data: {
					id: 'task-1',
					status: 'completed',
					outputs: ['https://cdn.example/image.png'],
				},
			},
		},
		balance: { code: 200, data: { balance: 50.25 } },
	},
} satisfies HttpExtensionDefinition

export const wavespeed = defineProvider(waveSpeedSite)
