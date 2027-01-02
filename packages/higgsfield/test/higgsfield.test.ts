import type { InputFile, Ticket, Wire } from '@celados/pica-core/provider'
import type { CallOutcome, McpCall } from '@celados/pica-mcpx/transport'

import { describe, expect, test } from 'bun:test'

import { createHiggsfieldProvider, type FetchLike } from '../src/provider.ts'
import { checkedCall, misfitsOf, rehearseHiggsfield } from '../src/rehearsal.ts'
import fixtures from './fixtures/higgsfield-samples.json' with { type: 'json' }
import tools from './fixtures/higgsfield-tools.json' with { type: 'json' }

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const JOB_UUID_1 = '11111111-1111-4111-8111-111111111111'
const MEDIA_UUID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MEDIA_UUID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USD_PER_CREDIT = 0.02

const ESTIMATES = fixtures.estimates as Record<string, Record<string, unknown>>
const STATUSES = fixtures.jobStatuses as Record<string, Record<string, unknown>>

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(bytes)
			controller.close()
		},
	})
}

function makeInputFile(
	sha256: string,
	bytes: Uint8Array,
	options: {
		contentType?: string
		sign?: (ttlSeconds: number) => Promise<string>
	} = {},
): InputFile {
	return {
		sha256,
		contentType: options.contentType ?? 'image/png',
		size: bytes.byteLength,
		open: async () => streamOf(bytes),
		...(options.sign ? { sign: options.sign } : {}),
	}
}

function fixtureCall(
	overrides: (
		tool: string,
		input: Record<string, unknown>,
		signal: AbortSignal,
	) => Promise<CallOutcome> | CallOutcome | null = () => null,
): {
	call: McpCall
	recorded: { tool: string; input: Record<string, unknown> }[]
} {
	const recorded: { tool: string; input: Record<string, unknown> }[] = []
	const call: McpCall = async (tool, input, signal) => {
		recorded.push({ tool, input })
		const custom = await overrides(tool, input, signal)
		if (custom) return custom
		if (tool === 'balance') {
			return { kind: 'ok', value: { items: [{ id: 'nano_banana_3' }] } }
		}
		if (tool.startsWith('estimate_') && tool.endsWith('_cost')) {
			const params = input.params as Record<string, unknown>
			const id = String(params?.model ?? '')
			if (id === 'topaz_image') {
				return {
					kind: 'tool_error',
					message:
						"[account acct-a] Error estimating cost: topaz_image backend request failed (422): job_type 'topaz_image' does not support alpha v2 cost estimation",
				}
			}
			if (id === 'audio_dubbing') {
				return {
					kind: 'tool_error',
					message:
						'[account acct-a] Invalid request: audio_dubbing cannot be priced without its media in params.medias (roles: audio, image, video). No job submitted.',
				}
			}
			const est = ESTIMATES[id]
			if (est) return { kind: 'ok', value: est }
			return {
				kind: 'tool_error',
				message: `[account acct-a] Invalid request: unknown model "${id}".`,
			}
		}
		return { kind: 'tool_error', message: `Unexpected tool call: ${tool}` }
	}
	return { call: checkedCall(tools, call), recorded }
}

describe('the real tools', () => {
	test('take every call Pica makes', async () => {
		const calls = await rehearseHiggsfield()
		expect([...new Set(calls.map(({ tool }) => tool))].sort()).toEqual(
			Object.keys(tools).sort(),
		)
		expect(misfitsOf(tools, calls)).toEqual([])
	})

	test('a value of another form than the vendor asks for is named', async () => {
		const calls = await rehearseHiggsfield()
		const schemas = structuredClone(tools) as Record<string, unknown>
		const image = schemas.generate_image as {
			properties: { context: { pattern?: string } }
		}
		image.properties.context.pattern = '^user:'
		expect(misfitsOf(schemas as typeof tools, calls).join()).toContain('^user:')
	})

	test('a field the vendor starts to ask for is named', async () => {
		const changed = {
			...tools,
			balance: { type: 'object', properties: {}, required: ['reason'] },
		}
		expect(misfitsOf(changed, await rehearseHiggsfield())).toEqual([
			expect.stringMatching(/higgsfield\.balance: .*reason/u),
		])
	})
})

describe('prepare and measure', () => {
	test('quotes image, video, audio and 3d via estimate_*_cost into core credit rate card without models_explore', async () => {
		const { call, recorded } = fixtureCall()
		const provider = createHiggsfieldProvider({
			account: 'acct-a',
			call,
			usdPerCredit: USD_PER_CREDIT,
			now: () => new Date('2026-12-29T00:00:00Z'),
		})

		const imgPrep = await provider.prepare(
			{
				model: 'nano_banana_3',
				take: 0,
				input: { prompt: 'red apple', resolution: '2k' },
				files: {},
				category: 'image',
			},
			AbortSignal.timeout(5000),
		)
		expect(imgPrep.price?.rateCard).toEqual({
			version: 'hf:nano_banana_3:2026-12-29',
			source: {
				provider: 'hf',
				url: 'https://higgsfield.ai/models/nano_banana_3',
				verifiedAt: '2026-12-29',
			},
			baseUsd: 0,
			rates: [{ meter: 'credit', unitUsd: USD_PER_CREDIT }],
		})
		// 0.75 credits * $0.02 = $0.015 = 15_000_000 nano-USD
		expect(imgPrep.price?.quote).toEqual({
			nanoUsd: 15_000_000,
			rateVersion: 'hf:nano_banana_3:2026-12-29',
			usage: [{ meter: 'credit', quantity: 0.75 }],
			bound: 'exact',
		})
		const imgEstCall = recorded.find(
			(entry) => entry.tool === 'estimate_image_cost',
		)
		expect(imgEstCall?.input).toEqual({
			context: expect.any(String),
			params: {
				prompt: 'red apple',
				resolution: '2k',
				model: 'nano_banana_3',
				use_unlim: false,
			},
		})

		const audPrep = await provider.prepare(
			{
				model: 'seed_audio',
				take: 0,
				input: { prompt: 'hello world' },
				files: {},
				category: 'audio',
			},
			AbortSignal.timeout(5000),
		)
		expect(audPrep.price?.quote.nanoUsd).toBe(2_000_000)
		const audEstCall = recorded.find(
			(entry) => entry.tool === 'estimate_audio_cost',
		)!
		expect((audEstCall.input.params as Record<string, unknown>).use_unlim).toBe(
			false,
		)

		// Video with unuploaded `$file` strips files before estimate and marks bound='estimate'.
		const vidPrep = await provider.prepare(
			{
				model: 'seedance_2_6',
				take: 0,
				input: {
					prompt: 'animate',
					mode: 'omni_reference',
					medias: [{ value: { $file: SHA_A }, role: 'start_image' }],
				},
				files: {},
				category: 'video',
			},
			AbortSignal.timeout(5000),
		)
		expect(vidPrep.price?.quote.nanoUsd).toBe(700_000_000)
		expect(vidPrep.price?.quote.bound).toBe('estimate')
		const vidEstCall = recorded.find(
			(entry) => entry.tool === 'estimate_video_cost',
		)!
		expect(
			(vidEstCall.input.params as Record<string, unknown>).medias,
		).toBeUndefined()

		// 3D estimate omits `use_unlim`.
		const d3Prep = await provider.prepare(
			{
				model: 'meshy_v7_image_to_3d',
				take: 0,
				input: {
					medias: [{ value: { $file: SHA_A }, role: 'image_references' }],
				},
				files: {},
				category: '3d',
			},
			AbortSignal.timeout(5000),
		)
		expect(d3Prep.price?.quote.nanoUsd).toBe(590_000_000)
		expect(d3Prep.price?.quote.bound).toBe('estimate')
		const d3EstCall = recorded.find(
			(entry) => entry.tool === 'estimate_3d_cost',
		)!
		expect(
			(d3EstCall.input.params as Record<string, unknown>).use_unlim,
		).toBeUndefined()

		// Measure uses frozen credit rate card when providerUsage.credits is given.
		expect(
			provider.measure(
				imgPrep.price!,
				{ model: 'nano_banana_3', take: 0, input: {}, files: {} },
				{ files: [], providerUsage: { credits: 1.5 } },
			),
		).toBe(30_000_000)
		expect(
			provider.measure(
				imgPrep.price!,
				{ model: 'nano_banana_3', take: 0, input: {}, files: {} },
				{ files: [] },
			),
		).toBeNull()
	})

	test('returns price: null when Higgsfield has no estimate for the model or needs uploaded media first', async () => {
		const { call } = fixtureCall()
		const provider = createHiggsfieldProvider({
			account: 'acct-a',
			call,
			usdPerCredit: USD_PER_CREDIT,
		})

		const topaz = await provider.prepare(
			{
				model: 'topaz_image',
				take: 0,
				input: {},
				files: {},
				category: 'image',
			},
			AbortSignal.timeout(5000),
		)
		expect(topaz.price).toBeNull()

		const dub = await provider.prepare(
			{
				model: 'audio_dubbing',
				take: 0,
				input: {
					prompt: 'dub',
					target_language: 'fr',
					medias: [{ value: { $file: SHA_A }, role: 'audio' }],
				},
				files: {},
				category: 'audio',
			},
			AbortSignal.timeout(5000),
		)
		expect(dub.price).toBeNull()
	})
})

test('a free read that hangs ends at its own limit, long before the run does', async () => {
	const provider = createHiggsfieldProvider({
		account: 'acct-a',
		call: (_tool, _input, signal) =>
			new Promise((resolve) => {
				signal.addEventListener('abort', () =>
					resolve({ kind: 'uncertain', code: 'ABORTED', message: 'aborted' }),
				)
			}),
		usdPerCredit: USD_PER_CREDIT,
		readTimeoutMs: 20,
	})
	const { signal } = new AbortController()
	const late = 'did not answer within 0.02 s'
	await expect(
		provider.prepare(
			{
				model: 'nano_banana_pro',
				take: 0,
				input: {},
				files: {},
				category: 'image',
			},
			signal,
		),
	).rejects.toThrow(late)
	expect(await provider.balance(signal)).toMatchObject({
		kind: 'no_answer',
		reason: expect.stringContaining(late),
	})
	expect(await provider.poll({}, { id: JOB_UUID_1 }, signal)).toMatchObject({
		kind: 'no_answer',
		reason: expect.stringContaining(late),
	})
})

describe('submit', () => {
	test('uploads files (media_upload -> PUT -> media_confirm), deduplicates per sha256, sets use_unlim: false, and calls generate synchronously after turn.send', async () => {
		const imgBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4])
		const texBytes = new Uint8Array([10, 20, 30, 40])
		const putLog: { url: string; contentType: string; bytes: number }[] = []
		let sendCalled = false
		let microtaskRan = false
		let syncAtGenerate = false
		const capturedWires: Wire[] = []
		let uploadCount = 0

		const { call, recorded } = fixtureCall((tool, input) => {
			if (tool === 'media_upload') {
				uploadCount += 1
				const id = uploadCount === 1 ? MEDIA_UUID_A : MEDIA_UUID_B
				return {
					kind: 'ok',
					value: {
						uploads: [
							{
								upload_url: `https://upload.example.test/put/${uploadCount}`,
								media_id: id,
								url: `https://cdn.example.test/uploads/${id}.png`,
							},
						],
					},
				}
			}
			if (tool === 'media_confirm') {
				const id = String(input.media_id)
				return {
					kind: 'ok',
					value: { results: [{ media_id: id, status: 'uploaded' }] },
				}
			}
			if (tool === 'generate_image') {
				syncAtGenerate = sendCalled && !microtaskRan
				return {
					kind: 'ok',
					value: { results: [{ id: JOB_UUID_1, status: 'pending' }] },
				}
			}
			return null
		})

		const mockFetch: FetchLike = async (input, init) => {
			const url = typeof input === 'string' ? input : input.toString()
			const headers = new Headers(init?.headers)
			const body = init?.body as Uint8Array
			putLog.push({
				url,
				contentType: headers.get('content-type') ?? '',
				bytes: body.byteLength,
			})
			return new Response(null, { status: 200 })
		}

		const provider = createHiggsfieldProvider({
			account: 'acct-a',
			call,
			usdPerCredit: USD_PER_CREDIT,
			fetch: mockFetch,
		})

		const res = await provider.submit(
			{
				model: 'nano_banana_3',
				outputType: 'image',
				input: {
					prompt: 'combine refs',
					medias: [
						{ value: { $file: SHA_A }, role: 'image_references' },
						{ value: { $file: SHA_A }, role: 'mask' },
						{ value: { $file: SHA_B }, role: 'image_references' },
					],
				},
			},
			{
				attemptId: 'att_sync_1',
				files: {
					[SHA_A]: makeInputFile(SHA_A, imgBytes, { contentType: 'image/png' }),
					[SHA_B]: makeInputFile(SHA_B, texBytes, {
						contentType: 'image/jpeg',
					}),
				},
				signal: new AbortController().signal,
				send(wire) {
					sendCalled = true
					capturedWires.push(wire)
					queueMicrotask(() => {
						microtaskRan = true
					})
				},
			},
		)

		expect(syncAtGenerate).toBe(true)
		expect(res).toEqual({
			kind: 'accepted',
			ticket: { id: JOB_UUID_1 },
		})
		// SHA_A appeared twice, uploaded once; SHA_B uploaded once.
		expect(uploadCount).toBe(2)
		expect(putLog).toEqual([
			{
				url: 'https://upload.example.test/put/1',
				contentType: 'image/png',
				bytes: 8,
			},
			{
				url: 'https://upload.example.test/put/2',
				contentType: 'image/jpeg',
				bytes: 4,
			},
		])

		const genCall = recorded.find((entry) => entry.tool === 'generate_image')!
		expect(genCall.input).toEqual({
			context: expect.any(String),
			params: {
				prompt: 'combine refs',
				model: 'nano_banana_3',
				use_unlim: false,
				medias: [
					{ value: MEDIA_UUID_A, role: 'image_references' },
					{ value: MEDIA_UUID_A, role: 'mask' },
					{ value: MEDIA_UUID_B, role: 'image_references' },
				],
			},
		})
		expect(capturedWires[0]).toEqual({
			model: 'nano_banana_3',
			outputType: 'image',
			tool: 'generate_image',
			input: {
				prompt: 'combine refs',
				medias: [
					{ value: MEDIA_UUID_A, role: 'image_references' },
					{ value: MEDIA_UUID_A, role: 'mask' },
					{ value: MEDIA_UUID_B, role: 'image_references' },
				],
			},
		})
	})

	test('reads the balance before the gate and stops without calling turn.send when probe fails', async () => {
		let sendCalls = 0
		let generateCalls = 0
		const { call, recorded } = fixtureCall((tool) => {
			if (tool === 'balance') {
				return {
					kind: 'not_run',
					reason: 'auth',
					code: 'REAUTH_REQUIRED',
					message: 'sign in again',
				}
			}
			if (tool === 'generate_image') {
				generateCalls += 1
				return {
					kind: 'ok',
					value: { results: [{ id: JOB_UUID_1, status: 'pending' }] },
				}
			}
			return null
		})
		const provider = createHiggsfieldProvider({
			account: 'acct-a',
			call,
			usdPerCredit: USD_PER_CREDIT,
		})

		const res = await provider.submit(
			{
				model: 'nano_banana_3',
				outputType: 'image',
				input: { prompt: 'probe check' },
			},
			{
				attemptId: 'att_probe_fail',
				files: {},
				signal: new AbortController().signal,
				send() {
					sendCalls += 1
				},
			},
		)
		expect(res).toEqual({ kind: 'account', message: 'sign in again' })
		expect(sendCalls).toBe(0)
		expect(generateCalls).toBe(0)
		expect(recorded.map((e) => e.tool)).toEqual(['balance'])
	})

	test('sends nothing when turn.send throws', async () => {
		let generateCalls = 0
		const { call } = fixtureCall((tool) => {
			if (tool === 'generate_image') {
				generateCalls += 1
				return {
					kind: 'ok',
					value: { results: [{ id: JOB_UUID_1, status: 'pending' }] },
				}
			}
			return null
		})
		const provider = createHiggsfieldProvider({
			account: 'acct-a',
			call,
			usdPerCredit: USD_PER_CREDIT,
		})

		await expect(
			provider.submit(
				{
					model: 'nano_banana_3',
					outputType: 'image',
					input: { prompt: 'blocked' },
				},
				{
					attemptId: 'att_blocked',
					files: {},
					signal: new AbortController().signal,
					send() {
						throw new Error('attempt dismissed')
					},
				},
			),
		).rejects.toThrow('attempt dismissed')
		expect(generateCalls).toBe(0)
	})

	test('turn.signal aborts pre-gate upload but does not abort an already-sent generate call', async () => {
		// Pre-gate abort stops before upload or send.
		const preAbort = new AbortController()
		preAbort.abort(new Error('cancelled early'))
		let sendCalls = 0
		let toolCalls = 0

		const provider1 = createHiggsfieldProvider({
			account: 'acct-a',
			call: async () => {
				toolCalls += 1
				return { kind: 'ok', value: {} }
			},
			usdPerCredit: USD_PER_CREDIT,
		})

		await expect(
			provider1.submit(
				{
					model: 'nano_banana_3',
					outputType: 'image',
					input: {
						medias: [{ value: { $file: SHA_A }, role: 'image_references' }],
					},
				},
				{
					attemptId: 'att_pre',
					files: { [SHA_A]: makeInputFile(SHA_A, new Uint8Array([1, 2])) },
					signal: preAbort.signal,
					send() {
						sendCalls += 1
					},
				},
			),
		).rejects.toThrow('cancelled early')
		expect(sendCalls).toBe(0)
		expect(toolCalls).toBe(0)

		// Post-gate abort leaves the in-flight generate call's signal intact.
		const postAbort = new AbortController()
		let generateSignalAborted = false
		let resolveGenerate!: (outcome: CallOutcome) => void
		let markStarted!: () => void
		const started = new Promise<void>((resolve) => {
			markStarted = resolve
		})

		const provider2 = createHiggsfieldProvider({
			account: 'acct-a',
			call: (tool, _input, signal) => {
				if (tool === 'balance') {
					return Promise.resolve({ kind: 'ok', value: { items: [] } })
				}
				signal.addEventListener('abort', () => {
					generateSignalAborted = true
				})
				markStarted()
				return new Promise<CallOutcome>((resolve) => {
					resolveGenerate = resolve
				})
			},
			usdPerCredit: USD_PER_CREDIT,
		})

		const pending = provider2.submit(
			{
				model: 'nano_banana_3',
				outputType: 'image',
				input: { prompt: 'keep going' },
			},
			{
				attemptId: 'att_post',
				files: {},
				signal: postAbort.signal,
				send() {},
			},
		)

		await started
		postAbort.abort(new Error('turn timed out'))
		expect(generateSignalAborted).toBe(false)

		resolveGenerate({
			kind: 'ok',
			value: { results: [{ id: JOB_UUID_1, status: 'pending' }] },
		})

		const outcome = await pending
		expect(outcome).toEqual({ kind: 'accepted', ticket: { id: JOB_UUID_1 } })
		expect(generateSignalAborted).toBe(false)
	})

	// Only these words say that nothing was taken; whatever speaks of something
	// breaking on the way may have been paid for.
	test.each([
		['timeout waiting for concurrent job status', 'unknown'],
		['Connection reset while reading concurrent limit', 'unknown'],
		['Job started, but failed to record billing', 'unknown'],
		['Internal error after credits balance was updated', 'unknown'],
		['upstream unavailable: validation failed downstream', 'unknown'],
		['draw backend request failed (502): rate limit', 'unknown'],
		['your concurrent jobs are listed below', 'unknown'],
		['see billing for this job', 'unknown'],
		['Timed out checking media. No job submitted.', 'rejected'],
		['Too many concurrent generations', 'busy'],
		['Concurrent job limit reached', 'busy'],
		['Rate limit exceeded', 'busy'],
		['Insufficient credits: need 5, balance is 0', 'account'],
		['Invalid request: unknown model "x"', 'rejected'],
	] as const)('"%s" is %s', async (message, kind) => {
		const { call } = fixtureCall((tool) =>
			tool === 'generate_image' ? { kind: 'tool_error', message } : null,
		)
		const provider = createHiggsfieldProvider({
			account: 'a',
			usdPerCredit: USD_PER_CREDIT,
			call,
		})
		const signal = new AbortController().signal
		const { request } = await provider.prepare(
			{
				model: 'nano_banana_3',
				input: { prompt: 'a' },
				files: {},
				take: 0,
				category: 'image',
			},
			signal,
		)
		const answer = await provider.submit(request, {
			attemptId: 'att_1',
			files: {},
			signal,
			send: () => {},
		})
		expect(answer.kind).toBe(kind)
	})

	test.each([
		[
			'throws',
			() => {
				throw new Error('gone')
			},
		],
		['rejects', async () => await Promise.reject(new Error('gone'))],
	] as const)(
		'a call that %s once sent may have been paid for',
		async (_, fail) => {
			const { call } = fixtureCall()
			const provider = createHiggsfieldProvider({
				account: 'a',
				usdPerCredit: USD_PER_CREDIT,
				call: (tool, input, signal) =>
					tool === 'generate_image' ? fail() : call(tool, input, signal),
			})
			const { signal } = new AbortController()
			const { request } = await provider.prepare(
				{
					model: 'nano_banana_3',
					input: { prompt: 'a' },
					files: {},
					take: 0,
					category: 'image',
				},
				signal,
			)
			let sent = 0
			const answer = await provider.submit(request, {
				attemptId: 'att_1',
				files: {},
				signal,
				send: () => {
					sent += 1
				},
			})
			expect(answer).toEqual({ kind: 'unknown', reason: 'gone' })
			expect(sent).toBe(1)
		},
	)

	test('jobs sent side by side do not spend the same credits', async () => {
		let credits = 1
		let sent = 0
		const provider = createHiggsfieldProvider({
			account: 'a',
			usdPerCredit: USD_PER_CREDIT,
			call: async (tool) => {
				await Bun.sleep(1)
				if (tool === 'estimate_image_cost')
					return { kind: 'ok', value: { cost: { credits: 0.5 } } }
				if (tool === 'balance') return { kind: 'ok', value: { credits } }
				sent += 1
				credits -= 0.5
				return {
					kind: 'ok',
					value: { results: [{ id: JOB_UUID_1, status: 'pending' }] },
				}
			},
		})
		const { signal } = new AbortController()
		const { request } = await provider.prepare(
			{
				model: 'nano_banana_3',
				input: { prompt: 'a' },
				files: {},
				take: 0,
				category: 'image',
			},
			signal,
		)
		const submit = async () =>
			await provider.submit(request, {
				attemptId: 'att_1',
				files: {},
				signal,
				send: () => {},
			})
		const answers = await Promise.all(Array.from({ length: 5 }, submit))
		expect(answers.map(({ kind }) => kind).toSorted()).toEqual([
			'accepted',
			'accepted',
			'account',
			'account',
			'account',
		])
		expect(sent).toBe(2)
		// Once more is there, what was already sent does not count against it.
		credits = 0.5
		expect((await submit()).kind).toBe('accepted')
	})

	test('maps every submit outcome: accepted, account, busy, rejected, unknown (and never retries unknown)', async () => {
		const cases: [
			string,
			CallOutcome,
			'accepted' | 'account' | 'busy' | 'rejected' | 'unknown',
		][] = [
			[
				'accepted',
				{
					kind: 'ok',
					value: { results: [{ id: JOB_UUID_1, status: 'pending' }] },
				},
				'accepted',
			],
			// The next two texts are the vendor's own, recorded 2026-12-30.
			[
				'a media id of another account',
				{
					kind: 'tool_error',
					message:
						'[account a] Error starting generation: gpt_image_2_5 backend request failed (404): Media input not found. Pass a media_id returned by media_upload/media_import_url after it is confirmed\nRequest ID: 71de753f',
				},
				'rejected',
			],
			[
				'an unknown model',
				{
					kind: 'tool_error',
					message:
						'[account a] Invalid request: unknown model "no_such_model". Use models_explore(action:\'list\') to see available models.',
				},
				'rejected',
			],
			[
				'their backend broke, whatever the text says',
				{
					kind: 'tool_error',
					message:
						'Error starting generation: soul_2 backend request failed (503): too many requests',
				},
				'unknown',
			],
			[
				'out of credits tool error',
				{
					kind: 'tool_error',
					message:
						'Insufficient credits: need 35, balance is 2. Recovery: show_plans_and_credits',
				},
				'account',
			],
			[
				'signed out REAUTH_REQUIRED',
				{
					kind: 'not_run',
					reason: 'auth',
					code: 'REAUTH_REQUIRED',
					message: 'higgsfield must sign in again',
				},
				'account',
			],
			[
				'mcpx binary missing',
				{
					kind: 'not_run',
					reason: 'missing',
					code: 'ENOENT',
					message: 'mcpx executable not found',
				},
				'account',
			],
			[
				'concurrency limit tool error',
				{
					kind: 'tool_error',
					message: 'Too many concurrent generations. Please try again later.',
				},
				'busy',
			],
			[
				'connect failure before dispatch',
				{
					kind: 'not_run',
					reason: 'connect',
					code: 'SERVER_UNREACHABLE',
					message: 'ECONNREFUSED connecting to higgsfield',
				},
				'busy',
			],
			[
				'bad params tool error',
				{
					kind: 'tool_error',
					message:
						'Invalid request: resolution: value "999k" not in allowed options [1k, 2k, 4k, 8k]. No job submitted.',
				},
				'rejected',
			],
			[
				'local mcpx INVALID_ARGUMENTS',
				{
					kind: 'not_run',
					reason: 'invalid',
					code: 'INVALID_ARGUMENTS',
					message: 'input.context is required',
				},
				// The tool changed, not the request: never kept as final.
				'account',
			],
			[
				'unlim_choice question returned as ok',
				{
					kind: 'ok',
					value: { unlim_choice: { question: 'Use unlimited?' } },
				},
				'rejected',
			],
			[
				'transport timeout -> uncertain -> unknown',
				{
					kind: 'uncertain',
					code: 'MCP_TIMEOUT',
					message: 'Runtime Call timed out.',
				},
				'unknown',
			],
			[
				'connection reset mid-call -> uncertain -> unknown',
				{
					kind: 'uncertain',
					code: 'MCP_CALL_FAILED',
					message: 'ECONNRESET: socket closed unexpectedly',
				},
				'unknown',
			],
			[
				'ambiguous 500 tool error -> unknown',
				{
					kind: 'tool_error',
					message: 'Internal upstream error (502)',
				},
				'unknown',
			],
			[
				'ok response without job id -> unknown',
				{
					kind: 'ok',
					value: { message: 'submitted' },
				},
				'unknown',
			],
		]

		for (const entry of cases) {
			const label = entry[0]
			const toolOutcome = entry[1]
			const expectedKind = entry[2]
			let calls = 0
			const provider = createHiggsfieldProvider({
				account: 'acct-a',
				call: async (tool) => {
					if (tool === 'balance') {
						return { kind: 'ok', value: { items: [] } }
					}
					calls += 1
					return toolOutcome
				},
				usdPerCredit: USD_PER_CREDIT,
			})
			const res = await provider.submit(
				{
					model: 'nano_banana_3',
					outputType: 'image',
					input: { prompt: label },
				},
				{
					attemptId: `att_${label}`,
					files: {},
					signal: new AbortController().signal,
					send() {},
				},
			)
			expect(res.kind, label).toBe(expectedKind)
			// Never retried inside submit.
			expect(calls, label).toBe(1)
		}
	})

	test('uses file.sign for URL fields like texture_image_url while still uploading medias[].value to the account', async () => {
		const rawBytes = new Uint8Array([1, 2, 3, 4])
		let signCalls = 0
		let uploadCalls = 0

		const { call, recorded } = fixtureCall((tool, input) => {
			if (tool === 'media_upload') {
				uploadCalls += 1
				return {
					kind: 'ok',
					value: {
						uploads: [
							{
								upload_url: 'https://upload.example.test/put/3d-1',
								media_id: MEDIA_UUID_A,
							},
						],
					},
				}
			}
			if (tool === 'media_confirm') {
				return { kind: 'ok', value: { media_id: input.media_id } }
			}
			if (tool === 'generate_3d') {
				return {
					kind: 'ok',
					value: { results: [{ id: JOB_UUID_1, status: 'pending' }] },
				}
			}
			return null
		})

		const provider = createHiggsfieldProvider({
			account: 'acct-a',
			call,
			usdPerCredit: USD_PER_CREDIT,
			fetch: async () => new Response(null, { status: 200 }),
		})

		const res = await provider.submit(
			{
				model: 'meshy_v7_image_to_3d',
				outputType: '3d',
				input: {
					medias: [{ value: { $file: SHA_A }, role: 'image_references' }],
					texture_image_url: { $file: SHA_B },
				},
			},
			{
				attemptId: 'att_3d',
				files: {
					[SHA_A]: makeInputFile(SHA_A, rawBytes),
					[SHA_B]: makeInputFile(SHA_B, rawBytes, {
						sign: async () => {
							signCalls += 1
							return 'https://signed.example.test/tex.png'
						},
					}),
				},
				signal: new AbortController().signal,
				send() {},
			},
		)

		expect(res).toEqual({ kind: 'accepted', ticket: { id: JOB_UUID_1 } })
		expect(uploadCalls).toBe(1)
		expect(signCalls).toBe(1)
		const genCall = recorded.find((entry) => entry.tool === 'generate_3d')!
		expect(genCall.input).toEqual({
			context: expect.any(String),
			params: {
				model: 'meshy_v7_image_to_3d',
				medias: [{ value: MEDIA_UUID_A, role: 'image_references' }],
				texture_image_url: 'https://signed.example.test/tex.png',
			},
		})
	})
})

describe('poll, delivery and recover', () => {
	const wire: Wire = {
		model: 'nano_banana_3',
		outputType: 'image',
		tool: 'generate_image',
		input: { prompt: 'hi' },
	}
	const ticket: Ticket = { id: JOB_UUID_1 }

	test('unpacks completed image, video and audio results without touching input URLs in params, and computes real credit cost', async () => {
		// Image: rawUrl is the file, minUrl stays an address, input media URL in params stays untouched.
		const imgProvider = createHiggsfieldProvider({
			account: 'acct-a',
			call: async () => ({ kind: 'ok', value: STATUSES.imageCompleted }),
			usdPerCredit: USD_PER_CREDIT,
		})
		const imgPolled = await imgProvider.poll(
			wire,
			ticket,
			AbortSignal.timeout(5000),
		)
		expect(imgPolled.kind).toBe('done')
		if (imgPolled.kind === 'done') {
			expect(imgPolled.files).toEqual([
				{ url: 'https://cdn.example.test/user_example/hf_sample_image.png' },
			])
			const data = imgPolled.data as Record<string, unknown>
			expect(data.results).toEqual({
				rawUrl: { $output: 0 },
				minUrl:
					'https://cdn.example.test/user_example/hf_sample_image_min.webp',
			})
			// Input URL inside params is NOT extracted as an output file.
			expect(JSON.stringify(data.params)).toContain(
				'https://inputs.example.test/user_example/aaaaaaaa.png',
			)
			expect(imgPolled.costNanoUsd).toBe(15_000_000)
			expect(imgPolled.providerUsage).toEqual({ credits: 0.75 })
		}

		// Video: 126 credits * $0.02 = $2.52 = 2_520_000_000 nano-USD.
		const vidProvider = createHiggsfieldProvider({
			account: 'acct-a',
			call: async () => ({ kind: 'ok', value: STATUSES.videoCompleted }),
			usdPerCredit: USD_PER_CREDIT,
		})
		const vidPolled = await vidProvider.poll(
			wire,
			ticket,
			AbortSignal.timeout(5000),
		)
		expect(vidPolled.kind).toBe('done')
		if (vidPolled.kind === 'done') {
			expect(vidPolled.files).toEqual([
				{ url: 'https://cdn.example.test/user_example/hf_sample_video.mp4' },
			])
			expect(vidPolled.costNanoUsd).toBe(2_520_000_000)
		}

		// Audio: rawUrl is the file, waveformUrl and durationSec kept as they are, voice preview URLs in params untouched.
		const audProvider = createHiggsfieldProvider({
			account: 'acct-a',
			call: async () => ({ kind: 'ok', value: STATUSES.audioCompleted }),
			usdPerCredit: USD_PER_CREDIT,
		})
		const audPolled = await audProvider.poll(
			wire,
			ticket,
			AbortSignal.timeout(5000),
		)
		expect(audPolled.kind).toBe('done')
		if (audPolled.kind === 'done') {
			expect(audPolled.files).toEqual([
				{ url: 'https://cdn.example.test/user_example/hf_sample_audio.wav' },
			])
			const data = audPolled.data as Record<string, unknown>
			expect(data.results).toEqual({
				rawUrl: { $output: 0 },
				waveformUrl: 'https://cdn.example.test/waveform/hf_sample_audio.json',
				durationSec: 6.56,
			})
			expect(audPolled.costNanoUsd).toBe(800_000)
			expect(audPolled.providerUsage).toEqual({
				credits: 0.04,
				duration: 6.56,
			})
		}
	})

	test('maps waiting, failed (including nsfw), and treats every failed read or unknown status as no_answer', async () => {
		const cases: [string, CallOutcome, 'waiting' | 'failed' | 'no_answer'][] = [
			[
				'queued',
				{ kind: 'ok', value: { generation: { status: 'queued' } } },
				'waiting',
			],
			[
				'in_progress',
				{ kind: 'ok', value: { generation: { status: 'in_progress' } } },
				'waiting',
			],
			['nsfw fixture', { kind: 'ok', value: STATUSES.nsfwFailed }, 'failed'],
			[
				'explicit failed with fail_reason',
				{
					kind: 'ok',
					value: {
						generation: {
							status: 'failed',
							fail_reason: 'Generation failed upstream',
						},
					},
				},
				'failed',
			],
			[
				'unrecognized status -> no_answer',
				{ kind: 'ok', value: { generation: { status: 'mystery_state' } } },
				'no_answer',
			],
			[
				'tool_error -> no_answer (never failed)',
				{
					kind: 'tool_error',
					message: 'Generation not found or not accessible',
				},
				'no_answer',
			],
			[
				'not_run auth -> no_answer (never failed)',
				{
					kind: 'not_run',
					reason: 'auth',
					code: 'REAUTH_REQUIRED',
					message: 'signed out',
				},
				'no_answer',
			],
			[
				'uncertain timeout -> no_answer (never failed)',
				{
					kind: 'uncertain',
					code: 'MCP_TIMEOUT',
					message: 'timed out',
				},
				'no_answer',
			],
		]

		for (const entry of cases) {
			const label = entry[0]
			const outcome = entry[1]
			const expected = entry[2]
			const provider = createHiggsfieldProvider({
				account: 'acct-a',
				call: async () => outcome,
				usdPerCredit: USD_PER_CREDIT,
			})
			const res = await provider.poll(wire, ticket, AbortSignal.timeout(5000))
			expect(res.kind, label).toBe(expected)
		}
	})
})
