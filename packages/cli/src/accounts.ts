import type { Database } from 'bun:sqlite'

import type { PicaConfig } from './config/define.ts'

import { providersOf } from './bench.ts'
import { mask } from './secrets.ts'
import { ACCOUNTS_TABLE_SQL } from './tables.ts'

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
	db.run(ACCOUNTS_TABLE_SQL)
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
