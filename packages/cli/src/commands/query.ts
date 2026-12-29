import { defineBase, domainError } from '@celados/argc'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

import { openFiles, openLedger } from '../bench.ts'
import { openViews, VIEWS } from '../ledger/views.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

export default base.command(
	{
		description: `SQL (SQLite) over past work on this machine: jobs, attempts, files and what was spent. It reads a copy: the ledger is never changed.

${VIEWS}`,
		examples: [
			`pica query --sql - <<'SQL'\nSELECT id, model, prompt, cost_usd FROM jobs WHERE prompt LIKE '%cat%' ORDER BY created_at DESC LIMIT 20\nSQL`,
			`pica query "SELECT day, sum(usd) AS usd FROM spend GROUP BY day ORDER BY day DESC LIMIT 7"`,
			`pica query "SELECT f.path, j.prompt FROM files f JOIN job_files u USING (sha256) JOIN jobs j ON j.id = u.job WHERE u.role = 'output' LIMIT 20"`,
		],
		input: v.object({
			sql: v.pipe(
				v.string(),
				v.nonEmpty(),
				v.description("One statement; `--sql - <<'SQL'` for a long one."),
			),
		}),
		stdin: 'sql',
		positional: ['sql'],
	},
	({ input }) => {
		const db = openViews(openLedger(), openFiles())
		try {
			return { rows: db.query(input.sql).all() }
		} catch (error) {
			throw domainError(
				'SQL_ERROR',
				error instanceof Error ? error.message : String(error),
				{ hint: 'The tables and columns: pica query --help' },
			)
		} finally {
			db.close()
		}
	},
)
