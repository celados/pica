#!/usr/bin/env bun
// Waits for GitHub Actions and says how they ended: README.md. Run it in the
// background; its exit is what wakes you.
import { parseArgs } from 'node:util'

import { failure } from './failure'
import { listen, read } from './gh'

const NAME = 'celados/pica'
const REPO = `repos/${NAME}`
const EXIT = { ok: 0, failed: 1, timeout: 2, closed: 3, conflict: 5, usage: 64 }
// While events arrive, reading is only there to make GitHub compute
// `mergeable`, which it does when asked, and to survive a missed event.
const WITH_EVENTS_MS = 60_000
const WITHOUT_EVENTS_MS = 20_000
const PASSED = new Set(['success', 'skipped', 'neutral'])

type Pull = {
	state: string
	merged: boolean
	draft: boolean
	merge_commit_sha: string | null
	mergeable: boolean | null
	html_url: string
	head: { sha: string; ref: string }
	base: { ref: string }
}
type Run = {
	id: number
	name: string
	status: string
	conclusion: string | null
	event: string
	html_url: string
	workflow_id: number
	created_at: string
	run_started_at?: string
}

function usage(): never {
	console.error(
		'usage: bun tooling/ci/wait.ts (--pr <number> | --commit <full sha on main>) [--timeout <minutes>]',
	)
	process.exit(EXIT.usage)
}
function options() {
	try {
		const { values } = parseArgs({
			options: {
				pr: { type: 'string' },
				commit: { type: 'string' },
				timeout: { type: 'string', default: '28' },
			},
		})
		return values
	} catch {
		return usage()
	}
}
const { pr, commit, timeout } = options()
if (
	(pr === undefined) === (commit === undefined) ||
	!/^\d+$/.test(pr ?? '1') ||
	!/^[0-9a-f]{40}$/.test(commit ?? '0'.repeat(40)) ||
	!(Number(timeout) > 0)
)
	usage()

const events = pr ? listen(`https://github.com/${NAME}/pull/${pr}`) : undefined
function finish(code: number, line: string): never {
	say(line)
	events?.stop()
	process.exit(code)
}
let last = ''
function say(line: string) {
	if (line !== last)
		console.log(`${new Date().toISOString().slice(11, 19)} ${line}`)
	last = line
}
process.once('SIGINT', () => finish(130, 'interrupted'))
process.once('SIGTERM', () => finish(143, 'stopped'))

/** Each workflow's latest run on a commit: a newer one replaces the older. */
async function latest(sha: string, event: string) {
	const { workflow_runs } = await read<{ workflow_runs: Run[] }>(
		`${REPO}/actions/runs?head_sha=${sha}&per_page=100`,
	)
	const started = (run: Run) => run.run_started_at ?? run.created_at
	const runs = new Map<number, Run>()
	for (const run of workflow_runs) {
		// The hourly catalog also runs on main's tip; it is not this change's.
		if (run.event !== event) continue
		const kept = runs.get(run.workflow_id)
		if (!kept || started(run) > started(kept)) runs.set(run.workflow_id, run)
	}
	return [...runs.values()]
}

/** Ends the wait on a failure; otherwise whether everything has passed. */
async function settled(sha: string, event: string) {
	const runs = await latest(sha, event)
	const at = sha.slice(0, 7)
	const failed = runs.filter(
		(run) => run.status === 'completed' && !PASSED.has(run.conclusion ?? ''),
	)
	if (failed.length) {
		for (const run of failed) {
			say(`${run.name} ${run.conclusion} on ${at} (${run.html_url})`)
			console.log(await failure(REPO, run.id))
		}
		finish(EXIT.failed, `failed: ${failed.map((r) => r.name).join(', ')}`)
	}
	const open = runs.filter((run) => run.status !== 'completed')
	const names = (list: Run[]) =>
		list
			.map((run) => `${run.name} (${run.conclusion ?? run.status})`)
			.join(', ')
	if (runs.length && !open.length) return names(runs)
	say(
		runs.length
			? `${at} waiting: ${names(open)}`
			: `${at} no workflow has started yet`,
	)
	return undefined
}

async function lookAtPull() {
	const pull = await read<Pull>(`${REPO}/pulls/${pr}`)
	if (pull.merged)
		finish(
			EXIT.ok,
			`merged as ${pull.merge_commit_sha}; next: bun tooling/ci/wait.ts --commit ${pull.merge_commit_sha}`,
		)
	if (pull.state !== 'open') finish(EXIT.closed, 'closed without merging')
	// Right after a push the pull request still describes the commit before,
	// conflict included; the branch itself has already moved.
	const branch = pull.head.ref.split('/').map(encodeURIComponent).join('/')
	const tip = (
		await read<{ object: { sha: string } }>(`${REPO}/git/ref/heads/${branch}`)
	).object.sha
	if (tip !== pull.head.sha)
		return say(`${tip.slice(0, 7)} was pushed; GitHub is still reading it`)
	// Actions does not run on a conflicted pull request: waiting would be for
	// checks that never start.
	if (pull.mergeable === false)
		finish(
			EXIT.conflict,
			`conflict: ${tip.slice(0, 7)} does not merge into ${pull.base.ref}. Merge origin/${pull.base.ref} into ${pull.head.ref}, resolve, push, then wait again`,
		)
	const passed = await settled(tip, 'pull_request')
	if (!passed) return
	if (pull.mergeable === null)
		return say(`${passed}; GitHub is still checking for conflicts`)
	finish(
		EXIT.ok,
		`passed: ${passed}; ${pull.draft ? 'a draft' : 'ready to merge'} at ${tip}`,
	)
}

async function lookAtCommit(sha: string) {
	const passed = await settled(sha, 'push')
	if (passed) finish(EXIT.ok, `passed: ${passed} at ${sha}`)
}

const deadline = Date.now() + Number(timeout) * 60_000
// Attached before the first read, so nothing falls between the two.
if (events) await events.next(5_000)
let told = false
for (;;) {
	try {
		await (commit ? lookAtCommit(commit) : lookAtPull())
	} catch (error) {
		// Not being able to ask is not an answer: ask again.
		say(`gh: ${(error as Error).message}`)
	}
	const left = deadline - Date.now()
	if (left <= 0)
		finish(EXIT.timeout, `not settled after ${timeout} minutes; last: ${last}`)
	if (events && !events.live() && !told) {
		told = true
		say(`no event stream (${events.why()}); reading every 20 seconds instead`)
	}
	if (events?.live()) await events.next(Math.min(WITH_EVENTS_MS, left))
	else await Bun.sleep(Math.min(WITHOUT_EVENTS_MS, left))
}
