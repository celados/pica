import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mcpxCall } from '../src/mcpx.ts'
import { unwrapRawMcpResult } from '../src/transport.ts'

// Subprocess tests for `mcpxCall` using a local fake `mcpx` script run via
// `process.execPath`: zero real mcpx, zero network.

let tempDir: string
let fakeScript: string

const FAKE_MCPX_SOURCE = `
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const stdin = readFileSync(0, 'utf8')
const mode = process.env.FAKE_MCPX_MODE || 'ok_text_json'
const dumpDir = process.env.FAKE_MCPX_DIR || ''

if (dumpDir) {
	writeFileSync(join(dumpDir, 'last-stdin.js'), stdin, 'utf8')
}

if (mode === 'ok_text_json') {
	process.stdout.write(JSON.stringify({
		$mcpx: { notices: ['tripo.tripo_list_model_tasks ran as account acct-a'] },
		output: {
			content: [{ type: 'text', text: JSON.stringify({ id: 'nano_banana_3', output_type: 'image' }) }],
		},
	}))
	process.exit(0)
}

if (mode === 'ok_structured') {
	process.stdout.write(JSON.stringify({
		$mcpx: { notices: [] },
		output: {
			structuredContent: { task_id: 't_structured', credits: 20 },
			content: [{ type: 'text', text: 'fallback text' }],
		},
	}))
	process.exit(0)
}

if (mode === 'ok_multipart') {
	process.stdout.write(JSON.stringify({
		$mcpx: { notices: [] },
		output: {
			content: [
				{ type: 'text', text: '{"part":1}' },
				{ type: 'text', text: 'plain line' },
			],
		},
	}))
	process.exit(0)
}

if (mode === 'truncated') {
	const outFile = join(dumpDir, 'exec_99.yaml')
	writeFileSync(outFile, JSON.stringify({
		output: {
			content: [{ type: 'text', text: JSON.stringify({ id: 'seedance_2_6', credits: 35 }) }],
		},
	}), 'utf8')
	process.stdout.write([
		'$mcpx:',
		'  truncated:',
		'    parts: [output]',
		'    outFile: ' + JSON.stringify(outFile),
		'',
	].join('\\n'))
	process.exit(0)
}

if (mode === 'raw_tool_error') {
	process.stdout.write(JSON.stringify({
		$mcpx: {
			effects: ['unknown tripo.tripo_get_model_task server=tripo tool=tripo_get_model_task account=acct-a'],
		},
		output: {
			content: [{ type: 'text', text: '{"code":"not_found","message":"Task not found"}' }],
			isError: true,
		},
	}))
	process.exit(0)
}

if (mode === 'reauth_rejected') {
	process.stderr.write([
		'mcpx: tripo: refreshing OAuth token',
		'$mcpx:',
		'  error:',
		'    code: REAUTH_REQUIRED',
		'    message: "tripo must sign in again"',
		'  effects:',
		'    - rejected tripo.tripo_text_to_model not_sent',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'misfit_rejected') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: INVALID_ARGUMENTS',
		'    message: "input.context is required"',
		'  effects:',
		'    - rejected tripo.tripo_text_to_model not_sent',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'unknown_account_with_effect') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: MCP_CALL_FAILED',
		'    message: "Unknown account nobody for tripo."',
		'  effects:',
		'    - unknown tripo.tripo_export_model server=tripo tool=tripo_export_model account=nobody',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'connect_refused_message') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: MCP_CALL_FAILED',
		'    message: "ECONNREFUSED connecting to https://mcp.example.test"',
		'  effects:',
		'    - unknown tripo.tripo_text_to_model server=tripo tool=tripo_text_to_model account=acct-a',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'server_unreachable_no_effect') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: SERVER_UNREACHABLE',
		'    message: "tripo could not list its tools"',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'server_unreachable_with_unknown_effect') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: SERVER_UNREACHABLE',
		'    message: "connection dropped"',
		'  effects:',
		'    - unknown tripo.tripo_text_to_model server=tripo tool=tripo_text_to_model',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'server_not_found') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: SERVER_NOT_FOUND',
		'    message: "No MCP server named tripo is registered."',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'unknown_tool') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: UNKNOWN_TOOL',
		'    message: "Unknown tool nope"',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'invalid_args') {
	process.stderr.write([
		'$mcpx:',
		'  error:',
		'    code: INVALID_ARGUMENTS',
		'    message: "input.prompt expected string"',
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
		'  effects:',
		'    - unknown tripo.tripo_text_to_model server=tripo tool=tripo_text_to_model',
		'',
	].join('\\n'))
	process.exit(1)
}

if (mode === 'hang') {
	setTimeout(() => process.exit(0), 60_000)
}
`

beforeAll(async () => {
	tempDir = await mkdtemp(join(tmpdir(), 'pica-mcpx-'))
	fakeScript = join(tempDir, 'fake-mcpx.mjs')
	await writeFile(fakeScript, FAKE_MCPX_SOURCE, 'utf8')
})

afterAll(async () => {
	await rm(tempDir, { recursive: true, force: true })
})

function makeCall(mode: string, server = 'tripo', account = 'acct-a') {
	return mcpxCall({
		server,
		account,
		bin: process.execPath,
		argsPrefix: [fakeScript],
		env: { FAKE_MCPX_MODE: mode, FAKE_MCPX_DIR: tempDir },
	})
}

describe('mcpxCall subprocess transport (receipt-only, raw)', () => {
	test('sends explicit server, account, and raw: true; unwraps structuredContent, JSON text, multipart, and truncated outFile', async () => {
		const res = await makeCall('ok_text_json')(
			'tripo_list_model_tasks',
			{ page_size: 1 },
			AbortSignal.timeout(5000),
		)
		expect(res).toEqual({
			kind: 'ok',
			value: { id: 'nano_banana_3', output_type: 'image' },
		})

		const sentCode = await Bun.file(join(tempDir, 'last-stdin.js')).text()
		expect(sentCode).toContain('mcpx.tripo.tripo_list_model_tasks(')
		expect(sentCode).toContain('{ account: "acct-a", raw: true }')

		expect(
			await makeCall('ok_structured')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toEqual({
			kind: 'ok',
			value: { task_id: 't_structured', credits: 20 },
		})

		expect(
			await makeCall('ok_multipart')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toEqual({
			kind: 'ok',
			value: [{ part: 1 }, 'plain line'],
		})

		expect(
			await makeCall('truncated')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toEqual({
			kind: 'ok',
			value: { id: 'seedance_2_6', credits: 35 },
		})
	})

	test('raw tool error (exit 0, isError: true) returns tool_error with verbatim vendor text', async () => {
		const res = await makeCall('raw_tool_error')(
			'tripo_get_model_task',
			{ task_id: 'missing' },
			AbortSignal.timeout(5000),
		)
		expect(res).toEqual({
			kind: 'tool_error',
			message: '{"code":"not_found","message":"Task not found"}',
		})
	})

	test('receipt-only classification: never trusts error message text when receipt is unknown or missing', async () => {
		// Unknown account with unknown effect receipt -> MUST be uncertain (never retried blindly)
		expect(
			await makeCall('unknown_account_with_effect')(
				'tripo_export_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toMatchObject({ kind: 'uncertain', code: 'MCP_CALL_FAILED' })

		// ECONNREFUSED in error message with unknown effect -> MUST be uncertain (no message regexes!)
		expect(
			await makeCall('connect_refused_message')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toMatchObject({ kind: 'uncertain', code: 'MCP_CALL_FAILED' })

		// Even SERVER_UNREACHABLE with an unknown effect receipt for this tool -> MUST be uncertain
		expect(
			await makeCall('server_unreachable_with_unknown_effect')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toMatchObject({ kind: 'uncertain', code: 'SERVER_UNREACHABLE' })

		// REAUTH_REQUIRED with rejected ... not_sent receipt -> not_run(auth)
		expect(
			await makeCall('reauth_rejected')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toMatchObject({
			kind: 'not_run',
			reason: 'auth',
			code: 'REAUTH_REQUIRED',
		})

		// The receipt says it was not sent, the code says why: no use in asking again.
		expect(
			await makeCall('misfit_rejected')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toMatchObject({ kind: 'not_run', reason: 'invalid' })

		// Pre-dispatch codes with NO effect receipt -> not_run
		expect(
			await makeCall('server_not_found')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toMatchObject({
			kind: 'not_run',
			reason: 'missing',
			code: 'SERVER_NOT_FOUND',
		})
		expect(
			await makeCall('unknown_tool')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toMatchObject({
			kind: 'not_run',
			reason: 'missing',
			code: 'UNKNOWN_TOOL',
		})
		expect(
			await makeCall('invalid_args')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toMatchObject({
			kind: 'not_run',
			reason: 'invalid',
			code: 'INVALID_ARGUMENTS',
		})
		expect(
			await makeCall('server_unreachable_no_effect')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toMatchObject({
			kind: 'not_run',
			reason: 'connect',
			code: 'SERVER_UNREACHABLE',
		})
		expect(
			await makeCall('exit64')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toMatchObject({
			kind: 'not_run',
			reason: 'invalid',
			code: 'LINT_DENIED',
		})

		// Timeout -> uncertain
		expect(
			await makeCall('timeout')(
				'tripo_text_to_model',
				{},
				AbortSignal.timeout(5000),
			),
		).toMatchObject({ kind: 'uncertain', code: 'MCP_TIMEOUT' })
	})

	test('ENOENT (no pid) is not_run(missing), pre-abort is not_run, mid-flight abort is uncertain', async () => {
		const missingBin = mcpxCall({
			server: 'tripo',
			account: 'acct-a',
			bin: join(tempDir, 'definitely-missing-mcpx-bin'),
		})
		expect(
			await missingBin('tripo_list_model_tasks', {}, AbortSignal.timeout(5000)),
		).toMatchObject({
			kind: 'not_run',
			reason: 'missing',
			code: 'ENOENT',
		})

		const preAborted = new AbortController()
		preAborted.abort()
		expect(
			await makeCall('ok_text_json')(
				'tripo_list_model_tasks',
				{},
				preAborted.signal,
			),
		).toMatchObject({ kind: 'not_run' })

		const midFlight = new AbortController()
		const promise = makeCall('hang')(
			'tripo_text_to_model',
			{},
			midFlight.signal,
		)
		setTimeout(() => midFlight.abort(), 100)
		expect(await promise).toMatchObject({ kind: 'uncertain', code: 'ABORTED' })
	})

	test('unwrapRawMcpResult handles edge cases consistently', () => {
		expect(unwrapRawMcpResult({ content: [] })).toEqual({
			kind: 'ok',
			value: undefined,
		})
		expect(
			unwrapRawMcpResult({
				isError: true,
				structuredContent: { code: 'bad' },
			}),
		).toEqual({
			kind: 'tool_error',
			message: '{"code":"bad"}',
		})
		expect(unwrapRawMcpResult('plain')).toEqual({ kind: 'ok', value: 'plain' })
	})
})
