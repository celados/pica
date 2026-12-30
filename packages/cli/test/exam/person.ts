import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { origin, proof, recorded } from '../../src/live/registry.ts'

/** Act like a person on the page, including the same revision checks. */
export async function reviewPlan(home: string, finished: Promise<number>) {
	const path = join(home, 'boards.db')
	let done = false
	void finished.then(() => {
		done = true
	})
	while (!done) {
		await Bun.sleep(200)
		const server = recorded(home)
		if (!server || !existsSync(path)) continue
		const db = new Database(path, { readonly: true })
		try {
			const plan = db
				.query<{ board: string; trace: string; seq: number }, []>(`
 SELECT t.board_id board,t.id trace,n.seq
 FROM review r JOIN trace t ON t.id=r.trace_id JOIN node n ON n.trace_id=t.id
 WHERE t.command='plan' AND t.end_reason='done' AND r.revision=0
 ORDER BY t.rowid DESC,n.seq LIMIT 1`)
				.get()
			if (!plan) continue
			const site = origin(server.port)
			const url =
				site +
				'/' +
				proof(server.key, plan.board) +
				'/' +
				plan.board +
				'/' +
				plan.trace +
				'/review'
			for (const edit of [
				{
					kind: 'mark',
					revision: 0,
					seq: plan.seq,
					pointer: null,
					verdict: null,
					note: 'Add a silver bell to the handlebars.',
				},
				{ kind: 'hand', revision: 1 },
			]) {
				const reply = await fetch(url, {
					method: 'POST',
					headers: { origin: site, 'content-type': 'application/json' },
					body: JSON.stringify(edit),
					signal: AbortSignal.timeout(3000),
				})
				if (!reply.ok) throw Error('Exam handover failed: HTTP ' + reply.status)
			}
			return
		} finally {
			db.close()
		}
	}
}
