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
	const sizes = new Map<string, number>()
	for (const file of [
		'index.html',
		...readdirSync(join(root, 'assets')).map((name) => 'assets/' + name),
	]) {
		const bytes = gzipSync(readFileSync(join(root, file)))
		sizes.set(file, bytes.length)
		assets[file] = bytes.toString('base64')
	}
	// Count the static closure of each entry once, including its styles.
	const manifest: Record<
		string,
		{ file: string; imports?: string[]; css?: string[] }
	> = JSON.parse(readFileSync(join(root, '.vite/manifest.json'), 'utf8'))
	const seen = new Set<string>()
	function cost(key: string): number {
		if (seen.has(key)) return 0
		seen.add(key)
		const chunk = manifest[key]
		if (!chunk) {
			const size = sizes.get(key)
			if (size === undefined) throw new Error('Missing live asset ' + key)
			return size
		}
		return [chunk.file, ...(chunk.css ?? []), ...(chunk.imports ?? [])].reduce(
			(total, id) => total + cost(id),
			0,
		)
	}
	const initial = sizes.get('index.html')! + cost('index.html')
	const scene = cost('src/scene.ts')
	console.log('Live gzip bytes', {
		initial,
		scene,
		deferred: [...sizes.values()].reduce((a, b) => a + b, 0) - initial - scene,
	})
	if (initial > 150_000 || scene > 200_000)
		throw new Error('Live page exceeds gzip budget (150 KB initial, 200 KB 3D)')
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
		license: { fileName: 'licenses.md' },
		rolldownOptions: {
			external: [/^bun:/],
			output: { entryFileNames: 'pica', codeSplitting: false },
		},
	},
})
