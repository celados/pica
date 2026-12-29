/**
 * Transport contract for calling a Higgsfield MCP tool bound to one account.
 * Web APIs only: implementations (such as `mcpxCall` in `./mcpx.ts`) live in
 * their own runtime-specific module.
 */

export type NotRunReason = 'auth' | 'missing' | 'connect' | 'invalid'

/**
 * Three-way outcome of one tool invocation, keeping "certainly never ran"
 * strictly separate from "cannot tell" so a paid generate call is never retried
 * blindly.
 */
export type CallOutcome =
	/** The tool ran on Higgsfield and returned data. */
	| { kind: 'ok'; value: unknown }
	/** The tool ran on Higgsfield and answered with an MCP tool error. */
	| { kind: 'tool_error'; message: string }
	/**
	 * The tool certainly never ran: mcpx missing, server/tool missing, signed out,
	 * connect failure, or input rejected locally before dispatch.
	 */
	| {
			kind: 'not_run'
			reason: NotRunReason
			message: string
			code?: string
	  }
	/**
	 * Cannot tell whether Higgsfield received or ran the call: timeout, killed
	 * subprocess, connection lost mid-flight, or unreadable output.
	 */
	| { kind: 'uncertain'; message: string; code?: string }

/** Invokes one Higgsfield MCP tool on the transport's bound account. */
export type HiggsfieldCall = (
	tool: string,
	input: Record<string, unknown>,
	signal: AbortSignal,
) => Promise<CallOutcome>
