import type { JobIdentity, JobRequest } from '@celados/pica-core/identity'
import type {
	Delivered,
	FileFacts,
	InputFile,
	Polled,
	Prepared,
	PreparedRequest,
	Provider,
	ProviderRequest,
	Submitted,
	Ticket,
} from '@celados/pica-core/provider'
import type { Storage } from '@celados/pica-core/storage'

import { filesOf, replaceValues } from '@celados/pica-core/file'
import { identityOf } from '@celados/pica-core/identity'
import { matchDeliveredUrls, matchResultUrls } from '@celados/pica-core/result'
import { messageOf } from '@celados/pica-core/words'

import type { FileStore } from '../files/local.ts'
import type {
	Attempt,
	Budget,
	Draft,
	Ledger,
	Sending,
} from '../ledger/ledger.ts'

import { isAddressMismatchError, isAuthorError } from '../extension/errors.ts'
import { GateClosed } from '../ledger/ledger.ts'
import { formatUsd } from '../money.ts'

/** What a download answered: bytes, an explicit refusal (401/403), or gone (404/410). */
export type DownloadAnswer =
	| { kind: 'ok'; body: ReadableStream<Uint8Array>; contentType?: string }
	| { kind: 'refused' | 'gone'; message: string }

/** The world outside, so that a test can stop, reorder and crash it. */
export type Machine = {
	now(): number
	sleep(ms: number, signal: AbortSignal): Promise<void>
	/** This process, and whether another one still runs. */
	pid: number
	isAlive(pid: number): boolean
	/** Returns `refused` (401/403) or `gone` (404/410) for dead addresses; throws otherwise. */
	download(url: string, signal: AbortSignal): Promise<DownloadAnswer>
}

/** Why a run cannot go on now. A script must not be able to catch one. */
export type Stop = {
	code:
		| 'PENDING'
		| 'UNKNOWN_SUBMIT'
		| 'CHECK_BY_HAND'
		| 'ACCOUNT_REFUSED'
		| 'BUDGET_EXCEEDED'
		| 'PRICE_UNKNOWN'
		| 'PROVIDER_MISSING'
		| 'PROVIDER_UNREACHABLE'
		| 'BYTES_LOST'
		| 'NOT_SENT'
		| 'EXTENSION_ERROR'
	message: string
	jobId: string
	attemptId: string | null
	/** Of a `PENDING` one: nothing is paid yet, and nothing is being made. */
	unsent?: true
}

export type Outcome =
	| {
			kind: 'done'
			jobId: string
			attemptId: string
			result: unknown
			costNanoUsd: number | null
	  }
	/** Settled: the same request fails the same way until someone retries it. */
	| { kind: 'failed'; jobId: string; attemptId: string; message: string }
	| { kind: 'stopped'; stop: Stop }

type RunOptions = {
	ledger: Ledger
	files: FileStore
	/** Optional second copy (e.g. R2): written after local is safe, restored before BYTES_LOST. */
	storage?: Storage
	providers: Provider[]
	machine: Machine
	runId: string
	budget: Budget
	/** Models the user agreed to run without knowing their price. */
	allowUnpriced: ReadonlySet<string>
	/** When this run stops waiting, in `machine.now()` time. */
	deadline: number
	/** A resumed pre-send attempt may still need its model. Never required to collect a paid result. */
	beforePrepare?: (request: JobRequest) => Promise<void>
	/** Catalog schema/category lookup attached onto each `ProviderRequest`. */
	catalogSchema?: (id: string) => {
		inputSchema?: Record<string, unknown>
		outputSchema?: Record<string, unknown>
		category?: string | null
		listPrice?: ProviderRequest['listPrice']
	} | null
	/** Notified when a job attaches to or claims an attempt (for trace recording). */
	onAttempt?: (attempt: Attempt) => void
}

/** A send that says nothing for this long will not: longer than any submit timeout. */
const SEND_LEASE_MS = 90_000
/** How long a claim may take to upload its files before another process takes over. */
const CLAIM_LEASE_MS = 10 * 60_000
const POLL_MS = 2_000
const POLL_MAX_MS = 10_000
const LOOKUP_MS = 15_000
/** How long a result waits for its second copy; the copying itself goes on. */
const MIRROR_WAIT_MS = 5_000
const MIRRORS_AT_ONCE = 3
const BUSY_MAX_MS = 30_000
/** Max re-reads when a vendor keeps handing out dead download addresses. */
const MAX_ADDRESS_REFRESHES = 3

const backoffOf = (tries: number) => Math.min(1000 * 2 ** tries, BUSY_MAX_MS)

function replaceDraftUrls(
	draft: Draft,
	urls: ReadonlyMap<number, string>,
): Draft {
	return {
		...draft,
		files: draft.files.map((file, index) => {
			if (!('url' in file)) return file
			const next = urls.get(index)
			return next === undefined ? file : { ...file, url: next }
		}),
	}
}

/** What each account said; its name is left out when there is only one. */
const reasonsOf = (reasons: ReadonlyMap<string, string>) =>
	reasons.size === 1
		? [...reasons.values()][0]!
		: [...reasons].map(([id, why]) => `${id}: ${why}`).join('; ')

/**
 * Makes jobs exist: returns what is done, follows what is running, and sends
 * only what no attempt holds. One instance is one run of a command. It moves
 * an attempt along from whatever state the ledger has it in, so a run that
 * was killed anywhere is picked up by the next one.
 */
export class Run {
	readonly #o: RunOptions
	readonly #abort = new AbortController()
	/** Why nothing new may be sent, while what was paid for goes on. */
	#sealed: Pick<Stop, 'code' | 'message'> | null = null
	#closed = false
	readonly #generating = new Map<string, Promise<Outcome>>()
	readonly #following = new Map<string, Promise<Outcome>>()
	readonly #busy = new Map<string, number>()
	/** Accounts that take nothing more in this run, and what they said. */
	readonly #refused = new Map<string, string>()
	/** The same for one job only: accounts with too little left for it, by job. */
	readonly #short = new Map<string, Map<string, string>>()
	/** Accounts that were busy, and when to ask them again. */
	readonly #cooling = new Map<string, number>()
	/** In-flight mirror uploads in this run, deduplicated by hash. */
	readonly #mirroring = new Map<string, Promise<void>>()
	/** Hashes that failed to mirror in this run, and why; retried on a later run. */
	readonly #mirrorFailed = new Map<string, string>()
	/** Set once a copy was slow: later results wait for none. */
	#mirrorSlow = false
	/** Dead-address refresh reads already spent on a delivering attempt in this run. */
	readonly #refreshes = new Map<string, number>()
	/** Per-file count of refresh reads spent while that file was dead (`refused` or `gone`). */
	readonly #deadFiles = new Map<string, Map<number, number>>()
	/** Whether the last refresh already slept its backoff (unchanged URL). */
	readonly #refreshWaited = new Map<string, boolean>()
	/** Consecutive failed refresh or post-refresh download attempts, for backoff. */
	readonly #refreshTroubles = new Map<string, number>()

	/** The `run_…` id written onto every attempt claimed by this run. */
	readonly runId: string

	constructor(options: RunOptions) {
		this.#o = options
		this.runId = options.runId
	}

	/** The run is over. What was sent still gets its receipt. */
	close() {
		this.#closed = true
		this.#abort.abort()
	}

	/** Sends nothing new from now on; what was paid for goes on. */
	seal(stop: Pick<Stop, 'code' | 'message'>) {
		this.#sealed ??= { code: stop.code, message: stop.message }
	}

	async generate(request: JobRequest): Promise<Outcome> {
		const job = await identityOf(request)
		const running = this.#generating.get(job.id)
		if (running) return await running
		const work = (async () => {
			await this.#following.get(job.id)
			return await this.#advance(job, request)
		})()
		this.#generating.set(job.id, work)
		return await work
	}

	/** Brings a job that was already sent to its end, and never starts one. */
	async follow(jobId: string): Promise<Outcome> {
		const running = this.#generating.get(jobId) ?? this.#following.get(jobId)
		if (running) return await running
		const work = this.#advance({ id: jobId }, null)
		this.#following.set(jobId, work)
		return await work
	}

	/** Follows everything this machine paid for and has not stored, whoever asked. */
	async harvest(): Promise<Outcome[]> {
		const [outcomes] = await Promise.all([
			Promise.all(this.#o.ledger.inFlight().map((jobId) => this.follow(jobId))),
			this.catchUp(),
		])
		// What only just arrived, too.
		await this.catchUp()
		return outcomes
	}

	/** Best-effort catch-up of files not yet copied to remote storage. */
	async catchUp(): Promise<void> {
		const { storage } = this.#o
		if (!storage) return
		await this.#mirror(this.#o.ledger.uncopiedFiles(storage.id))
	}

	/** Which of these have no second copy yet, and what the storage said. */
	uncopied(hashes: readonly string[]): {
		count: number
		reason: string | null
	} {
		const { storage, ledger } = this.#o
		if (!storage) return { count: 0, reason: null }
		const left = hashes.filter((sha256) => !ledger.hasCopy(sha256, storage.id))
		const reasons = left.map((sha256) => this.#mirrorFailed.get(sha256))
		return { count: left.length, reason: reasons.find(Boolean) ?? null }
	}

	async #advance(
		job: Pick<JobIdentity, 'id'> | JobIdentity,
		request: JobRequest | null,
	): Promise<Outcome> {
		const start = async (replaces: Attempt | null) =>
			request && 'identity' in job
				? await this.#start(job, request, replaces)
				: this.#stop('NOT_SENT', job.id, replaces, 'Nothing was sent for it.')
		for (;;) {
			const attempt = this.#o.ledger.current(job.id)
			const outcome = attempt
				? await this.#step(attempt, start)
				: await start(null)
			if (outcome) return outcome
		}
	}

	#notifyAttempt(attempt: Attempt) {
		try {
			this.#o.onAttempt?.(attempt)
		} catch {
			// Recording must never interfere with execution.
		}
	}

	/** One move from the state the ledger has; null means look again. */
	async #step(
		attempt: Attempt,
		start: (replaces: Attempt) => Promise<Outcome | null>,
	): Promise<Outcome | null> {
		this.#notifyAttempt(attempt)
		const { ledger } = this.#o
		switch (attempt.state) {
			case 'claimed':
				return this.#gone(attempt, attempt.claimedAt, CLAIM_LEASE_MS)
					? await start(attempt)
					: await this.#wait(attempt, POLL_MS)
			case 'sending':
				if (!this.#gone(attempt, attempt.sentAt, SEND_LEASE_MS))
					return await this.#wait(attempt, POLL_MS)
				ledger.unknown(attempt.id, attempt)
				return null
			case 'unknown':
				return await this.#recover(attempt)
			case 'accepted':
				return await this.#poll(attempt)
			case 'delivering':
				return await this.#store(attempt)
			case 'done': {
				const missing = await this.#missingBytes(attempt)
				if (missing) return missing
				await this.#mirrorAwhile(filesOf(attempt.result))
				return {
					kind: 'done',
					jobId: attempt.jobId,
					attemptId: attempt.id,
					result: attempt.result,
					costNanoUsd: attempt.costNanoUsd,
				}
			}
			case 'failed':
				switch (attempt.failure.kind) {
					case 'busy': {
						const tries = this.#busy.get(attempt.jobId) ?? 0
						const paused =
							tries > 0 &&
							!this.#hasFreeAccount(attempt) &&
							(await this.#wait(attempt, backoffOf(tries)))
						return paused || (await start(attempt))
					}
					case 'account':
						return await start(attempt)
					case 'rejected':
					case 'failed':
						return {
							kind: 'failed',
							jobId: attempt.jobId,
							attemptId: attempt.id,
							message: attempt.failure.message,
						}
					default: {
						const _exhaustive: never = attempt.failure.kind
						return _exhaustive
					}
				}
			default: {
				const _exhaustive: never = attempt
				return _exhaustive
			}
		}
	}

	/** Its process ended, or it has been silent for too long to still be at work. */
	#gone(attempt: Attempt, since: number, lease: number) {
		const { machine } = this.#o
		return !machine.isAlive(attempt.owner) || machine.now() - since >= lease
	}

	async #start(
		job: JobIdentity,
		request: JobRequest,
		replaces: Attempt | null,
	): Promise<Outcome | null> {
		const { ledger, machine } = this.#o
		const early = this.#held(job.id, replaces)
		if (early) return early
		const ready = await this.#prepare(job, request, replaces)
		if ('kind' in ready) return ready
		const { provider, prepared } = ready
		if (!prepared.price && !this.#o.allowUnpriced.has(request.model))
			return this.#stop(
				'PRICE_UNKNOWN',
				job.id,
				replaces,
				prepared.unpriced
					? `The price of ${request.model} cannot be told in advance: ${prepared.unpriced}`
					: `The price of ${request.model} cannot be told in advance.`,
			)
		const held = this.#held(job.id, replaces)
		if (held) return held
		const claim = ledger.claim({
			job,
			request,
			provider: provider.id,
			price: prepared.price,
			budget: this.#o.budget,
			runId: this.#o.runId,
			owner: machine.pid,
			replaces: replaces?.id ?? null,
			now: machine.now(),
		})
		if (claim.kind === 'taken') return null
		if (claim.kind === 'over_budget') {
			return this.#sealWith(
				'BUDGET_EXCEEDED',
				job.id,
				replaces,
				`${formatUsd(claim.spentNanoUsd)} of the ${formatUsd(claim.limitNanoUsd)} per ${claim.limit} is spent; this one is quoted at ${formatUsd(prepared.price?.quote.nanoUsd ?? 0)}.`,
			)
		}
		this.#notifyAttempt(claim.attempt)
		return await this.#submit(
			claim.attempt,
			provider,
			prepared.request,
			JSON.parse(job.input),
			false,
		)
	}

	/** The request as the first account that can be asked would send it. */
	async #prepare(
		job: JobIdentity,
		request: JobRequest,
		replaces: Attempt | null,
	): Promise<{ provider: Provider; prepared: Prepared } | Outcome> {
		const accounts = this.#accountsOf(request.model.split(':')[0]!, job.id)
		if (accounts.length === 0 && this.#short.has(job.id))
			return this.#stop(
				'ACCOUNT_REFUSED',
				job.id,
				replaces,
				reasonsOf(this.#refusalsOf(job.id)),
			)
		if (accounts.length) await this.#o.beforePrepare?.(request)
		const failures = new Map<string, string>()
		for (const provider of accounts)
			try {
				const prepared = await provider.prepare(
					this.#requestOf(provider, {
						...request,
						input: JSON.parse(job.input) as Record<string, unknown>,
					}),
					this.#abort.signal,
				)
				return { provider, prepared }
			} catch (error) {
				if (this.#over()) return this.#pending(job.id, replaces)
				if (isAuthorError(error))
					return this.#sealWith(
						'EXTENSION_ERROR',
						job.id,
						replaces,
						messageOf(error),
					)
				failures.set(provider.id, messageOf(error))
			}
		return failures.size === 0
			? this.#stop(
					'PROVIDER_MISSING',
					job.id,
					replaces,
					`No provider is configured for ${request.model}.`,
				)
			: this.#stop(
					'PROVIDER_UNREACHABLE',
					job.id,
					replaces,
					reasonsOf(failures),
				)
	}

	async #submit(
		attempt: Attempt,
		provider: Provider,
		prepared: PreparedRequest,
		input: unknown,
		again: boolean,
	): Promise<Outcome | null> {
		const { ledger, machine } = this.#o
		let sent: Sending | null = null
		let answer: Submitted
		try {
			const files = await this.#inputFilesOf(input)
			answer = await provider.submit(prepared, {
				attemptId: attempt.id,
				files,
				signal: this.#abort.signal,
				send: (wire) => {
					if (this.#closed || this.#sealed)
						throw new GateClosed('This run sends no more.')
					const sending = { owner: machine.pid, sentAt: machine.now() }
					ledger.send(attempt.id, wire, sending, again)
					sent = sending
				},
			})
			if (!sent && (answer.kind === 'accepted' || answer.kind === 'done'))
				throw new Error(`${provider.id} sent a request without the gate.`)
		} catch (error) {
			// Author bug before the gate: stop this turn, leave no failed attempt, do not retry.
			if (!sent && isAuthorError(error)) {
				if (!again) ledger.abandon(attempt.id, machine.now())
				return this.#sealWith(
					'EXTENSION_ERROR',
					attempt.jobId,
					null,
					messageOf(error),
				)
			}
			// Before the gate nothing was sent, so nothing was paid.
			if (sent) this.#lost(attempt, sent, messageOf(error))
			else if (!again)
				ledger.refused(
					attempt.id,
					{ kind: 'busy', message: messageOf(error) },
					null,
					machine.now(),
				)
			this.#countBusy(attempt)
			return sent ? null : this.#held(attempt.jobId, attempt)
		}
		switch (answer.kind) {
			case 'accepted':
				if (!ledger.accepted(attempt.id, answer.ticket))
					this.#lost(
						attempt,
						sent,
						`its request id ${answer.ticket.id} belongs to another job`,
					)
				return null
			case 'done':
				await this.#receive(attempt.id, answer)
				return null
			case 'unknown':
				this.#lost(attempt, sent, answer.reason)
				return null
			case 'busy':
			case 'rejected':
			case 'account': {
				const { kind, message } = answer
				// Turning this resend away says nothing of the first one.
				if (again && kind !== 'rejected') this.#lost(attempt, sent, message)
				else ledger.refused(attempt.id, { kind, message }, sent, machine.now())
				if (kind === 'busy') this.#countBusy(attempt)
				if (kind !== 'account') return null
				const { jobId } = attempt
				if (answer.scope === 'request')
					this.#short.set(
						jobId,
						(this.#short.get(jobId) ?? new Map<string, string>()).set(
							provider.id,
							message,
						),
					)
				else this.#refused.set(provider.id, message)
				// Certainly not accepted, so another account may take it.
				if (!again && this.#accountsOf(provider.prefix, jobId).length > 0)
					return null
				const why = reasonsOf(this.#refusalsOf(jobId))
				// An account that is only short for this job still takes others.
				return this.#accountsOf(provider.prefix).length > 0
					? this.#stop('ACCOUNT_REFUSED', jobId, attempt, why)
					: this.#sealWith('ACCOUNT_REFUSED', jobId, attempt, why)
			}
			default: {
				const _exhaustive: never = answer
				return _exhaustive
			}
		}
	}

	/** No clear answer to this send; before the gate there was none to lose. */
	#lost(attempt: Attempt, sent: Sending | null, why: string) {
		if (!sent) return
		const { ledger, machine } = this.#o
		ledger.unknown(attempt.id, sent)
		if (ledger.attempt(attempt.id)?.state !== 'unknown') return
		ledger.trouble(attempt.id, why, machine.now())
	}

	#countBusy(attempt: Attempt) {
		const tries = (this.#busy.get(attempt.jobId) ?? 0) + 1
		this.#busy.set(attempt.jobId, tries)
		this.#cooling.set(
			attempt.provider,
			this.#o.machine.now() + backoffOf(tries),
		)
	}

	#isCooling(provider: Provider) {
		return (this.#cooling.get(provider.id) ?? 0) > this.#o.machine.now()
	}

	/**
	 * The accounts of one vendor that may take a request, in the order to ask
	 * them: as configured, those that were just busy last.
	 */
	#accountsOf(prefix: string, jobId?: string): Provider[] {
		const refusals = this.#refusalsOf(jobId)
		const open = this.#o.providers.filter(
			(each) => each.prefix === prefix && !refusals.has(each.id),
		)
		return [
			...open.filter((each) => !this.#isCooling(each)),
			...open.filter((each) => this.#isCooling(each)),
		]
	}

	/** Whether another account of the same vendor can be asked without waiting. */
	#hasFreeAccount({ provider: busy, jobId }: Attempt) {
		const next = this.#accountsOf(busy.split(':')[0]!, jobId)[0]
		return next !== undefined && next.id !== busy && !this.#isCooling(next)
	}

	/** Accounts that take nothing more, and with a job those short for it. */
	#refusalsOf(jobId?: string): ReadonlyMap<string, string> {
		const short = jobId === undefined ? undefined : this.#short.get(jobId)
		return short ? new Map([...this.#refused, ...short]) : this.#refused
	}

	async #recover(
		attempt: Attempt & { state: 'unknown' },
	): Promise<Outcome | null> {
		const { ledger, machine } = this.#o
		const provider = this.#providerOf(attempt)
		if (!provider) return this.#missing(attempt)
		if (this.#over()) return this.#unsettled(attempt)
		if (provider.recover.kind === 'none') return this.#unsettled(attempt)
		if (provider.recover.kind === 'resubmit') {
			const request = ledger.request(attempt.jobId)
			if (!request) throw new Error(`The ledger lost job ${attempt.jobId}.`)
			try {
				const { request: prepared } = await provider.prepare(
					this.#requestOf(provider, request),
					this.#abort.signal,
				)
				const outcome = await this.#submit(
					attempt,
					provider,
					prepared,
					request.input,
					true,
				)
				if (outcome) return outcome
			} catch (error) {
				ledger.trouble(attempt.id, messageOf(error), machine.now())
			}
			return ledger.attempt(attempt.id)?.state === 'unknown'
				? await this.#wait(attempt, POLL_MS)
				: null
		}
		try {
			const found = await provider.recover.lookup(
				attempt.wire,
				new Date(attempt.sentAt),
				this.#abort.signal,
			)
			// An equal one being sent right now may be the very request in the list:
			// wait for its own receipt before taking any.
			if (
				!ledger.sameRequestInFlight(attempt.id, attempt.wire) &&
				found.some((ticket) => ledger.accepted(attempt.id, ticket))
			)
				return null
			// Not listed yet. Why its receipt never came stays as it was told.
		} catch (error) {
			if (isAddressMismatchError(error)) {
				if (!this.#closed)
					ledger.trouble(attempt.id, messageOf(error), machine.now())
				return this.#stop(
					'UNKNOWN_SUBMIT',
					attempt.jobId,
					attempt,
					messageOf(error),
				)
			}
			if (!this.#closed)
				ledger.trouble(attempt.id, messageOf(error), machine.now())
		}
		return (await this.#sleep(LOOKUP_MS)) ? null : this.#unsettled(attempt)
	}

	async #poll(
		attempt: Attempt & { state: 'accepted' },
	): Promise<Outcome | null> {
		const { ledger, machine } = this.#o
		const provider = this.#providerOf(attempt)
		if (!provider) return this.#missing(attempt)
		let interval = POLL_MS
		for (;;) {
			if (this.#over()) return this.#pending(attempt.jobId, attempt)
			const answer = await provider.poll(
				attempt.wire,
				attempt.ticket,
				this.#abort.signal,
			)
			switch (answer.kind) {
				case 'done':
					await this.#receive(attempt.id, answer)
					return null
				case 'failed':
					ledger.failed(attempt.id, answer.message, machine.now())
					return null
				case 'waiting':
					ledger.trouble(attempt.id, null, machine.now())
					break
				case 'no_answer':
					// The read we cut short ourselves says nothing about the provider.
					if (!this.#closed)
						ledger.trouble(attempt.id, answer.reason, machine.now())
					break
				default: {
					const _exhaustive: never = answer
					return _exhaustive
				}
			}
			if (!(await this.#sleep(interval)))
				return this.#pending(attempt.jobId, attempt)
			interval = Math.min(interval * 1.5, POLL_MAX_MS)
		}
	}

	/** Bytes that came with the answer are stored first: they are nowhere else. */
	async #receive(attemptId: string, delivered: Delivered) {
		const files: Draft['files'] = []
		for (const file of delivered.files) {
			const about = {
				...(file.contentType ? { contentType: file.contentType } : {}),
				...(file.extra ? { extra: file.extra } : {}),
			}
			if ('url' in file) files.push({ ...about, url: file.url })
			else {
				const facts = await this.#o.files.ingest(
					new Blob([file.bytes.slice()]).stream(),
					about,
					new AbortController().signal,
				)
				this.#o.ledger.addFile(facts, null, this.#o.machine.now())
				files.push({ ...about, sha256: facts.sha256 })
			}
		}
		this.#o.ledger.delivering(attemptId, {
			data: delivered.data,
			files,
			...(delivered.providerUsage
				? { providerUsage: delivered.providerUsage }
				: {}),
			...(delivered.costNanoUsd === undefined
				? {}
				: { costNanoUsd: delivered.costNanoUsd }),
		})
	}

	async #store(
		attempt: Attempt & { state: 'delivering' },
	): Promise<Outcome | null> {
		const { ledger, machine } = this.#o
		const { draft } = attempt
		if (this.#over()) return this.#pending(attempt.jobId, attempt)
		type FileOutcome =
			| { kind: 'ok'; facts: FileFacts }
			| { kind: 'refused' | 'gone'; url: string; message: string }
			| { kind: 'error'; error: unknown }
		const outcomes: FileOutcome[] = await Promise.all(
			draft.files.map(async (file): Promise<FileOutcome> => {
				try {
					if ('url' in file) {
						const fetched = await this.#fetch(file.url, file.contentType)
						return fetched.kind === 'ok'
							? fetched
							: { kind: fetched.kind, url: file.url, message: fetched.message }
					}
					const facts = ledger.file(file.sha256)
					return facts
						? { kind: 'ok', facts }
						: {
								kind: 'error',
								error: new Error(`The ledger lost file ${file.sha256}.`),
							}
				} catch (error) {
					return { kind: 'error', error }
				}
			}),
		)
		if (outcomes.every((each) => each.kind === 'ok')) {
			this.#refreshes.delete(attempt.id)
			this.#deadFiles.delete(attempt.id)
			this.#refreshWaited.delete(attempt.id)
			this.#refreshTroubles.delete(attempt.id)
			const stored = outcomes.map((each) => each.facts)
			const result = replaceValues(draft.data, (value) => {
				const index = value.$output
				if (typeof index !== 'number') return undefined
				const file = stored[index]
				if (!file) throw new Error(`The result names no file ${index}.`)
				const extra = draft.files[index]?.extra
				return { $file: file.sha256, ...(extra ? { extra } : {}) }
			})
			ledger.done(
				attempt.id,
				result,
				draft.costNanoUsd ?? this.#measure(attempt, stored),
				machine.now(),
			)
			return null
		}
		if (this.#over()) return this.#pending(attempt.jobId, attempt)
		const dead = outcomes.find(
			(each): each is Extract<FileOutcome, { kind: 'refused' | 'gone' }> =>
				each.kind === 'refused' || each.kind === 'gone',
		)
		if (!dead) {
			const failed = outcomes.find((each) => each.kind === 'error')!
			ledger.trouble(attempt.id, messageOf(failed.error), machine.now())
			return await this.#wait(attempt, POLL_MS)
		}
		if (!this.#stillSameDraft(attempt)) return null
		if (!attempt.ticket) {
			ledger.trouble(attempt.id, dead.message, machine.now())
			return await this.#wait(attempt, POLL_MS)
		}
		return await this.#refreshDelivering(
			{ ...attempt, ticket: attempt.ticket },
			outcomes,
			dead,
		)
	}

	#stillSameDraft(attempt: Attempt & { state: 'delivering' }): boolean {
		const latest = this.#o.ledger.attempt(attempt.id)
		return (
			latest !== null &&
			latest.state === 'delivering' &&
			latest.draftRaw === attempt.draftRaw
		)
	}

	async #refreshDelivering(
		attempt: Attempt & { state: 'delivering'; ticket: Ticket },
		outcomes: readonly (
			| { kind: 'ok'; facts: FileFacts }
			| { kind: 'refused' | 'gone'; url: string; message: string }
			| { kind: 'error'; error: unknown }
		)[],
		firstDead: { kind: 'refused' | 'gone'; url: string; message: string },
	): Promise<Outcome | null> {
		const { ledger, machine } = this.#o
		const refreshes = this.#refreshes.get(attempt.id) ?? 0
		if (refreshes >= MAX_ADDRESS_REFRESHES) {
			const counts = this.#deadFiles.get(attempt.id)
			const confirmedGone = outcomes.some(
				(each, index) =>
					each.kind === 'gone' &&
					(counts?.get(index) ?? 0) >= MAX_ADDRESS_REFRESHES,
			)
			if (confirmedGone) {
				ledger.trouble(
					attempt.id,
					'The provider no longer has the file.',
					machine.now(),
				)
				return this.#stop(
					'BYTES_LOST',
					attempt.jobId,
					attempt,
					'The provider no longer has the file.',
				)
			}
			// Refused (401/403) is not proof the file was deleted: keep retrying
			// with backoff until the deadline instead of suggesting job.retry.
			return await this.#refreshTrouble(attempt, firstDead.message)
		}
		if (refreshes > 0 && !this.#refreshWaited.get(attempt.id)) {
			const paused = await this.#wait(attempt, backoffOf(refreshes))
			if (paused) return paused
			if (!this.#stillSameDraft(attempt)) return null
		}
		const provider = this.#providerOf(attempt)
		if (!provider) return this.#missing(attempt)
		let polled: Polled
		try {
			polled = await provider.poll(
				attempt.wire,
				attempt.ticket,
				this.#abort.signal,
			)
		} catch (error) {
			if (this.#over()) return this.#pending(attempt.jobId, attempt)
			return await this.#refreshTrouble(attempt, messageOf(error))
		}
		if (polled.kind !== 'done') {
			if (this.#over()) return this.#pending(attempt.jobId, attempt)
			const why =
				polled.kind === 'no_answer'
					? polled.reason
					: polled.kind === 'waiting'
						? 'The provider reported a finished job as still running when refreshing its download address.'
						: `The provider reported a finished job as failed when refreshing its download address: ${polled.message}`
			return await this.#refreshTrouble(attempt, why)
		}
		const matched = matchDeliveredUrls(attempt.draft, polled)
		if (!matched.ok) {
			return await this.#refreshTrouble(
				attempt,
				`The provider returned a different result when refreshing its download address: ${matched.reason}`,
			)
		}
		const counts = this.#deadFiles.get(attempt.id) ?? new Map<number, number>()
		for (let index = 0; index < outcomes.length; index += 1) {
			const each = outcomes[index]!
			if (each.kind === 'refused' || each.kind === 'gone')
				counts.set(index, (counts.get(index) ?? 0) + 1)
		}
		this.#deadFiles.set(attempt.id, counts)
		this.#refreshes.set(attempt.id, refreshes + 1)
		this.#refreshTroubles.delete(attempt.id)
		const changed = outcomes.some(
			(outcome, index) =>
				(outcome.kind === 'refused' || outcome.kind === 'gone') &&
				matched.urls.get(index) !== outcome.url,
		)
		if (changed) {
			this.#refreshWaited.set(attempt.id, false)
			const nextDraft = replaceDraftUrls(attempt.draft, matched.urls)
			ledger.refreshDraft(attempt.id, attempt.draftRaw, nextDraft)
			return null
		}
		// Unchanged address still counts as one of the re-reads, with backoff.
		if (!this.#stillSameDraft(attempt)) return null
		ledger.trouble(attempt.id, firstDead.message, machine.now())
		this.#refreshWaited.set(attempt.id, true)
		return await this.#wait(attempt, backoffOf(refreshes))
	}

	async #refreshTrouble(
		attempt: Attempt & { state: 'delivering' },
		message: string,
	): Promise<Outcome | null> {
		const tries = this.#refreshTroubles.get(attempt.id) ?? 0
		this.#refreshTroubles.set(attempt.id, tries + 1)
		this.#o.ledger.trouble(attempt.id, message, this.#o.machine.now())
		return await this.#wait(attempt, backoffOf(tries))
	}

	/** A price that cannot be worked out must not keep a paid result from being stored. */
	#measure(
		attempt: Attempt & { state: 'delivering' },
		files: FileFacts[],
	): number | null {
		const { price, draft } = attempt
		const provider = this.#providerOf(attempt)
		const request = this.#o.ledger.request(attempt.jobId)
		if (!price || !provider || !request) return null
		try {
			return provider.measure(price, this.#requestOf(provider, request), {
				files,
				result: draft.data,
				...(draft.providerUsage ? { providerUsage: draft.providerUsage } : {}),
			})
		} catch {
			return null
		}
	}

	#requestOf(provider: Provider, request: JobRequest): ProviderRequest {
		const meta = this.#o.catalogSchema?.(request.model) ?? null
		return {
			model: request.model.slice(provider.prefix.length + 1),
			take: request.take,
			input: request.input,
			files: this.#factsOf(request.input),
			...(meta?.inputSchema ? { inputSchema: meta.inputSchema } : {}),
			...(meta?.outputSchema ? { outputSchema: meta.outputSchema } : {}),
			...(meta?.category !== undefined ? { category: meta.category } : {}),
			...(meta?.listPrice ? { listPrice: meta.listPrice } : {}),
		}
	}

	async #fetch(
		url: string,
		contentType?: string,
	): Promise<
		| { kind: 'ok'; facts: FileFacts }
		| { kind: 'refused' | 'gone'; message: string }
	> {
		const { signal } = this.#abort
		const answer = await this.#o.machine.download(url, signal)
		if (answer.kind !== 'ok') return answer
		// No vendor makes web pages unasked: this is a sign-in, or an error.
		if (!contentType && answer.contentType?.startsWith('text/html')) {
			await answer.body.cancel().catch(() => {})
			throw new Error(`${new URL(url).host} sent a web page, not the file.`)
		}
		const type = contentType ?? answer.contentType
		const facts = await this.#o.files.ingest(
			answer.body,
			{ url, ...(type ? { contentType: type } : {}) },
			signal,
		)
		this.#o.ledger.addFile(facts, url, this.#o.machine.now())
		return { kind: 'ok', facts }
	}

	/**
	 * Null when every file of a result is here, or could be brought back
	 * unchanged (from remote storage first, then from the provider's source_url).
	 * Lost bytes can be paid for again, so a storage or server that merely does
	 * not answer must not look like one.
	 */
	async #missingBytes(
		attempt: Attempt & { state: 'done' },
	): Promise<Outcome | null> {
		const { files, ledger } = this.#o
		for (const sha256 of filesOf(attempt.result)) {
			if (await files.has(sha256)) continue
			let storageError: string | null = null
			try {
				if (await this.#restoreFromStorage(sha256)) continue
			} catch (error) {
				if (this.#over()) return this.#pending(attempt.jobId, attempt)
				storageError = messageOf(error)
			}
			const source = ledger.sourceOf(sha256)
			const contentType = ledger.file(sha256)?.contentType
			let fetchFailed: string | null = null
			let restored = false
			if (source !== null) {
				try {
					const fetched = await this.#fetch(source, contentType)
					if (fetched.kind === 'ok') {
						if (fetched.facts.sha256 === sha256) restored = true
					} else if (attempt.ticket) {
						const refreshed = await this.#refetchDoneFile(
							attempt,
							attempt.ticket,
							sha256,
							source,
							contentType,
							fetched,
						)
						if (refreshed.kind === 'restored') restored = true
						else if (refreshed.kind === 'stop') return refreshed.outcome
						// Asking took seconds: another run may have brought it since.
						else if (await files.has(sha256)) restored = true
						else {
							storageError = null
							try {
								restored = await this.#restoreFromStorage(sha256)
							} catch (error) {
								if (this.#over()) return this.#pending(attempt.jobId, attempt)
								storageError = messageOf(error)
							}
						}
					} else if (fetched.kind === 'refused') {
						fetchFailed = fetched.message
					}
				} catch (error) {
					if (this.#over()) return this.#pending(attempt.jobId, attempt)
					fetchFailed = messageOf(error)
				}
			}
			if (restored) continue
			if (fetchFailed !== null) {
				return this.#stop(
					'PROVIDER_UNREACHABLE',
					attempt.jobId,
					attempt,
					`Its files are not on this machine and cannot be fetched now: ${fetchFailed}`,
				)
			}
			if (storageError !== null) {
				return this.#stop(
					'PROVIDER_UNREACHABLE',
					attempt.jobId,
					attempt,
					`Its files are not on this machine and storage could not be reached: ${storageError}`,
				)
			}
			return this.#stop(
				'BYTES_LOST',
				attempt.jobId,
				attempt,
				'Its files are gone from this machine and from the provider.',
			)
		}
		return null
	}

	/** False when storage has no such file; throws when it does not answer. */
	async #restoreFromStorage(sha256: string): Promise<boolean> {
		const { files, ledger, machine, storage } = this.#o
		if (!storage) return false
		const body = await storage.get(sha256, this.#abort.signal)
		if (body === null) {
			ledger.deleteCopy(sha256, storage.id)
			return false
		}
		const facts = ledger.file(sha256)
		if (!facts) {
			await body.cancel().catch(() => {})
			return false
		}
		await files.put(
			sha256,
			body,
			{ contentType: facts.contentType, size: facts.size },
			this.#abort.signal,
		)
		ledger.addCopy(sha256, storage.id, machine.now())
		return true
	}

	async #refetchDoneFile(
		attempt: Attempt & { state: 'done' },
		ticket: Ticket,
		sha256: string,
		deadUrl: string,
		contentType: string | undefined,
		initial: { kind: 'refused' | 'gone'; message: string },
	): Promise<
		{ kind: 'restored' } | { kind: 'gone' } | { kind: 'stop'; outcome: Outcome }
	> {
		const provider = this.#providerOf(attempt)
		if (!provider) return { kind: 'stop', outcome: this.#missing(attempt) }
		let lastUrl = deadUrl
		let lastAnswer = initial
		let waited = false
		for (let refreshes = 0; refreshes < MAX_ADDRESS_REFRESHES; refreshes += 1) {
			if (refreshes > 0 && !waited) {
				const paused = await this.#wait(attempt, backoffOf(refreshes))
				if (paused) return { kind: 'stop', outcome: paused }
			}
			let polled: Polled
			try {
				polled = await provider.poll(attempt.wire, ticket, this.#abort.signal)
			} catch (error) {
				if (this.#over())
					return {
						kind: 'stop',
						outcome: this.#pending(attempt.jobId, attempt),
					}
				return {
					kind: 'stop',
					outcome: this.#stop(
						'PROVIDER_UNREACHABLE',
						attempt.jobId,
						attempt,
						`Its files are not on this machine and cannot be fetched now: ${messageOf(error)}`,
					),
				}
			}
			if (polled.kind !== 'done') {
				if (this.#over())
					return {
						kind: 'stop',
						outcome: this.#pending(attempt.jobId, attempt),
					}
				const why =
					polled.kind === 'no_answer'
						? polled.reason
						: polled.kind === 'waiting'
							? 'provider reported finished job as still running'
							: `provider reported finished job as failed: ${polled.message}`
				return {
					kind: 'stop',
					outcome: this.#stop(
						'PROVIDER_UNREACHABLE',
						attempt.jobId,
						attempt,
						`Its files are not on this machine and cannot be fetched now: ${why}`,
					),
				}
			}
			const matched = matchResultUrls(attempt.result, polled)
			if (!matched.ok) {
				return {
					kind: 'stop',
					outcome: this.#stop(
						'PROVIDER_UNREACHABLE',
						attempt.jobId,
						attempt,
						`Its files are not on this machine and cannot be fetched now: ${matched.reason}`,
					),
				}
			}
			const nextUrl = matched.urls.get(sha256)
			if (!nextUrl) {
				return {
					kind: 'stop',
					outcome: this.#stop(
						'PROVIDER_UNREACHABLE',
						attempt.jobId,
						attempt,
						'Its files are not on this machine and cannot be fetched now: missing file address.',
					),
				}
			}
			const changed = nextUrl !== lastUrl
			if (!changed) {
				const paused = await this.#wait(attempt, backoffOf(refreshes))
				if (paused) return { kind: 'stop', outcome: paused }
			}
			waited = !changed
			lastUrl = nextUrl
			try {
				const fetched = await this.#fetch(nextUrl, contentType)
				if (fetched.kind === 'ok') {
					return fetched.facts.sha256 === sha256
						? { kind: 'restored' }
						: { kind: 'gone' }
				}
				lastAnswer = fetched
			} catch (error) {
				if (this.#over())
					return {
						kind: 'stop',
						outcome: this.#pending(attempt.jobId, attempt),
					}
				return {
					kind: 'stop',
					outcome: this.#stop(
						'PROVIDER_UNREACHABLE',
						attempt.jobId,
						attempt,
						`Its files are not on this machine and cannot be fetched now: ${messageOf(error)}`,
					),
				}
			}
		}
		if (lastAnswer.kind === 'gone') return { kind: 'gone' }
		return {
			kind: 'stop',
			outcome: this.#stop(
				'PROVIDER_UNREACHABLE',
				attempt.jobId,
				attempt,
				`Its files are not on this machine and cannot be fetched now: ${lastAnswer.message}`,
			),
		}
	}

	/** Copies locally safe files to remote storage without ever failing a result. */
	async #mirror(hashes: readonly string[]): Promise<void> {
		if (!this.#o.storage || hashes.length === 0) return
		const queue = [...hashes]
		await Promise.all(
			Array.from({ length: MIRRORS_AT_ONCE }, async () => {
				for (let next = queue.shift(); next; next = queue.shift())
					await this.#mirrorOne(next)
			}),
		)
	}

	/** A storage that hangs must not keep a finished result from its caller. */
	async #mirrorAwhile(hashes: readonly string[]): Promise<void> {
		const { storage, ledger, machine } = this.#o
		if (!storage || hashes.every((each) => ledger.hasCopy(each, storage.id)))
			return
		const copying = this.#mirror(hashes)
		if (this.#mirrorSlow) return
		const waited = new AbortController()
		const late = machine
			.sleep(MIRROR_WAIT_MS, waited.signal)
			.then(() =>
				waited.signal.aborted ? undefined : (this.#mirrorSlow = true),
			)
		await Promise.race([copying, late])
		waited.abort()
	}

	async #mirrorOne(sha256: string): Promise<void> {
		const { storage } = this.#o
		if (!storage || this.#closed || this.#o.machine.now() >= this.#o.deadline)
			return
		if (this.#o.ledger.hasCopy(sha256, storage.id)) return
		if (this.#mirrorFailed.has(sha256)) return
		const running = this.#mirroring.get(sha256)
		if (running) return await running
		const work = (async () => {
			try {
				const facts = this.#o.ledger.file(sha256)
				if (!facts) return
				const body = await this.#o.files.get(sha256, this.#abort.signal)
				if (!body) return
				const { deadline, machine } = this.#o
				await storage.put(
					sha256,
					body,
					{ contentType: facts.contentType, size: facts.size },
					AbortSignal.any([
						this.#abort.signal,
						AbortSignal.timeout(Math.max(0, deadline - machine.now())),
					]),
				)
				this.#o.ledger.addCopy(sha256, storage.id, this.#o.machine.now())
			} catch (error) {
				this.#mirrorFailed.set(sha256, messageOf(error))
			} finally {
				this.#mirroring.delete(sha256)
			}
		})()
		this.#mirroring.set(sha256, work)
		await work
	}

	#factsOf(input: unknown): Record<string, FileFacts> {
		return Object.fromEntries(
			filesOf(input).map((sha256) => {
				const facts = this.#o.ledger.file(sha256)
				if (!facts) throw new Error(`Unknown file ${sha256}.`)
				return [sha256, facts]
			}),
		)
	}

	async #inputFilesOf(input: unknown): Promise<Record<string, InputFile>> {
		const { storage } = this.#o
		const storageUrl = storage?.url.kind === 'signed' ? storage.url : null
		const entries = await Promise.all(
			Object.entries(this.#factsOf(input)).map(async ([sha256, facts]) => {
				let canSign = false
				// Asked only about a known copy: a storage that is down costs no time here.
				if (
					storageUrl &&
					storage &&
					this.#o.ledger.hasCopy(sha256, storage.id)
				) {
					try {
						canSign = await storage.has(sha256)
						if (!canSign) this.#o.ledger.deleteCopy(sha256, storage.id)
					} catch {
						canSign = false
					}
				}
				const file: InputFile = {
					...facts,
					open: async () => {
						const body = await this.#o.files.get(sha256, this.#abort.signal)
						if (!body) throw new Error(`File ${sha256} is gone.`)
						return body
					},
					...(canSign && storageUrl
						? {
								sign: async (ttlSeconds: number) =>
									await storageUrl.sign(sha256, ttlSeconds),
							}
						: {}),
				}
				return [sha256, file] as const
			}),
		)
		return Object.fromEntries(entries)
	}

	#providerOf(attempt: Attempt) {
		return this.#o.providers.find((each) => each.id === attempt.provider)
	}

	#over() {
		if (this.#o.machine.now() >= this.#o.deadline) this.close()
		return this.#closed
	}

	/** False when the run ended instead. */
	async #sleep(ms: number): Promise<boolean> {
		if (this.#over()) return false
		const left = this.#o.deadline - this.#o.machine.now()
		await this.#o.machine.sleep(Math.min(ms, left), this.#abort.signal)
		return !this.#over()
	}

	async #wait(attempt: Attempt, ms: number): Promise<Outcome | null> {
		return (await this.#sleep(ms))
			? null
			: this.#pending(attempt.jobId, attempt)
	}

	#stop(
		code: Stop['code'],
		jobId: string,
		attempt: Attempt | null,
		message: string,
	): Outcome {
		return {
			kind: 'stopped',
			stop: { code, message, jobId, attemptId: attempt?.id ?? null },
		}
	}

	#sealWith(
		code: Stop['code'],
		jobId: string,
		attempt: Attempt | null,
		message: string,
	): Outcome {
		this.seal({ code, message })
		return this.#stop(code, jobId, attempt, message)
	}

	/** Why this run may not send, if it may not. */
	#held(jobId: string, attempt: Attempt | null): Outcome | null {
		if (this.#over()) return this.#pending(jobId, attempt)
		if (!this.#sealed) return null
		const { code, message } = this.#sealed
		return this.#stop(code, jobId, attempt, message)
	}

	#pending(jobId: string, attempt: Attempt | null) {
		const now = this.#o.ledger.current(jobId)
		const unsent = (message: string): Outcome => ({
			kind: 'stopped',
			stop: {
				code: 'PENDING',
				message,
				jobId,
				attemptId: attempt?.id ?? null,
				unsent: true,
			},
		})
		if (!now) return unsent('Not sent yet: this run had no time left for it.')
		if (now.state === 'claimed')
			return unsent('Not sent yet: another run is about to send it.')
		if (now.state === 'failed')
			return unsent(
				`Not sent, nothing is paid. The last try failed: ${now.failure.message}`,
			)
		return this.#stop(
			'PENDING',
			jobId,
			attempt,
			now.trouble
				? now.state === 'delivering'
					? `It is made, but its files did not come yet: ${now.trouble.message}`
					: `Not finished; the last read failed: ${now.trouble.message}`
				: 'Not finished yet.',
		)
	}

	#unsettled(attempt: Attempt) {
		const why = this.#o.ledger.attempt(attempt.id)?.trouble?.message
		const back = why
			? `nothing that came back says whether it was taken (${why})`
			: 'no answer came back'
		if (this.#providerOf(attempt)?.recover.kind === 'none')
			return this.#stop(
				'CHECK_BY_HAND',
				attempt.jobId,
				attempt,
				`It was sent with ${attempt.provider} but ${back}, so it may have been charged. That provider cannot be asked about it.`,
			)
		return this.#stop(
			'UNKNOWN_SUBMIT',
			attempt.jobId,
			attempt,
			`It was sent but ${back}, so it may have been charged. It is not sent again by itself.`,
		)
	}

	#missing(attempt: Attempt) {
		return this.#stop(
			'PROVIDER_MISSING',
			attempt.jobId,
			attempt,
			`It was sent with ${attempt.provider}, which is not configured here.`,
		)
	}
}
