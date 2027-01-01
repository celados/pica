import { describe, expect, test } from 'bun:test'

import type { CatalogEntry, ExtensionCatalog } from '../src/docs/extension.d.ts'

import {
	defineProvider,
	extensionVendorOf,
	output,
} from '../src/extension/define.ts'

const signal = new AbortController().signal
const base = {
	prefix: 'acme',
	name: 'Acme',
	baseUrl: 'https://acme.invalid',
	submit: (args: { model: string; input: Record<string, unknown> }) => ({
		path: '/' + args.model,
		json: args.input,
	}),
	answer: () => undefined,
	poll: async () => undefined,
}
const entry = {
	id: 'acme-ai/draw',
	name: 'Draw',
	task: 'text-to-image',
	input: {
		type: 'object',
		properties: { prompt: { type: 'string' } },
		required: ['prompt'],
	},
	unitPrice: 0.01,
	unit: 'request',
} satisfies CatalogEntry
const request = {
	model: entry.id,
	input: { prompt: 'test' },
	files: {},
	take: 0,
	inputSchema: entry.input,
	listPrice: { unitPrice: entry.unitPrice, unit: entry.unit },
}

function from(catalog: ExtensionCatalog) {
	const account = defineProvider({ ...base, catalog })()
	return extensionVendorOf(account)!
}

describe('HTTP catalogs', () => {
	test('configuration accepts exactly one model source and never starts a collector during import', () => {
		let reads = 0
		const vendor = from({
			key: 'a',
			collect: async () => {
				reads++
				return [entry]
			},
		})
		expect(vendor.models).toEqual([])
		expect(vendor.catalog?.kind).toBe('collect')
		expect(reads).toBe(0)
		expect(from({ file: 'models.json' }).catalog?.kind).toBe('file')
		expect(
			from({ url: 'https://acme.invalid/models.json' }).catalog?.kind,
		).toBe('url')
		expect(() => from({ url: 'file:///dev/null' })).toThrow('catalog')
		expect(() => from({ url: 'https://acme.invalid', ttlMs: -1 })).toThrow(
			'catalog',
		)
		expect(() => from({ key: ' ', collect: async () => [] })).toThrow('catalog')
		expect(() =>
			defineProvider({
				...base,
				...JSON.parse('{"catalog":{"file":"models.json"},"models":[]}'),
			}),
		).toThrow('either models or catalog')
	})

	test('the recovery label is reserved both in the catalog and its export', () => {
		const account = defineProvider({
			...base,
			label: 'attempt',
			catalog: { key: 'v1', collect: async () => [entry] },
		})()
		const source = extensionVendorOf(account)!.catalog!
		if (source.kind !== 'collect') throw new Error('expected collector')
		const rows = [
			entry,
			{
				...entry,
				id: 'conflict',
				input: { properties: { attempt: { type: 'string' } } },
			},
		]
		expect(source.parse(rows).map((m) => m.id)).toEqual(['acme:' + entry.id])
		expect(source.entries(rows, () => {}).map((m) => m.id)).toEqual([entry.id])
	})

	test('entries are data only, invalid schemas are isolated and bad examples do not disable valid models', () => {
		const source = from({ file: 'models.json' }).catalog!
		if (source.kind !== 'file') throw new Error('expected file catalog')
		const notices: string[] = []
		const models = source.parse(
			[
				{ ...entry, id: 'fal:impersonation' },
				{ ...entry, id: '../path' },
				{ ...entry, id: 'no-schema', input: null },
				{
					...entry,
					id: 'bad-type',
					input: { properties: { prompt: { type: 'text' } } },
				},
				{
					...entry,
					id: 'bad-nesting',
					input: { properties: { prompt: { anyOf: 'string' } } },
				},
				{
					...entry,
					id: 'unresolved',
					input: { properties: { prompt: { $ref: '#/definitions/request' } } },
				},
				{
					...entry,
					id: 'incoherent',
					input: { type: 'object', required: ['missing'] },
				},
				{ ...entry, id: 'rejected', unitPrice: -1 },
				{
					...entry,
					example: { prompt: 123 },
					price: () => {
						throw new Error('executable catalog')
					},
				},
				{ ...entry, id: 'draw/v2', example: { prompt: 'cat' } },
			],
			(message) => notices.push(message),
		)
		expect(notices).toEqual([
			'acme: skipped 8 invalid catalog entries.',
			'acme: ignored 1 invalid examples.',
		])
		expect(models.map((m) => m.id)).toEqual([
			'acme:acme-ai/draw',
			'acme:draw/v2',
		])
		expect(models[0]).toMatchObject({
			unitPrice: 0.01,
			unit: 'request',
			quotable: false,
			examples: [],
			inputSchema: entry.input,
		})
		expect(models[1]!.examples.length).toBeGreaterThan(0)
		expect(() => source.parse([entry, entry])).toThrow(/duplicate/i)
		expect(() => source.parse([])).toThrow(/no valid models/i)
		expect(() => source.parse({ models: [entry] })).toThrow(/array/i)
	})

	test('a descriptor and list price never authorize execution or stand in for a quote alone', async () => {
		const account = defineProvider({
			...base,
			catalog: { file: 'models.json' },
		})()
		const provider = extensionVendorOf(account)!.provider(account)
		expect((await provider.prepare(request, signal)).price).toBeNull()
		await expect(
			provider.prepare({ ...request, inputSchema: undefined }, signal),
		).rejects.toThrow('schema')
	})

	test('free collection and live quotes are account-scoped, preserve the request and do not submit', async () => {
		const paths: string[] = []
		const service = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			async fetch(req) {
				const path = new URL(req.url).pathname
				paths.push(path)
				if (req.headers.get('authorization') !== 'Bearer mock-account')
					return new Response('refused', { status: 401 })
				if (path === '/v3/models') return Response.json([entry])
				if (path === '/v3/pricing')
					return Response.json({
						usd:
							JSON.stringify(await req.json()) ===
							JSON.stringify({ id: entry.id, input: { prompt: 'test' } })
								? 0.21
								: 42,
						bound: 'estimate',
					})
				return new Response('Not found', { status: 404 })
			},
		})
		try {
			const account = defineProvider({
				...base,
				baseUrl: `http://127.0.0.1:${service.port}/v3`,
				settings: { apiKey: 'secret' },
				headers: (settings) => ({ authorization: `Bearer ${settings.apiKey}` }),
				catalog: {
					key: 'models',
					collect: async (ctx) =>
						(await ctx.http.get('/models')) as CatalogEntry[],
				},
				quote: async (args, ctx) => {
					expect(args.listPrice).toEqual(request.listPrice)
					const result = await ctx.http.postJson('/pricing', {
						id: args.model,
						input: args.input,
					})
					args.input.prompt = 'mutated'
					if (
						!result ||
						typeof result !== 'object' ||
						!('usd' in result) ||
						typeof result.usd !== 'number'
					)
						return null
					return { usd: result.usd, bound: 'estimate' }
				},
			})({ apiKey: 'mock-account' })
			const vendor = extensionVendorOf(account)!
			const source = vendor.catalog!
			if (source.kind !== 'collect') throw new Error('expected collector')
			const [model] = source.parse(await source.collect(account, signal))
			expect(model?.quotable).toBe(true)
			expect(vendor.defaultCallUsd(model!, null)).toBeNull()
			const ready = await vendor.provider(account).prepare(request, signal)
			expect(ready.price?.quote.nanoUsd).toBe(210_000_000)
			expect(ready.request.input).toEqual({ prompt: 'test' })
			expect(paths).toEqual(['/v3/models', '/v3/pricing'])
		} finally {
			await service.stop(true)
		}
	})

	test('poll samples use URI paths from the current schema, never another model or its earlier revision', async () => {
		const account = defineProvider({
			...base,
			catalog: { file: 'models.json' },
			poll: async (_args, ctx) => {
				const body = await ctx.http.get('/result')
				if (
					!body ||
					typeof body !== 'object' ||
					!('url' in body) ||
					typeof body.url !== 'string'
				)
					return undefined
				return {
					kind: 'done',
					data: {
						image: output(body.url),
						preview_url: 'https://media.invalid/preview.png',
					},
				}
			},
			samples: { poll: { done: { url: 'https://media.invalid/image.png' } } },
		})()
		const vendor = extensionVendorOf(account)!
		const report = await vendor.selfCheck!()
		expect(report.ok).toBe(true)
		expect(report.notChecked).toContain('poll.done')
		const provider = vendor.provider(account)
		const source = vendor.catalog!
		if (source.kind !== 'file') throw new Error('expected local file')
		const [record] = source.parse([
			{
				...entry,
				output: {
					type: 'object',
					properties: { preview_url: { type: 'string', format: 'uri' } },
				},
			},
		])
		const submit = async (outputSchema?: Record<string, unknown>) => {
			const ready = await provider.prepare({ ...request, outputSchema }, signal)
			return provider.submit(ready.request, {
				attemptId: 'probe',
				signal,
				files: {},
				send(wire) {
					expect(JSON.stringify(wire)).not.toContain('preview_url')
					throw new Error('mock gate reached')
				},
			})
		}
		await expect(submit(record!.outputSchema!)).rejects.toThrow(
			'mock gate reached',
		)
		await expect(submit()).rejects.toThrow('data.preview_url')
	})

	test('real file facts have the same units and names as offline examples', async () => {
		const account = defineProvider({
			...base,
			catalog: { file: 'models.json' },
			quote: async (args) => {
				expect(args.files.clip).toEqual({
					sha256: 'clip',
					mediaType: 'video/mp4',
					bytes: 1234,
					durationSec: 0.5,
				})
				return { usd: args.files.clip!.durationSec!, bound: 'estimate' }
			},
		})()
		const provider = extensionVendorOf(account)!.provider(account)
		const result = await provider.prepare(
			{
				...request,
				files: {
					clip: {
						sha256: 'clip',
						contentType: 'video/mp4',
						size: 1234,
						durationSeconds: 0.5,
					},
				},
			},
			signal,
		)
		expect(result.price?.quote.nanoUsd).toBe(500_000_000)
	})

	test('a failed quote never falls back to a unit price or exposes settings', async () => {
		const account = defineProvider({
			...base,
			settings: { apiKey: 'secret' },
			catalog: { file: 'test.json' },
			quote: async () => {
				throw new Error('unable to price mock-account')
			},
		})({ apiKey: 'mock-account' })
		const provider = extensionVendorOf(account)!.provider(account)
		await expect(provider.prepare(request, signal)).rejects.toThrow(
			'unable to price [secret]',
		)
	})
})
