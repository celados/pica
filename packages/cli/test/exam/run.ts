#!/usr/bin/env bun
// The cold exam: agents that know nothing of Pica do real tasks with the built
// CLI, each in an empty folder with its own ledger. It spends real money, a few
// cents, held by the budget below. `bun run exam [task …] [--by helium,opus]`.
import { createHash } from 'node:crypto'
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { parseArgs } from 'node:util'

import { reviewPlan } from './person.ts'
import { type Answer, type Call, TASKS } from './tasks.ts'
import { startKilnFakeServer } from './vendor-fake.ts'

const CLI = join(import.meta.dir, '../../dist/pica')
const HOME = homedir()
const LIMIT_MS = 10 * 60_000
const AT_ONCE = 4

/** Two model families: what trips only one of them is a habit, not the tool. */
const AGENTS: Record<string, string> = {
	helium: 'gemini-helium-high',
	opus: 'claude-opus-5-5-medium',
}

const { values, positionals } = parseArgs({
	args: process.argv.slice(2),
	allowPositionals: true,
	options: { by: { type: 'string', default: Object.keys(AGENTS).join(',') } },
})
const tasks = TASKS.filter(
	(each) => positionals.length === 0 || positionals.includes(each.name),
)

const root = mkdtempSync('/tmp/pica-exam-')
const clean = (env: Record<string, string>) => ({
	HOME,
	PATH: process.env.PATH!,
	USER: process.env.USER!,
	LANG: 'en_US.UTF-8',
	...env,
})

const configOf = (
	perRunUsd: number,
) => `import shared from '${HOME}/.pica/pica.config.ts'

export default { ...shared, budget: { perRunUsd: ${perRunUsd}, perDayUsd: 0.15 } }
`

const query = (home: string, sql: string) => {
	const { stdout } = Bun.spawnSync(
		[process.execPath, CLI, 'query', '--sql', sql],
		{
			env: clean({
				PICA_HOME: home,
				PICA_CACHE_DIR: join(HOME, '.cache/pica'),
			}),
		},
	)
	return (
		Bun.YAML.parse(stdout.toString()) as { rows: Record<string, unknown>[] }
	).rows
}
const paidIn = (home: string) => {
	const [row] = query(
		home,
		'SELECT count(*) AS count, coalesce(sum(cost_usd), 0) AS usd FROM attempts',
	)
	return row as Answer['paid']
}

/** One picture made before anyone asked, for the tasks about past work. */
function makePast(): string {
	const home = join(root, 'past')
	mkdirSync(home)
	writeFileSync(join(home, 'pica.config.ts'), configOf(0.01))
	const run = Bun.spawnSync([process.execPath, CLI, 'run', '--code', '-'], {
		stdin: new TextEncoder().encode(
			"await generate('fal:fal-ai/flux/schnell', { prompt: 'a sailing boat at dawn' })",
		),
		env: clean({ PICA_HOME: home, PICA_CACHE_DIR: join(HOME, '.cache/pica') }),
	})
	if (run.exitCode !== 0) throw new Error(run.stderr.toString())
	return home
}

/** agy reads the user's own instructions from its home: give it one without. */
function bareHome(): string {
	const home = join(root, 'agy-home')
	mkdirSync(join(home, '.gemini'), { recursive: true })
	for (const name of ['antigravity', 'antigravity-cli', 'settings.json'])
		symlinkSync(join(HOME, '.gemini', name), join(home, '.gemini', name))
	return home
}

const past = tasks.some((each) => each.setup?.past || each.setup?.photo)
	? makePast()
	: ''
const agyHome = bareHome()

async function sit(agent: string, task: (typeof TASKS)[number]) {
	const place = join(root, `${task.name}-${agent}`)
	const [work, home, bin] = ['work', 'home', 'bin'].map((each) =>
		join(place, each),
	) as [string, string, string]
	for (const each of [work, bin]) mkdirSync(each, { recursive: true })
	if (task.setup?.past) cpSync(past, home, { recursive: true })
	else mkdirSync(home)
	const fakeServer = task.setup?.fakeVendor ? startKilnFakeServer() : null
	try {
		if (fakeServer) {
			writeFileSync(
				join(home, 'pica.config.ts'),
				`export default { budget: { perRunUsd: ${task.setup?.perRunUsd ?? 0.5}, perDayUsd: 1 } }\n`,
			)
			writeFileSync(join(work, 'kiln-api.md'), fakeServer.apiDoc)
		} else {
			writeFileSync(
				join(home, 'pica.config.ts'),
				configOf(task.setup?.perRunUsd ?? 0.06),
			)
		}
		if (task.setup?.photo) {
			const [file] = query(past, 'SELECT path FROM files')
			copyFileSync(String(file!.path), join(work, 'photo.jpg'))
		}
		const log = join(place, 'calls.jsonl')
		const setting = {
			HOME,
			PATH: process.env.PATH!,
			PICA_HOME: home,
			PICA_CACHE_DIR: join(HOME, '.cache/pica'),
			PICA_EXAM_CLI: CLI,
			PICA_EXAM_LOG: log,
			PICA_LIVE: task.setup?.review ? '1' : '0',
			...(task.setup?.waitSeconds
				? { PICA_WAIT_SECONDS: String(task.setup.waitSeconds) }
				: {}),
			...(fakeServer ? { KILN_API_KEY: fakeServer.apiKey } : {}),
		}
		writeFileSync(
			join(bin, 'pica'),
			`#!/bin/sh\nexec env ${Object.entries(setting)
				.map(([key, value]) => `${key}='${value}'`)
				.join(
					' ',
				)} '${process.execPath}' '${join(import.meta.dir, 'shim.ts')}' "$@"\n`,
		)
		chmodSync(join(bin, 'pica'), 0o755)

		const before = task.setup?.past ? paidIn(home) : { count: 0, usd: 0 }
		const start = Date.now()
		const proc = Bun.spawn(
			[
				'agy',
				...['--model', AGENTS[agent]!, '--output-format', 'stream-json'],
				...['--no-server', '--new-project', '--disable-slash-commands'],
				'--dangerously-skip-permissions',
				'-p',
				`${task.ask}\n\nUse the \`pica\` command line tool, which is installed and set up; start with \`pica --help\`. Work only in this folder. Do not look for its source code, and do not search the web about it. No one can answer questions.`,
			],
			{
				cwd: work,
				env: clean({
					PATH: `${bin}${delimiter}${process.env.PATH}`,
					HOME: agyHome,
					...(fakeServer ? { KILN_API_KEY: fakeServer.apiKey } : {}),
				}),
				stdin: 'ignore',
				stdout: Bun.file(join(place, 'trace.jsonl')),
				stderr: Bun.file(join(place, 'trace.err')),
				timeout: LIMIT_MS,
			},
		)
		await Promise.all([
			proc.exited,
			task.setup?.review ? reviewPlan(home, proc.exited) : undefined,
		])
		const minutes = (Date.now() - start) / 60_000
		const calls = existsSync(log)
			? readFileSync(log, 'utf8')
					.trim()
					.split('\n')
					.map((line) => JSON.parse(line) as Call)
			: []
		const after = paidIn(home)
		const files = readdirSync(work, { recursive: true, encoding: 'utf8' })
		const teapotFile = files.find((f) =>
			/^teapot\.(?:png|jpe?g|webp)$/u.test(f),
		)
		const savedFileSha256 = teapotFile
			? createHash('sha256')
					.update(readFileSync(join(work, teapotFile)))
					.digest('hex')
			: null
		const answer: Answer = {
			text: lastWords(readFileSync(join(place, 'trace.jsonl'), 'utf8')),
			files,
			calls,
			paid: {
				count: after.count - before.count,
				usd: Math.round((after.usd - before.usd) * 1e6) / 1e6,
			},
			...(fakeServer ? { fake: fakeServer.observe(savedFileSha256) } : {}),
		}
		const held = task.expect(answer)
		const errors = calls.filter((each) => each.code !== 0)
		writeFileSync(join(place, 'answer.md'), answer.text)
		return {
			task: task.name,
			agent,
			missed: Object.keys(held).filter((each) => !held[each]),
			calls: calls.length,
			errors: errors.map(
				(each) => /code: (\w+)/u.exec(each.out)?.[1] ?? `exit ${each.code}`,
			),
			readKb: Math.round(
				calls.reduce((sum, each) => sum + each.out.length, 0) / 1024,
			),
			minutes: Math.round(minutes * 10) / 10,
			usd: answer.paid.usd,
		}
	} finally {
		fakeServer?.stop()
	}
}

/** The final message of either agent's stream. */
function lastWords(trace: string): string {
	for (const line of trace.trim().split('\n').toReversed()) {
		if (!line.startsWith('{')) continue
		const event = JSON.parse(line) as { type?: string; result?: unknown }
		if (event.result === undefined) continue
		const { result } = event
		if (typeof result === 'string') return result
		const { response, text } = result as { response?: string; text?: string }
		return response ?? text ?? JSON.stringify(result)
	}
	return ''
}

const queue = values.by
	.split(',')
	.flatMap((agent) => tasks.map((task) => ({ agent, task })))
const rows: Awaited<ReturnType<typeof sit>>[] = []
await Promise.all(
	Array.from({ length: AT_ONCE }, async () => {
		for (let next = queue.shift(); next; next = queue.shift()) {
			const row = await sit(next.agent, next.task)
			rows.push(row)
			console.log(
				`${row.missed.length ? 'missed' : 'ok    '}  ${row.task} · ${row.agent}: ${row.calls} calls, ${row.readKb} KB read, ${row.minutes} min, $${row.usd}${row.errors.length ? `; errors: ${row.errors.join(', ')}` : ''}${row.missed.length ? `\n        not: ${row.missed.join('; ')}` : ''}`,
			)
		}
	}),
)
writeFileSync(join(root, 'result.json'), JSON.stringify(rows, null, '\t'))
console.log(
	`\n${rows.filter((each) => each.missed.length === 0).length} of ${rows.length} passed. Calls, answers and traces: ${root}`,
)
