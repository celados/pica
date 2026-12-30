import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { dataDir } from '../paths.ts'
import { REVIEWS_TABLE_SQL } from '../tables.ts'
import { BOARD_SCHEMA_VERSION } from './schema.ts'

/** Copy only the documented projection. Do not attach the script database to user SQL. */
export function insertReviews(db: Database) {
	db.run(REVIEWS_TABLE_SQL)
	const path = join(dataDir(), 'boards.db')
	if (!existsSync(path)) return
	const source = new Database(path, { readonly: true })
	try {
		if (
			source.query<{ user_version: number }, []>('PRAGMA user_version').get()
				?.user_version !== BOARD_SCHEMA_VERSION
		)
			return
		const rows = source
			.query(`SELECT r.id,b.name,t.id,t.command,
 datetime(r.opened_at/1000,'unixepoch'),datetime(r.handed_at/1000,'unixepoch'),datetime(r.taken_at/1000,'unixepoch'),
 m.seq,n.line,m.pointer,m.verdict,m.note,n.job_id
 FROM review r JOIN trace t ON t.id=r.trace_id JOIN board b ON b.id=t.board_id
 LEFT JOIN mark m ON m.review_id=r.id LEFT JOIN node n ON n.trace_id=t.id AND n.seq=m.seq`)
			.values()
		const insert = db.query(
			'INSERT INTO reviews VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
		)
		db.transaction(() => {
			for (const row of rows) insert.run(...row)
		})()
	} finally {
		source.close()
	}
}
