import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

import { dataDir } from '../paths.ts'

const quoted = (path: string) =>
	/^[\w./-]+$/u.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`

/** The script this command was given as a file, if it was. */
let given: string | null = null

/**
 * `pica repl <file.js>` as the input the REPL takes. A script is run until its
 * jobs are done, so it is best a file: written out again, one other space in a
 * prompt is another job.
 */
export function argvOf(argv: string[]): string[] {
	const [command, path, ...rest] = argv
	if (
		(command !== 'repl' && command !== 'plan') ||
		!path?.match(/^[^-{].*\.m?[jt]s$/u) ||
		rest.length
	)
		return argv
	given = resolve(path)
	return [command, JSON.stringify({ code: { ref: `file:${given}` } })]
}

/** The command that runs this very script again. A piped one is saved first. */
export function rerunOf(code: string): string {
	if (given !== null) {
		const near = relative(process.cwd(), given)
		return `pica repl ${quoted(near.startsWith('..') ? given : near)}`
	}
	const folder = join(dataDir(), 'programs')
	const name = createHash('sha256').update(code).digest('hex').slice(0, 12)
	const path = join(folder, `${name}.js`)
	mkdirSync(folder, { recursive: true })
	writeFileSync(path, code)
	return `pica repl ${quoted(path)}`
}
