import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mcpxCall } from '../src/mcpx.ts'

// Subprocess tests for `mcpxCall` using a local fake `mcpx` script run via
// `process.execPath`: zero real mcpx, zero network.

let tempDir: string
let fakeScript: string

const FAKE_MCPX_SOURCE = `
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const stdin = readFileSync(0, 'utf8')
const mode = process.env.FAKE_MCPX_MODE || 'ok'
const dumpDir = process.env.FAKE_MCPX_DIR || ''

if (dumpDir) {
	writeFileSync(join(dumpDir, 'last-stdin.js'), stdin, 'utf8')
}

if (mode === 'ok') {
	process.stdout.write([
		'$mcpx:',
		'  notices:',
		'    - higgsfield.models_explore ran as account acct-a',
		'output:',
		'  id: nano_banana_3',
		'  output_type: image',
		'',
	].join('\\n'))
	process.exit(0)
}

if (mode === 'truncated') {
	const outFile = join(dumpDir, 'exec_99.yaml')
	writeFileSync(outFile, [
		'output:',
		'  id: seedance_2_6',
		'  credits: 35',
		'',
	].join('\\n'), 'utf8')
	process.stdout.write([
		'$mcpx:',
		'  truncated:',
		'    parts: [output]',
		'    outFile: ' + JSON.stringify(outFile),
		'',
	].join('\\n'))
	process.exit(0)
}

if (mode === 'tool_error') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: MCP_TOOL_ERROR',
		'    message: "[account acct-a] Model not found: bad_id"',
		'  effects:',
		'    - unknown higgsfield.generate_image server=higgsfield tool=generate_image',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'reauth') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: REAUTH_REQUIRED',
		'    message: "higgsfield must sign in again"',
		'  effects:',
		'    - rejected higgsfield.generate_image not_sent',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'unknown_account') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: MCP_CALL_FAILED',
		"    message: 'Unknown account ghost for higgsfield.'",
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'connect_refused') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: MCP_CALL_FAILED',
		'    message: "ECONNREFUSED connecting to https://mcp.example.test"',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'server_unreachable') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: SERVER_UNREACHABLE',
		'    message: "higgsfield could not list its tools"',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'server_not_found') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: SERVER_NOT_FOUND',
		'    message: "No MCP server named higgsfield is registered."',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'invalid_args') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: INVALID_ARGUMENTS',
		'    message: "input.params.prompt expected string"',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'exit64') {
	process.stdout.write([
		'$mcpx:',
		'  error:',
		'    code: LINT_DENIED',
		'    message: "Syntax rejected"',
		'',
	].join('\\n'))
	process.exit(64)
}

if (mode === 'timeout') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: MCP_TIMEOUT',
		'    message: "Runtime Call timed out."',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'econnreset') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: MCP_CALL_FAILED',
		'    message: "[account acct-a] ECONNRESET: The socket connection was closed unexpectedly."',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'hang') {
	setTimeout(() => process.exit(0), 60_000)
}
`

beforeAll(async () => {
	tempDir = await mkdtemp(join(tmpdir(), 'pica-hf-mcpx-'))
	fakeScript = join(tempDir, 'fake-mcpx.mjs')
	await writeFile(fakeScript, FAKE_MCPX_SOURCE, 'utf8')
})

afterAll(async () => {
	await rm(tempDir, { recursive: true, force: true })
})

function makeCall(mode: string, account = 'acct-a') {
	return mcpxCall({
		account,
		bin: process.execPath,
		argsPrefix: [fakeScript],
		env: { FAKE_MCPX_MODE: mode, FAKE_MCPX_DIR: tempDir },
	})
}

describe('mcpxCall subprocess transport', () => {
	test('sends code on stdin with explicit account and parses YAML envelope + truncated outFile', async () => {
		const callOk = makeCall('ok', 'acct-a')
		const res = await callOk(
			'models_explore',
			{ action: 'get', model_id: 'nano_banana_3' },
			AbortSignal.timeout(5000),
		)
		expect(res).toEqual({
			kind: 'ok',
			value: { id: 'nano_banana_3', output_type: 'image' },
		})

		const sentCode = await Bun.file(join(tempDir, 'last-stdin.js')).text()
		expect(sentCode).toContain('mcpx.higgsfield.models_explore(')
		expect(sentCode).toContain('{ account: "acct-a" }')

		const callTrunc = makeCall('truncated', 'acct-a')
		const truncRes = await callTrunc(
			'estimate_video_cost',
			{ params: { model: 'seedance_2_6' } },
			AbortSignal.timeout(5000),
		)
		expect(truncRes).toEqual({
			kind: 'ok',
			value: { id: 'seedance_2_6', credits: 35 },
		})
	})

	test('keeps tool_error, not_run (auth/missing/connect/invalid), and uncertain strictly separate', async () => {
		const toolErr = await makeCall('tool_error')(
			'generate_image',
			{},
			AbortSignal.timeout(5000),
		)
		expect(toolErr.kind).toBe('tool_error')

		const reauth = await makeCall('reauth')(
			'generate_image',
			{},
			AbortSignal.timeout(5000),
		)
		expect(reauth).toMatchObject({
			kind: 'not_run',
			reason: 'auth',
			code: 'REAUTH_REQUIRED',
		})

		const unknownAcct = await makeCall('unknown_account')(
			'generate_image',
			{},
			AbortSignal.timeout(5000),
		)
		expect(unknownAcct).toMatchObject({
			kind: 'not_run',
			reason: 'auth',
			code: 'MCP_CALL_FAILED',
		})

		const refused = await makeCall('connect_refused')(
			'generate_image',
			{},
			AbortSignal.timeout(5000),
		)
		expect(refused).toMatchObject({
			kind: 'not_run',
			reason: 'connect',
			code: 'MCP_CALL_FAILED',
		})

		const unreachable = await makeCall('server_unreachable')(
			'generate_image',
			{},
			AbortSignal.timeout(5000),
		)
		expect(unreachable).toMatchObject({
			kind: 'not_run',
			reason: 'connect',
			code: 'SERVER_UNREACHABLE',
		})

		const noServer = await makeCall('server_not_found')(
			'generate_image',
			{},
			AbortSignal.timeout(5000),
		)
		expect(noServer).toMatchObject({
			kind: 'not_run',
			reason: 'missing',
			code: 'SERVER_NOT_FOUND',
		})

		const badArgs = await makeCall('invalid_args')(
			'generate_image',
			{},
			AbortSignal.timeout(5000),
		)
		expect(badArgs).toMatchObject({
			kind: 'not_run',
			reason: 'invalid',
			code: 'INVALID_ARGUMENTS',
		})

		const exit64 = await makeCall('exit64')(
			'generate_image',
			{},
			AbortSignal.timeout(5000),
		)
		expect(exit64).toMatchObject({
			kind: 'not_run',
			reason: 'invalid',
			code: 'LINT_DENIED',
		})

		const timedOut = await makeCall('timeout')(
			'generate_image',
			{},
			AbortSignal.timeout(5000),
		)
		expect(timedOut).toMatchObject({
			kind: 'uncertain',
			code: 'MCP_TIMEOUT',
		})

		const reset = await makeCall('econnreset')(
			'generate_image',
			{},
			AbortSignal.timeout(5000),
		)
		expect(reset).toMatchObject({
			kind: 'uncertain',
			code: 'MCP_CALL_FAILED',
		})
	})

	test('reports ENOENT as not_run(missing), pre-abort as not_run, and mid-flight abort as uncertain', async () => {
		const missingBin = mcpxCall({
			account: 'acct-a',
			bin: join(tempDir, 'definitely-missing-mcpx-bin'),
		})
		const missingRes = await missingBin(
			'models_explore',
			{},
			AbortSignal.timeout(5000),
		)
		expect(missingRes).toMatchObject({
			kind: 'not_run',
			reason: 'missing',
			code: 'ENOENT',
		})

		const preAborted = new AbortController()
		preAborted.abort()
		const preRes = await makeCall('ok')('models_explore', {}, preAborted.signal)
		expect(preRes).toMatchObject({ kind: 'not_run' })

		const midFlight = new AbortController()
		const promise = makeCall('hang')('generate_image', {}, midFlight.signal)
		setTimeout(() => midFlight.abort(), 100)
		const midRes = await promise
		expect(midRes).toMatchObject({ kind: 'uncertain', code: 'ABORTED' })
	})
})
