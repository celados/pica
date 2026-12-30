// `pica` as a cold agent finds it on PATH: the built CLI, with every call and
// what it answered written down.
import { appendFileSync } from 'node:fs'

import type { Call } from './tasks.ts'

const { PICA_EXAM_CLI, PICA_EXAM_LOG } = process.env
const argv = process.argv.slice(2)
const start = Date.now()
const stdin = argv.includes('-') ? await Bun.stdin.text() : null
const run = Bun.spawnSync([process.execPath, PICA_EXAM_CLI!, ...argv], {
	stdin: stdin === null ? 'ignore' : new TextEncoder().encode(stdin),
	stdout: 'pipe',
	stderr: 'pipe',
})
const call: Call = {
	argv,
	stdin,
	code: run.exitCode ?? 1,
	ms: Date.now() - start,
	out: `${run.stderr.toString()}${run.stdout.toString()}`,
}
appendFileSync(PICA_EXAM_LOG!, `${JSON.stringify(call)}\n`)
process.stderr.write(run.stderr)
process.stdout.write(run.stdout)
process.exit(call.code)
