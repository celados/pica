import { defineHarnessConfig } from '@celados/harness'

export default defineHarnessConfig({
	typecheck: {
		programs: [
			{ project: 'tsconfig.json' },
			{ project: 'packages/live/tsconfig.json' },
		],
	},
})
