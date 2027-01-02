import type { Submitted, SubmitTurn, Wire } from '@celados/pica-core/provider'
import type { CallOutcome, McpCall } from '@celados/pica-mcpx/transport'

import { filesOf, isFileRef, replaceValues } from '@celados/pica-core/file'
import { isRecord } from '@celados/pica-core/pointer'
import { isSafePublicHttpsUrl } from '@celados/pica-core/public-url'
import { messageOf } from '@celados/pica-core/words'
import { mcpxCall } from '@celados/pica-mcpx'

import type { ExtensionMcp, ExtensionPut } from '../docs/extension.d.ts'
import type { VendorCheckEntry } from '../vendors/vendor.ts'
import type {
	ExtensionAccountData,
	ExtensionModelDef,
	ValidatedMcpExtensionDef,
} from './shared.ts'

import { mask } from '../secrets.ts'
import {
	AddressMismatchError,
	ExtensionAuthorError,
	ExtensionNetworkError,
} from './errors.ts'
import {
	abortIfNeeded,
	combineSignal,
	isAbortError,
	isPromiseLike,
	isUploadFile,
	makeUploadFile,
	matchFindItems,
	parseAnswer,
	parseLookupItem,
	READ_TIMEOUT_MS,
	SUBMIT_TIMEOUT_MS,
	UPLOAD_TIMEOUT_MS,
} from './shared.ts'

export type McpTransportOverrides = {
	callFactory?: (server: string, account: string) => McpCall
	fetch?: typeof fetch
}

/** Error thrown by `mcp()` when an allowlisted MCP tool returns `isError: true`. */
class McpToolError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'McpToolError'
	}
}

/** Error thrown by `mcp()` when mcpx proves the account/server cannot run (e.g. REAUTH_REQUIRED). */
class McpAuthError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'McpAuthError'
	}
}

function createMcpCall(
	def: ValidatedMcpExtensionDef,
	account: string,
	overrides?: McpTransportOverrides,
): McpCall {
	return overrides?.callFactory
		? overrides.callFactory(def.mcp.server, account)
		: mcpxCall({ server: def.mcp.server, account })
}

/**
 * Wraps an `McpCall` with the extension's `mcp.free` allowlist and timeout.
 * Calling any tool outside `mcp.free` throws `ExtensionAuthorError`.
 */
function createFreeMcpClient(args: {
	def: ValidatedMcpExtensionDef
	call: McpCall
	signal: AbortSignal
	timeoutMs: number
	where: string
}): ExtensionMcp {
	const { def, call, signal, timeoutMs, where } = args
	return async (tool, input = {}) => {
		if (typeof tool !== 'string' || !def.mcp.free.has(tool)) {
			const allowed = def.mcp.freeList.join(', ') || 'none'
			throw new ExtensionAuthorError(
				`Extension "${def.prefix}" ${where}: MCP tool "${String(tool)}" is not in mcp.free (allowed: ${allowed}).`,
			)
		}
		if (!isRecord(input)) {
			throw new ExtensionAuthorError(
				`Extension "${def.prefix}" ${where}: mcp("${tool}") input must be a plain object.`,
			)
		}
		const callSignal = combineSignal(signal, timeoutMs)
		const outcome = await call(tool, input, callSignal)
		if (outcome.kind === 'ok') return outcome.value
		if (outcome.kind === 'tool_error') {
			throw new McpToolError(outcome.message)
		}
		if (outcome.kind === 'not_run' && outcome.reason === 'auth') {
			throw new McpAuthError(outcome.message)
		}
		if (isAbortError(new Error(outcome.message), signal)) {
			throw signal.reason ?? new DOMException('Aborted', 'AbortError')
		}
		throw new ExtensionNetworkError(outcome.message)
	}
}

/**
 * Uploads one input file via HTTP PUT to a public HTTPS URL (`redirect: 'error'`,
 * no credentials attached).
 */
function createPutClient(args: {
	prefix: string
	signal: AbortSignal
	fetchImpl?: typeof fetch
}): ExtensionPut {
	const { prefix, signal } = args
	const fetchImpl = args.fetchImpl ?? fetch
	return async (url, file, headers) => {
		if (typeof url !== 'string' || !isSafePublicHttpsUrl(url)) {
			throw new ExtensionAuthorError(
				`Extension "${prefix}" upload() put() requires a public https:// URL (got ${JSON.stringify(url)}).`,
			)
		}
		if (!isUploadFile(file)) {
			throw new ExtensionAuthorError(
				`Extension "${prefix}" upload() put() requires the ExtensionUploadFile handed to upload().`,
			)
		}
		const putHeaders: Record<string, string> = {}
		if (headers !== undefined) {
			if (!isRecord(headers)) {
				throw new ExtensionAuthorError(
					`Extension "${prefix}" upload() put() headers must be an object of strings.`,
				)
			}
			for (const [key, value] of Object.entries(headers)) {
				if (typeof value !== 'string') {
					throw new ExtensionAuthorError(
						`Extension "${prefix}" upload() put() header "${key}" must be a string.`,
					)
				}
				putHeaders[key] = value
			}
		}
		const bytes = await file.bytes()
		const body = new Uint8Array(bytes.byteLength)
		body.set(bytes)
		let response: Response
		try {
			response = await fetchImpl(url, {
				method: 'PUT',
				headers: putHeaders,
				body,
				signal: combineSignal(signal, UPLOAD_TIMEOUT_MS),
				redirect: 'error',
			})
		} catch (error) {
			if (isAbortError(error, signal)) throw error
			throw new ExtensionNetworkError(mask(messageOf(error)))
		}
		if (!response.ok) {
			const detail = mask((await response.text().catch(() => '')).slice(0, 200))
			throw new ExtensionNetworkError(
				detail
					? `HTTP ${response.status}: ${detail}`
					: `HTTP ${response.status}`,
				response.status,
			)
		}
	}
}

function outcomeToPreGateRefusal(
	outcome: Exclude<CallOutcome, { kind: 'ok' }>,
): Submitted {
	if (outcome.kind === 'not_run') {
		switch (outcome.reason) {
			case 'auth':
			case 'missing':
				return { kind: 'account', message: mask(outcome.message) }
			case 'connect':
				return { kind: 'busy', message: mask(outcome.message) }
			case 'invalid':
				return { kind: 'rejected', message: mask(outcome.message) }
			default: {
				const _exhaustive: never = outcome.reason
				return _exhaustive
			}
		}
	}
	if (outcome.kind === 'tool_error') {
		return { kind: 'account', message: mask(outcome.message) }
	}
	return { kind: 'busy', message: mask(outcome.message) }
}

/**
 * Free read run before every paid submit and in `config.check`.
 * Catches missing mcpx/server, bad/signed-out account, and network errors
 * strictly before the gate.
 */
async function runProbe(
	def: ValidatedMcpExtensionDef,
	call: McpCall,
	signal: AbortSignal,
): Promise<CallOutcome> {
	const limit = AbortSignal.timeout(READ_TIMEOUT_MS)
	const outcome = await call(
		def.mcp.probe.tool,
		def.mcp.probe.input,
		AbortSignal.any([signal, limit]),
	)
	return outcome.kind !== 'ok' && limit.aborted && !signal.aborted
		? {
				kind: 'uncertain',
				code: 'TIMEOUT',
				message: `${def.name} probe did not answer within ${READ_TIMEOUT_MS / 1000} s.`,
			}
		: outcome
}

export async function recoverMcp(args: {
	def: ValidatedMcpExtensionDef
	account: ExtensionAccountData
	wire: Wire
	sentAt: Date
	signal: AbortSignal
	overrides?: McpTransportOverrides
}): Promise<{ id: string }[]> {
	const { def, account, wire, sentAt, signal, overrides } = args
	if (typeof wire.server === 'string' && wire.server !== def.mcp.server) {
		throw new AddressMismatchError(
			`Attempt was sent to MCP server "${wire.server}", but ${def.prefix} is now configured for "${def.mcp.server}". Point ${def.prefix} back to "${wire.server}" to recover it.`,
		)
	}
	const expectedLabel =
		typeof wire.label === 'string' && wire.label.length > 0 ? wire.label : null
	if (expectedLabel === null) return []
	const call = createMcpCall(def, account.account, overrides)
	if (def.lookup) {
		const tool = typeof wire.tool === 'string' ? wire.tool : ''
		const mcp = createFreeMcpClient({
			def,
			call,
			signal,
			timeoutMs: READ_TIMEOUT_MS,
			where: 'lookup()',
		})
		const raw = await def.lookup({ label: expectedLabel, tool }, { mcp })
		return parseLookupItem(raw)
	}
	const mcp = createFreeMcpClient({
		def,
		call,
		signal,
		timeoutMs: READ_TIMEOUT_MS,
		where: 'find()',
	})
	const items = await def.find!({ sentAt }, { mcp })
	return matchFindItems(def.prefix, items, expectedLabel)
}

export async function submitMcp(args: {
	def: ValidatedMcpExtensionDef
	account: ExtensionAccountData
	modelDef: ExtensionModelDef
	input: Record<string, unknown>
	turn: SubmitTurn
	ensureSelfChecked: () => Promise<void>
	overrides?: McpTransportOverrides
}): Promise<Submitted> {
	const { def, account, modelDef, input, turn, ensureSelfChecked, overrides } =
		args
	const paidTool = modelDef.tool!

	// Run offline self-check once per process on the real send path before any call.
	await ensureSelfChecked()

	const call = createMcpCall(def, account.account, overrides)

	// Free probe before the gate (proposal 2026-12-31 §6).
	abortIfNeeded(turn.signal)
	const probed = await runProbe(def, call, turn.signal)
	if (probed.kind !== 'ok') {
		if (turn.signal.aborted) abortIfNeeded(turn.signal)
		return outcomeToPreGateRefusal(probed)
	}

	const uniqueHashes = filesOf(input)
	const uploaded = new Map<string, unknown>()
	if (uniqueHashes.length > 0) {
		if (!def.upload) {
			throw new ExtensionAuthorError(
				`Extension "${def.prefix}" received a file input but defines no upload() function.`,
			)
		}
		const uploadMcp = createFreeMcpClient({
			def,
			call,
			signal: turn.signal,
			timeoutMs: UPLOAD_TIMEOUT_MS,
			where: 'upload()',
		})
		const put = createPutClient({
			prefix: def.prefix,
			signal: turn.signal,
			fetchImpl: overrides?.fetch,
		})
		for (const sha256 of uniqueHashes) {
			abortIfNeeded(turn.signal)
			const inputFile = turn.files[sha256]
			if (!inputFile) {
				throw new Error(`Missing input file ${sha256}.`)
			}
			const uploadFile = makeUploadFile(inputFile)
			let ref: unknown
			try {
				ref = await def.upload(uploadFile, { mcp: uploadMcp, put })
			} catch (error) {
				if (error instanceof ExtensionNetworkError) {
					if (error.status === 401) {
						return { kind: 'account', message: error.message }
					}
					if (
						error.status !== undefined &&
						error.status >= 400 &&
						error.status < 500 &&
						error.status !== 408 &&
						error.status !== 429
					) {
						throw new ExtensionAuthorError(
							`Extension "${def.prefix}" upload() was refused: ${error.message}`,
						)
					}
					throw error
				}
				if (error instanceof McpAuthError) {
					return { kind: 'account', message: mask(error.message) }
				}
				if (error instanceof McpToolError) {
					throw new ExtensionAuthorError(
						`Extension "${def.prefix}" upload() was refused: ${mask(error.message)}`,
					)
				}
				if (isAbortError(error, turn.signal)) throw error
				if (error instanceof ExtensionAuthorError) throw error
				throw new ExtensionAuthorError(
					`Extension "${def.prefix}" failed in upload(): ${mask(messageOf(error))}`,
				)
			}
			if (ref === undefined || ref === null) {
				throw new ExtensionAuthorError(
					`Extension "${def.prefix}" upload() returned ${String(ref)}; expected a file reference.`,
				)
			}
			uploaded.set(sha256, ref)
		}
	}

	const replaced = replaceValues(input, (value) =>
		isFileRef(value) ? uploaded.get(value.$file) : undefined,
	)
	const resolvedInput = isRecord(replaced) ? replaced : {}

	let built: unknown
	try {
		built = def.submit({ model: modelDef.id, input: resolvedInput })
	} catch (error) {
		if (error instanceof ExtensionAuthorError) throw error
		throw new ExtensionAuthorError(
			`Extension "${def.prefix}" failed in submit(): ${mask(messageOf(error))}`,
		)
	}
	if (isPromiseLike(built)) {
		throw new ExtensionAuthorError(
			`Extension "${def.prefix}" submit() must be synchronous (not async) and return the tool arguments object; perform uploads in upload(), not submit().`,
		)
	}
	if (!isRecord(built)) {
		throw new ExtensionAuthorError(
			`Extension "${def.prefix}" submit() must return a plain tool input object.`,
		)
	}

	const payload: Record<string, unknown> = { ...built }
	if (def.label !== undefined) {
		if (Object.hasOwn(payload, def.label) && payload[def.label] !== undefined) {
			throw new ExtensionAuthorError(
				`Extension "${def.prefix}" submit() must not set label field "${def.label}"; the base writes it.`,
			)
		}
		payload[def.label] = turn.attemptId
	}

	try {
		JSON.stringify(payload)
	} catch (error) {
		throw new ExtensionAuthorError(
			`Extension "${def.prefix}" submit() result is not JSON: ${mask(messageOf(error))}`,
		)
	}

	const wire: Wire = {
		server: def.mcp.server,
		tool: paidTool,
		...(def.label !== undefined ? { label: turn.attemptId } : {}),
		...(account.usdPerCredit !== undefined
			? { usdPerCredit: account.usdPerCredit }
			: {}),
	}

	abortIfNeeded(turn.signal)
	const submitSignal = AbortSignal.timeout(SUBMIT_TIMEOUT_MS)
	turn.send(wire)
	let callPromise: Promise<CallOutcome>
	try {
		callPromise = call(paidTool, payload, submitSignal)
	} catch (error) {
		return { kind: 'unknown', reason: mask(messageOf(error)) }
	}

	let outcome: CallOutcome
	try {
		outcome = await callPromise
	} catch (error) {
		return { kind: 'unknown', reason: mask(messageOf(error)) }
	}

	switch (outcome.kind) {
		case 'not_run':
			switch (outcome.reason) {
				case 'auth':
				case 'missing':
					return { kind: 'account', message: mask(outcome.message) }
				case 'connect':
					return { kind: 'busy', message: mask(outcome.message) }
				case 'invalid':
					return { kind: 'rejected', message: mask(outcome.message) }
				default: {
					const _exhaustive: never = outcome.reason
					return _exhaustive
				}
			}
		case 'uncertain':
			return { kind: 'unknown', reason: mask(outcome.message) }
		case 'ok':
		case 'tool_error': {
			const reply =
				outcome.kind === 'ok'
					? ({ ok: true, value: outcome.value } as const)
					: ({ ok: false, message: outcome.message } as const)
			let answered: unknown
			try {
				answered = def.answer(reply)
			} catch (error) {
				return {
					kind: 'unknown',
					reason: `Extension "${def.prefix}" answer() threw: ${mask(messageOf(error))}`,
				}
			}
			return parseAnswer(
				answered,
				outcome.kind === 'ok' ? `MCP ${paidTool}` : `MCP ${paidTool} error`,
				[],
			)
		}
		default: {
			const _exhaustive: never = outcome
			return _exhaustive
		}
	}
}

export async function pollMcpRaw(args: {
	def: ValidatedMcpExtensionDef
	account: ExtensionAccountData
	wire: Wire
	ticketId: string
	signal: AbortSignal
	overrides?: McpTransportOverrides
}): Promise<{ ok: true; raw: unknown } | { ok: false; reason: string }> {
	const { def, account, wire, ticketId, signal, overrides } = args
	if (typeof wire.server === 'string' && wire.server !== def.mcp.server) {
		return {
			ok: false,
			reason: `Attempt was sent to MCP server "${wire.server}", but ${def.prefix} is now configured for "${def.mcp.server}".`,
		}
	}
	const call = createMcpCall(def, account.account, overrides)
	const mcp = createFreeMcpClient({
		def,
		call,
		signal,
		timeoutMs: READ_TIMEOUT_MS,
		where: 'poll()',
	})
	try {
		const raw = await def.poll({ id: ticketId }, { mcp })
		return { ok: true, raw }
	} catch (error) {
		return { ok: false, reason: mask(messageOf(error)) }
	}
}

export async function balanceMcpRaw(args: {
	def: ValidatedMcpExtensionDef
	account: ExtensionAccountData
	signal: AbortSignal
	overrides?: McpTransportOverrides
}): Promise<
	| { kind: 'none' }
	| { kind: 'ok'; raw: unknown }
	| { kind: 'account'; message: string }
	| { kind: 'no_answer'; reason: string }
> {
	const { def, account, signal, overrides } = args
	if (!def.balance) return { kind: 'none' }
	const call = createMcpCall(def, account.account, overrides)
	const mcp = createFreeMcpClient({
		def,
		call,
		signal,
		timeoutMs: READ_TIMEOUT_MS,
		where: 'balance()',
	})
	try {
		return { kind: 'ok', raw: await def.balance({ mcp }) }
	} catch (error) {
		if (error instanceof McpAuthError) {
			return { kind: 'account', message: mask(error.message) }
		}
		return { kind: 'no_answer', reason: mask(messageOf(error)) }
	}
}

export async function checkMcpAccount(args: {
	def: ValidatedMcpExtensionDef
	account: ExtensionAccountData
	signal: AbortSignal
	overrides?: McpTransportOverrides
}): Promise<VendorCheckEntry> {
	const { def, account, signal, overrides } = args
	const id = `${def.prefix}:${account.account}`
	const call = createMcpCall(def, account.account, overrides)
	const outcome = await runProbe(def, call, signal)
	if (outcome.kind === 'ok') return { id, status: 'ok' }
	if (outcome.kind === 'not_run') {
		switch (outcome.reason) {
			case 'auth':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action: `Sign in to ${def.name} account "${account.account}" in mcpx (\`mcpx account.list "{ server: '${def.mcp.server}' }"\`), then run \`pica config.check\`.`,
				}
			case 'missing':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action: `Install \`mcpx\` and register "${def.mcp.server}" (\`mcpx server.add "{ server: '${def.mcp.server}', url: '${def.mcp.url}' }"\`), then run \`pica config.check\`.`,
				}
			case 'connect':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action: `Check mcpx and network access to ${def.mcp.url}, then run \`pica config.check\`.`,
				}
			case 'invalid':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action: `Check ${def.name} account "${account.account}" in pica.config.ts.`,
				}
			default: {
				const _exhaustive: never = outcome.reason
				return _exhaustive
			}
		}
	}
	return {
		id,
		status: 'error',
		reason: mask(outcome.message),
		action: `Check ${def.name} account "${account.account}" in mcpx (\`mcpx account.list "{ server: '${def.mcp.server}' }"\`), then run \`pica config.check\`.`,
	}
}
