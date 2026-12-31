#!/usr/bin/env bun
// Generic fake `mcpx` subprocess for MCP extension tests.
// Reads `mcpx repl --code -` from stdin, asserts explicit `{ account, raw: true }`,
// forwards `{ server, tool, input, account }` to the test's local bridge URL, and
// replays its `{ exitCode, stdout, stderr }`.

const bridgeUrl = process.env.PICA_FAKE_MCPX_BRIDGE
if (!bridgeUrl) {
	process.stderr.write(
		JSON.stringify({
			$mcpx: {
				error: {
					code: 'SERVER_UNREACHABLE',
					message: 'PICA_FAKE_MCPX_BRIDGE not set',
				},
			},
		}),
	)
	process.exit(1)
}

const code = await Bun.stdin.text()
const match =
	/^return await mcpx\.([a-z][A-Za-z0-9_]{0,47})\.([A-Za-z_$][A-Za-z0-9_$]*)\((.*), \{ account: ("(?:[^"\\]|\\.)*"), raw: true \}\)\n$/su.exec(
		code,
	)

if (!match) {
	process.stderr.write(
		JSON.stringify({
			$mcpx: {
				error: {
					code: 'INVALID_ARGUMENTS',
					message: `Unexpected mcpx repl code (missing explicit account or raw: true): ${code.trim()}`,
				},
			},
		}),
	)
	process.exit(1)
}

const server = match[1]!
const tool = match[2]!
const input = JSON.parse(match[3]!) as Record<string, unknown>
const account = JSON.parse(match[4]!) as string

const res = await fetch(bridgeUrl, {
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify({ server, tool, input, account }),
})
const reply = (await res.json()) as {
	exitCode: number
	stdout?: string
	stderr?: string
}
if (reply.stdout) process.stdout.write(reply.stdout)
if (reply.stderr) process.stderr.write(reply.stderr)
process.exit(reply.exitCode)

export {}
