import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { sharedConfigPath } from '../paths.ts'
import {
	ConfigError,
	definePica,
	fal,
	higgsfield,
	parseLayer,
	r2,
	resolveConfig,
	type ConfigLayer,
	type PicaConfig,
} from './define.ts'

const FILE = 'pica.config.ts'
const MODULE = '@celados/pica/config'

export type LoadedConfig = {
	config: PicaConfig
	/** The files it was read from, the project's first; empty when there are none. */
	paths: string[]
	/** The same files with what each one says. */
	layers: { path: string; layer: ConfigLayer }[]
	/** Where `outDir` starts: the project's config, or else the current folder. */
	root: string
	/** The project's own `pica.config.ts`, or null when only shared/defaults apply. */
	projectConfig: string | null
}

function find(from: string): string | null {
	for (let dir = from; ; dir = dirname(dir)) {
		const path = join(dir, FILE)
		if (existsSync(path)) return path
		if (dirname(dir) === dir) return null
	}
}

let served = false

/** What a config file imports, which is this very bundle. */
function serveModule() {
	if (served) return
	served = true
	Bun.plugin({
		name: 'pica-config',
		setup(builder) {
			builder.module(MODULE, () => ({
				loader: 'object',
				exports: { definePica, fal, higgsfield, r2 },
			}))
		},
	})
}

async function readLayer(path: string): Promise<ConfigLayer> {
	serveModule()
	try {
		const loaded = (await import(path)) as { default?: unknown }
		return parseLayer(loaded.default)
	} catch (error) {
		// The text of a syntax error quotes the line, which may hold a key.
		const reason =
			error instanceof ConfigError
				? error.message
				: `it cannot be loaded (${error instanceof Error ? error.name : 'error'})`
		throw new ConfigError(`${path}: ${reason}`)
	}
}

/** The shared config of this machine, or null when there is none. */
export function findSharedConfig(): string | null {
	const path = sharedConfigPath()
	return existsSync(path) ? realpathSync(path) : null
}

export function findProjectConfig(cwd: string, shared = findSharedConfig()) {
	const nearest = find(realpathSync(cwd))
	return nearest !== null && realpathSync(nearest) !== shared ? nearest : null
}

/**
 * The nearest `pica.config.ts` from the folder upward, over the shared one of
 * the machine. Without either, a `FAL_KEY` in the environment is all the setup
 * there is.
 */
export async function loadConfig(cwd: string): Promise<LoadedConfig> {
	const from = realpathSync(cwd)
	const shared = findSharedConfig()
	const project = findProjectConfig(from, shared)
	const layers = await Promise.all(
		[project, shared]
			.filter((path) => path !== null)
			.map(async (path) => ({ path, layer: await readLayer(path) })),
	)
	const layerOf = (path: string | null) =>
		layers.find((each) => each.path === path)?.layer ?? {}
	return {
		config: resolveConfig(layerOf(project), layerOf(shared)),
		paths: layers.map((each) => each.path),
		layers,
		root: project === null ? from : dirname(project),
		projectConfig: project,
	}
}
