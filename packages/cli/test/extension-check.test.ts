import type { CatalogSnapshot } from '@celados/pica-core/catalog'

import { identityOf } from '@celados/pica-core/identity'
import { afterAll, describe, expect, test } from 'bun:test'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
	ExtensionDefinition,
	HttpExtensionDefinition,
} from '../src/docs/extension.d.ts'
import type { Machine } from '../src/run/executor.ts'

import { buildCatalogDbFile, writeCacheState } from '../src/catalog/cache.ts'
import { VALID_BOUNDS } from '../src/extension/adapter.ts'
import {
	defineProvider,
	extensionVendorOf,
	output,
	SETTING_KINDS_LIST,
} from '../src/extension/define.ts'
import {
	ANSWER_KINDS,
	MCP_SAMPLE_POLL_KEYS,
	POLL_KINDS,
	SAMPLE_ANSWER_KEYS,
	SAMPLE_POLL_KEYS,
} from '../src/extension/self-check.ts'
import { LocalFiles } from '../src/files/local.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { Run } from '../src/run/executor.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'

type InlineDefinition = Extract<HttpExtensionDefinition, { catalog?: never }>

const BIN = join(import.meta.dir, '../dist/pica')
const DOCS_DIR = join(import.meta.dir, '../src/docs')

const tempDir = mkdtempSync(join(tmpdir(), 'pica-ext-check-'))
afterAll(() => rmSync(tempDir, { recursive: true, force: true }))

function makeCompleteDef(
	overrides: Partial<Omit<InlineDefinition, 'lookup'>> = {},
): InlineDefinition {
	return {
		prefix: 'checkext',
		name: 'CheckExt',
		settings: { apiKey: 'secret' },
		baseUrl: 'https://api.checkext.invalid/v1',
		headers: ({ apiKey }) => ({ authorization: `Bearer ${String(apiKey)}` }),
		models: [
			{
				id: 'draw',
				name: 'CheckExt Draw',
				description: 'Draws from a prompt and optional reference image.',
				task: 'text-to-image',
				input: {
					type: 'object',
					required: ['prompt'],
					properties: {
						prompt: { type: 'string' },
						image_url: { type: 'string', format: 'file' },
					},
				},
				output: {
					type: 'object',
					properties: { image_url: { type: 'string', format: 'file' } },
				},
				example: { prompt: 'a ceramic lantern' },
				price: () => ({ credits: 10, bound: 'exact' }),
			},
		],
		upload: async (file, { http }) => {
			const res = (await http.postForm('/files', { file })) as {
				data: { token: string }
			}
			return res.data.token
		},
		submit: ({ model, input }) => ({ path: `/gen/${model}`, json: input }),
		label: 'external_task_id',
		answer: ({ status, body }) => {
			const b = body as {
				code?: number
				message?: string
				data?: { id?: string }
			}
			if (status === 200 && b.code === 0 && b.data?.id) {
				return { kind: 'accepted', id: b.data.id }
			}
			if (b.code === 4001) {
				return { kind: 'rejected', message: b.message ?? 'rejected' }
			}
			if (b.code === 4002) {
				return { kind: 'busy', message: b.message ?? 'busy' }
			}
			if (b.code === 4003) {
				return { kind: 'account', message: b.message ?? 'account' }
			}
			return undefined
		},
		poll: async ({ id }, { http }) => {
			const res = (await http.get(`/tasks/${id}`)) as {
				data: {
					status: string
					message?: string
					credits?: number
					image_url?: string
				}
			}
			const { data } = res
			if (data.status === 'running') return { kind: 'waiting' }
			if (data.status === 'failed' || data.status === 'expired') {
				return { kind: 'failed', message: data.message ?? data.status }
			}
			if (data.status === 'success' && data.image_url) {
				return {
					kind: 'done',
					data: { image_url: output(data.image_url) },
					credits: data.credits,
				}
			}
			return undefined
		},
		find: async ({ sentAt }, { http }) => {
			const res = (await http.get('/tasks/history', {
				query: { since: sentAt.toISOString() },
			})) as { data: { items: { id: string; external_task_id?: string }[] } }
			return res.data.items.map((item) => ({
				id: item.id,
				label: item.external_task_id,
			}))
		},
		balance: async ({ http }) => {
			const res = (await http.get('/balance')) as {
				data: { credits: number; plan?: string }
			}
			return { credits: res.data.credits, plan: res.data.plan }
		},
		samples: {
			upload: { data: { token: 'tok_uploaded_1' } },
			answer: {
				accepted: { status: 200, body: { code: 0, data: { id: 't_1' } } },
				rejected: { status: 200, body: { code: 4001, message: 'bad input' } },
				busy: { status: 200, body: { code: 4002, message: 'queue full' } },
				account: { status: 200, body: { code: 4003, message: 'no credits' } },
			},
			poll: {
				waiting: { data: { status: 'running' } },
				failed: { data: { status: 'failed', message: 'blocked' } },
				expired: { data: { status: 'expired', message: 'file expired' } },
				done: {
					data: {
						status: 'success',
						credits: 10,
						image_url:
							'https://cdn.checkext.invalid/t_1.png?Signature=abc&Expires=9999',
					},
				},
			},
			find: {
				body: {
					data: {
						items: [{ id: 't_1', external_task_id: 'sample-label-1' }],
					},
				},
				label: 'sample-label-1',
				id: 't_1',
			},
			balance: { data: { credits: 100, plan: 'studio' } },
		},
		...overrides,
	}
}

async function selfCheckOf(def: ExtensionDefinition) {
	const factory = defineProvider(def)
	const account =
		'mcp' in def
			? factory({ account: 'main', usdPerCredit: 0.01 })
			: factory({ apiKey: 'env:TEST_KEY', usdPerCredit: 0.01 })
	const vendor = extensionVendorOf(account)!
	return await vendor.selfCheck!()
}

function seedCatalog(dir: string) {
	const cacheDir = join(dir, 'cache', 'pica')
	mkdirSync(cacheDir, { recursive: true })
	const snapshot: CatalogSnapshot = {
		version: 1,
		generatedAt: '2026-12-30T00:00:00.000Z',
		models: [],
	}
	const sha = 'e'.repeat(64)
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

async function runCli(
	cwd: string,
	args: string[],
	envOverrides: Record<string, string> = {},
) {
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
			...envOverrides,
		},
	})
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])
	return { stdout, stderr, text: stdout + stderr, code }
}

describe('extension offline self-check (§7)', () => {
	test('passes a complete extension in milliseconds with zero network calls and zero not_checked', async () => {
		const started = performance.now()
		const report = await selfCheckOf(makeCompleteDef())
		const elapsedMs = performance.now() - started

		expect(report.ok).toBe(true)
		expect(report.failed).toEqual([])
		expect(report.notChecked).toEqual([])
		expect(report.passed).toEqual(
			expect.arrayContaining([
				'headers',
				'upload',
				'model.draw.schema',
				'model.draw.example',
				'model.draw.price',
				'model.draw.submit',
				'answer.accepted',
				'answer.rejected',
				'answer.busy',
				'answer.account',
				'poll.waiting',
				'poll.failed',
				'poll.expired',
				'poll.done',
				'poll.refresh',
				'find',
				'balance',
			]),
		)
		expect(elapsedMs).toBeLessThan(200)
	})

	test('missing samples are reported as not_checked and NEVER as passed', async () => {
		const base = makeCompleteDef()
		const report = await selfCheckOf({
			...base,
			samples: {
				answer: {
					accepted: base.samples!.answer!.accepted,
				},
				poll: {
					done: base.samples!.poll!.done,
				},
			},
		})
		expect(report.ok).toBe(true)
		expect(report.failed).toEqual([])
		for (const omitted of [
			'upload',
			'answer.rejected',
			'answer.busy',
			'answer.account',
			'poll.waiting',
			'poll.failed',
			'poll.expired',
			'find',
			'balance',
		]) {
			expect(report.notChecked).toContain(omitted)
			expect(report.passed).not.toContain(omitted)
		}
		expect(report.passed).toContain('answer.accepted')
		expect(report.passed).toContain('poll.done')
		expect(report.passed).toContain('poll.refresh')
	})

	test('price() that needs a real file keeps quotable = 1 and passes self-check while default_usd stays null', async () => {
		const factory = defineProvider(
			makeCompleteDef({
				models: [
					{
						id: 'video-edit',
						name: 'Video Edit',
						description: 'Priced by input video duration.',
						task: 'video-to-video',
						input: {
							type: 'object',
							required: ['video_url'],
							properties: {
								video_url: { type: 'string', format: 'file' },
							},
						},
						output: {
							type: 'object',
							properties: { video_url: { type: 'string', format: 'file' } },
						},
						example: { video_url: 'https://example.invalid/in.mp4' },
						price: ({ input, files }) => {
							const ref = input.video_url as { $file?: string } | undefined
							const facts = ref?.$file ? files[ref.$file] : undefined
							if (!facts?.durationSec) {
								throw new Error('needs probed video duration')
							}
							return {
								credits: Math.ceil(facts.durationSec) * 5,
								bound: 'exact',
							}
						},
					},
				],
			}),
		)
		const acc = factory({ apiKey: 'env:K', usdPerCredit: 0.02 })
		const vendor = extensionVendorOf(acc)!
		expect(vendor.models[0]!.quotable).toBe(true)
		expect(vendor.models[0]!.defaultCredits).toBeNull()
		expect(vendor.defaultCallUsd(vendor.models[0]!, 0.02)).toBeNull()

		const report = await vendor.selfCheck!()
		expect(report.ok).toBe(true)
		expect(report.passed).toContain('model.video-edit.price')
	})

	test('detects non-deterministic submit, dropped input files, leaked secrets, and poll URL caching', async () => {
		// Non-deterministic submit
		let tick = 0
		const nonDet = await selfCheckOf(
			makeCompleteDef({
				submit: ({ model, input }) => ({
					path: `/gen/${model}`,
					json: { ...input, nonce: ++tick },
				}),
			}),
		)
		expect(nonDet.ok).toBe(false)
		expect(nonDet.failed[0]!.message).toContain('deterministic')

		// Dropped input file
		const droppedFile = await selfCheckOf(
			makeCompleteDef({
				submit: ({ model, input }) => ({
					path: `/gen/${model}`,
					json: { prompt: input.prompt },
				}),
			}),
		)
		expect(droppedFile.ok).toBe(false)
		expect(droppedFile.failed[0]!.message).toContain(
			'dropped uploaded input file',
		)

		// Secret leaked in headers -> thrown error must never expose synthetic secret
		const leakedSecret = await selfCheckOf(
			makeCompleteDef({
				headers: ({ apiKey }) => {
					throw new Error(`bad key ${String(apiKey)}`)
				},
			}),
		)
		expect(leakedSecret.ok).toBe(false)
		expect(leakedSecret.failed[0]!.message).not.toContain(
			'pica-self-check-secret',
		)
		expect(leakedSecret.failed[0]!.message).toContain('[secret]')

		// Hardcoded download URL in poll() fails poll.refresh
		const cachedUrl = await selfCheckOf(
			makeCompleteDef({
				poll: async (_args, { http }) => {
					const res = (await http.get('/tasks/t_1')) as {
						data: { status: string; message?: string }
					}
					if (res.data.status === 'running') return { kind: 'waiting' }
					if (res.data.status === 'failed' || res.data.status === 'expired') {
						return { kind: 'failed', message: res.data.message ?? 'err' }
					}
					return {
						kind: 'done',
						data: {
							image_url: output('https://cdn.checkext.invalid/static.png'),
						},
					}
				},
			}),
		)
		expect(cachedUrl.ok).toBe(false)
		expect(cachedUrl.failed[0]!.check).toBe('poll.refresh')
		expect(cachedUrl.failed[0]!.message).toContain('identical file URLs')
	})

	test('all 10 common author mistakes produce clear, actionable messages', async () => {
		const base = makeCompleteDef()

		// 1. Forgotten output()
		const m1 = await selfCheckOf(
			makeCompleteDef({
				poll: async ({ id }, { http }) => {
					const res = (await http.get(`/tasks/${id}`)) as {
						data: { status: string; message?: string; image_url?: string }
					}
					if (res.data.status === 'running') return { kind: 'waiting' }
					if (res.data.status === 'failed' || res.data.status === 'expired') {
						return { kind: 'failed', message: res.data.message ?? 'err' }
					}
					return {
						kind: 'done',
						data: { image_url: res.data.image_url },
					}
				},
			}),
		)
		expect(m1.ok).toBe(false)
		expect(m1.failed[0]!.message).toContain('data.image_url')
		expect(m1.failed[0]!.message).toContain('output(url)')

		// 1b. Partially marked result: one file wrapped with output(), second signed URL left raw
		const m1Partial = await selfCheckOf(
			makeCompleteDef({
				poll: async ({ id }, { http }) => {
					const res = (await http.get(`/tasks/${id}`)) as {
						data: { status: string; message?: string; image_url?: string }
					}
					if (res.data.status === 'running') return { kind: 'waiting' }
					if (res.data.status === 'failed' || res.data.status === 'expired') {
						return { kind: 'failed', message: res.data.message ?? 'err' }
					}
					return {
						kind: 'done',
						data: {
							image_url: output(res.data.image_url!),
							preview_url:
								'https://cdn.checkext.invalid/preview.png?Signature=xyz&Expires=9999',
						},
					}
				},
			}),
		)
		expect(m1Partial.ok).toBe(false)
		expect(m1Partial.failed[0]!.message).toContain('data.preview_url')
		expect(m1Partial.failed[0]!.message).toContain('output(url)')

		// 2. Status misspelled
		const m2 = await selfCheckOf(
			makeCompleteDef({
				poll: async ({ id }, { http }) => {
					const res = (await http.get(`/tasks/${id}`)) as {
						data: { status: string; message?: string }
					}
					if (res.data.status === 'running') return { kind: 'waiting' }
					if (res.data.status === 'failed' || res.data.status === 'expired') {
						return { kind: 'failed', message: res.data.message ?? 'err' }
					}
					return { kind: 'completed' } as never
				},
			}),
		)
		expect(m2.ok).toBe(false)
		expect(m2.failed[0]!.message).toContain("expected { kind: 'done', data }")
		expect(m2.failed[0]!.message).toContain('"completed"')

		// 3. answer says accepted without an id
		const m3 = await selfCheckOf(
			makeCompleteDef({
				answer: ({ status, body }) => {
					const b = body as { code?: number; message?: string }
					if (status === 200 && b.code === 0) {
						return { kind: 'accepted', id: '' }
					}
					return base.answer({ status, body })
				},
			}),
		)
		expect(m3.ok).toBe(false)
		expect(m3.failed[0]!.message).toContain('without a non-empty string id')

		// 4. Price in the wrong unit
		const m4 = await selfCheckOf(
			makeCompleteDef({
				models: [
					{
						...base.models[0]!,
						price: () => ({ dollars: 0.05, bound: 'exact' }) as never,
					},
				],
			}),
		)
		expect(m4.ok).toBe(false)
		expect(m4.failed[0]!.message).toContain('invalid unit')
		expect(m4.failed[0]!.message).toContain('{ credits:')
		expect(m4.failed[0]!.message).toContain('{ usd:')

		// 5. Label field missing in the request (find without label, and submit setting label)
		let m5LoadErr = ''
		try {
			defineProvider(makeCompleteDef({ label: undefined }))
		} catch (error) {
			m5LoadErr = error instanceof Error ? error.message : String(error)
		}
		expect(m5LoadErr).toContain('find() requires label')
		expect(m5LoadErr).toContain('attempt id')

		const m5Submit = await selfCheckOf(
			makeCompleteDef({
				submit: ({ model, input }) => ({
					path: `/gen/${model}`,
					json: { ...input, external_task_id: 'hardcoded' },
				}),
			}),
		)
		expect(m5Submit.ok).toBe(false)
		expect(m5Submit.failed[0]!.message).toContain(
			'must not set label field "external_task_id"',
		)

		// 6. find without labels
		const m6 = await selfCheckOf(
			makeCompleteDef({
				find: async (_args, { http }) => {
					const res = (await http.get('/tasks/history')) as {
						data: { items: { id: string }[] }
					}
					return res.data.items.map((item) => ({ id: item.id }))
				},
			}),
		)
		expect(m6.ok).toBe(false)
		expect(m6.failed[0]!.message).toContain('no string label field')
		expect(m6.failed[0]!.message).toContain('{ id: string, label: string }')

		// 7. Wrong path
		const m7 = await selfCheckOf(
			makeCompleteDef({
				submit: ({ input }) => ({
					path: 'https://api.checkext.invalid/v1/gen/draw',
					json: input,
				}),
			}),
		)
		expect(m7.ok).toBe(false)
		expect(m7.failed[0]!.message).toContain('must be relative to baseUrl')

		// 8. A required missing in the schema
		const m8 = await selfCheckOf(
			makeCompleteDef({
				models: [
					{
						...base.models[0]!,
						input: {
							type: 'object',
							required: ['promt'],
							properties: {
								prompt: { type: 'string' },
								image_url: { type: 'string', format: 'file' },
							},
						},
					},
				],
			}),
		)
		expect(m8.ok).toBe(false)
		expect(m8.failed[0]!.message).toContain(
			'required field "promt" is not defined in input.properties',
		)

		// 9. Async submit
		let m9Err = ''
		try {
			defineProvider(
				makeCompleteDef({
					submit: (async ({
						model,
						input,
					}: {
						model: string
						input: Record<string, unknown>
					}) => ({
						path: `/gen/${model}`,
						json: input,
					})) as never,
				}),
			)
		} catch (error) {
			m9Err = error instanceof Error ? error.message : String(error)
		}
		expect(m9Err).toContain('submit() must be synchronous (not async)')

		// Also non-async function returning a Promise caught in self-check
		const m9Promise = await selfCheckOf(
			makeCompleteDef({
				submit: (({
					model,
					input,
				}: {
					model: string
					input: Record<string, unknown>
				}) => Promise.resolve({ path: `/gen/${model}`, json: input })) as never,
			}),
		)
		expect(m9Promise.ok).toBe(false)
		expect(m9Promise.failed[0]!.message).toContain(
			'submit() must be synchronous',
		)

		// 10. File field without format: names both ways out (format: 'file' and format: 'uri')
		const m10 = await selfCheckOf(
			makeCompleteDef({
				models: [
					{
						...base.models[0]!,
						input: {
							type: 'object',
							required: ['prompt'],
							properties: {
								prompt: { type: 'string' },
								image_url: { type: 'string' },
							},
						},
					},
				],
			}),
		)
		expect(m10.ok).toBe(false)
		expect(m10.failed[0]!.message).toContain(
			'field "image_url" looks like an input file, but has no format',
		)
		expect(m10.failed[0]!.message).toContain("format: 'file'")
		expect(m10.failed[0]!.message).toContain("format: 'uri'")
	})

	test('explicit format: uri on input and output schemas is respected, and every unmarked link is reported at once', async () => {
		const base = makeCompleteDef()

		// A. Input field with explicit format: 'uri' (vendor takes plain text URL) and output fields with format: 'uri'
		// (echoed signed input link + preview page) both pass cleanly without complaint.
		const uriAllowed = await selfCheckOf(
			makeCompleteDef({
				upload: undefined,
				samples: {
					...base.samples,
					upload: undefined,
				},
				models: [
					{
						...base.models[0]!,
						input: {
							type: 'object',
							required: ['prompt'],
							properties: {
								prompt: { type: 'string' },
								image_url: { type: 'string', format: 'uri' },
							},
						},
						output: {
							type: 'object',
							properties: {
								image_url: { type: 'string', format: 'file' },
								echoed_input: { type: 'string', format: 'uri' },
								pages: {
									type: 'array',
									items: {
										type: 'object',
										properties: {
											preview_url: { type: 'string', format: 'uri' },
										},
									},
								},
							},
						},
					},
				],
				poll: async ({ id }, { http }) => {
					const res = (await http.get(`/tasks/${id}`)) as {
						data: { status: string; message?: string; image_url?: string }
					}
					if (res.data.status === 'running') return { kind: 'waiting' }
					if (res.data.status === 'failed' || res.data.status === 'expired') {
						return { kind: 'failed', message: res.data.message ?? 'err' }
					}
					return {
						kind: 'done',
						data: {
							image_url: output(res.data.image_url!),
							echoed_input:
								'https://uploads.checkext.invalid/in.png?Signature=echo&Expires=9999',
							pages: [{ preview_url: 'https://app.checkext.invalid/view/t_1' }],
						},
					}
				},
			}),
		)
		expect(uriAllowed.ok).toBe(true)
		expect(uriAllowed.failed).toEqual([])

		// B. Two unmarked links in poll.done -> BOTH paths reported at once with both ways out
		const twoUnmarked = await selfCheckOf(
			makeCompleteDef({
				poll: async ({ id }, { http }) => {
					const res = (await http.get(`/tasks/${id}`)) as {
						data: { status: string; message?: string; image_url?: string }
					}
					if (res.data.status === 'running') return { kind: 'waiting' }
					if (res.data.status === 'failed' || res.data.status === 'expired') {
						return { kind: 'failed', message: res.data.message ?? 'err' }
					}
					return {
						kind: 'done',
						data: {
							image_url: output(res.data.image_url!),
							preview_url:
								'https://cdn.checkext.invalid/preview.png?Signature=a&Expires=9999',
							thumb_url:
								'https://cdn.checkext.invalid/thumb.png?Signature=b&Expires=9999',
						},
					}
				},
			}),
		)
		expect(twoUnmarked.ok).toBe(false)
		expect(twoUnmarked.failed[0]!.message).toContain('data.preview_url')
		expect(twoUnmarked.failed[0]!.message).toContain('data.thumb_url')
		expect(twoUnmarked.failed[0]!.message).toContain('output(url)')
		expect(twoUnmarked.failed[0]!.message).toContain("format: 'uri'")
	})

	test('without example submit is not_checked; file fields are tested one at a time on top of example with distinct upload refs', async () => {
		const base = makeCompleteDef()

		// A. Without example, example/price/submit are all not_checked (never inventing fake input)
		const noExample = await selfCheckOf(
			makeCompleteDef({
				models: [
					{
						...base.models[0]!,
						example: undefined,
					},
				],
			}),
		)
		expect(noExample.ok).toBe(true)
		expect(noExample.notChecked).toEqual(
			expect.arrayContaining([
				'model.draw.example',
				'model.draw.price',
				'model.draw.submit',
			]),
		)
		expect(noExample.passed).not.toContain('model.draw.submit')

		// B. Mutually-exclusive optional file fields ("one image or several") pass when tested one at a time
		const oneOrSeveral = await selfCheckOf(
			makeCompleteDef({
				models: [
					{
						...base.models[0]!,
						input: {
							type: 'object',
							required: ['prompt'],
							properties: {
								prompt: { type: 'string' },
								image_url: { type: 'string', format: 'file' },
								image_urls: {
									type: 'array',
									items: { type: 'string', format: 'file' },
								},
							},
						},
						example: { prompt: 'a lantern' },
					},
				],
				submit: ({ model, input }) => ({
					path: `/gen/${model}`,
					// Rightly picks one mode when both would not be valid together
					json: input.image_url
						? { prompt: input.prompt, single: input.image_url }
						: input.image_urls
							? { prompt: input.prompt, batch: input.image_urls }
							: { prompt: input.prompt },
				}),
			}),
		)
		expect(oneOrSeveral.ok).toBe(true)
		expect(oneOrSeveral.passed).toContain('model.draw.submit')

		// C. Two required file fields receive distinct upload refs so reusing the first ref is caught
		const twoRequiredDropped = await selfCheckOf(
			makeCompleteDef({
				models: [
					{
						...base.models[0]!,
						input: {
							type: 'object',
							required: ['image_url', 'mask_url'],
							properties: {
								image_url: { type: 'string', format: 'file' },
								mask_url: { type: 'string', format: 'file' },
							},
						},
						example: {
							image_url: 'https://example.invalid/a.png',
							mask_url: 'https://example.invalid/m.png',
						},
					},
				],
				submit: ({ model, input }) => ({
					path: `/gen/${model}`,
					// Bug: accidentally drops mask_url and sends image_url twice
					json: { image: input.image_url, mask: input.image_url },
				}),
			}),
		)
		expect(twoRequiredDropped.ok).toBe(false)
		expect(twoRequiredDropped.failed[0]!.message).toContain(
			'dropped uploaded input file "mask_url"',
		)
	})
})

describe('self-check gate on the real send path', () => {
	test('full checks report broken models, while the send gate isolates their failures', async () => {
		const valid = makeCompleteDef().models[0]!
		const factory = defineProvider(
			makeCompleteDef({
				models: [
					valid,
					{ ...valid, id: 'stale', example: { prompt: 123 } },
					{
						...valid,
						id: 'broken',
						input: { type: 'object', required: ['missing'] },
					},
				],
			}),
		)
		const account = factory({ apiKey: 'mock', usdPerCredit: 0.01 })
		const vendor = extensionVendorOf(account)!
		const report = await vendor.selfCheck!()
		expect(report.failed.map((issue) => issue.check)).toEqual(
			expect.arrayContaining(['model.stale.example', 'model.broken.schema']),
		)
		expect(
			vendor.models.find((m) => m.id === 'checkext:stale')?.examples,
		).toEqual([])
		const provider = vendor.provider(account)
		const submit = (model: string) =>
			provider.submit(
				{ model, input: { prompt: 'actual' } },
				{
					attemptId: 'probe',
					signal: new AbortController().signal,
					files: {},
					send() {
						throw new Error('mock gate reached')
					},
				},
			)
		await expect(submit('draw')).rejects.toThrow('mock gate reached')
		await expect(submit('stale')).rejects.toThrow('mock gate reached')
		await expect(submit('broken')).rejects.toThrow(
			'model "broken" input schema',
		)
	})

	test('runs once per process, stops failing extensions before sending without busy-retrying, and cannot be bypassed by a second account', async () => {
		let paidCalls = 0
		const srv = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch(req) {
				const url = new URL(req.url)
				if (req.method === 'POST' && url.pathname.startsWith('/gen/')) {
					paidCalls += 1
					return Response.json({ code: 0, data: { id: `t_${paidCalls}` } })
				}
				return Response.json({
					data: {
						status: 'success',
						credits: 10,
						image_url: `${url.origin}/img.png`,
					},
				})
			},
		})

		const alive = new Set([501])
		let clock = 1_000_000
		const machine: Machine = {
			pid: 501,
			now: () => clock,
			isAlive: (pid) => alive.has(pid),
			sleep: async (ms) => {
				clock += ms
			},
			download: async () => ({
				kind: 'ok',
				body: new Blob([new Uint8Array([1, 2, 3])]).stream(),
				contentType: 'image/png',
			}),
		}

		try {
			// A. Broken extension with TWO accounts:
			// account 'main' cannot read its secret (returns account -> falls over to 'backup'),
			// account 'backup' MUST STILL run self-check and stop with EXTENSION_ERROR (0 paid calls, 0 retries, 0 failed attempts).
			let answerCalls = 0
			const brokenFactory = defineProvider(
				makeCompleteDef({
					prefix: 'broken',
					baseUrl: `http://127.0.0.1:${srv.port}`,
					answer: ({ status, body }) => {
						answerCalls += 1
						const b = body as { code?: number }
						if (status === 200 && b.code === 0) {
							return { kind: 'accepted', id: '' } // broken: empty id
						}
						return undefined
					},
					samples: {
						answer: {
							accepted: { status: 200, body: { code: 0, data: { id: 't_1' } } },
						},
					},
				}),
			)
			const accMain = brokenFactory({
				account: 'main',
				apiKey: 'env:DEFINITELY_MISSING_PICA_KEY_XYZ',
				usdPerCredit: 0.01,
			})
			const accBackup = brokenFactory({
				account: 'backup',
				apiKey: 'inline-valid-backup-key',
				usdPerCredit: 0.01,
			})
			const vendor = extensionVendorOf(accMain)!

			const ledger = new Ledger(':memory:')
			const files = new LocalFiles(mkdtempSync(join(tempDir, 'files-')))
			const run = new Run({
				ledger,
				files,
				providers: [vendor.provider(accMain), vendor.provider(accBackup)],
				machine,
				runId: 'run_second_account_check',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 1_090_000,
			})
			const req = {
				model: 'broken:draw',
				input: { prompt: 'hello' },
				take: 0,
			}
			const outcome = await run.generate(req)
			expect(outcome.kind).toBe('stopped')
			if (outcome.kind === 'stopped') {
				expect(outcome.stop.code).toBe('EXTENSION_ERROR')
				expect(outcome.stop.message).toContain('offline self-check')
				expect(outcome.stop.message).toContain('without a non-empty string id')
			}
			expect(paidCalls).toBe(0)
			// Self-check ran ONCE (not retried as busy!)
			expect(answerCalls).toBe(1)
			const { id: jobId } = await identityOf(req)
			expect(ledger.current(jobId)).toBeNull()

			// B. Passing extension runs self-check ONCE per process across two paid requests.
			let pollSampleCalls = 0
			const goodFactory = defineProvider(
				makeCompleteDef({
					prefix: 'goodext',
					baseUrl: `http://127.0.0.1:${srv.port}`,
					models: [
						{
							id: 'draw',
							name: 'Draw',
							description: 'Draws.',
							task: 'text-to-image',
							input: {
								type: 'object',
								required: ['prompt'],
								properties: { prompt: { type: 'string' } },
							},
							example: { prompt: 'lantern' },
							price: () => ({ credits: 10, bound: 'exact' }),
						},
					],
					upload: undefined,
					poll: async ({ id }, { http }) => {
						if (id === 't_sample') pollSampleCalls += 1
						const res = (await http.get(`/tasks/${id}`)) as {
							data: { status: string; image_url?: string }
						}
						if (res.data.status === 'success' && res.data.image_url) {
							return {
								kind: 'done',
								data: { image_url: output(res.data.image_url) },
								credits: 10,
							}
						}
						return { kind: 'waiting' }
					},
					samples: {
						answer: {
							accepted: {
								status: 200,
								body: { code: 0, data: { id: 't_sample' } },
								id: 't_sample',
							},
						},
						poll: {
							done: {
								data: {
									status: 'success',
									image_url: 'https://cdn.example.invalid/a.png',
								},
							},
						},
					},
				}),
			)
			const goodAcc = goodFactory({ apiKey: 'inline-ok', usdPerCredit: 0.01 })
			const goodVendor = extensionVendorOf(goodAcc)!
			const goodLedger = new Ledger(':memory:')
			const goodFiles = new LocalFiles(mkdtempSync(join(tempDir, 'files-g-')))
			const goodRun = new Run({
				ledger: goodLedger,
				files: goodFiles,
				providers: [goodVendor.provider(goodAcc)],
				machine,
				runId: 'run_once_per_proc',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 1_090_000,
			})
			const r1 = await goodRun.generate({
				model: 'goodext:draw',
				input: { prompt: 'one' },
				take: 0,
			})
			const r2 = await goodRun.generate({
				model: 'goodext:draw',
				input: { prompt: 'two' },
				take: 0,
			})
			expect(r1.kind).toBe('done')
			expect(r2.kind).toBe('done')
			expect(paidCalls).toBe(2)
			// 2 poll calls during the single self-check (poll.done + poll.refresh), NOT 4!
			expect(pollSampleCalls).toBe(2)
		} finally {
			void srv.stop(true)
		}
	})
})

describe('extension.d.ts runnable example, links, and type/runtime parity', () => {
	test('the example in extension.md loads in the built CLI and passes self-check', async () => {
		const guide = readFileSync(join(DOCS_DIR, 'extension.md'), 'utf8')
		const exampleCode = /```ts\n([\s\S]*?)\n```/u.exec(guide)![1]!

		const dir = mkdtempSync(join(tempDir, 'dts-example-'))
		seedCatalog(dir)

		// Serve a local fake balance endpoint on localhost and point example's baseUrl at it
		// ONLY for the live balance call in `config.check` (self-check stays 100% offline).
		let asked = 0
		const srv = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch(req) {
				asked += 1
				if (new URL(req.url).pathname === '/v1/account/balance') {
					return Response.json({ data: { credits: 250, plan: 'pro' } })
				}
				return new Response('not found', { status: 404 })
			},
		})
		try {
			const runnable = exampleCode.replace(
				'https://api.acme.example/v1',
				`http://127.0.0.1:${srv.port}/v1`,
			)
			writeFileSync(join(dir, 'acme.ts'), runnable)
			writeFileSync(
				join(dir, 'pica.config.ts'),
				`import { definePica } from '@celados/pica/config'
import { acme } from './acme.ts'

export default definePica({
	providers: [acme({ apiKey: 'env:ACME_KEY', usdPerCredit: 0.01 })],
})
`,
			)

			// Both are read whole, in one call (under 10 KB budget, not truncated)
			for (const [doc, says] of [
				['extension.d.ts', 'function defineProvider<'],
				['extension.md', 'return the fresh ones.'],
			] as const) {
				const peek = await runCli(dir, ['@doc.peek', doc])
				expect(peek.code).toBe(0)
				expect(Buffer.byteLength(peek.stdout, 'utf8')).toBeLessThanOrEqual(
					10_240,
				)
				expect(peek.stdout).toContain(says)
				expect(peek.stdout).not.toContain('truncated')
			}

			// Built CLI loads the example and passes config.check + offline self-check
			const check = await runCli(dir, ['config.check'], {
				ACME_KEY: 'test-acme-key',
			})
			expect(check.code).toBe(0)
			expect(check.stdout).toContain('extensions:')
			expect(check.stdout).toContain('prefix: acme')
			expect(check.stdout).toContain('status: ok')
			expect(check.stdout).not.toContain('not_checked:')
			expect(check.stdout).not.toContain('failed:')

			// Offline: no key, and the vendor is not asked.
			asked = 0
			const offline = await runCli(dir, ['config.check', '{ offline: true }'])
			expect(offline.code).toBe(0)
			expect(offline.stdout).toContain('prefix: acme')
			expect(asked).toBe(0)

			writeFileSync(
				join(dir, 'acme.ts'),
				runnable.replace("{ kind: 'waiting' }", "{ kind: 'done', data: {} }"),
			)
			const broken = await runCli(dir, ['config.check', '{ offline: true }'])
			expect(broken.code).toBe(1)
			expect(broken.stdout + broken.stderr).toContain('EXTENSION_FAILED')
			expect(broken.stdout + broken.stderr).toContain('poll.waiting')
			expect(asked).toBe(0)
		} finally {
			void srv.stop(true)
		}
	})

	test('config.d.ts and guide.md link extension.md, and extension.d.ts stays in sync with runtime sets', () => {
		const configDts = readFileSync(join(DOCS_DIR, 'config.d.ts'), 'utf8')
		const guideMd = readFileSync(join(DOCS_DIR, 'guide.md'), 'utf8')
		const extDts = readFileSync(join(DOCS_DIR, 'extension.d.ts'), 'utf8')

		expect(configDts).toContain('extension.md')
		expect(guideMd).toContain('extension.md')
		expect(extDts).toContain('extension.md')

		const extractUnion = (typeName: string): string[] => {
			const re = new RegExp(
				`export type ${typeName} =\\s*([\\s\\S]*?)(?:\\n\\n|\\n/\\*\\*)`,
				'u',
			)
			const block = re.exec(extDts)?.[1] ?? ''
			return [...block.matchAll(/'([a-z]+)'/gu)].map((m) => m[1]!)
		}

		expect(extractUnion('SettingKind').sort()).toEqual(
			[...SETTING_KINDS_LIST].sort(),
		)
		expect(extractUnion('PriceBound').sort()).toEqual([...VALID_BOUNDS].sort())

		for (const kind of ANSWER_KINDS) {
			expect(extDts).toContain(`kind: '${kind}'`)
		}
		for (const kind of POLL_KINDS) {
			expect(extDts).toContain(`kind: '${kind}'`)
		}
		for (const key of SAMPLE_ANSWER_KEYS) {
			expect(extDts).toContain(`${key}?: T`)
		}
		for (const key of SAMPLE_POLL_KEYS) {
			expect(extDts).toContain(`${key}?: unknown`)
		}
		for (const key of MCP_SAMPLE_POLL_KEYS) {
			expect(extDts).toContain(`${key}?: McpPollSample`)
		}
	})
})
