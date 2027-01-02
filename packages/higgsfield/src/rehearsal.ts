import type { CallOutcome, McpCall } from '@celados/pica-mcpx/transport'

import { validateSchema } from '@celados/pica-core/schema'

import { collectHiggsfieldCatalogIncremental } from './catalog.ts'
import { createHiggsfieldProvider, probeHiggsfield } from './provider.ts'
import { HIGGSFIELD_OUTPUT_TYPES } from './schema.ts'

// Plays every call Pica makes to Higgsfield against a stand-in, to hold them
// against the tools' real schemas. Tests use the schemas as recorded, and the
// catalog job the ones of today. Nothing is sent.

/** Input schema of each tool, by name. */
export type ToolSchemas = Readonly<Record<string, Record<string, unknown>>>

type ToolInput = { tool: string; input: Record<string, unknown> }

const ID = '11111111-1111-4111-8111-111111111111'
const SHA256 = 'a'.repeat(64)

/** What is wrong with one call, in the words mcpx refuses it with; else null. */
export function misfitOf(
	schemas: ToolSchemas,
	{ tool, input }: ToolInput,
): string | null {
	const schema = schemas[tool]
	if (!schema) return `higgsfield.${tool} does not exist`
	const issues = validateSchema(schema, input, { patterns: true })
	return issues.length === 0
		? null
		: `Invalid input for higgsfield.${tool}: ${issues
				.map(({ path, message }) => `${path || 'input'} ${message}`)
				.join('; ')}`
}

/** A call that is refused before it leaves, as mcpx does, when it does not fit. */
export const checkedCall =
	(schemas: ToolSchemas, call: McpCall): McpCall =>
	async (tool, input, signal) => {
		const message = misfitOf(schemas, { tool, input })
		return message === null
			? await call(tool, input, signal)
			: {
					kind: 'not_run',
					reason: 'invalid',
					code: 'INVALID_ARGUMENTS',
					message,
				}
	}

function answerOf(tool: string): CallOutcome {
	if (tool.startsWith('estimate_'))
		return { kind: 'ok', value: { cost: { credits: 1 } } }
	if (tool.startsWith('generate_'))
		return { kind: 'ok', value: { results: [{ id: ID }] } }
	switch (tool) {
		case 'models_explore':
			return {
				kind: 'ok',
				value: { items: [{ id: 'model' }], has_more: false },
			}
		case 'balance':
			return { kind: 'ok', value: { credits: 100 } }
		case 'media_upload':
			return {
				kind: 'ok',
				value: {
					uploads: [{ upload_url: 'https://example.com/put', media_id: ID }],
				},
			}
		default:
			return { kind: 'ok', value: {} }
	}
}

/** Every call of a catalog run, an account check, and a job of each kind. */
export async function rehearseHiggsfield(): Promise<ToolInput[]> {
	const calls: ToolInput[] = []
	const call: McpCall = async (tool, input) => {
		calls.push({ tool, input })
		return answerOf(tool)
	}
	const { signal } = new AbortController()
	await probeHiggsfield(call, signal)
	await collectHiggsfieldCatalogIncremental({ previous: [], call, paceMs: 0 })
	const provider = createHiggsfieldProvider({
		account: 'rehearsal',
		call,
		usdPerCredit: 0,
		fetch: async () => new Response(null),
	})
	for (const category of HIGGSFIELD_OUTPUT_TYPES) {
		const { request } = await provider.prepare(
			{
				model: 'model',
				take: 0,
				input: {
					prompt: 'a cabin',
					medias: [{ role: 'image', value: { $file: SHA256 } }],
				},
				files: {},
				category,
			},
			signal,
		)
		const answer = await provider.submit(request, {
			attemptId: 'rehearsal',
			files: {
				[SHA256]: {
					sha256: SHA256,
					contentType: 'image/png',
					size: 1,
					open: async () => new Blob(['x']).stream(),
				},
			},
			signal,
			send() {},
		})
		if (answer.kind !== 'accepted')
			throw new Error(`The rehearsal of ${category} ended as ${answer.kind}.`)
		await provider.poll({}, answer.ticket, signal)
	}
	return calls
}

/** What Pica sends that these tools would refuse, each once. */
export const misfitsOf = (
	schemas: ToolSchemas,
	calls: readonly ToolInput[],
): string[] => [
	...new Set(
		calls.flatMap((each) => {
			const misfit = misfitOf(schemas, each)
			return misfit === null ? [] : [misfit]
		}),
	),
]
