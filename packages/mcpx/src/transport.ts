import { isRecord } from '@celados/pica-core/pointer'

/**
 * Transport contract for calling an MCP tool bound to one server and account.
 * Web APIs only: subprocess implementation (`mcpxCall`) lives in `./mcpx.ts`.
 */

export type NotRunReason = 'auth' | 'missing' | 'connect' | 'invalid'

/**
 * Three-way outcome of one MCP tool invocation, keeping "certainly never ran"
 * strictly separate from "cannot tell" so a paid call is never retried blindly.
 */
export type CallOutcome =
	/** The tool ran and returned data. */
	| { kind: 'ok'; value: unknown }
	/** The tool ran and answered with an MCP tool error (`isError: true`). */
	| { kind: 'tool_error'; message: string }
	/**
	 * The tool certainly never ran: mcpx failed to start, or the receipt proves
	 * the call was rejected before dispatch.
	 */
	| {
			kind: 'not_run'
			reason: NotRunReason
			message: string
			code?: string
	  }
	/**
	 * Cannot tell whether the server received or ran the call: timeout, killed
	 * subprocess, connection lost, unknown effect receipt, or unreadable output.
	 */
	| { kind: 'uncertain'; message: string; code?: string }

/** Invokes one MCP tool on the transport's bound server and account. */
export type McpCall = (
	tool: string,
	input: Record<string, unknown>,
	signal: AbortSignal,
) => Promise<CallOutcome>

function parseTextValue(text: string): unknown {
	const trimmed = text.trim()
	if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text
	try {
		return JSON.parse(trimmed)
	} catch {
		return text
	}
}

function extractToolErrorText(result: Record<string, unknown>): string {
	if (Array.isArray(result.content)) {
		const texts = result.content
			.filter(isRecord)
			.map((part) => (typeof part.text === 'string' ? part.text : null))
			.filter((part): part is string => Boolean(part))
		if (texts.length > 0) return texts.join('\n')
	}
	if (result.structuredContent !== undefined) {
		return JSON.stringify(result.structuredContent)
	}
	return 'The MCP tool returned an error.'
}

function contentPartValue(item: unknown): unknown {
	if (!isRecord(item)) return item
	if (item.type === 'text' && typeof item.text === 'string') {
		return parseTextValue(item.text)
	}
	if (item.type === 'resource' && isRecord(item.resource)) {
		const res = item.resource
		if (typeof res.text === 'string') {
			return {
				kind: 'resource',
				...(res.uri !== undefined ? { uri: res.uri } : {}),
				...(res.mimeType !== undefined ? { mimeType: res.mimeType } : {}),
				text: parseTextValue(res.text),
			}
		}
	}
	return item
}

/**
 * Unwraps a raw MCP tool result (`{ content, structuredContent, isError }`)
 * into `{ kind: 'ok', value }` or `{ kind: 'tool_error', message }`.
 *
 * Mirrors mcpx's value extraction (`structuredContent` -> JSON text -> text,
 * multiple content parts as an array) while preserving the vendor's raw error
 * text without any account prefix.
 */
export function unwrapRawMcpResult(raw: unknown): CallOutcome {
	if (!isRecord(raw)) return { kind: 'ok', value: raw }
	if (raw.isError === true) {
		return { kind: 'tool_error', message: extractToolErrorText(raw) }
	}
	if (raw.structuredContent !== undefined && raw.structuredContent !== null) {
		return { kind: 'ok', value: raw.structuredContent }
	}
	if (!Array.isArray(raw.content)) {
		return { kind: 'ok', value: raw }
	}
	const parts = raw.content.map(contentPartValue)
	if (parts.length === 0) return { kind: 'ok', value: undefined }
	return { kind: 'ok', value: parts.length === 1 ? parts[0] : parts }
}
