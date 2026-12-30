// The promise that matters most, attacked: whatever crashes, stalls, races or
// gets lost, nobody pays twice without saying so, and nothing paid for is
// forgotten. Several processes run the real executor over one real ledger; the
// provider, the clock and the network are a simulated world that knows what was
// really sent and charged.

import type { JobRequest } from '@celados/pica-core/identity'
import type { Quote, RateCard } from '@celados/pica-core/pricing'
import type {
	Delivered,
	Polled,
	Provider,
	Submitted,
	Ticket,
	Wire,
} from '@celados/pica-core/provider'
import type { Storage } from '@celados/pica-core/storage'

import { canonical } from '@celados/pica-core/canonical'
import { filesOf } from '@celados/pica-core/file'
import { identityOf } from '@celados/pica-core/identity'
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import type { FileStore } from '../src/files/local.ts'
import type { Outcome } from '../src/run/executor.ts'

import { Ledger } from '../src/ledger/ledger.ts'
import { Run } from '../src/run/executor.ts'

const UNIT = 1_000_000_000
const RATE_CARD: RateCard = {
	version: 'fake',
	source: { provider: 'fal', url: 'https://example.com', verifiedAt: '' },
	baseUsd: 0,
	rates: [{ meter: 'request', unitUsd: 1 }],
}
const QUOTE: Quote = {
	nanoUsd: UNIT,
	rateVersion: 'fake',
	usage: [{ meter: 'request', quantity: 1 }],
	bound: 'exact',
}

/** Two draws of one input send the same body; the others differ. */
const JOBS: JobRequest[] = [
	{ model: 'fake:async', input: { prompt: 'cat' }, take: 0 },
	{ model: 'fake:async', input: { prompt: 'cat' }, take: 1 },
	{ model: 'fake:sync', input: { prompt: 'dog' }, take: 0 },
]
const IDS = await Promise.all(
	JOBS.map(async (job) => (await identityOf(job)).id),
)

type Sent = {
	id: string
	account: string
	attemptId: string
	body: string
	fails: boolean
	readyAt: number
	listedAt: number
}

type Proc = {
	pid: number
	alive: boolean
	closed: boolean
	run: Run
	left: number
}

type Parked = { proc: Proc; at: number; go: () => void }

const flush = async () => {
	for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r))
}

type Broken = (ledger: Ledger) => void

class World {
	now = 1_000_000
	/** Faults stop for the ending, so that every job can be brought to one. */
	calm = false
	readonly sent: Sent[] = []
	readonly grants = new Map<string, number>()
	readonly seen: Record<string, number> = {}
	readonly wrong: string[] = []
	readonly ledger = new Ledger(':memory:')
	readonly #bytes = new Map<string, Uint8Array>()
	/** Optional remote mirror storage (R2) that can fail at any moment. */
	readonly #remote = new Map<string, Uint8Array>()
	/** What it ever held, also after it is lost there. */
	readonly #copied = new Set<string>()
	/** What each file held, also after its bytes are lost. */
	readonly #names = new Map<string, string>()
	/** Files the provider has deleted. */
	readonly #expired = new Set<string>()
	readonly #withStorage: boolean
	#parked: Parked[] = []
	#procs: Proc[] = []
	#state: number
	#pid = 0

	constructor(
		seed: number,
		readonly dayLimit: number,
		broken?: Broken,
		options: { withStorage?: boolean } = {},
	) {
		this.#state = seed >>> 0
		this.#withStorage = options.withStorage === true
		broken?.(this.ledger)
	}

	rnd(n: number) {
		this.#state = (Math.imul(this.#state, 1664525) + 1013904223) >>> 0
		return Math.floor((this.#state / 2 ** 32) * n)
	}

	saw(event: string) {
		this.seen[event] = (this.seen[event] ?? 0) + 1
	}

	fault(oneIn: number) {
		return !this.calm && this.rnd(oneIn) === 0
	}

	/** Every wait in the world; a killed process never comes back from one. */
	park(proc: Proc, ms: number): Promise<void> {
		return new Promise((go) => {
			if (proc.alive) this.#parked.push({ proc, at: this.now + ms, go })
		})
	}

	kill(proc: Proc) {
		proc.alive = false
		this.#parked = this.#parked.filter((each) => each.proc !== proc)
	}

	#arrive(proc: Proc, account: string, attemptId: string, body: string): Sent {
		const attempt = this.ledger.attempt(attemptId)
		if (attempt?.provider !== `fake:${account}`)
			this.wrong.push('a request was sent with an account not recorded')
		if (account === 'second') this.saw('sent with the second account')
		if (!attempt || attempt.state === 'claimed')
			this.wrong.push('a request was sent before it was recorded')
		if (attempt?.dismissed)
			this.wrong.push('a dismissed attempt sent a request')
		if (proc.closed) this.wrong.push('a run that ended sent a request')
		const sent = {
			id: `req_${this.sent.length}`,
			account,
			attemptId,
			body,
			fails: this.rnd(5) === 0,
			readyAt: this.now + this.rnd(60_000),
			listedAt: this.now + this.rnd(40_000),
		}
		this.sent.push(sent)
		return sent
	}

	#deliver(sent: Sent, bytes: boolean): Delivered {
		return {
			data: { out: { $output: 0 }, seed: 1 },
			files: [
				bytes
					? { bytes: new TextEncoder().encode(sent.id), contentType: 'x/y' }
					: { url: `https://files.example/${sent.id}` },
			],
		}
	}

	provider(proc: Proc, account: string): Provider {
		return {
			id: `fake:${account}`,
			prefix: 'fake',
			prepare: async (request) => {
				await this.park(proc, this.rnd(50))
				if (this.fault(20)) throw new Error('no price today')
				return {
					request: { model: request.model, body: request.input },
					price: { quote: QUOTE, rateCard: RATE_CARD },
				}
			},
			measure: (price) => price.quote.nanoUsd,
			submit: async (prepared, turn): Promise<Submitted> => {
				await this.park(proc, this.rnd(8) === 0 ? 700_000 : this.rnd(3000))
				for (const file of Object.values(turn.files)) {
					if (file.sign) {
						await file.sign(3600)
						this.saw('signed from storage')
					}
				}
				if (this.fault(12)) {
					this.saw('upload failed')
					throw new Error('upload failed')
				}
				const body = canonical(prepared)
				turn.send(prepared)
				if (this.fault(10)) {
					this.saw('killed between the gate and the request')
					this.kill(proc)
					return await this.park(proc, 0).then(() => ({
						kind: 'unknown',
						reason: '',
					}))
				}
				const slow = this.rnd(8) === 0 ? 120_000 : this.rnd(3000)
				if (this.fault(8)) {
					await this.park(proc, slow)
					const kind = (['busy', 'account', 'rejected'] as const)[this.rnd(3)]!
					this.saw(kind)
					return { kind, message: kind }
				}
				if (this.fault(10)) {
					await this.park(proc, slow)
					this.saw('lost on the way')
					return { kind: 'unknown', reason: 'reset' }
				}
				const sent = this.#arrive(proc, account, turn.attemptId, body)
				const lost = this.fault(4)
				await this.park(proc, slow)
				if (this.ledger.attempt(turn.attemptId)?.state !== 'sending')
					this.saw('late receipt')
				if (lost) {
					this.saw('answer lost')
					return { kind: 'unknown', reason: 'reset' }
				}
				if (prepared.model === 'sync' && !sent.fails) {
					this.saw('answered at once')
					return { kind: 'done', ...this.#deliver(sent, true) }
				}
				return { kind: 'accepted', ticket: { id: sent.id } }
			},
			poll: async (_wire: Wire, ticket: Ticket): Promise<Polled> => {
				await this.park(proc, this.rnd(500))
				if (this.fault(6)) return { kind: 'no_answer', reason: 'HTTP 502' }
				const sent = this.sent.find((each) => each.id === ticket.id)
				if (sent && sent.account !== account)
					this.wrong.push('a request was read back with another account')
				if (!sent || this.now < sent.readyAt) return { kind: 'waiting' }
				if (sent.fails) return { kind: 'failed', message: 'refused' }
				return { kind: 'done', ...this.#deliver(sent, false) }
			},
			balance: async () => ({ kind: 'no_answer', reason: 'nobody asks' }),
			recover: {
				kind: 'lookup',
				lookup: async (wire) => {
					await this.park(proc, this.rnd(500))
					if (this.fault(6)) throw new Error('HTTP 502')
					const body = canonical(wire)
					return this.sent
						.filter(
							(each) =>
								each.account === account &&
								each.body === body &&
								this.now >= each.listedAt &&
								!(each.fails && this.now >= each.readyAt),
						)
						.map((each) => ({ id: each.id }))
				},
			},
		}
	}

	#files(): FileStore {
		const bytes = this.#bytes
		const names = this.#names
		return {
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
				names.set(sha256, whole.toString())
			},
			async ingest(body, hint) {
				const parts: Uint8Array[] = []
				for await (const part of body) parts.push(part)
				const whole = Buffer.concat(parts)
				const sha256 = createHash('sha256').update(whole).digest('hex')
				bytes.set(sha256, whole)
				names.set(sha256, whole.toString())
				return {
					sha256,
					contentType: hint.contentType ?? 'x/y',
					size: whole.length,
				}
			},
		}
	}

	#remoteStorage(proc: Proc): Storage {
		const remote = this.#remote
		return {
			id: 'r2:fake/bucket/prefix',
			has: async (sha256) => {
				await this.park(proc, this.rnd(200))
				if (this.fault(4)) {
					this.saw('storage has failed')
					throw new Error('R2 HEAD 503')
				}
				return remote.has(sha256)
			},
			put: async (sha256, body, meta, signal) => {
				await this.park(proc, this.rnd(300))
				signal.throwIfAborted()
				if (this.fault(3)) {
					this.saw('storage put failed')
					throw new Error('R2 PUT 503')
				}
				const parts: Uint8Array[] = []
				for await (const part of body) {
					signal.throwIfAborted()
					parts.push(part)
				}
				const whole = Buffer.concat(parts)
				const digest = createHash('sha256').update(whole).digest('hex')
				if (digest !== sha256 || whole.length !== meta.size)
					throw new Error(`These bytes are not ${sha256}.`)
				if (!remote.has(sha256)) {
					remote.set(sha256, whole)
					this.#copied.add(sha256)
					this.saw('copied to storage')
				}
			},
			get: async (sha256, signal) => {
				await this.park(proc, this.rnd(300))
				signal.throwIfAborted()
				if (this.fault(4)) {
					this.saw('storage get failed')
					throw new Error('R2 GET 503')
				}
				const found = remote.get(sha256)
				if (!found) return null
				this.saw('restored from storage')
				const copy = found.slice()
				return new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(copy)
						controller.close()
					},
				})
			},
			url: {
				kind: 'signed',
				sign: async (sha256, ttlSeconds) => {
					await this.park(proc, this.rnd(100))
					if (this.fault(5)) {
						this.saw('storage sign failed')
						throw new Error('R2 sign failed')
					}
					return `https://r2.example/${sha256}?ttl=${ttlSeconds}`
				},
			},
		}
	}

	spawn(jobs: JobRequest[], ms: number, harvest: boolean): Promise<Outcome[]> {
		const proc: Proc = {
			pid: ++this.#pid,
			alive: true,
			closed: false,
			left: jobs.length,
			run: undefined as never,
		}
		proc.run = new Run({
			ledger: this.ledger,
			files: this.#files(),
			...(this.#withStorage ? { storage: this.#remoteStorage(proc) } : {}),
			providers: ['main', 'second'].map((name) => this.provider(proc, name)),
			machine: {
				now: () => this.now,
				sleep: (wait) => this.park(proc, wait),
				pid: proc.pid,
				// A process that is alive may still look dead for a while.
				isAlive: (pid) =>
					this.#procs.some((each) => each.pid === pid && each.alive) &&
					!this.fault(30),
				download: async (url) => {
					await this.park(proc, this.rnd(500))
					if (this.fault(5)) throw new Error('HTTP 503')
					const name = url.split('/').at(-1)!
					if (this.#expired.has(name)) return null
					return {
						body: new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode(name))
								controller.close()
							},
						}),
					}
				},
			},
			runId: `run_${proc.pid}`,
			budget: {
				perRunNanoUsd: 100 * UNIT,
				perDayNanoUsd: this.dayLimit,
				dayStart: 0,
			},
			allowUnpriced: new Set(),
			deadline: this.now + ms,
		})
		this.#procs.push(proc)
		if (harvest) void proc.run.harvest()
		return Promise.all(
			jobs.map(async (job) => {
				const outcome = await proc.run.generate(job)
				if (outcome.kind === 'done' && this.#withStorage) {
					const files = filesOf(outcome.result)
					const missing = files.filter((each) => !this.#copied.has(each))
					if (proc.run.uncopied(files).count < missing.length)
						this.wrong.push('a file was called copied that never was')
				}
				return outcome
			}),
		)
	}

	/** Lets one thing in the world happen. False when nothing is left to. */
	async step(): Promise<boolean> {
		await flush()
		this.check()
		if (this.#parked.length === 0) return false
		const ready = this.#parked.filter((each) => each.at <= this.now)
		if (ready.length === 0) {
			this.now = Math.min(...this.#parked.map((each) => each.at))
			return true
		}
		const next = ready[this.rnd(ready.length)]!
		if (this.fault(60)) {
			this.saw('killed')
			this.kill(next.proc)
			return true
		}
		if (this.fault(80)) {
			this.saw('ended by its host')
			next.proc.closed = true
			next.proc.run.close()
		}
		this.#parked = this.#parked.filter((each) => each !== next)
		next.go()
		return true
	}

	/** The disk loses a finished file, and sometimes the provider (and rarely remote) has too. */
	lose(jobId: string) {
		const attempt = this.ledger.current(jobId)
		if (attempt?.state !== 'done') return
		for (const sha256 of filesOf(attempt.result)) {
			this.#bytes.delete(sha256)
			if (this.rnd(3) === 0) this.#expired.add(this.#names.get(sha256)!)
			if (this.#withStorage && this.rnd(5) === 0) this.#remote.delete(sha256)
		}
		this.saw('bytes lost')
	}

	/** A person gives up on an attempt that has nowhere to go. */
	retry(jobId: string, lost = false) {
		const attempt = this.ledger.current(jobId)
		if (!attempt) return
		if (this.ledger.retry(attempt.id, !lost, this.now).kind !== 'dismissed')
			return
		this.saw('retried')
		this.grants.set(jobId, (this.grants.get(jobId) ?? 0) + 1)
	}

	check() {
		const spent = this.ledger.spentSince(0)
		if (spent < this.sent.length * UNIT)
			this.wrong.push('the ledger lost money that was spent')
		if (spent > this.dayLimit) this.wrong.push('over the daily budget')
		for (const jobId of IDS) {
			const paid = this.sent.filter(
				(each) => this.ledger.attempt(each.attemptId)?.jobId === jobId,
			).length
			if (paid > 1 + (this.grants.get(jobId) ?? 0))
				this.wrong.push('a job was paid for twice')
		}
	}

	checkOutcome(jobId: string, body: string, outcome: Outcome) {
		if (outcome.kind === 'stopped' && outcome.stop.code === 'BYTES_LOST') {
			// Read from the ledger: a matched receipt may be another attempt's.
			const attempt = this.ledger.attempt(outcome.stop.attemptId ?? '')
			const gone =
				attempt?.state === 'done' &&
				filesOf(attempt.result).some(
					(sha256) =>
						(!this.#withStorage || !this.#remote.has(sha256)) &&
						(this.ledger.sourceOf(sha256) === null ||
							this.#expired.has(this.#names.get(sha256)!)),
				)
			if (!gone)
				this.wrong.push('a file that can be fetched again was called lost')
		}
		if (outcome.kind !== 'done') return
		const names = filesOf(outcome.result).map((sha256) =>
			this.#names.get(sha256),
		)
		const source = this.sent.find((each) => each.id === names[0])
		if (names.length !== 1 || !source || source.fails)
			this.wrong.push(`${jobId} is done without a delivered file`)
		else if (source.body !== body)
			this.wrong.push(`${jobId} got the result of another request`)
	}

	/** In calm weather with remote storage, every done job's files must be caught up in remote too. */
	checkMirrored(ends: readonly Outcome[]) {
		if (!this.#withStorage) return
		for (const end of ends) {
			if (end.kind !== 'done') continue
			for (const sha256 of filesOf(end.result)) {
				if (!this.#remote.has(sha256))
					this.wrong.push(`${end.jobId} was not caught up to remote storage`)
			}
		}
	}
}

const bodyOf = (job: JobRequest) =>
	canonical({ model: job.model.slice('fake:'.length), body: job.input })

async function live(
	seed: number,
	broken?: Broken,
	options: { withStorage?: boolean } = {},
) {
	const tight = seed % 5 === 0
	const world = new World(seed, (tight ? 2 : 100) * UNIT, broken, options)
	const spawn = (ms: number, harvest: boolean) => {
		const jobs = JOBS.filter(() => world.rnd(3) > 0)
		void world.spawn(jobs, ms, harvest).then((outcomes) => {
			for (const [i, outcome] of outcomes.entries()) {
				world.checkOutcome(
					outcome.kind === 'stopped' ? '' : outcome.jobId,
					bodyOf(jobs[i]!),
					outcome,
				)
				if (outcome.kind === 'stopped') world.saw(outcome.stop.code)
			}
		})
	}
	spawn(100_000, false)
	for (let i = 0; i < 60 && world.wrong.length === 0; i++) {
		if (world.rnd(12) === 0) spawn(100_000, world.rnd(2) === 0)
		if (world.rnd(25) === 0) world.retry(IDS[world.rnd(IDS.length)]!)
		if (world.rnd(12) === 0) world.lose(IDS[world.rnd(IDS.length)]!)
		if (!(await world.step())) spawn(100_000, true)
	}
	// Calm weather: every job reaches an end, and whoever is in doubt asks a person.
	world.calm = true
	let ends: Outcome[] = []
	for (let round = 0; round < 8 && world.wrong.length === 0; round++) {
		let settled = false
		void world.spawn(JOBS, 1_000_000, true).then((outcomes) => {
			ends = outcomes
			settled = true
		})
		while (!settled && world.wrong.length === 0 && (await world.step()));
		await flush()
		for (const [i, end] of ends.entries())
			world.checkOutcome(IDS[i]!, bodyOf(JOBS[i]!), end)
		if (ends.every((end) => end.kind !== 'stopped')) break
		for (const end of ends) {
			if (end.kind !== 'stopped') continue
			const { code, jobId } = end.stop
			if (code === 'UNKNOWN_SUBMIT') world.retry(jobId)
			if (code === 'BYTES_LOST') world.retry(jobId, true)
		}
	}
	if (world.wrong.length === 0) {
		for (const end of ends)
			if (
				end.kind === 'stopped' &&
				!(tight && end.stop.code === 'BUDGET_EXCEEDED')
			)
				world.wrong.push(
					`no way out: ${end.stop.code}, ${world.ledger.current(end.stop.jobId)?.state}`,
				)
		world.checkMirrored(ends)
	}
	return world
}

async function many(
	count: number,
	broken?: Broken,
	options: { withStorage?: boolean } = {},
) {
	const wrong = new Map<string, number>()
	const seen: Record<string, number> = {}
	for (let seed = 1; seed <= count; seed++) {
		const world = await live(seed * 7919, broken, options)
		for (const each of new Set(world.wrong))
			wrong.set(each, (wrong.get(each) ?? 0) + 1)
		for (const [event, times] of Object.entries(world.seen))
			seen[event] = (seen[event] ?? 0) + times
	}
	return { wrong: Object.fromEntries(wrong), seen }
}

const WORLDS = Number(process.env.PICA_WORLDS ?? 400)

describe('a job is paid for once', () => {
	test('whatever crashes, stalls, races or gets lost', async () => {
		const { wrong, seen } = await many(WORLDS)
		expect(wrong).toEqual({})
		// The trouble really happened.
		for (const event of [
			'killed',
			'killed between the gate and the request',
			'ended by its host',
			'upload failed',
			'busy',
			'account',
			'sent with the second account',
			'rejected',
			'lost on the way',
			'answer lost',
			'late receipt',
			'answered at once',
			'retried',
			'bytes lost',
			'BYTES_LOST',
			'PROVIDER_UNREACHABLE',
			'PENDING',
			'UNKNOWN_SUBMIT',
			'ACCOUNT_REFUSED',
			'BUDGET_EXCEEDED',
		])
			expect([event, seen[event] ?? 0]).not.toEqual([event, 0])
	}, 60_000)

	test('with a remote storage that fails at any moment', async () => {
		const { wrong, seen } = await many(WORLDS, undefined, {
			withStorage: true,
		})
		expect(wrong).toEqual({})
		for (const event of [
			'copied to storage',
			'storage put failed',
			'storage get failed',
			'restored from storage',
			'bytes lost',
			'BYTES_LOST',
		])
			expect([event, seen[event] ?? 0]).not.toEqual([event, 0])
	}, 60_000)

	// The checker itself: each safeguard, taken out, must be missed.
	test.each<[string, Broken]>([
		[
			'the gate does not look again',
			(ledger) => {
				const send = ledger.send.bind(ledger)
				ledger.send = (...args) => {
					try {
						send(...args)
					} catch {}
				}
			},
		],
		[
			'a lost answer counts as never sent',
			(ledger) => {
				ledger.unknown = (id) =>
					ledger.failed(id, { kind: 'busy', message: '' }, 0)
			},
		],
	])(
		'without a safeguard it is noticed: %s',
		async (_name, broken) => {
			const { wrong } = await many(150, broken)
			expect(Object.keys(wrong)).not.toEqual([])
		},
		60_000,
	)
})
