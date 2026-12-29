import { isRecord } from '@celados/pica-core/pointer'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { parse as parseYaml } from 'yaml'

import type { CallOutcome, HiggsfieldCall } from './transport.ts'

// Subprocess transport invoking the `mcpx` CLI (`mcpx repl --code -`) with code
// on stdin and the account always named explicitly. Kept in its own file and
// subpath export (`@celados/pica-higgsfield/mcpx`) so the rest of the package
// stays Web APIs only.

const SAFE_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u
const KILL_GRACE_MS = 2_000

const AUTH_CALL_FAILED_RE = /\bUnknown account\b/iu
const MISSING_CALL_FAILED_RE = /\bUnknown MCP server\b/iu
const PREFLIGHT_CONNECT_RE =
	/\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b|Invalid MCP Runtime handshake|Failed to start mcpxd|Unable to connect/iu

export type McpxCallOptions = {
	/** Named mcpx account for the `higgsfield` server (always passed explicitly). */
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
	const trimmed = text.trim()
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

function hasRejectedEffect(header: Record<string, unknown>): boolean {
	if (!Array.isArray(header.effects)) return false
	return header.effects.some(
		(entry) => typeof entry === 'string' && entry.startsWith('rejected '),
	)
}

function classifyFailureHeader(
	header: Record<string, unknown>,
	exitCode: number,
): CallOutcome {
	const error = isRecord(header.error) ? header.error : null
	const code = error && typeof error.code === 'string' ? error.code : undefined
	const message =
		error && typeof error.message === 'string' && error.message.trim()
			? error.message.trim()
			: `mcpx exited with status ${exitCode}`

	if (exitCode === 64) {
		return {
			kind: 'not_run',
			reason: 'invalid',
			message,
			...(code ? { code } : {}),
		}
	}

	if (!code) {
		return { kind: 'uncertain', message }
	}

	switch (code) {
		case 'MCP_TOOL_ERROR':
			return { kind: 'tool_error', message }
		case 'REAUTH_REQUIRED':
			return { kind: 'not_run', reason: 'auth', code, message }
		case 'INVALID_ARGUMENTS':
		case 'INVALID_INPUT':
		case 'LINT_DENIED':
		case 'BAD_PATH':
			return { kind: 'not_run', reason: 'invalid', code, message }
		case 'SERVER_NOT_FOUND':
		case 'NO_SERVERS':
		case 'UNKNOWN_TOOL':
		case 'NO_TOOLS':
			return { kind: 'not_run', reason: 'missing', code, message }
		case 'SERVER_UNREACHABLE':
		case 'SCHEMA_CHANGED':
			return { kind: 'not_run', reason: 'connect', code, message }
		case 'MCP_TIMEOUT':
		case 'CANCELLED':
			return hasRejectedEffect(header)
				? { kind: 'not_run', reason: 'connect', code, message }
				: { kind: 'uncertain', code, message }
		case 'MCP_CALL_FAILED':
		case 'RUNTIME_ERROR':
			if (hasRejectedEffect(header)) {
				return { kind: 'not_run', reason: 'connect', code, message }
			}
			if (AUTH_CALL_FAILED_RE.test(message)) {
				return { kind: 'not_run', reason: 'auth', code, message }
			}
			if (MISSING_CALL_FAILED_RE.test(message)) {
				return { kind: 'not_run', reason: 'missing', code, message }
			}
			if (PREFLIGHT_CONNECT_RE.test(message)) {
				return { kind: 'not_run', reason: 'connect', code, message }
			}
			return { kind: 'uncertain', code, message }
		default:
			if (hasRejectedEffect(header)) {
				return { kind: 'not_run', reason: 'connect', code, message }
			}
			return { kind: 'uncertain', code, message }
	}
}

/**
 * Creates a `HiggsfieldCall` transport backed by `mcpx repl --code -`,
 * always binding every call to `options.account`.
 */
export function mcpxCall(options: McpxCallOptions): HiggsfieldCall {
	const account = options.account.trim()
	if (!account) throw new Error('mcpx account name must not be empty')
	const bin = options.bin ?? 'mcpx'
	const args = [...(options.argsPrefix ?? []), 'repl', '--code', '-']

	return async (tool, input, signal): Promise<CallOutcome> => {
		if (!SAFE_TOOL_NAME.test(tool)) {
			return {
				kind: 'not_run',
				reason: 'invalid',
				message: `Invalid Higgsfield tool name: ${tool}`,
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

		const code = `return await mcpx.higgsfield.${tool}(${JSON.stringify(input)}, { account: ${JSON.stringify(account)} })\n`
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
				const missing = error.code === 'ENOENT' || error.code === 'EACCES'
				finish({
					kind: 'not_run',
					reason: missing ? 'missing' : 'connect',
					...(error.code ? { code: error.code } : {}),
					message: `Failed to run ${bin}: ${error.message}`,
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
						finish({ kind: 'ok', value: envOut.bare })
						return
					}
					const outFile = envOut.header ? extractOutFile(envOut.header) : null
					if (outFile) {
						try {
							const fullText = await readFile(outFile, 'utf8')
							const fullRecord: unknown = parseYaml(fullText)
							if (isRecord(fullRecord) && 'output' in fullRecord) {
								finish({ kind: 'ok', value: fullRecord.output })
								return
							}
							finish({ kind: 'ok', value: fullRecord })
							return
						} catch (error) {
							finish({
								kind: 'uncertain',
								message: `Failed to read truncated mcpx output file ${outFile}: ${error instanceof Error ? error.message : String(error)}`,
							})
							return
						}
					}
					finish({ kind: 'ok', value: envOut.output })
					return
				}

				const parsedErr = parseEnvelope(stderr) ?? parseEnvelope(stdout)
				if (parsedErr?.hasHeader && parsedErr.header) {
					finish(classifyFailureHeader(parsedErr.header, exitCode))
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
