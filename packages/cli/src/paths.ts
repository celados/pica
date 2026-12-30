import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

/** Where the ledger and the files are: one per machine, whatever the project. */
export function dataDir(): string {
	const own = process.env.PICA_HOME
	if (own && isAbsolute(own)) return own
	const xdg = process.env.XDG_DATA_HOME
	return join(
		xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.local', 'share'),
		'pica',
	)
}

/**
 * The accounts and budget every project on this machine starts from:
 * `~/.pica/pica.config.ts`, often a link to a file a team shares.
 */
function sharedConfigPath(): string {
	const own = process.env.PICA_HOME
	return join(
		own && isAbsolute(own) ? own : join(homedir(), '.pica'),
		'pica.config.ts',
	)
}

function find(from: string): string | null {
	for (let dir = from; ; dir = dirname(dir)) {
		const path = join(dir, 'pica.config.ts')
		if (existsSync(path)) return path
		if (dirname(dir) === dir) return null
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
 * Where the deletable model catalog cache lives (`$XDG_CACHE_HOME/pica`).
 * Respects `PICA_CACHE_DIR` first, then `XDG_CACHE_HOME`, then `PICA_HOME/cache`
 * (so isolated test homes stay self-contained), then `~/.cache/pica`.
 */
export function cacheDir(): string {
	const explicit = process.env.PICA_CACHE_DIR
	if (explicit && isAbsolute(explicit)) return explicit
	const xdg = process.env.XDG_CACHE_HOME
	if (xdg && isAbsolute(xdg)) return join(xdg, 'pica')
	const own = process.env.PICA_HOME
	if (own && isAbsolute(own)) return join(own, 'cache')
	return join(homedir(), '.cache', 'pica')
}
