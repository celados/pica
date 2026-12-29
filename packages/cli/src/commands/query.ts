import { defineBase } from '@celados/argc'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

import { openFiles, openLedger } from '../bench.ts'
import { executeQuery } from '../catalog/db.ts'
import { CATALOG_VIEWS } from '../catalog/schema.ts'
import { VIEWS } from '../ledger/views.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

export default base.command(
	{
		description: `Read-only SQL (SQLite) over the shipped model catalog and past work on this machine. Catalog tables and ledger tables are each loaded only when named in the query; catalog results include \`snapshot_at\`.

${CATALOG_VIEWS}

${VIEWS}`,
		examples: [
			`# Image-to-video under $0.05 a request, newest first
pica query --sql - <<'SQL'
SELECT id, name, unit_price, unit, released_at
FROM models
WHERE task = 'image-to-video'
  AND unit IN ('video', 'videos', 'request', 'requests', 'generation', 'generations')
  AND unit_price <= 0.05
ORDER BY released_at DESC
LIMIT 20
SQL`,
			`# Which image models take a mask
pica query --sql - <<'SQL'
SELECT m.id, m.name, f.path, f.description
FROM models m
JOIN model_fields f ON f.model = m.id
WHERE m.makes LIKE '%image%'
  AND f.dir = 'params'
  AND f.is_file = 1
  AND f.path LIKE '%mask%'
ORDER BY m.popularity_rank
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
	(ctx) =>
		executeQuery(ctx.input.sql, {
			openLedgerAndFiles: () => ({
				ledger: openLedger(),
				files: openFiles(),
			}),
		}),
)
