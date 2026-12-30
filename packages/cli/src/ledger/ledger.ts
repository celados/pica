import type { JobIdentity, JobRequest } from '@celados/pica-core/identity'
import type { Quote, RateCard } from '@celados/pica-core/pricing'
import type {
	FileFacts,
	Provider,
	Ticket,
	Wire,
} from '@celados/pica-core/provider'

import { canonical } from '@celados/pica-core/canonical'
import { Database, SQLiteError } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'

import { MIGRATION_V2, SCHEMA, SCHEMA_VERSION } from './schema.ts'

/**
 * Every fact about what was asked for, sent and paid, in one local SQLite
 * file. Several processes share it, so each method is one synchronous
 * statement or immediate transaction that re-reads what it depends on: a
 * decision made on an earlier read is never trusted.
 */

type Failure = {
	/**
	 * `rejected`, `busy` and `account` were certainly not accepted and cost
	 * nothing; `failed` was accepted and may have been charged.
	 */
	kind: 'rejected' | 'busy' | 'account' | 'failed'
	message: string
}

/** What a provider delivered, before its files are stored. */
export type Draft = {
	data: unknown
	files: ({ contentType?: string; extra?: Record<string, unknown> } & (
		| { url: string }
		| { sha256: string }
	))[]
	providerUsage?: Record<string, number>
	costNanoUsd?: number
}

/**
 * One passage through the gate. An attempt may pass again when its provider
 * replays, and how one passage ended says nothing of the next.
 */
export type Sending = { owner: number; sentAt: number }

type Trouble = { message: string; since: number }

type AttemptState =
	| { state: 'claimed' }
	| { state: 'sending'; wire: Wire; sentAt: number }
	| { state: 'unknown'; wire: Wire; sentAt: number }
	| { state: 'accepted'; wire: Wire; ticket: Ticket; sentAt: number }
	| {
			state: 'delivering'
			wire: Wire
			ticket: Ticket | null
			draft: Draft
			draftRaw: string
	  }
	| {
			state: 'done'
			wire: Wire
			ticket: Ticket | null
			result: unknown
	  }
	| { state: 'failed'; failure: Failure }

export type Attempt = AttemptState & {
	id: string
	jobId: string
	provider: string
	/** The process that claimed it, or that sent it last. */
	owner: number
	claimedAt: number
	dismissed: boolean
	trouble: Trouble | null
	price: { quote: Quote; rateCard: RateCard } | null
	costNanoUsd: number | null
}

export type Budget = {
	perRunNanoUsd: number
	perDayNanoUsd: number
	/** The start of today, where the user is. */
	dayStart: number
}

type Claim =
	| { kind: 'claimed'; attempt: Attempt }
	/** The job already has an attempt that must not be replaced. */
	| { kind: 'taken' }
	| {
			kind: 'over_budget'
			limit: 'run' | 'day'
			spentNanoUsd: number
			limitNanoUsd: number
	  }

type Retry =
	| { kind: 'dismissed'; jobId: string }
	| { kind: 'refused'; reason: string }

/** The attempt may no longer send; its provider must not either. */
export class GateClosed extends Error {
	override name = 'GateClosed'
}

type Row = {
	id: string
	job_id: string
	provider: string
	owner: number
	state: Attempt['state']
	wire: string | null
	ticket: string | null
	draft: string | null
	result: string | null
	failure: string | null
	trouble: string | null
	rate_card: string | null
	quote: string | null
	cost_nano_usd: number | null
	claimed_at: number
	sent_at: number | null
	dismissed_at: number | null
}

/** A column the table's CHECKs promise for this state. */
function held<T>(value: T | null, column: string): T {
	if (value === null) throw new Error(`The ledger lost ${column}.`)
	return value
}

function stateOf(row: Row): AttemptState {
	const json = <T>(
		column: 'wire' | 'ticket' | 'draft' | 'result' | 'failure',
	) => JSON.parse(held(row[column], column)) as T
	switch (row.state) {
		case 'claimed':
			return { state: row.state }
		case 'sending':
		case 'unknown':
			return {
				state: row.state,
				wire: json<Wire>('wire'),
				sentAt: held(row.sent_at, 'sent_at'),
			}
		case 'accepted':
			return {
				state: row.state,
				wire: json<Wire>('wire'),
				ticket: json<Ticket>('ticket'),
				sentAt: held(row.sent_at, 'sent_at'),
			}
		case 'delivering': {
			const draftRaw = held(row.draft, 'draft')
			return {
				state: row.state,
				wire: json<Wire>('wire'),
				ticket: row.ticket === null ? null : (JSON.parse(row.ticket) as Ticket),
				draft: JSON.parse(draftRaw) as Draft,
				draftRaw,
			}
		}
		case 'done':
			return {
				state: row.state,
				wire: json<Wire>('wire'),
				ticket: row.ticket === null ? null : (JSON.parse(row.ticket) as Ticket),
				result: json<unknown>('result'),
			}
		case 'failed':
			return { state: row.state, failure: json<Failure>('failure') }
		default: {
			const _exhaustive: never = row.state
			throw new Error(`Unknown attempt state ${String(_exhaustive)}`)
		}
	}
}

const attemptOf = (row: Row): Attempt => ({
	...stateOf(row),
	id: row.id,
	jobId: row.job_id,
	provider: row.provider,
	owner: row.owner,
	claimedAt: row.claimed_at,
	dismissed: row.dismissed_at !== null,
	trouble: row.trouble === null ? null : (JSON.parse(row.trouble) as Trouble),
	price:
		row.quote === null || row.rate_card === null
			? null
			: {
					quote: JSON.parse(row.quote) as Quote,
					rateCard: JSON.parse(row.rate_card) as RateCard,
				},
	costNanoUsd: row.cost_nano_usd,
})

/** An accepted request with no result after this long may be given up. */
const STUCK_MS = 24 * 60 * 60 * 1000

/**
 * SQLite does not wait out `busy_timeout` for this switch, so processes that
 * open a new ledger together have to take turns here.
 */
const useWal = (db: Database) => {
	const until = performance.now() + 5000
	for (;;) {
		try {
			db.run('PRAGMA journal_mode = WAL')
			return
		} catch (error) {
			const busy =
				error instanceof SQLiteError && error.code?.startsWith('SQLITE_BUSY')
			if (!busy || performance.now() > until) throw error
			Bun.sleepSync(5)
		}
	}
}

export class Ledger {
	readonly #db: Database

	constructor(path: string, options: { readOnly?: boolean } = {}) {
		if (options.readOnly) {
			this.#db = new Database(path, { readonly: true, strict: true })
			this.#db.run('PRAGMA busy_timeout = 5000')
			const version = this.#db
				.query<{ user_version: number }, []>('PRAGMA user_version')
				.get()?.user_version
			if (version === undefined || version < 1 || version > SCHEMA_VERSION)
				throw new Error(
					`The ledger at ${path} was written by another version of pica (${version}).`,
				)
			return
		}
		this.#db = new Database(path, { create: true, strict: true })
		this.#db.run('PRAGMA busy_timeout = 5000')
		useWal(this.#db)
		this.#db.run('PRAGMA foreign_keys = ON')
		this.#db
			.transaction(() => {
				const version = this.#db
					.query<{ user_version: number }, []>('PRAGMA user_version')
					.get()?.user_version
				if (version === SCHEMA_VERSION) return
				if (version === 1) {
					this.#db.run(MIGRATION_V2)
					this.#db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`)
					return
				}
				if (version !== 0)
					throw new Error(
						`The ledger at ${path} was written by another version of pica (${version}).`,
					)
				this.#db.run(SCHEMA)
				this.#db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`)
			})
			.immediate()
	}

	/** The one attempt that speaks for a job, if any. */
	current(jobId: string): Attempt | null {
		const row = this.#db
			.query<Row, [string]>(
				'SELECT * FROM attempts WHERE job_id = ? AND dismissed_at IS NULL',
			)
			.get(jobId)
		return row && attemptOf(row)
	}

	attempt(id: string): Attempt | null {
		const row = this.#db
			.query<Row, [string]>('SELECT * FROM attempts WHERE id = ?')
			.get(id)
		return row && attemptOf(row)
	}

	request(jobId: string): JobRequest | null {
		const row = this.#db
			.query<{ model: string; input: string; take: number }, [string]>(
				'SELECT model, input, take FROM jobs WHERE id = ?',
			)
			.get(jobId)
		return (
			row && {
				model: row.model,
				input: JSON.parse(row.input) as Record<string, unknown>,
				take: row.take,
			}
		)
	}

	/** Every job whose attempt was sent, or finished, but is not stored yet. */
	inFlight(): string[] {
		return this.#db
			.query<{ job_id: string }, []>(
				`SELECT job_id FROM attempts WHERE dismissed_at IS NULL
				 AND state IN ('sending', 'unknown', 'accepted', 'delivering')
				 ORDER BY claimed_at`,
			)
			.all()
			.map((row) => row.job_id)
	}

	/**
	 * Takes the job's place, if it is free. `replaces` names an attempt the
	 * caller saw and found replaceable (never sent, or certainly not accepted);
	 * it is checked again here and dismissed in the same transaction.
	 */
	claim(args: {
		job: JobIdentity
		request: JobRequest
		provider: Provider['id']
		price: { quote: Quote; rateCard: RateCard } | null
		budget: Budget
		runId: string
		owner: number
		replaces: string | null
		now: number
	}): Claim {
		return this.#db
			.transaction((): Claim => {
				if (args.replaces !== null) {
					const freed = this.#db.run(
						`UPDATE attempts SET dismissed_at = ?, cost_nano_usd = 0
						 WHERE id = ? AND dismissed_at IS NULL AND (state = 'claimed' OR
						 (state = 'failed' AND failure ->> 'kind' IN ('busy', 'account')))`,
						[args.now, args.replaces],
					)
					if (freed.changes === 0) return { kind: 'taken' }
				}
				if (this.current(args.job.id)) return { kind: 'taken' }
				const quoted = args.price?.quote.nanoUsd ?? 0
				const over = this.#overBudget(args.budget, args.runId, quoted)
				if (over) return over
				this.#db.run(
					`INSERT INTO jobs (id, identity, model, input, take, created_at)
					 VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
					[
						args.job.id,
						args.job.identity,
						args.request.model,
						args.job.input,
						args.request.take,
						args.now,
					],
				)
				const id = `att_${randomUUID()}`
				this.#db.run(
					`INSERT INTO attempts (id, job_id, provider, run_id, owner, state,
					 rate_card, quote, quoted_nano_usd, claimed_at)
					 VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?)`,
					[
						id,
						args.job.id,
						args.provider,
						args.runId,
						args.owner,
						args.price && JSON.stringify(args.price.rateCard),
						args.price && JSON.stringify(args.price.quote),
						quoted,
						args.now,
					],
				)
				return { kind: 'claimed', attempt: held(this.attempt(id), 'attempt') }
			})
			.immediate()
	}

	#overBudget(budget: Budget, runId: string, quoted: number): Claim | null {
		const run = this.#spent('run_id = ?', runId)
		if (run + quoted > budget.perRunNanoUsd)
			return {
				kind: 'over_budget',
				limit: 'run',
				spentNanoUsd: run,
				limitNanoUsd: budget.perRunNanoUsd,
			}
		const day = this.spentSince(budget.dayStart)
		if (day + quoted > budget.perDayNanoUsd)
			return {
				kind: 'over_budget',
				limit: 'day',
				spentNanoUsd: day,
				limitNanoUsd: budget.perDayNanoUsd,
			}
		return null
	}

	/** Dismissed attempts count: giving up on a result does not return the money. */
	#spent(where: string, value: string | number): number {
		return (
			this.#db
				.query<{ total: number }, [string | number]>(
					`SELECT coalesce(sum(coalesce(cost_nano_usd, quoted_nano_usd)), 0) AS total
					 FROM attempts WHERE ${where}`,
				)
				.get(value)?.total ?? 0
		)
	}

	spentSince(time: number): number {
		return this.#spent('claimed_at >= ?', time)
	}

	/**
	 * The send gate: from here on the request counts as sent. `again` is a
	 * resubmit under the same attempt id, for a provider that replays it.
	 */
	send(id: string, wire: Wire, sending: Sending, again: boolean) {
		const passed = this.#db.run(
			`UPDATE attempts SET state = 'sending', wire = ?, owner = ?, sent_at = ?
			 WHERE id = ? AND state = ? AND dismissed_at IS NULL`,
			[
				canonical(wire),
				sending.owner,
				sending.sentAt,
				id,
				again ? 'unknown' : 'claimed',
			],
		)
		if (passed.changes === 0)
			throw new GateClosed(`Attempt ${id} may no longer send.`)
	}

	/**
	 * Records the provider's receipt, however late: a dismissed attempt keeps
	 * its own. False when another attempt already claimed that request.
	 */
	accepted(id: string, ticket: Ticket): boolean {
		return this.#db
			.transaction(() => {
				const { provider } = held(
					this.#db
						.query<{ provider: string }, [string]>(
							'SELECT provider FROM attempts WHERE id = ?',
						)
						.get(id),
					'attempt',
				)
				const owner = this.#db
					.query<{ id: string }, [string, string]>(
						'SELECT id FROM attempts WHERE provider = ? AND request_id = ?',
					)
					.get(provider, ticket.id)
				if (owner) return owner.id === id
				return (
					this.#db.run(
						`UPDATE attempts SET state = 'accepted', request_id = ?, ticket = ?,
						 trouble = NULL WHERE id = ? AND state IN ('sending', 'unknown')`,
						[ticket.id, JSON.stringify(ticket), id],
					).changes > 0
				)
			})
			.immediate()
	}

	/** Nobody is left to say how this send ended. */
	unknown(id: string, { owner, sentAt }: Sending) {
		this.#db.run(
			`UPDATE attempts SET state = 'unknown' WHERE id = ? AND state = 'sending'
			 AND owner = ? AND sent_at = ?`,
			[id, owner, sentAt],
		)
	}

	/** The provider took the request and ended it without a result. */
	failed(id: string, message: string, now: number) {
		const failure: Failure = { kind: 'failed', message }
		this.#db.run(
			`UPDATE attempts SET state = 'failed', failure = ?, trouble = NULL,
			 settled_at = ? WHERE id = ? AND state = 'accepted'`,
			[JSON.stringify(failure), now, id],
		)
	}

	/**
	 * Gives up a `claimed` attempt that failed before the send gate (e.g. an
	 * extension author error), costing nothing and leaving no failed attempt.
	 */
	abandon(id: string, now: number) {
		this.#db.run(
			`UPDATE attempts SET dismissed_at = ?, cost_nano_usd = 0
			 WHERE id = ? AND state = 'claimed' AND dismissed_at IS NULL`,
			[now, id],
		)
	}

	/**
	 * It was certainly not accepted, and cost nothing: turned away before the
	 * gate (`sending` is null), or by the answer to its latest send.
	 */
	refused(
		id: string,
		failure: { kind: Exclude<Failure['kind'], 'failed'>; message: string },
		sending: Sending | null,
		now: number,
	) {
		this.#db.run(
			`UPDATE attempts SET state = 'failed', failure = ?1, trouble = NULL,
			 settled_at = ?2, cost_nano_usd = 0 WHERE id = ?3 AND
			 CASE WHEN ?4 IS NULL THEN state = 'claimed'
			 ELSE state IN ('sending', 'unknown') AND owner = ?4 AND sent_at = ?5 END`,
			[
				JSON.stringify(failure),
				now,
				id,
				sending?.owner ?? null,
				sending?.sentAt ?? null,
			],
		)
	}

	delivering(id: string, draft: Draft) {
		this.#db.run(
			`UPDATE attempts SET state = 'delivering', draft = ?, trouble = NULL
			 WHERE id = ? AND state IN ('sending', 'unknown', 'accepted')`,
			[JSON.stringify(draft), id],
		)
	}

	/**
	 * Replaces a delivering attempt's draft only when it still matches what the
	 * caller read, so concurrent refreshes cannot overwrite each other.
	 */
	refreshDraft(id: string, previousDraft: string, next: Draft): boolean {
		return (
			this.#db.run(
				`UPDATE attempts SET draft = ?
				 WHERE id = ? AND state = 'delivering' AND draft = ?`,
				[JSON.stringify(next), id, previousDraft],
			).changes > 0
		)
	}

	done(id: string, result: unknown, costNanoUsd: number | null, now: number) {
		this.#db.run(
			`UPDATE attempts SET state = 'done', result = ?, draft = NULL,
			 trouble = NULL, cost_nano_usd = ?, settled_at = ?
			 WHERE id = ? AND state = 'delivering'`,
			[JSON.stringify(result), costNanoUsd, now, id],
		)
	}

	/** A read or a download that failed, since when; null clears it. */
	trouble(id: string, message: string | null, now: number) {
		this.#db.run(
			`UPDATE attempts SET trouble = CASE WHEN ?1 IS NULL THEN NULL ELSE
			 json_object('message', ?1, 'since', coalesce(trouble ->> 'since', ?2)) END
			 WHERE id = ?3 AND state IN ('unknown', 'accepted', 'delivering')`,
			[message, now, id],
		)
	}

	/** Whether another attempt is sending this very request right now. */
	sameRequestInFlight(id: string, wire: Wire): boolean {
		return (
			this.#db
				.query<{ id: string }, [string, string]>(
					`SELECT id FROM attempts WHERE state = 'sending' AND wire = ? AND id <> ?`,
				)
				.get(canonical(wire), id) !== null
		)
	}

	/** The one way to pay again: gives up on an attempt that has nowhere to go. */
	retry(id: string, intact: boolean, now: number): Retry {
		return this.#db
			.transaction((): Retry => {
				const attempt = this.attempt(id)
				if (!attempt) return { kind: 'refused', reason: 'no such attempt' }
				if (attempt.dismissed)
					return { kind: 'refused', reason: 'it was already given up' }
				const refusal = refusalOf(attempt, intact, now)
				if (refusal) return { kind: 'refused', reason: refusal }
				this.#db.run('UPDATE attempts SET dismissed_at = ? WHERE id = ?', [
					now,
					id,
				])
				return { kind: 'dismissed', jobId: attempt.jobId }
			})
			.immediate()
	}

	/** Everything a person may query: no request as sent, no address that may still be signed. */
	tables() {
		const all = (sql: string) =>
			this.#db.query<Record<string, string | number | null>, []>(sql).all()
		return this.#db.transaction(() => ({
			jobs: all('SELECT id, model, take, input, created_at FROM jobs'),
			attempts: all(
				`SELECT id, job_id, provider, run_id, state, result, failure, trouble,
				 quoted_nano_usd, cost_nano_usd, claimed_at, sent_at, settled_at,
				 dismissed_at FROM attempts`,
			),
			files: all(
				`SELECT sha256, content_type, bytes, width, height, duration_seconds,
				 fps, created_at FROM files`,
			),
		}))()
	}

	file(sha256: string): FileFacts | null {
		const row = this.#db
			.query<
				{
					content_type: string
					bytes: number
					width: number | null
					height: number | null
					duration_seconds: number | null
					fps: number | null
				},
				[string]
			>('SELECT * FROM files WHERE sha256 = ?')
			.get(sha256)
		if (!row) return null
		return {
			sha256,
			contentType: row.content_type,
			size: row.bytes,
			...(row.width === null ? {} : { width: row.width }),
			...(row.height === null ? {} : { height: row.height }),
			...(row.duration_seconds === null
				? {}
				: { durationSeconds: row.duration_seconds }),
			...(row.fps === null ? {} : { fps: row.fps }),
		}
	}

	/** The last bytes this address gave, for when it no longer answers. */
	fileFrom(url: string): string | null {
		return (
			this.#db
				.query<{ sha256: string }, [string]>(
					'SELECT sha256 FROM files WHERE source_url = ? ORDER BY created_at DESC LIMIT 1',
				)
				.get(url)?.sha256 ?? null
		)
	}

	sourceOf(sha256: string): string | null {
		return (
			this.#db
				.query<{ source_url: string | null }, [string]>(
					'SELECT source_url FROM files WHERE sha256 = ?',
				)
				.get(sha256)?.source_url ?? null
		)
	}

	addFile(file: FileFacts, sourceUrl: string | null, now: number) {
		this.#db.run(
			`INSERT INTO files (sha256, content_type, bytes, width, height,
			 duration_seconds, fps, source_url, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (sha256) DO UPDATE SET
			 source_url = coalesce(excluded.source_url, source_url)`,
			[
				file.sha256,
				file.contentType,
				file.size,
				file.width ?? null,
				file.height ?? null,
				file.durationSeconds ?? null,
				file.fps ?? null,
				sourceUrl,
				now,
			],
		)
	}

	/** Whether this file is known to have a copy in `storage`. */
	hasCopy(sha256: string, storage: string): boolean {
		return (
			this.#db
				.query<{ ok: number }, [string, string]>(
					'SELECT 1 AS ok FROM file_copies WHERE sha256 = ? AND storage = ?',
				)
				.get(sha256, storage) !== null
		)
	}

	addCopy(sha256: string, storage: string, now: number) {
		this.#db.run(
			`INSERT INTO file_copies (sha256, storage, copied_at)
			 VALUES (?, ?, ?) ON CONFLICT (sha256, storage) DO NOTHING`,
			[sha256, storage, now],
		)
	}

	deleteCopy(sha256: string, storage: string) {
		this.#db.run('DELETE FROM file_copies WHERE sha256 = ? AND storage = ?', [
			sha256,
			storage,
		])
	}

	/** Every known file not yet recorded as copied to `storage`, oldest first. */
	uncopiedFiles(storage: string): string[] {
		return this.#db
			.query<{ sha256: string }, [string]>(
				`SELECT f.sha256 FROM files f
				 LEFT JOIN file_copies c ON c.sha256 = f.sha256 AND c.storage = ?
				 WHERE c.sha256 IS NULL
				 ORDER BY f.created_at`,
			)
			.all(storage)
			.map((row) => row.sha256)
	}
}

function refusalOf(
	attempt: Attempt,
	intact: boolean,
	now: number,
): string | null {
	switch (attempt.state) {
		case 'failed':
		case 'unknown':
			return null
		case 'claimed':
			return 'nothing was sent yet; run it again'
		case 'sending':
			return 'it is being sent right now'
		case 'accepted':
			return attempt.trouble || now - attempt.sentAt >= STUCK_MS
				? null
				: 'it is still running; wait for it'
		case 'delivering':
			return attempt.trouble ? null : 'its result is being stored'
		case 'done':
			return intact
				? 'it is done; for another draw, pass a different take'
				: null
		default: {
			const _exhaustive: never = attempt
			return _exhaustive
		}
	}
}
