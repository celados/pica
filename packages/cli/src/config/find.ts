import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

import { ConfigError } from './error.ts'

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

/**
 * Whether a config is there. One that is but cannot be followed, a link to a
 * file that moved, is no absence: its budget and its accounts would be gone
 * without a word, and a key in the environment would spend without a limit.
 */
function isConfig(path: string): boolean {
	if (existsSync(path)) return true
	if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return false
	throw new ConfigError(
		`${path} is there but cannot be read: it links to a file that is gone or not yours to read. Mend the link, or remove it to run without that config.`,
	)
}

function find(from: string): string | null {
	for (let dir = from; ; dir = dirname(dir)) {
		const path = join(dir, 'pica.config.ts')
		if (isConfig(path)) return path
		if (dirname(dir) === dir) return null
	}
}

/** The shared config of this machine, or null when there is none. */
export function findSharedConfig(): string | null {
	const path = sharedConfigPath()
	return isConfig(path) ? realpathSync(path) : null
}

export function findProjectConfig(cwd: string, shared = findSharedConfig()) {
	const nearest = find(realpathSync(cwd))
	return nearest !== null && realpathSync(nearest) !== shared ? nearest : null
}
