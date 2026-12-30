// The built CLI with two Higgsfield accounts, through a fake `mcpx`.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FakeFal } from './fake-fal.ts'
import { fromFile } from './from-file.ts'

const BIN = join(import.meta.dir, '..', 'dist', 'pica')
const PRELOAD = join(import.meta.dir, 'fal-preload.ts')

let cdn: FakeFal
let dir: string

beforeEach(() => {
	cdn = new FakeFal()
	dir = mkdtempSync(join(tmpdir(), 'pica-hf-'))
	mkdirSync(join(dir, 'bin'))
	symlinkSync(join(import.meta.dir, 'fake-mcpx.ts'), join(dir, 'bin', 'mcpx'))
	writeFileSync(join(dir, 'mcpx.log'), '')
	writeFileSync(
		join(dir, 'pica.config.ts'),
		`import { definePica, higgsfield } from '@celados/pica/config'
export default definePica({ providers: [
	higgsfield({ account: 'one', usdPerCredit: 0.04 }),
	higgsfield({ account: 'two', usdPerCredit: 0.04 }),
] })`,
	)
	writeFileSync(
		join(dir, 'script.js'),
		`const job = await generate('hf:draw', { prompt: 'a boat' })
await job.pull('./out')
job`,
	)
})

afterEach(() => {
	cdn.stop()
	rmSync(dir, { recursive: true, force: true })
})

async function pica(args: string[], env: Record<string, string> = {}) {
	const proc = Bun.spawn(
		[process.execPath, '--preload', PRELOAD, BIN, ...args],
		{
			cwd: dir,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			env: {
				...process.env,
				PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
				PICA_HOME: join(dir, 'home'),
				XDG_CACHE_HOME: join(dir, 'cache'),
				PICA_TEST_FAL: cdn.url,
				PICA_TEST_MCPX_LOG: join(dir, 'mcpx.log'),
				PICA_WAIT_SECONDS: '15',
				...env,
			},
		},
	)
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])
	return { text: stdout + stderr, code }
}

/** Accounts that were asked to generate, in order. */
const generated = () =>
	readFileSync(join(dir, 'mcpx.log'), 'utf8')
		.split('\n')
		.filter((line) => line.endsWith('generate_image'))
		.map((line) => line.split(' ')[0])

test('one image is made once, paid in credits, and the preview is not a result', async () => {
	expect(await pica(['plan', ...fromFile('script.js')])).toMatchObject({
		code: 0,
		text: expect.stringContaining('$0.02'),
	})
	expect(generated()).toEqual([])
	const first = await pica(['repl', ...fromFile('script.js')])
	expect(first).toMatchObject({ code: 0 })
	expect(first.text).toContain('costUsd: 0.01')
	expect(
		readdirSync(join(dir, 'out')).filter((f) => f.endsWith('.png')),
	).toHaveLength(1)
	expect(await pica(['repl', ...fromFile('script.js')])).toMatchObject({
		code: 0,
	})
	expect(generated()).toEqual(['one'])
})

test('the second account takes over when the first has no credits', async () => {
	const run = await pica(['repl', ...fromFile('script.js')], {
		PICA_TEST_HF_BROKE: 'one',
	})
	expect(run).toMatchObject({ code: 0 })
	expect(generated()).toEqual(['one', 'two'])
	// The one that made it reads it back, and nobody makes it again.
	expect(await pica(['repl', ...fromFile('script.js')])).toMatchObject({
		code: 0,
	})
	expect(generated()).toEqual(['one', 'two'])
})

test('an account with too few credits is passed over before anything is sent', async () => {
	const env = { PICA_TEST_HF_POOR: 'one' }
	expect(await pica(['repl', ...fromFile('script.js')], env)).toMatchObject({
		code: 0,
	})
	expect(generated()).toEqual(['two'])
	const poor = await pica(['repl', ...fromFile('script.js')], {
		...env,
		PICA_HOME: join(dir, 'other'),
		PICA_TEST_HF_BROKE: 'two',
	})
	expect(poor.text).toContain('ACCOUNT_REFUSED')
	expect(poor.text).toContain('it costs 0.5, 0.1 are left')
})

test('an account too poor for one job still takes the next, and says so when it is the only one', async () => {
	writeFileSync(
		join(dir, 'two.js'),
		`await generate('hf:draw', { prompt: 'a huge boat' })
await generate('hf:draw', { prompt: 'a boat' })`,
	)
	const run = await pica(['repl', ...fromFile('two.js')], {
		PICA_TEST_HF_RICH: 'two',
	})
	expect(run).toMatchObject({ code: 0 })
	expect(generated()).toEqual(['two', 'one'])

	const none = await pica(['repl', ...fromFile('two.js')], {
		PICA_HOME: join(dir, 'other'),
	})
	expect(none.text).toContain('ACCOUNT_REFUSED')
	expect(none.text).toContain('hf:two: Not enough credits: it costs 124')
	expect(generated()).toEqual(['two', 'one'])
})

test("a signed-out account stands in nobody's way", async () => {
	const env = { PICA_TEST_HF_SIGNED_OUT: 'one' }
	expect(
		(await pica(['query', '--sql', "SELECT spec('hf:draw')"], env)).text,
	).toContain('rawUrl: File')
	expect((await pica(['plan', ...fromFile('script.js')], env)).text).toContain(
		'$0.02',
	)
	expect(await pica(['repl', ...fromFile('script.js')], env)).toMatchObject({
		code: 0,
	})
	expect(generated()).toEqual(['two'])
})

test('a lost answer goes to no other account, and a person is asked to look', async () => {
	const run = await pica(['repl', ...fromFile('script.js')], {
		PICA_TEST_HF_DEAF: 'one',
	})
	expect(run.code).not.toBe(0)
	expect(run.text).toContain('CHECK_BY_HAND')
	expect(run.text).toContain('pica job.retry --attempt att_')
	expect((await pica(['repl', ...fromFile('script.js')])).text).toContain(
		'CHECK_BY_HAND',
	)
	expect(generated()).toEqual(['one'])
})
