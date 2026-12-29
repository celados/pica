import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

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
