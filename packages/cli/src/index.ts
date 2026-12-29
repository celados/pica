import { defineArgc } from '@celados/argc'
import { createRepl } from '@celados/argc-repl'

import packageJson from '../package.json' with { type: 'json' }

// The whole CLI in one declaration; commands load lazily.
export default defineArgc({
	name: 'pica',
	version: packageJson.version,
	description: 'Generate images, video and audio from code an agent writes',
	summary: `0. New project: \`pica config.init\` then \`pica config.check\` (optional with \`FAL_KEY\` in env).
1. Find a model: \`pica query "SELECT id, name, unit_price, unit FROM models WHERE task = 'text-to-image' ORDER BY popularity_rank LIMIT 10"\` (schema: \`pica query --help\`).
2. See its live parameters: \`pica peek <id>\` (\`fal:<endpoint>\`, \`hf:<model>\`).
3. Write a script and see what it would reuse and cost: \`pica plan <file.js>\`.
4. Run it: \`pica repl <file.js>\`.

\`\`\`js
const hero = await generate('fal:fal-ai/flux/schnell', { prompt: 'a red bicycle' })
await hero.pull('./public/hero')
hero
\`\`\`

The same request is never paid for twice. Run the same file again until it finishes: what is done is reused, what is running is picked up. Do not rewrite the prompt on the way, that is another job.

Read \`guide.md\` before your first script, \`pica.d.ts\` for \`generate\` / \`file\` / \`job\`, \`config.d.ts\` for pica.config.ts.`,
	docs: ['./docs/*.md', './docs/*.d.ts'],
	commands: {
		peek: () => import('./commands/peek.ts'),
		plan: () => import('./commands/plan.ts'),
		repl: createRepl({
			guestDescription:
				'Run a script with generate(model, params), file(from) and job(id). From a file: `pica repl <file.js>`.',
			host: () => import('./repl/host.ts'),
			modules: {},
		}),
		job: () => import('./commands/job.ts'),
		query: () => import('./commands/query.ts'),
		config: () => import('./commands/config.ts'),
	},
})
