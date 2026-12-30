import { Database } from 'bun:sqlite'
import { test, expect } from 'bun:test'

import { SCHEMA } from '../src/ledger/schema.ts'
import { sourceMapOf, typicalTime } from '../src/live/history.ts'

test('script highlights use complete statements and account for moved and repeated code', () => {
	const original =
		'// title\nconst x = await Promise.all([\n generate("a",{}),\n generate("b",{})\n]);\nf();'
	const code = 'const y = 1;\nf();\n' + original
	const parts = sourceMapOf(code, original)
	expect(parts.map((p) => [p.index, p.line, p.fresh])).toEqual([
		[0, 1, true],
		[1, 2, false],
		[2, 3, false],
		[3, 8, true],
	])
	expect(code.slice(parts[2]!.start, parts[2]!.end)).toBe(
		original.split('\nf();')[0]!,
	)
	expect(parts[2]!.title).toBe('title')
	expect(sourceMapOf(original, null).every((p) => !p.fresh)).toBe(true)
	expect(sourceMapOf('not valid !!!', original)).toEqual([])
})
test('typical time requires three completed attempts of the same model and averages the middle pair', () => {
	const db = new Database(':memory:')
	db.run(SCHEMA)
	let id = 0
	function sample(model: string, ms: number) {
		id++
		db.run("INSERT INTO jobs VALUES(?,?,?,'{}',0,10)", [
			String(id),
			String(id),
			model,
		])
		db.run(
			`INSERT INTO attempts (id,job_id,provider,run_id,owner,state,wire,result,claimed_at,settled_at,quoted_nano_usd) VALUES(?,?,'p','r',1,'done','{}','{}',100,?,0)`,
			[String(id), String(id), ms + 100],
		)
	}
	sample('a', 1200)
	sample('a', 20000)
	sample('b', 600)
	expect(typicalTime(db, 'a')).toBeNull()
	sample('a', 3000)
	expect(typicalTime(db, 'a')).toBe(3000)
	sample('a', 5000)
	expect(typicalTime(db, 'a')).toBe(4000)
	db.close()
})
