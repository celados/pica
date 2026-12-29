import type { MediaMeta, Outcome, Quote, RateCard } from './pricing.ts'

/**
 * Who runs a request and who is paid for it. `fal(your key)` calls fal
 * directly; Pica Cloud is one more provider behind the same type. Everything a
 * provider needs to know is here, so no caller asks which one it holds.
 */
export type Provider = {
	/**
	 * The account, not just the vendor (`fal:main`), without a secret. An attempt
	 * is only ever read back through the provider it was sent with.
	 */
	id: string
	supports(model: string): boolean
	/** Makes local bytes readable by the provider: its own temporary upload. */
	stage(media: MediaBytes, signal: AbortSignal): Promise<string>
	/**
	 * The exact request `submit` will send, and its price. Costs nothing. The
	 * caller stores it before sending: a lost answer is matched against it, and a
	 * later CLI may map the same input differently.
	 */
	prepare(request: ProviderRequest, signal: AbortSignal): Promise<Prepared>
	/**
	 * Sends at most once; a lost answer is `unknown`, never retried here.
	 * `attemptId` is the idempotency key for a provider that takes one: the same
	 * id replays its first answer, a failure included.
	 */
	submit(
		prepared: PreparedRequest,
		attemptId: string,
		signal: AbortSignal,
	): Promise<Submitted>
	poll(
		prepared: PreparedRequest,
		ticket: Ticket,
		signal: AbortSignal,
	): Promise<Polled>
	/** How an `unknown` submit is settled. */
	recover: Recovery
}

export type MediaBytes = {
	sha256: string
	contentType: string
	size: number
	open(): Promise<ReadableStream<Uint8Array>>
}

export type ProviderRequest = {
	model: string
	/** The model's valid input, its media as `media://<sha256>`. */
	input: Record<string, unknown>
	/** Every media the input names, by hash. */
	media: Record<string, MediaMeta & { url: string }>
}

/** Plain JSON only its provider reads, versioned by it, and stored as is. */
export type PreparedRequest = Record<string, unknown>

export type Prepared = {
	request: PreparedRequest
	quote: Quote
	/** Frozen on the attempt: what its cost is measured by. */
	rateCard: RateCard
}

/** What the provider answered with, opaque to the caller and stored as JSON. */
export type Ticket = Record<string, string>

export type Submitted =
	| { kind: 'accepted'; ticket: Ticket }
	/**
	 * Certainly not accepted, so not charged. `rejected`: the request is at
	 * fault, sending it again fails the same way. `busy`: safe to send again.
	 * `account`: the key or the balance; nothing works until a person acts.
	 */
	| { kind: 'rejected' | 'busy' | 'account'; message: string }
	/** The request may or may not have arrived. */
	| { kind: 'unknown'; reason: string }

export type Polled =
	| { kind: 'waiting' }
	/** The provider ended the request without a result; it may have charged. */
	| { kind: 'failed'; message: string }
	/** The read failed, a refused key included: ask again with the same ticket. */
	| { kind: 'no_answer'; reason: string }
	/** `draft`: the model's result with its media as the provider's https URLs. */
	| {
			kind: 'done'
			draft: unknown
			providerUsage: Outcome['providerUsage']
	  }

export type Recovery =
	/** Submitting the same attempt id again is safe. */
	| { kind: 'resubmit' }
	/** The provider can list what it received. */
	| {
			kind: 'lookup'
			/**
			 * Every listed request equal to this one, oldest first. Equal requests are
			 * interchangeable, so the caller takes the first no attempt has claimed.
			 * An empty list never proves the request was not received.
			 */
			lookup(
				prepared: PreparedRequest,
				sentAt: Date,
				signal: AbortSignal,
			): Promise<Ticket[]>
	  }
