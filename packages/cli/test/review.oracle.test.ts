import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Snapshot, Edit, Mark } from '../../live/src/protocol.ts'

import { BOARD_SCHEMA } from '../src/boards/schema.ts'
import { BoardStore } from '../src/boards/store.ts'
import { origin, proof, recorded } from '../src/live/registry.ts'
import { startServer } from '../src/live/server.ts'
import { mutation } from './mutation.ts'

for (const [entry, contract] of [
	['commands/live', 'resuming cannot execute a script'],
	['live/server', 'the page cannot spend or load a project'],
] as const) {
	test(contract, async () => {
		// Check module reachability, including dynamic imports, even if the branch
		// happened not to run in a particular history.
		const bundle = await Bun.build({
			entrypoints: [join(import.meta.dir, '../src/' + entry + '.ts')],
			target: 'bun',
			metafile: true,
			plugins: [mutation],
		})
		const forbidden = Object.keys(bundle.metafile!.inputs).filter(
			(name) =>
				/\/(?:script|run|vendors)\/|\/commands\/(run|plan)\.ts$|\/bench\.ts$|\/core\/src\/executor\.ts$/u.test(
					name,
				) ||
				(entry === 'live/server' && name.includes('/config/')),
		)
		expect(forbidden).toEqual([])
	})
}

const scratch = () => mkdtempSync(join(tmpdir(), 'pica-reviews-'))

test('schema 1 with a real board, trace and node upgrades atomically and reopens with its review intact', () => {
	const dir = scratch()
	const path = join(dir, 'boards.db')
	const db = new Database(path, { create: true })
	db.run(
		BOARD_SCHEMA +
			`
 INSERT INTO board VALUES('b','/project','film',1,1);
 INSERT INTO trace(id,board_id,command,code,code_sha256,cwd,per_run_nano_usd,pid,started_at,ended_at,end_reason) VALUES('t','b','plan','42','hash','/project',1,1,1,2,'done');
 INSERT INTO node(trace_id,seq,model,params,job_id) VALUES('t',1,'draw','{}','job_first');
 PRAGMA user_version=1;`,
	)
	db.close()
	const upgraded = new BoardStore(path)
	const r = upgraded.reviews.ask('t')
	upgraded.reviews.edit('t', 0, {
		kind: 'mark',
		seq: 1,
		pointer: null,
		verdict: 'drop',
		note: null,
	})
	upgraded.close()
	const again = new BoardStore(path)
	expect(again.board('/project', 'film')?.id).toBe('b')
	expect(again.page('b', 't')?.code).toBe('42')
	expect(again.nodes('t')[0]?.jobId).toBe('job_first')
	expect(again.reviews.marks(r.id)[0]?.verdict).toBe('drop')
	again.close()
	const check = new Database(path, { readonly: true })
	expect(check.query('PRAGMA user_version').get()).toEqual({ user_version: 2 })
	expect(check.query('PRAGMA foreign_key_check').all()).toEqual([])
	check.close()
	rmSync(dir, { recursive: true })
})

async function fixture() {
	const dir = scratch()
	const store = new BoardStore(join(dir, 'boards.db'))
	const shutdown = await startServer({}, dir)
	const instance = recorded(dir)!
	const site = origin(instance.port)
	const board = store.ensureBoard(dir, 'film', 0)
	let clock = 0
	function trace(fingerprint: string | null, alive?: number) {
		const id = store.startTrace({
			boardId: board.id,
			command: 'plan',
			code: fingerprint ?? '',
			codeSha256: 'same',
			cwd: dir,
			perRunNanoUsd: 42,
			runId: null,
			pid: alive ?? process.pid,
			startedAt: ++clock,
		}).id
		store.recordNode({
			traceId: id,
			seq: 1,
			model: 'fake',
			take: 0,
			paramsJson: '{}',
			statement: 1,
			line: 3,
			variable: 'hero',
			title: null,
			planKind: 'known',
			quoteNanoUsd: 1,
			quoteBound: 'exact',
			unpricedReason: null,
			allowedUnpriced: false,
			dependsOnUpstream: false,
			jobId: 'job_a',
			attemptId: null,
		})
		if (!alive)
			store.finishTrace({
				traceId: id,
				fingerprint,
				endedAt: clock,
				endReason: 'done',
				endCode: null,
				stoppedAt: null,
			})
		return id
	}
	const url = (id: string) =>
		site + '/' + proof(instance.key, board.id) + '/' + board.id + '/' + id + '/'
	const post = async (
		id: string,
		edit: unknown,
		headers: Record<string, string> = {
			origin: site,
			'content-type': 'application/json',
		},
		endpoint = 'review',
	) =>
		(
			await fetch(url(id) + endpoint, {
				method: 'POST',
				headers,
				body: JSON.stringify(edit),
			})
		).status
	const page = async (id: string): Promise<Snapshot> =>
		JSON.parse(await (await fetch(url(id) + 'state')).text())
	return {
		trace,
		url,
		post,
		page,
		site,
		store,
		board,
		close() {
			shutdown!()
			store.close()
			rmSync(dir, { recursive: true })
		},
	}
}

test('writes require same-origin JSON and the board key, with no other operation. A killed trace freezes even a draft.', async () => {
	const f = await fixture()
	const owner = Bun.spawn(['sleep', '25'])
	try {
		const id = f.trace('a', owner.pid)
		const hand = { kind: 'hand', revision: 0 }
		const wrong = f
			.url(id)
			.replace(/\/[a-f0-9]{64}\//u, '/' + '0'.repeat(64) + '/')
		expect(
			(
				await fetch(wrong + 'review', {
					method: 'POST',
					headers: { origin: f.site, 'content-type': 'application/json' },
					body: JSON.stringify(hand),
				})
			).status,
		).toBe(404)
		expect(await f.post(id, hand, { 'content-type': 'application/json' })).toBe(
			403,
		)
		expect(
			await f.post(id, hand, {
				'content-type': 'application/json',
				origin: 'https://example.org',
			}),
		).toBe(403)
		expect(await f.post(id, hand, { origin: f.site })).toBe(415)
		expect(await f.post(id, hand, undefined, 'run')).toBe(403)
		expect(await f.post(id, { kind: 'generate', revision: 0 })).toBe(400)
		expect(await f.post(id, hand)).toBe(409)
		const mark = {
			kind: 'mark',
			revision: 0,
			seq: 1,
			pointer: null,
			verdict: 'drop',
			note: 'remove',
		}
		expect(await f.post(id, { ...mark, verdict: 'pick' })).toBe(400)
		expect(await f.post(id, { ...mark, pointer: '/imaginary' })).toBe(400)
		expect(await f.post(id, mark)).toBe(204)
		owner.kill()
		await owner.exited
		expect((await f.page(id)).status).toBe('killed')
		expect(await f.post(id, { ...mark, revision: 1, note: null })).toBe(409)
		expect(await f.post(id, { ...hand, revision: 1 })).toBe(409)
		const next = f.trace('a')
		expect((await f.page(next)).earlier[0]?.note).toBe('remove')
		expect(f.store.reviews.ask(next).id).not.toBe((await f.page(id)).review!.id)
	} finally {
		if (owner.exitCode === null && owner.signalCode === null) owner.kill()
		f.close()
	}
})

test('two tabs and a waiter agree with the review state machine across interleaved scripts, deadlines and new asks', async () => {
	const f = await fixture()
	try {
		let seed = Number(process.env.PICA_SEED ?? 7389)
		const random = (n: number) => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
			return seed % n
		}
		type Case = {
			trace: string
			id: string
			fingerprint: string | null
			state: 'open' | 'sent' | 'taken'
			revision: number
			mark: Mark | null
			tabs: number[]
		}
		const cases: Case[] = []
		const reviews = f.store.reviews
		function ask(fingerprint: string | null) {
			const trace = f.trace(fingerprint)
			const existing = cases.find(
				(c) =>
					fingerprint !== null &&
					c.fingerprint === fingerprint &&
					c.state !== 'taken',
			)
			const actual = reviews.ask(trace)
			if (existing) {
				expect(actual.id).toBe(existing.id)
				return existing
			}
			expect(cases.some((c) => c.id === actual.id)).toBe(false)
			const c: Case = {
				trace: actual.traceId,
				id: actual.id,
				fingerprint,
				state: 'open',
				revision: 0,
				mark: null,
				tabs: [0, 0],
			}
			cases.push(c)
			return c
		}
		async function edit(c: Case, tab: number, action: Edit) {
			const revision = c.tabs[tab]!
			const accept =
				revision === c.revision &&
				(action.kind === 'withdraw' ? c.state === 'sent' : c.state === 'open')
			expect(await f.post(c.trace, { ...action, revision })).toBe(
				accept ? 204 : 409,
			)
			if (accept) {
				if (action.kind === 'hand') c.state = 'sent'
				if (action.kind === 'withdraw') c.state = 'open'
				if (action.kind === 'mark')
					c.mark =
						action.verdict || action.note
							? {
									seq: 1,
									pointer: null,
									verdict: action.verdict,
									note: action.note,
								}
							: null
				c.revision++
			}
			c.tabs[tab] = c.revision
		}
		function take(c: Case, expired = false) {
			const available = c.state === 'taken' || (c.state === 'sent' && !expired)
			expect(reviews.take(c.id, expired ? 0 : Infinity)).toEqual(
				available ? (c.mark ? [c.mark] : []) : null,
			)
			if (available && c.state === 'sent') {
				c.state = 'taken'
				c.revision++
			}
		}
		const first = ask('a')
		await edit(first, 0, { kind: 'hand' })
		take(first, true)
		ask('b')
		ask(null)
		ask(null)
		expect(ask('a')).toBe(first)
		take(first)
		first.tabs[1] = first.revision
		await edit(first, 1, { kind: 'withdraw' })
		expect(ask('a')).not.toBe(first)
		for (let i = 0; i < 350; i++) {
			const c = cases[random(cases.length)]!
			const tab = random(2)
			switch (random(9)) {
				case 0:
					ask(random(2) ? 'a' : 'b')
					break
				case 1:
					take(c, true)
					break
				case 2:
					take(c)
					break
				case 3:
					await edit(c, tab, { kind: 'withdraw' })
					break
				case 4:
				case 5:
					await edit(c, tab, { kind: 'hand' })
					break
				case 6:
					c.tabs[tab] = c.revision
					break
				default:
					await edit(c, tab, {
						kind: 'mark',
						seq: 1,
						pointer: null,
						verdict: random(2) ? 'drop' : null,
						note: random(3) ? 'note ' + i : null,
					})
			}
			const page = await f.page(c.trace)
			const r = page.review!
			expect([r.id, r.revision, !!r.handedAt, !!r.takenAt, r.marks]).toEqual([
				c.id,
				c.revision,
				c.state !== 'open',
				c.state === 'taken',
				c.mark ? [c.mark] : [],
			])
			expect(!!reviews.pending(f.board.id)).toBe(
				cases.some((x) => x.state === 'sent'),
			)
		}
	} finally {
		f.close()
	}
}, 15000)
