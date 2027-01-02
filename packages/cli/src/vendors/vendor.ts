import type { CatalogModel } from '@celados/pica-core/catalog'
import type { Provider } from '@celados/pica-core/provider'

import type { SelfCheckReport } from '../extension/self-check.ts'

type CatalogSource = {
	readonly label?: string
	readonly quotable: boolean
	readonly baseUrl: string
	parse(
		raw: unknown,
		report?: (message: string) => void,
	): readonly CatalogModel[]
} & (
	| { kind: 'file'; file: string }
	| { kind: 'url'; url: string; ttlMs?: number }
	| {
			kind: 'collect'
			entries(
				raw: unknown,
				report: (message: string) => void,
			): readonly { id: string }[]
			key: string
			ttlMs?: number
			collect(account: VendorAccount, signal: AbortSignal): Promise<unknown>
	  }
)

/** Common prefix + account name shared by every vendor's config account. */
export type VendorAccount = {
	readonly kind: string
	readonly account: string
}

/** Result of one free account readiness check (`pica config.check`). */
export type VendorCheckEntry =
	| { id: string; status: 'ok' }
	| { id: string; status: 'error'; reason: string; action: string }

/**
 * Whether a vendor's credentials can be confirmed without calling the vendor
 * over the network before a job is recorded.
 */
type OfflineCredentials =
	| { kind: 'none' }
	| {
			kind: 'check'
			confirm(
				accounts: readonly VendorAccount[],
			): Promise<{ ok: true } | { ok: false; message: string; hint: string }>
	  }

type UnpricedContext = {
	accounts: readonly VendorAccount[]
	/** Model id without the `<prefix>:` prefix. */
	model: string
	listPrice: { unitPrice: number; unit: string } | null
	inputSchema: Record<string, unknown>
}

/**
 * Why there is no price. `unread`: nobody could be asked (a missing key), so
 * `budget.allowUnpriced` would not let the request through either.
 */
export type Unpriced = { reason: string; unread?: boolean }

/**
 * CLI-side knowledge about one provider vendor (fal, Higgsfield, or a future
 * runtime extension). Stays in `packages/cli` — `packages/core` knows neither
 * configs nor keys.
 */
export type Vendor = {
	/** Model and account prefix: `fal` in `fal:acme/draw`, `hf` in `hf:draw`. */
	readonly prefix: string
	/** Models this vendor brings along itself (none for catalog-backed vendors today). */
	readonly models: readonly CatalogModel[]
	readonly catalog?: CatalogSource | { kind: 'published' }
	/** Turns one configured account of this vendor into a core `Provider`. */
	provider(account: VendorAccount): Provider
	/** Free readiness check used by `pica config.check`. */
	check(account: VendorAccount, signal: AbortSignal): Promise<VendorCheckEntry>
	/** Whether credentials can be confirmed without calling the vendor. */
	readonly offlineCredentials: OfflineCredentials
	/** Explains why a request could not be quoted in `pica plan`. */
	explainUnpriced(context: UnpricedContext): Promise<Unpriced>
	/** Dollars per credit for this account, or null when the vendor is not credit-priced. */
	usdPerCredit(account: VendorAccount): number | null
	/** Whether a bare model id (after `<prefix>:`) has a valid shape for this vendor. */
	isModelId(bareId: string): boolean
	/** Default single-call USD cost when indexing a catalog snapshot, or null. */
	defaultCallUsd(
		model: CatalogModel,
		usdPerCredit: number | null,
	): number | null
	/**
	 * Authoritative quotability for a catalog model (overrides stale snapshot
	 * flags so `models.quotable`, `spec()`, and `pica plan` share one truth).
	 */
	isQuotable?(model: CatalogModel): boolean
	/** Offline self-check against the extension's own `samples`, when supported. */
	selfCheck?(): Promise<SelfCheckReport>
}

export function vendorOf(
	vendors: readonly Vendor[],
	prefix: string,
): Vendor | undefined {
	return vendors.find((each) => each.prefix === prefix)
}

export function requireVendor(
	vendors: readonly Vendor[],
	prefix: string,
): Vendor {
	const found = vendorOf(vendors, prefix)
	if (!found) throw new Error(`Unknown provider vendor "${prefix}".`)
	return found
}

/** First configured credit-to-USD rate for each credit-priced vendor prefix. */
export function usdPerCreditByVendor(
	accounts: readonly VendorAccount[],
	vendors: readonly Vendor[],
): Map<string, number> {
	const rates = new Map<string, number>()
	for (const account of accounts) {
		if (rates.has(account.kind)) continue
		const rate = vendorOf(vendors, account.kind)?.usdPerCredit(account) ?? null
		if (rate !== null) rates.set(account.kind, rate)
	}
	return rates
}
