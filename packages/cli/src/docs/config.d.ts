/**
 * @file `pica.config.ts`, found from the current folder upward. Run
 * `pica config.init` to create one and `pica config.check` to verify it.
 * Optional: with `FAL_KEY` in the environment the defaults below apply.
 *
 * ```ts
 * import { definePica, fal, r2 } from '@celados/pica/config'
 *
 * export default definePica({
 * 	providers: [fal({ apiKey: 'env:FAL_KEY' })],
 * 	outDir: './public/generated',
 * 	storage: r2({
 * 		accountId: '<cloudflare-account-id>',
 * 		bucket: '<bucket>',
 * 		accessKeyId: 'env:R2_ACCESS_KEY_ID',
 * 		secretAccessKey: 'env:R2_SECRET_ACCESS_KEY',
 * 		prefix: 'pica',
 * 	}),
 * 	budget: { perRunUsd: 2, perDayUsd: 10 },
 * })
 * ```
 *
 * With Higgsfield, two accounts of it here:
 *
 * ```ts
 * providers: [
 * 	fal({ apiKey: 'env:FAL_KEY' }),
 * 	higgsfield({ account: 'work', usdPerCredit: 0.05 }),
 * 	higgsfield({ account: 'spare', usdPerCredit: 0.05 }),
 * ]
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

/**
 * A Higgsfield account, for `hf:<model>`. There is no key: requests go through
 * `mcpx`, which holds the sign-in (`mcpx account.list "{ server: 'higgsfield' }"`).
 */
export declare function higgsfield(account: {
	/** The name `mcpx` gives it. */
	account: string
	/**
	 * What one credit costs you: the price of the plan divided by its credits.
	 * Budgets and `spend` count in dollars.
	 */
	usdPerCredit: number
}): Provider

/**
 * Cloudflare R2 as an optional second copy alongside local files. Written after
 * a result is safe locally (never fails a paid result if R2 is down; caught up
 * later), restored before `BYTES_LOST`, and signed for vendors to read without
 * an upload.
 */
export declare function r2(storage: {
	accountId: string
	bucket: string
	/** A reference, never the key: `env:NAME`, `file:<path>` or `latch://…`. */
	accessKeyId: string
	/** A reference, never the key: `env:NAME`, `file:<path>` or `latch://…`. */
	secretAccessKey: string
	/** Optional key prefix inside the bucket. */
	prefix?: string
}): StorageConfig

type Provider = { kind: 'fal' | 'hf'; account: string }
type StorageConfig = { kind: 'r2'; accountId: string; bucket: string }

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
	/** Optional remote copy (`r2(...)`); the local copy always exists. */
	storage?: StorageConfig
	/** Checked against the quote before each request is sent. */
	budget?: {
		/** One command. Default 5. */
		perRunUsd?: number
		/** All of today on this machine, given up attempts included. Default 20. */
		perDayUsd?: number
		/** Models to run although their price cannot be told, by full id. */
		allowUnpriced?: string[]
	}
}): unknown
