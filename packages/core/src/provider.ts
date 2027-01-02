import type { MediaMeta, Outcome, Quote, RateCard } from './pricing.ts'

/**
 * Who runs a request and who is paid for it: `fal(your key)` calls fal
 * directly, Pica Cloud is one more provider behind the same type. A provider is
 * the whole adapter for its vendor. How bytes reach it, whether it answers at
 * once or later, and which parts of a result are files are settled inside, so
 * no caller asks which provider it holds.
 */
export type Provider = {
	/**
	 * The account, not just the vendor (`fal:main`), without a secret. An attempt
	 * is only ever read back through the provider it was sent with.
	 */
	id: string
	/** What a model id starts with: `fal` in `fal:bytedance/seedance-2.5`. */
	prefix: string
	/** The request and its price, from facts alone: uploads nothing, costs nothing. */
	prepare(request: ProviderRequest, signal: AbortSignal): Promise<Prepared>
	/**
	 * What a delivery cost in nano-USD, on the card it was quoted with. Null when
	 * it cannot be told: the quote then keeps counting. Not asked when the
	 * provider said so itself (`Delivered.costNanoUsd`).
	 */
	measure(
		price: NonNullable<Prepared['price']>,
		request: ProviderRequest,
		outcome: Outcome,
	): number | null
	/**
	 * Gets the files to the vendor, passes the gate, and sends once. Whatever
	 * goes wrong before the gate cost nothing; after it, no clear answer is
	 * `unknown`. Never sends twice.
	 */
	submit(prepared: PreparedRequest, turn: SubmitTurn): Promise<Submitted>
	poll(wire: Wire, ticket: Ticket, signal: AbortSignal): Promise<Polled>
	/** How an `unknown` submit is settled. */
	recover: Recovery
	/** What the account has left, by a free read. */
	balance(signal: AbortSignal): Promise<Balance>
}

export type Balance =
	/** Prepaid dollars or credits, whichever the vendor counts in. */
	| {
			kind: 'ok'
			usd: number | null
			credits: number | null
			plan: string | null
	  }
	/** Refused or signed out: nothing works until a person acts. */
	| { kind: 'account'; message: string }
	/** The read failed, which says nothing of the account. */
	| { kind: 'no_answer'; reason: string }

export type ProviderRequest = {
	/** Without the prefix. */
	model: string
	/**
	 * Which draw of the same input. A vendor ignores it; a provider that shares
	 * results between machines needs it to work out the job's identity.
	 */
	take: number
	/** The caller's input as written, each file as `{ $file: <sha256> }`. */
	input: Record<string, unknown>
	/** What is known of every file the input names, by hash. */
	files: Record<string, FileFacts>
	/** Native input JSON Schema from the catalog (e.g. for default values in quotes). */
	inputSchema?: Record<string, unknown>
	/** Native output JSON Schema from the catalog. */
	outputSchema?: Record<string, unknown>
	/** The catalog's unit price, at most a day old, for when the live one cannot be read. */
	listPrice?: { unitPrice: number; unit: string }
	/** Vendor category / output type from the catalog (e.g. Higgsfield `'image' | 'video' | 'audio' | '3d'`). */
	category?: string | null
}

export type FileFacts = MediaMeta & {
	sha256: string
	contentType: string
	size: number
}

/** A file on its way to the vendor. */
export type InputFile = FileFacts & {
	open(): Promise<ReadableStream<Uint8Array>>
	/** A URL the vendor can read, when the storage can sign one. */
	sign?: (ttlSeconds: number) => Promise<string>
}

/** Plain JSON only its provider reads. */
export type PreparedRequest = Record<string, unknown>

export type Prepared = {
	request: PreparedRequest
	/** Null when the price cannot be told: the caller must have allowed it. */
	price: { quote: Quote; rateCard: RateCard } | null
	/** Why there is no price, in the vendor's words: it may be the request. */
	unpriced?: string
}

export type SubmitTurn = {
	/**
	 * The idempotency key for a provider that takes one: the same id replays its
	 * first answer, a failure included.
	 */
	attemptId: string
	files: Record<string, InputFile>
	/**
	 * The gate. Call it once, with nothing awaited between it and the paid
	 * request. It stores what is about to be sent and throws when this attempt
	 * may no longer send: dismissed, taken over, or its turn ended.
	 */
	send(wire: Wire): void
	/** Aborts the work before the gate; a request already sent is not cut short. */
	signal: AbortSignal
}

/**
 * What was really sent, as its provider needs it to read the result and to
 * recognize the request in a list. Stored as JSON: no secret and no file bytes.
 */
export type Wire = Record<string, unknown>

/**
 * What the provider answered with, stored as JSON and opaque but for `id`: the
 * provider's own request id, which at most one attempt may claim.
 */
export type Ticket = { id: string } & Record<string, string>

export type Submitted =
	| { kind: 'accepted'; ticket: Ticket }
	/** Answered at once: a synchronous vendor, or a result the cloud already had. */
	| ({ kind: 'done' } & Delivered)
	/**
	 * Certainly not accepted, so not charged. `rejected`: the request is at
	 * fault, sending it again fails the same way. `busy`: safe to send again.
	 * `account`: the key or the balance; nothing works until a person acts.
	 */
	| { kind: 'rejected' | 'busy'; message: string }
	/** `scope: 'request'`: it has too little left for this one, not for others. */
	| { kind: 'account'; message: string; scope?: 'request' }
	/** The request may or may not have arrived. */
	| { kind: 'unknown'; reason: string }

export type Polled =
	| { kind: 'waiting' }
	/** The provider ended the request without a result; it may have charged. */
	| { kind: 'failed'; message: string }
	/**
	 * The read failed, a refused key or a state it does not know included: ask
	 * again with the same ticket.
	 */
	| { kind: 'no_answer'; reason: string }
	| ({ kind: 'done' } & Delivered)

export type Delivered = {
	/** The vendor's result, each file replaced by `{ $output: <index in files> }`. */
	data: unknown
	files: OutputFile[]
	providerUsage?: Outcome['providerUsage']
	/** What it really cost, when the provider says so; else it is measured. */
	costNanoUsd?: number
}

export type OutputFile = {
	/** As the vendor named it; the bytes have the last word. */
	contentType?: string
	/** What else the vendor said of the file, kept on it. */
	extra?: Record<string, unknown>
} & ({ url: string } | { bytes: Uint8Array })

export type Recovery =
	/** Submitting the same attempt id again is safe. */
	| { kind: 'resubmit' }
	/** Neither: a request whose answer was lost needs a person to look. */
	| { kind: 'none' }
	/**
	 * The provider can list what it received. Every submit must then answer with
	 * a ticket, never `done`: a listed request without a holder is anybody's.
	 */
	| {
			kind: 'lookup'
			/**
			 * Every listed request equal to this one that has not failed, oldest
			 * first. Equal requests deliver interchangeable results, so the caller
			 * takes the first no attempt has claimed; a failure is not
			 * interchangeable. An empty list never proves the request was not received.
			 */
			lookup(wire: Wire, sentAt: Date, signal: AbortSignal): Promise<Ticket[]>
	  }
