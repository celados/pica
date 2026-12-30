import type { executeQuery } from '../src/catalog/db.ts'

type Options = Parameters<typeof executeQuery>[1]

const unasked = (what: string) => () => {
	throw new Error(`the query must not load the ${what}`)
}

/** Options for a query that may read the catalog given here and nothing else. */
export const catalogTestOptions = (catalog?: Options['catalog']): Options => ({
	openLedgerAndFiles: unasked('ledger'),
	addAccounts: unasked('accounts'),
	addConfig: unasked('config'),
	catalog: catalog ?? {
		fetch: unasked('catalog'),
		cacheDir: '/nonexistent/pica-structure',
	},
})
