#!/usr/bin/env bun
// `mutants.ts` proves the safeguards somebody thought of. This breaks every
// condition and every early return of a file, one at a time, and lists what no
// test noticed: a list to read, not a gate. Much of it is wording or cannot
// matter; what touches money, a receipt or a retry wants a test.
// `bun run automutants fal/src/client.ts fal/test [<test> …]`, paths from `packages/`.
import { availableParallelism } from 'node:os'
import { join } from 'node:path'

const packages = join(import.meta.dir, '../..')
const [file, ...tests] = process.argv.slice(2)
if (!file || tests.length === 0) {
	console.error('usage: bun run automutants <file> <test> [<test> …]')
	process.exit(2)
}
const source = await Bun.file(join(packages, file)).text()

/** Each way of breaking a line: what to look for, and what to put there. */
const BREAKS: readonly [RegExp, string][] = [
	[/ === /gu, ' !== '],
	[/ !== /gu, ' === '],
	[/ && /gu, ' || '],
	[/ \|\| /gu, ' && '],
	[/ \?\? /gu, ' && '],
	[/ < /gu, ' >= '],
	[/ <= /gu, ' > '],
	[/ > /gu, ' <= '],
	[/ >= /gu, ' < '],
	[/\btrue\b/gu, 'false'],
	[/\bfalse\b/gu, 'true'],
	[/\bif \((?!!)/gu, 'if (!'],
	[/^\t+(?:await )?(?:ledger|this\.#o\.ledger)\.\w+\(.*\)$/gu, ''],
	[/^\t+(?:throw|return) (?!\().*[^({[,]$/gu, ''],
]

type Mutant = { line: number; was: string; text: string }
const mutants: Mutant[] = []
let typeDepth = 0
source.split('\n').forEach((line, index) => {
	// Types are gone at run time, and comments never were there.
	if (/^(?:export )?type .*[={]$/u.test(line)) typeDepth = 1
	if (typeDepth > 0) {
		if (/^(?:\}|\t?\| .*\}$|$)/u.test(line)) typeDepth = 0
		return
	}
	if (/^\s*(?:\/\/|\/?\*|import |export type )/u.test(line)) return
	for (const [find, put] of BREAKS)
		for (const match of line.matchAll(find)) {
			// `if (!a) …` needs its whole condition, which may end on another line.
			const closed =
				put !== 'if (!' || /^\s*(?:\} else )?if \(\w[^()]*\)/u.test(line)
			if (!closed) continue
			const end = match.index + match[0].length
			const text =
				put === 'if (!'
					? line.replace(/if \(([^()]*)\)/u, 'if (!($1))')
					: line.slice(0, match.index) + put + line.slice(end)
			mutants.push({ line: index + 1, was: line, text })
		}
})

const lines = source.split('\n')
const queue = [...mutants]
const missed: Mutant[] = []

/** Whether the tests pass with this text in the file's place. */
async function passes(text: string) {
	const run = Bun.spawn(
		[
			'bun',
			'test',
			'--bail',
			'--timeout',
			'10000',
			'--preload',
			join(import.meta.dir, '../../testkit/test/own-home.ts'),
			'--preload',
			join(import.meta.dir, 'mutate.ts'),
			...tests,
		],
		{
			cwd: packages,
			env: {
				...process.env,
				PICA_MUTANT: JSON.stringify({ file, find: source, put: text }),
			},
			stdout: 'ignore',
			stderr: 'ignore',
			timeout: 60_000,
		},
	)
	return (await run.exited) === 0
}

async function next(): Promise<void> {
	const mutant = queue.shift()
	if (!mutant) return
	const broken = lines.with(mutant.line - 1, mutant.text).join('\n')
	if (await passes(broken)) missed.push(mutant)
	await next()
}

// Tests that fail anyway would notice everything.
if (!(await passes(source))) {
	console.error('These tests do not pass as it is.')
	process.exit(2)
}
await Promise.all(
	Array.from(
		{ length: Math.max(1, Math.floor(availableParallelism() / 2)) },
		next,
	),
)
for (const { line, was, text } of missed.toSorted((a, b) => a.line - b.line))
	console.log(
		`${file}:${line}\n  - ${was.trim()}\n  + ${text.trim() || '(nothing)'}`,
	)
console.log(`\n${mutants.length - missed.length} of ${mutants.length} noticed`)
