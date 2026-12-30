import type { Database } from 'bun:sqlite'

import type { PicaConfig } from './config/define.ts'

import { providersOf } from './bench.ts'
import { mask } from './secrets.ts'

/** The configured accounts as `pica query` shows them, and what its help prints. */
export const ACCOUNTS = `-- Accounts in pica.config.ts, their balances read from the vendors at query time (free; only when named)
CREATE TABLE accounts (
	id TEXT, -- 'fal:<account>' | 'hf:<account>'; joins attempts.provider and spend.provider
	provider TEXT, -- 'fal' | 'hf'; joins models.provider
	account TEXT, -- its name in pica.config.ts
	priority INTEGER, -- 1 is asked first of its provider, the next one when it certainly cannot take a request
	plan TEXT,
	balance_usd REAL, -- prepaid dollars left (fal), else null
	credits REAL, -- credits left (hf), else null
	usd_per_credit REAL,
	state TEXT, -- ready | refused (a person must act) | no_answer
	trouble TEXT -- why it is not ready
);`

const READ_TIMEOUT_MS = 20_000

type AccountRow = {
	id: string
	provider: string
	account: string
	priority: number
	plan: string | null
	balance_usd: number | null
	credits: number | null
	usd_per_credit: number | null
	state: 'ready' | 'refused' | 'no_answer'
	trouble: string | null
}

/** Asks every account at once. One that cannot answer is a row that says why. */
export async function readAccounts(config: PicaConfig): Promise<AccountRow[]> {
	const signal = AbortSignal.timeout(READ_TIMEOUT_MS)
	const seen = new Map<string, number>()
	const providers = providersOf(config)
	return await Promise.all(
		config.providers.map(async (each, index): Promise<AccountRow> => {
			const provider = providers[index]!
			const priority = (seen.get(each.kind) ?? 0) + 1
			seen.set(each.kind, priority)
			const left = await provider.balance(signal)
			const ok = left.kind === 'ok' ? left : null
			return {
				id: provider.id,
				provider: each.kind,
				account: each.account,
				priority,
				plan: ok?.plan ?? null,
				balance_usd: ok?.usd ?? null,
				credits: ok?.credits ?? null,
				usd_per_credit: each.kind === 'hf' ? each.usdPerCredit : null,
				state:
					left.kind === 'ok'
						? 'ready'
						: left.kind === 'account'
							? 'refused'
							: 'no_answer',
				trouble:
					left.kind === 'ok'
						? null
						: mask(left.kind === 'account' ? left.message : left.reason),
			}
		}),
	)
}

export function insertAccounts(
	db: Database,
	rows: readonly AccountRow[],
): void {
	db.run(ACCOUNTS)
	const insert = db.query(
		'INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
	)
	for (const row of rows)
		insert.run(
			row.id,
			row.provider,
			row.account,
			row.priority,
			row.plan,
			row.balance_usd,
			row.credits,
			row.usd_per_credit,
			row.state,
			row.trouble,
		)
}
