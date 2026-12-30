import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { stepTail } from './failure'

const OLD = '1'.repeat(40)
const NEW = '2'.repeat(40)
const MERGE = '9'.repeat(40)

const dirs: string[] = []
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true })
})

type Replies = Record<string, unknown[]>
type Stream = { events?: number[]; refused?: string }

/** Runs the wait against a `gh` that gives each path's replies in turn, then
 * keeps giving the last. */
async function wait(args: string[], replies: Replies, stream: Stream = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'pica-ci-wait-'))
	dirs.push(dir)
	writeFileSync(
		join(dir, 'gh'),
		`#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stream = ${JSON.stringify(stream)}
if (args[0] === 'event') {
	if (stream.refused) { console.error(stream.refused); process.exit(1) }
	console.error('Listening for events.')
	for (const ms of stream.events ?? []) { await Bun.sleep(ms); console.log('{}') }
	await Bun.sleep(60_000)
}
const path = args.at(-1).replace('repos/celados/pica/', '')
const replies = ${JSON.stringify(replies)}[path]
if (!replies) { console.error('unexpected ' + path); process.exit(1) }
const log = ${JSON.stringify(join(dir, 'asked'))}
const before = existsSync(log) ? readFileSync(log, 'utf8').split('\\n').filter((l) => l === path).length : 0
appendFileSync(log, path + '\\n')
const reply = replies[Math.min(before, replies.length - 1)]
process.stdout.write(typeof reply === 'string' ? reply : JSON.stringify(reply))
`,
		{ mode: 0o755 },
	)
	const child = Bun.spawn(
		[process.execPath, join(import.meta.dir, 'wait.ts'), ...args],
		{
			env: { PATH: `${dir}:/usr/bin:/bin` },
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 15_000,
		},
	)
	const out = await new Response(child.stdout).text()
	return { code: await child.exited, out }
}

const pull = (sha: string, rest: object = {}) => ({
	state: 'open',
	merged: false,
	draft: false,
	merge_commit_sha: null,
	mergeable: true,
	head: { sha, ref: 'feat/x' },
	base: { ref: 'main' },
	...rest,
})
const tip = (sha: string) => ({ object: { sha } })
const run = (id: number, name: string, rest: object = {}) => ({
	id,
	name,
	status: 'completed',
	conclusion: 'success',
	event: 'pull_request',
	html_url: `https://example.test/${id}`,
	workflow_id: name.length,
	created_at: `2026-12-30T00:00:0${id}Z`,
	...rest,
})
const runs = (...workflow_runs: object[]) => ({ workflow_runs })
const RUNS = (sha: string) => `actions/runs?head_sha=${sha}&per_page=100`
const HEAD = 'git/ref/heads/feat/x'

test('a conflict ends the wait: its checks would never start', async () => {
	const { code, out } = await wait(['--pr', '7'], {
		'pulls/7': [pull(NEW, { mergeable: false })],
		[HEAD]: [tip(NEW)],
	})
	expect(code).toBe(5)
	expect(out).toContain('Merge origin/main into feat/x')
})

test('a conflict that appears while the checks run is told by its event', async () => {
	const started = Date.now()
	const { code } = await wait(
		['--pr', '7'],
		{
			'pulls/7': [pull(NEW), pull(NEW, { mergeable: false })],
			[HEAD]: [tip(NEW)],
			[RUNS(NEW)]: [
				runs(run(1, 'CI', { status: 'in_progress', conclusion: null })),
			],
		},
		{ events: [500] },
	)
	expect(code).toBe(5)
	expect(Date.now() - started).toBeLessThan(10_000)
})

test("the last commit's conflict is not the pushed one's", async () => {
	const { code, out } = await wait(
		['--pr', '7'],
		{
			'pulls/7': [pull(OLD, { mergeable: false }), pull(NEW)],
			[HEAD]: [tip(NEW)],
			[RUNS(NEW)]: [runs(run(1, 'CI'))],
		},
		{ events: [500] },
	)
	expect(code).toBe(0)
	expect(out).toContain(`ready to merge at ${NEW}`)
})

test('passed waits for every workflow and for the conflict check', async () => {
	const open = run(2, 'Mutants', { status: 'queued', conclusion: null })
	const { code, out } = await wait(
		['--pr', '7'],
		{
			'pulls/7': [pull(NEW), pull(NEW, { mergeable: null }), pull(NEW)],
			[HEAD]: [tip(NEW)],
			[RUNS(NEW)]: [
				runs(run(1, 'CI'), open),
				runs(run(1, 'CI'), run(2, 'Mutants')),
			],
		},
		{ events: [500, 500] },
	)
	expect(code).toBe(0)
	expect(out).toContain('waiting: Mutants (queued)')
	expect(out).toContain('still checking for conflicts')
	expect(out).toContain('passed: CI (success), Mutants (success)')
})

test('a failure prints the step and its last lines; a replaced run does not count', async () => {
	const { code, out } = await wait(['--pr', '7'], {
		'pulls/7': [pull(NEW)],
		[HEAD]: [tip(NEW)],
		[RUNS(NEW)]: [
			runs(
				run(3, 'CI', { conclusion: 'failure' }),
				run(1, 'CI', { conclusion: 'cancelled' }),
			),
		],
		'actions/runs/3/jobs?per_page=100': [
			{
				jobs: [
					{
						id: 30,
						name: 'check',
						conclusion: 'failure',
						html_url: 'https://example.test/job',
						steps: [{ name: 'bun run check', conclusion: 'failure' }],
					},
				],
			},
		],
		'actions/jobs/30/logs': [
			'a test broke\n##[error]Process completed with exit code 1.\nPost job',
		],
	})
	expect(code).toBe(1)
	expect(out).toContain('check: failure at "bun run check"')
	expect(out).toContain('a test broke')
	expect(out).not.toContain('Post job')
	expect(out).not.toContain('cancelled')
})

test('a merged pull request names the commit to wait for next', async () => {
	const { code, out } = await wait(
		['--pr', '7'],
		{
			'pulls/7': [
				pull(NEW, { merged: true, state: 'closed', merge_commit_sha: MERGE }),
			],
		},
		{ refused: 'HTTP 403: not enabled' },
	)
	expect(code).toBe(0)
	expect(out).toContain(`--commit ${MERGE}`)
})

test('without an event stream it reads on, and says so', async () => {
	const { code, out } = await wait(
		['--pr', '7', '--timeout', '0.02'],
		{
			'pulls/7': [pull(NEW)],
			[HEAD]: [tip(NEW)],
			[RUNS(NEW)]: [runs()],
		},
		{ refused: 'HTTP 403: not enabled' },
	)
	expect(code).toBe(2)
	expect(out).toContain('no event stream (HTTP 403: not enabled)')
	expect(out).toContain('no workflow has started yet')
})

test("a commit's own runs decide, not the schedule's", async () => {
	const { code, out } = await wait(['--commit', MERGE], {
		[RUNS(MERGE)]: [
			runs(
				run(1, 'Release', { event: 'push' }),
				run(2, 'Catalog', { event: 'schedule', conclusion: 'failure' }),
			),
		],
	})
	expect(code).toBe(0)
	expect(out).toContain('passed: Release (success)')
	expect(out).not.toContain('Catalog')
})

test('one of --pr and --commit, and a whole sha', async () => {
	for (const args of [
		[],
		['7'],
		['--pr', '7', '--commit', MERGE],
		['--commit', '9999999'],
	])
		expect((await wait(args, {})).code).toBe(64)
})

test("the log's end is the failing step's, without stamps or colors", () => {
	const log = [
		'##[group]Run bun run check',
		'##[endgroup]',
		'error: broken',
		'##[error]Process completed with exit code 1.',
		'Post job cleanup.',
	]
		.map((line) => `2026-12-30T09:43:02.5114092Z \x1b[36m${line}\x1b[0m`)
		.join('\n')
	expect(stepTail(log)).toBe(
		'error: broken\n##[error]Process completed with exit code 1.',
	)
	expect(stepTail('a\nb\n\nc\n', 2)).toBe('b\nc')
})
