import { identityOf } from '@celados/pica-core/identity'
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Ledger } from '../src/ledger/ledger.ts'

const folder = mkdtempSync(join(tmpdir(), 'pica-ledger-'))
afterAll(() => rmSync(folder, { recursive: true }))

const sha = 'a'.repeat(64)

describe('job identity', () => {
	const base = { model: 'fal:x', input: { a: 1, b: [true, null] }, take: 0 }

	test('ids are fixed: a change here makes everyone pay again', async () => {
		expect(await identityOf(base)).toMatchInlineSnapshot(`
		  {
		    "id": "job_wwvkjkp2gyk1pc03kmbp341kkk",
		    "identity": "e737394ec287a61b30039d176190339cf3ae89c9a7c15ed34201b9f96540e277",
		    "input": "{"a":1,"b":[true,null]}",
		  }
		`)
	})

	test('key order and what else is known of a file do not matter', async () => {
		const one = await identityOf({
			...base,
			input: { image: { $file: sha }, prompt: 'x' },
		})
		const two = await identityOf({
			...base,
			input: { prompt: 'x', image: { $file: sha, extra: { width: 3 } } },
		})
		expect(two).toEqual(one)
	})

	test('model, input and take each make another job', async () => {
		const ids = await Promise.all(
			[
				base,
				{ ...base, model: 'pica:x' },
				{ ...base, input: { ...base.input, a: 2 } },
				{ ...base, take: 1 },
			].map(async (request) => (await identityOf(request)).id),
		)
		expect(new Set(ids).size).toBe(4)
	})
})

async function send(
	ledger: Ledger,
	take: number,
	to: { model: string; input: { prompt: string } },
) {
	const request = { model: 'fal:x', input: { prompt: 'cat' }, take }
	const claim = ledger.claim({
		job: await identityOf(request),
		request,
		provider: 'fal:main',
		price: null,
		budget: { perRunNanoUsd: 1, perDayNanoUsd: 1, dayStart: 0 },
		runId: 'run_1',
		owner: process.pid,
		replaces: null,
		now: 1,
	})
	if (claim.kind !== 'claimed') throw new Error(claim.kind)
	const sending = { owner: process.pid, sentAt: 1 }
	ledger.send(claim.attempt.id, to, sending, false)
	return { id: claim.attempt.id, sending }
}

describe('one ledger, several processes', () => {
	test('of many that claim the same job at once, one gets it', async () => {
		const procs = Array.from({ length: 6 }, () =>
			Bun.spawn({
				cmd: [
					process.execPath,
					join(import.meta.dir, 'claim-worker.ts'),
					join(folder, 'ledger.db'),
				],
				stdout: 'pipe',
				stderr: 'pipe',
			}),
		)
		const said = await Promise.all(
			procs.map(async (proc) => {
				const [out, err] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
				])
				return out.trim() || err
			}),
		)
		expect(said.toSorted()).toEqual([
			'claimed',
			'taken',
			'taken',
			'taken',
			'taken',
			'taken',
		])
	})

	test.each([
		{ owner: process.pid, sentAt: 2 },
		{ owner: process.pid + 1, sentAt: 1 },
	])('a late refusal cannot cancel a later send (%j)', async (latest) => {
		const ledger = new Ledger(':memory:')
		const wire = { model: 'x', input: { prompt: 'cat' } }
		const { id, sending } = await send(ledger, 0, wire)
		ledger.unknown(id, sending)
		ledger.send(id, wire, latest, true)
		const refusal = { kind: 'busy', message: 'unavailable' } as const
		ledger.refused(id, refusal, sending, 3)
		expect(ledger.attempt(id)?.state).toBe('sending')
		ledger.refused(id, refusal, latest, 4)
		expect(ledger.attempt(id)?.state).toBe('failed')
	})

	test('sees that another attempt is sending the very same request', async () => {
		const ledger = new Ledger(join(folder, 'same-request.db'))
		const wire = { model: 'x', input: { prompt: 'cat' } }
		const lost = await send(ledger, 0, wire)
		ledger.unknown(lost.id, lost.sending)
		await send(ledger, 1, { ...wire, input: { prompt: 'dog' } })
		expect(ledger.sameRequestInFlight(lost.id, wire)).toBe(false)

		const other = await send(ledger, 2, wire)
		expect(ledger.sameRequestInFlight(lost.id, wire)).toBe(true)
		ledger.accepted(other.id, { id: 'req_1' })
		expect(ledger.sameRequestInFlight(lost.id, wire)).toBe(false)
	})

	test('migrates a v1 ledger to v2 with file_copies intact', () => {
		const path = join(folder, 'v1-ledger.db')
		const raw = new Database(path, { create: true })
		raw.run(`
			CREATE TABLE jobs (id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, model TEXT NOT NULL, input TEXT NOT NULL, take INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
			CREATE TABLE attempts (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), provider TEXT NOT NULL, run_id TEXT NOT NULL, owner INTEGER NOT NULL, state TEXT NOT NULL, wire TEXT, request_id TEXT, ticket TEXT, draft TEXT, result TEXT, failure TEXT, trouble TEXT, rate_card TEXT, quote TEXT, quoted_nano_usd INTEGER NOT NULL, cost_nano_usd INTEGER, claimed_at INTEGER NOT NULL, sent_at INTEGER, settled_at INTEGER, dismissed_at INTEGER) STRICT;
			CREATE TABLE files (sha256 TEXT PRIMARY KEY, content_type TEXT NOT NULL, bytes INTEGER NOT NULL, width INTEGER, height INTEGER, duration_seconds REAL, fps REAL, source_url TEXT, created_at INTEGER NOT NULL) STRICT;
			INSERT INTO files VALUES ('${sha}', 'image/png', 42, 1, 1, NULL, NULL, NULL, 1000);
			PRAGMA user_version = 1;
		`)
		raw.close()

		// Read-only open still works before migration.
		const ro = new Ledger(path, { readOnly: true })
		expect(ro.file(sha)?.size).toBe(42)

		// Writable open migrates v1 -> v2 and supports file_copies.
		const rw = new Ledger(path)
		expect(rw.uncopiedFiles('r2:acct/bucket')).toEqual([sha])
		rw.addCopy(sha, 'r2:acct/bucket', 2000)
		expect(rw.hasCopy(sha, 'r2:acct/bucket')).toBe(true)
		expect(rw.uncopiedFiles('r2:acct/bucket')).toEqual([])
	})
})
