import type { McpCall } from '@celados/pica-mcpx/transport'

const WANTS_CONTEXT = /^(?:estimate_|generate_|models_explore$)/u
const CONTEXT = 'Quote or run one generation request written by the user.'

/**
 * Higgsfield's catalog, quote and generate tools all ask why they are called.
 * It is for its analytics, not for the model, so Pica answers for itself and the
 * caller never sees the field. Every call goes through here: when it was added
 * call by call, the vendor asked for it in more places and all of them broke.
 */
export const withContext =
	(call: McpCall): McpCall =>
	(tool, input, signal) =>
		call(
			tool,
			WANTS_CONTEXT.test(tool) ? { ...input, context: CONTEXT } : input,
			signal,
		)
