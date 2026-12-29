import { identityOf } from '@celados/pica-core/identity'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
})
