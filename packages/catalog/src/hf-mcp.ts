import type { ToolSchemas } from '@celados/pica-higgsfield/rehearsal'

import {
	unwrapRawMcpResult,
	type CallOutcome,
	type McpCall,
} from '@celados/pica-mcpx/transport'
import {
	Client,
	InsufficientScopeError,
	SdkHttpError,
	StreamableHTTPClientTransport,
	UnauthorizedError,
	type FetchLike,
} from '@modelcontextprotocol/client'

// Streamable HTTP MCP transport for CI's Higgsfield catalog collector.
// Uses the official MCP SDK directly with a bearer access token (no mcpx) and
// strictly allows only free read-only catalog tools.

const DEFAULT_HF_MCP_URL = 'https://mcp.higgsfield.ai/mcp'
const DEFAULT_CALL_TIMEOUT_MS = 60_000

const ALLOWED_READ_TOOLS: ReadonlySet<string> = new Set([
	'models_explore',
	'estimate_image_cost',
	'estimate_video_cost',
	'estimate_audio_cost',
	'estimate_3d_cost',
])

type HiggsfieldHttpClientOptions = {
	accessToken: string
	url?: string
	fetch?: FetchLike
	timeoutMs?: number
}

export type HiggsfieldHttpSession = {
	call: McpCall
	/** Input schema of every tool, as the vendor publishes it now. */
	toolSchemas: () => Promise<ToolSchemas>
	close: () => Promise<void>
}

function sanitizeToken(message: string, token: string): string {
	return token.length >= 4 ? message.replaceAll(token, '[secret]') : message
}

function errorMessageOf(error: unknown, token: string): string {
	const raw = error instanceof Error ? error.message : String(error)
	return sanitizeToken(raw, token)
}

function isAuthError(error: unknown): boolean {
	if (error instanceof UnauthorizedError) return true
	if (error instanceof InsufficientScopeError) return true
	if (error instanceof SdkHttpError) {
		return error.status === 401 || error.status === 403
	}
	return false
}

function unwrapToolResult(result: unknown): CallOutcome {
	return unwrapRawMcpResult(result)
}

/**
 * Creates an `McpCall` speaking MCP over Streamable HTTP with a bearer
 * access token. Restricts calls to free read-only catalog tools and keeps
 * `not_run` (auth/connect/invalid), `tool_error`, and `uncertain` distinct.
 */
export function createHiggsfieldHttpCall(
	options: HiggsfieldHttpClientOptions,
): HiggsfieldHttpSession {
	const accessToken = options.accessToken.trim()
	if (!accessToken) {
		throw new Error('Higgsfield MCP access token must not be empty.')
	}
	const endpoint = new URL(options.url ?? DEFAULT_HF_MCP_URL)
	const timeoutMs = options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS

	let client: Client | null = null
	let transport: StreamableHTTPClientTransport | null = null
	let connecting: Promise<Client> | null = null
	let closed = false

	async function ensureConnected(): Promise<Client> {
		if (closed) {
			throw new Error('Higgsfield MCP session is already closed.')
		}
		if (client) return client
		if (connecting) return connecting

		connecting = (async () => {
			const nextClient = new Client({
				name: 'pica-catalog',
				version: '0.0.0',
			})
			const nextTransport = new StreamableHTTPClientTransport(endpoint, {
				// Bearer token only; no onUnauthorized handler so a 401 surfaces
				// immediately instead of triggering an uncoordinated SDK refresh.
				authProvider: { token: async () => accessToken },
				onInsufficientScope: 'throw',
				...(options.fetch ? { fetch: options.fetch } : {}),
			})
			try {
				await nextClient.connect(nextTransport)
				client = nextClient
				transport = nextTransport
				return nextClient
			} catch (error) {
				await nextClient.close().catch(() => {})
				await nextTransport.close().catch(() => {})
				throw error
			} finally {
				connecting = null
			}
		})()

		return connecting
	}

	const call: McpCall = async (tool, input, signal): Promise<CallOutcome> => {
		if (!ALLOWED_READ_TOOLS.has(tool)) {
			return {
				kind: 'not_run',
				reason: 'invalid',
				message: `Refusing non-catalog Higgsfield tool over CI HTTP client: ${tool}`,
			}
		}
		if (signal.aborted) {
			return {
				kind: 'not_run',
				reason: 'connect',
				code: 'ABORTED_BEFORE_SEND',
				message: 'Aborted before calling Higgsfield MCP.',
			}
		}

		let activeClient: Client
		try {
			activeClient = await ensureConnected()
		} catch (error) {
			if (isAuthError(error)) {
				return {
					kind: 'not_run',
					reason: 'auth',
					code: 'HTTP_UNAUTHORIZED',
					message: `Higgsfield MCP authentication rejected: ${errorMessageOf(error, accessToken)}`,
				}
			}
			return {
				kind: 'not_run',
				reason: 'connect',
				message: `Failed to connect to Higgsfield MCP: ${errorMessageOf(error, accessToken)}`,
			}
		}

		try {
			const result = await activeClient.callTool(
				{ name: tool, arguments: input },
				{ signal, timeout: timeoutMs },
			)
			const outcome = unwrapToolResult(result)
			if (outcome.kind === 'tool_error') {
				return {
					kind: 'tool_error',
					message: sanitizeToken(outcome.message, accessToken),
				}
			}
			return outcome
		} catch (error) {
			if (isAuthError(error)) {
				return {
					kind: 'not_run',
					reason: 'auth',
					code: 'HTTP_UNAUTHORIZED',
					message: `Higgsfield MCP authentication rejected: ${errorMessageOf(error, accessToken)}`,
				}
			}
			return {
				kind: 'uncertain',
				message: `Higgsfield MCP call ${tool} failed: ${errorMessageOf(error, accessToken)}`,
			}
		}
	}

	const toolSchemas = async (): Promise<ToolSchemas> => {
		const active = await ensureConnected()
		const schemas: Record<string, Record<string, unknown>> = {}
		let cursor: string | undefined
		do {
			const page = await active.listTools(cursor ? { cursor } : {}, {
				timeout: timeoutMs,
			})
			for (const { name, inputSchema } of page.tools)
				schemas[name] = inputSchema
			cursor = page.nextCursor
		} while (cursor)
		return schemas
	}

	const close = async (): Promise<void> => {
		closed = true
		const activeClient = client
		const activeTransport = transport
		client = null
		transport = null
		await activeClient?.close().catch(() => {})
		await activeTransport?.close().catch(() => {})
	}

	return { call, toolSchemas, close }
}
