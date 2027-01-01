import type { InputFile, ProviderRequest } from '@celados/pica-core/provider'

import { identityOf } from '@celados/pica-core/identity'
import { providerContract, type Stage } from '@celados/pica-testkit/contract'
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
} from 'bun:test'
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HttpExtensionDefinition } from '../src/docs/extension.d.ts'

import { buildCatalogDbFile, writeCacheState } from '../src/catalog/cache.ts'
import {
	definePica,
	parseLayer,
	vendorsOfConfig,
} from '../src/config/define.ts'
import { defineProvider, output } from '../src/extension/define.ts'
import { AddressMismatchError } from '../src/extension/errors.ts'
import { LocalFiles } from '../src/files/local.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { Run, type Machine } from '../src/run/executor.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'
import { requireVendor } from '../src/vendors/vendor.ts'

type InlineDefinition = Extract<HttpExtensionDefinition, { catalog?: never }>

const BIN = join(import.meta.dir, '..', 'dist', 'pica')
const PIXEL = join(import.meta.dir, 'pixel.png')
const PIXEL_BYTES = new Uint8Array(readFileSync(PIXEL))

type ServerAnswerMode =
	| 'accepts'
	| 'rejects'
	| 'is busy'
	| 'refuses the account'
	| 'is cut off'
	| 'breaks'
	| 'mumbles'
	| 'redirect'
	| 'unrecognised_429'
	| 'unrecognised_200'

type ServerReadMode =
	| 'waiting'
	| 'done'
	| 'failed'
	| 'unreadable'
	| 'broken'
	| 'unknown_status'

type ServerAccountMode = 'fine' | 'refused' | 'broken'

type StoredTask = {
	id: string
	model: string
	label: string | null
	body: Record<string, unknown>
}

class FakeExtensionServer {
	readonly #server: ReturnType<typeof Bun.serve>
	readonly url: string
	readonly validKey: string
	nextAnswer: ServerAnswerMode = 'accepts'
	readMode: ServerReadMode = 'done'
	accountMode: ServerAccountMode = 'fine'
	uploadFailOnce = false
	uploadFailStatus: { status: number; body: string; once: boolean } | null =
		null
	expireFirstAsset = false
	omitCredits = false
	reportedCredits = 12
	findOverride: ((tasks: readonly StoredTask[]) => unknown) | null = null
	onPaid: (() => void) | null = null
	onUpload: (() => void) | null = null
	paidCount = 0
	uploadCount = 0
	findCalls = 0
	pollCalls = 0
	readonly assetPolls = new Map<string, number>()
	readonly tasks: StoredTask[] = []
	#seq = 0

	constructor(validKey = 'ext-secret-key') {
		this.validKey = validKey
		this.#server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: async (request) => await this.#handle(request),
		})
		this.url = `http://127.0.0.1:${this.#server.port}/v1`
	}

	stop() {
		void this.#server.stop(true)
	}

	async #handle(request: Request): Promise<Response> {
		const url = new URL(request.url)
		const auth = request.headers.get('authorization')

		// Output file download (no auth required)
		if (request.method === 'GET' && url.pathname.startsWith('/v1/assets/')) {
			if (url.pathname.startsWith('/v1/assets/expired/')) {
				return new Response('signed url expired', { status: 403 })
			}
			return new Response(PIXEL_BYTES, {
				headers: { 'content-type': 'image/png' },
			})
		}

		// Auth check for API routes
		if (auth !== `Bearer ${this.validKey}`) {
			if (url.pathname === '/v1/balance' && this.accountMode === 'broken') {
				return new Response('server error', { status: 500 })
			}
			return Response.json(
				{ code: 4010, message: `bad auth ${auth ?? ''}` },
				{ status: 401 },
			)
		}

		if (request.method === 'GET' && url.pathname === '/v1/balance') {
			if (this.accountMode === 'refused') {
				return Response.json(
					{ code: 4010, message: `key rejected ${this.validKey}` },
					{ status: 401 },
				)
			}
			if (this.accountMode === 'broken') {
				return new Response('down', { status: 503 })
			}
			return Response.json({
				code: 0,
				data: { credits: 250, plan: 'pro' },
			})
		}

		if (request.method === 'POST' && url.pathname === '/v1/files') {
			this.uploadCount += 1
			this.onUpload?.()
			if (this.uploadFailStatus) {
				const fail = this.uploadFailStatus
				if (fail.once) this.uploadFailStatus = null
				return new Response(fail.body, { status: fail.status })
			}
			if (this.uploadFailOnce) {
				this.uploadFailOnce = false
				return new Response('temporarily unavailable', { status: 503 })
			}
			const form = await request.formData()
			const file = form.get('file')
			if (!(file instanceof Blob)) {
				return Response.json(
					{ code: 1001, message: 'no file' },
					{ status: 400 },
				)
			}
			const bytes = new Uint8Array(await file.arrayBuffer())
			return Response.json({
				code: 0,
				data: { file_token: `tok_${this.uploadCount}_${bytes.byteLength}` },
			})
		}

		if (
			request.method === 'POST' &&
			url.pathname.startsWith('/v1/generation/')
		) {
			this.paidCount += 1
			this.onPaid?.()
			const model = url.pathname.slice('/v1/generation/'.length)
			const body = (await request.json()) as Record<string, unknown>
			const label =
				typeof body.external_task_id === 'string' ? body.external_task_id : null
			const mode = this.nextAnswer
			switch (mode) {
				case 'accepts': {
					const id = `task_${++this.#seq}`
					this.tasks.push({ id, model, label, body })
					return Response.json({ code: 0, data: { task_id: id } })
				}
				case 'rejects':
					return Response.json(
						{ code: 2001, message: `bad prompt (${this.validKey})` },
						{ status: 400 },
					)
				case 'is busy':
					return Response.json(
						{ code: 2002, message: 'too many requests right now' },
						{ status: 429 },
					)
				case 'refuses the account':
					return Response.json(
						{ code: 2003, message: `insufficient credits (${this.validKey})` },
						{ status: 402 },
					)
				case 'is cut off': {
					const id = `task_${++this.#seq}`
					this.tasks.push({ id, model, label, body })
					// Close connection abruptly without sending an HTTP answer.
					return new Response(
						new ReadableStream({
							start(controller) {
								controller.error(new Error('connection reset'))
							},
						}),
					)
				}
				case 'breaks':
					return new Response('internal failure', { status: 502 })
				case 'mumbles':
					return new Response('not-json-at-all', { status: 200 })
				case 'redirect':
					return new Response(null, {
						status: 307,
						headers: { location: `${this.url}/generation/${model}` },
					})
				case 'unrecognised_429':
					return Response.json(
						{ error: 'proxy rate limit without vendor code' },
						{ status: 429 },
					)
				case 'unrecognised_200':
					return Response.json({ code: 9999, message: 'mystery' })
				default: {
					const _exhaustive: never = mode
					return _exhaustive
				}
			}
		}

		if (request.method === 'GET' && url.pathname === '/v1/tasks') {
			this.findCalls += 1
			if (this.readMode === 'broken') {
				return new Response('boom', { status: 500 })
			}
			if (this.findOverride) {
				return Response.json({ code: 0, data: this.findOverride(this.tasks) })
			}
			return Response.json({
				code: 0,
				data: this.tasks.map((t) => ({
					id: t.id,
					label: t.label,
					status: this.readMode === 'failed' ? 'failed' : 'success',
				})),
			})
		}

		if (request.method === 'GET' && url.pathname.startsWith('/v1/tasks/')) {
			this.pollCalls += 1
			const id = url.pathname.slice('/v1/tasks/'.length)
			switch (this.readMode) {
				case 'waiting':
					return Response.json({ code: 0, data: { id, status: 'running' } })
				case 'done': {
					const seen = (this.assetPolls.get(id) ?? 0) + 1
					this.assetPolls.set(id, seen)
					const assetPath =
						this.expireFirstAsset && seen === 1
							? `/assets/expired/${id}.png`
							: `/assets/${id}.png`
					return Response.json({
						code: 0,
						data: {
							id,
							status: 'success',
							output: {
								image_url: `${this.url}${assetPath}`,
							},
							...(this.omitCredits
								? {}
								: { credits_consumed: this.reportedCredits }),
						},
					})
				}
				case 'failed':
					return Response.json({
						code: 0,
						data: {
							id,
							status: 'failed',
							message: `content blocked (${this.validKey})`,
						},
					})
				case 'unreadable':
					return new Response('<<<garbled>>>', { status: 200 })
				case 'broken':
					return new Response('upstream 500', { status: 500 })
				case 'unknown_status':
					return Response.json({
						code: 0,
						data: { id, status: 'mystery_vendor_state' },
					})
				default: {
					const _exhaustive: never = this.readMode
					return _exhaustive
				}
			}
		}

		return new Response('not found', { status: 404 })
	}
}

function makeFakeExtensionDef(
	baseUrl: string,
	overrides: Partial<Omit<InlineDefinition, 'lookup'>> = {},
): InlineDefinition {
	return {
		prefix: 'mockext',
		name: 'MockExt',
		settings: { apiKey: 'secret' },
		baseUrl,
		headers: (settings) => ({
			authorization: `Bearer ${String(settings.apiKey)}`,
		}),
		models: [
			{
				id: 'draw',
				name: 'MockExt Draw',
				description: 'Draws an image from a prompt and optional reference.',
				task: 'image-to-image',
				input: {
					type: 'object',
					required: ['prompt'],
					properties: {
						prompt: { type: 'string' },
						image_url: { type: 'string', format: 'file' },
						image_url_2: { type: 'string', format: 'file' },
					},
				},
				output: {
					type: 'object',
					properties: {
						image_url: { type: 'string', format: 'file' },
					},
				},
				example: { prompt: 'a ceramic mug' },
				price: () => ({ credits: 10, bound: 'exact' }),
			},
			{
				id: 'throwing-price',
				name: 'MockExt Throwing Price',
				task: 'text-to-image',
				input: {
					type: 'object',
					required: ['prompt'],
					properties: { prompt: { type: 'string' } },
				},
				price: () => {
					throw new Error('pricing formula crashed')
				},
			},
		],
		upload: async (file, ctx) => {
			const res = (await ctx.http.postForm('/files', { file })) as {
				data: { file_token: string }
			}
			return res.data.file_token
		},
		submit: (args) => ({
			path: `/generation/${args.model}`,
			json: args.input,
		}),
		label: 'external_task_id',
		answer: (args) => {
			const body = args.body as {
				code?: number
				message?: string
				data?: { task_id?: string }
			}
			if (args.status === 200 && body.code === 0 && body.data?.task_id) {
				return { kind: 'accepted', id: body.data.task_id }
			}
			if (body.code === 2001) {
				return { kind: 'rejected', message: body.message ?? 'rejected' }
			}
			if (body.code === 2002) {
				return { kind: 'busy', message: body.message ?? 'busy' }
			}
			if (body.code === 2003) {
				return { kind: 'account', message: body.message ?? 'account' }
			}
			return undefined
		},
		poll: async (args, ctx) => {
			const res = (await ctx.http.get(`/tasks/${args.id}`)) as {
				data?: {
					status?: string
					message?: string
					output?: { image_url?: string }
					credits_consumed?: number
				}
			}
			const data = res.data
			if (!data) return undefined
			if (data.status === 'queued' || data.status === 'running') {
				return { kind: 'waiting' }
			}
			if (data.status === 'failed') {
				return { kind: 'failed', message: data.message ?? 'failed' }
			}
			if (data.status === 'success' && data.output?.image_url) {
				return {
					kind: 'done',
					data: {
						image_url: output(data.output.image_url, {
							contentType: 'image/png',
						}),
					},
					...(data.credits_consumed !== undefined
						? { credits: data.credits_consumed }
						: {}),
				}
			}
			return undefined
		},
		find: async (_args, ctx) => {
			const res = (await ctx.http.get('/tasks')) as {
				data: { id: string; label?: string | null }[]
			}
			return res.data
		},
		balance: async (ctx) => {
			const res = (await ctx.http.get('/balance')) as {
				data: { credits: number; plan: string }
			}
			return { credits: res.data.credits, plan: res.data.plan }
		},
		...overrides,
	}
}

// 1. Full providerContract against a local fake extension server
const contractServers: FakeExtensionServer[] = []
const paidWatchers = new Map<string, () => void>()
const realFetch = globalThis.fetch
globalThis.fetch = ((
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1],
) => {
	const url =
		typeof input === 'string'
			? input
			: input instanceof URL
				? input.toString()
				: input.url
	for (const [prefix, onPaid] of paidWatchers) {
		if (url.startsWith(`${prefix}/generation/`)) {
			onPaid()
			break
		}
	}
	return realFetch(input, init)
}) as typeof fetch

afterAll(() => {
	globalThis.fetch = realFetch
	paidWatchers.clear()
	for (const s of contractServers) s.stop()
})

providerContract('extension', (hooks): Stage => {
	const server = new FakeExtensionServer(hooks.secret)
	contractServers.push(server)
	paidWatchers.set(server.url, hooks.onPaid)
	server.onUpload = hooks.onUpload

	const factory = defineProvider(makeFakeExtensionDef(server.url))
	const account = factory({ apiKey: hooks.secret, usdPerCredit: 0.02 })
	const vendors = vendorsOfConfig({ providers: [account] }, BUILTIN_VENDORS)
	const vendor = requireVendor(vendors, 'mockext')
	const provider = vendor.provider(account)

	const baseReq: ProviderRequest = {
		model: 'draw',
		take: 0,
		input: { prompt: 'a red fox', image_url: { $file: hooks.sha256 } },
		files: {
			[hooks.sha256]: {
				sha256: hooks.sha256,
				contentType: 'image/png',
				size: 32,
			},
		},
	}

	return {
		provider,
		claimsFailed: true,
		request: baseReq,
		other: {
			...baseReq,
			input: { prompt: 'a blue owl', image_url: { $file: hooks.sha256 } },
		},
		answer: (next) => {
			server.nextAnswer = next
		},
		read: (state) => {
			server.readMode = state
		},
		account: (state) => {
			server.accountMode = state
		},
	}
})

// 2. Safeguards, recovery, pricing, author errors, and simulated world
describe('extension adapter safeguards', () => {
	let server: FakeExtensionServer
	let otherServer: FakeExtensionServer
	let dir: string

	beforeEach(() => {
		server = new FakeExtensionServer('key-safeguard-secret')
		otherServer = new FakeExtensionServer('key-safeguard-secret')
		dir = mkdtempSync(join(tmpdir(), 'pica-ext-safe-'))
	})

	afterEach(() => {
		server.stop()
		otherServer.stop()
		rmSync(dir, { recursive: true, force: true })
	})

	function makeProvider(
		overrides: Partial<Omit<InlineDefinition, 'lookup'>> = {},
		accountOpts: Record<string, unknown> = {
			apiKey: 'key-safeguard-secret',
			usdPerCredit: 0.02,
		},
		baseUrl = server.url,
	) {
		const factory = defineProvider(makeFakeExtensionDef(baseUrl, overrides))
		const account = factory(accountOpts)
		const vendors = vendorsOfConfig({ providers: [account] }, BUILTIN_VENDORS)
		const vendor = requireVendor(vendors, 'mockext')
		return { vendor, account, provider: vendor.provider(account) }
	}

	function makeMachine(pid: number, alivePids: Set<number>): Machine {
		let now = 1_000_000
		return {
			now: () => now,
			sleep: async (ms) => {
				now += ms
				await new Promise<void>((r) => setTimeout(r, 1))
			},
			pid,
			isAlive: (id) => alivePids.has(id),
			download: async (url, signal) => {
				const res = await fetch(url, { signal })
				if (res.status === 401 || res.status === 403) {
					return { kind: 'refused', message: `HTTP ${res.status}` }
				}
				if (res.status === 404 || res.status === 410) {
					return { kind: 'gone', message: `HTTP ${res.status}` }
				}
				if (!res.ok || !res.body) {
					throw new Error(`HTTP ${res.status}`)
				}
				const contentType = res.headers.get('content-type')
				return {
					kind: 'ok',
					body: res.body,
					...(contentType ? { contentType } : {}),
				}
			},
		}
	}

	test('unrecognised 4xx, unrecognised 200, redirect, 5xx, and throwing answer are all unknown (sent once); 401 is account', async () => {
		const { provider } = makeProvider()
		const prep = await provider.prepare(
			{ model: 'draw', take: 0, input: { prompt: 'hi' }, files: {} },
			AbortSignal.timeout(5_000),
		)
		for (const mode of [
			'redirect',
			'unrecognised_429',
			'unrecognised_200',
			'breaks',
			'is cut off',
			'mumbles',
		] as const) {
			server.paidCount = 0
			server.nextAnswer = mode
			const res = await provider.submit(prep.request, {
				attemptId: `att_${mode}`,
				files: {},
				send: () => {},
				signal: AbortSignal.timeout(5_000),
			})
			expect(res.kind).toBe('unknown')
			expect(server.paidCount).toBe(1)
		}

		// 401 is account (wrong key — rejected before acceptance)
		const bad = makeProvider({}, { apiKey: 'wrong-key', usdPerCredit: 0.02 })
		server.paidCount = 0
		const unauth = await bad.provider.submit(prep.request, {
			attemptId: 'att_401',
			files: {},
			send: () => {},
			signal: AbortSignal.timeout(5_000),
		})
		expect(unauth.kind).toBe('account')
		expect(server.paidCount).toBe(0)

		// Throwing answer() after gate is unknown, never retried
		const throwingAnswer = makeProvider({
			answer: () => {
				throw new Error('author answer crashed')
			},
		})
		server.paidCount = 0
		server.nextAnswer = 'accepts'
		const thrownRes = await throwingAnswer.provider.submit(prep.request, {
			attemptId: 'att_throw_ans',
			files: {},
			send: () => {},
			signal: AbortSignal.timeout(5_000),
		})
		expect(thrownRes.kind).toBe('unknown')
		expect(server.paidCount).toBe(1)
	})

	test('label is written by the base, refused from caller input and author submit(), and compared strictly by the base in find()', async () => {
		const { provider } = makeProvider()

		// 1. Caller sets label field -> rejected before upload or gate
		const badCaller = await provider.prepare(
			{
				model: 'draw',
				take: 0,
				input: { prompt: 'hi', external_task_id: 'caller-spoof' },
				files: {},
			},
			AbortSignal.timeout(5_000),
		)
		const refusedCaller = await provider.submit(badCaller.request, {
			attemptId: 'att_caller',
			files: {},
			send: () => {
				throw new Error('must not reach gate')
			},
			signal: AbortSignal.timeout(5_000),
		})
		expect(refusedCaller.kind).toBe('rejected')
		expect(server.paidCount).toBe(0)

		// 2. Author sets label field in submit() -> ExtensionAuthorError before gate
		const badAuthor = makeProvider({
			submit: (args) => ({
				path: `/generation/${args.model}`,
				json: { ...args.input, external_task_id: 'author-spoof' },
			}),
		})
		const okPrep = await badAuthor.provider.prepare(
			{ model: 'draw', take: 0, input: { prompt: 'hi' }, files: {} },
			AbortSignal.timeout(5_000),
		)
		await expect(
			badAuthor.provider.submit(okPrep.request, {
				attemptId: 'att_author',
				files: {},
				send: () => {
					throw new Error('must not reach gate')
				},
				signal: AbortSignal.timeout(5_000),
			}),
		).rejects.toThrow(/submit\(\)/u)
		expect(server.paidCount).toBe(0)

		// 3. Base writes attemptId into label and compares labels strictly in find()
		let capturedWire: Record<string, unknown> = {}
		server.nextAnswer = 'is cut off'
		const lost = await provider.submit(okPrep.request, {
			attemptId: 'att_exact_1',
			files: {},
			send: (wire) => {
				capturedWire = wire
			},
			signal: AbortSignal.timeout(5_000),
		})
		expect(lost.kind).toBe('unknown')
		expect(capturedWire).toMatchObject({
			baseUrl: server.url,
			label: 'att_exact_1',
		})
		expect(server.tasks[0]?.label).toBe('att_exact_1')

		if (provider.recover.kind !== 'lookup') {
			throw new Error('expected lookup recovery')
		}
		const { lookup } = provider.recover

		// Exact single match -> claimed
		expect(
			await lookup(capturedWire, new Date(), AbortSignal.timeout(5_000)),
		).toEqual([{ id: 'task_1' }])

		// Wrong label -> []
		server.findOverride = () => [{ id: 'task_1', label: 'att_other' }]
		expect(
			await lookup(capturedWire, new Date(), AbortSignal.timeout(5_000)),
		).toEqual([])

		// Missing label -> []
		server.findOverride = () => [{ id: 'task_1' }]
		expect(
			await lookup(capturedWire, new Date(), AbortSignal.timeout(5_000)),
		).toEqual([])

		// Duplicate matching labels -> [] (ambiguous, stays unknown)
		server.findOverride = () => [
			{ id: 'task_1', label: 'att_exact_1' },
			{ id: 'task_2', label: 'att_exact_1' },
		]
		expect(
			await lookup(capturedWire, new Date(), AbortSignal.timeout(5_000)),
		).toEqual([])
	})

	test('recovery and poll at another baseUrl stop immediately and never query the wrong host', async () => {
		const ledger = new Ledger(':memory:')
		const files = new LocalFiles(join(dir, 'files'))
		const alive = new Set([101, 102])

		// Process 1 sends to `server`, connection cut off -> unknown with wire.baseUrl = server.url
		const first = makeProvider({}, undefined, server.url)
		server.nextAnswer = 'is cut off'
		// Hide the task during process 1's lookup so the attempt stays `unknown` for process 2.
		server.findOverride = () => []
		const run1 = new Run({
			ledger,
			files,
			providers: [first.provider],
			machine: makeMachine(101, alive),
			runId: 'run_1',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_001_000,
		})
		const req = { model: 'mockext:draw', input: { prompt: 'chair' }, take: 0 }
		const out1 = await run1.generate(req)
		server.findOverride = null
		expect(out1.kind).toBe('stopped')
		const { id: jobId } = await identityOf(req)
		const attempt = ledger.current(jobId)
		expect(attempt?.state).toBe('unknown')

		// Process 2 points the same prefix+account at `otherServer`
		const second = makeProvider({}, undefined, otherServer.url)
		if (second.provider.recover.kind !== 'lookup') {
			throw new Error('expected lookup')
		}
		if (attempt?.state !== 'unknown') throw new Error('expected unknown')
		await expect(
			second.provider.recover.lookup(
				attempt.wire,
				new Date(),
				AbortSignal.timeout(5_000),
			),
		).rejects.toThrow(AddressMismatchError)
		expect(otherServer.findCalls).toBe(0)

		// Executor stops immediately and reports both addresses
		const run2 = new Run({
			ledger,
			files,
			providers: [second.provider],
			machine: makeMachine(102, alive),
			runId: 'run_2',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_090_000,
		})
		const out2 = await run2.follow(jobId)
		expect(out2.kind).toBe('stopped')
		if (out2.kind === 'stopped') {
			expect(out2.stop.message).toContain(server.url)
			expect(out2.stop.message).toContain(otherServer.url)
		}
		expect(otherServer.findCalls).toBe(0)

		// Poll at another baseUrl returns no_answer without calling otherServer
		const polled = await second.provider.poll(
			attempt.wire,
			{ id: 'task_1' },
			AbortSignal.timeout(5_000),
		)
		expect(polled.kind).toBe('no_answer')
		expect(otherServer.pollCalls).toBe(0)
	})

	test('pre-gate author errors stop the turn, name the function, leave no failed attempt, and are NOT retried; network upload errors ARE retried', async () => {
		const files = new LocalFiles(join(dir, 'files'))
		const facts = await files.ingest(
			new Blob([PIXEL_BYTES]).stream(),
			{ contentType: 'image/png' },
			AbortSignal.timeout(5_000),
		)

		// 1. Author bug in upload() (throws TypeError) -> stops with EXTENSION_ERROR, upload called once, no failed attempt
		const ledger1 = new Ledger(':memory:')
		ledger1.addFile(facts, null, 1_000_000)
		let uploadCalls = 0
		const badUpload = makeProvider({
			upload: async () => {
				uploadCalls += 1
				throw new TypeError('cannot read file_token of undefined')
			},
		})
		const alive = new Set([201])
		const req = {
			model: 'mockext:draw',
			input: { prompt: 'vase', image_url: { $file: facts.sha256 } },
			take: 0,
		}
		const run1 = new Run({
			ledger: ledger1,
			files,
			providers: [badUpload.provider],
			machine: makeMachine(201, alive),
			runId: 'run_bad_upload',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_090_000,
		})
		const res1 = await run1.generate(req)
		expect(res1.kind).toBe('stopped')
		if (res1.kind === 'stopped') {
			expect(res1.stop.code).toBe('EXTENSION_ERROR')
			expect(res1.stop.message).toContain('upload()')
		}
		expect(uploadCalls).toBe(1)
		const { id: jobId } = await identityOf(req)
		expect(ledger1.current(jobId)).toBeNull()
		expect(server.paidCount).toBe(0)

		// 2. Author bug in submit() -> stops with EXTENSION_ERROR naming submit(), upload called ONCE (not repeated!), no failed attempt
		const ledger2 = new Ledger(':memory:')
		ledger2.addFile(facts, null, 1_000_000)
		server.uploadCount = 0
		const badSubmit = makeProvider({
			submit: ({ model, input }) => {
				if (input.prompt === 'vase') {
					throw new Error('broken submit builder')
				}
				return { path: `/generation/${model}`, json: input }
			},
		})
		const run2 = new Run({
			ledger: ledger2,
			files,
			providers: [badSubmit.provider],
			machine: makeMachine(201, alive),
			runId: 'run_bad_submit',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_090_000,
		})
		const res2 = await run2.generate(req)
		expect(res2.kind).toBe('stopped')
		if (res2.kind === 'stopped') {
			expect(res2.stop.code).toBe('EXTENSION_ERROR')
			expect(res2.stop.message).toContain('submit()')
		}
		expect(server.uploadCount).toBe(1)
		expect(ledger2.current(jobId)).toBeNull()

		// 3. Transient network 503, 408, and 429 during upload ARE retried and succeed
		for (const transientStatus of [503, 408, 429] as const) {
			const ledgerRetry = new Ledger(':memory:')
			ledgerRetry.addFile(facts, null, 1_000_000)
			server.uploadCount = 0
			server.paidCount = 0
			server.uploadFailStatus = {
				status: transientStatus,
				body: `transient ${transientStatus}`,
				once: true,
			}
			server.nextAnswer = 'accepts'
			server.readMode = 'done'
			const okExt = makeProvider()
			const runRetry = new Run({
				ledger: ledgerRetry,
				files,
				providers: [okExt.provider],
				machine: makeMachine(201, alive),
				runId: `run_retry_${transientStatus}`,
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 1_090_000,
			})
			const resRetry = await runRetry.generate(req)
			expect(resRetry.kind).toBe('done')
			expect(server.uploadCount).toBe(2)
			expect(server.paidCount).toBe(1)
		}

		// 4. Upload refused with non-retryable 4xx (e.g. 413 file too large) stops immediately with vendor words, no failed attempt, upload called ONCE
		const ledger413 = new Ledger(':memory:')
		ledger413.addFile(facts, null, 1_000_000)
		server.uploadCount = 0
		server.paidCount = 0
		server.uploadFailStatus = {
			status: 413,
			body: 'file too large (max 10MB)',
			once: false,
		}
		const okExt413 = makeProvider()
		const run413 = new Run({
			ledger: ledger413,
			files,
			providers: [okExt413.provider],
			machine: makeMachine(201, alive),
			runId: 'run_413',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_090_000,
		})
		const res413 = await run413.generate(req)
		server.uploadFailStatus = null
		expect(res413.kind).toBe('stopped')
		if (res413.kind === 'stopped') {
			expect(res413.stop.code).toBe('EXTENSION_ERROR')
			expect(res413.stop.message).toContain('file too large (max 10MB)')
		}
		expect(server.uploadCount).toBe(1)
		expect(server.paidCount).toBe(0)
		expect(ledger413.current(jobId)).toBeNull()
	})

	test('credits freeze at submit, missing credits use quote, usdPerCredit: 0 is $0, throwing price is unpriced, duplicate files upload once, unknown poll state is no_answer', async () => {
		const files = new LocalFiles(join(dir, 'files'))
		const facts = await files.ingest(
			new Blob([PIXEL_BYTES]).stream(),
			{ contentType: 'image/png' },
			AbortSignal.timeout(5_000),
		)
		const inputFile: InputFile = {
			...facts,
			open: async () => new Blob([PIXEL_BYTES]).stream(),
		}

		// Duplicate file referenced twice in one request uploads ONCE
		const { provider: p1 } = makeProvider()
		const dupPrep = await p1.prepare(
			{
				model: 'draw',
				take: 0,
				input: {
					prompt: 'two refs',
					image_url: { $file: facts.sha256 },
					image_url_2: { $file: facts.sha256 },
				},
				files: { [facts.sha256]: facts },
			},
			AbortSignal.timeout(5_000),
		)
		server.uploadCount = 0
		let sentWire: Record<string, unknown> = {}
		const sub = await p1.submit(dupPrep.request, {
			attemptId: 'att_dup_file',
			files: { [facts.sha256]: inputFile },
			send: (w) => {
				sentWire = w
			},
			signal: AbortSignal.timeout(5_000),
		})
		expect(sub.kind).toBe('accepted')
		expect(server.uploadCount).toBe(1)

		// Unknown poll state -> no_answer, never failed
		if (sub.kind !== 'accepted') throw new Error('expected accepted')
		server.readMode = 'unknown_status'
		expect(
			await p1.poll(sentWire, sub.ticket, AbortSignal.timeout(5_000)),
		).toMatchObject({ kind: 'no_answer' })

		// Credits frozen at submit even if config usdPerCredit changes before polling
		const { provider: pChangedRate } = makeProvider(
			{},
			{ apiKey: 'key-safeguard-secret', usdPerCredit: 0.99 },
		)
		server.readMode = 'done'
		server.reportedCredits = 12
		const doneFrozen = await pChangedRate.poll(
			sentWire,
			sub.ticket,
			AbortSignal.timeout(5_000),
		)
		expect(doneFrozen.kind).toBe('done')
		if (doneFrozen.kind === 'done') {
			// 12 credits * frozen 0.02 = $0.24 = 240_000_000 nanoUsd (NOT 12 * 0.99!)
			expect(doneFrozen.costNanoUsd).toBe(240_000_000)
		}

		// Missing credits on a finished job settles at the quote, NOT 0
		server.omitCredits = true
		const doneNoCredits = await p1.poll(
			sentWire,
			sub.ticket,
			AbortSignal.timeout(5_000),
		)
		expect(doneNoCredits.kind).toBe('done')
		if (doneNoCredits.kind === 'done') {
			expect(doneNoCredits.costNanoUsd).toBeUndefined()
			const measured = p1.measure(
				dupPrep.price!,
				{ model: 'draw', take: 0, input: { prompt: 'two refs' }, files: {} },
				{ files: [facts] },
			)
			expect(measured).toBe(dupPrep.price!.quote.nanoUsd)
			expect(measured).toBe(200_000_000) // 10 quoted credits * $0.02
		}

		// usdPerCredit: 0 is $0 (priced, not PRICE_UNKNOWN)
		const { provider: pFree } = makeProvider(
			{},
			{ apiKey: 'key-safeguard-secret', usdPerCredit: 0 },
		)
		const freePrep = await pFree.prepare(
			{ model: 'draw', take: 0, input: { prompt: 'free' }, files: {} },
			AbortSignal.timeout(5_000),
		)
		expect(freePrep.price).not.toBeNull()
		expect(freePrep.price?.quote.nanoUsd).toBe(0)

		// Throwing price() means price: null (unpriced)
		const throwingPrep = await p1.prepare(
			{
				model: 'throwing-price',
				take: 0,
				input: { prompt: 'crash' },
				files: {},
			},
			AbortSignal.timeout(5_000),
		)
		expect(throwingPrep.price).toBeNull()
	})

	test('simulated world: lost answers, killed processes, two concurrent processes, and failed-job recovery never pay twice', async () => {
		const ledger = new Ledger(':memory:')
		const files = new LocalFiles(join(dir, 'files'))
		const alive = new Set([1, 2, 3])

		const { provider } = makeProvider()
		const req = {
			model: 'mockext:draw',
			input: { prompt: 'lost-answer-world' },
			take: 0,
		}

		// Scenario A: Process 1 sends, connection is cut off, process 1 dies -> Process 2 recovers by label, paid ONCE!
		server.nextAnswer = 'is cut off'
		server.readMode = 'done'
		server.paidCount = 0
		server.findOverride = () => []
		const run1 = new Run({
			ledger,
			files,
			providers: [provider],
			machine: makeMachine(1, alive),
			runId: 'sim_run_1',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_001_000,
		})
		const firstOut = await run1.generate(req)
		server.findOverride = null
		expect(firstOut.kind).toBe('stopped')
		alive.delete(1) // Process 1 killed

		const run2 = new Run({
			ledger,
			files,
			providers: [provider],
			machine: makeMachine(2, alive),
			runId: 'sim_run_2',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_090_000,
		})
		const secondOut = await run2.generate(req)
		expect(secondOut.kind).toBe('done')
		expect(server.paidCount).toBe(1)

		// Scenario B: Two concurrent processes race on the same new job -> paid ONCE, both finish done
		server.nextAnswer = 'accepts'
		server.paidCount = 0
		const raceReq = {
			model: 'mockext:draw',
			input: { prompt: 'two-process-race' },
			take: 0,
		}
		const rA = new Run({
			ledger,
			files,
			providers: [provider],
			machine: makeMachine(2, alive),
			runId: 'sim_race_a',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_090_000,
		})
		const rB = new Run({
			ledger,
			files,
			providers: [provider],
			machine: makeMachine(3, alive),
			runId: 'sim_race_b',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_090_000,
		})
		const [outA, outB] = await Promise.all([
			rA.generate(raceReq),
			rB.generate(raceReq),
		])
		expect(outA.kind).toBe('done')
		expect(outB.kind).toBe('done')
		expect(server.paidCount).toBe(1)

		// Scenario C: Lost answer on a task that failed on vendor -> claimed by label and settled as failed (NOT stuck unknown)
		server.nextAnswer = 'is cut off'
		server.readMode = 'failed'
		server.paidCount = 0
		server.findOverride = () => []
		const failReq = {
			model: 'mockext:draw',
			input: { prompt: 'lost-failed-job' },
			take: 0,
		}
		const rFail1 = new Run({
			ledger,
			files,
			providers: [provider],
			machine: makeMachine(2, alive),
			runId: 'sim_fail_1',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_001_000,
		})
		expect((await rFail1.generate(failReq)).kind).toBe('stopped')
		server.findOverride = null

		const rFail2 = new Run({
			ledger,
			files,
			providers: [provider],
			machine: makeMachine(3, alive),
			runId: 'sim_fail_2',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_090_000,
		})
		const failOut = await rFail2.generate(failReq)
		expect(failOut.kind).toBe('failed')
		expect(server.paidCount).toBe(1)
	})

	test('expired download address (403) refreshes via poll with the same ticket id and only one paid submit', async () => {
		const ledger = new Ledger(':memory:')
		const files = new LocalFiles(join(dir, 'files'))
		const alive = new Set([401])
		const { provider } = makeProvider()

		server.nextAnswer = 'accepts'
		server.readMode = 'done'
		server.expireFirstAsset = true
		server.paidCount = 0
		server.pollCalls = 0

		const run = new Run({
			ledger,
			files,
			providers: [provider],
			machine: makeMachine(401, alive),
			runId: 'run_refetch',
			budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
			allowUnpriced: new Set(),
			deadline: 1_090_000,
		})
		const req = {
			model: 'mockext:draw',
			input: { prompt: 'expired-url-test' },
			take: 0,
		}
		const out = await run.generate(req)
		expect(out.kind).toBe('done')
		expect(server.paidCount).toBe(1)
		expect(server.pollCalls).toBe(2)
	})
})

// 3. Config loading, prefix rules, error reporting without line leaks, no auto-installs, and built CLI E2E
describe('extension config loading, import guard, and CLI end-to-end', () => {
	const SECRET_VAL = 'super-secret-ext-token-999'
	let server: FakeExtensionServer
	let dir: string

	beforeEach(() => {
		server = new FakeExtensionServer(SECRET_VAL)
		dir = mkdtempSync(join(tmpdir(), 'pica-ext-e2e-'))
		mkdirSync(join(dir, 'extensions'), { recursive: true })
	})

	afterEach(() => {
		server.stop()
		rmSync(dir, { recursive: true, force: true })
	})

	function writeWorkingExtension(prefix = 'acme') {
		writeFileSync(
			join(dir, 'extensions', 'helper.ts'),
			`export const creditsFor = () => 10\n`,
		)
		writeFileSync(
			join(dir, 'extensions', `${prefix}.ts`),
			`import { defineProvider, output } from '@celados/pica/extension'
import { creditsFor } from './helper.ts'

export const ${prefix} = defineProvider({
	prefix: '${prefix}',
	name: 'Acme3D',
	settings: { apiKey: 'secret' },
	baseUrl: '${server.url}',
	headers: ({ apiKey }) => ({ authorization: \`Bearer \${apiKey}\` }),
	models: [
		{
			id: 'draw',
			name: 'Acme Draw',
			description: 'Draws from prompt and image.',
			task: 'image-to-image',
			input: {
				type: 'object',
				required: ['prompt'],
				properties: {
					prompt: { type: 'string' },
					image_url: { type: 'string', format: 'file' },
				},
			},
			output: {
				type: 'object',
				properties: {
					image_url: { type: 'string', format: 'file' },
				},
			},
			example: { prompt: 'a lantern' },
			price: () => ({ credits: creditsFor(), bound: 'exact' }),
		},
	],
	upload: async (file, { http }) => {
		const res = await http.postForm('/files', { file })
		return res.data.file_token
	},
	submit: ({ model, input }) => ({ path: \`/generation/\${model}\`, json: input }),
	label: 'external_task_id',
	answer: ({ status, body }) => {
		if (status === 200 && body.code === 0) return { kind: 'accepted', id: body.data.task_id }
		if (body.code === 2001) return { kind: 'rejected', message: body.message }
		if (body.code === 2002) return { kind: 'busy', message: body.message }
		if (body.code === 2003) return { kind: 'account', message: body.message }
	},
	poll: async ({ id }, { http }) => {
		const { data } = await http.get(\`/tasks/\${id}\`)
		if (data.status === 'running') return { kind: 'waiting' }
		if (data.status === 'failed') return { kind: 'failed', message: data.message }
		if (data.status === 'success') {
			return {
				kind: 'done',
				data: { image_url: output(data.output.image_url, { contentType: 'image/png' }) },
				credits: data.credits_consumed,
			}
		}
	},
	find: async (_args, { http }) => (await http.get('/tasks')).data,
	balance: async ({ http }) => {
		const { data } = await http.get('/balance')
		return { credits: data.credits, plan: data.plan }
	},
})
`,
		)
	}

	function seedLocalCatalog() {
		const cacheDir = join(dir, 'cache', 'pica')
		const snapshot = {
			version: 1 as const,
			generatedAt: '2026-12-30T00:00:00.000Z',
			models: [
				{
					id: 'fal:acme/draw',
					provider: 'fal',
					name: 'Draw',
					description: 'Draw a ceramic lantern',
					task: 'text-to-image' as const,
					category: 'text-to-image',
					takes: ['text' as const],
					makes: ['image' as const],
					unitPrice: 0.01,
					unit: 'image',
					defaultCredits: null,
					quotable: true,
					popularityRank: 1,
					releasedAt: null,
					updatedAt: null,
					tags: ['lantern'],
					family: null,
					kind: 'inference',
					license: null,
					fields: [],
					examples: [],
					inputSchema: { type: 'object', properties: {} },
					outputSchema: null,
				},
			],
		}
		const sha = 'd'.repeat(64)
		buildCatalogDbFile(snapshot, sha, cacheDir, BUILTIN_VENDORS)
		writeCacheState(cacheDir, {
			sha256: sha,
			generatedAt: snapshot.generatedAt,
			checkedAt: Date.now(),
			missingCheckedAt: Date.now(),
			backoffUntil: null,
			consecutiveFailures: 0,
			lastError: null,
		})
		return cacheDir
	}

	async function runCli(
		args: string[],
		envOverrides: Record<string, string | undefined> = {},
		options: { directExec?: boolean; stdin?: string } = {},
	) {
		const env: Record<string, string | undefined> = {
			...process.env,
			PICA_HOME: join(dir, 'home'),
			XDG_CACHE_HOME: join(dir, 'cache'),
			PICA_WAIT_SECONDS: '15',
			PICA_NO_REFRESH: '1',
			PICA_OFFLINE: '1',
			...envOverrides,
		}
		const cleanEnv = Object.fromEntries(
			Object.entries(env).filter(
				(entry): entry is [string, string] => typeof entry[1] === 'string',
			),
		)
		const cmd = options.directExec
			? [BIN, ...args]
			: [process.execPath, BIN, ...args]
		const proc = Bun.spawn(cmd, {
			cwd: dir,
			stdin: options.stdin ? new Blob([options.stdin]) : 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			env: cleanEnv,
		})
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		])
		const text = stdout + stderr
		expect(text).not.toContain(SECRET_VAL)
		return { stdout, stderr, text, code }
	}

	test('prefix rules: reserved, bad format, and two different extensions sharing a prefix fail; two accounts of one extension pass', () => {
		const minimal = (prefix: string) =>
			defineProvider(makeFakeExtensionDef(server.url, { prefix }))

		expect(() => minimal('fal')).toThrow(/reserved/u)
		expect(() => minimal('hf')).toThrow(/reserved/u)
		expect(() => minimal('pica')).toThrow(/reserved/u)
		expect(() => minimal('Bad_Prefix')).toThrow(/prefix/u)

		const extA = minimal('tripo')
		const extB = minimal('tripo')

		// Two accounts of the SAME extension are allowed
		expect(
			definePica({
				providers: [
					extA({ account: 'one', apiKey: 'env:K1', usdPerCredit: 0.01 }),
					extA({ account: 'two', apiKey: 'env:K2', usdPerCredit: 0.02 }),
				],
			}).providers,
		).toHaveLength(2)

		// Two DIFFERENT extensions with the same prefix are rejected
		expect(() =>
			parseLayer({
				providers: [
					extA({ account: 'one', apiKey: 'env:K1' }),
					extB({ account: 'two', apiKey: 'env:K2' }),
				],
			}),
		).toThrow(/same prefix/u)
	})

	test('full CLI flow with extension: config.check, accounts query, plan, run + pull + dedup, and secret masking', async () => {
		const cacheDir = seedLocalCatalog()
		writeWorkingExtension('acme')
		writeFileSync(join(dir, '.secret.ts'), `export const k = '${SECRET_VAL}'\n`)
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica } from '@celados/pica/config'
import { k } from './.secret.ts'
import { acme } from './extensions/acme.ts'

export default definePica({
	providers: [acme({ apiKey: k, usdPerCredit: 0.02 })],
})
`,
		)
		copyFileSync(PIXEL, join(dir, 'input.png'))

		const check = await runCli(['config.check'])
		expect(check.code).toBe(0)
		expect(check.stdout).toContain('acme:main')
		expect(check.stdout).toContain('status: ok')

		// Query sees extension model alongside built-in catalog, including spec() and FTS5, and leaves no derived copy behind
		const queried = await runCli([
			'query',
			'--sql',
			"SELECT id, default_usd, takes, makes, quotable, spec(id) AS decl FROM models WHERE id = 'acme:draw'",
		])
		expect(queried.code).toBe(0)
		expect(queried.stdout).toContain('acme:draw')
		expect(queried.stdout).toContain('default_usd: 0.2')
		expect(queried.stdout).toContain('10 credits')
		expect(
			readdirSync(cacheDir).filter((f) => f.startsWith('derived-')),
		).toEqual([])

		const accounts = await runCli([
			'query',
			'--sql',
			'SELECT id, provider, credits, usd_per_credit, plan, state FROM accounts',
		])
		expect(accounts.code).toBe(0)
		expect(accounts.stdout).toContain('acme:main')
		expect(accounts.stdout).toContain('credits: 250')
		expect(accounts.stdout).toContain('usd_per_credit: 0.02')
		expect(accounts.stdout).toContain('state: ready')

		const script = `const img = await generate('acme:draw', { prompt: 'a lantern', image_url: file('./input.png') })\nawait img.pull('./out')\nimg`
		const planned = await runCli(['plan', '--code', '-'], {}, { stdin: script })
		expect(planned.code).toBe(0)
		expect(planned.stdout).toContain('acme:draw')
		expect(planned.stdout).toContain('$0.20 (exact)')
		expect(server.paidCount).toBe(0)
		expect(
			readdirSync(cacheDir).filter((f) => f.startsWith('derived-')),
		).toEqual([])

		const firstRun = await runCli(['run', '--code', '-'], {}, { stdin: script })
		expect(firstRun.code).toBe(0)
		expect(server.paidCount).toBe(1)
		expect(server.uploadCount).toBe(1)
		expect(
			readdirSync(join(dir, 'out')).filter((f) => f.endsWith('.png')),
		).toHaveLength(1)
		expect(
			readdirSync(cacheDir).filter((f) => f.startsWith('derived-')),
		).toEqual([])

		// Running again reuses without paying again
		const secondRun = await runCli(
			['run', '--code', '-'],
			{},
			{ stdin: script },
		)
		expect(secondRun.code).toBe(0)
		expect(server.paidCount).toBe(1)

		// What was paid for can be collected without a model catalog to download
		const [jobId] = /job_[0-9a-z]+/u.exec(firstRun.text) ?? []
		const waited = await runCli(['job.wait', `{ jobs: ['${jobId}'] }`], {
			PICA_CACHE_DIR: join(dir, 'no-catalog'),
			PICA_CATALOG_URL: 'http://127.0.0.1:9/',
		})
		expect(waited.stdout).toContain('state: done')
		expect(waited.code).toBe(0)

		// boards.db masks extension secrets even if a script mentions one in its prompt
		const leakScript = `await generate('acme:draw', { prompt: 'token ${SECRET_VAL}' })`
		const leakedRun = await runCli(
			['run', '--code', '-'],
			{},
			{ stdin: leakScript },
		)
		expect(leakedRun.code).toBe(0)
		const boardsRaw = readFileSync(join(dir, 'home', 'boards.db')).toString(
			'latin1',
		)
		expect(boardsRaw).not.toContain(SECRET_VAL)
		expect(boardsRaw).toContain('[secret]')
	})

	test('syntax and runtime errors in an extension report INVALID_CONFIG with file:line and never leak the line text', async () => {
		// Syntax error on line 2 containing a secret
		writeFileSync(
			join(dir, 'extensions', 'bad-syntax.ts'),
			`export const ok = 1\nconst s = '${SECRET_VAL}' ]]]\n`,
		)
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica } from '@celados/pica/config'\nimport './extensions/bad-syntax.ts'\nexport default definePica({})\n`,
		)
		const syn = await runCli(['config.check'])
		expect(syn.code).toBe(1)
		expect(syn.text).toContain('INVALID_CONFIG')
		expect(syn.text).toMatch(/bad-syntax\.ts:2\b/u)
		expect(syn.text).not.toContain(SECRET_VAL)
		expect(syn.text).not.toContain(']]]')

		// Runtime error on line 3 in an extension
		writeFileSync(
			join(dir, 'extensions', 'bad-runtime.ts'),
			`const a = 1\nconst secret = '${SECRET_VAL}'\nexport const boom = unknownIdent + a\n`,
		)
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica } from '@celados/pica/config'\nimport './extensions/bad-runtime.ts'\nexport default definePica({})\n`,
		)
		const rt = await runCli(['config.check'])
		expect(rt.code).toBe(1)
		expect(rt.text).toContain('INVALID_CONFIG')
		expect(rt.text).toMatch(/bad-runtime\.ts:3\b/u)
		expect(rt.text).not.toContain(SECRET_VAL)
		expect(rt.text).not.toContain('unknownIdent')

		// A wrong import name, in the config and in a file it imports
		writeFileSync(
			join(dir, 'extensions', 'bad-import.ts'),
			`import { defineVendor } from '@celados/pica/extension'\nexport const x = defineVendor\n`,
		)
		for (const [code, name, has] of [
			[
				`import { defineConfig } from '@celados/pica/config'\nexport default defineConfig({})\n`,
				'defineConfig',
				'definePica, fal, higgsfield, r2',
			],
			[
				`import { definePica } from '@celados/pica/config'\nimport './extensions/bad-import.ts'\nexport default definePica({})\n`,
				'defineVendor',
				'defineProvider, file, output, v',
			],
		] as const) {
			writeFileSync(join(dir, 'pica.config.ts'), code)
			const wrong = await runCli(['config.check'])
			expect(wrong.code).toBe(1)
			expect(wrong.text).toContain(`imports '${name}' from`)
			expect(wrong.text).toContain(`it has ${has}`)
		}
	})

	test('broken config lets query read catalog models with builtins and explicitly warns extension models are missing', async () => {
		seedLocalCatalog()

		writeFileSync(join(dir, 'pica.config.ts'), 'export default {{{')
		const res = await runCli([
			'query',
			'--sql',
			'SELECT count(*) AS n FROM models',
		])
		expect(res.code).toBe(0)
		expect(res.stdout).toContain('n: 1')
		expect(res.stdout).toContain('extension models')
	})

	test('built CLI errors never point into dist/pica: config validation, missing default export, and extension in another folder', async () => {
		// 1. budget.perRunUsd: -1 -> names pica.config.ts, never dist/pica
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal } from '@celados/pica/config'
export default definePica({
	providers: [fal({ apiKey: 'env:FAL_KEY' })],
	budget: { perRunUsd: -1 },
})
`,
		)
		const negBudget = await runCli(['config.check'])
		expect(negBudget.code).toBe(1)
		expect(negBudget.text).toContain('INVALID_CONFIG')
		expect(negBudget.text).toContain('pica.config.ts')
		expect(negBudget.text).not.toContain('dist/pica')

		// 2. Unknown key -> names pica.config.ts, never dist/pica
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica } from '@celados/pica/config'
export default definePica({ unknownOption: 1 } as never)
`,
		)
		const badKey = await runCli(['config.check'])
		expect(badKey.code).toBe(1)
		expect(badKey.text).toContain('INVALID_CONFIG')
		expect(badKey.text).toContain('pica.config.ts')
		expect(badKey.text).not.toContain('dist/pica')

		// 3. Missing default export -> names pica.config.ts with NO line number, never dist/pica
		writeFileSync(join(dir, 'pica.config.ts'), `export const x = 1\n`)
		const noDefault = await runCli(['config.check'])
		expect(noDefault.code).toBe(1)
		expect(noDefault.text).toContain('INVALID_CONFIG')
		expect(noDefault.text).toContain('pica.config.ts:')
		expect(noDefault.text).not.toMatch(/pica\.config\.ts:\d+/u)
		expect(noDefault.text).not.toContain('dist/pica')

		// 4. Extension in a DIFFERENT folder than pica.config.ts -> names that file and line, never dist/pica
		const otherDir = mkdtempSync(join(tmpdir(), 'pica-ext-other-'))
		try {
			const extPath = join(otherDir, 'external-ext.ts')
			writeFileSync(
				extPath,
				`const keep = 1\nconst secret = '${SECRET_VAL}'\nexport const broken = missingGlobal + keep\n`,
			)
			writeFileSync(
				join(dir, 'pica.config.ts'),
				`import { definePica } from '@celados/pica/config'
import '${extPath}'
export default definePica({})
`,
			)
			const otherErr = await runCli(['config.check'])
			expect(otherErr.code).toBe(1)
			expect(otherErr.text).toContain('INVALID_CONFIG')
			expect(otherErr.text).toMatch(/external-ext\.ts:3\b/u)
			expect(otherErr.text).not.toContain('dist/pica')
			expect(otherErr.text).not.toContain(SECRET_VAL)
		} finally {
			rmSync(otherDir, { recursive: true, force: true })
		}
	})

	test('allows node builtins and installed packages, while built CLI never auto-installs missing packages', async () => {
		chmodSync(BIN, 0o755)

		// 1. node:fs and a locally installed package in node_modules both load cleanly
		writeWorkingExtension('acme')
		mkdirSync(join(dir, 'node_modules', 'local-pica-helper'), {
			recursive: true,
		})
		writeFileSync(
			join(dir, 'node_modules', 'local-pica-helper', 'package.json'),
			JSON.stringify({ name: 'local-pica-helper', main: 'index.js' }),
		)
		writeFileSync(
			join(dir, 'node_modules', 'local-pica-helper', 'index.js'),
			`export const rate = 0.02\n`,
		)
		writeFileSync(join(dir, 'key.txt'), `${SECRET_VAL}\n`)
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { readFileSync } from 'node:fs'
import { definePica } from '@celados/pica/config'
import { rate } from 'local-pica-helper'
import { acme } from './extensions/acme.ts'

const key = readFileSync('${join(dir, 'key.txt')}', 'utf8').trim()
export default definePica({
	providers: [acme({ apiKey: key, usdPerCredit: rate })],
})
`,
		)
		const okBuiltins = await runCli(['config.check'], {}, { directExec: true })
		expect(okBuiltins.code).toBe(0)
		expect(okBuiltins.stdout).toContain('acme:main')

		// 2. Missing package in extension -> INVALID_CONFIG with file:line, clear message, never downloads from npm, never leaks line text
		writeFileSync(
			join(dir, 'extensions', 'npm-dep.ts'),
			`import { defineProvider } from '@celados/pica/extension'
import odd from 'is-odd-nonexistent-pica-test-pkg' // ${SECRET_VAL}
export const x = [defineProvider, odd]
`,
		)
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica } from '@celados/pica/config'
import './extensions/npm-dep.ts'
export default definePica({})
`,
		)
		const missingStatic = await runCli(
			['config.check'],
			{},
			{ directExec: true },
		)
		expect(missingStatic.code).toBe(1)
		expect(missingStatic.text).toContain('INVALID_CONFIG')
		expect(missingStatic.text).toMatch(/npm-dep\.ts:2\b/u)
		expect(missingStatic.text).toContain(
			"Cannot find package 'is-odd-nonexistent-pica-test-pkg'. Pica never installs packages; install it next to the config.",
		)
		expect(missingStatic.text).not.toContain('Resolving')
		expect(missingStatic.text).not.toContain(SECRET_VAL)

		// 3. Dynamic non-literal import in released dist/pica also fails without auto-installing
		writeFileSync(
			join(dir, 'extensions', 'dyn-dep.ts'),
			`const pkg = 'is-' + 'odd-nonexistent-pica-test-pkg'
await import(pkg)
export const x = 1
`,
		)
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica } from '@celados/pica/config'
import './extensions/dyn-dep.ts'
export default definePica({})
`,
		)
		const missingDyn = await runCli(['config.check'], {}, { directExec: true })
		expect(missingDyn.code).toBe(1)
		expect(missingDyn.text).toContain('INVALID_CONFIG')
		expect(missingDyn.text).toContain(
			"Cannot find package 'is-odd-nonexistent-pica-test-pkg'. Pica never installs packages; install it next to the config.",
		)
		expect(missingDyn.text).not.toContain('Resolving')
	})
})
