import { layers } from '@celados/glaze/vite'
import solid from '@solidjs/vite-plugin'
import { stylex } from '@stylexjs/stylex/vite'
import { defineConfig } from 'vite-plus'

// Relative assets keep every request inside the board's capability URL.
export default defineConfig({
	base: './',
	plugins: [stylex({ layers }), solid({ extensions: ['.jsx', '.tsx'] })],
	optimizeDeps: { exclude: ['solid-js', '@solidjs/web', '@celados/glaze'] },
	build: {
		manifest: true,
		license: { fileName: 'licenses.md' },
		target: 'esnext',
		modulePreload: false,
	},
})
