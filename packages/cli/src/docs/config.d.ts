/**
 * @file `pica.config.ts`, found from the current folder upward. Optional: with
 * `FAL_KEY` in the environment the defaults below apply.
 *
 * ```ts
 * import { definePica, fal } from '@celados/pica/config'
 *
 * export default definePica({
 * 	providers: [fal({ apiKey: 'env:FAL_KEY' })],
 * 	outDir: './public/generated',
 * 	budget: { perRunUsd: 2, perDayUsd: 10 },
 * })
 * ```
 */

/** A fal account, with your own key. */
export declare function fal(account: {
	/** A reference, never the key: `env:NAME`, `file:<path>` or `latch://…`. */
	apiKey: string
	/**
	 * Names the account in the ledger, `main` by default. A job is only read back
	 * with the account that sent it, so keep the name when the key changes.
	 */
	account?: string
}): Provider

type Provider = { kind: 'fal'; account: string; apiKey: string }

export declare function definePica(config: {
	/**
	 * The model id's prefix picks the vendor. Several accounts of one vendor are
	 * asked in this order: the next one gets a request only when the one before
	 * certainly did not take it (no balance, a refused key, busy). What any of
	 * them made is reused by all.
	 */
	providers: Provider[]
	/** Where `job.pull()` writes, from this file's folder. Default `./pica-files`. */
	outDir?: string
	/** Checked against the quote before each request is sent. */
	budget?: {
		/** One command. Default 5. */
		perRunUsd?: number
		/** All of today on this machine, given up attempts included. Default 20. */
		perDayUsd?: number
		/** Models to run although their price cannot be told: `fal:…`. */
		allowUnpriced?: string[]
	}
}): unknown
