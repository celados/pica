import type { ProviderRequest } from '@celados/pica-core/provider'
import type { CallOutcome, McpCall } from '@celados/pica-mcpx/transport'
import type { Stage, StageHooks } from '@celados/pica-testkit/contract'

import { providerContract } from '@celados/pica-testkit/contract'

import { createHiggsfieldProvider } from '../src/provider.ts'
import { checkedCall } from '../src/rehearsal.ts'
import fixtures from './fixtures/higgsfield-samples.json' with { type: 'json' }
import tools from './fixtures/higgsfield-tools.json' with { type: 'json' }

const { generation } = fixtures.jobStatuses.imageCompleted

/** Higgsfield's tools, as one account sees them. */
function stage(hooks: StageHooks): Stage {
	let next: Parameters<Stage['answer']>[0] = 'accepts'
	let state: Parameters<Stage['read']>[0] = 'waiting'
	let account: Parameters<Stage['account']>[0] = 'fine'

	const ok = (value: unknown): CallOutcome => ({ kind: 'ok', value })
	const generated = (): CallOutcome => {
		switch (next) {
			case 'accepts':
				return ok({ results: [{ id: generation.id, status: 'pending' }] })
			case 'rejects':
				return {
					kind: 'tool_error',
					message: 'Invalid request: aspect_ratio. No job submitted.',
				}
			case 'is busy':
				return { kind: 'tool_error', message: 'Too many requests' }
			case 'refuses the account':
				return { kind: 'tool_error', message: 'Insufficient credits' }
			case 'is cut off':
				return { kind: 'uncertain', message: 'MCP_TIMEOUT' }
			case 'breaks':
				return {
					kind: 'tool_error',
					message: 'nano_banana_3 backend request failed (503): down',
				}
			case 'mumbles':
				return ok({ results: [] })
			default: {
				const _exhaustive: never = next
				return _exhaustive
			}
		}
	}
	const STATUS = {
		waiting: 'in_progress',
		done: 'completed',
		failed: 'nsfw',
		unreadable: 'something_new',
	}

	const call: McpCall = async (tool, _input, signal) => {
		if (signal.aborted) return { kind: 'uncertain', message: 'aborted' }
		switch (tool) {
			case 'models_explore':
				return ok({ items: [{ id: 'nano_banana_3' }] })
			case 'estimate_image_cost':
				return ok({ cost: { credits: 1, credits_exact: 0.75 } })
			case 'balance':
				if (account === 'fine')
					return ok({ credits: 100, subscription_plan_type: 'plus' })
				return account === 'refused'
					? { kind: 'not_run', reason: 'auth', message: 'sign in again' }
					: { kind: 'uncertain', message: 'MCP_TIMEOUT' }
			case 'media_upload':
				hooks.onUpload()
				return ok({
					uploads: [
						{
							upload_url: 'https://upload.example.test/put/1',
							media_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
						},
					],
				})
			case 'media_confirm':
				return ok({})
			case 'generate_image':
				hooks.onPaid()
				return generated()
			case 'job_status':
				return state === 'broken'
					? { kind: 'tool_error', message: 'backend request failed (502)' }
					: ok({ generation: { ...generation, status: STATUS[state] } })
			default:
				throw new Error(`Unexpected tool ${tool}`)
		}
	}

	const request = (prompt: string): ProviderRequest => ({
		model: 'nano_banana_3',
		take: 0,
		input: {
			prompt,
			medias: [{ role: 'image_references', value: { $file: hooks.sha256 } }],
		},
		files: {},
		category: 'image',
	})
	return {
		provider: createHiggsfieldProvider({
			account: 'main',
			call: checkedCall(tools, call),
			usdPerCredit: 0.02,
			fetch: async () => new Response(null),
		}),
		request: request('a cat'),
		other: request('a dog'),
		answer: (value) => (next = value),
		read: (value) => (state = value),
		account: (value) => (account = value),
	}
}

providerContract('higgsfield', stage)
