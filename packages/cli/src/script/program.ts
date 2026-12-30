import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { dataDir } from '../paths.ts'

const quoted = (path: string) =>
	/^[\w./-]+$/u.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`

/**
 * The command that runs this very script again, from a copy of it: written out
 * again, one other space in a prompt is another job.
 */
export function rerunOf(code: string, board?: string): string {
	const folder = join(dataDir(), 'programs')
	const name = createHash('sha256').update(code).digest('hex').slice(0, 12)
	const path = join(folder, `${name}.js`)
	mkdirSync(folder, { recursive: true })
	writeFileSync(path, code)
	const boardPart = board ? ` --board ${quoted(board)}` : ''
	return `pica run${boardPart} --code - < ${quoted(path)}`
}
