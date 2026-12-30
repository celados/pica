import type { RateCard } from '@celados/pica-core/pricing'
import type {
	Delivered,
	PreparedRequest,
	Provider,
	Recovery,
	Submitted,
	Ticket,
} from '@celados/pica-core/provider'

import { canonical } from '@celados/pica-core/canonical'
import { costNanoUsd, quoteOf } from '@celados/pica-core/pricing'

/**
 * A vendor that exists only here, and the provider that talks to it. The vendor
 * knows what it really received and charged, so a test can hold the ledger to
 * it. What goes wrong, and when, is the test's to say.
 */

/** What one model makes. Every file costs the same. */
export type FakeModel = {
	fileNanoUsd: number
	files: number
	/** `ceiling` quotes one file more than comes; `none` cannot tell in advance. */
	quote: 'exact' | 'ceiling' | 'none'
	/**
	 * Who says what it cost: the price and the files, or the vendor itself, who
	 * then takes a tenth off.
	 */
	bill: 'reported' | 'measured'
	/** Whether the result comes with the answer, or is asked for later. */
	answers: 'at once' | 'later'
}

/** A request that arrived, and is charged for. */
export type Received = {
	id: string
	account: string
	/** The attempt it was first sent for. */
	attemptId: string
	model: string
	/** The request as sent, in canonical JSON. */
	body: string
	costNanoUsd: number
	/** Null when the price could not be told in advance. */
	quotedNanoUsd: number | null
	/** What its files are called, in the order of the result. */
	files: string[]
	fate: Fate
}

/** What becomes of a request, in `now()` time. */
type Fate = { fails: boolean; readyAt: number; listedAt: number }

export type Troubles = {
	prepare: 'fails'
	/** Before the gate. */
	upload: 'fails'
	/** Through the gate, and turned away or never there. */
	send: 'busy' | 'account' | 'rejected' | 'lost'
	/** It arrived; `throws` is an adapter that breaks its own promise. */
	answer: 'lost' | 'throws'
	poll: 'fails'
	lookup: 'fails'
	balance: 'account' | 'fails'
}

/** Between one process and the vendor: where it waits, and what goes wrong. */
export type Link = {
	wait(at: keyof Troubles): Promise<void>
	trouble<At extends keyof Troubles>(at: At): Troubles[At] | null
}

export type RereadFault = 'failed' | 'waiting' | 'missing_file' | 'wrong_shape'

type VendorOptions = {
	prefix: string
	recovery: Recovery['kind']
	models: Record<string, FakeModel>
	/** The most an account can still pay for one request, where that is limited. */
	limits?: Record<string, number>
	now(): number
	fate(): Fate
	onReceived?(received: Received): void
	/**
	 * When set, each URL delivery issues a fresh signed token (`?token=<n>`)
	 * valid for the returned duration in `now()` time.
	 */
	urlTtlMs?: (deliveryCount: number, received: Received) => number
	/** Fault injected on re-reads (polls after the first `done` delivery). */
	reread?: (received: Received) => RereadFault | null
}

const urlOf = (file: string, token?: number) =>
	token === undefined
		? `https://files.example/${file}`
		: `https://files.example/${file}?token=${token}`

export class FakeVendor {
	readonly received: Received[] = []
	/** Files that were sent here, not read from a signed address. */
	uploads = 0
	/** What a caller did that no caller may. */
	readonly misuse: string[] = []
	readonly #o: VendorOptions
	readonly #deliveries = new Map<string, number>()
	readonly #tokens = new Map<string, { file: string; expiresAt: number }>()
	#nextToken = 0

	constructor(options: VendorOptions) {
		this.#o = options
	}

	get prefix() {
		return this.#o.prefix
	}

	/** Extracts the underlying file name from a fake URL, stripping any token query. */
	fileOfUrl(url: string): string {
		const last = url.split('/').at(-1) ?? ''
		return last.split('?')[0] ?? ''
	}

	/** Whether a URL issued by this vendor is still within its TTL. */
	isUrlLive(url: string): boolean {
		const token = this.#tokens.get(url)
		if (!token) return true
		return this.#o.now() < token.expiresAt
	}

	/** Immediately expires every signed URL previously issued for `file`. */
	expireUrlsOf(file: string) {
		for (const token of this.#tokens.values()) {
			if (token.file === file) token.expiresAt = -Infinity
		}
	}

	provider(account: string, link: Link): Provider {
		const o = this.#o
		return {
			id: `${o.prefix}:${account}`,
			prefix: o.prefix,
			prepare: async (request) => {
				await link.wait('prepare')
				if (link.trouble('prepare')) throw new Error('no price today')
				const model = this.#model(request.model)
				const quantity = model.files + (model.quote === 'ceiling' ? 1 : 0)
				const rateCard = this.#rateCard(request.model)
				return {
					request: { model: request.model, body: request.input },
					price:
						model.quote === 'none'
							? null
							: {
									quote: quoteOf(rateCard, {
										usage: [{ meter: 'image', quantity }],
										bound: model.quote === 'exact' ? 'exact' : 'upper',
									}),
									rateCard,
								},
				}
			},
			measure: (price, _request, outcome) =>
				costNanoUsd(price.rateCard, [
					{ meter: 'image', quantity: outcome.files.length },
				]),
			submit: async (prepared, turn): Promise<Submitted> => {
				await link.wait('upload')
				for (const file of Object.values(turn.files))
					if (file.sign) await file.sign(3600)
					else {
						await new Response(await file.open()).arrayBuffer()
						this.uploads += 1
					}
				if (link.trouble('upload')) throw new Error('upload failed')
				if (this.#priceOf(prepared) > (o.limits?.[account] ?? Infinity))
					return {
						kind: 'account',
						scope: 'request',
						message: `${account} has too little left`,
					}
				turn.signal.throwIfAborted()
				turn.send(prepared)
				const known = this.#replayOf(turn.attemptId, prepared)
				const refused = link.trouble('send')
				// Who replays an answer does not find fault with the request it took.
				if (refused && !(refused === 'rejected' && known)) {
					await link.wait('answer')
					return refused === 'lost'
						? { kind: 'unknown', reason: 'reset' }
						: { kind: refused, message: refused }
				}
				const received =
					known ?? this.#receive(account, turn.attemptId, prepared)
				const lost = link.trouble('answer')
				await link.wait('answer')
				if (lost === 'throws') throw new Error('the adapter broke')
				if (lost) return { kind: 'unknown', reason: 'reset' }
				return this.#model(received.model).answers === 'at once' &&
					!received.fate.fails
					? { kind: 'done', ...this.#deliver(received, 'bytes') }
					: { kind: 'accepted', ticket: { id: received.id } }
			},
			poll: async (_wire, ticket, signal) => {
				await link.wait('poll')
				if (link.trouble('poll') || signal.aborted)
					return { kind: 'no_answer', reason: 'HTTP 502' }
				const received = this.received.find((each) => each.id === ticket.id)
				if (!received) return { kind: 'no_answer', reason: 'HTTP 404' }
				if (received.account !== account)
					this.misuse.push('a request was read back with another account')
				if (o.now() < received.fate.readyAt) return { kind: 'waiting' }
				if (received.fate.fails) return { kind: 'failed', message: 'refused' }
				const seen = this.#deliveries.get(received.id) ?? 0
				if (seen > 0) {
					const fault = o.reread?.(received) ?? null
					if (fault === 'failed')
						return { kind: 'failed', message: 'reread failed' }
					if (fault === 'waiting') return { kind: 'waiting' }
					if (fault === 'missing_file') {
						const fewer = received.files.slice(0, -1)
						return {
							kind: 'done',
							data: {
								out: fewer.map((_, at) => ({ $output: at })),
								seed: 1,
							},
							files: fewer.map((name, at) => ({
								extra: { at },
								url: this.#issueUrl(name, seen + 1, received),
							})),
						}
					}
					if (fault === 'wrong_shape') {
						return {
							kind: 'done',
							data: {
								other: received.files.map((_, at) => ({ $output: at })),
								seed: 1,
							},
							files: received.files.map((name, at) => ({
								extra: { at },
								url: this.#issueUrl(name, seen + 1, received),
							})),
						}
					}
				}
				this.#deliveries.set(received.id, seen + 1)
				return {
					kind: 'done',
					...this.#deliver(received, 'url', seen + 1),
				}
			},
			recover: this.#recovery(account, link),
			balance: async (signal) => {
				await link.wait('balance')
				const trouble = link.trouble('balance')
				if (trouble === 'account')
					return { kind: 'account', message: 'signed out' }
				if (trouble || signal.aborted)
					return { kind: 'no_answer', reason: 'HTTP 502' }
				return {
					kind: 'ok',
					usd: (o.limits?.[account] ?? 1e12) / 1e9,
					credits: null,
					plan: null,
				}
			},
		}
	}

	/** The listed requests equal to this one that did not fail, oldest first. */
	listed(account: string, wire: Record<string, unknown>): Received[] {
		const now = this.#o.now()
		const body = canonical(wire)
		return this.received.filter(
			({ fate, ...each }) =>
				each.account === account &&
				each.body === body &&
				now >= fate.listedAt &&
				!(fate.fails && now >= fate.readyAt),
		)
	}

	#recovery(account: string, link: Link): Recovery {
		const { recovery } = this.#o
		if (recovery !== 'lookup') return { kind: recovery }
		return {
			kind: 'lookup',
			lookup: async (wire): Promise<Ticket[]> => {
				await link.wait('lookup')
				if (link.trouble('lookup')) throw new Error('HTTP 502')
				return this.listed(account, wire).map(({ id }) => ({ id }))
			},
		}
	}

	#model(name: string): FakeModel {
		const model = this.#o.models[name]
		if (!model) throw new Error(`Unknown model ${name}.`)
		return model
	}

	#rateCard(model: string): RateCard {
		return {
			version: `${this.#o.prefix}:${model}`,
			source: { provider: this.#o.prefix, url: urlOf(model), verifiedAt: '' },
			baseUsd: 0,
			rates: [
				{ meter: 'image', unitUsd: this.#model(model).fileNanoUsd / 1e9 },
			],
		}
	}

	#priceOf(prepared: PreparedRequest) {
		const { files, fileNanoUsd } = this.#model(String(prepared.model))
		return files * fileNanoUsd
	}

	/** With a key to know it by, the same attempt gets its first answer again. */
	#replayOf(attemptId: string, prepared: PreparedRequest) {
		if (this.#o.recovery !== 'resubmit') return undefined
		const known = this.received.find((each) => each.attemptId === attemptId)
		if (known && known.body !== canonical(prepared))
			this.misuse.push('one attempt was sent as two different requests')
		return known
	}

	#receive(account: string, attemptId: string, prepared: PreparedRequest) {
		const name = String(prepared.model)
		const model = this.#model(name)
		const id = `${this.#o.prefix}_${this.received.length}`
		const listed = model.files * model.fileNanoUsd
		const received: Received = {
			id,
			account,
			attemptId,
			model: name,
			body: canonical(prepared),
			costNanoUsd: model.bill === 'reported' ? listed * 0.9 : listed,
			quotedNanoUsd:
				model.quote === 'none'
					? null
					: listed + (model.quote === 'ceiling' ? model.fileNanoUsd : 0),
			files: Array.from({ length: model.files }, (_, at) => `${id}-${at}`),
			fate: this.#o.fate(),
		}
		this.received.push(received)
		this.#o.onReceived?.(received)
		return received
	}

	#issueUrl(file: string, deliveryCount: number, received: Received): string {
		if (!this.#o.urlTtlMs) return urlOf(file)
		const token = ++this.#nextToken
		const url = urlOf(file, token)
		const ttl = this.#o.urlTtlMs(deliveryCount, received)
		this.#tokens.set(url, { file, expiresAt: this.#o.now() + ttl })
		return url
	}

	#deliver(
		received: Received,
		as: 'bytes' | 'url',
		deliveryCount = 1,
	): Delivered {
		const isReread = as === 'url' && deliveryCount > 1 && !!this.#o.urlTtlMs
		// On re-reads, reverse $output indices and alter non-address fields so
		// callers must match by field pointer and keep the first delivery frozen.
		const count = received.files.length
		const indices = received.files.map((_, at) =>
			isReread ? count - 1 - at : at,
		)
		const orderedFiles = isReread
			? [...received.files].reverse()
			: received.files
		return {
			data: {
				out: indices.map((index) => ({ $output: index })),
				...(isReread ? { signedAt: deliveryCount } : { seed: 1 }),
			},
			files: orderedFiles.map((name, at) => ({
				extra: { at: isReread ? 99 : at },
				...(as === 'url'
					? { url: this.#issueUrl(name, deliveryCount, received) }
					: { bytes: new TextEncoder().encode(name), contentType: 'x/y' }),
			})),
			...(this.#model(received.model).bill === 'reported'
				? {
						costNanoUsd: isReread
							? received.costNanoUsd + 123_456
							: received.costNanoUsd,
					}
				: {}),
		}
	}
}
