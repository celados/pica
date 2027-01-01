import type { Resolver } from '@celados/argc/ref'

import { defineArgc } from '@celados/argc'

import packageJson from '../package.json' with { type: 'json' }
import { nameTheInput } from './usage.ts'

/** `file:<path>` for `--code { ref: 'file:…' }` on `run` and `plan`. */
const fileRefs: Resolver = {
	scheme: 'file',
	syntax: 'file:<path>',
	read: async (refs, context) =>
		(await import('@celados/argc/ref')).file().read(refs, context),
}

// The whole CLI in one declaration; commands load lazily.
export default defineArgc({
	name: 'pica',
	version: packageJson.version,
	description: 'Generate images, video and audio from code an agent writes',
	summary: `\`pica query\` reads with SQL, free. \`pica run\` acts: it runs a script, and only that pays.

0. Is this machine set up? \`pica query --sql "SELECT * FROM accounts"\` shows each account and what is left on it. None ready: \`pica config.init\`.
1. Find a model: \`pica query --sql "SELECT id, name, default_usd FROM models WHERE task = 'text-to-image' ORDER BY popularity_rank LIMIT 10"\`.
2. Read its parameters and response as TypeScript: \`pica query --sql "SELECT spec('fal:fal-ai/flux/schnell')"\`.
3. Write a script and see what it would reuse and cost: \`pica plan --code - < hero.js\`.
4. Run it: \`pica run --code - < hero.js\`.

\`\`\`js
const hero = await generate('fal:fal-ai/flux/schnell', { prompt: 'a red bicycle' })
await hero.pull('./public/hero')
hero
\`\`\`

The same request is never paid for twice: run the same file again until it finishes. A rewritten prompt is another job. \`--review\` waits for a person's marks.

Tables: \`models\`, \`model_fields\`, \`examples\`, \`models_fts\` (what can be made); \`jobs\`, \`attempts\`, \`files\`, \`job_files\`, \`spend\`, \`jobs_fts\` (past work); \`reviews\`; \`accounts\`, \`config\`. Columns: \`pica query --help\`, or one table with \`SELECT sql FROM sqlite_schema WHERE name = 'jobs'\`.

Accounts, budget and folders are code: a project's \`pica.config.ts\` over the shared \`~/.pica/pica.config.ts\`. \`SELECT * FROM config\` says what applies here and which file says it; read or edit that file.

Read \`guide.md\` before your first script, \`pica.d.ts\` for \`generate\` / \`file\` / \`job\`, \`config.d.ts\` for pica.config.ts.`,
	onUsageError: nameTheInput,
	resolvers: [fileRefs],
	docs: ['./docs/*.md', './docs/*.d.ts'],
	commands: {
		live: () => import('./commands/live.ts'),
		query: () => import('./commands/query.ts'),
		catalog: () => import('./commands/catalog.ts'),
		plan: () => import('./commands/plan.ts'),
		run: () => import('./commands/run.ts'),
		job: () => import('./commands/job.ts'),
		config: () => import('./commands/config.ts'),
	},
})
