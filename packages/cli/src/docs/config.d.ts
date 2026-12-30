/**
 * @file `pica.config.ts`, found from the current folder upward, over the shared
 * `~/.pica/pica.config.ts` of this machine (a team links it to one file). What
 * the project's file leaves out comes from the shared one: a field replaces the
 * whole field, a budget limit only that limit. Run `pica config.init` to create
 * one and `pica config.check` to see which files apply and verify them.
 * Optional: with `FAL_KEY` in the environment the defaults below apply.
 */

/** A fal account, with your own key. */
export declare function fal(account: {
	/** `env:NAME`, `file:<path>`, `latch://…`, or the key itself. */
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
	/** `env:NAME`, `file:<path>`, `latch://…`, or the key itself. */
	accessKeyId: string
	/** `env:NAME`, `file:<path>`, `latch://…`, or the key itself. */
	secretAccessKey: string
	/** Optional key prefix inside the bucket. */
	prefix?: string
}): StorageConfig

type Provider = { kind: string; account: string }
type StorageConfig = { kind: 'r2'; accountId: string; bucket: string }

/**
 * The default export of `pica.config.ts`:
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
 * 		accessKeyId: 'env:PICA_R2_KEY_ID',
 * 		secretAccessKey: 'env:PICA_R2_SECRET',
 * 		prefix: 'pica',
 * 	}),
 * 	budget: { perRunUsd: 2, perDayUsd: 10 },
 * })
 * ```
 *
 * A key may also be the value itself, for example from a file Git ignores:
 * `import { k } from './.secret.ts'`. Pica never prints it.
 * Add your own vendor extension: `pica @doc.peek extension.md`.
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
export declare function definePica(config: {
	/**
	 * The model id's prefix picks the vendor. Several accounts of one vendor are
	 * asked in this order: the next one gets a request only when the one before
	 * certainly did not take it (no balance, a refused key, busy). What any of
	 * them made is reused by all. What is left on each:
	 * `pica query --sql "SELECT * FROM accounts"`.
	 */
	providers?: Provider[]
	/**
	 * Where `job.pull()` writes, from the project's config, or from the current
	 * folder when only the shared one applies. Default `./pica-files`.
	 */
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
