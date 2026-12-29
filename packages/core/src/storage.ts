/**
 * Where result and input bytes live, by content hash. Knows no task, name or
 * size limit: those facts are the ledger's. Writing the same hash twice is a
 * no-op.
 */
export type Storage = {
	/** What the bytes are shared by, recorded on every task: `fs:<dir>`, `r2:<bucket>/<prefix>`. */
	id: string
	has(sha256: string): Promise<boolean>
	put(
		sha256: string,
		body: ReadableStream<Uint8Array>,
		meta: { contentType: string; size: number },
	): Promise<void>
	/** Null when the bytes are gone. */
	get(sha256: string): Promise<ReadableStream<Uint8Array> | null>
	/** A URL a provider can read; without one the provider stages the bytes itself. */
	url:
		| {
				kind: 'signed'
				sign(sha256: string, ttlSeconds: number): Promise<string>
		  }
		| { kind: 'none'; reason: string }
}
