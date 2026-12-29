import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
	ConfigError,
	definePica,
	fal,
	higgsfield,
	parseConfig,
	r2,
	type PicaConfig,
} from './define.ts'

const FILE = 'pica.config.ts'
const MODULE = '@celados/pica/config'

type LoadedConfig = {
	config: PicaConfig
	/** Null when there is none and the defaults apply. */
	path: string | null
	/** What relative paths in it start from. */
	root: string
}

function find(from: string): string | null {
	for (let dir = from; ; dir = dirname(dir)) {
		const path = join(dir, FILE)
		if (existsSync(path)) return path
		if (dirname(dir) === dir) return null
	}
}

/**
 * The nearest `pica.config.ts` from the folder upward. Without one, a
 * `FAL_KEY` in the environment is all the setup there is.
 */
export async function loadConfig(cwd: string): Promise<LoadedConfig> {
	const path = find(realpathSync(cwd))
	if (path === null)
		return {
			config: definePica({ providers: [fal({ apiKey: 'env:FAL_KEY' })] }),
			path,
			root: cwd,
		}
	Bun.plugin({
		name: 'pica-config',
		setup(builder) {
			builder.module(MODULE, () => ({
				loader: 'object',
				exports: { definePica, fal, higgsfield, r2 },
			}))
		},
	})
	try {
		const loaded = (await import(path)) as { default?: unknown }
		return { config: parseConfig(loaded.default), path, root: dirname(path) }
	} catch (error) {
		// The text of a syntax error quotes the line, which may hold a key.
		const reason =
			error instanceof ConfigError
				? error.message
				: `it cannot be loaded (${error instanceof Error ? error.name : 'error'})`
		throw new ConfigError(`${path}: ${reason}`)
	}
}
