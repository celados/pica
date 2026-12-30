// Verifies step 2 of the provider-extensions proposal: when a vendor's download
// address explicitly expires (401/403/404/410), the executor re-reads the job
// with its original receipt and replaces only the addresses (frozen shape, file
// list and cost; CAS draft update; bounded reads; BYTES_LOST when gone).

import type { JobRequest } from '@celados/pica-core/identity'
import type {
	Delivered,
	Polled,
	Provider,
	Ticket,
	Wire,
} from '@celados/pica-core/provider'

import { canonical } from '@celados/pica-core/canonical'
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import type { FileStore } from '../src/files/local.ts'
import type { Budget } from '../src/ledger/ledger.ts'
import type { Machine } from '../src/run/executor.ts'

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

const streamOf = (text: string) =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(text))
			controller.close()
		},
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
	test('machine.download treats 401/403/404/410 as dead (null) and throws on 5xx/429/network errors/timeouts', async () => {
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
			for (const status of [401, 403, 404, 410]) {
				const res = await realMachine.download(
					`http://127.0.0.1:${server.port}/${status}`,
					signal,
				)
				expect(res, `HTTP ${status}`).toBeNull()
			}
			for (const status of [400, 408, 429, 500, 502, 503, 504]) {
				await expect(
					realMachine.download(
						`http://127.0.0.1:${server.port}/${status}`,
						signal,
					),
					`HTTP ${status}`,
				).rejects.toThrow(`HTTP ${status}`)
			}
			// Aborted/timed-out download throws (never null).
			await expect(
				realMachine.download(
					`http://127.0.0.1:${server.port}/slow`,
					AbortSignal.timeout(30),
				),
			).rejects.toThrow()
		} finally {
			await server.stop(true)
		}
		// Connection refused (network error) throws (never null).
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
				download: async (url) => {
					if (url.endsWith('sig=1')) return null
					return { body: streamOf('image-bytes-a'), contentType: 'image/png' }
				},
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
					return { body: streamOf('ok-bytes'), contentType: 'image/png' }
				},
			},
			deadline: clock.now() + 60_000,
		})

		const outcome = await run.generate(REQUEST)
		expect(outcome.kind).toBe('done')
		expect(fake.submits).toBe(1)
		expect(fake.polls).toBe(1) // Only the initial poll; never re-read on 5xx/timeout.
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
				download: async () => null,
			},
			deadline: clock.now() + 5_000,
		})

		const outcome = await run.generate(REQUEST)
		expect(outcome.kind).toBe('stopped')
		if (outcome.kind === 'stopped') expect(outcome.stop.code).toBe('PENDING')
		expect(fake.submits).toBe(1)
		expect(fake.polls).toBe(0)
	})

	test('replaces only addresses matched by field position, keeping shape, file list, extra and cost frozen', async () => {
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
				// Re-read swaps $output indices and alters non-address metadata & cost.
				return {
					kind: 'done',
					data: {
						hero: { $output: 1 },
						layers: [{ mask: { $output: 0 } }],
						seed: 999,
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
					if (url.endsWith('v=1')) return null
					if (url.includes('/hero?v=2')) return { body: streamOf('HERO-BYTES') }
					if (url.includes('/mask?v=2')) return { body: streamOf('MASK-BYTES') }
					return null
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

	test('bad re-reads (failed, waiting, missing file, different shape) change nothing and only record trouble', async () => {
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
			// 5th: different shape (different key)
			{
				kind: 'done',
				data: { images: [{ $output: 0 }, { $output: 1 }], seed: 1 },
				files: [
					{ url: 'https://files.example/a?v=3' },
					{ url: 'https://files.example/b?v=3' },
				],
			},
			// 6th: different shape (same file fields, changed scalar type)
			{
				kind: 'done',
				data: { out: [{ $output: 0 }, { $output: 1 }], seed: 'bad' },
				files: [
					{ url: 'https://files.example/a?v=4' },
					{ url: 'https://files.example/b?v=4' },
				],
			},
			// 7th: valid fresh addresses
			{
				kind: 'done',
				data: { out: [{ $output: 0 }, { $output: 1 }], seed: 1 },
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
					if (url.endsWith('v=1')) return null
					if (url.includes('/a?v=5')) return { body: streamOf('bytes-a') }
					if (url.includes('/b?v=5')) return { body: streamOf('bytes-b') }
					return null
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
		// Exponential backoff ran across the 5 bad re-reads.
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
					// Process A's refresh arrives second and carries an older token (v=2).
					releaseSecondPoll()
					await holdSecondPoll
					return {
						kind: 'done',
						data: { out: [{ $output: 0 }] },
						files: [{ url: 'https://files.example/a?v=2' }],
					}
				}
				// Process B's refresh lands first with v=3.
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

		// Pause download of v=3 so Process A's CAS fires while state is still `delivering`.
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
				if (url.endsWith('v=1')) return null
				if (url.endsWith('v=3')) {
					downloadV3Entered()
					await holdDownloadV3
					return { body: streamOf('fresh-v3') }
				}
				// v=2 must never overwrite v=3.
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
		// Now draft in ledger is v=3; let Process A finish its stale poll (v=2) and attempt CAS.
		resumeSecondPoll()
		await new Promise<void>((r) => setTimeout(r, 10))
		releaseDownloadV3()

		const [outA, outB] = await Promise.all([promiseA, promiseB])
		expect(outA.kind).toBe('done')
		expect(outB.kind).toBe('done')
		expect(fake.submits).toBe(1)
		expect(refreshResults).toEqual([true, false])
	})

	test('bounded reads and BYTES_LOST when vendor keeps handing out dead addresses, unlocked only by job.retry', async () => {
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
					files: [{ url: `https://files.example/a?v=${seq}` }],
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
				download: async () => null, // Every rotating address is dead.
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
		expect(clock.sleeps).toEqual([2_000, 4_000])

		// Without job.retry, running again never pays a second time.
		const again = newRun({
			ledger,
			files,
			provider: fake.provider,
			machine: {
				now: clock.now,
				sleep: clock.sleep,
				pid: 2,
				isAlive: () => true,
				download: async () => null,
			},
			runId: 'run_2',
			deadline: clock.now() + 1_000_000,
		})
		const second = await again.generate(REQUEST)
		expect(second.kind).toBe('stopped')
		expect(fake.submits).toBe(1)

		// A person's job.retry dismisses the delivering+trouble attempt so a new run may pay.
		const retried = ledger.retry(outcome.stop.attemptId!, true, clock.now())
		expect(retried.kind).toBe('dismissed')
	})

	test('stops in 1 re-read with BYTES_LOST when vendor returns the same dead address', async () => {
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
				download: async () => null,
			},
			deadline: clock.now() + 1_000_000,
		})

		const outcome = await run.generate(REQUEST)
		expect(outcome.kind).toBe('stopped')
		if (outcome.kind === 'stopped') expect(outcome.stop.code).toBe('BYTES_LOST')
		expect(fake.polls).toBe(2) // 1 initial + 1 confirming same dead URL.
		expect(fake.submits).toBe(1)
	})

	test('restores locally missing bytes of a done job by refreshing an expired source_url before BYTES_LOST', async () => {
		const ledger = new Ledger(':memory:')
		const { files, bytes } = memoryFiles()
		const clock = makeClock()
		let seq = 0
		let gone = false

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
				if (gone) return null
				const v = Number(new URL(url).searchParams.get('v'))
				if (v <= expiredThrough) return null
				return { body: streamOf('done-bytes') }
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

		// Delete local bytes; v=1 is now expired, but v=2 from poll restores the bytes.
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

		// Now vendor permanently deletes the file too -> BYTES_LOST.
		bytes.clear()
		gone = true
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
})
