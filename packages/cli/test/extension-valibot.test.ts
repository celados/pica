import type { CatalogSnapshot } from '@celados/pica-core/catalog'

import { identityOf } from '@celados/pica-core/identity'
import { validateSchema } from '@celados/pica-core/schema'
import { renderSpec } from '@celados/pica-core/spec'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ExtensionUploadFile } from '../src/docs/extension.d.ts'

import { buildCatalogDbFile, writeCacheState } from '../src/catalog/cache.ts'
import {
	defineProvider,
	extensionVendorOf,
	file,
	output,
	v,
} from '../src/extension/define.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'

const BIN = join(import.meta.dir, '../dist/pica')
const tempDir = mkdtempSync(join(tmpdir(), 'pica-ext-valibot-'))
afterAll(() => rmSync(tempDir, { recursive: true, force: true }))

function seedCatalog(dir: string) {
	const cacheDir = join(dir, 'cache', 'pica')
	mkdirSync(cacheDir, { recursive: true })
	const snapshot: CatalogSnapshot = {
		version: 1,
		generatedAt: '2026-12-30T00:00:00.000Z',
		models: [],
	}
	const sha = 'f'.repeat(64)
	buildCatalogDbFile(snapshot, sha, cacheDir, BUILTIN_VENDORS)
	writeCacheState(cacheDir, {
		sha256: sha,
		generatedAt: snapshot.generatedAt,
		checkedAt: Date.now(),
		missingCheckedAt: Date.now(),
		backoffUntil: null,
		consecutiveFailures: 0,
		lastError: null,
	})
}

async function runCli(cwd: string, args: string[]) {
	const proc = Bun.spawn([process.execPath, BIN, ...args], {
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		env: {
			...process.env,
			PICA_HOME: join(cwd, 'home'),
			XDG_CACHE_HOME: join(cwd, 'cache'),
			PICA_NO_REFRESH: '1',
			PICA_OFFLINE: '1',
		},
	})
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])
	return { stdout, stderr, text: stdout + stderr, code }
}

const sharedHandlers = {
	prefix: 'vdemo',
	name: 'Valibot Demo',
	settings: { apiKey: 'secret' as const },
	baseUrl: 'https://api.vdemo.invalid/v1',
	headers: ({ apiKey }: Record<string, unknown>) => ({
		authorization: `Bearer ${String(apiKey)}`,
	}),
	upload: async (
		uploadFile: ExtensionUploadFile,
		{
			http,
		}: {
			http: {
				postForm: (p: string, f: Record<string, unknown>) => Promise<unknown>
			}
		},
	) => {
		const res = (await http.postForm('/files', { file: uploadFile })) as {
			token: string
		}
		return res.token
	},
	submit: ({
		model,
		input,
	}: {
		model: string
		input: Record<string, unknown>
	}) => ({ path: `/gen/${model}`, json: input }),
	label: 'external_task_id',
	answer: ({ status, body }: { status: number; body: unknown }) => {
		const b = body as { code?: number; id?: string; message?: string }
		if (status === 200 && b.code === 0 && b.id) {
			return { kind: 'accepted' as const, id: b.id }
		}
		if (b.code === 4001) {
			return { kind: 'rejected' as const, message: b.message ?? 'bad' }
		}
		if (b.code === 4002) {
			return { kind: 'busy' as const, message: b.message ?? 'busy' }
		}
		if (b.code === 4003) {
			return { kind: 'account' as const, message: b.message ?? 'no credits' }
		}
		return undefined
	},
	poll: async (
		{ id }: { id: string },
		{ http }: { http: { get: (p: string) => Promise<unknown> } },
	) => {
		const res = (await http.get(`/tasks/${id}`)) as {
			status: string
			message?: string
			model_url?: string
			page_url?: string
			credits?: number
		}
		if (res.status === 'running') return { kind: 'waiting' as const }
		if (res.status === 'failed' || res.status === 'expired') {
			return { kind: 'failed' as const, message: res.message ?? res.status }
		}
		if (res.status === 'success' && res.model_url) {
			return {
				kind: 'done' as const,
				data: {
					model_url: output(res.model_url),
					...(res.page_url ? { page_url: res.page_url } : {}),
				},
				credits: res.credits,
			}
		}
		return undefined
	},
	samples: {
		upload: { token: 'tok_1' },
		answer: {
			accepted: { status: 200, body: { code: 0, id: 't_1' } },
			rejected: { status: 200, body: { code: 4001, message: 'bad' } },
			busy: { status: 200, body: { code: 4002, message: 'busy' } },
			account: { status: 200, body: { code: 4003, message: 'no credits' } },
		},
		poll: {
			waiting: { status: 'running' },
			failed: { status: 'failed', message: 'blocked' },
			expired: { status: 'expired', message: 'gone' },
			done: {
				status: 'success',
				credits: 20,
				model_url: 'https://cdn.vdemo.invalid/out.glb?Signature=abc',
				page_url: 'https://app.vdemo.invalid/view/t_1',
			},
		},
	},
}

describe('Valibot schemas for extensions', () => {
	test('Valibot and raw JSON Schema produce equivalent JSON Schema (without $schema), identical spec(id), validation, self-check, and job identity', async () => {
		const valibotFactory = defineProvider({
			...sharedHandlers,
			models: [
				{
					id: 'mesh',
					name: 'Demo Mesh',
					description: 'Generates a 3D mesh.',
					task: 'image-to-3d',
					input: v.object({
						input: file('Reference image, max 20 MB.'),
						model: v.pipe(
							v.picklist(['v3.5', 'v3.1']),
							v.description('Model version.'),
						),
						texture: v.optional(
							v.pipe(v.boolean(), v.description('Textured.')),
						),
						face_limit: v.optional(
							v.pipe(
								v.number(),
								v.integer(),
								v.minValue(48),
								v.maxValue(5_000_000),
								v.description('Max polycount.'),
							),
						),
						compress: v.optional(
							v.pipe(v.literal('geometry'), v.description('Compression.')),
						),
						callback_url: v.optional(
							v.pipe(v.string(), v.url(), v.description('Plain URL.')),
						),
						metadata: v.optional(
							v.pipe(v.record(v.string(), v.string()), v.description('Tags.')),
						),
					}),
					output: v.object({
						model_url: v.optional(file()),
						page_url: v.optional(v.pipe(v.string(), v.url())),
					}),
					example: { input: 'https://example.invalid/a.png', model: 'v3.5' },
					price: ({ input }) => ({
						credits: input.model === 'v3.5' ? 40 : 20,
						bound: 'exact',
					}),
				},
			],
		})

		const rawFactory = defineProvider({
			...sharedHandlers,
			models: [
				{
					id: 'mesh',
					name: 'Demo Mesh',
					description: 'Generates a 3D mesh.',
					task: 'image-to-3d',
					input: {
						type: 'object',
						required: ['input', 'model'],
						properties: {
							input: {
								type: 'string',
								format: 'file',
								description: 'Reference image, max 20 MB.',
							},
							model: {
								type: 'string',
								enum: ['v3.5', 'v3.1'],
								description: 'Model version.',
							},
							texture: { type: 'boolean', description: 'Textured.' },
							face_limit: {
								type: 'integer',
								minimum: 48,
								maximum: 5_000_000,
								description: 'Max polycount.',
							},
							compress: { const: 'geometry', description: 'Compression.' },
							callback_url: {
								type: 'string',
								format: 'uri',
								description: 'Plain URL.',
							},
							metadata: {
								type: 'object',
								additionalProperties: { type: 'string' },
								description: 'Tags.',
							},
						},
					},
					output: {
						type: 'object',
						properties: {
							model_url: { type: 'string', format: 'file' },
							page_url: { type: 'string', format: 'uri' },
						},
					},
					example: { input: 'https://example.invalid/a.png', model: 'v3.5' },
					price: ({ input }) => ({
						credits: input.model === 'v3.5' ? 40 : 20,
						bound: 'exact',
					}),
				},
			],
		})

		const vAcc = valibotFactory({ apiKey: 'env:K', usdPerCredit: 0.01 })
		const rAcc = rawFactory({ apiKey: 'env:K', usdPerCredit: 0.01 })
		const vVendor = extensionVendorOf(vAcc)!
		const rVendor = extensionVendorOf(rAcc)!
		const vModel = vVendor.models[0]!
		const rModel = rVendor.models[0]!

		// No $schema leaked from @valibot/to-json-schema
		const vInputSchema = vModel.inputSchema!
		const rInputSchema = rModel.inputSchema!
		expect('$schema' in vInputSchema).toBe(false)
		expect(vModel.outputSchema && '$schema' in vModel.outputSchema).toBe(false)

		// Identical spec(id), takes/makes, default_usd
		const toSpecModel = (m: typeof vModel) => ({
			...m,
			status: 'active' as const,
			inputSchema: m.inputSchema!,
			...(m.outputSchema
				? { outputSchema: m.outputSchema }
				: { outputSchema: undefined }),
		})
		expect(renderSpec(toSpecModel(vModel))).toBe(
			renderSpec(toSpecModel(rModel)),
		)
		expect(vModel.takes).toEqual(rModel.takes)
		expect(vModel.makes).toEqual(rModel.makes)
		expect(vVendor.defaultCallUsd(vModel, 0.01)).toBe(
			rVendor.defaultCallUsd(rModel, 0.01),
		)

		// Identical validation on valid & invalid inputs (including $file refs)
		const validCall = {
			input: { $file: 'a'.repeat(64) },
			model: 'v3.1',
			face_limit: 500,
			compress: 'geometry',
			callback_url: 'https://hook.invalid/cb',
			metadata: { env: 'test' },
		}
		const invalidCall = {
			input: 123,
			model: 'unknown',
			face_limit: 10,
		}
		expect(validateSchema(vInputSchema, validCall)).toEqual([])
		expect(validateSchema(rInputSchema, validCall)).toEqual([])
		expect(validateSchema(vInputSchema, invalidCall)).toEqual(
			validateSchema(rInputSchema, invalidCall),
		)

		// Identical task identity
		const idV = await identityOf({
			model: vModel.id,
			input: validCall,
			take: 0,
		})
		const idR = await identityOf({
			model: rModel.id,
			input: validCall,
			take: 0,
		})
		expect(idV.id).toBe(idR.id)

		// Both pass self-check identically (including v.pipe(v.string(), v.url()) -> format: 'uri')
		const vReport = await vVendor.selfCheck!()
		const rReport = await rVendor.selfCheck!()
		expect(vReport.ok).toBe(true)
		expect(rReport.ok).toBe(true)
		expect(vReport.passed).toEqual(rReport.passed)
		expect(vReport.failed).toEqual([])
	})

	test('v.optional(x, default) documents default in schema without filling it into requests or task identity', async () => {
		const seenByPrice: Record<string, unknown>[] = []
		const seenBySubmit: Record<string, unknown>[] = []
		const factory = defineProvider({
			...sharedHandlers,
			submit: ({ model, input }) => {
				seenBySubmit.push(structuredClone(input))
				return { path: `/gen/${model}`, json: input }
			},
			models: [
				{
					id: 'draw',
					name: 'Draw',
					task: 'text-to-image',
					input: v.object({
						prompt: v.string(),
						texture: v.optional(v.boolean(), true),
						style: v.optional(v.string(), 'natural'),
					}),
					output: v.object({
						model_url: v.optional(file()),
						page_url: v.optional(v.pipe(v.string(), v.url())),
					}),
					example: { prompt: 'a wooden cube' },
					price: ({ input }) => {
						seenByPrice.push({ ...input })
						return {
							credits: input.texture === false ? 10 : 20,
							bound: 'exact',
						}
					},
				},
			],
		})
		const acc = factory({ apiKey: 'inline', usdPerCredit: 0.01 })
		const vendor = extensionVendorOf(acc)!
		const model = vendor.models[0]!

		// Default appears in converted schema and spec(id)
		const props = model.inputSchema!.properties as Record<
			string,
			Record<string, unknown>
		>
		expect(props.texture?.default).toBe(true)
		expect(props.style?.default).toBe('natural')
		expect(
			renderSpec({
				...model,
				status: 'active',
				inputSchema: model.inputSchema!,
				...(model.outputSchema
					? { outputSchema: model.outputSchema }
					: { outputSchema: undefined }),
			}),
		).toContain('default: true')

		// Running prepare / price / submit does NOT fill defaults into input
		const provider = vendor.provider(acc)
		const prepared = await provider.prepare(
			{
				model: 'draw',
				input: { prompt: 'a wooden cube' },
				take: 0,
				files: {},
			},
			new AbortController().signal,
		)
		expect(prepared.price?.quote.nanoUsd).toBe(20 * 10_000_000)
		expect(seenByPrice.at(-1)).toEqual({ prompt: 'a wooden cube' })
		expect('texture' in (seenByPrice.at(-1) ?? {})).toBe(false)
		expect('style' in (seenByPrice.at(-1) ?? {})).toBe(false)

		const report = await vendor.selfCheck!()
		expect(report.ok).toBe(true)
		expect(seenBySubmit.at(-1)).toEqual({ prompt: 'a wooden cube' })

		// Identity without default !== identity with explicit default value
		const withoutDefault = await identityOf({
			model: 'vdemo:draw',
			input: { prompt: 'a wooden cube' },
			take: 0,
		})
		const withExplicit = await identityOf({
			model: 'vdemo:draw',
			input: { prompt: 'a wooden cube', texture: true },
			take: 0,
		})
		expect(withoutDefault.id).not.toBe(withExplicit.id)
	})

	test('rejects transform, async, fallback, and non-JSON-Schema actions at load time with model, field, and fix', () => {
		const tryModel = (input: unknown, outputSchema?: unknown): string => {
			try {
				defineProvider({
					...sharedHandlers,
					models: [
						{
							id: 'sculpt',
							name: 'Sculpt',
							task: 'text-to-3d',
							input: input as Record<string, unknown>,
							...(outputSchema !== undefined
								? { output: outputSchema as Record<string, unknown> }
								: {}),
						},
					],
				})
				return 'NO_ERROR'
			} catch (error) {
				return error instanceof Error ? error.message : String(error)
			}
		}

		// 1. v.transform in a nested field
		const transformErr = tryModel(
			v.object({
				options: v.object({
					prompt: v.pipe(
						v.string(),
						v.transform((s) => s.trim()),
					),
				}),
			}),
		)
		expect(transformErr).toContain('model "sculpt"')
		expect(transformErr).toContain('field "options.prompt"')
		expect(transformErr).toContain('transform')
		expect(transformErr).toContain('Remove')

		// 2. Built-in transformation action (v.trim)
		const trimErr = tryModel(
			v.object({
				prompt: v.pipe(v.string(), v.trim()),
			}),
		)
		expect(trimErr).toContain('model "sculpt"')
		expect(trimErr).toContain('field "prompt"')
		expect(trimErr).toContain('trim')

		// 3. Async schema (v.objectAsync) — toJsonSchema would silently accept without our guard!
		const asyncObjErr = tryModel(
			v.objectAsync({
				prompt: v.string(),
			}),
		)
		expect(asyncObjErr).toContain('model "sculpt"')
		expect(asyncObjErr).toContain('async')
		expect(asyncObjErr).toContain('synchronous')

		// 4. Async pipe on a specific field (v.pipeAsync)
		const asyncFieldErr = tryModel(
			v.objectAsync({
				prompt: v.pipeAsync(v.string(), v.description('hi')),
			}),
		)
		expect(asyncFieldErr).toContain('model "sculpt"')
		expect(asyncFieldErr).toContain('async')

		// Also sync object containing an async pipe (via cast as an author might do in JS/loose TS)
		const asyncNestedErr = tryModel(
			v.object({
				prompt: v.pipeAsync(
					v.string(),
					v.description('hi'),
				) as unknown as v.GenericSchema,
			}),
		)
		expect(asyncNestedErr).toContain('model "sculpt"')
		expect(asyncNestedErr).toContain('field "prompt"')
		expect(asyncNestedErr).toContain('async')

		// 5. v.fallback() — would silently lose semantics in toJsonSchema
		const fallbackErr = tryModel(
			v.object({
				mode: v.fallback(v.string(), 'fast'),
			}),
		)
		expect(fallbackErr).toContain('model "sculpt"')
		expect(fallbackErr).toContain('field "mode"')
		expect(fallbackErr).toContain('fallback')
		expect(fallbackErr).toContain('v.optional()')

		// 6. Non-convertible validation action (v.check) in output pinpoints exact field
		const checkErr = tryModel(
			v.object({ prompt: v.string() }),
			v.object({
				items: v.array(
					v.object({
						tag: v.pipe(
							v.string(),
							v.check((s) => s.startsWith('x')),
						),
					}),
				),
			}),
		)
		expect(checkErr).toContain('model "sculpt"')
		expect(checkErr).toContain('output')
		expect(checkErr).toContain('field "items[].tag"')
		expect(checkErr).toContain('check')
	})

	test('type inference: price receives v.InferInput per model without wrapper, raw JSON Schema stays Record<string, unknown>', () => {
		const factory = defineProvider({
			...sharedHandlers,
			models: [
				{
					id: 'text',
					name: 'Text',
					task: 'text-to-3d',
					input: v.object({
						prompt: v.string(),
						model: v.picklist(['v3.5', 'v3.1']),
						texture: v.optional(v.boolean(), true),
					}),
					price: ({ input }) => {
						const prompt: string = input.prompt
						const version: 'v3.5' | 'v3.1' = input.model
						const texture: boolean | undefined = input.texture
						// @ts-expect-error default is NOT filled in: InferInput keeps texture optional
						const strictTexture: boolean = input.texture
						// @ts-expect-error typo in parameter name must fail typecheck
						const typo = input.promt
						void prompt
						void version
						void texture
						void strictTexture
						void typo
						return { credits: input.model === 'v3.5' ? 40 : 20, bound: 'exact' }
					},
				},
				{
					id: 'image',
					name: 'Image',
					task: 'image-to-3d',
					input: v.object({
						input: file('Reference image'),
						model: v.picklist(['v3.5', 'v3.1']),
						quad: v.optional(v.boolean()),
					}),
					price: ({ input, files }) => {
						const ref = input.input
						const facts =
							typeof ref === 'object' && '$file' in ref
								? files[ref.$file]
								: undefined
						const quad: boolean | undefined = input.quad
						// @ts-expect-error prompt belongs to the other model, not this one
						const wrongModelField = input.prompt
						void facts
						void quad
						void wrongModelField
						return { credits: 30, bound: 'exact' }
					},
				},
				{
					id: 'raw',
					name: 'Raw JSON Schema',
					task: 'text-to-image',
					input: {
						type: 'object',
						required: ['prompt'],
						properties: { prompt: { type: 'string' } },
					},
					price: ({ input }) => {
						const rec: Record<string, unknown> = input
						const anyProp: unknown = input.anything
						void rec
						void anyProp
						return { credits: 5, bound: 'exact' }
					},
				},
			],
		})
		expect(typeof factory).toBe('function')
	})

	test('built CLI loads Valibot extension without node_modules and reports bad transform with file and field', async () => {
		const dir = mkdtempSync(join(tempDir, 'cli-valibot-'))
		seedCatalog(dir)

		writeFileSync(
			join(dir, 'ext.ts'),
			`import { defineProvider, file, output, v } from '@celados/pica/extension'

export const demo = defineProvider({
	prefix: 'demo',
	name: 'Demo',
	settings: { apiKey: 'secret' },
	baseUrl: 'https://api.demo.invalid/v1',
	headers: ({ apiKey }) => ({ authorization: \`Bearer \${String(apiKey)}\` }),
	models: [
		{
			id: 'draw',
			name: 'Demo Draw',
			task: 'text-to-image',
			input: v.object({
				prompt: v.pipe(v.string(), v.description('Prompt.')),
				quality: v.optional(v.picklist(['std', 'hd'])),
				ref: v.optional(file('Optional reference.')),
			}),
			output: v.object({
				image_url: file(),
				page_url: v.optional(v.pipe(v.string(), v.url())),
			}),
			example: { prompt: 'a lantern' },
			price: ({ input }) => ({
				credits: input.quality === 'hd' ? 20 : 10,
				bound: 'exact',
			}),
		},
	],
	upload: async (f, { http }) => {
		const res = (await http.postForm('/files', { file: f })) as { token: string }
		return res.token
	},
	submit: ({ model, input }) => ({ path: \`/gen/\${model}\`, json: input }),
	answer: ({ status, body }) => {
		const b = body as { id?: string; err?: string }
		if (status === 200 && b.id) return { kind: 'accepted', id: b.id }
		if (b.err === 'bad') return { kind: 'rejected', message: 'bad' }
		return undefined
	},
	poll: async ({ id }, { http }) => {
		const res = (await http.get(\`/tasks/\${id}\`)) as {
			status: string
			url?: string
			page_url?: string
		}
		if (res.status === 'running') return { kind: 'waiting' }
		if (res.status === 'failed') return { kind: 'failed', message: 'failed' }
		if (res.status === 'done' && res.url) {
			return {
				kind: 'done',
				data: { image_url: output(res.url), page_url: res.page_url },
			}
		}
		return undefined
	},
	samples: {
		upload: { token: 'tok_1' },
		answer: {
			accepted: { status: 200, body: { id: 't_1' } },
			rejected: { status: 400, body: { err: 'bad' } },
		},
		poll: {
			waiting: { status: 'running' },
			failed: { status: 'failed' },
			done: {
				status: 'done',
				url: 'https://cdn.demo.invalid/1.png?Signature=x',
				page_url: 'https://app.demo.invalid/1',
			},
		},
	},
})
`,
		)
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica } from '@celados/pica/config'
import { demo } from './ext.ts'

export default definePica({
	providers: [demo({ apiKey: 'env:DEMO_KEY', usdPerCredit: 0.01 })],
})
`,
		)

		const check = await runCli(dir, ['config.check', '{ offline: true }'])
		expect(check.code).toBe(0)
		expect(check.stdout).toContain('prefix: demo')
		expect(check.stdout).toContain('status: ok')

		const plan = await runCli(dir, [
			'plan',
			'--code',
			"await generate('demo:draw', { prompt: 'hi', quality: 'hd' })",
		])
		expect(plan.code).toBe(0)
		expect(plan.stdout).toContain('$0.20 (exact)')

		// Broken transform in ext.ts reports INVALID_CONFIG with model + field
		writeFileSync(
			join(dir, 'ext.ts'),
			`import { defineProvider, v } from '@celados/pica/extension'
export const demo = defineProvider({
	prefix: 'demo',
	name: 'Demo',
	baseUrl: 'https://api.demo.invalid/v1',
	models: [{
		id: 'draw',
		name: 'Draw',
		task: 'text-to-image',
		input: v.object({ prompt: v.pipe(v.string(), v.transform((s) => s.trim())) }),
	}],
	submit: ({ input }) => ({ path: '/gen', json: input }),
	answer: () => undefined,
	poll: async () => undefined,
})
`,
		)
		const bad = await runCli(dir, ['config.check', '{ offline: true }'])
		expect(bad.code).toBe(1)
		expect(bad.text).toContain('INVALID_CONFIG')
		expect(bad.text).toContain('model "draw"')
		expect(bad.text).toContain('field "prompt"')
		expect(bad.text).toContain('transform')
	})
})
