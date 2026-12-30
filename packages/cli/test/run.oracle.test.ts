// The promise that matters most, attacked: whatever crashes, stalls, races or
// gets lost, nobody pays twice without saying so, and nothing paid for is
// forgotten. Several processes run the real executor over one real ledger; the
// provider, the clock and the network are a simulated world that knows what was
// really sent and charged.

import type { JobRequest } from '@celados/pica-core/identity'
import type { Provider } from '@celados/pica-core/provider'
import type { Storage } from '@celados/pica-core/storage'
import type {
	FakeModel,
	Link,
	Received,
	RereadFault,
	Troubles,
} from '@celados/pica-testkit/vendor'

import { canonical } from '@celados/pica-core/canonical'
import { filesOf } from '@celados/pica-core/file'
import { identityOf } from '@celados/pica-core/identity'
import { FakeVendor } from '@celados/pica-testkit/vendor'
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import type { FileStore } from '../src/files/local.ts'
import type { Attempt, Budget } from '../src/ledger/ledger.ts'
import type { Outcome, Stop } from '../src/run/executor.ts'

import { Ledger } from '../src/ledger/ledger.ts'
import { Run } from '../src/run/executor.ts'

const UNIT = 1_000_000_000
const model = (about: Partial<FakeModel> = {}): FakeModel => ({
	fileNanoUsd: UNIT,
	files: 1,
	quote: 'exact',
	bill: 'measured',
	answers: 'later',
	...about,
})
const MODELS: Record<string, FakeModel> = {
	one: model(),
	set: model({ files: 2, quote: 'ceiling', bill: 'reported' }),
	fewer: model({ files: 2, quote: 'ceiling' }),
	now: model({ answers: 'at once', bill: 'reported' }),
	agreed: model({ quote: 'none', bill: 'reported' }),
	unasked: model({ quote: 'none' }),
	huge: model({ files: 3 }),
}
/** The first account has too little for two files, and none has enough for three. */
const LIMITS = { main: UNIT, second: 2 * UNIT }
const ACCOUNTS = ['main', 'second']
/** One vendor for each way a lost answer can be settled. */
const VENDORS = {
	list: 'lookup',
	key: 'resubmit',
	mute: 'none',
} as const
const ALLOWED = new Set(['list:agreed', 'key:agreed', 'mute:agreed'])

const job = (name: string, prompt: string, take = 0): JobRequest => ({
	model: name,
	input: { prompt },
	take,
})
/** Two draws of one input send the same body; the others differ. */
const SCENARIOS: JobRequest[][] = [
	[
		job('list:one', 'cat'),
		job('list:one', 'cat', 1),
		job('list:set', 'dog'),
		job('list:huge', 'owl'),
	],
	[job('key:one', 'cat'), job('key:now', 'dog'), job('key:fewer', 'owl')],
	[job('mute:one', 'cat'), job('mute:now', 'dog'), job('mute:set', 'owl')],
	[
		job('list:agreed', 'cat'),
		job('key:unasked', 'dog'),
		job('mute:one', 'owl'),
	],
]
const IDS = new Map(
	await Promise.all(
		SCENARIOS.flat().map(
			async (each) => [each, (await identityOf(each)).id] as const,
		),
	),
)
const idOf = (request: JobRequest) => IDS.get(request)!

const sha256Of = (text: string) =>
	createHash('sha256').update(text).digest('hex')

/** Uploads that take longer may be taken over by another process. */
const LONGEST_UPLOAD_MS = 5 * 60_000
/** No vendor takes longer to answer a submit; the executor may count on it. */
const LONGEST_SUBMIT_MS = 60_000

/** The longest it takes here to read a storage and a provider for one file. */
const LOOKING_MS = 1000

type Proc = {
	pid: number
	alive: boolean
	closed: boolean
	/** Nothing went wrong from its start on. */
	calm: boolean
	/** Another process was once told that this one is dead. */
	doubted: boolean
	run: Run
	/** What turned this process away: an account for all, or for one job. */
	refusals: Set<string>
	/** Request ids this process has tried to download. */
	downloaded: Set<string>
	/** Request ids for which this process received a dead (null) download. */
	sawDead: Set<string>
	/** Valid `done` re-reads this process performed while an attempt was `delivering`. */
	deliveringRereads: Map<string, number>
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
	readonly vendors: FakeVendor[]
	/** Who holds the receipt of a request, as the ledger first had it. */
	readonly #holders = new Map<string, string>()
	/** Attempts that ever entered `delivering`: they must never revert to `failed` or `accepted`. */
	readonly #deliveredAttempts = new Set<string>()
	readonly grants = new Map<string, number>()
	readonly seen: Record<string, number> = {}
	readonly wrong: string[] = []
	readonly ledger = new Ledger(':memory:')
	readonly #bytes = new Map<string, Uint8Array>()
	/** Optional remote mirror storage (R2) that can fail at any moment. */
	readonly #remote = new Map<string, Uint8Array>()
	/** What it ever held, also after it is lost there. */
	readonly #copied = new Set<string>()
	/** When each was last used there: what is in use does not vanish. */
	readonly #usedAt = new Map<string, number>()
	/** What was deleted there, and nobody has been told. */
	readonly #vanished = new Set<string>()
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
		readonly jobs: readonly JobRequest[],
		readonly budget: Budget,
		broken?: Broken,
		options: { withStorage?: boolean } = {},
	) {
		this.#state = seed >>> 0
		this.#withStorage = options.withStorage === true
		broken?.(this.ledger)
		const accepted = this.ledger.accepted.bind(this.ledger)
		this.ledger.accepted = (id, ticket) => {
			const taken = accepted(id, ticket)
			const attempt = this.ledger.attempt(id)
			if (attempt?.state === 'accepted' && attempt.ticket.id === ticket.id)
				this.#holders.set(ticket.id, id)
			return taken
		}
		const delivering = this.ledger.delivering.bind(this.ledger)
		this.ledger.delivering = (id, draft) => {
			delivering(id, draft)
			if (this.ledger.attempt(id)?.state === 'delivering')
				this.#deliveredAttempts.add(id)
		}
		const refreshDraft = this.ledger.refreshDraft.bind(this.ledger)
		this.ledger.refreshDraft = (id, previous, next) => {
			const before = this.ledger.attempt(id)
			const swapped = refreshDraft(id, previous, next)
			const after = this.ledger.attempt(id)
			if (
				before?.state === 'delivering' &&
				before.draftRaw !== previous &&
				after?.state === 'delivering' &&
				after.draftRaw !== before.draftRaw
			)
				this.wrong.push('a stale draft refresh overwrote a newer draft')
			if (before?.state === 'delivering' && before.draftRaw !== previous)
				this.saw('concurrent draft refresh avoided')
			return swapped
		}
		this.vendors = Object.entries(VENDORS).map(
			([prefix, recovery]) =>
				new FakeVendor({
					prefix,
					recovery,
					models: MODELS,
					limits: LIMITS,
					now: () => this.now,
					fate: () => ({
						fails: this.rnd(5) === 0,
						readyAt: this.now + this.rnd(60_000),
						listedAt: this.now + this.rnd(40_000),
					}),
					onReceived: (received) => this.#arrived(prefix, received),
					// Rotating signed URLs on `list` and `key`; static URLs on `mute`.
					...(prefix !== 'mute'
						? {
								urlTtlMs: (deliveryCount) => {
									if (this.calm) return 1_000_000
									if (deliveryCount === 1)
										return this.rnd(2) === 0 ? 0 : this.rnd(200)
									if (deliveryCount === 2)
										return this.rnd(4) === 0 ? 0 : 1_000_000
									return 1_000_000
								},
							}
						: {}),
					reread: (): RereadFault | null => {
						if (!this.fault(2)) return null
						const fault = (
							['failed', 'waiting', 'missing_file', 'wrong_shape'] as const
						)[this.rnd(4)]!
						this.saw(`reread: ${fault}`)
						return fault
					},
				}),
		)
	}

	get received() {
		return this.vendors.flatMap((vendor) => vendor.received)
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
		for (const job of this.jobs) {
			const attempt = this.ledger.current(idOf(job))
			if (attempt?.state === 'delivering' && attempt.ticket) {
				for (const file of attempt.draft.files) {
					if ('url' in file) {
						const name = this.#fileOfUrl(file.url)
						for (const vendor of this.vendors) vendor.expireUrlsOf(name)
					}
				}
				this.saw('killed with expired delivering url')
			}
		}
	}

	#fileOfUrl(url: string): string {
		const last = url.split('/').at(-1) ?? ''
		return last.split('?')[0] ?? ''
	}

	#arrived(prefix: string, received: Received) {
		const { account, quotedNanoUsd } = received
		const attempt = this.ledger.attempt(received.attemptId)
		if (attempt?.provider !== `${prefix}:${account}`)
			this.wrong.push('a request was sent with an account not recorded')
		if (account === 'second') this.saw('sent with the second account')
		if (!attempt || attempt.state === 'claimed')
			this.wrong.push('a request was sent before it was recorded')
		if (attempt?.dismissed)
			this.wrong.push('a dismissed attempt sent a request')
		if (quotedNanoUsd === null) {
			this.saw('sent without a price')
			if (!ALLOWED.has(`${prefix}:${received.model}`))
				this.wrong.push('a price nobody could tell was not agreed to')
		}
	}

	#link(proc: Proc): Link {
		return {
			wait: async (at) => {
				const slow = this.rnd(8)
				const ms = {
					prepare: () => this.rnd(50),
					upload: () => (slow === 0 ? 700_000 : this.rnd(3000)),
					send: () => 0,
					answer: () =>
						slow === 0 ? 120_000 : slow === 1 ? 45_000 : this.rnd(3000),
					poll: () => this.rnd(500),
					lookup: () => this.rnd(500),
					balance: () => 0,
				}[at]()
				await this.park(proc, ms)
			},
			trouble: (at) => {
				const found = this.#trouble(proc)[at]()
				if (found) this.saw(`${at}: ${found}`)
				return found
			},
		}
	}

	#trouble(proc: Proc): { [At in keyof Troubles]: () => Troubles[At] | null } {
		return {
			prepare: () => (this.fault(20) ? 'fails' : null),
			upload: () => (this.fault(12) ? 'fails' : null),
			send: () => {
				if (this.fault(10)) {
					this.saw('killed between the gate and the request')
					this.kill(proc)
					return 'lost'
				}
				if (this.fault(8))
					return (['busy', 'account', 'rejected'] as const)[this.rnd(3)]!
				return this.fault(10) ? 'lost' : null
			},
			answer: () =>
				this.fault(4) ? (this.rnd(4) === 0 ? 'throws' : 'lost') : null,
			poll: () => (this.fault(6) ? 'fails' : null),
			lookup: () => (this.fault(6) ? 'fails' : null),
			balance: () => null,
		}
	}

	/** The vendor's provider, with an eye on what becomes of every answer. */
	provider(proc: Proc, vendor: FakeVendor, account: string): Provider {
		const provider = vendor.provider(account, this.#link(proc))
		return {
			...provider,
			submit: async (prepared, turn) => {
				let sentAt = 0
				const answer = await provider.submit(prepared, {
					...turn,
					// Some adapters are slow to notice that the run is over.
					signal:
						this.rnd(2) === 0 ? turn.signal : new AbortController().signal,
					send: (wire) => {
						const before = this.ledger.attempt(turn.attemptId)!
						if (
							before.state === 'claimed' &&
							before.dismissed &&
							!proc.doubted &&
							this.now - before.claimedAt < LONGEST_UPLOAD_MS
						)
							this.wrong.push('an upload on its way was taken over')
						turn.send(wire)
						if (proc.closed) this.wrong.push('a run that ended sent a request')
						sentAt = this.now
					},
				})
				const attempt = this.ledger.attempt(turn.attemptId)!
				if (answer.kind === 'account') {
					const job = answer.scope === 'request' ? attempt.jobId : 'all'
					if (job !== 'all') this.saw('too little for one job')
					proc.refusals.add(`${provider.id} ${job}`)
				}
				if (answer.kind === 'accepted' || answer.kind === 'done')
					this.#answered(proc, attempt, answer, this.now - sentAt)
				return answer
			},
			poll: async (wire, ticket, signal) => {
				const holder = this.#holders.get(ticket.id)
				const before = holder ? this.ledger.attempt(holder) : null
				const isReread = proc.downloaded.has(ticket.id)
				if (isReread) {
					if (!proc.sawDead.has(ticket.id))
						this.wrong.push(
							'a transient download error triggered a job re-read',
						)
					this.saw('address refreshed')
				}
				const polled = await provider.poll(wire, ticket, signal)
				if (isReread && before?.state === 'delivering') {
					if (polled.kind === 'failed') this.saw('delivering reread: failed')
					if (polled.kind === 'done') {
						// Only valid-shape deliveries count toward the dead-address refresh bound
						// (missing_file / wrong_shape faults are recorded as trouble and backed off).
						const data = polled.data as { out?: unknown[] }
						if (
							Array.isArray(data.out) &&
							data.out.length === before.draft.files.length
						) {
							const count = (proc.deliveringRereads.get(ticket.id) ?? 0) + 1
							proc.deliveringRereads.set(ticket.id, count)
							if (count > 3)
								this.wrong.push('dead address refresh looped past bound')
						}
					}
				}
				if (isReread && before?.state === 'done' && polled.kind === 'no_answer')
					this.saw('done reread: no_answer')
				return polled
			},
		}
	}

	#answered(
		proc: Proc,
		attempt: Attempt,
		answer: { kind: 'accepted'; ticket: { id: string } } | { kind: 'done' },
		took: number,
	) {
		if (attempt.state !== 'sending') {
			this.saw('late receipt')
			const givenUp =
				attempt.state === 'unknown' ||
				(attempt.state === 'failed' && attempt.failure.kind !== 'failed')
			if (givenUp && took <= LONGEST_SUBMIT_MS && !proc.doubted)
				this.wrong.push('an answer on its way was not waited for')
			return
		}
		if (answer.kind !== 'accepted') return
		const holder = this.#holders.get(answer.ticket.id)
		if (holder !== undefined && holder !== attempt.id)
			this.wrong.push('a request was taken from the attempt that sent it')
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
				if (!remote.has(sha256)) this.#vanished.delete(sha256)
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
				this.#usedAt.set(sha256, this.now)
				this.#vanished.delete(sha256)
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
				if (!found) {
					this.#vanished.delete(sha256)
					return null
				}
				this.#usedAt.set(sha256, this.now)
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
			calm: this.calm,
			doubted: false,
			refusals: new Set(),
			downloaded: new Set(),
			sawDead: new Set(),
			deliveringRereads: new Map(),
			run: undefined as never,
		}
		proc.run = new Run({
			ledger: this.ledger,
			files: this.#files(),
			...(this.#withStorage ? { storage: this.#remoteStorage(proc) } : {}),
			providers: this.vendors.flatMap((vendor) =>
				ACCOUNTS.map((name) => this.provider(proc, vendor, name)),
			),
			machine: {
				now: () => this.now,
				sleep: (wait) => this.park(proc, wait),
				pid: proc.pid,
				// A process that is alive may still look dead for a while.
				isAlive: (pid) => {
					const other = this.#procs.find((each) => each.pid === pid)
					if (!other?.alive) return false
					if (!this.fault(30)) return true
					other.doubted = true
					return false
				},
				download: async (url) => {
					const name = this.#fileOfUrl(url)
					const reqId = name.replace(/-\d+$/u, '')
					proc.downloaded.add(reqId)
					await this.park(proc, this.rnd(500))
					if (this.fault(5)) {
						this.saw('download: 503')
						throw new Error('HTTP 503')
					}
					const vendor = this.vendors.find((v) =>
						reqId.startsWith(`${v.prefix}_`),
					)
					const urlExpired = vendor ? !vendor.isUrlLive(url) : false
					if (this.#expired.has(name)) {
						proc.sawDead.add(reqId)
						this.saw('download: gone')
						return { kind: 'gone', message: 'HTTP 404' }
					}
					if (urlExpired) {
						proc.sawDead.add(reqId)
						this.saw('download: expired url')
						return this.rnd(2) === 0
							? { kind: 'refused', message: 'HTTP 403' }
							: { kind: 'gone', message: 'HTTP 404' }
					}
					if (this.fault(12)) {
						proc.sawDead.add(reqId)
						this.saw('download: transient 403')
						return { kind: 'refused', message: 'HTTP 403' }
					}
					return {
						kind: 'ok',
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
			budget: this.budget,
			allowUnpriced: ALLOWED,
			deadline: this.now + ms,
		})
		this.#procs.push(proc)
		if (harvest) void proc.run.harvest()
		return Promise.all(
			jobs.map(async (job) => {
				const outcome = await proc.run.generate(job)
				if (outcome.kind === 'stopped') this.#checkStop(proc, outcome.stop)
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
			const name = this.#names.get(sha256)!
			for (const vendor of this.vendors) vendor.expireUrlsOf(name)
			if (this.rnd(3) === 0) this.#expired.add(name)
			else this.saw('done url expired')
			if (this.rnd(5) === 0 && this.#usedAt.get(sha256) !== this.now)
				if (this.#remote.delete(sha256)) this.#vanished.add(sha256)
		}
		this.saw('bytes lost')
	}

	/** The provider permanently deletes a delivering file before it is downloaded. */
	expireDelivering(jobId: string) {
		const attempt = this.ledger.current(jobId)
		if (attempt?.state !== 'delivering' || !attempt.ticket) return
		const first = attempt.draft.files.find((each) => 'url' in each)
		if (!first || !('url' in first)) return
		this.#expired.add(this.#fileOfUrl(first.url))
		this.saw('delivering file gone')
	}

	/** A person gives up on an attempt that has nowhere to go. */
	retry(jobId: string, lost = false) {
		const attempt = this.ledger.current(jobId)
		if (!attempt) return
		if (this.ledger.retry(attempt.id, !lost, this.now).kind !== 'dismissed')
			return
		this.saw('retried')
		const { state } = attempt
		if (state === 'sending' || state === 'claimed')
			this.wrong.push('a request on its way was given up')
		if ((state === 'accepted' || state === 'delivering') && !attempt.trouble)
			this.wrong.push('a healthy request was given up')
		if (state === 'done' && !lost)
			this.wrong.push('a finished job was given up')
		this.grants.set(jobId, (this.grants.get(jobId) ?? 0) + 1)
	}

	check() {
		const { received } = this
		const { perDayNanoUsd } = this.budget
		const spent = this.ledger.spentSince(0)
		// Without a price only the result tells what it cost.
		const charged = received
			.filter((each) => each.quotedNanoUsd !== null)
			.reduce((sum, each) => sum + each.costNanoUsd, 0)
		if (spent < charged) this.wrong.push('the ledger lost money that was spent')
		const guessed = received.some((each) => each.quotedNanoUsd === null)
		if (spent > perDayNanoUsd && !guessed)
			this.wrong.push('over the daily budget')
		for (const vendor of this.vendors)
			this.wrong.push(...vendor.misuse.splice(0))
		for (const id of this.#deliveredAttempts) {
			const attempt = this.ledger.attempt(id)
			if (attempt?.state === 'failed' || attempt?.state === 'accepted')
				this.wrong.push('a delivering attempt reverted after a re-read')
		}
		for (const request of this.jobs) {
			const jobId = idOf(request)
			const paid = received.filter(
				(each) => this.ledger.attempt(each.attemptId)?.jobId === jobId,
			).length
			if (paid > 1 + (this.grants.get(jobId) ?? 0))
				this.wrong.push('a job was paid for twice')
		}
	}

	/** No run paid more than it was allowed. */
	checkRuns() {
		const runs = new Map(
			this.ledger.tables().attempts.map((row) => [row.id, row.run_id]),
		)
		const paid = new Map<unknown, number>()
		for (const each of this.received) {
			const run = runs.get(each.attemptId)
			if (each.quotedNanoUsd !== null)
				paid.set(run, (paid.get(run) ?? 0) + each.costNanoUsd)
		}
		if ([...paid.values()].some((sum) => sum > this.budget.perRunNanoUsd))
			this.wrong.push('over the budget of a run')
	}

	#checkStop(proc: Proc, { code, jobId, attemptId }: Stop) {
		const attempt = this.ledger.attempt(attemptId ?? '')
		const says = (id: string, job: string) => proc.refusals.has(`${id} ${job}`)
		// What was sent already stays with its account.
		const free =
			!attempt ||
			(attempt.state === 'failed' && attempt.failure.kind !== 'failed')
		if (code === 'ACCOUNT_REFUSED' && free) {
			const refused = this.vendors.some(({ prefix }) =>
				ACCOUNTS.map((name) => `${prefix}:${name}`).every(
					(id) => says(id, 'all') || says(id, jobId),
				),
			)
			if (!refused)
				this.wrong.push('stopped for its accounts while one was open')
		}
		if (code === 'BYTES_LOST') {
			const gone =
				attempt?.state === 'done'
					? filesOf(attempt.result).some((sha256) => {
							const source = this.ledger.sourceOf(sha256)
							const name = this.#names.get(sha256)!
							if (source && !this.#expired.has(name)) return false
							// A copy that arrived while it was looking may have been missed.
							const used = this.#usedAt.get(sha256) ?? -Infinity
							return (
								this.now - used <= LOOKING_MS ||
								(!this.#bytes.has(sha256) && !this.#remote.has(sha256))
							)
						})
					: attempt?.state === 'delivering'
						? attempt.draft.files.some(
								(file) =>
									'url' in file && this.#expired.has(this.#fileOfUrl(file.url)),
							)
						: false
			if (!gone)
				this.wrong.push('a file that can be fetched again was called lost')
		}
		if (!proc.calm || attempt?.state !== 'unknown') return
		if (code !== 'UNKNOWN_SUBMIT' && code !== 'CHECK_BY_HAND') return
		// Nothing goes wrong any more, so whoever can be asked was asked.
		const [prefix, account] = attempt.provider.split(':') as [string, string]
		const vendor = this.vendors.find((each) => each.prefix === prefix)!
		const recovery = VENDORS[prefix as keyof typeof VENDORS]
		if (
			recovery === 'resubmit' ||
			(recovery === 'lookup' &&
				vendor
					.listed(account, attempt.wire)
					.some((each) => !this.#holders.has(each.id)))
		)
			this.wrong.push('a person was asked what the vendor could tell')
		if ((recovery === 'none') !== (code === 'CHECK_BY_HAND'))
			this.wrong.push('a person was told the wrong way out')
	}

	checkOutcome(body: string, outcome: Outcome) {
		if (outcome.kind !== 'done') return
		const [first] = filesOf(outcome.result)
		const name = this.#names.get(first ?? '')
		const source = this.received.find((each) => each.files[0] === name)
		if (!source || source.fate.fails) {
			this.wrong.push('a job is done without a delivered file')
			return
		}
		if (source.body !== body)
			this.wrong.push('a job got the result of another request')
		const delivered = source.files.map((file, at) => ({
			$file: sha256Of(file),
			extra: { at },
		}))
		if (canonical(outcome.result) !== canonical({ out: delivered, seed: 1 }))
			this.wrong.push('a result is not what was delivered')
		const told =
			source.quotedNanoUsd !== null || MODELS[source.model]!.bill === 'reported'
		if (outcome.costNanoUsd !== (told ? source.costNanoUsd : null))
			this.wrong.push('a job does not cost what was charged')
	}

	/** In calm weather with remote storage, every done job's files must be caught up in remote too. */
	checkMirrored(ends: readonly Outcome[]) {
		if (!this.#withStorage) return
		for (const end of ends) {
			if (end.kind !== 'done') continue
			for (const sha256 of filesOf(end.result)) {
				if (!this.#remote.has(sha256) && !this.#vanished.has(sha256))
					this.wrong.push('a file was not caught up to remote storage')
			}
		}
	}
}

const bodyOf = (job: JobRequest) =>
	canonical({ model: job.model.split(':')[1], body: job.input })

async function live(
	seed: number,
	broken?: Broken,
	options: { withStorage?: boolean } = {},
) {
	// Every scenario meets every budget.
	const jobs = SCENARIOS[seed % SCENARIOS.length]!
	const tight = seed % 5 < 2
	const budget = {
		perRunNanoUsd: (seed % 5 === 1 ? 3 : 100) * UNIT,
		perDayNanoUsd: (seed % 5 === 0 ? 4 : 100) * UNIT,
		dayStart: 0,
	}
	const world = new World(seed, jobs, budget, broken, options)
	const anyJob = () => idOf(jobs[world.rnd(jobs.length)]!)
	const spawn = (ms: number, harvest: boolean) => {
		const some = jobs.filter(() => world.rnd(3) > 0)
		void world.spawn(some, ms, harvest).then((outcomes) => {
			for (const [i, outcome] of outcomes.entries()) {
				world.checkOutcome(bodyOf(some[i]!), outcome)
				if (outcome.kind === 'stopped') world.saw(outcome.stop.code)
			}
		})
	}
	spawn(100_000, false)
	for (let i = 0; i < 80 && world.wrong.length === 0; i++) {
		if (world.rnd(12) === 0) spawn(100_000, world.rnd(2) === 0)
		if (world.rnd(25) === 0) world.retry(anyJob())
		if (world.rnd(8) === 0) world.lose(anyJob())
		if (world.rnd(20) === 0) world.expireDelivering(anyJob())
		if (!(await world.step())) spawn(100_000, true)
	}
	// Calm weather: every job reaches an end, and whoever is in doubt asks a person.
	world.calm = true
	let ends: Outcome[] = []
	for (let round = 0; round < 8 && world.wrong.length === 0; round++) {
		let settled = false
		void world.spawn([...jobs], 1_000_000, true).then((outcomes) => {
			ends = outcomes
			settled = true
		})
		while (!settled && world.wrong.length === 0 && (await world.step()));
		await flush()
		for (const [i, end] of ends.entries())
			world.checkOutcome(bodyOf(jobs[i]!), end)
		if (ends.every((end) => end.kind !== 'stopped')) break
		for (const end of ends) {
			if (end.kind !== 'stopped') continue
			const { code, jobId } = end.stop
			if (code === 'UNKNOWN_SUBMIT' || code === 'CHECK_BY_HAND')
				world.retry(jobId)
			if (code === 'BYTES_LOST') world.retry(jobId, true)
		}
	}
	if (world.wrong.length === 0) {
		for (const [i, end] of ends.entries()) {
			if (end.kind !== 'stopped') continue
			const { code, jobId } = end.stop
			if (tight && code === 'BUDGET_EXCEEDED') continue
			const { model: name } = jobs[i]!
			if (code === 'PRICE_UNKNOWN' && !ALLOWED.has(name)) continue
			if (code === 'ACCOUNT_REFUSED' && name === 'list:huge') continue
			world.wrong.push(
				`no way out: ${code}, ${world.ledger.current(jobId)?.state}`,
			)
		}
		world.checkRuns()
		world.checkMirrored(ends)
	}
	return world
}

/** Stops at the third world that goes wrong, and says how to live it again. */
async function many(
	seeds: Iterable<number>,
	broken?: Broken,
	options: { withStorage?: boolean } = {},
) {
	const wrong: string[] = []
	const seen: Record<string, number> = {}
	for (const seed of seeds) {
		if (wrong.length >= 3) break
		const world = await live(seed, broken, options)
		if (world.wrong.length > 0)
			wrong.push(`PICA_SEED=${seed}: ${[...new Set(world.wrong)].join('; ')}`)
		for (const [event, times] of Object.entries(world.seen))
			seen[event] = (seen[event] ?? 0) + times
	}
	return { wrong, seen }
}

const REPLAY = process.env.PICA_SEED
/** The same worlds every time, or the one that is being looked into. */
const known = (count = Number(process.env.PICA_WORLDS ?? 400)) =>
	REPLAY ? [Number(REPLAY)] : Array.from({ length: count }, (_, i) => i + 1)
/** Worlds nobody has lived in yet. */
const fresh = (count: number) =>
	Array.from({ length: count }, () => Math.floor(Math.random() * 2 ** 32))

const expectSeen = (seen: Record<string, number>, events: string[]) => {
	if (REPLAY) return
	expect(events.filter((event) => !seen[event])).toEqual([])
}

describe('a job is paid for once', () => {
	test('whatever crashes, stalls, races or gets lost', async () => {
		const { wrong, seen } = await many(known())
		expect(wrong).toEqual([])
		// The trouble really happened.
		expectSeen(seen, [
			'killed',
			'killed between the gate and the request',
			'ended by its host',
			'upload: fails',
			'send: busy',
			'send: account',
			'send: rejected',
			'send: lost',
			'answer: lost',
			'answer: throws',
			'sent with the second account',
			'sent without a price',
			'too little for one job',
			'late receipt',
			'retried',
			'bytes lost',
			'BYTES_LOST',
			'PROVIDER_UNREACHABLE',
			'PENDING',
			'UNKNOWN_SUBMIT',
			'CHECK_BY_HAND',
			'PRICE_UNKNOWN',
			'ACCOUNT_REFUSED',
			'BUDGET_EXCEEDED',
			'download: expired url',
			'download: transient 403',
			'download: 503',
			'address refreshed',
			'concurrent draft refresh avoided',
			'killed with expired delivering url',
			'delivering file gone',
			'done url expired',
			'reread: failed',
			'reread: waiting',
			'reread: missing_file',
			'reread: wrong_shape',
			'delivering reread: failed',
			'done reread: no_answer',
		])
	}, 60_000)

	test('with a remote storage that fails at any moment', async () => {
		const { wrong, seen } = await many(known(), undefined, {
			withStorage: true,
		})
		expect(wrong).toEqual([])
		expectSeen(seen, [
			'copied to storage',
			'storage put failed',
			'storage get failed',
			'restored from storage',
			'bytes lost',
			'BYTES_LOST',
		])
	}, 60_000)

	test.skipIf(REPLAY !== undefined)(
		'in worlds nobody has seen before',
		async () => {
			const seeds = fresh(100)
			expect((await many(seeds)).wrong).toEqual([])
			expect(
				(await many(seeds, undefined, { withStorage: true })).wrong,
			).toEqual([])
		},
		60_000,
	)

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
				ledger.unknown = (id, sending) =>
					ledger.refused(id, { kind: 'busy', message: '' }, sending, 0)
			},
		],
	])(
		'without a safeguard it is noticed: %s',
		async (_name, broken) => {
			const { wrong } = await many(known(150), broken)
			expect(wrong).not.toEqual([])
		},
		60_000,
	)
})
