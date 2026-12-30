// The built CLI against a fake fal that counts what it was charged for.
import type { ReplHost } from '@celados/argc-repl'

import { createCli, defineBase } from '@celados/argc'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import * as v from 'valibot'

import { executeRunTurn } from '../src/commands/run.ts'
import { SCHEMA, SCHEMA_VERSION } from '../src/ledger/schema.ts'
import { FakeFal } from './fake-fal.ts'
import { fromFile } from './from-file.ts'

const BIN = join(import.meta.dir, '..', 'dist', 'pica')
const PRELOAD = join(import.meta.dir, 'fal-preload.ts')
const PIXEL = readFileSync(join(import.meta.dir, 'pixel.png'))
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
	options: {
		stdin?: string
		wait?: number
		env?: Record<string, string>
	} = {},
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
				...options.env,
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
		return { stdout, stderr, text: stdout + stderr, code }
	})()
	return { proc, done }
}

const pica = async (...args: string[]) => await start(args).done

async function script(code: string) {
	writeFileSync(join(dir, 'script.js'), code)
	return await pica('run', ...fromFile('script.js'))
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
		const killed = start(['run', ...fromFile('script.js')])
		await fal.received(1)
		await Bun.sleep(300)
		killed.proc.kill('SIGKILL')
		await killed.done
		fal[fault] = false
		expect(await pica('run', ...fromFile('script.js'))).toMatchObject({
			code: 0,
		})
		expect(fal.sent).toHaveLength(2)
	})

	test('shares its jobs with another run at the same time', async () => {
		writeFileSync(join(dir, 'script.js'), TWO_STEPS)
		const runs = await Promise.all([
			pica('run', ...fromFile('script.js')),
			pica('run', ...fromFile('script.js')),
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
		const run = await start(['run', '--code', '-'], { stdin: code, wait: 1 })
			.done
		expect(run.code).toBe(1)
		expect(run.text).toContain('PENDING')
		const file = /pica run --code - < '?([^\s'"]+\.js)/u.exec(run.text)?.[1]
		expect(file).toBeDefined()
		fal.working = false
		const again = await pica('run', ...fromFile(file!))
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

describe('how a script comes in and migration from the old command', () => {
	test('stdin --code, { code: { ref } }, positional hints, and the old command hint', async () => {
		writeFileSync(join(dir, 'script.js'), '1 + 1')
		expect(
			(await start(['run', '--code', '-'], { stdin: '1 + 1' }).done).text,
		).toBe('2\n')
		expect(await pica('run', ...fromFile('script.js'))).toMatchObject({
			code: 0,
			stdout: '2\n',
		})
		for (const command of ['run', 'plan'])
			expect(await pica(command, 'script.js')).toMatchObject({
				code: 64,
				text: expect.stringContaining(
					`pica ${command} --code - < script.js`,
				) as string,
			})
		expect((await pica('job.wait', 'job_a', 'job_b')).text).toContain(
			'pica job.wait --jobs job_a --jobs job_b',
		)

		// Old command name gives the equivalent `pica run …` in one line.
		const oldStdin = await pica('repl', '--code', '-')
		expect(oldStdin.code).toBe(64)
		expect(oldStdin.stdout).toContain('pica run --code -')
		expect(oldStdin.stdout).toContain('did_you_mean: run')

		const oldFile = await pica('repl', 'clip.js')
		expect(oldFile.code).toBe(64)
		expect(oldFile.stdout).toContain('pica run --code - < clip.js')

		const oldBare = await pica('repl')
		expect(oldBare.code).toBe(64)
		expect(oldBare.stdout).toContain('pica run --code - < script.js')

		const oldQuoted = await pica('repl', '--code', '1 + 1')
		expect(oldQuoted.code).toBe(64)
		expect(oldQuoted.stdout).toContain("pica run --code '1 + 1'")

		const oldDoc = await pica('@doc.peek', 'commands.md::repl')
		expect(oldDoc.code).toBe(64)
		expect(oldDoc.stdout).toContain('commands.md::run')

		// `pica run --help` no longer carries REPL boilerplate (`_` is always undefined).
		const help = await pica('run', '--help')
		expect(help.code).toBe(0)
		expect(help.stdout).toContain('pica run --code - < clip.js')
		expect(help.stdout).not.toContain('always undefined')
	})
})

describe('run command parity with createRepl', () => {
	test('caps large output and spills the full result into cache/pica/out/run', async () => {
		const code = `Array.from({ length: 400 }, (_, i) => ({ index: i, label: 'item-' + i + '-' + 'x'.repeat(40) }))`
		const run = await start(['run', '--code', '-'], {
			stdin: code,
			env: { ARGC_MAX_ROWS: '25', ARGC_MAX_BYTES: '2048' },
		}).done
		expect(run.code).toBe(0)
		expect(run.stdout).toContain('$pica:')
		expect(run.stdout).toContain('io:')
		const match = /out:\s+"?([^\s"#]+\.yaml)"?/u.exec(run.stdout)
		expect(match).not.toBeNull()
		// Shown as `~/…` when the temp folder is inside home, as on CI.
		const spillPath = match![1]!.replace(/^~(?=\/)/u, homedir())
		expect(spillPath).toContain(join('cache', 'pica', 'out', 'run'))
		expect(existsSync(spillPath)).toBe(true)
		const full = readFileSync(spillPath, 'utf8')
		expect(full).toContain('index: 399')
	})

	test('writes per-run audit records to ~/.cache/pica/run/exec_<n>.yaml', async () => {
		const first = await start(['run', '--code', '-'], {
			stdin: "console.log('hi'); ({ ok: 1 })",
		}).done
		expect(first.code).toBe(0)
		const second = await start(['run', '--code', '-'], {
			stdin: '2 + 2',
		}).done
		expect(second.code).toBe(0)

		const recordDir = join(dir, 'cache', 'pica', 'run')
		expect(existsSync(join(dir, 'cache', 'pica', 'repl'))).toBe(false)
		expect(readdirSync(recordDir).sort()).toEqual([
			'exec_1.yaml',
			'exec_2.yaml',
		])
		const firstRecord = readFileSync(join(recordDir, 'exec_1.yaml'), 'utf8')
		expect(firstRecord).toContain('code:')
		expect(firstRecord).toContain('ok: 1')
		expect(firstRecord).toContain('hi')
	})

	test('exit codes: 0 on success, 64 on syntax/lint admission errors, 1 on execution errors without session boilerplate', async () => {
		const ok = await start(['run', '--code', '-'], { stdin: '40 + 2' }).done
		expect(ok).toMatchObject({ code: 0, stdout: '42\n', stderr: '' })

		const syntax = await start(['run', '--code', '-'], {
			stdin: 'const = 1',
		}).done
		expect(syntax.code).toBe(64)
		expect(syntax.stdout).toContain('SYNTAX_ERROR')
		expect(syntax.stderr).toBe('')

		const lint = await start(['run', '--code', '-'], {
			stdin: 'Date.now()',
		}).done
		expect(lint.code).toBe(64)
		expect(lint.stdout).toContain('LINT_DENIED')
		expect(lint.stderr).toBe('')

		const guestErr = await start(['run', '--code', '-'], {
			stdin: "throw new Error('boom')",
		}).done
		expect(guestErr.code).toBe(1)
		expect(guestErr.stderr).toContain('GUEST_ERROR')
		expect(guestErr.stderr).toContain('boom')
		expect(guestErr.stderr).not.toContain('Inspect `_`')
		expect(guestErr.stderr).not.toContain('commit: committed')
	})

	test('endGraceMs lets an in-flight submit finish receiving its receipt after a sibling ends the turn', async () => {
		// Longer than abortGraceMs (250 ms), shorter than endGraceMs (turnMs).
		fal.submitDelayMs = 600
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal } from '@celados/pica/config'
export default definePica({
	providers: [fal({ apiKey: 'env:FAL_KEY' })],
	budget: { perRunUsd: 0.015 },
})`,
		)
		const run = await script(`
await Promise.all([
	generate('fal:acme/draw', { prompt: 'slow receipt' }),
	generate('fal:acme/edit', { prompt: 'over budget', image_url: file('https://v3.fal.media/ref.png') }),
])`)
		expect(run.code).toBe(1)
		expect(run.stderr).toContain('BUDGET_EXCEEDED')
		expect(fal.sent).toHaveLength(1)

		// The first job must have finished saving its receipt and settling (not left sending/unknown).
		const rows = await pica(
			'query',
			'--sql',
			'SELECT j.prompt, a.state FROM jobs j JOIN attempts a ON a.job = j.id',
		)
		expect(rows.code).toBe(0)
		expect(rows.stdout).toContain('slow receipt')
		expect(rows.stdout).toContain('state: done')
	})

	test('discloses $pica.effects on write effects and failure recovery', async () => {
		const host: ReplHost<void> = {
			guest: {
				prelude: `const emit = () => __async('emit')`,
				effectOf: () => 'write',
				async dispatch(_op, _args, call) {
					const reservation = call.effect({
						op: 'vendor.submit',
						summary: { model: 'fal:acme/draw' },
					})
					reservation.dispatch(() => {})
					throw new Error('connection dropped')
				},
			},
		}
		const base = defineBase({ jsonSchema: toStandardJsonSchema })
		const app = createCli(
			{
				run: base.command(
					{ input: v.object({ code: v.string() }) },
					async ({ input, io }) =>
						await executeRunTurn(input.code, io, host, {
							outDir: () => join(dir, 'effects-records'),
						}),
				),
			},
			{ name: 'pica', version: '3.0.0' },
		)

		let stderr = ''
		const origWrite = process.stderr.write.bind(process.stderr)
		process.stderr.write = ((chunk: string | Uint8Array) => {
			stderr +=
				typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString()
			return true
		}) as typeof process.stderr.write
		let exitCode: number
		try {
			exitCode = await app.run(['run', '--code', 'await emit()'])
		} finally {
			process.stderr.write = origWrite
		}

		expect(exitCode).toBe(1)
		expect(stderr).toContain('$pica:')
		expect(stderr).toContain('effects:')
		expect(stderr).toContain('unknown vendor.submit model=fal:acme/draw')
		expect(stderr).toContain('1 write(s) unknown')
	})

	test('keeps pica as the root binding so `const run = ...` and `typeof run` match 2.0.0', async () => {
		const assigned = await script(`
const run = await generate('fal:acme/draw', { prompt: 'a boat' })
run.id`)
		expect(assigned.code).toBe(0)
		expect(assigned.stdout).toMatch(/job_[0-9a-z]{26}/u)

		const checked = await script(`
const job = await generate('fal:acme/draw', { prompt: typeof run })
job.id`)
		expect(checked.code).toBe(0)
		expect(fal.sent.map((each) => each.input.prompt)).toEqual([
			'a boat',
			'undefined',
		])
	})

	test('runs statelessly without saving a session snapshot when holding a 6M-char local value', async () => {
		const res = await script(`
const big = 'x'.repeat(6_000_000)
const job = await generate('fal:acme/draw', { prompt: 'size ' + big.length })
job.id`)
		expect(res.code).toBe(0)
		expect(res.stdout).toMatch(/job_[0-9a-z]{26}/u)
		expect(res.stderr).not.toContain('SNAPSHOT_FAILED')
		expect(fal.sent).toHaveLength(1)
	})
})

describe('2.0.0 ledger compatibility', () => {
	// Golden v2.0.0 identity for `{ model: 'fal:acme/draw', input: { prompt: 'a boat' }, take: 0 }`
	const JOB_ID = 'job_vne542chhd7wf4ve93zdv8g1vf'
	const IDENTITY =
		'dd5c5209918b4fc7936e48fedda201dbe7be5505083cf50d9fdc6ed2143acc5f'

	function initV2Ledger(): Database {
		const home = join(dir, 'home')
		mkdirSync(home, { recursive: true })
		const db = new Database(join(home, 'ledger.db'))
		db.run('PRAGMA journal_mode = WAL')
		db.run('PRAGMA foreign_keys = ON')
		db.run(SCHEMA)
		db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`)
		return db
	}

	test('hits a job finished under 2.0.0 at zero cost with zero vendor requests', async () => {
		const sha256 = createHash('sha256').update(PIXEL).digest('hex')
		const fileFolder = join(dir, 'home', 'files', sha256.slice(0, 2))
		mkdirSync(fileFolder, { recursive: true })
		writeFileSync(join(fileFolder, `${sha256}.png`), PIXEL)

		const db = initV2Ledger()
		const now = Date.now()
		db.query(
			'INSERT INTO files (sha256, content_type, bytes, width, height, source_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
		).run(sha256, 'image/png', PIXEL.byteLength, 1, 1, null, now)
		db.query(
			'INSERT INTO jobs (id, identity, model, input, take, created_at) VALUES (?, ?, ?, ?, ?, ?)',
		).run(JOB_ID, IDENTITY, 'fal:acme/draw', '{"prompt":"a boat"}', 0, now)
		db.query(
			`INSERT INTO attempts (
				id, job_id, provider, run_id, owner, state, wire, request_id, ticket, draft, result,
				quoted_nano_usd, cost_nano_usd, claimed_at, sent_at, settled_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'att_legacy_done_1',
			JOB_ID,
			'fal:main',
			'run_legacy_2_0_0',
			1,
			'done',
			'{"prompt":"a boat"}',
			'req_legacy_done_1',
			JSON.stringify({
				endpoint: 'acme/draw',
				requestId: 'req_legacy_done_1',
				statusUrl:
					'https://queue.fal.run/acme/draw/requests/req_legacy_done_1/status',
				responseUrl:
					'https://queue.fal.run/acme/draw/requests/req_legacy_done_1',
			}),
			JSON.stringify({ data: { images: [{ $output: 0 }] }, files: [] }),
			JSON.stringify({ images: [{ $file: sha256 }] }),
			10_000_000,
			10_000_000,
			now,
			now,
			now,
		)
		db.close()

		const res = await script(
			`await generate('fal:acme/draw', { prompt: 'a boat' })`,
		)
		expect(res.code).toBe(0)
		expect(res.stdout).toContain(`job: ${JOB_ID}`)
		expect(fal.sent).toHaveLength(0)

		const count = await pica(
			'query',
			'--sql',
			'SELECT count(*) AS attempts FROM attempts',
		)
		expect(count.stdout).toContain('attempts: 1')
	})

	test('picks up a PENDING job left by 2.0.0 with no second vendor request', async () => {
		// Pre-register the in-flight request that 2.0.0 already submitted to fal.
		fal.sent.push({
			id: 'req_legacy_pending_1',
			endpoint: 'acme/draw',
			input: { prompt: 'a boat' },
			at: new Date().toISOString(),
		})

		const db = initV2Ledger()
		const now = Date.now()
		db.query(
			'INSERT INTO jobs (id, identity, model, input, take, created_at) VALUES (?, ?, ?, ?, ?, ?)',
		).run(JOB_ID, IDENTITY, 'fal:acme/draw', '{"prompt":"a boat"}', 0, now)
		db.query(
			`INSERT INTO attempts (
				id, job_id, provider, run_id, owner, state, wire, request_id, ticket,
				quoted_nano_usd, claimed_at, sent_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'att_legacy_pending_1',
			JOB_ID,
			'fal:main',
			'run_legacy_2_0_0',
			1,
			'accepted',
			'{"prompt":"a boat"}',
			'req_legacy_pending_1',
			JSON.stringify({
				endpoint: 'acme/draw',
				requestId: 'req_legacy_pending_1',
				statusUrl:
					'https://queue.fal.run/acme/draw/requests/req_legacy_pending_1/status',
				responseUrl:
					'https://queue.fal.run/acme/draw/requests/req_legacy_pending_1',
			}),
			10_000_000,
			now,
			now,
		)
		db.close()

		const res = await script(
			`await generate('fal:acme/draw', { prompt: 'a boat' })`,
		)
		expect(res.code).toBe(0)
		expect(res.stdout).toContain(`job: ${JOB_ID}`)
		// Still only the pre-existing request: no second POST was sent.
		expect(fal.sent.map((each) => each.id)).toEqual(['req_legacy_pending_1'])

		const state = await pica('query', '--sql', 'SELECT id, state FROM attempts')
		expect(state.code).toBe(0)
		expect(state.stdout).toContain('att_legacy_pending_1')
		expect(state.stdout).toContain('state: done')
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
		const pending = await start(['run', ...fromFile('script.js')], { wait: 1 })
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
