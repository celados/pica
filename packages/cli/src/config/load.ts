import { isRecord } from '@celados/pica-core/pointer'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Vendor } from '../vendors/vendor.ts'

import { defineProvider, file, output, v } from '../extension/define.ts'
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
import { findProjectConfig, findSharedConfig } from './find.ts'

const OWN_MODULES: Record<string, Record<string, unknown>> = {
	'@celados/pica/config': { definePica, fal, higgsfield, r2 },
	'@celados/pica/extension': { defineProvider, file, output, v },
}

const OWN_FILE = realpathSync(fileURLToPath(import.meta.url))
const OWN_SRC_DIR = OWN_FILE.endsWith('/config/load.ts')
	? `${dirname(dirname(OWN_FILE))}/`
	: null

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

let served = false

/** What config and extension files import, which is this very bundle. */
function serveModules() {
	if (served) return
	served = true
	Bun.plugin({
		name: 'pica-config',
		setup(builder) {
			for (const [name, exports] of Object.entries(OWN_MODULES))
				builder.module(name, () => ({ loader: 'object', exports }))
		},
	})
}

function isOwnFrame(file: string): boolean {
	if (
		file === OWN_FILE ||
		file.startsWith('native:') ||
		file.startsWith('bun:')
	) {
		return true
	}
	if (OWN_SRC_DIR !== null && file.startsWith(OWN_SRC_DIR)) return true
	try {
		const real = realpathSync(file)
		return (
			real === OWN_FILE ||
			(OWN_SRC_DIR !== null && real.startsWith(OWN_SRC_DIR))
		)
	} catch {
		return false
	}
}

/** 1-based line number where `specifier` appears in `filePath` (never returns line text). */
function findSpecifierLine(filePath: string, specifier: string): number | null {
	let source: string
	try {
		source = readFileSync(filePath, 'utf8')
	} catch {
		return null
	}
	const lines = source.split('\n')
	const quoted = [`'${specifier}'`, `"${specifier}"`, `\`${specifier}\``]
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!
		if (quoted.some((q) => line.includes(q))) return i + 1
	}
	return null
}

function extractMessage(
	error: unknown,
	kind: 'BuildMessage' | 'ResolveMessage',
): Record<string, unknown> | null {
	const match = (candidate: unknown) =>
		isRecord(candidate) && candidate.name === kind ? candidate : null
	const direct = match(error)
	if (direct) return direct
	if (isRecord(error) && Array.isArray(error.errors)) {
		for (const inner of error.errors) {
			const found = match(inner)
			if (found) return found
		}
	}
	return null
}

function positionOf(message: Record<string, unknown>): {
	file: string | null
	line: number | null
} {
	const pos = message.position
	if (!isRecord(pos)) return { file: null, line: null }
	return {
		file: typeof pos.file === 'string' && pos.file.length > 0 ? pos.file : null,
		line:
			typeof pos.line === 'number' && Number.isInteger(pos.line) && pos.line > 0
				? pos.line
				: null,
	}
}

/** First stack frame outside Pica's own bundle/source, or null. */
function extractUserFrame(
	error: unknown,
): { file: string; line: number } | null {
	if (!(error instanceof Error) || typeof error.stack !== 'string') return null
	for (const frame of error.stack.split('\n').slice(1)) {
		const match =
			/\(([^()\n]+):(\d+):\d+\)/u.exec(frame) ??
			/at\s+([^\s()\n]+):(\d+):\d+/u.exec(frame)
		if (!match) continue
		const raw = match[1]!
		const file = raw.startsWith('file://') ? fileURLToPath(raw) : raw
		const line = Number(match[2]!)
		if (!Number.isInteger(line) || line <= 0) continue
		if (isOwnFrame(file)) continue
		return { file, line }
	}
	return null
}

/**
 * Formats any config or extension load failure as a `ConfigError` with file
 * and line number (never pointing into Pica's own bundle and never quoting the
 * source line, which may hold a secret).
 */
function formatLoadError(entryPath: string, error: unknown): ConfigError {
	const resolveMsg = extractMessage(error, 'ResolveMessage')
	if (resolveMsg) {
		const specifier =
			typeof resolveMsg.specifier === 'string' ? resolveMsg.specifier : null
		const referrer =
			typeof resolveMsg.referrer === 'string' && resolveMsg.referrer.length > 0
				? resolveMsg.referrer
				: null
		const pos = positionOf(resolveMsg)
		const file = pos.file ?? referrer ?? entryPath
		const line =
			pos.line ?? (specifier ? findSpecifierLine(file, specifier) : null)
		const at = line !== null ? `${file}:${line}` : file
		if (specifier) {
			const isLocal =
				specifier.startsWith('./') ||
				specifier.startsWith('../') ||
				specifier.startsWith('/')
			if (!isLocal) {
				return new ConfigError(
					`${at}: Cannot find package '${specifier}'. Pica never installs packages; install it next to the config.`,
				)
			}
			return new ConfigError(`${at}: Cannot find module '${specifier}'.`)
		}
		return new ConfigError(`${at}: cannot resolve import`)
	}

	const buildMsg = extractMessage(error, 'BuildMessage')
	if (buildMsg) {
		const pos = positionOf(buildMsg)
		const file = pos.file ?? entryPath
		const at = pos.line !== null ? `${file}:${pos.line}` : file
		return new ConfigError(`${at}: syntax error`)
	}

	const frame = extractUserFrame(error)
	const at = frame ? `${frame.file}:${frame.line}` : entryPath
	if (error instanceof ConfigError) {
		return new ConfigError(`${at}: ${error.message}`)
	}
	const missing =
		error instanceof SyntaxError
			? /^Export named '([^']+)' not found in module '([^']+)'/u.exec(
					error.message,
				)
			: null
	if (missing) {
		// Bun gives no position, and the import may be in a file this one imports.
		const [, name, module] = missing as unknown as [string, string, string]
		const own = OWN_MODULES[module]
		return new ConfigError(
			`${entryPath}: it, or a file it imports, imports '${name}' from '${module}', which has no such export${own ? ` (it has ${Object.keys(own).join(', ')})` : ''}.`,
		)
	}
	const kind = error instanceof Error ? error.name : 'error'
	return new ConfigError(`${at}: it cannot be loaded (${kind})`)
}

/** `file:./key` is beside the config that says so, wherever the command runs. */
function besideConfig<T>(value: T, dir: string): T {
	if (typeof value === 'string') {
		const at = /^file:(?![/~])(.+)$/su.exec(value)?.[1]
		return (at === undefined ? value : `file:${join(dir, at)}`) as T
	}
	if (Array.isArray(value))
		return value.map((each) => besideConfig(each, dir)) as T
	if (!isPlain(value)) return value
	// An extension's account is known by its symbols: they come along as they are.
	return Object.fromEntries(
		Reflect.ownKeys(value).map((key) => [
			key,
			typeof key === 'symbol' ? value[key] : besideConfig(value[key], dir),
		]),
	) as T
}

const isPlain = (value: unknown): value is Record<PropertyKey, unknown> =>
	isRecord(value) && Object.getPrototypeOf(value) === Object.prototype

async function readLayer(path: string): Promise<ConfigLayer> {
	serveModules()
	try {
		const loaded = (await import(path)) as { default?: unknown }
		return besideConfig(parseLayer(loaded.default), dirname(path))
	} catch (error) {
		throw formatLoadError(path, error)
	}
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
