import { argc } from '@celados/argc/vite'
import { defineConfig } from 'vite-plus'

// `bun run build`: the agent-facing `pica` as one executable Bun bundle,
// dist/pica. argc compiles src/docs and commands.md into it. Separate from the
// root vite.config.ts (lint, format), so checks never pay for the build.
export default defineConfig({
	plugins: [argc({ entry: 'src/index.ts', target: 'node' })],
	ssr: { noExternal: true },
	build: {
		ssr: 'src/main.ts',
		outDir: 'dist',
		minify: true,
		rolldownOptions: {
			external: [/^bun:/],
			output: { entryFileNames: 'pica', codeSplitting: false },
		},
	},
})
