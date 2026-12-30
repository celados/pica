import { argc } from '@celados/argc/vite'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { defineConfig } from 'vite-plus'

// `bun run build`: the agent-facing `pica` as one executable Bun bundle,
// dist/pica. argc compiles src/docs and commands.md into it. Separate from the
// root vite.config.ts (lint, format), so checks never pay for the build.
function page() {
	const root = join(import.meta.dirname, '../live/dist')
	const assets: Record<string, string> = {}
	let size = 0
	for (const file of [
		'index.html',
		...readdirSync(join(root, 'assets')).map((name) => 'assets/' + name),
	]) {
		const bytes = gzipSync(readFileSync(join(root, file)))
		size += bytes.length
		assets[file] = bytes.toString('base64')
	}
	if (size > 300_000) throw new Error('Live page exceeds 300 KB gzipped')
	console.log('Live page (gzip):', size, 'bytes')
	return assets
}

export default defineConfig({
	define: { __LIVE_ASSETS__: JSON.stringify(page()) },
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
