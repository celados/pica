import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BoardStore } from '../src/boards/store.ts'
import { SCHEMA } from '../src/ledger/schema.ts'
import { applyEdit } from '../src/live/edit.ts'
import { serveFile } from '../src/live/file.ts'
import { Reader } from '../src/live/read.ts'
import { find, recordPath } from '../src/live/registry.ts'

test('the live server cannot write the ledger, including when it first appears after a plan', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pica-viewer-'))
	const store = new BoardStore(join(dir, 'boards.db'))
	const reader = new Reader(dir)
	try {
		expect(reader.ledger).toBeNull()
		const db = new Database(join(dir, 'ledger.db'), { create: true })
		db.run(SCHEMA)
		db.close()
		const ledger = reader.ledger!
		expect(ledger.query('SELECT count(*) FROM jobs').get()).toBeTruthy()
		expect(() => ledger.run('DELETE FROM jobs')).toThrow(/readonly/iu)
	} finally {
		reader.close()
		store.close()
	}
})

test('even a known hash in the file store needs a reference on this board', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pica-assets-'))
	const bytes = '0123456789'
	const hash = createHash('sha256').update(bytes).digest('hex')
	const folder = join(dir, 'files', hash.slice(0, 2))
	mkdirSync(folder, { recursive: true })
	writeFileSync(join(folder, hash + '.svg'), bytes)
	const request = (headers: Record<string, string> = {}) =>
		new Request('http://localhost/', { headers })
	expect((await serveFile(request(), dir, new Map(), hash)).status).toBe(404)
	const files = new Map([
		[
			hash,
			{
				media: {
					hash,
					type: 'image/svg+xml',
					fps: null,
					ratio: null,
					bytes: 10,
				},
				local: null,
			},
		],
	])
	expect(
		(await serveFile(request(), dir, files, hash)).headers.get(
			'Content-Disposition',
		),
	).toBe('attachment')
	expect(
		(
			await serveFile(request({ 'Sec-Fetch-Dest': 'image' }), dir, files, hash)
		).headers.get('Content-Disposition'),
	).toBe('inline')
	for (const [range, expected] of [
		['0-1', '01'],
		['6-', '6789'],
		['-3', '789'],
		['7-17', '789'],
	] as const) {
		const res = await serveFile(
			request({ Range: 'bytes=' + range }),
			dir,
			files,
			hash,
		)
		expect(res.headers.get('cache-control')).toBe(
			'private, max-age=31536000, immutable',
		)
		expect(res.status).toBe(206)
		expect(await res.text()).toBe(expected)
	}
	expect(
		(await serveFile(request({ Range: 'bytes=10-' }), dir, files, hash)).status,
	).toBe(416)
})

test('a dismissed attempt stays on its own trace. Ledger changes update card states without disclosing internal fields', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pica-cards-'))
	const store = new BoardStore(join(dir, 'boards.db'))
	const db = new Database(join(dir, 'ledger.db'), { create: true })
	const reader = new Reader(dir)
	try {
		db.run(SCHEMA)
		db.run(`INSERT INTO jobs VALUES ('j','i','draw','{}',0,0);
 INSERT INTO attempts (id,job_id,provider,run_id,owner,state,quoted_nano_usd,claimed_at)
 VALUES ('old','j','fake','r',1,'claimed',10,1)`)
		const board = store.ensureBoard(dir, 'film', 0)
		const trace = store.startTrace({
			boardId: board.id,
			command: 'run',
			code: '',
			codeSha256: '',
			cwd: dir,
			perRunNanoUsd: 50,
			runId: 'r',
			pid: process.pid,
			startedAt: 1,
		})
		store.recordNode({
			traceId: trace.id,
			seq: 1,
			model: 'draw',
			take: 0,
			paramsJson: '{}',
			statement: 0,
			line: 1,
			variable: null,
			title: null,
			planKind: null,
			quoteNanoUsd: 10,
			quoteBound: 'exact',
			unpricedReason: null,
			allowedUnpriced: false,
			dependsOnUpstream: false,
			jobId: 'j',
			attemptId: 'old',
		})
		function card() {
			const snapshot = reader.page(board.id, trace.id)!.snapshot
			expect(JSON.stringify(snapshot)).not.toContain('private')
			return snapshot.steps[0]!
		}
		const version = reader.version()
		expect(card().state).toBe('waiting')
		db.run("UPDATE attempts SET state='sending',wire='private'")
		expect(reader.version()).not.toBe(version)
		expect(card().state).toBe('running')
		db.run("UPDATE attempts SET state='unknown'")
		expect(card()).toMatchObject({ state: 'unknown', mayCharge: true })
		db.run(
			`UPDATE attempts SET state='accepted',ticket='private',trouble='{"message":"offline"}'`,
		)
		expect(card()).toMatchObject({ state: 'trouble', message: 'offline' })
		db.run(
			`UPDATE attempts SET state='failed',trouble=NULL,failure='{"kind":"failed","message":"vendor declined"}',dismissed_at=2`,
		)
		db.run(`INSERT INTO attempts (id,job_id,provider,run_id,owner,state,wire,result,quoted_nano_usd,claimed_at)
 VALUES ('replacement','j','fake','other',1,'done','private','"new"',10,3)`)
		expect(card()).toMatchObject({
			state: 'failed',
			mayCharge: true,
			message: 'vendor declined',
		})
		db.run(
			`UPDATE attempts SET state='done',failure=NULL,result='"old result"',cost_nano_usd=7 WHERE id='old'`,
		)
		expect(card()).toMatchObject({ state: 'done', text: 'old result', cost: 7 })
		const media = (name: string, type: string) => {
			const hash = createHash('sha256').update(name).digest('hex')
			db.run(
				'INSERT INTO files(sha256,content_type,bytes,created_at) VALUES (?,?,10,1)',
				[hash, type],
			)
			return { $file: hash }
		}
		const audio = media('first', 'audio/mpeg')
		function mark(pointer: string | null) {
			return applyEdit(reader, board.id, trace.id, {
				kind: 'mark',
				seq: 1,
				revision: 0,
				pointer,
				verdict: 'pick',
				note: null,
			})
		}
		const songs = [
			{
				audio,
				cover: media('cover', 'image/jpeg'),
				wav_audio: media('wav', 'audio/wav'),
			},
			{ audio: media('second', 'audio/mpeg') },
		]
		db.run("UPDATE attempts SET result=? WHERE id='old'", [
			JSON.stringify({ audio, songs }),
		])
		for (const pointer of [
			null,
			'/audio',
			'/songs/0/cover',
			'/songs/0/wav_audio',
		])
			expect(mark(pointer)).toBe(400)
		expect(mark('/songs/0/audio')).toBe(204)
		expect(
			reader.page(board.id, trace.id)?.snapshot.review?.marks[0]?.pointer,
		).toBe('/songs/0/audio')
	} finally {
		reader.close()
		store.close()
		db.close()
	}
})

test('a port that answers without the key is not our server, even when the process id is alive', async () => {
	const home = mkdtempSync(join(tmpdir(), 'pica-viewer-'))
	const other = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: () => new Response('hello'),
	})
	try {
		writeFileSync(
			recordPath(home),
			JSON.stringify({
				pid: process.pid,
				port: other.port,
				key: 'a'.repeat(64),
			}),
		)
		expect((await find(home)).state).toBe('gone')
	} finally {
		await other.stop(true)
	}
})
