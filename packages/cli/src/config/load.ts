import { isRecord } from '@celados/pica-core/pointer'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'

import type { Vendor } from '../vendors/vendor.ts'

import { defineProvider, output } from '../extension/define.ts'
import { sharedConfigPath } from '../paths.ts'
import { BUILTIN_VENDORS } from '../vendors/builtins.ts'
import {
	ConfigError,
	definePica,
	fal,
	higgsfield,
	parseLayer,
	r2,
	resolveConfig,
	vendorsOfConfig,
	type ConfigLayer,
	type PicaConfig,
} from './define.ts'

const FILE = 'pica.config.ts'
const CONFIG_MODULE = '@celados/pica/config'
const EXTENSION_MODULE = '@celados/pica/extension'
const ALLOWED_VIRTUAL_MODULES: ReadonlySet<string> = new Set([
	CONFIG_MODULE,
	EXTENSION_MODULE,
])
const RELATIVE_EXTS = [
	'.ts',
	'.mts',
	'.cts',
	'.tsx',
	'.js',
	'.mjs',
	'.cjs',
	'.jsx',
	'.json',
] as const

export type LoadedConfig = {
	config: PicaConfig
	/** Built-in vendors plus any extensions brought in by `config.providers`. */
	vendors: readonly Vendor[]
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

/** What config and extension files import, which is this very bundle. */
function serveModules() {
	if (served) return
	served = true
	Bun.plugin({
		name: 'pica-config',
		setup(builder) {
			builder.module(CONFIG_MODULE, () => ({
				loader: 'object',
				exports: { definePica, fal, higgsfield, r2 },
			}))
			builder.module(EXTENSION_MODULE, () => ({
				loader: 'object',
				exports: { defineProvider, output },
			}))
		},
	})
}

function loaderFor(filePath: string): 'ts' | 'tsx' | 'js' | 'jsx' | null {
	switch (extname(filePath).toLowerCase()) {
		case '.ts':
		case '.mts':
		case '.cts':
			return 'ts'
		case '.tsx':
			return 'tsx'
		case '.js':
		case '.mjs':
		case '.cjs':
			return 'js'
		case '.jsx':
			return 'jsx'
		default:
			return null
	}
}

function resolveRelativeFile(
	importer: string,
	specifier: string,
): string | null {
	const base = resolve(dirname(importer), specifier)
	const isFile = (candidate: string) => {
		const st = statSync(candidate, { throwIfNoEntry: false })
		return st !== undefined && st.isFile()
	}
	if (isFile(base)) return realpathSync(base)
	for (const ext of RELATIVE_EXTS) {
		if (isFile(`${base}${ext}`)) return realpathSync(`${base}${ext}`)
	}
	for (const ext of RELATIVE_EXTS) {
		const indexPath = join(base, `index${ext}`)
		if (isFile(indexPath)) return realpathSync(indexPath)
	}
	return null
}

/** 1-based line number where `specifier` appears in `source` (never returns line text). */
function findSpecifierLine(source: string, specifier: string): number | null {
	const lines = source.split('\n')
	const quoted = [`'${specifier}'`, `"${specifier}"`, `\`${specifier}\``]
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!
		if (quoted.some((q) => line.includes(q))) return i + 1
	}
	return null
}

/**
 * Recursively scans static/dynamic literal imports in `pica.config.ts` and its
 * relative imports BEFORE calling `import()`. Blocks external packages so Bun
 * never auto-installs from npm even when invoked without the CLI shebang.
 */
function guardImports(entryPath: string): void {
	const visited = new Set<string>()
	const visit = (filePath: string): void => {
		let real: string
		try {
			real = realpathSync(filePath)
		} catch {
			return
		}
		if (visited.has(real)) return
		visited.add(real)

		const loader = loaderFor(real)
		if (!loader) return
		let source: string
		try {
			source = readFileSync(real, 'utf8')
		} catch {
			return
		}

		let imports: { path: string }[]
		try {
			imports = new Bun.Transpiler({ loader }).scanImports(source)
		} catch {
			// Syntax errors are reported with structured file:line by import() below.
			return
		}

		for (const item of imports) {
			const spec = item.path
			if (ALLOWED_VIRTUAL_MODULES.has(spec)) continue
			if (spec.startsWith('./') || spec.startsWith('../')) {
				const target = resolveRelativeFile(real, spec)
				if (target) visit(target)
				continue
			}
			const line = findSpecifierLine(source, spec)
			const at = line !== null ? `${real}:${line}` : real
			if (spec.startsWith('@celados/pica/')) {
				throw new ConfigError(
					`${at}: unknown module "${spec}" — only ${CONFIG_MODULE} and ${EXTENSION_MODULE} are available.`,
				)
			}
			throw new ConfigError(
				`${at}: cannot import "${spec}" — config and extensions may only import relative paths and @celados/pica/* (external packages are blocked so loading never installs from npm).`,
			)
		}
	}
	visit(entryPath)
}

type BuildPosition = { file?: unknown; line?: unknown }

function extractBuildLocation(
	error: unknown,
): { file: string | null; line: number | null } | null {
	const inspect = (candidate: unknown) => {
		if (!isRecord(candidate)) return null
		const pos = candidate.position
		if (isRecord(pos)) {
			const { file, line } = pos as BuildPosition
			return {
				file: typeof file === 'string' && file.length > 0 ? file : null,
				line:
					typeof line === 'number' && Number.isInteger(line) && line > 0
						? line
						: null,
			}
		}
		if (candidate.name === 'BuildMessage') {
			return { file: null, line: null }
		}
		return null
	}
	const direct = inspect(error)
	if (direct) return direct
	if (isRecord(error) && Array.isArray(error.errors)) {
		for (const inner of error.errors) {
			const found = inspect(inner)
			if (found) return found
		}
	}
	return null
}

function extractRuntimeLocation(
	error: unknown,
	rootDir: string,
): { file: string | null; line: number | null } {
	if (isRecord(error)) {
		const sourceURL =
			typeof error.sourceURL === 'string' && error.sourceURL.length > 0
				? error.sourceURL
				: null
		const line =
			typeof error.line === 'number' &&
			Number.isInteger(error.line) &&
			error.line > 0
				? error.line
				: null
		if (sourceURL && line !== null) {
			return { file: sourceURL, line }
		}
	}
	if (error instanceof Error && typeof error.stack === 'string') {
		const frames = error.stack.split('\n').slice(1)
		const parsed: { file: string; line: number }[] = []
		for (const frame of frames) {
			const match =
				/\(([^()\n]+):(\d+):\d+\)/u.exec(frame) ??
				/at\s+([^\s()\n]+):(\d+):\d+/u.exec(frame)
			if (!match) continue
			const file = match[1]!
			const line = Number(match[2]!)
			if (!Number.isInteger(line) || line <= 0) continue
			parsed.push({ file, line })
		}
		const inTree = parsed.find((each) => each.file.startsWith(rootDir))
		if (inTree) return inTree
		if (parsed[0]) return parsed[0]
	}
	return { file: null, line: null }
}

/**
 * Formats any config or extension load failure as a `ConfigError` with file
 * and line number, NEVER quoting the source line (which may hold a secret).
 */
function formatLoadError(entryPath: string, error: unknown): ConfigError {
	if (error instanceof ConfigError) {
		if (error.message.startsWith('/')) return error
		const loc = extractRuntimeLocation(error, dirname(entryPath))
		const file = loc.file ?? entryPath
		const at = loc.line !== null ? `${file}:${loc.line}` : file
		return new ConfigError(`${at}: ${error.message}`)
	}
	const buildLoc = extractBuildLocation(error)
	if (buildLoc) {
		const file = buildLoc.file ?? entryPath
		const at = buildLoc.line !== null ? `${file}:${buildLoc.line}` : file
		return new ConfigError(`${at}: syntax error`)
	}
	const loc = extractRuntimeLocation(error, dirname(entryPath))
	const file = loc.file ?? entryPath
	const at = loc.line !== null ? `${file}:${loc.line}` : file
	const kind = error instanceof Error ? error.name : 'error'
	return new ConfigError(`${at}: it cannot be loaded (${kind})`)
}

async function readLayer(path: string): Promise<ConfigLayer> {
	serveModules()
	try {
		guardImports(path)
		const loaded = (await import(path)) as { default?: unknown }
		return parseLayer(loaded.default)
	} catch (error) {
		throw formatLoadError(path, error)
	}
}

/** The shared config of this machine, or null when there is none. */
export function findSharedConfig(): string | null {
	const path = sharedConfigPath()
	return existsSync(path) ? realpathSync(path) : null
}

/**
 * The nearest `pica.config.ts` from the folder upward, over the shared one of
 * the machine. Without either, a `FAL_KEY` in the environment is all the setup
 * there is.
 */
export async function loadConfig(cwd: string): Promise<LoadedConfig> {
	const from = realpathSync(cwd)
	const shared = findSharedConfig()
	const nearest = find(from)
	const project =
		nearest !== null && realpathSync(nearest) !== shared ? nearest : null
	const layers = await Promise.all(
		[project, shared]
			.filter((path) => path !== null)
			.map(async (path) => ({ path, layer: await readLayer(path) })),
	)
	const layerOf = (path: string | null) =>
		layers.find((each) => each.path === path)?.layer ?? {}
	const config = resolveConfig(layerOf(project), layerOf(shared))
	return {
		config,
		vendors: vendorsOfConfig(config, BUILTIN_VENDORS),
		paths: layers.map((each) => each.path),
		layers,
		root: project === null ? from : dirname(project),
		projectConfig: project,
	}
}
