// The built CLI against a fake fal that counts what it was charged for.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FakeFal } from './fake-fal.ts'
import { fromFile } from './from-file.ts'

const BIN = join(import.meta.dir, '..', 'dist', 'pica')
const PRELOAD = join(import.meta.dir, 'fal-preload.ts')
const KEY = 'key-that-must-not-be-shown'

const TWO_STEPS = `
const still = await generate('fal:acme/draw', { prompt: 'a boat' })
const edit = await generate('fal:acme/edit', {
	prompt: 'at night', image_url: still.result.images[0],
})
await edit.pull('./out')
edit
`

let fal: FakeFal
let dir: string

beforeEach(() => {
	fal = new FakeFal()
	dir = mkdtempSync(join(tmpdir(), 'pica-'))
})

afterEach(() => {
	fal.stop()
	rmSync(dir, { recursive: true, force: true })
})

function start(
	args: string[],
	options: { stdin?: string; wait?: number } = {},
) {
	const proc = Bun.spawn(
		[process.execPath, '--preload', PRELOAD, BIN, ...args],
		{
			cwd: dir,
			stdin: new Blob([options.stdin ?? '']),
			stdout: 'pipe',
			stderr: 'pipe',
			env: {
				...process.env,
				PICA_HOME: join(dir, 'home'),
				XDG_CACHE_HOME: join(dir, 'cache'),
				PICA_TEST_FAL: fal.url,
				PICA_WAIT_SECONDS: String(options.wait ?? 20),
				FAL_KEY: KEY,
			},
		},
	)
	const done = (async () => {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		])
		expect(stdout + stderr).not.toContain(KEY)
		return { text: stdout + stderr, code }
	})()
	return { proc, done }
}

const pica = async (...args: string[]) => await start(args).done

async function script(code: string) {
	writeFileSync(join(dir, 'script.js'), code)
	return await pica('repl', ...fromFile('script.js'))
}

describe('a script that is run again', () => {
	test('returns what is done without a request', async () => {
		const first = await script(TWO_STEPS)
		expect(first).toMatchObject({ code: 0 })
		expect(first.text).toContain('path:')
		const again = await script(TWO_STEPS)
		expect(again).toMatchObject({ code: 0 })
		expect(fal.sent.map((each) => each.endpoint)).toEqual([
			'acme/draw',
			'acme/edit',
		])
		const saved = JSON.parse(
			readFileSync(join(dir, 'out', 'result.json'), 'utf8'),
		) as { result: { images: { path: string }[] } }
		expect(saved.result.images[0]!.path).toBe('images-0.png')
		expect(
			readFileSync(join(dir, 'out', 'images-0.png')).length,
		).toBeGreaterThan(0)
	})

	test.each([
		['while the job runs', 'working'],
		['before the receipt came back', 'mute'],
	] as const)('picks up a run killed %s', async (_, fault) => {
		fal[fault] = true
		writeFileSync(join(dir, 'script.js'), TWO_STEPS)
		const killed = start(['repl', ...fromFile('script.js')])
		await fal.received(1)
		await Bun.sleep(300)
		killed.proc.kill('SIGKILL')
		await killed.done
		fal[fault] = false
		expect(await pica('repl', ...fromFile('script.js'))).toMatchObject({
			code: 0,
		})
		expect(fal.sent).toHaveLength(2)
	})

	test('shares its jobs with another run at the same time', async () => {
		writeFileSync(join(dir, 'script.js'), TWO_STEPS)
		const runs = await Promise.all([
			pica('repl', ...fromFile('script.js')),
			pica('repl', ...fromFile('script.js')),
		])
		expect(runs.map((each) => each.code)).toEqual([0, 0])
		expect(fal.sent).toHaveLength(2)
	})
})

describe('what a script may catch', () => {
	test('not that a job still runs: no fallback is paid, and the hint runs it again', async () => {
		fal.working = true
		const code = `
try { await generate('fal:acme/draw', { prompt: 'slow' }) }
catch { await generate('fal:acme/draw', { prompt: 'fallback' }) }
'finished'`
		const run = await start(['repl', '--code', '-'], { stdin: code, wait: 1 })
			.done
		expect(run.code).toBe(1)
		expect(run.text).toContain('PENDING')
		const file = /pica repl --code - < '?([^\s'"]+\.js)/u.exec(run.text)?.[1]
		fal.working = false
		const again = await pica('repl', ...fromFile(file!))
		expect(again.text).toContain('finished')
		expect(fal.sent.map((each) => each.input.prompt)).toEqual(['slow'])
	})

	test('a job that failed for good, the same way each time', async () => {
		const code = `
let job
try { job = await generate('fal:acme/draw', { prompt: 'refuse me' }) }
catch (error) { console.log(error.code); job = await generate('fal:acme/draw', { prompt: 'fine' }) }
job.id`
		const runs = [await script(code), await script(code)]
		for (const run of runs) {
			expect(run).toMatchObject({ code: 0 })
			expect(run.text).toContain('JOB_FAILED')
		}
		expect(fal.sent.map((each) => each.input.prompt)).toEqual(['fine'])
	})

	test('a model its vendor turned off is named, and a retry is not advised', async () => {
		const run = await script(
			`await generate('fal:acme/draw', { prompt: 'too late' })`,
		)
		expect(run.code).toBe(1)
		expect(run.text).toContain('fal:acme/draw: ')
		expect(run.text).toContain('turned this model off')
		expect(run.text).not.toContain('job.retry')
	})
})

describe('mistakes that would cost money', () => {
	test.each([
		[
			'a wrong parameter',
			`await generate('fal:acme/draw', { promt: 'x' })`,
			'did you mean "prompt"',
		],
		[
			'an unknown model',
			`await generate('fal:acme/none', {})`,
			'MODEL_NOT_FOUND',
		],
		[
			'the clock',
			`await generate('fal:acme/draw', { prompt: 'x' + new Date() })`,
			'the clock',
		],
		[
			'the clock by another name',
			`const { now } = Date; await generate('fal:acme/draw', { prompt: 'x' + now() })`,
			'the clock',
		],
		[
			'random numbers',
			`const d = { Math }; await generate('fal:acme/draw', { prompt: 'x' + d.Math.random() })`,
			'random numbers',
		],
	])('%s is refused before anything is sent', async (_, code, said) => {
		const run = await script(code)
		expect(run.code).not.toBe(0)
		expect(run.text).toContain(said)
		expect(fal.sent).toHaveLength(0)
	})

	test('a whole job passed as a file is explained', async () => {
		const run = await script(`
const still = await generate('fal:acme/draw', { prompt: 'a boat' })
await generate('fal:acme/edit', { prompt: 'x', image_url: still })`)
		expect(run.text).toContain('job.result.<field>')
		expect(fal.sent).toHaveLength(1)
	})

	test('the same request twice is one job, and says how to get another', async () => {
		const run = await script(`
const ask = take => generate('fal:acme/draw', { prompt: 'a boat' }, { take })
const jobs = await Promise.all([ask(0), ask(0), ask(1)])
new Set(jobs.map(job => job.id)).size`)
		expect(run.text).toContain('2')
		expect(run.text).toContain('take: 1')
		expect(fal.sent).toHaveLength(2)
	})
})

describe('pull', () => {
	test('leaves files it did not make, and the inputs of the run', async () => {
		writeFileSync(join(dir, 'mine.png'), 'not a generated picture')
		const over = await script(`
const still = await generate('fal:acme/draw', { prompt: 'a boat' })
await still.assets[0].pull('./mine.png')`)
		expect(over.text).toContain('FILE_EXISTS')
		expect(readFileSync(join(dir, 'mine.png'), 'utf8')).toBe(
			'not a generated picture',
		)
		const wrong = await script(`
const still = await generate('fal:acme/draw', { prompt: 'a boat' })
await still.assets[0].pull('./clip.mp4')`)
		expect(wrong.text).toContain('OUTPUT_TYPE_MISMATCH')
		expect(fal.sent).toHaveLength(1)
	})
})

describe('how a script comes in', () => {
	test('a file on stdin runs; one without a name gets the call that does', async () => {
		writeFileSync(join(dir, 'script.js'), '1 + 1')
		expect(
			(await start(['repl', '--code', '-'], { stdin: '1 + 1' }).done).text,
		).toBe('2\n')
		for (const command of ['repl', 'plan'])
			expect(await pica(command, 'script.js')).toMatchObject({
				code: 64,
				text: expect.stringContaining(
					`pica ${command} --code - < script.js`,
				) as string,
			})
		expect((await pica('job.wait', 'job_a', 'job_b')).text).toContain(
			'pica job.wait --jobs job_a --jobs job_b',
		)
	})
})

describe('commands', () => {
	const ID = /job_[0-9a-z]{26}/u

	test('finish, export, look up and give up on a job', async () => {
		fal.working = true
		writeFileSync(
			join(dir, 'script.js'),
			`await generate('fal:acme/draw', { prompt: 'a boat' })`,
		)
		const pending = await start(['repl', ...fromFile('script.js')], { wait: 1 })
			.done
		const id = ID.exec(pending.text)![0]
		const attempt = /att_[0-9a-f-]{36}/u.exec(pending.text)![0]
		expect((await pica('job.retry', '--attempt', attempt)).text).toContain(
			'still running',
		)

		fal.working = false
		expect((await pica('job.wait')).text).toContain('state: done')
		const pulled = await pica('job.pull', '--jobs', id, '--dir', 'out')
		expect(pulled).toMatchObject({ code: 0 })
		expect(
			readFileSync(join(dir, 'out', id, 'images-0.png')).length,
		).toBeGreaterThan(0)

		const found = await pica(
			'query',
			'--sql',
			`SELECT j.prompt, j.state, j.cost_usd, f.path FROM jobs j
			 JOIN job_files u ON u.job = j.id JOIN files f USING (sha256)`,
		)
		expect(found.text).toContain('a boat')
		expect(found.text).toContain('cost_usd: 0.01')
		expect(
			(await pica('query', '--sql', 'SELECT nope FROM jobs')).text,
		).toContain('SQL_ERROR')
		expect((await pica('job.retry', '--attempt', attempt)).text).toContain(
			'it is done',
		)
		expect(fal.sent).toHaveLength(1)

		// The bytes are fetched again as long as fal has them.
		rmSync(join(dir, 'home', 'files'), { recursive: true })
		expect((await pica('job.retry', '--attempt', attempt)).text).toContain(
			'it is done',
		)
		expect(fal.sent).toHaveLength(1)
	}, 20_000) // Ten processes one after another: slow on a busy machine.

	test('a second account takes over when the first has no money', async () => {
		fal.broke.add(KEY)
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal } from '@celados/pica/config'
export default definePica({ providers: [
	fal({ apiKey: 'env:FAL_KEY' }),
	fal({ account: 'second', apiKey: 'env:XDG_CACHE_HOME' }),
] })`,
		)
		const code = `(await generate('fal:acme/draw', { prompt: 'a boat' })).id`
		expect(await script(code)).toMatchObject({ code: 0 })
		// Whoever made it, it is there for both.
		fal.broke.clear()
		expect(await script(code)).toMatchObject({ code: 0 })
		expect(fal.sent).toHaveLength(1)
		const { text } = await pica(
			'query',
			'--sql',
			'SELECT provider, state, failure_kind FROM attempts ORDER BY claimed_at',
		)
		expect(text).toMatch(/fal:main.*account[^]*fal:second.*done/u)
	})

	test('a budget stops new requests', async () => {
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal } from '@celados/pica/config'
export default definePica({ providers: [fal({ apiKey: 'env:FAL_KEY' })], budget: { perRunUsd: 0.015 } })`,
		)
		const run = await script(`
await generate('fal:acme/draw', { prompt: 'one' })
await generate('fal:acme/draw', { prompt: 'two' })`)
		expect(run.text).toContain('BUDGET_EXCEEDED')
		expect(run.text).toContain('$0.01 of the $0.015 per run')
		expect(fal.sent).toHaveLength(1)
	})
})
