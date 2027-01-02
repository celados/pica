import type {
	InputFile,
	SubmitTurn,
	Ticket,
	Wire,
} from '@celados/pica-core/provider'

import { sha256Hex } from '@celados/pica-core/digest'
import { describe, expect, test } from 'bun:test'

import { fetchPricing, queueBaseOf, type FetchLike } from '../src/client.ts'
import { extractFalDelivery } from '../src/delivery.ts'
import { createFalProvider } from '../src/provider.ts'

const SECRET_KEY = 'fal-super-secret-key-99999'
const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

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

function requestUrl(input: string | URL | Request): string {
	return typeof input === 'string'
		? input
		: input instanceof URL
			? input.toString()
			: input.url
}

describe('prepare', () => {
	test('a result without a file to count was not free', async () => {
		const provider = createFalProvider({
			account: 'main',
			apiKey: SECRET_KEY,
			fetch: async () => new Response('', { status: 503 }),
		})
		const request = {
			model: 'google/nano-banana-2.1',
			input: { prompt: 'a' },
			files: {},
			take: 0,
		}
		const { price } = await provider.prepare(
			request,
			new AbortController().signal,
		)
		expect(price!.quote.nanoUsd).toBeGreaterThan(0)
		expect(
			provider.measure(price!, request, { files: [], result: {} }),
		).toBeNull()
	})

	test('many that ask for one price at once read it once', async () => {
		let reads = 0
		const provider = createFalProvider({
			account: 'main',
			apiKey: async () => SECRET_KEY,
			fetch: async () => {
				reads += 1
				return Response.json({
					prices: [
						{
							endpoint_id: 'acme/draw',
							unit_price: 0.01,
							unit: 'images',
							currency: 'USD',
						},
					],
				})
			},
		})
		await Promise.all(
			Array.from({ length: 20 }, async (_, i) =>
				provider.prepare(
					{ model: 'acme/draw', input: { prompt: `${i}` }, files: {}, take: 0 },
					new AbortController().signal,
				),
			),
		)
		expect(reads).toBe(1)
	})

	test('uses inputSchema defaults from the catalog request without fetching OpenAPI', async () => {
		const urls: string[] = []
		const provider = createFalProvider({
			account: 'main',
			apiKey: SECRET_KEY,
			fetch: async (input) => {
				urls.push(requestUrl(input))
				return Response.json({
					prices: [
						{
							endpoint_id: 'fal-ai/flux/dev',
							unit_price: 0.025,
							unit: 'image',
							currency: 'USD',
						},
					],
				})
			},
			now: () => new Date('2026-12-29T00:00:00Z'),
		})
		const prepared = await provider.prepare(
			{
				model: 'fal-ai/flux/dev',
				take: 0,
				input: { prompt: 'a tree' },
				files: {},
				inputSchema: {
					type: 'object',
					properties: {
						prompt: { type: 'string' },
						num_images: { type: 'integer', default: 2 },
					},
				},
			},
			AbortSignal.timeout(5000),
		)
		expect(urls).toHaveLength(1)
		expect(urls[0]).toContain('/models/pricing')
		expect(prepared.price?.quote.bound).toBe('estimate')
		expect(prepared.price?.quote.nanoUsd).toBe(50_000_000)
	})

	test('prices offline via endpoint supplement without calling fetch', async () => {
		let calls = 0
		const provider = createFalProvider({
			account: 'main',
			apiKey: SECRET_KEY,
			fetch: async () => {
				calls += 1
				return new Response('unexpected', { status: 500 })
			},
		})

		const prepared = await provider.prepare(
			{
				model: 'bytedance/seedream/v5.5/text-to-image',
				take: 0,
				input: { prompt: 'hello', num_images: 2 },
				files: {},
			},
			AbortSignal.timeout(5000),
		)
		expect(calls).toBe(0)
		expect(prepared.request).toEqual({
			endpoint: 'bytedance/seedream/v5.5/text-to-image',
			input: { prompt: 'hello', num_images: 2 },
		})
		expect(prepared.price?.quote.bound).toBe('exact')
		expect(prepared.price?.quote.nanoUsd).toBe(81_000_000)
	})

	test('marks per-image live pricing with no count as estimate, and returns null when unpriceable', async () => {
		const mockFetch: FetchLike = async (input) => {
			const url = new URL(requestUrl(input))
			const ep = url.searchParams.get('endpoint_id')
			if (ep === 'fal-ai/flux/dev') {
				return Response.json({
					prices: [
						{
							endpoint_id: ep,
							unit_price: 0.025,
							unit: 'image',
							currency: 'USD',
						},
					],
				})
			}
			if (ep === 'fal-ai/mega/model') {
				return Response.json({
					prices: [
						{
							endpoint_id: ep,
							unit_price: 0.01,
							unit: 'megapixels',
							currency: 'USD',
						},
					],
				})
			}
			return new Response('not found', { status: 404 })
		}

		const provider = createFalProvider({
			account: 'main',
			apiKey: SECRET_KEY,
			fetch: mockFetch,
			now: () => new Date('2026-12-29T00:00:00Z'),
		})

		const noCount = await provider.prepare(
			{
				model: 'fal-ai/flux/dev',
				take: 0,
				input: { prompt: 'a tree' },
				files: {},
			},
			AbortSignal.timeout(5000),
		)
		expect(noCount.price?.quote.bound).toBe('estimate')
		expect(noCount.price?.quote.nanoUsd).toBe(25_000_000)

		const withCount = await provider.prepare(
			{
				model: 'fal-ai/flux/dev',
				take: 0,
				input: { prompt: 'a tree', num_images: 3 },
				files: {},
			},
			AbortSignal.timeout(5000),
		)
		expect(withCount.price?.quote.bound).toBe('exact')
		expect(withCount.price?.quote.nanoUsd).toBe(75_000_000)

		const unpriceable = await provider.prepare(
			{
				model: 'fal-ai/mega/model',
				take: 0,
				input: { prompt: 'a tree' },
				files: {},
			},
			AbortSignal.timeout(5000),
		)
		expect(unpriceable.price).toBeNull()
	})

	test('a rate-limited price read falls back to the catalog price at once, as an estimate', async () => {
		let status = 429
		let calls = 0
		const make = () =>
			createFalProvider({
				account: 'main',
				apiKey: SECRET_KEY,
				fetch: async () => {
					calls += 1
					return new Response('', { status, headers: { 'retry-after': '30' } })
				},
			})
		const request = {
			model: 'fal-ai/flux/dev',
			take: 0,
			input: { prompt: 'a tree', num_images: 2 },
			files: {},
			listPrice: { unitPrice: 0.025, unit: 'images' },
		}
		const limited = await make().prepare(request, AbortSignal.timeout(2000))
		expect(calls).toBe(1)
		expect(limited.price?.quote).toMatchObject({
			nanoUsd: 50_000_000,
			bound: 'estimate',
		})

		status = 401
		await expect(
			make().prepare(request, AbortSignal.timeout(2000)),
		).rejects.toThrow('401')
	})
})

describe('submit', () => {
	test('starts fetch in the same synchronous turn as turn.send with zero microtask yield', async () => {
		let sendCalled = false
		let microtaskRan = false
		let microtaskWasFalseAtFetch = false
		let capturedWire: Wire | null = null

		const mockFetch: FetchLike = (input) => {
			if (requestUrl(input).startsWith('https://queue.fal.run/')) {
				microtaskWasFalseAtFetch = sendCalled && !microtaskRan
				return Promise.resolve(
					Response.json({
						request_id: 'req-sync-1',
						status_url:
							'https://queue.fal.run/fal-ai/flux/requests/req-sync-1/status',
						response_url:
							'https://queue.fal.run/fal-ai/flux/requests/req-sync-1',
					}),
				)
			}
			return Promise.reject(new Error('unexpected url'))
		}

		const provider = createFalProvider({
			account: 'main',
			apiKey: SECRET_KEY,
			fetch: mockFetch,
		})

		const turn: SubmitTurn = {
			attemptId: 'att_1',
			files: {},
			signal: new AbortController().signal,
			send(wire) {
				sendCalled = true
				capturedWire = wire
				queueMicrotask(() => {
					microtaskRan = true
				})
			},
		}

		const result = await provider.submit(
			{ endpoint: 'fal-ai/flux/dev', input: { prompt: 'sync check' } },
			turn,
		)
		expect(microtaskWasFalseAtFetch).toBe(true)
		expect(result).toEqual({
			kind: 'accepted',
			ticket: {
				id: 'req-sync-1',
				statusUrl:
					'https://queue.fal.run/fal-ai/flux/requests/req-sync-1/status',
				responseUrl: 'https://queue.fal.run/fal-ai/flux/requests/req-sync-1',
			},
		})
		expect(JSON.stringify(capturedWire)).not.toContain(SECRET_KEY)
	})

	test('sends no HTTP request when turn.send throws', async () => {
		let fetchCalls = 0
		const provider = createFalProvider({
			account: 'main',
			apiKey: SECRET_KEY,
			fetch: async () => {
				fetchCalls += 1
				return new Response('should never run', { status: 200 })
			},
		})

		await expect(
			provider.submit(
				{ endpoint: 'fal-ai/flux/dev', input: { prompt: 'blocked' } },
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
		expect(fetchCalls).toBe(0)
	})

	test('maps every submit outcome: accepted, rejected, busy, account, unknown', async () => {
		const cases: [
			string,
			() => Promise<Response>,
			'accepted' | 'rejected' | 'busy' | 'account' | 'unknown',
		][] = [
			[
				'200 accepted',
				async () =>
					Response.json({
						request_id: 'req-ok',
						status_url:
							'https://queue.fal.run/fal-ai/flux/requests/req-ok/status',
						response_url: 'https://queue.fal.run/fal-ai/flux/requests/req-ok',
					}),
				'accepted',
			],
			[
				'422 rejected',
				async () =>
					Response.json({ detail: 'invalid prompt' }, { status: 422 }),
				'rejected',
			],
			[
				'400 rejected',
				async () => new Response('bad input', { status: 400 }),
				'rejected',
			],
			[
				'429 busy',
				async () => Response.json({ detail: 'rate limited' }, { status: 429 }),
				'busy',
			],
			[
				'408 unknown',
				async () => new Response('timeout', { status: 408 }),
				'unknown',
			],
			[
				'402 account',
				async () => new Response('payment required', { status: 402 }),
				'account',
			],
			[
				'401 account',
				async () =>
					Response.json({ detail: `bad key ${SECRET_KEY}` }, { status: 401 }),
				'account',
			],
			[
				'403 account',
				async () =>
					Response.json(
						{ detail: 'User is locked. Reason: Exhausted balance.' },
						{ status: 403 },
					),
				'account',
			],
			[
				'503 unknown',
				async () => new Response('service down', { status: 503 }),
				'unknown',
			],
			[
				'unreadable 200 unknown',
				async () => new Response('not-json', { status: 200 }),
				'unknown',
			],
			[
				'network error unknown',
				async () => {
					throw new Error(`socket closed with ${SECRET_KEY}`)
				},
				'unknown',
			],
		]

		for (const [label, respond, expectedKind] of cases) {
			const provider = createFalProvider({
				account: 'main',
				apiKey: SECRET_KEY,
				fetch: () => respond(),
			})
			const res = await provider.submit(
				{ endpoint: 'fal-ai/flux/dev', input: { prompt: label } },
				{
					attemptId: `att_${label}`,
					files: {},
					signal: new AbortController().signal,
					send() {},
				},
			)
			expect(res.kind, label).toBe(expectedKind)
			expect(JSON.stringify(res), label).not.toContain(SECRET_KEY)
		}
	})

	test('uses sign when available, uploads to fal storage otherwise, deduplicates per sha256, and inlines base64 without putting bytes in wire', async () => {
		const rawBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4])
		const faceBytes = new Uint8Array([1, 2, 3, 4, 5, 6])
		const uploadedPuts: string[] = []
		let postedBody = ''
		const capturedWires: Wire[] = []
		let signCalls = 0

		const mockFetch: FetchLike = async (input, init) => {
			const url = requestUrl(input)
			if (url.includes('/storage/upload/initiate')) {
				return Response.json({
					upload_url: 'https://cdn-upload.fal.test/put/1',
					file_url: 'https://v3b.fal.media/files/uploaded-b.png',
				})
			}
			if (url === 'https://cdn-upload.fal.test/put/1') {
				uploadedPuts.push(url)
				return new Response(null, { status: 200 })
			}
			if (url.startsWith('https://queue.fal.run/')) {
				postedBody = String(init?.body ?? '')
				return Response.json({
					request_id: 'req-files',
					status_url:
						'https://queue.fal.run/fal-ai/sync-lipsync/requests/req-files/status',
					response_url:
						'https://queue.fal.run/fal-ai/sync-lipsync/requests/req-files',
				})
			}
			return new Response('unexpected', { status: 500 })
		}

		const provider = createFalProvider({
			account: 'main',
			apiKey: SECRET_KEY,
			fetch: mockFetch,
		})

		const files: Record<string, InputFile> = {
			[SHA_A]: makeInputFile(SHA_A, rawBytes, {
				sign: async () => {
					signCalls += 1
					return 'https://signed.r2.test/file-a.mp4'
				},
			}),
			[SHA_B]: makeInputFile(SHA_B, faceBytes, { contentType: 'image/jpeg' }),
		}

		const res = await provider.submit(
			{
				endpoint: 'fal-ai/sync-lipsync/v3',
				input: {
					video_url: { $file: SHA_A },
					audio_url: { $file: SHA_A },
					extra_url: { $file: SHA_B },
					options: {
						active_speaker_detection: {
							face_image: { $file: SHA_B },
						},
					},
				},
			},
			{
				attemptId: 'att_files',
				files,
				signal: new AbortController().signal,
				send(wire) {
					capturedWires.push(wire)
				},
			},
		)

		expect(res.kind).toBe('accepted')
		expect(signCalls).toBe(1)
		expect(uploadedPuts).toHaveLength(1)

		const parsedBody = JSON.parse(postedBody) as Record<string, unknown>
		expect(parsedBody.video_url).toBe('https://signed.r2.test/file-a.mp4')
		expect(parsedBody.audio_url).toBe('https://signed.r2.test/file-a.mp4')
		expect(parsedBody.extra_url).toBe(
			'https://v3b.fal.media/files/uploaded-b.png',
		)
		const expectedBase64 = btoa(String.fromCharCode(...faceBytes))
		expect(
			(
				(parsedBody.options as Record<string, unknown>)
					.active_speaker_detection as Record<string, unknown>
			).face_image,
		).toBe(expectedBase64)

		// Wire must never contain raw base64 bytes or the API key.
		const capturedWire = capturedWires[0]
		const wireJson = JSON.stringify(capturedWire)
		expect(wireJson).not.toContain(expectedBase64)
		expect(wireJson).not.toContain(SECRET_KEY)
		expect(capturedWire).toEqual({
			endpoint: 'fal-ai/sync-lipsync/v3',
			input: {
				video_url: 'https://signed.r2.test/file-a.mp4',
				audio_url: 'https://signed.r2.test/file-a.mp4',
				extra_url: 'https://v3b.fal.media/files/uploaded-b.png',
				options: {
					active_speaker_detection: {
						face_image: { $file: SHA_B },
					},
				},
			},
		})
	})

	test('turn.signal aborts pre-gate work but does not abort an already-sent request', async () => {
		// Part 1: abort before gate stops upload and never calls send or paid POST.
		const preAbort = new AbortController()
		preAbort.abort(new Error('turn cancelled early'))
		let sendCalls = 0
		let paidCalls = 0

		const provider1 = createFalProvider({
			account: 'main',
			apiKey: SECRET_KEY,
			fetch: async () => {
				paidCalls += 1
				return new Response('unexpected', { status: 500 })
			},
		})

		await expect(
			provider1.submit(
				{ endpoint: 'fal-ai/flux/dev', input: { image_url: { $file: SHA_A } } },
				{
					attemptId: 'att_pre',
					files: { [SHA_A]: makeInputFile(SHA_A, new Uint8Array([1, 2])) },
					signal: preAbort.signal,
					send() {
						sendCalls += 1
					},
				},
			),
		).rejects.toThrow('turn cancelled early')
		expect(sendCalls).toBe(0)
		expect(paidCalls).toBe(0)

		// Part 2: abort immediately after gate does NOT abort the in-flight paid fetch.
		const postAbort = new AbortController()
		let paidFetchSignalAborted = false
		let resolvePaid!: (res: Response) => void
		let markFetchStarted!: () => void
		const fetchStarted = new Promise<void>((resolve) => {
			markFetchStarted = resolve
		})

		const provider2 = createFalProvider({
			account: 'main',
			apiKey: SECRET_KEY,
			fetch: (_input, init) => {
				init?.signal?.addEventListener('abort', () => {
					paidFetchSignalAborted = true
				})
				markFetchStarted()
				return new Promise<Response>((resolve) => {
					resolvePaid = resolve
				})
			},
		})

		const submitPromise = provider2.submit(
			{ endpoint: 'fal-ai/flux/dev', input: { prompt: 'keep going' } },
			{
				attemptId: 'att_post',
				files: {},
				signal: postAbort.signal,
				send() {},
			},
		)

		await fetchStarted
		// Abort turn.signal while the paid request is in flight.
		postAbort.abort(new Error('turn timed out'))
		expect(paidFetchSignalAborted).toBe(false)

		resolvePaid(
			Response.json({
				request_id: 'req-survived',
				status_url:
					'https://queue.fal.run/fal-ai/flux/requests/req-survived/status',
				response_url: 'https://queue.fal.run/fal-ai/flux/requests/req-survived',
			}),
		)

		const outcome = await submitPromise
		expect(outcome.kind).toBe('accepted')
		expect(paidFetchSignalAborted).toBe(false)
	})
})

describe('poll and result extraction', () => {
	test.each([
		['only an address of fal', { url: 'https://v3b.fal.media/files/a' }, 1],
		[
			'the rest left empty',
			{ url: 'https://cdn.example.com/a', content_type: null, file_name: null },
			1,
		],
		['a page elsewhere', { url: 'https://fal.ai/jobs/123' }, 0],
		[
			'an address among other things',
			{ url: 'https://cdn.example.com/a', title: 'A' },
			0,
		],
	])('a file by what fal sends of it: %s', (_, vocals, count) => {
		expect(extractFalDelivery({ vocals }).files).toHaveLength(count)
	})

	test('a price read stops waiting when whoever asked does', async () => {
		const gone = new AbortController()
		const read = fetchPricing('acme/x', SECRET_KEY, {
			signal: gone.signal,
			fetch: async () =>
				new Response('', { status: 429, headers: { 'retry-after': '20' } }),
		})
		setTimeout(() => gone.abort(new Error('gone')), 5)
		await expect(read).rejects.toThrow('gone')
	})

	const ticket: Ticket = {
		id: 'req-1',
		statusUrl: 'https://queue.fal.run/fal-ai/flux/requests/req-1/status',
		responseUrl: 'https://queue.fal.run/fal-ai/flux/requests/req-1',
	}
	const wire: Wire = { endpoint: 'fal-ai/flux/dev', input: { prompt: 'hi' } }

	test('maps IN_QUEUE and IN_PROGRESS to waiting, unknown status and 401/403 to no_answer, and 422 result to failed', async () => {
		const scenarios: [
			string,
			(url: string) => Response,
			'waiting' | 'no_answer' | 'failed',
		][] = [
			['IN_QUEUE', () => Response.json({ status: 'IN_QUEUE' }), 'waiting'],
			[
				'IN_PROGRESS',
				() => Response.json({ status: 'IN_PROGRESS' }),
				'waiting',
			],
			[
				'unknown status CANCELLED',
				() => Response.json({ status: 'CANCELLED' }),
				'no_answer',
			],
			['missing status', () => Response.json({}), 'no_answer'],
			[
				'401 on status read',
				() => Response.json({ detail: 'invalid key' }, { status: 401 }),
				'no_answer',
			],
			[
				'403 on result read',
				(url) =>
					url.endsWith('/status')
						? Response.json({ status: 'COMPLETED' })
						: Response.json({ detail: 'locked' }, { status: 403 }),
				'no_answer',
			],
			[
				'500 on result read',
				(url) =>
					url.endsWith('/status')
						? Response.json({ status: 'COMPLETED' })
						: new Response('boom', { status: 500 }),
				'no_answer',
			],
			[
				'422 on result read',
				(url) =>
					url.endsWith('/status')
						? Response.json({ status: 'COMPLETED' })
						: Response.json({ detail: 'content policy' }, { status: 422 }),
				'failed',
			],
		]

		for (const [label, handler, expected] of scenarios) {
			const provider = createFalProvider({
				account: 'main',
				apiKey: SECRET_KEY,
				fetch: async (input) => handler(requestUrl(input)),
			})
			const res = await provider.poll(wire, ticket, AbortSignal.timeout(5000))
			expect(res.kind, label).toBe(expected)
		}
	})

	test('unpacks nested files, SVG, data URIs, media *_url strings, and keeps every other field', () => {
		const svgText = '<svg xmlns="http://www.w3.org/2000/svg"/>'
		const pngBytes = new Uint8Array([137, 80, 78, 71])
		const pngDataUri = `data:image/png;base64,${btoa(String.fromCharCode(...pngBytes))}`
		const svgDataUri = `data:image/svg+xml,${encodeURIComponent(svgText)}`

		const delivered = extractFalDelivery({
			// Some models are asked for just these (SAM 3 returns its boxes here).
			timings: { inference: 1.2 },
			metadata: [{ score: 0.9, box: [0, 0, 8, 8] }],
			// SVG file object with extra vendor fields.
			image: {
				url: 'https://v3b.fal.media/files/vector.svg',
				content_type: 'image/svg+xml',
				width: 1024,
				height: 768,
				file_name: 'vector.svg',
				file_size: 4200,
			},
			// Data URI inside file object (sync_mode: true) with extra fields.
			preview: {
				url: pngDataUri,
				width: 64,
				height: 64,
			},
			// Nested objects + arrays (layers, bare data URI, bare media *_url).
			layers: [
				{
					z_index: 0,
					image: {
						url: 'https://v3b.fal.media/files/layer0.png',
						content_type: 'image/png',
						width: 512,
						height: 512,
					},
					mask_url: svgDataUri,
				},
			],
			video_url: 'https://v3b.fal.media/files/out.mp4',
			thumbnail_url: 'https://v3b.fal.media/files/thumb.webp',
			// Non-file URL object and unsafe URL stay untouched.
			status_page: { url: 'https://fal.ai/jobs/123' },
			unsafe: { url: 'http://127.0.0.1/secret.mp4', content_type: 'video/mp4' },
			seed: 42,
			duration: 5.5,
		})

		expect(delivered.data).toEqual({
			timings: { inference: 1.2 },
			metadata: [{ score: 0.9, box: [0, 0, 8, 8] }],
			image: { $output: 0 },
			preview: { $output: 1 },
			layers: [
				{
					z_index: 0,
					image: { $output: 2 },
					mask_url: { $output: 3 },
				},
			],
			video_url: { $output: 4 },
			thumbnail_url: { $output: 5 },
			status_page: { url: 'https://fal.ai/jobs/123' },
			unsafe: { url: 'http://127.0.0.1/secret.mp4', content_type: 'video/mp4' },
			seed: 42,
			duration: 5.5,
		})
		expect(delivered.providerUsage).toEqual({ duration: 5.5 })
		expect(delivered.files).toHaveLength(6)

		expect(delivered.files[0]).toEqual({
			url: 'https://v3b.fal.media/files/vector.svg',
			contentType: 'image/svg+xml',
			extra: {
				width: 1024,
				height: 768,
				file_name: 'vector.svg',
				file_size: 4200,
			},
		})
		expect(delivered.files[1]).toEqual({
			bytes: pngBytes,
			contentType: 'image/png',
			extra: { width: 64, height: 64 },
		})
		expect(delivered.files[2]).toEqual({
			url: 'https://v3b.fal.media/files/layer0.png',
			contentType: 'image/png',
			extra: { width: 512, height: 512 },
		})
		expect(delivered.files[3]).toEqual({
			bytes: new TextEncoder().encode(svgText),
			contentType: 'image/svg+xml',
		})
		expect(delivered.files[4]).toEqual({
			url: 'https://v3b.fal.media/files/out.mp4',
		})
		expect(delivered.files[5]).toEqual({
			url: 'https://v3b.fal.media/files/thumb.webp',
		})
	})
})

describe('recover.lookup', () => {
	test('paginates all pages with expand=payloads, matches canonical JSON, drops failed requests, and sorts oldest first', async () => {
		const seenUrls: URL[] = []
		const mockFetch: FetchLike = async (input) => {
			const url = new URL(requestUrl(input))
			seenUrls.push(url)
			const cursor = url.searchParams.get('cursor')
			if (!cursor) {
				return Response.json({
					has_more: true,
					next_cursor: 'page-2',
					items: [
						{
							request_id: 'req-newer',
							endpoint_id: 'bytedance/seedance-2.5/us/image-to-video',
							sent_at: '2026-12-29T10:02:00Z',
							started_at: '2026-12-29T10:02:01Z',
							status_code: 200,
							// Keys intentionally in different order from wire.
							json_input: {
								nested: { b: 2, a: 1 },
								image_url: 'https://v3b.fal.media/files/a.png',
								prompt: 'walk',
							},
						},
						{
							request_id: 'req-failed',
							endpoint_id: 'bytedance/seedance-2.5/us/image-to-video',
							sent_at: '2026-12-29T10:01:30Z',
							started_at: '2026-12-29T10:01:31Z',
							status_code: 422,
							json_input: {
								prompt: 'walk',
								image_url: 'https://v3b.fal.media/files/a.png',
								nested: { a: 1, b: 2 },
							},
						},
						{
							request_id: 'req-different',
							endpoint_id: 'bytedance/seedance-2.5/us/image-to-video',
							sent_at: '2026-12-29T10:01:00Z',
							started_at: '2026-12-29T10:01:01Z',
							status_code: 200,
							json_input: {
								prompt: 'run',
								image_url: 'https://v3b.fal.media/files/a.png',
								nested: { a: 1, b: 2 },
							},
						},
					],
				})
			}
			return Response.json({
				has_more: false,
				next_cursor: null,
				items: [
					{
						request_id: 'req-oldest-inflight',
						endpoint_id: 'bytedance/seedance-2.5/us/image-to-video',
						sent_at: '2026-12-29T10:00:30Z',
						started_at: '2026-12-29T10:00:32Z',
						status_code: null,
						json_input: {
							prompt: 'walk',
							image_url: 'https://v3b.fal.media/files/a.png',
							nested: { a: 1, b: 2 },
						},
					},
					{
						request_id: 'req-no-payload',
						endpoint_id: 'bytedance/seedance-2.5/us/image-to-video',
						sent_at: '2026-12-29T10:00:10Z',
						started_at: '2026-12-29T10:00:11Z',
						status_code: 200,
					},
				],
			})
		}

		const provider = createFalProvider({
			account: 'main',
			apiKey: SECRET_KEY,
			fetch: mockFetch,
		})
		expect(provider.recover.kind).toBe('lookup')
		if (provider.recover.kind !== 'lookup') throw new Error('expected lookup')

		const tickets = await provider.recover.lookup(
			{
				endpoint: 'bytedance/seedance-2.5/us/image-to-video',
				input: {
					prompt: 'walk',
					image_url: 'https://v3b.fal.media/files/a.png',
					nested: { a: 1, b: 2 },
				},
			},
			new Date('2026-12-29T10:01:00Z'),
			AbortSignal.timeout(5000),
		)

		expect(seenUrls).toHaveLength(2)
		expect(seenUrls[0]!.pathname).toBe('/v1/models/requests/by-endpoint')
		expect(seenUrls[0]!.searchParams.get('endpoint_id')).toBe(
			'bytedance/seedance-2.5/us/image-to-video',
		)
		expect(seenUrls[0]!.searchParams.get('expand')).toBe('payloads')
		expect(seenUrls[0]!.searchParams.get('start')).toBe(
			'2026-12-29T10:00:00.000Z',
		)
		expect(seenUrls[1]!.searchParams.get('cursor')).toBe('page-2')

		expect(tickets).toEqual([
			{
				id: 'req-oldest-inflight',
				statusUrl:
					'https://queue.fal.run/bytedance/seedance-2.5/requests/req-oldest-inflight/status',
				responseUrl:
					'https://queue.fal.run/bytedance/seedance-2.5/requests/req-oldest-inflight',
			},
			{
				id: 'req-newer',
				statusUrl:
					'https://queue.fal.run/bytedance/seedance-2.5/requests/req-newer/status',
				responseUrl:
					'https://queue.fal.run/bytedance/seedance-2.5/requests/req-newer',
			},
		])
	})

	test('computes queue base for standard and namespaced fal endpoints', () => {
		expect(queueBaseOf('bytedance/seedance-2.5/us/image-to-video')).toBe(
			'bytedance/seedance-2.5',
		)
		expect(queueBaseOf('workflows/acme/pipeline/run')).toBe(
			'workflows/acme/pipeline',
		)
		expect(queueBaseOf('comfy/acme/graph')).toBe('comfy/acme/graph')
	})

	test('a base64 field in a listed request is matched by what the bytes are', async () => {
		const listed = (id: string, bytes: number[]) => ({
			request_id: id,
			endpoint_id: 'fal-ai/sync-lipsync/v3',
			sent_at: '2026-12-29T10:00:00Z',
			status_code: 200,
			json_input: {
				video_url: 'https://v3b.fal.media/files/v.mp4',
				options: {
					active_speaker_detection: {
						face_image: btoa(String.fromCharCode(...bytes)),
					},
				},
			},
		})
		const provider = createFalProvider({
			account: 'main',
			apiKey: SECRET_KEY,
			fetch: async () =>
				Response.json({
					has_more: false,
					items: [
						listed('req-other-face', [9, 9, 9]),
						listed('req-same-face', [1, 2, 3]),
					],
				}),
		})
		if (provider.recover.kind !== 'lookup') throw new Error('expected lookup')
		const face = await sha256Hex(new Uint8Array([1, 2, 3]))
		const tickets = await provider.recover.lookup(
			{
				endpoint: 'fal-ai/sync-lipsync/v3',
				input: {
					video_url: 'https://v3b.fal.media/files/v.mp4',
					options: {
						active_speaker_detection: { face_image: { $file: face } },
					},
				},
			},
			new Date('2026-12-29T10:00:00Z'),
			AbortSignal.timeout(5000),
		)
		expect(tickets.map((t) => t.id)).toEqual(['req-same-face'])
	})

	test('a delivery is priced by what came, not by the ceiling it was quoted at', async () => {
		const provider = createFalProvider({ account: 'main', apiKey: SECRET_KEY })
		const request = {
			model: 'bytedance/seedance-2.5/us/text-to-video',
			take: 0,
			input: { prompt: 'a cat', resolution: '720p', aspect_ratio: '16:9' },
			files: {},
		}
		const { price } = await provider.prepare(request, AbortSignal.timeout(5000))
		if (!price) throw new Error('expected a price')
		expect(price.quote.bound).toBe('upper')
		const cost = provider.measure(price, request, {
			files: [{ width: 1280, height: 720, durationSeconds: 5, fps: 24 }],
			result: { video: { $output: 0 } },
		})
		expect(cost).toBeGreaterThan(0)
		expect(cost).toBeLessThan(price.quote.nanoUsd / 3)
	})
})
