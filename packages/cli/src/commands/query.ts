import { defineBase } from '@celados/argc'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

import { insertAccounts, readAccounts } from '../accounts.ts'
import { openFiles, openLedger, readConfig } from '../bench.ts'
import { executeQuery, MAX_SPEC_DECLARATIONS } from '../catalog/db.ts'
import { insertConfig } from '../config/table.ts'
import {
	ACCOUNTS_TABLE_SQL,
	CATALOG_TABLES_SQL,
	CONFIG_TABLE_SQL,
	REVIEWS_TABLE_SQL,
	LEDGER_TABLES_SQL,
} from '../tables.ts'
import { BUILTIN_VENDORS } from '../vendors/builtins.ts'
import { usdPerCreditByVendor } from '../vendors/vendor.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

export default base.command(
	{
		description: `Read-only SQL (SQLite) over everything there is to know: models, past work, spending and reviews on this machine, accounts and config. Free; only the tables a query names are loaded.

A model's parameters and response are a function: \`spec(id)\` returns them as TypeScript, anywhere in a query, at most ${MAX_SPEC_DECLARATIONS} models at a time. Ask it before writing \`generate()\`. The structure below can also be asked for, a table at a time: \`SELECT sql FROM sqlite_schema WHERE name = 'models'\`.

-- Models. The catalog downloads on first use and refreshes in the background when over an hour old; results carry its time as snapshot_at
${CATALOG_TABLES_SQL}

-- Past work on this machine, read from its ledger
${LEDGER_TABLES_SQL}

-- Accounts and config
${ACCOUNTS_TABLE_SQL}
${CONFIG_TABLE_SQL}

-- Feedback on plans and runs
${REVIEWS_TABLE_SQL}`,
		examples: [
			`# The parameters and response of a model you know, as TypeScript
pica query --sql "SELECT spec('fal:fal-ai/flux/schnell')"`,
			`# Find models and show their TypeScript declarations in one command
pica query --sql - <<'SQL'
SELECT id, spec(id) AS decl
FROM models
WHERE task = 'image-to-video' AND quotable = 1
ORDER BY popularity_rank
LIMIT 3
SQL`,
			`# The cheapest models for a task across fal and hf, by what one default call costs
pica query --sql - <<'SQL'
SELECT id, name, default_usd
FROM models
WHERE task = 'image-to-video' AND default_usd IS NOT NULL
ORDER BY default_usd
LIMIT 20
SQL`,
			`# Models that edit an image by instruction (task image-to-image alone also holds filters and upscalers)
pica query --sql "SELECT id, name, default_usd FROM models WHERE takes LIKE '%image%' AND takes LIKE '%text%' AND makes LIKE '%image%' AND quotable = 1 ORDER BY popularity_rank LIMIT 10"`,
			`# Image models that take a mask (fal file field or hf medias role)
pica query --sql - <<'SQL'
SELECT m.id, m.name, f.path, f.enum_values
FROM models m
JOIN model_fields f ON f.model = m.id
WHERE m.makes LIKE '%image%' AND f.dir = 'params'
  AND (f.path LIKE '%mask%' OR f.enum_values LIKE '%mask%')
ORDER BY m.provider, m.popularity_rank
LIMIT 20
SQL`,
			`# Full-text search over model names, descriptions, tags and vendor examples
pica query --sql - <<'SQL'
SELECT m.id, m.name, m.task, m.default_usd
FROM models_fts f
JOIN models m ON m.id = f.id
WHERE models_fts MATCH '"transparent background"'
ORDER BY f.rank
LIMIT 15
SQL`,
			`# Full-text search over past prompts on this machine
pica query --sql "SELECT j.id, j.model, j.prompt, j.cost_usd FROM jobs_fts f JOIN jobs j ON j.id = f.id WHERE jobs_fts MATCH 'boat' ORDER BY f.rank LIMIT 20"`,
			`# Accounts: what is left, and what each spent today
pica query --sql "SELECT a.id, a.plan, a.balance_usd, a.credits, a.state, sum(s.usd) AS today_usd FROM accounts a LEFT JOIN spend s ON s.provider = a.id AND s.day = date('now', 'localtime') GROUP BY a.id ORDER BY a.provider, a.priority"`,
			`# What applies in this folder, and which file says so
pica query --sql "SELECT * FROM config"`,
			`# Daily spend by model
pica query --sql "SELECT day, model, sum(usd) AS usd FROM spend GROUP BY day, model ORDER BY day DESC LIMIT 10"`,
		],
		input: v.object({
			sql: v.pipe(
				v.string(),
				v.nonEmpty(),
				v.description(
					"One read-only statement; `--sql - <<'SQL'` for a long one.",
				),
			),
		}),
		stdin: 'sql',
	},
	async (ctx) => {
		let loaded: Awaited<ReturnType<typeof readConfig>> | null = null
		let configError: unknown = null
		try {
			loaded = await readConfig(process.cwd())
		} catch (error) {
			configError = error
		}
		const vendors = loaded ? loaded.vendors : BUILTIN_VENDORS
		const requireLoaded = () => {
			if (loaded) return loaded
			throw configError
		}
		return await executeQuery(ctx.input.sql, {
			accounts: loaded?.config.providers,
			vendors,
			...(configError !== null
				? {
						catalogNotice:
							'pica.config.ts could not be loaded; results do not include extension models. Run `pica config.check` to see why.',
					}
				: {}),
			openLedgerAndFiles: () => ({
				ledger: openLedger(),
				files: openFiles(),
			}),
			addAccounts: async (db) => {
				const current = requireLoaded()
				insertAccounts(db, await readAccounts(current.config, current.vendors))
			},
			usdPerCredit: async () =>
				loaded
					? usdPerCreditByVendor(loaded.config.providers, loaded.vendors)
					: new Map(),
			addConfig: async (db) => {
				insertConfig(db, requireLoaded())
			},
		})
	},
)
