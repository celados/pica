import { isRecord } from '@celados/pica-core/pointer'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { parse as parseYaml } from 'yaml'

import {
	unwrapRawMcpResult,
	type CallOutcome,
	type McpCall,
} from './transport.ts'

// Subprocess transport invoking `mcpx repl --code -` with code on stdin,
// explicit account binding, and `{ raw: true }` so tool errors carry the
// vendor's raw text without mcpx prefixes.
//
// Classification is receipt-only (proposal 2026-12-31 §6): never infer
// "not sent" from error message text.

const SAFE_SERVER_NAME = /^[a-z][A-Za-z0-9_]{0,47}$/u
const SAFE_TOOL_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/u
const KILL_GRACE_MS = 2_000

const PRE_DISPATCH_INVALID = new Set([
	'INVALID_ARGUMENTS',
	'INVALID_INPUT',
	'LINT_DENIED',
	'BAD_PATH',
])
const PRE_DISPATCH_MISSING = new Set([
	'SERVER_NOT_FOUND',
	'NO_SERVERS',
	'UNKNOWN_TOOL',
	'NO_TOOLS',
])
const PRE_DISPATCH_CONNECT = new Set(['SERVER_UNREACHABLE', 'SCHEMA_CHANGED'])

export type McpxCallOptions = {
	/** Registered mcpx server name (e.g. `'higgsfield'`, `'tripo'`). */
	server: string
	/** Named mcpx account for `server` (always passed explicitly). */
	account: string
	/** Path to the `mcpx` executable (defaults to `'mcpx'`). */
	bin?: string
	/** Optional arguments prepended before `['repl', '--code', '-']`. */
	argsPrefix?: readonly string[]
	/** Working directory for the `mcpx` subprocess. */
	cwd?: string
	/** Environment overrides for the `mcpx` subprocess. */
	env?: Record<string, string | undefined>
}

type ParsedEnvelope = {
	hasHeader: boolean
	header?: Record<string, unknown>
	output?: unknown
	bare?: unknown
}

function parseEnvelope(text: string): ParsedEnvelope | null {
	// mcpx may print progress first (`mcpx: tripo: refreshing OAuth token`).
	const receipt = text.search(/^\$mcpx:/mu)
	const trimmed = (receipt > 0 ? text.slice(receipt) : text).trim()
	if (!trimmed) return null
	try {
		const parsed: unknown = parseYaml(trimmed)
		if (isRecord(parsed) && isRecord(parsed.$mcpx)) {
			return {
				hasHeader: true,
				header: parsed.$mcpx,
				output: parsed.output,
			}
		}
		return { hasHeader: false, bare: parsed }
	} catch {
		return null
	}
}

function extractOutFile(header: Record<string, unknown>): string | null {
	if (
		isRecord(header.truncated) &&
		typeof header.truncated.outFile === 'string' &&
		header.truncated.outFile.length > 0
	) {
		return header.truncated.outFile
	}
	if (
		isRecord(header.io) &&
		typeof header.io.out === 'string' &&
		header.io.out.length > 0
	) {
		return header.io.out
	}
	return null
}

/**
 * Effect receipt lines in `$mcpx.effects` that refer to `(server, tool)`.
 * Examples:
 * - `"unknown tripo.tripo_export_model server=tripo tool=tripo_export_model account=nobody"`
 * - `"rejected higgsfield.generate_image not_sent"`
 */
function effectsForTool(
	header: Record<string, unknown>,
	server: string,
	tool: string,
): string[] {
	if (!Array.isArray(header.effects)) return []
	const op = `${server}.${tool}`
	const toolTag = `tool=${tool}`
	return header.effects.filter((entry): entry is string => {
		if (typeof entry !== 'string') return false
		const tokens = entry.trim().split(/\s+/u)
		return tokens.includes(op) || tokens.includes(toolTag)
	})
}

function isRejectedNotSent(entry: string): boolean {
	const tokens = entry.trim().split(/\s+/u)
	return tokens[0] === 'rejected' && tokens.includes('not_sent')
}

/**
 * Receipt-only failure classification:
 * 1. If `$mcpx.effects` mentions this tool, ONLY `rejected … not_sent` proves
 *    nothing was sent. Any `unknown` or `applied` entry is strictly `uncertain`.
 * 2. If `$mcpx.effects` does not mention this tool, ONLY explicit pre-dispatch
 *    error codes (or exit 64) count as `not_run`.
 * 3. Everything else — regardless of error message text — is `uncertain`.
 */
function classifyFailureHeader(
	header: Record<string, unknown>,
	exitCode: number,
	server: string,
	tool: string,
): CallOutcome {
	const error = isRecord(header.error) ? header.error : null
	const code = error && typeof error.code === 'string' ? error.code : undefined
	const message =
		error && typeof error.message === 'string' && error.message.trim()
			? error.message.trim()
			: `mcpx exited with status ${exitCode}`

	const toolEffects = effectsForTool(header, server, tool)
	if (toolEffects.length > 0) {
		if (toolEffects.every(isRejectedNotSent)) {
			return {
				kind: 'not_run',
				reason: code === undefined ? 'connect' : (reasonOf(code) ?? 'connect'),
				...(code ? { code } : {}),
				message,
			}
		}
		return {
			kind: 'uncertain',
			...(code ? { code } : {}),
			message,
		}
	}

	if (exitCode === 64) {
		return {
			kind: 'not_run',
			reason: 'invalid',
			...(code ? { code } : {}),
			message,
		}
	}
	if (!code) return { kind: 'uncertain', message }
	const reason = reasonOf(code)
	return reason
		? { kind: 'not_run', reason, code, message }
		: { kind: 'uncertain', code, message }
}

/** What a code that comes before any dispatch says; null for the others. */
function reasonOf(code: string) {
	if (code === 'REAUTH_REQUIRED') return 'auth'
	if (PRE_DISPATCH_INVALID.has(code)) return 'invalid'
	if (PRE_DISPATCH_MISSING.has(code)) return 'missing'
	if (PRE_DISPATCH_CONNECT.has(code)) return 'connect'
	return null
}

/**
 * Creates an `McpCall` transport backed by `mcpx repl --code -`, always
 * passing `account` explicitly and `{ raw: true }`.
 */
export function mcpxCall(options: McpxCallOptions): McpCall {
	const server = options.server.trim()
	if (!SAFE_SERVER_NAME.test(server)) {
		throw new Error(`Invalid mcpx server name: ${options.server}`)
	}
	const account = options.account.trim()
	if (!account) throw new Error('mcpx account name must not be empty')
	const bin = options.bin ?? 'mcpx'
	const args = [...(options.argsPrefix ?? []), 'repl', '--code', '-']

	return async (tool, input, signal): Promise<CallOutcome> => {
		if (!SAFE_TOOL_NAME.test(tool)) {
			return {
				kind: 'not_run',
				reason: 'invalid',
				message: `Invalid MCP tool name: ${tool}`,
			}
		}
		if (signal.aborted) {
			return {
				kind: 'not_run',
				reason: 'connect',
				code: 'ABORTED_BEFORE_SEND',
				message: 'Aborted before starting mcpx',
			}
		}

		const code = `return await mcpx.${server}.${tool}(${JSON.stringify(input)}, { account: ${JSON.stringify(account)}, raw: true })\n`
		const env: NodeJS.ProcessEnv = {
			...process.env,
			...options.env,
			NO_COLOR: '1',
			ARGC_HARNESS: 'none',
		}

		return await new Promise<CallOutcome>((resolve) => {
			let settled = false
			let abortedInFlight = false
			let killTimer: ReturnType<typeof setTimeout> | undefined
			const finish = (outcome: CallOutcome) => {
				if (settled) return
				settled = true
				if (killTimer) clearTimeout(killTimer)
				signal.removeEventListener('abort', onAbort)
				resolve(outcome)
			}

			let child: ReturnType<typeof spawn>
			try {
				child = spawn(bin, args, {
					cwd: options.cwd,
					env,
					stdio: ['pipe', 'pipe', 'pipe'],
				})
			} catch (error) {
				const err = error as NodeJS.ErrnoException
				const missing = err.code === 'ENOENT' || err.code === 'EACCES'
				finish({
					kind: 'not_run',
					reason: missing ? 'missing' : 'connect',
					...(err.code ? { code: err.code } : {}),
					message: `Failed to start ${bin}: ${err.message}`,
				})
				return
			}

			const stdoutChunks: Buffer[] = []
			const stderrChunks: Buffer[] = []

			child.stdout?.on('data', (chunk: Buffer) => {
				stdoutChunks.push(chunk)
			})
			child.stderr?.on('data', (chunk: Buffer) => {
				stderrChunks.push(chunk)
			})

			const onAbort = () => {
				abortedInFlight = true
				child.kill('SIGTERM')
				killTimer = setTimeout(() => {
					child.kill('SIGKILL')
				}, KILL_GRACE_MS)
				killTimer.unref()
			}
			signal.addEventListener('abort', onAbort, { once: true })

			child.once('error', (error: NodeJS.ErrnoException) => {
				// Only a spawn failure with no pid proves the subprocess never started.
				if (child.pid === undefined) {
					const missing = error.code === 'ENOENT' || error.code === 'EACCES'
					finish({
						kind: 'not_run',
						reason: missing ? 'missing' : 'connect',
						...(error.code ? { code: error.code } : {}),
						message: `Failed to start ${bin}: ${error.message}`,
					})
					return
				}
				finish({
					kind: 'uncertain',
					...(error.code ? { code: error.code } : {}),
					message: `mcpx subprocess error after start: ${error.message}`,
				})
			})

			const handleClose = async (
				exitCode: number | null,
				exitSignal: NodeJS.Signals | null,
			) => {
				const stdout = Buffer.concat(stdoutChunks).toString('utf8')
				const stderr = Buffer.concat(stderrChunks).toString('utf8')

				if (abortedInFlight) {
					finish({
						kind: 'uncertain',
						code: 'ABORTED',
						message: 'mcpx subprocess was aborted while in flight',
					})
					return
				}
				if (exitSignal !== null || exitCode === null) {
					finish({
						kind: 'uncertain',
						code: 'KILLED',
						message: `mcpx subprocess terminated by signal ${exitSignal ?? 'unknown'}`,
					})
					return
				}

				if (exitCode === 0) {
					const envOut = parseEnvelope(stdout)
					if (!envOut) {
						finish({
							kind: 'uncertain',
							message: 'mcpx exited 0 with unreadable output',
						})
						return
					}
					if (!envOut.hasHeader) {
						finish(unwrapRawMcpResult(envOut.bare))
						return
					}
					const outFile = envOut.header ? extractOutFile(envOut.header) : null
					if (outFile) {
						try {
							const fullText = await readFile(outFile, 'utf8')
							const fullRecord: unknown = parseYaml(fullText)
							const rawValue =
								isRecord(fullRecord) && 'output' in fullRecord
									? fullRecord.output
									: fullRecord
							finish(unwrapRawMcpResult(rawValue))
							return
						} catch (error) {
							finish({
								kind: 'uncertain',
								message: `Failed to read truncated mcpx output file ${outFile}: ${error instanceof Error ? error.message : String(error)}`,
							})
							return
						}
					}
					finish(unwrapRawMcpResult(envOut.output))
					return
				}

				const parsedErr = parseEnvelope(stderr) ?? parseEnvelope(stdout)
				if (parsedErr?.hasHeader && parsedErr.header) {
					finish(
						classifyFailureHeader(parsedErr.header, exitCode, server, tool),
					)
					return
				}

				const fallbackMessage =
					(stderr || stdout).trim() || `mcpx exited with status ${exitCode}`
				finish({ kind: 'uncertain', message: fallbackMessage })
			}

			child.once('close', (exitCode, exitSignal) => {
				void handleClose(exitCode, exitSignal)
			})

			child.stdin?.on('error', () => {
				// Ignore EPIPE when child exits before reading stdin; `close` reports the outcome.
			})
			child.stdin?.end(code)
		})
	}
}
