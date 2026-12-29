/**
 * Where result and input bytes live, by content hash. Knows no task, name or
 * size limit: those facts are the ledger's. Writing the same hash twice is a
 * no-op.
 */
export type Storage = {
	/**
	 * What the bytes are shared by, recorded on every task, one spelling per
	 * place: `fs:<real path>`, `r2:<account>/<bucket>/<prefix>`.
	 */
	id: string
	/** True only for complete bytes: a write cut short is never visible. */
	has(sha256: string): Promise<boolean>
	/** Atomic, refuses bytes that do not match the hash, safe to run twice at once. */
	put(
		sha256: string,
		body: ReadableStream<Uint8Array>,
		meta: { contentType: string; size: number },
		signal: AbortSignal,
	): Promise<void>
	/** Null when the bytes are gone. */
	get(
		sha256: string,
		signal: AbortSignal,
	): Promise<ReadableStream<Uint8Array> | null>
	/** A URL a provider can read; without one the provider stages the bytes itself. */
	url:
		| {
				kind: 'signed'
				sign(sha256: string, ttlSeconds: number): Promise<string>
		  }
		| { kind: 'none'; reason: string }
}
