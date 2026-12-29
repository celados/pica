import type { Outcome } from './pricing.ts'

/**
 * Who runs a request and who is paid for it. `fal(your key)` calls fal
 * directly; Pica Cloud is one more provider behind the same type. Everything a
 * provider needs to know is here, so no caller asks which one it holds.
 */
export type Provider = {
	/** Stable name, recorded on every task (`fal`, `pica-cloud`). */
	id: string
	supports(model: string): boolean
	/** Makes local bytes readable by the provider: its own temporary upload. */
	stage(media: MediaBytes, signal: AbortSignal): Promise<string>
	/** Sends the request at most once; a lost answer is `unknown`, never retried here. */
	submit(request: ProviderRequest, signal: AbortSignal): Promise<Submitted>
	poll(ticket: Ticket, signal: AbortSignal): Promise<Polled>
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
	/** The task identity: a provider that takes an idempotency key uses it. */
	identity: string
	model: string
	/** The model's input, its media already turned into URLs. */
	input: Record<string, unknown>
}

/** What the provider answered with, opaque to the caller and stored as JSON. */
export type Ticket = Record<string, string>

export type Failure = {
	/**
	 * `refused`: the request itself is at fault, so sending it again fails the
	 * same way. `transient`: the provider's trouble. `account`: the key or the
	 * balance; nothing works until a person acts.
	 */
	kind: 'refused' | 'transient' | 'account'
	message: string
}

export type Submitted =
	| { kind: 'accepted'; ticket: Ticket }
	| { kind: 'failed'; failure: Failure }
	/** The request may or may not have arrived. */
	| { kind: 'unknown'; reason: string }

export type Polled =
	| { kind: 'waiting' }
	| { kind: 'failed'; failure: Failure }
	/** The read failed: ask again later. */
	| { kind: 'no_answer'; reason: string }
	/** `draft`: the model's result with its media as the provider's https URLs. */
	| {
			kind: 'done'
			draft: unknown
			providerUsage: Outcome['providerUsage']
	  }

export type Recovery =
	/** Submitting the same identity again is safe. */
	| { kind: 'resubmit' }
	/** The provider can list what it received. */
	| {
			kind: 'lookup'
			lookup(
				request: ProviderRequest,
				sentAt: Date,
				signal: AbortSignal,
			): Promise<
				| { kind: 'found'; ticket: Ticket }
				| { kind: 'absent' }
				| { kind: 'inconclusive'; reason: string }
			>
	  }
