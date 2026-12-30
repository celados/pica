import { defineBase } from '@celados/argc'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

import { ACCOUNTS, insertAccounts, readAccounts } from '../accounts.ts'
import { openFiles, openLedger, readConfig } from '../bench.ts'
import { executeQuery } from '../catalog/db.ts'
import { CATALOG_VIEWS } from '../catalog/schema.ts'
import { VIEWS } from '../ledger/views.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

export default base.command(
	{
		description: `Read-only SQL (SQLite) over the model catalog, past work on this machine, and the configured accounts. Catalog tables (and \`spec(id)\`) download on first use and refresh in the background when over an hour old; ledger-only queries never open the catalog or touch the network. Catalog results include \`snapshot_at\`.

${CATALOG_VIEWS}

${VIEWS}

${ACCOUNTS}`,
		examples: [
			`# Find models and show their TypeScript declarations in one command
pica query --sql - <<'SQL'
SELECT id, spec(id) AS decl
FROM models
WHERE task = 'image-to-video' AND quotable = 1
ORDER BY popularity_rank
LIMIT 3
SQL`,
			`# Compare quotable image-to-video models across fal (USD) and hf (default credits)
pica query --sql - <<'SQL'
SELECT id, provider, name, unit_price, unit, default_credits
FROM models
WHERE takes LIKE '%image%' AND makes LIKE '%video%' AND quotable = 1
  AND ((provider = 'fal' AND unit IN ('video', 'videos', 'request', 'requests', 'generation', 'generations') AND unit_price <= 0.05)
    OR (provider = 'hf' AND default_credits <= 15))
ORDER BY provider, unit_price, default_credits
LIMIT 20
SQL`,
			`# Models that edit an image by instruction (task image-to-image alone also holds filters and upscalers)
pica query "SELECT id, name, unit_price, unit FROM models WHERE takes LIKE '%image%' AND takes LIKE '%text%' AND makes LIKE '%image%' AND quotable = 1 ORDER BY popularity_rank LIMIT 10"`,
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
SELECT m.id, m.name, m.task, m.unit_price, m.unit
FROM models_fts f
JOIN models m ON m.id = f.id
WHERE models_fts MATCH '"transparent background"'
ORDER BY f.rank
LIMIT 15
SQL`,
			`# Full-text search over past prompts on this machine
pica query "SELECT j.id, j.model, j.prompt, j.cost_usd FROM jobs_fts f JOIN jobs j ON j.id = f.id WHERE jobs_fts MATCH 'boat' ORDER BY f.rank LIMIT 20"`,
			`# Accounts: what is left, and what each spent today
pica query "SELECT a.id, a.plan, a.balance_usd, a.credits, a.state, sum(s.usd) AS today_usd FROM accounts a LEFT JOIN spend s ON s.provider = a.id AND s.day = date('now', 'localtime') GROUP BY a.id ORDER BY a.provider, a.priority"`,
			`# Daily spend by model
pica query "SELECT day, model, sum(usd) AS usd FROM spend GROUP BY day, model ORDER BY day DESC LIMIT 10"`,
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
		positional: ['sql'],
	},
	async (ctx) =>
		await executeQuery(ctx.input.sql, {
			openLedgerAndFiles: () => ({
				ledger: openLedger(),
				files: openFiles(),
			}),
			addAccounts: async (db) => {
				const { config } = await readConfig(process.cwd())
				insertAccounts(db, await readAccounts(config))
			},
		}),
)
