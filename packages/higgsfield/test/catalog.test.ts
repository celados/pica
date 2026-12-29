import type {
	CallOutcome,
	HiggsfieldCall,
} from '@celados/pica-higgsfield/transport'

import {
	collectHiggsfieldCatalog,
	higgsfieldModelToCatalog,
} from '@celados/pica-higgsfield/catalog'
import { describe, expect, test } from 'bun:test'

import fixtures from './fixtures/higgsfield-samples.json' with { type: 'json' }

const sampleModels = fixtures.models as Record<string, Record<string, unknown>>
const sampleEstimates = fixtures.estimates as Record<
	string,
	Record<string, unknown>
>

describe('higgsfieldModelToCatalog', () => {
	test('converts Higgsfield models into provider-neutral rows without USD prices or account fields', () => {
		const poisoned = {
			...sampleModels.nano_banana_3!,
			unlim: {
				available: true,
				remaining: 42,
				expires_at: '2027-01-01T00:00:00Z',
			},
			free_gens: [{ id: 'user_secret_free_gen', remaining: 3 }],
			account: 'alice.private@example.test',
			user_id: 'usr_999999',
		}

		const model = higgsfieldModelToCatalog({
			modelId: 'nano_banana_3',
			raw: poisoned,
			defaultCredits: 0.5,
		})

		expect(model).not.toBeNull()
		expect(model).toMatchObject({
			id: 'hf:nano_banana_3',
			provider: 'hf',
			name: 'Nano Banana 3',
			task: 'text-to-image',
			category: 'image',
			takes: ['text', 'image', 'video'],
			makes: ['image'],
			unitPrice: null,
			unit: null,
			defaultCredits: 0.5,
			quotable: true,
			popularityRank: null,
			releasedAt: null,
			updatedAt: null,
			family: 'Google',
			kind: 'inference',
			license: null,
		})

		// Account-scoped data must never enter the catalog row.
		const serialized = JSON.stringify(model)
		expect(serialized).not.toContain('alice.private')
		expect(serialized).not.toContain('usr_999999')
		expect(serialized).not.toContain('user_secret_free_gen')

		// Refused account/session params must not be emitted into model_fields.
		const paramPaths = model!.fields
			.filter((f) => f.dir === 'params')
			.map((f) => f.path)
		expect(paramPaths).toContain('prompt')
		expect(paramPaths).toContain('resolution')
		expect(paramPaths).toContain('medias[].value')
		expect(paramPaths).toContain('medias[].role')
		expect(paramPaths).not.toContain('use_unlim')
		expect(paramPaths).not.toContain('folder_id')
		expect(paramPaths).not.toContain('workspace_id')
		expect(paramPaths).not.toContain('run_id')
		expect(paramPaths).not.toContain('model')

		// Response file marker is preserved.
		expect(
			model!.fields.find(
				(f) => f.dir === 'response' && f.path === 'results.rawUrl',
			),
		).toMatchObject({
			isFile: true,
			type: 'File',
		})
	})

	test('derives multimodal takes from medias roles and 3D model_url', () => {
		const video = higgsfieldModelToCatalog({
			modelId: 'seedance_2_6',
			raw: sampleModels.seedance_2_6!,
			defaultCredits: 35,
		})
		expect(video?.takes).toEqual(['text', 'image', 'video', 'audio'])
		expect(video?.makes).toEqual(['video'])

		const retexture = higgsfieldModelToCatalog({
			modelId: 'meshy_v7_retexture',
			raw: {
				id: 'meshy_v7_retexture',
				name: 'Meshy 7 Retexture',
				provider_name: 'Meshy',
				description: 'Retexture an existing mesh.',
				output_type: '3d',
				parameters: [
					{
						name: 'model_url',
						required: 'required',
						type: 'string',
						description: 'Input asset URL.',
					},
				],
				medias: [],
				tags: ['3d', 'retexture'],
			},
			defaultCredits: 9.5,
		})
		expect(retexture?.takes).toEqual(['text', '3d'])
		expect(retexture?.makes).toEqual(['3d'])
	})

	test('marks models without a default credit estimate as unquotable', () => {
		const unquotable = higgsfieldModelToCatalog({
			modelId: 'topaz_image',
			raw: sampleModels.topaz_image!,
			defaultCredits: null,
		})
		expect(unquotable).toMatchObject({
			unitPrice: null,
			unit: null,
			defaultCredits: null,
			quotable: false,
			popularityRank: null,
		})
	})

	test('rejects auto model', () => {
		expect(
			higgsfieldModelToCatalog({
				modelId: 'auto',
				raw: { ...sampleModels.nano_banana_3!, id: 'auto' },
				defaultCredits: 0.5,
			}),
		).toBeNull()
	})
})

describe('collectHiggsfieldCatalog', () => {
	test('paginates every type, fetches get + estimate_*_cost only, strips account names from errors, and sorts deterministically', async () => {
		const ACCOUNT = 'secret.account.name'
		const calledTools: string[] = []
		const listPagesSeen: string[] = []
		const audioEstimateInputs: Record<string, unknown>[] = []
		const threeDEstimateInputs: Record<string, unknown>[] = []

		const musicModel = {
			id: 'sonilo_music',
			name: 'Sonilo Music',
			provider_name: 'Sonilo',
			description: 'Music generator requiring duration.',
			output_type: 'audio',
			parameters: [
				{
					name: 'duration',
					required: 'required',
					type: 'number',
					min: 15,
					max: 120,
				},
			],
			medias: [],
			tags: ['music'],
		}

		const mockCall: HiggsfieldCall = async (
			tool,
			input,
		): Promise<CallOutcome> => {
			calledTools.push(tool)

			if (tool === 'models_explore' && input.action === 'list') {
				const type = String(input.type)
				const after = input.after ? String(input.after) : ''
				listPagesSeen.push(`${type}:${after}`)
				if (type === 'image' && !after) {
					return {
						kind: 'ok',
						value: {
							items: [{ id: 'auto' }, { id: 'topaz_image' }],
							has_more: true,
							next_page_token: 'p2',
						},
					}
				}
				if (type === 'image' && after === 'p2') {
					return {
						kind: 'ok',
						value: {
							items: [{ id: 'nano_banana_3' }, { id: 'broken_model' }],
							has_more: false,
						},
					}
				}
				if (type === 'video') {
					return {
						kind: 'ok',
						value: {
							items: [{ id: 'auto' }, { id: 'seedance_2_6' }],
							has_more: false,
						},
					}
				}
				if (type === 'audio') {
					return {
						kind: 'ok',
						value: {
							items: [{ id: 'sonilo_music' }, { id: 'seed_audio' }],
							has_more: false,
						},
					}
				}
				if (type === '3d') {
					return {
						kind: 'ok',
						value: {
							items: [{ id: 'meshy_v7_image_to_3d' }],
							has_more: false,
						},
					}
				}
			}

			if (tool === 'models_explore' && input.action === 'get') {
				const id = String(input.model_id)
				if (id === 'broken_model') {
					return {
						kind: 'tool_error',
						message: `[account ${ACCOUNT}] model broken_model failed to load`,
					}
				}
				if (id === 'sonilo_music') return { kind: 'ok', value: musicModel }
				const payload = sampleModels[id]
				if (payload) return { kind: 'ok', value: payload }
				return { kind: 'tool_error', message: `unknown model ${id}` }
			}

			if (tool === 'estimate_image_cost') {
				const params = input.params as Record<string, unknown>
				if (params.model === 'topaz_image') {
					return {
						kind: 'tool_error',
						message: 'does not support cost estimation',
					}
				}
				return {
					kind: 'ok',
					value: sampleEstimates[String(params.model)] ?? {
						cost: { credits: 1 },
					},
				}
			}

			if (tool === 'estimate_video_cost') {
				const params = input.params as Record<string, unknown>
				return {
					kind: 'ok',
					value: sampleEstimates[String(params.model)]!,
				}
			}

			if (tool === 'estimate_audio_cost') {
				audioEstimateInputs.push(input)
				const params = input.params as Record<string, unknown>
				if (params.model === 'sonilo_music') {
					if (params.duration !== 15 || typeof params.prompt !== 'string') {
						return {
							kind: 'tool_error',
							message: 'duration and prompt required',
						}
					}
					return { kind: 'ok', value: { cost: { credits: 0.94 } } }
				}
				return { kind: 'ok', value: sampleEstimates.seed_audio! }
			}

			if (tool === 'estimate_3d_cost') {
				threeDEstimateInputs.push(input)
				return { kind: 'ok', value: sampleEstimates.meshy_v7_image_to_3d! }
			}

			return {
				kind: 'not_run',
				reason: 'invalid',
				message: `unexpected tool ${tool}`,
			}
		}

		const result = await collectHiggsfieldCatalog({
			call: mockCall,
			concurrency: 2,
			paceMs: 0,
			now: () => new Date('2026-12-30T00:00:00.000Z'),
		})

		// Only free read-only tools were ever called.
		const allowedTools = new Set([
			'models_explore',
			'estimate_image_cost',
			'estimate_video_cost',
			'estimate_audio_cost',
			'estimate_3d_cost',
		])
		for (const tool of calledTools) {
			expect(allowedTools.has(tool)).toBe(true)
		}

		// Paginated all 4 types including page 2 of image.
		expect(listPagesSeen).toEqual([
			'image:',
			'image:p2',
			'video:',
			'audio:',
			'3d:',
		])

		// 7 listed non-auto ids; 1 failed get; 6 parsed; 5 quoted (topaz_image unquotable).
		expect(result.listed).toBe(7)
		expect(result.snapshot.models.map((m) => m.id)).toEqual([
			'hf:meshy_v7_image_to_3d',
			'hf:nano_banana_3',
			'hf:seed_audio',
			'hf:seedance_2_6',
			'hf:sonilo_music',
			'hf:topaz_image',
		])
		expect(result.quotedCount).toBe(5)

		// Required numeric min + audio prompt/context were passed; 3D omitted use_unlim.
		expect(
			audioEstimateInputs.find(
				(i) => (i.params as Record<string, unknown>).model === 'sonilo_music',
			),
		).toMatchObject({
			context: 'pica catalog',
			params: {
				model: 'sonilo_music',
				prompt: 'test',
				duration: 15,
				use_unlim: false,
			},
		})
		expect(threeDEstimateInputs).toHaveLength(1)
		expect(
			(threeDEstimateInputs[0]!.params as Record<string, unknown>).use_unlim,
		).toBeUndefined()

		// topaz_image is present as unquotable (not a failure); broken_model is a get failure without account leakage.
		expect(
			result.snapshot.models.find((m) => m.id === 'hf:topaz_image'),
		).toMatchObject({
			defaultCredits: null,
			quotable: false,
			unitPrice: null,
		})
		expect(result.failures).toHaveLength(1)
		expect(result.failures[0]).toMatchObject({
			modelId: 'broken_model',
			stage: 'get',
		})
		expect(JSON.stringify(result.failures)).not.toContain(ACCOUNT)
		expect(JSON.stringify(result.snapshot)).not.toContain(ACCOUNT)
	})
})
