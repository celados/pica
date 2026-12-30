// Verifies step 2 of the provider-extensions proposal: when a vendor's download
// address explicitly expires (401/403 refused, 404/410 gone), the executor
// re-reads the job with its original receipt and replaces only the addresses
// matched by file place (frozen shape, file list and cost; CAS draft update;
// bounded reads; BYTES_LOST only after 3 re-reads ending in gone).

import type { JobRequest } from '@celados/pica-core/identity'
import type {
	Delivered,
	Polled,
	Provider,
	Ticket,
	Wire,
} from '@celados/pica-core/provider'
import type { Storage } from '@celados/pica-core/storage'

import { canonical } from '@celados/pica-core/canonical'
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import type { FileStore } from '../src/files/local.ts'
import type { Budget } from '../src/ledger/ledger.ts'
import type { DownloadAnswer, Machine } from '../src/run/executor.ts'

import { adviceOf } from '../src/bench.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { Run } from '../src/run/executor.ts'
import { machine as realMachine } from '../src/run/machine.ts'

const BUDGET: Budget = {
	perRunNanoUsd: 100_000_000_000,
	perDayNanoUsd: 100_000_000_000,
	dayStart: 0,
}

const REQUEST: JobRequest = {
	model: 'test:gen',
	input: { prompt: 'a cat' },
	take: 0,
}

function memoryFiles(): {
	files: FileStore
	bytes: Map<string, Uint8Array>
} {
	const bytes = new Map<string, Uint8Array>()
	const files: FileStore = {
		has: (sha256) => Promise.resolve(bytes.has(sha256)),
		get: (sha256) => {
			const found = bytes.get(sha256)
			if (!found) return Promise.resolve(null)
			const copy = found.slice()
			return Promise.resolve(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(copy)
						controller.close()
					},
				}),
			)
		},
		async put(sha256, body, meta, signal) {
			signal.throwIfAborted()
			if (bytes.has(sha256)) return
			const parts: Uint8Array[] = []
			for await (const part of body) {
				signal.throwIfAborted()
				parts.push(part)
			}
			const whole = Buffer.concat(parts)
			const digest = createHash('sha256').update(whole).digest('hex')
			if (digest !== sha256 || whole.length !== meta.size)
				throw new Error(`These bytes are not ${sha256}.`)
			bytes.set(sha256, whole)
		},
		async ingest(body, hint) {
			const parts: Uint8Array[] = []
			for await (const part of body) parts.push(part)
			const whole = Buffer.concat(parts)
			const sha256 = createHash('sha256').update(whole).digest('hex')
			bytes.set(sha256, whole)
			return {
				sha256,
				contentType: hint.contentType ?? 'image/png',
				size: whole.length,
			}
		},
	}
	return { files, bytes }
}

const okBody = (text: string, contentType = 'image/png'): DownloadAnswer => ({
	kind: 'ok',
	body: new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(text))
			controller.close()
		},
	}),
	contentType,
})

const refused = (status = 403): DownloadAnswer => ({
	kind: 'refused',
	message: `HTTP ${status} from files.example`,
})

const gone = (status = 404): DownloadAnswer => ({
	kind: 'gone',
	message: `HTTP ${status} from files.example`,
})

const sha256Of = (text: string) =>
	createHash('sha256').update(text).digest('hex')

function makeClock(start = 1_000_000) {
	let now = start
	const sleeps: number[] = []
	return {
		sleeps,
		now: () => now,
		sleep: (ms: number) => {
			sleeps.push(ms)
			now += Math.max(ms, 0)
			return Promise.resolve()
		},
	}
}

function fakeProvider(options: {
	submit: () => Promise<
		{ kind: 'accepted'; ticket: Ticket } | ({ kind: 'done' } & Delivered)
	>
	poll: (wire: Wire, ticket: Ticket) => Promise<Polled>
}): { provider: Provider; submits: number; polls: number } {
	const state = { submits: 0, polls: 0 }
	const provider: Provider = {
		id: 'test:main',
		prefix: 'test',
		prepare: async (req) => ({
			request: { model: req.model, input: req.input },
			price: null,
		}),
		measure: () => 1_000_000,
		submit: async (prepared, turn) => {
			state.submits += 1
			turn.send(prepared)
			return await options.submit()
		},
		poll: async (wire, ticket) => {
			state.polls += 1
			return await options.poll(wire, ticket)
		},
		recover: { kind: 'none' },
		balance: async () => ({ kind: 'ok', usd: 10, credits: null, plan: null }),
	}
	return {
		provider,
		get submits() {
			return state.submits
		},
		get polls() {
			return state.polls
		},
	}
}

function newRun(args: {
	ledger: Ledger
	files: FileStore
	provider: Provider
	machine: Machine
	runId?: string
	deadline: number
}) {
	return new Run({
		ledger: args.ledger,
		files: args.files,
		providers: [args.provider],
		machine: args.machine,
		runId: args.runId ?? 'run_1',
		budget: BUDGET,
		allowUnpriced: new Set(['test:gen']),
		deadline: args.deadline,
	})
}

describe('refetch expired download addresses', () => {
	test('machine.download returns refused (401/403), gone (404/410), and throws on 5xx/429/network errors/timeouts', async () => {
		const server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname.slice(1)
				if (path === 'slow')
					return new Promise<Response>(() => {
						// Never answers; caller signal aborts.
					})
				const status = Number(path)
				if (status === 200)
					return new Response('ok-bytes', {
						headers: { 'content-type': 'image/png' },
					})
				return new Response(`status ${status}`, { status })
			},
		})
		const deadPort = server.port
		try {
			const { signal } = new AbortController()
			for (const status of [401, 403]) {
				const res = await realMachine.download(
					`http://127.0.0.1:${server.port}/${status}`,
					signal,
				)
				expect(res.kind, `HTTP ${status}`).toBe('refused')
			}
			for (const status of [404, 410]) {
				const res = await realMachine.download(
					`http://127.0.0.1:${server.port}/${status}`,
					signal,
				)
				expect(res.kind, `HTTP ${status}`).toBe('gone')
			}
			const ok = await realMachine.download(
				`http://127.0.0.1:${server.port}/200`,
				signal,
			)
			expect(ok.kind).toBe('ok')
			if (ok.kind === 'ok') await ok.body.cancel()
			for (const status of [400, 408, 429, 500, 502, 503, 504]) {
				await expect(
					realMachine.download(
						`http://127.0.0.1:${server.port}/${status}`,
						signal,
					),
					`HTTP ${status}`,
				).rejects.toThrow(`HTTP ${status}`)
			}
			await expect(
				realMachine.download(
					`http://127.0.0.1:${server.port}/slow`,
					AbortSignal.timeout(30),
				),
			).rejects.toThrow()
		} finally {
			await server.stop(true)
		}
		await expect(
			realMachine.download(
				`http://127.0.0.1:${deadPort}/200`,
				new AbortController().signal,
			),
		).rejects.toThrow()
	})

	test('re-reads with the original receipt when a download address expires between first success and download', async () => {
		const ledger = new Ledger(':memory:')
		const { files } = memoryFiles()
		const clock = makeClock()
		let pollCount = 0

		const fake = fakeProvider({
			submit: async () => ({ kind: 'accepted', ticket: { id: 'req_1' } }),
			poll: async (_wire, ticket) => {
				expect(ticket).toEqual({ id: 'req_1' })
				pollCount += 1
				return {
					kind: 'done',
					data: { out: [{ $output: 0 }], seed: 1 },
					files: [
						{
							url: `https://files.example/a?sig=${pollCount}`,
							extra: { at: 0 },
						},
					],
					costNanoUsd: 5_000_000,
				}
			},
		})

		const run = newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: {
				now: clock.now,
				sleep: clock.sleep,
				pid: 1,
				isAlive: () => true,
				download: async (url) =>
					url.endsWith('sig=1') ? refused(403) : okBody('image-bytes-a'),
			},
			deadline: clock.now() + 60_000,
		})

		const outcome = await run.generate(REQUEST)
		expect(outcome.kind).toBe('done')
		if (outcome.kind === 'done') {
			expect(canonical(outcome.result)).toBe(
				canonical({
					out: [{ $file: sha256Of('image-bytes-a'), extra: { at: 0 } }],
					seed: 1,
				}),
			)
			expect(outcome.costNanoUsd).toBe(5_000_000)
		}
		expect(fake.submits).toBe(1)
		expect(fake.polls).toBe(2)
	})

	test('404 twice on an unchanged address then 200 delivers in the same run', async () => {
		const ledger = new Ledger(':memory:')
		const { files } = memoryFiles()
		const clock = makeClock()

		const fake = fakeProvider({
			submit: async () => ({ kind: 'accepted', ticket: { id: 'req_1' } }),
			poll: async () => ({
				kind: 'done',
				data: { out: [{ $output: 0 }] },
				files: [{ url: 'https://files.example/cdn-a' }],
				costNanoUsd: 2_000_000,
			}),
		})

		let downloads = 0
		const run = newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: {
				now: clock.now,
				sleep: clock.sleep,
				pid: 1,
				isAlive: () => true,
				download: async () => {
					downloads += 1
					return downloads <= 2 ? gone(404) : okBody('cdn-ready-bytes')
				},
			},
			deadline: clock.now() + 60_000,
		})

		const outcome = await run.generate(REQUEST)
		expect(outcome.kind).toBe('done')
		expect(fake.submits).toBe(1)
		expect(fake.polls).toBe(3) // 1 initial + 2 re-reads while 404.
		expect(clock.sleeps).toEqual([1_000, 2_000])
	})

	test('403 forever on an unchanged address (delivering and done) is never BYTES_LOST and never hints job.retry', async () => {
		// 1) delivering
		{
			const ledger = new Ledger(':memory:')
			const { files } = memoryFiles()
			const clock = makeClock()

			const fake = fakeProvider({
				submit: async () => ({ kind: 'accepted', ticket: { id: 'req_1' } }),
				poll: async () => ({
					kind: 'done',
					data: { out: [{ $output: 0 }] },
					files: [{ url: 'https://files.example/static-a' }],
					costNanoUsd: 1_000_000,
				}),
			})

			const run = newRun({
				ledger,
				files,
				provider: fake.provider,
				machine: {
					now: clock.now,
					sleep: clock.sleep,
					pid: 1,
					isAlive: () => true,
					download: async () => refused(403),
				},
				deadline: clock.now() + 25_000,
			})

			const outcome = await run.generate(REQUEST)
			expect(outcome.kind).toBe('stopped')
			if (outcome.kind !== 'stopped') throw new Error('expected stopped')
			expect(outcome.stop.code).toBe('PENDING')
			expect(outcome.stop.code).not.toBe('BYTES_LOST')
			expect(adviceOf(outcome.stop, 'pica job.wait')).not.toContain('job.retry')
			expect(fake.submits).toBe(1)
			// 1 initial poll + 3 bounded refresh reads; after that it only retries download.
			expect(fake.polls).toBe(4)
		}

		// 2) done (with receipt)
		{
			const ledger = new Ledger(':memory:')
			const { files, bytes } = memoryFiles()
			const clock = makeClock()
			let refuseNow = false

			const fake = fakeProvider({
				submit: async () => ({ kind: 'accepted', ticket: { id: 'req_1' } }),
				poll: async () => ({
					kind: 'done',
					data: { out: [{ $output: 0 }] },
					files: [{ url: 'https://files.example/static-a' }],
					costNanoUsd: 1_000_000,
				}),
			})

			const makeMachine = (): Machine => ({
				now: clock.now,
				sleep: clock.sleep,
				pid: 1,
				isAlive: () => true,
				download: async () =>
					refuseNow ? refused(403) : okBody('saved-bytes'),
			})

			expect(
				(
					await newRun({
						ledger,
						files,
						provider: fake.provider,
						machine: makeMachine(),
						deadline: clock.now() + 60_000,
					}).generate(REQUEST)
				).kind,
			).toBe('done')

			bytes.clear()
			refuseNow = true
			const outcome = await newRun({
				ledger,
				files,
				provider: fake.provider,
				machine: makeMachine(),
				runId: 'run_2',
				deadline: clock.now() + 60_000,
			}).generate(REQUEST)
			expect(outcome.kind).toBe('stopped')
			if (outcome.kind !== 'stopped') throw new Error('expected stopped')
			expect(outcome.stop.code).toBe('PROVIDER_UNREACHABLE')
			expect(outcome.stop.code).not.toBe('BYTES_LOST')
			expect(adviceOf(outcome.stop, 'pica job.wait')).not.toContain('job.retry')
			expect(fake.submits).toBe(1)
			expect(fake.polls).toBe(4) // 1 initial + 3 bounded refresh reads.
		}
	})

	test('done attempt without a receipt returns PROVIDER_UNREACHABLE on refused (403) and BYTES_LOST on gone (404)', async () => {
		const ledger = new Ledger(':memory:')
		const { files, bytes } = memoryFiles()
		const clock = makeClock()
		let mode: 'ok' | 'refused' | 'gone' = 'ok'

		const fake = fakeProvider({
			submit: async () => ({
				kind: 'done',
				data: { out: [{ $output: 0 }] },
				files: [{ url: 'https://files.example/sync-a' }],
				costNanoUsd: 1_000_000,
			}),
			poll: async () => {
				throw new Error('poll must not be called without a receipt')
			},
		})

		const makeMachine = (): Machine => ({
			now: clock.now,
			sleep: clock.sleep,
			pid: 1,
			isAlive: () => true,
			download: async () =>
				mode === 'ok'
					? okBody('sync-bytes')
					: mode === 'refused'
						? refused(403)
						: gone(404),
		})

		expect(
			(
				await newRun({
					ledger,
					files,
					provider: fake.provider,
					machine: makeMachine(),
					deadline: clock.now() + 60_000,
				}).generate(REQUEST)
			).kind,
		).toBe('done')

		bytes.clear()
		mode = 'refused'
		const on403 = await newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: makeMachine(),
			runId: 'run_2',
			deadline: clock.now() + 60_000,
		}).generate(REQUEST)
		expect(on403.kind).toBe('stopped')
		if (on403.kind === 'stopped')
			expect(on403.stop.code).toBe('PROVIDER_UNREACHABLE')

		mode = 'gone'
		const on404 = await newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: makeMachine(),
			runId: 'run_3',
			deadline: clock.now() + 60_000,
		}).generate(REQUEST)
		expect(on404.kind).toBe('stopped')
		if (on404.kind === 'stopped') expect(on404.stop.code).toBe('BYTES_LOST')
		expect(fake.submits).toBe(1)
		expect(fake.polls).toBe(0)
	})

	test('network errors, timeouts and 5xx retry the same address without calling poll', async () => {
		const ledger = new Ledger(':memory:')
		const { files } = memoryFiles()
		const clock = makeClock()
		const downloaded: string[] = []

		const fake = fakeProvider({
			submit: async () => ({ kind: 'accepted', ticket: { id: 'req_1' } }),
			poll: async () => ({
				kind: 'done',
				data: { out: [{ $output: 0 }] },
				files: [{ url: 'https://files.example/a?sig=1' }],
				costNanoUsd: 2_000_000,
			}),
		})

		let tries = 0
		const run = newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: {
				now: clock.now,
				sleep: clock.sleep,
				pid: 1,
				isAlive: () => true,
				download: async (url) => {
					downloaded.push(url)
					tries += 1
					if (tries === 1) throw new Error('HTTP 503')
					if (tries === 2) throw new Error('ETIMEDOUT')
					return okBody('ok-bytes')
				},
			},
			deadline: clock.now() + 60_000,
		})

		const outcome = await run.generate(REQUEST)
		expect(outcome.kind).toBe('done')
		expect(fake.submits).toBe(1)
		expect(fake.polls).toBe(1)
		expect(downloaded).toEqual([
			'https://files.example/a?sig=1',
			'https://files.example/a?sig=1',
			'https://files.example/a?sig=1',
		])
	})

	test('synchronous attempt without a receipt behaves as today: no poll and no second submit', async () => {
		const ledger = new Ledger(':memory:')
		const { files } = memoryFiles()
		const clock = makeClock()

		const fake = fakeProvider({
			submit: async () => ({
				kind: 'done',
				data: { out: [{ $output: 0 }] },
				files: [{ url: 'https://files.example/sync-a' }],
				costNanoUsd: 3_000_000,
			}),
			poll: async () => {
				throw new Error('poll must not be called for a synchronous attempt')
			},
		})

		const run = newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: {
				now: clock.now,
				sleep: clock.sleep,
				pid: 1,
				isAlive: () => true,
				download: async () => gone(404),
			},
			deadline: clock.now() + 5_000,
		})

		const outcome = await run.generate(REQUEST)
		expect(outcome.kind).toBe('stopped')
		if (outcome.kind === 'stopped') expect(outcome.stop.code).toBe('PENDING')
		expect(fake.submits).toBe(1)
		expect(fake.polls).toBe(0)
	})

	test('replaces only addresses matched by file place, ignoring non-file changes and keeping first result frozen', async () => {
		const ledger = new Ledger(':memory:')
		const { files } = memoryFiles()
		const clock = makeClock()
		let polls = 0

		const fake = fakeProvider({
			submit: async () => ({ kind: 'accepted', ticket: { id: 'req_1' } }),
			poll: async () => {
				polls += 1
				if (polls === 1) {
					return {
						kind: 'done',
						data: {
							hero: { $output: 0 },
							layers: [{ mask: { $output: 1 } }],
							seed: 7,
						},
						files: [
							{ url: 'https://files.example/hero?v=1', extra: { tag: 'hero' } },
							{ url: 'https://files.example/mask?v=1', extra: { tag: 'mask' } },
						],
						costNanoUsd: 9_000_000,
					}
				}
				// Re-read swaps $output indices, drops `seed`, adds `signedAt`, and alters extra & cost.
				return {
					kind: 'done',
					data: {
						hero: { $output: 1 },
						layers: [{ mask: { $output: 0 } }],
						signedAt: 12345,
					},
					files: [
						{
							url: 'https://files.example/mask?v=2',
							extra: { tag: 'WRONG-MASK' },
						},
						{
							url: 'https://files.example/hero?v=2',
							extra: { tag: 'WRONG-HERO' },
						},
					],
					costNanoUsd: 999_000_000,
				}
			},
		})

		const run = newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: {
				now: clock.now,
				sleep: clock.sleep,
				pid: 1,
				isAlive: () => true,
				download: async (url) => {
					if (url.endsWith('v=1')) return refused(403)
					if (url.includes('/hero?v=2')) return okBody('HERO-BYTES')
					if (url.includes('/mask?v=2')) return okBody('MASK-BYTES')
					return gone(404)
				},
			},
			deadline: clock.now() + 60_000,
		})

		const outcome = await run.generate(REQUEST)
		expect(outcome.kind).toBe('done')
		if (outcome.kind === 'done') {
			expect(canonical(outcome.result)).toBe(
				canonical({
					hero: { $file: sha256Of('HERO-BYTES'), extra: { tag: 'hero' } },
					layers: [
						{ mask: { $file: sha256Of('MASK-BYTES'), extra: { tag: 'mask' } } },
					],
					seed: 7,
				}),
			)
			expect(outcome.costNanoUsd).toBe(9_000_000)
		}
		expect(fake.submits).toBe(1)
		expect(fake.polls).toBe(2)
	})

	test('bad re-reads (failed, waiting, missing file, moved file place, extra file) change nothing and only record trouble', async () => {
		const ledger = new Ledger(':memory:')
		const { files } = memoryFiles()
		const clock = makeClock()
		const responses: Polled[] = [
			// 1st poll: initial success
			{
				kind: 'done',
				data: { out: [{ $output: 0 }, { $output: 1 }], seed: 1 },
				files: [
					{ url: 'https://files.example/a?v=1' },
					{ url: 'https://files.example/b?v=1' },
				],
				costNanoUsd: 4_000_000,
			},
			// 2nd: failed
			{ kind: 'failed', message: 'unexpected failure' },
			// 3rd: waiting
			{ kind: 'waiting' },
			// 4th: missing file
			{
				kind: 'done',
				data: { out: [{ $output: 0 }], seed: 1 },
				files: [{ url: 'https://files.example/a?v=2' }],
			},
			// 5th: moved file place
			{
				kind: 'done',
				data: { images: [{ $output: 0 }, { $output: 1 }], seed: 1 },
				files: [
					{ url: 'https://files.example/a?v=3' },
					{ url: 'https://files.example/b?v=3' },
				],
			},
			// 6th: extra file
			{
				kind: 'done',
				data: {
					out: [{ $output: 0 }, { $output: 1 }, { $output: 2 }],
					seed: 1,
				},
				files: [
					{ url: 'https://files.example/a?v=4' },
					{ url: 'https://files.example/b?v=4' },
					{ url: 'https://files.example/c?v=4' },
				],
			},
			// 7th: valid fresh addresses
			{
				kind: 'done',
				data: { out: [{ $output: 0 }, { $output: 1 }] },
				files: [
					{ url: 'https://files.example/a?v=5' },
					{ url: 'https://files.example/b?v=5' },
				],
				costNanoUsd: 0,
			},
		]

		const fake = fakeProvider({
			submit: async () => ({ kind: 'accepted', ticket: { id: 'req_1' } }),
			poll: async () => responses.shift()!,
		})

		const run = newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: {
				now: clock.now,
				sleep: clock.sleep,
				pid: 1,
				isAlive: () => true,
				download: async (url) => {
					if (url.endsWith('v=1')) return refused(403)
					if (url.includes('/a?v=5')) return okBody('bytes-a')
					if (url.includes('/b?v=5')) return okBody('bytes-b')
					return gone(404)
				},
			},
			deadline: clock.now() + 120_000,
		})

		const outcome = await run.generate(REQUEST)
		expect(outcome.kind).toBe('done')
		if (outcome.kind === 'done') {
			expect(outcome.costNanoUsd).toBe(4_000_000)
			expect(canonical(outcome.result)).toBe(
				canonical({
					out: [{ $file: sha256Of('bytes-a') }, { $file: sha256Of('bytes-b') }],
					seed: 1,
				}),
			)
		}
		expect(fake.submits).toBe(1)
		expect(fake.polls).toBe(7)
		expect(clock.sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000])
	})

	test('two processes refreshing at once do not overwrite each other (CAS)', async () => {
		const ledger = new Ledger(':memory:')
		const { files } = memoryFiles()
		const clock = makeClock()
		let pollSeq = 0
		let releaseSecondPoll!: () => void
		const secondPollStarted = new Promise<void>((resolve) => {
			releaseSecondPoll = resolve
		})
		let resumeSecondPoll!: () => void
		const holdSecondPoll = new Promise<void>((resolve) => {
			resumeSecondPoll = resolve
		})

		const fake = fakeProvider({
			submit: async () => ({ kind: 'accepted', ticket: { id: 'req_1' } }),
			poll: async () => {
				pollSeq += 1
				if (pollSeq === 1) {
					return {
						kind: 'done',
						data: { out: [{ $output: 0 }] },
						files: [{ url: 'https://files.example/a?v=1' }],
						costNanoUsd: 1_000_000,
					}
				}
				if (pollSeq === 2) {
					releaseSecondPoll()
					await holdSecondPoll
					return {
						kind: 'done',
						data: { out: [{ $output: 0 }] },
						files: [{ url: 'https://files.example/a?v=2' }],
					}
				}
				return {
					kind: 'done',
					data: { out: [{ $output: 0 }] },
					files: [{ url: 'https://files.example/a?v=3' }],
				}
			},
		})

		const refreshResults: boolean[] = []
		const origRefresh = ledger.refreshDraft.bind(ledger)
		ledger.refreshDraft = (id, prev, next) => {
			const ok = origRefresh(id, prev, next)
			refreshResults.push(ok)
			return ok
		}

		let releaseDownloadV3!: () => void
		const holdDownloadV3 = new Promise<void>((resolve) => {
			releaseDownloadV3 = resolve
		})
		let downloadV3Entered!: () => void
		const v3Entered = new Promise<void>((resolve) => {
			downloadV3Entered = resolve
		})

		const makeMachine = (pid: number): Machine => ({
			now: clock.now,
			sleep: clock.sleep,
			pid,
			isAlive: () => true,
			download: async (url) => {
				if (url.endsWith('v=1')) return refused(403)
				if (url.endsWith('v=3')) {
					downloadV3Entered()
					await holdDownloadV3
					return okBody('fresh-v3')
				}
				throw new Error(`stale URL ${url} must not be written over v=3`)
			},
		})

		const runA = newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: makeMachine(1),
			runId: 'run_a',
			deadline: clock.now() + 60_000,
		})
		const runB = newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: makeMachine(2),
			runId: 'run_b',
			deadline: clock.now() + 60_000,
		})

		const promiseA = runA.generate(REQUEST)
		await secondPollStarted
		const promiseB = runB.generate(REQUEST)
		await v3Entered
		resumeSecondPoll()
		await new Promise<void>((r) => setTimeout(r, 10))
		releaseDownloadV3()

		const [outA, outB] = await Promise.all([promiseA, promiseB])
		expect(outA.kind).toBe('done')
		expect(outB.kind).toBe('done')
		expect(fake.submits).toBe(1)
		expect(refreshResults).toEqual([true, false])
	})

	test('bounded reads and BYTES_LOST when vendor keeps returning gone (rotating or unchanged), unlocked only by job.retry', async () => {
		for (const rotating of [true, false]) {
			const ledger = new Ledger(':memory:')
			const { files } = memoryFiles()
			const clock = makeClock()
			let seq = 0

			const fake = fakeProvider({
				submit: async () => ({ kind: 'accepted', ticket: { id: 'req_1' } }),
				poll: async () => {
					seq += 1
					return {
						kind: 'done',
						data: { out: [{ $output: 0 }] },
						files: [
							{
								url: rotating
									? `https://files.example/a?v=${seq}`
									: 'https://files.example/static-a',
							},
						],
						costNanoUsd: 1_000_000,
					}
				},
			})

			const run = newRun({
				ledger,
				files,
				provider: fake.provider,
				machine: {
					now: clock.now,
					sleep: clock.sleep,
					pid: 1,
					isAlive: () => true,
					download: async () => gone(404),
				},
				deadline: clock.now() + 1_000_000,
			})

			const outcome = await run.generate(REQUEST)
			expect(outcome.kind).toBe('stopped')
			if (outcome.kind !== 'stopped') throw new Error('expected stopped')
			expect(outcome.stop.code).toBe('BYTES_LOST')
			// 1 initial poll + 3 bounded refresh reads = 4 total polls.
			expect(fake.polls).toBe(4)
			expect(fake.submits).toBe(1)
			expect(clock.sleeps).toEqual(
				rotating ? [2_000, 4_000] : [1_000, 2_000, 4_000],
			)

			// Without job.retry, running again never pays a second time.
			const second = await newRun({
				ledger,
				files,
				provider: fake.provider,
				machine: {
					now: clock.now,
					sleep: clock.sleep,
					pid: 2,
					isAlive: () => true,
					download: async () => gone(404),
				},
				runId: 'run_2',
				deadline: clock.now() + 1_000_000,
			}).generate(REQUEST)
			expect(second.kind).toBe('stopped')
			expect(fake.submits).toBe(1)

			// A person's job.retry dismisses the delivering+trouble attempt.
			const retried = ledger.retry(outcome.stop.attemptId!, true, clock.now())
			expect(retried.kind).toBe('dismissed')
		}
	})

	test('restores locally missing bytes of a done job by refreshing an expired source_url before BYTES_LOST', async () => {
		const ledger = new Ledger(':memory:')
		const { files, bytes } = memoryFiles()
		const clock = makeClock()
		let seq = 0
		let allGone = false

		const fake = fakeProvider({
			submit: async () => ({ kind: 'accepted', ticket: { id: 'req_1' } }),
			poll: async () => {
				seq += 1
				return {
					kind: 'done',
					data: { out: [{ $output: 0 }] },
					files: [{ url: `https://files.example/a?v=${seq}` }],
					costNanoUsd: 1_000_000,
				}
			},
		})

		let expiredThrough = 0
		const makeMachine = (): Machine => ({
			now: clock.now,
			sleep: clock.sleep,
			pid: 1,
			isAlive: () => true,
			download: async (url) => {
				if (allGone) return gone(404)
				const v = Number(new URL(url).searchParams.get('v'))
				if (v <= expiredThrough) return refused(403)
				return okBody('done-bytes')
			},
		})

		const first = await newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: makeMachine(),
			deadline: clock.now() + 60_000,
		}).generate(REQUEST)
		expect(first.kind).toBe('done')
		expect(fake.submits).toBe(1)
		expect(fake.polls).toBe(1)

		// Delete local bytes; v=1 is now expired (403), v=2 from poll restores bytes.
		bytes.clear()
		expiredThrough = 1
		const restored = await newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: makeMachine(),
			runId: 'run_2',
			deadline: clock.now() + 60_000,
		}).generate(REQUEST)
		expect(restored.kind).toBe('done')
		expect(fake.submits).toBe(1)
		expect(fake.polls).toBe(2)

		// When poll fails with no_answer during done recovery, report PROVIDER_UNREACHABLE (not BYTES_LOST).
		bytes.clear()
		expiredThrough = 2
		const unreachable = await newRun({
			ledger,
			files,
			provider: {
				...fake.provider,
				poll: async () => ({ kind: 'no_answer', reason: 'HTTP 502' }),
			},
			machine: makeMachine(),
			runId: 'run_2b',
			deadline: clock.now() + 60_000,
		}).generate(REQUEST)
		expect(unreachable.kind).toBe('stopped')
		if (unreachable.kind === 'stopped')
			expect(unreachable.stop.code).toBe('PROVIDER_UNREACHABLE')

		// Permanently gone (404 across 3 re-reads) -> BYTES_LOST.
		bytes.clear()
		allGone = true
		const lost = await newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: makeMachine(),
			runId: 'run_3',
			deadline: clock.now() + 60_000,
		}).generate(REQUEST)
		expect(lost.kind).toBe('stopped')
		if (lost.kind === 'stopped') expect(lost.stop.code).toBe('BYTES_LOST')
		expect(fake.submits).toBe(1)
	})

	test('a file another run brought back meanwhile is not called lost', async () => {
		const text = 'done-bytes'
		const sha256 = sha256Of(text)
		const outcomeWhen = async (arrives: 'here' | 'in storage' | 'unknown') => {
			const ledger = new Ledger(':memory:')
			const { files, bytes } = memoryFiles()
			const clock = makeClock()
			const remote = new Map<string, Uint8Array>()
			let allGone = false
			let looks = 0
			const fake = fakeProvider({
				submit: async () => ({ kind: 'accepted', ticket: { id: 'req_1' } }),
				poll: async () => ({
					kind: 'done',
					data: { out: [{ $output: 0 }] },
					files: [{ url: 'https://files.example/a' }],
					costNanoUsd: 1_000_000,
				}),
			})
			const storage: Storage = {
				id: 'r2:acct/bucket',
				has: async (key) => remote.has(key),
				put: async () => {},
				get: async (key) => {
					looks += 1
					if (looks > 1 && arrives === 'unknown') throw new Error('R2 503')
					const found = remote.get(key)
					return found ? new Blob([found.slice()]).stream() : null
				},
				url: { kind: 'none', reason: 'not needed here' },
			}
			const generate = (runId: string, over: { storage?: Storage }) =>
				new Run({
					ledger,
					files,
					...over,
					providers: [fake.provider],
					machine: {
						now: clock.now,
						sleep: (ms) => {
							// Another run finishes its work while this one waits.
							if (allGone && arrives === 'here')
								bytes.set(sha256, new TextEncoder().encode(text))
							if (allGone && arrives === 'in storage')
								remote.set(sha256, new TextEncoder().encode(text))
							return clock.sleep(ms)
						},
						pid: 1,
						isAlive: () => true,
						download: async () => (allGone ? gone(404) : okBody(text)),
					},
					runId,
					budget: BUDGET,
					allowUnpriced: new Set(['test:gen']),
					deadline: clock.now() + 60_000,
				}).generate(REQUEST)

			expect((await generate('run_1', {})).kind).toBe('done')
			bytes.clear()
			allGone = true
			const outcome = await generate('run_2', { storage })
			expect(fake.submits).toBe(1)
			return outcome.kind === 'stopped' ? outcome.stop.code : outcome.kind
		}
		expect(await outcomeWhen('here')).toBe('done')
		expect(await outcomeWhen('in storage')).toBe('done')
		expect(await outcomeWhen('unknown')).toBe('PROVIDER_UNREACHABLE')
	})
})
