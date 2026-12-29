import { defineArgc } from '@celados/argc'

import packageJson from '../package.json' with { type: 'json' }

// The whole CLI in one declaration. `query`, `plan` and `repl` land with
// docs/proposals/2026-12-29-pica-standalone.md; commands load lazily.
export default defineArgc({
	name: 'pica',
	version: packageJson.version,
	description: 'Generate images, video and audio from code an agent writes',
	summary:
		'`pica peek fal:<endpoint>…` prints native params and response types for one or more fal models.',
	docs: ['./docs/*.md'],
	commands: {
		peek: () => import('./commands/peek.ts'),
	},
})
