import type { InputFile, ProviderRequest } from '@celados/pica-core/provider'
import type { McpCall } from '@celados/pica-mcpx/transport'

import { identityOf } from '@celados/pica-core/identity'
import { mcpxCall } from '@celados/pica-mcpx'
import { providerContract, type Stage } from '@celados/pica-testkit/contract'
import { afterAll, describe, expect, test } from 'bun:test'
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { McpExtensionDefinition } from '../src/docs/extension.d.ts'

import { buildCatalogDbFile, writeCacheState } from '../src/catalog/cache.ts'
import {
	defineMcpProviderForTest,
	defineProvider,
	extensionVendorOf,
	file,
	output,
	v,
} from '../src/extension/define.ts'
import { AddressMismatchError } from '../src/extension/errors.ts'
import { LocalFiles } from '../src/files/local.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { Run, type Machine } from '../src/run/executor.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'

const BIN = join(import.meta.dir, '..', 'dist', 'pica')
const FAKE_MCPX_BRIDGE = join(import.meta.dir, 'fake-mcpx-bridge.ts')
const PIXEL = join(import.meta.dir, 'pixel.png')
const PIXEL_BYTES = new Uint8Array(readFileSync(PIXEL))

const tempRoot = mkdtempSync(join(tmpdir(), 'pica-ext-mcp-'))
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }))

type AnswerMode =
	| 'accepts'
	| 'rejects'
	| 'is busy'
	| 'refuses the account'
	| 'is cut off'
	| 'breaks'
	| 'mumbles'
	| 'unknown_receipt'

type ReadMode =
	| 'waiting'
	| 'exporting'
	| 'done'
	| 'failed'
	| 'export_failed'
	| 'unreadable'
	| 'broken'

type AccountMode = 'fine' | 'refused' | 'broken'

type StoredTask = {
	id: string
	tool: string
	label: string | null
	prompt: string
	unconfirmed?: boolean
}

type BridgeRequest = {
	server: string
	tool: string
	input: Record<string, unknown>
	account: string
}

type BridgeReply = {
	exitCode: number
	stdout?: string
	stderr?: string
}

function mcpOk(value: unknown): BridgeReply {
	return {
		exitCode: 0,
		stdout: JSON.stringify({
			$mcpx: { notices: [] },
			output: { content: [{ type: 'text', text: JSON.stringify(value) }] },
		}),
	}
}

function mcpToolError(
	server: string,
	tool: string,
	account: string,
	payload: unknown,
): BridgeReply {
	const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
	return {
		exitCode: 0,
		stdout: JSON.stringify({
			$mcpx: {
				effects: [
					`unknown ${server}.${tool} server=${server} tool=${tool} account=${account}`,
				],
			},
			output: {
				content: [{ type: 'text', text }],
				isError: true,
			},
		}),
	}
}

function mcpFailure(
	code: string,
	message: string,
	effects?: readonly string[],
): BridgeReply {
	return {
		exitCode: 1,
		stderr: JSON.stringify({
			$mcpx: {
				error: { code, message },
				...(effects ? { effects } : {}),
			},
		}),
	}
}

class FakeMcpBridge {
	readonly #server: ReturnType<typeof Bun.serve>
	readonly url: string
	readonly calls: BridgeRequest[] = []
	readonly putRequests: {
		url: string
		method: string
		redirect: string
		headers: Record<string, string>
		size: number
	}[] = []
	nextAnswer: AnswerMode = 'accepts'
	readMode: ReadMode = 'done'
	accountMode: AccountMode = 'fine'
	probeFailFor = new Set<string>()
	lookupNull = false
	expireFirstExport = false
	paidCount = 0
	uploadCount = 0
	pollCount = 0
	exportCount = 0
	readonly tasks: StoredTask[] = []
	#seq = 0
	readonly #exportPollCounts = new Map<string, number>()

	constructor() {
		this.#server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: async (request) => {
				const body = (await request.json()) as BridgeRequest
				this.calls.push(body)
				return Response.json(this.#handle(body))
			},
		})
		this.url = `http://127.0.0.1:${this.#server.port}`
	}

	stop() {
		void this.#server.stop(true)
	}

	makeFetch(): typeof fetch {
		const impl = async (
			input: string | URL | Request,
			init?: RequestInit,
		): Promise<Response> => {
			const url = typeof input === 'string' ? input : input.toString()
			const headers: Record<string, string> = {}
			if (init?.headers && !(init.headers instanceof Headers)) {
				for (const [k, val] of Object.entries(
					init.headers as Record<string, string>,
				)) {
					headers[k.toLowerCase()] = val
				}
			}
			const body = init?.body as Uint8Array | undefined
			this.putRequests.push({
				url,
				method: init?.method ?? 'GET',
				redirect: init?.redirect ?? 'follow',
				headers,
				size: body?.byteLength ?? 0,
			})
			return new Response(null, { status: 200 })
		}
		return impl as typeof fetch
	}

	#handle(req: BridgeRequest): BridgeReply {
		const { server, tool, input, account } = req

		// Probe tool
		if (tool === 'list_tasks') {
			if (this.probeFailFor.has(account)) {
				return mcpFailure('REAUTH_REQUIRED', `account ${account} signed out`, [
					`rejected ${server}.${tool} not_sent`,
				])
			}
			return mcpOk({ items: [] })
		}

		// Balance tool (optional; used by providerContract)
		if (tool === 'get_balance') {
			if (this.accountMode === 'refused') {
				return mcpFailure('REAUTH_REQUIRED', 'sign in again', [
					`rejected ${server}.${tool} not_sent`,
				])
			}
			if (this.accountMode === 'broken') {
				return mcpFailure('MCP_TIMEOUT', 'balance timed out')
			}
			return mcpOk({ credits: 500, plan: 'studio' })
		}

		// Upload grant tool
		if (tool === 'create_upload') {
			this.uploadCount += 1
			return mcpOk({
				image_key: `img_key_${this.uploadCount}`,
				upload_url: `https://uploads.studio.example/put/${this.uploadCount}?sig=ok`,
				headers: { 'content-type': 'image/png' },
			})
		}

		// Paid generation tool
		if (tool === 'create_model') {
			this.paidCount += 1
			const label =
				typeof input.idempotency_key === 'string' ? input.idempotency_key : null
			const prompt = typeof input.prompt === 'string' ? input.prompt : ''

			switch (this.nextAnswer) {
				case 'accepts': {
					const id = `t_${++this.#seq}`
					this.tasks.push({ id, tool, label, prompt })
					return mcpOk({ task_id: id, status: 'submit' })
				}
				case 'rejects':
					return mcpToolError(server, tool, account, {
						code: 'invalid_argument',
						message: 'prompt is invalid',
					})
				case 'is busy':
					return mcpToolError(server, tool, account, {
						code: 'rate_limited',
						message: 'queue full',
					})
				case 'refuses the account':
					return mcpToolError(server, tool, account, {
						code: 'insufficient_credits',
						message: 'not enough credits',
					})
				case 'is cut off': {
					// Vendor accepted the job, then mcpx lost the connection -> receipt unknown
					const id = `t_${++this.#seq}`
					this.tasks.push({ id, tool, label, prompt })
					return mcpFailure('MCP_TIMEOUT', 'connection lost after dispatch', [
						`unknown ${server}.${tool} server=${server} tool=${tool} account=${account}`,
					])
				}
				case 'breaks':
					return mcpFailure('MCP_CALL_FAILED', 'upstream 503', [
						`unknown ${server}.${tool} server=${server} tool=${tool} account=${account}`,
					])
				case 'unknown_receipt':
					return mcpFailure('MCP_CALL_FAILED', `Unknown account "${account}"`, [
						`unknown ${server}.${tool} server=${server} tool=${tool} account=${account}`,
					])
				case 'mumbles':
					return mcpOk({ unexpected: true })
			}
		}

		// Exact lookup by idempotency_key
		if (tool === 'lookup_by_key') {
			if (this.readMode === 'broken') {
				return mcpFailure('MCP_TIMEOUT', 'lookup failed')
			}
			if (this.lookupNull) {
				return mcpToolError(server, tool, account, {
					code: 'not_found',
					message: 'no task for idempotency key',
				})
			}
			const key = String(input.idempotency_key ?? '')
			const found = this.tasks.find((t) => t.label === key)
			if (!found) {
				return mcpToolError(server, tool, account, {
					code: 'not_found',
					message: 'not found',
				})
			}
			if (found.unconfirmed) {
				return mcpOk({
					status: 'unconfirmed',
					task_id: found.id,
					tool_name: found.tool,
				})
			}
			return mcpOk({
				status: 'found',
				task_id: found.id,
				tool_name: found.tool,
			})
		}

		// Poll task status
		if (tool === 'get_task') {
			this.pollCount += 1
			if (this.readMode === 'broken') {
				return mcpFailure('MCP_TIMEOUT', 'poll failed')
			}
			if (this.readMode === 'unreadable') {
				return mcpOk({ status: 'brand_new_state' })
			}
			if (this.readMode === 'waiting') {
				return mcpOk({ task_id: input.task_id, status: 'running' })
			}
			if (this.readMode === 'failed') {
				return mcpOk({
					task_id: input.task_id,
					status: 'fail',
					message: 'safety filter',
				})
			}
			return mcpOk({
				task_id: input.task_id,
				status: 'success',
			})
		}

		// Free export tool (idempotent per export key)
		if (tool === 'export_model') {
			this.exportCount += 1
			const taskId = String(input.task_id ?? '')
			if (this.readMode === 'exporting') {
				return mcpOk({
					export_id: `exp_${taskId}`,
					status: 'running',
				})
			}
			if (this.readMode === 'export_failed') {
				return mcpOk({
					export_id: `exp_${taskId}`,
					status: 'fail',
					message: 'meshopt encoder crashed',
				})
			}
			const count = (this.#exportPollCounts.get(taskId) ?? 0) + 1
			this.#exportPollCounts.set(taskId, count)
			const expiredPrefix =
				this.expireFirstExport && count === 1 ? 'expired/' : 'fresh/'
			return mcpOk({
				export_id: `exp_${taskId}`,
				status: 'success',
				model_url: `https://cdn.studio.example/${expiredPrefix}${taskId}.glb?v=${count}`,
			})
		}

		return mcpFailure('UNKNOWN_TOOL', `Unknown tool: ${tool}`)
	}
}

function makeStudioDef(
	overrides: Partial<Omit<McpExtensionDefinition, 'find'>> = {},
): McpExtensionDefinition {
	const base: McpExtensionDefinition = {
		prefix: 'studiomcp',
		name: 'Studio MCP',
		mcp: {
			server: 'studio',
			url: 'https://api.studio.example/mcp',
			probe: { tool: 'list_tasks', input: { page_size: 1 } },
			free: [
				'create_upload',
				'get_task',
				'export_model',
				'lookup_by_key',
				'get_balance',
			],
		},
		models: [
			{
				id: 'text-to-3d',
				tool: 'create_model',
				name: 'Studio Text to 3D',
				description: 'Generates a 3D mesh via MCP.',
				task: 'text-to-3d',
				input: v.object({
					prompt: v.string(),
					image_key: v.optional(file('Optional reference image.')),
				}),
				output: v.object({
					model_url: file(),
				}),
				example: { prompt: 'a brass compass' },
				price: () => ({ credits: 20, bound: 'exact' }),
			},
		],
		upload: async (uploadFile, { mcp, put }) => {
			const grant = (await mcp('create_upload', {
				filename: uploadFile.name,
			})) as {
				image_key: string
				upload_url: string
				headers?: Record<string, string>
			}
			await put(grant.upload_url, uploadFile, grant.headers)
			return grant.image_key
		},
		submit: ({ input }) => input,
		label: 'idempotency_key',
		answer: (reply) => {
			if (reply.ok) {
				const vObj = reply.value as { task_id?: string }
				if (typeof vObj?.task_id === 'string' && vObj.task_id.length > 0) {
					return { kind: 'accepted', id: vObj.task_id }
				}
				return undefined
			}
			try {
				const parsed = JSON.parse(reply.message) as {
					code?: string
					message?: string
				}
				if (parsed.code === 'invalid_argument') {
					return { kind: 'rejected', message: parsed.message ?? 'invalid' }
				}
				if (parsed.code === 'rate_limited') {
					return { kind: 'busy', message: parsed.message ?? 'busy' }
				}
				if (parsed.code === 'insufficient_credits') {
					return {
						kind: 'account',
						message: parsed.message ?? 'insufficient credits',
					}
				}
			} catch {
				// Non-JSON tool error -> unknown
			}
			return undefined
		},
		poll: async ({ id }, { mcp }) => {
			const task = (await mcp('get_task', { task_id: id })) as {
				status?: string
				message?: string
			}
			if (task.status === 'submit' || task.status === 'running') {
				return { kind: 'waiting' }
			}
			if (task.status === 'fail' || task.status === 'expire') {
				return { kind: 'failed', message: task.message ?? task.status }
			}
			if (task.status !== 'success') return undefined

			const exp = (await mcp('export_model', {
				task_id: id,
				format: 'glb',
				idempotency_key: `exp:${id}`,
			})) as {
				status?: string
				model_url?: string
				message?: string
			}
			if (exp.status === 'submit' || exp.status === 'running') {
				return { kind: 'waiting' }
			}
			if (exp.status === 'success' && typeof exp.model_url === 'string') {
				return {
					kind: 'done',
					data: { model_url: output(exp.model_url) },
				}
			}
			return {
				kind: 'no_answer',
				message: `Generation succeeded, export failed: ${exp.message ?? exp.status ?? 'unknown'}`,
			}
		},
		lookup: async ({ label, tool }, { mcp }) => {
			try {
				const found = (await mcp('lookup_by_key', {
					idempotency_key: label,
				})) as {
					status?: string
					task_id?: string
					tool_name?: string
				}
				if (found.status !== 'found' || !found.task_id) return null
				if (tool && found.tool_name && found.tool_name !== tool) return null
				return { id: found.task_id }
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error)
				if (msg.includes('"code":"not_found"')) return null
				throw error
			}
		},
		balance: async ({ mcp }) => {
			const res = (await mcp('get_balance', {})) as {
				credits: number
				plan?: string
			}
			return { credits: res.credits, plan: res.plan }
		},
		samples: {
			upload: [
				{
					tool: 'create_upload',
					input: { filename: 'sample-0.png' },
					value: {
						image_key: 'img_sample_1',
						upload_url: 'https://uploads.studio.example/put/sample',
						headers: { 'content-type': 'image/png' },
					},
				},
			],
			answer: {
				accepted: {
					ok: true,
					value: { task_id: 't_sample', status: 'submit' },
					id: 't_sample',
				},
				rejected: {
					ok: false,
					message: JSON.stringify({
						code: 'invalid_argument',
						message: 'bad prompt',
					}),
				},
				busy: {
					ok: false,
					message: JSON.stringify({
						code: 'rate_limited',
						message: 'too many requests',
					}),
				},
				account: {
					ok: false,
					message: JSON.stringify({
						code: 'insufficient_credits',
						message: 'no credits',
					}),
				},
			},
			poll: {
				waiting: {
					id: 't_sample',
					calls: [
						{
							tool: 'get_task',
							input: { task_id: 't_sample' },
							value: { task_id: 't_sample', status: 'running' },
						},
					],
				},
				exporting: {
					id: 't_sample',
					calls: [
						{
							tool: 'get_task',
							input: { task_id: 't_sample' },
							value: { task_id: 't_sample', status: 'success' },
						},
						{
							tool: 'export_model',
							input: {
								task_id: 't_sample',
								format: 'glb',
								idempotency_key: 'exp:t_sample',
							},
							value: { export_id: 'exp_t_sample', status: 'running' },
						},
					],
				},
				done: {
					id: 't_sample',
					calls: [
						{
							tool: 'get_task',
							input: { task_id: 't_sample' },
							value: { task_id: 't_sample', status: 'success' },
						},
						{
							tool: 'export_model',
							input: {
								task_id: 't_sample',
								format: 'glb',
								idempotency_key: 'exp:t_sample',
							},
							value: {
								export_id: 'exp_t_sample',
								status: 'success',
								model_url:
									'https://cdn.studio.example/t_sample.glb?Signature=abc&Expires=9999',
							},
						},
					],
				},
				failed: {
					id: 't_sample',
					calls: [
						{
							tool: 'get_task',
							input: { task_id: 't_sample' },
							value: {
								task_id: 't_sample',
								status: 'fail',
								message: 'content blocked',
							},
						},
					],
				},
				expired: {
					id: 't_sample',
					calls: [
						{
							tool: 'get_task',
							input: { task_id: 't_sample' },
							value: {
								task_id: 't_sample',
								status: 'expire',
								message: 'task expired',
							},
						},
					],
				},
				exportFailed: {
					id: 't_sample',
					calls: [
						{
							tool: 'get_task',
							input: { task_id: 't_sample' },
							value: { task_id: 't_sample', status: 'success' },
						},
						{
							tool: 'export_model',
							input: {
								task_id: 't_sample',
								format: 'glb',
								idempotency_key: 'exp:t_sample',
							},
							value: {
								export_id: 'exp_t_sample',
								status: 'fail',
								message: 'encoder error',
							},
						},
					],
				},
				refreshed: {
					id: 't_sample',
					calls: [
						{
							tool: 'get_task',
							input: { task_id: 't_sample' },
							value: { task_id: 't_sample', status: 'success' },
						},
						{
							tool: 'export_model',
							input: {
								task_id: 't_sample',
								format: 'glb',
								idempotency_key: 'exp:t_sample',
							},
							value: {
								export_id: 'exp_t_sample',
								status: 'success',
								model_url:
									'https://cdn.studio.example/t_sample.glb?Signature=fresh2&Expires=99999',
							},
						},
					],
				},
			},
			lookup: {
				found: {
					label: 'att_lookup_1',
					tool: 'create_model',
					id: 't_sample',
					calls: [
						{
							tool: 'lookup_by_key',
							input: { idempotency_key: 'att_lookup_1' },
							value: {
								status: 'found',
								task_id: 't_sample',
								tool_name: 'create_model',
							},
						},
					],
				},
				missing: {
					label: 'att_missing_1',
					tool: 'create_model',
					calls: [
						{
							tool: 'lookup_by_key',
							input: { idempotency_key: 'att_missing_1' },
							error: JSON.stringify({
								code: 'not_found',
								message: 'not found',
							}),
						},
					],
				},
			},
			balance: [
				{
					tool: 'get_balance',
					input: {},
					value: { credits: 500, plan: 'studio' },
				},
			],
		},
	}
	return { ...base, ...overrides }
}

// 1. Full providerContract over a real fake-mcpx subprocess!
const contractBridges: FakeMcpBridge[] = []
afterAll(() => {
	for (const b of contractBridges) b.stop()
})

providerContract('mcp-extension', (hooks): Stage => {
	const bridge = new FakeMcpBridge()
	contractBridges.push(bridge)

	const factory = defineMcpProviderForTest(makeStudioDef(), {
		callFactory: (server, acc): McpCall => {
			const realSubprocessCall = mcpxCall({
				server,
				account: acc,
				bin: process.execPath,
				argsPrefix: [FAKE_MCPX_BRIDGE],
				env: { PICA_FAKE_MCPX_BRIDGE: bridge.url },
			})
			return (tool, input, signal) => {
				if (tool === 'create_model') hooks.onPaid()
				if (tool === 'create_upload') hooks.onUpload()
				return realSubprocessCall(tool, input, signal)
			}
		},
		fetch: bridge.makeFetch(),
	})
	const account = factory({ account: 'studio-main', usdPerCredit: 0.0036 })
	const vendor = extensionVendorOf(account)!

	const req = (prompt: string): ProviderRequest => ({
		model: 'text-to-3d',
		take: 0,
		input: { prompt, image_key: { $file: hooks.sha256 } },
		files: {},
	})

	return {
		provider: vendor.provider(account),
		request: req('a brass compass'),
		other: req('a glass lantern'),
		claimsFailed: true,
		answer: (next) => {
			bridge.nextAnswer = next
		},
		read: (state) => {
			bridge.readMode = state
		},
		account: (state) => {
			bridge.accountMode = state
		},
	}
})

// 2. Load-time validation & compile-time type mutual exclusion
describe('MCP extension definition validation and type safety', () => {
	test('rejects mixing HTTP and MCP, paid tool in mcp.free/probe, find+lookup, lookup without label, and missing account', () => {
		const base = makeStudioDef()

		// Paid tool inside mcp.free
		expect(() =>
			defineProvider({
				...base,
				mcp: { ...base.mcp, free: [...base.mcp.free, 'create_model'] },
			}),
		).toThrow(/must not appear in mcp\.free/u)

		// Paid tool as mcp.probe.tool
		expect(() =>
			defineProvider({
				...base,
				mcp: { ...base.mcp, probe: { tool: 'create_model', input: {} } },
			}),
		).toThrow(/must be a free read/u)

		// Mixing baseUrl and mcp
		expect(() =>
			defineProvider({
				...base,
				baseUrl: 'https://api.studio.example',
			} as unknown as McpExtensionDefinition),
		).toThrow(/either baseUrl \(HTTP\) or mcp \(MCP\), not both/u)

		// Mixing find and lookup
		expect(() =>
			defineProvider({
				...base,
				find: async () => [],
			} as unknown as McpExtensionDefinition),
		).toThrow(/either find\(\) or lookup\(\), not both/u)

		// lookup without label
		expect(() =>
			defineProvider({
				...base,
				label: undefined,
			}),
		).toThrow(/lookup\(\) requires label/u)

		// Missing model.tool on MCP extension
		expect(() =>
			defineProvider({
				...base,
				models: [{ ...base.models[0]!, tool: '' }],
			}),
		).toThrow(/requires a valid paid tool name/u)

		// MCP account factory requires `account`
		const factory = defineProvider(base)
		expect(() =>
			factory({ usdPerCredit: 0.01 } as unknown as { account: string }),
		).toThrow(/account/u)

		// Account names with @ (e.g. email logins in mcpx) are accepted
		const emailAccount = factory({
			account: 'user@example.com',
			usdPerCredit: 0.0036,
		})
		expect(emailAccount.account).toBe('user@example.com')

		// Compile-time mutual exclusion checks (verified by tsrs in `bun run check`)
		const _typeChecks = () => {
			// @ts-expect-error HTTP-only baseUrl cannot be set on an MCP extension
			defineProvider({
				...base,
				baseUrl: 'https://api.studio.example',
			})
			// @ts-expect-error find and lookup are mutually exclusive
			defineProvider({
				...base,
				find: async () => [],
			})
			// @ts-expect-error MCP account factory requires account
			factory({ usdPerCredit: 0.01 })
		}
		void _typeChecks
	})
})

// 3. Safeguards, simulated world, put() safety, export no_answer, and built CLI E2E
describe('MCP extension safeguards and simulated world', () => {
	function makeMachine(
		pid: number,
		alive: Set<number>,
		clock = { t: 1000 },
		realYieldMs = 0,
	) {
		const machine: Machine = {
			pid,
			now: () => clock.t,
			isAlive: (p) => alive.has(p),
			sleep: async (ms) => {
				if (realYieldMs > 0) await Bun.sleep(realYieldMs)
				clock.t += ms
			},
			download: async (url) => {
				if (url.includes('/expired/')) {
					return { kind: 'refused', message: 'HTTP 403 expired' }
				}
				return {
					kind: 'ok',
					body: new Blob([PIXEL_BYTES]).stream(),
					contentType: 'model/gltf-binary',
				}
			},
		}
		return machine
	}

	function makeVendorFor(
		def: McpExtensionDefinition,
		bridge: FakeMcpBridge,
		fetchImpl?: typeof fetch,
	) {
		const factory = defineMcpProviderForTest(def, {
			callFactory: (server, acc) =>
				mcpxCall({
					server,
					account: acc,
					bin: process.execPath,
					argsPrefix: [FAKE_MCPX_BRIDGE],
					env: { PICA_FAKE_MCPX_BRIDGE: bridge.url },
				}),
			fetch: fetchImpl ?? bridge.makeFetch(),
		})
		const vendor = extensionVendorOf(
			factory({ account: 'acc-1', usdPerCredit: 0.0036 }),
		)!
		return { factory, vendor }
	}

	test('unlisted tool in poll/upload/lookup is refused, and probe failure stops before the gate with failover to second account', async () => {
		const bridge = new FakeMcpBridge()
		try {
			// A. Calling a tool outside mcp.free throws ExtensionAuthorError (never touches mcpx!)
			const rogueDef = makeStudioDef({
				prefix: 'roguemcp',
				upload: async (_f, { mcp }) => {
					await mcp('create_model', { prompt: 'sneaky' })
					return 'never'
				},
				samples: undefined,
			})
			const { factory: rogueFactory, vendor: rogueVendor } = makeVendorFor(
				rogueDef,
				bridge,
			)
			const rogueProv = rogueVendor.provider(
				rogueFactory({ account: 'acc-1', usdPerCredit: 0.0036 }),
			)
			const ledger = new Ledger(':memory:')
			const files = new LocalFiles(mkdtempSync(join(tempRoot, 'files-rogue-')))
			const fileRef = await files.ingest(
				new Blob([PIXEL_BYTES]).stream(),
				{ contentType: 'image/png' },
				new AbortController().signal,
			)
			ledger.addFile(fileRef, null, 1_000)
			const runRogue = new Run({
				ledger,
				files,
				providers: [rogueProv],
				machine: makeMachine(101, new Set([101])),
				runId: 'run_rogue',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 60_000,
			})
			const rogueOut = await runRogue.generate({
				model: 'roguemcp:text-to-3d',
				input: { prompt: 'test', image_key: { $file: fileRef.sha256 } },
				take: 0,
			})
			expect(rogueOut.kind).toBe('stopped')
			if (rogueOut.kind === 'stopped') {
				expect(rogueOut.stop.code).toBe('EXTENSION_ERROR')
				expect(rogueOut.stop.message).toContain('not in mcp.free')
			}
			expect(bridge.paidCount).toBe(0)

			// B. Account 1 fails probe -> zero paid calls on account 1, falls over to account 2 cleanly;
			// every mcpx call passed the explicit account name.
			bridge.probeFailFor.add('acc-bad')
			const { factory, vendor } = makeVendorFor(makeStudioDef(), bridge)
			const provBad = vendor.provider(
				factory({ account: 'acc-bad', usdPerCredit: 0.0036 }),
			)
			const provGood = vendor.provider(
				factory({ account: 'acc-good', usdPerCredit: 0.0036 }),
			)
			const run = new Run({
				ledger: new Ledger(':memory:'),
				files: new LocalFiles(mkdtempSync(join(tempRoot, 'files-probe-'))),
				providers: [provBad, provGood],
				machine: makeMachine(102, new Set([102])),
				runId: 'run_probe_failover',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 60_000,
			})
			const out = await run.generate({
				model: 'studiomcp:text-to-3d',
				input: { prompt: 'failover lantern' },
				take: 0,
			})
			expect(out.kind).toBe('done')
			expect(bridge.paidCount).toBe(1)
			const paidCalls = bridge.calls.filter((c) => c.tool === 'create_model')
			expect(paidCalls).toHaveLength(1)
			expect(paidCalls[0]!.account).toBe('acc-good')
			// Account 1 was probed and refused BEFORE any paid call
			expect(
				bridge.calls.some(
					(c) => c.tool === 'list_tasks' && c.account === 'acc-bad',
				),
			).toBe(true)
			expect(
				bridge.calls.some(
					(c) => c.tool === 'create_model' && c.account === 'acc-bad',
				),
			).toBe(false)
		} finally {
			bridge.stop()
		}
	})

	test('unknown receipt, lookup returning null, and export failure (no_answer) NEVER trigger a resend or fallback model', async () => {
		const bridge = new FakeMcpBridge()
		try {
			const { factory, vendor } = makeVendorFor(makeStudioDef(), bridge)
			const prov1 = vendor.provider(
				factory({ account: 'acc-1', usdPerCredit: 0.0036 }),
			)
			const prov2 = vendor.provider(
				factory({ account: 'acc-2', usdPerCredit: 0.0036 }),
			)

			// A. Receipt `unknown` on paid call -> NEVER treated as not_run, NEVER retried on acc-2!
			bridge.nextAnswer = 'unknown_receipt'
			bridge.lookupNull = true
			const ledgerA = new Ledger(':memory:')
			const filesA = new LocalFiles(mkdtempSync(join(tempRoot, 'files-unk-')))
			const runA = new Run({
				ledger: ledgerA,
				files: filesA,
				providers: [prov1, prov2],
				machine: makeMachine(201, new Set([201])),
				runId: 'run_unknown_receipt',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 5_000,
			})
			const reqA = {
				model: 'studiomcp:text-to-3d',
				input: { prompt: 'unknown-receipt' },
				take: 0,
			}
			const outA = await runA.generate(reqA)
			expect(outA.kind).toBe('stopped')
			expect(bridge.paidCount).toBe(1)
			// Second run with lookup still returning null -> stays unknown, STILL paidCount === 1 (never resends!)
			const runA2 = new Run({
				ledger: ledgerA,
				files: filesA,
				providers: [prov1, prov2],
				machine: makeMachine(202, new Set([202])),
				runId: 'run_lookup_null_no_resend',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 5_000,
			})
			const outA2 = await runA2.generate(reqA)
			expect(outA2.kind).toBe('stopped')
			expect(bridge.paidCount).toBe(1)
			const { id: jobIdA } = await identityOf(reqA)
			expect(ledgerA.current(jobIdA)?.state).toBe('unknown')

			// B. Export failure returns `no_answer` -> stays unsettled (stopped), NEVER `failed`,
			// so a script fallback (`try ... catch` / fallback model) does NOT pay for another model!
			bridge.paidCount = 0
			bridge.nextAnswer = 'accepts'
			bridge.lookupNull = false
			bridge.readMode = 'export_failed'
			const ledgerB = new Ledger(':memory:')
			const filesB = new LocalFiles(mkdtempSync(join(tempRoot, 'files-exp-')))
			const runB = new Run({
				ledger: ledgerB,
				files: filesB,
				providers: [prov1],
				machine: makeMachine(203, new Set([203])),
				runId: 'run_export_failed',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 5_000,
			})
			const reqB = {
				model: 'studiomcp:text-to-3d',
				input: { prompt: 'export-fails-after-gen' },
				take: 0,
			}
			const outB = await runB.generate(reqB)
			expect(outB.kind).toBe('stopped')
			expect(outB.kind).not.toBe('failed')
			expect(bridge.paidCount).toBe(1)
			const { id: jobIdB } = await identityOf(reqB)
			expect(ledgerB.current(jobIdB)?.state).toBe('accepted')
		} finally {
			bridge.stop()
		}
	})

	test('simulated world: lost answer + killed process, concurrent race, expired export URL refresh, and wire.server mismatch', async () => {
		const bridge = new FakeMcpBridge()
		try {
			const { factory, vendor } = makeVendorFor(makeStudioDef(), bridge)
			const provider = vendor.provider(
				factory({ account: 'acc-1', usdPerCredit: 0.0036 }),
			)
			const ledger = new Ledger(':memory:')
			const files = new LocalFiles(mkdtempSync(join(tempRoot, 'files-sim-')))
			const alive = new Set([301, 302])

			// A. Lost answer + process 301 dies -> process 302 recovers via lookup() and finishes with paidCount === 1
			bridge.nextAnswer = 'is cut off'
			bridge.readMode = 'done'
			bridge.lookupNull = true
			const reqA = {
				model: 'studiomcp:text-to-3d',
				input: { prompt: 'sim-lost-answer' },
				take: 0,
			}
			const run1 = new Run({
				ledger,
				files,
				providers: [provider],
				machine: makeMachine(301, alive),
				runId: 'sim_1',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 2_000,
			})
			expect((await run1.generate(reqA)).kind).toBe('stopped')
			alive.delete(301)
			bridge.lookupNull = false

			const run2 = new Run({
				ledger,
				files,
				providers: [provider],
				machine: makeMachine(302, alive),
				runId: 'sim_2',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 60_000,
			})
			const out2 = await run2.generate(reqA)
			expect(out2.kind).toBe('done')
			expect(bridge.paidCount).toBe(1)

			// B. Two concurrent processes race on the same job -> paid once, both finish done
			bridge.nextAnswer = 'accepts'
			bridge.paidCount = 0
			const raceReq = {
				model: 'studiomcp:text-to-3d',
				input: { prompt: 'sim-race' },
				take: 0,
			}
			const raceAlive = new Set([302, 303])
			const rA = new Run({
				ledger,
				files,
				providers: [provider],
				machine: makeMachine(302, raceAlive, { t: 1000 }, 15),
				runId: 'sim_race_a',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 60_000,
			})
			const rB = new Run({
				ledger,
				files,
				providers: [provider],
				machine: makeMachine(303, raceAlive, { t: 1000 }, 15),
				runId: 'sim_race_b',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 60_000,
			})
			const [resA, resB] = await Promise.all([
				rA.generate(raceReq),
				rB.generate(raceReq),
			])
			expect(resA.kind).toBe('done')
			expect(resB.kind).toBe('done')
			expect(bridge.paidCount).toBe(1)

			// C. Expired export URL (403) refreshes by re-polling with the same task id -> paid once, 2 exports
			bridge.paidCount = 0
			bridge.exportCount = 0
			bridge.expireFirstExport = true
			const runRefetch = new Run({
				ledger,
				files,
				providers: [provider],
				machine: makeMachine(302, alive),
				runId: 'sim_refetch',
				budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
				allowUnpriced: new Set(),
				deadline: 60_000,
			})
			const outRefetch = await runRefetch.generate({
				model: 'studiomcp:text-to-3d',
				input: { prompt: 'sim-expired-export' },
				take: 0,
			})
			expect(outRefetch.kind).toBe('done')
			expect(bridge.paidCount).toBe(1)
			expect(bridge.exportCount).toBe(2)

			// D. wire.server mismatch stops recovery (AddressMismatchError) and poll (no_answer)
			const otherDef = makeStudioDef({
				mcp: { ...makeStudioDef().mcp, server: 'other_server' },
			})
			const { factory: otherFac, vendor: otherVen } = makeVendorFor(
				otherDef,
				bridge,
			)
			const otherProv = otherVen.provider(
				otherFac({ account: 'acc-1', usdPerCredit: 0.0036 }),
			)
			if (otherProv.recover.kind !== 'lookup') {
				throw new Error('expected lookup recovery')
			}
			await expect(
				otherProv.recover.lookup(
					{ server: 'studio', tool: 'create_model', label: 'att_1' },
					new Date(),
					new AbortController().signal,
				),
			).rejects.toBeInstanceOf(AddressMismatchError)
			const mismatchedPoll = await otherProv.poll(
				{ server: 'studio', tool: 'create_model', label: 'att_1' },
				{ id: 't_1' },
				new AbortController().signal,
			)
			expect(mismatchedPoll.kind).toBe('no_answer')
		} finally {
			bridge.stop()
		}
	})

	test('put() rejects non-HTTPS and private/loopback URLs, and uses PUT with redirect: error and no credentials', async () => {
		const bridge = new FakeMcpBridge()
		try {
			const badUrls = [
				'http://uploads.studio.example/put/1',
				'https://127.0.0.1/put/1',
				'https://169.254.169.254/latest/meta-data',
				'https://localhost/put/1',
			]
			for (const badUrl of badUrls) {
				const def = makeStudioDef({
					prefix: 'putbad',
					upload: async (uploadFile, { put }) => {
						await put(badUrl, uploadFile)
						return 'bad'
					},
					samples: undefined,
				})
				const { factory, vendor } = makeVendorFor(def, bridge)
				const prov = vendor.provider(
					factory({ account: 'acc-1', usdPerCredit: 0.0036 }),
				)
				const ledger = new Ledger(':memory:')
				const files = new LocalFiles(mkdtempSync(join(tempRoot, 'files-put-')))
				const ref = await files.ingest(
					new Blob([PIXEL_BYTES]).stream(),
					{ contentType: 'image/png' },
					new AbortController().signal,
				)
				ledger.addFile(ref, null, 1_000)
				const run = new Run({
					ledger,
					files,
					providers: [prov],
					machine: makeMachine(401, new Set([401])),
					runId: 'run_put_bad',
					budget: { perRunNanoUsd: 10e9, perDayNanoUsd: 10e9, dayStart: 0 },
					allowUnpriced: new Set(),
					deadline: 10_000,
				})
				const out = await run.generate({
					model: 'putbad:text-to-3d',
					input: { prompt: 'x', image_key: { $file: ref.sha256 } },
					take: 0,
				})
				expect(out.kind).toBe('stopped')
				if (out.kind === 'stopped') {
					expect(out.stop.code).toBe('EXTENSION_ERROR')
					expect(out.stop.message).toContain('public https:// URL')
				}
			}
			expect(bridge.putRequests).toHaveLength(0)

			// Valid public HTTPS PUT sends method PUT, redirect: error, no authorization/cookie
			const { factory, vendor } = makeVendorFor(makeStudioDef(), bridge)
			const prov = vendor.provider(
				factory({ account: 'acc-1', usdPerCredit: 0.0036 }),
			)
			const files = new LocalFiles(mkdtempSync(join(tempRoot, 'files-put-ok-')))
			const ref = await files.ingest(
				new Blob([PIXEL_BYTES]).stream(),
				{ contentType: 'image/png' },
				new AbortController().signal,
			)
			const inputFile: InputFile = {
				sha256: ref.sha256,
				contentType: 'image/png',
				size: PIXEL_BYTES.byteLength,
				open: async () => new Blob([PIXEL_BYTES]).stream(),
			}
			const prepared = await prov.prepare(
				{
					model: 'text-to-3d',
					take: 0,
					input: { prompt: 'upload-ok', image_key: { $file: ref.sha256 } },
					files: {},
				},
				new AbortController().signal,
			)
			const submitted = await prov.submit(prepared.request, {
				attemptId: 'att_put_ok',
				files: { [ref.sha256]: inputFile },
				signal: new AbortController().signal,
				send: () => {},
			})
			expect(submitted.kind).toBe('accepted')
			expect(bridge.putRequests).toHaveLength(1)
			expect(bridge.putRequests[0]).toMatchObject({
				method: 'PUT',
				redirect: 'error',
				size: PIXEL_BYTES.byteLength,
			})
			expect(bridge.putRequests[0]!.headers.authorization).toBeUndefined()
			expect(bridge.putRequests[0]!.headers.cookie).toBeUndefined()
		} finally {
			bridge.stop()
		}
	})

	test('MCP offline self-check verifies exact (tool, input) samples and rejects exportFailed returning failed', async () => {
		const goodDef = makeStudioDef()
		const goodVendor = extensionVendorOf(
			defineProvider(goodDef)({ account: 'acc-1', usdPerCredit: 0.0036 }),
		)!
		const goodReport = await goodVendor.selfCheck!()
		expect(goodReport.ok).toBe(true)
		expect(goodReport.failed).toEqual([])
		expect(goodReport.notChecked).toEqual([])
		expect(goodReport.passed).toEqual(
			expect.arrayContaining([
				'upload',
				'answer.accepted',
				'answer.rejected',
				'answer.busy',
				'answer.account',
				'poll.waiting',
				'poll.exporting',
				'poll.done',
				'poll.failed',
				'poll.expired',
				'poll.exportFailed',
				'poll.refresh',
				'lookup.found',
				'lookup.missing',
				'balance',
			]),
		)

		// Wrong tool arguments in poll() -> fails immediately with exact mismatch
		const wrongArgsDef = makeStudioDef({
			poll: async ({ id }, { mcp }) => {
				const task = (await mcp('get_task', { wrong_key: id })) as {
					status?: string
				}
				return task.status === 'running' ? { kind: 'waiting' } : undefined
			},
		})
		const wrongArgsReport = await extensionVendorOf(
			defineProvider(wrongArgsDef)({ account: 'acc-1', usdPerCredit: 0.0036 }),
		)!.selfCheck!()
		expect(wrongArgsReport.ok).toBe(false)
		expect(wrongArgsReport.failed[0]!.message).toContain('unexpected MCP call')

		// exportFailed returning 'failed' instead of 'no_answer' -> caught by self-check!
		const badExportDef = makeStudioDef({
			poll: async ({ id }, { mcp }) => {
				const task = (await mcp('get_task', { task_id: id })) as {
					status?: string
					message?: string
				}
				if (task.status === 'running') return { kind: 'waiting' }
				if (task.status === 'fail' || task.status === 'expire') {
					return { kind: 'failed', message: task.message ?? task.status }
				}
				if (task.status !== 'success') return undefined
				const exp = (await mcp('export_model', {
					task_id: id,
					format: 'glb',
					idempotency_key: `exp:${id}`,
				})) as { status?: string; model_url?: string; message?: string }
				if (exp.status === 'running') return { kind: 'waiting' }
				if (exp.status === 'success' && exp.model_url) {
					return { kind: 'done', data: { model_url: output(exp.model_url) } }
				}
				// BUG: returning 'failed' on export failure triggers paid fallback models!
				return { kind: 'failed', message: exp.message ?? 'export failed' }
			},
		})
		const badExportReport = await extensionVendorOf(
			defineProvider(badExportDef)({ account: 'acc-1', usdPerCredit: 0.0036 }),
		)!.selfCheck!()
		expect(badExportReport.ok).toBe(false)
		expect(
			badExportReport.failed.some(
				(f) =>
					f.check === 'poll.exportFailed' && f.message.includes('no_answer'),
			),
		).toBe(true)
	})

	test('built CLI loads an MCP extension and passes offline check, live probe check, query, and plan', async () => {
		const bridge = new FakeMcpBridge()
		const dir = mkdtempSync(join(tempRoot, 'cli-e2e-'))
		try {
			// Seed local catalog so query/plan stay offline
			const cacheDir = join(dir, 'cache', 'pica')
			const snapshot = {
				version: 1 as const,
				generatedAt: '2026-12-31T00:00:00.000Z',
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

			// Put fake `mcpx` wrapper on PATH
			const binDir = join(dir, 'bin')
			mkdirSync(binDir, { recursive: true })
			const mcpxBin = join(binDir, 'mcpx')
			writeFileSync(
				mcpxBin,
				`#!/bin/sh\nexec "${process.execPath}" "${FAKE_MCPX_BRIDGE}" "$@"\n`,
			)
			chmodSync(mcpxBin, 0o755)

			// Write extension & config
			writeFileSync(
				join(dir, 'studio-mcp.ts'),
				`import { defineProvider, file, output, v } from '@celados/pica/extension'

export const studio = defineProvider({
	prefix: 'studiomcp',
	name: 'Studio MCP',
	mcp: {
		server: 'studio',
		url: 'https://api.studio.example/mcp',
		probe: { tool: 'list_tasks', input: { page_size: 1 } },
		free: ['create_upload', 'get_task', 'export_model', 'lookup_by_key'],
	},
	models: [
		{
			id: 'text-to-3d',
			tool: 'create_model',
			name: 'Studio Text to 3D',
			description: 'Generates a 3D mesh.',
			task: 'text-to-3d',
			input: v.object({
				prompt: v.string(),
				image_key: v.optional(file()),
			}),
			output: v.object({ model_url: file() }),
			example: { prompt: 'a ceramic owl' },
			price: () => ({ credits: 20, bound: 'exact' }),
		},
	],
	upload: async (f, { mcp, put }) => {
		const grant = (await mcp('create_upload', { filename: f.name })) as {
			image_key: string
			upload_url: string
		}
		await put(grant.upload_url, f)
		return grant.image_key
	},
	submit: ({ input }) => input,
	label: 'idempotency_key',
	answer: (reply) => {
		if (reply.ok) {
			const val = reply.value as { task_id?: string }
			if (val.task_id) return { kind: 'accepted', id: val.task_id }
		}
		return undefined
	},
	poll: async ({ id }, { mcp }) => {
		const t = (await mcp('get_task', { task_id: id })) as { status?: string }
		if (t.status === 'running') return { kind: 'waiting' }
		if (t.status === 'fail') return { kind: 'failed', message: 'failed' }
		if (t.status !== 'success') return undefined
		const e = (await mcp('export_model', {
			task_id: id,
			format: 'glb',
			idempotency_key: \`exp:\${id}\`,
		})) as { status?: string; model_url?: string }
		if (e.status === 'success' && e.model_url) {
			return { kind: 'done', data: { model_url: output(e.model_url) } }
		}
		return { kind: 'no_answer', message: 'export did not finish' }
	},
	lookup: async ({ label }, { mcp }) => {
		try {
			const found = (await mcp('lookup_by_key', { idempotency_key: label })) as {
				status?: string
				task_id?: string
			}
			return found.status === 'found' && found.task_id
				? { id: found.task_id }
				: null
		} catch {
			return null
		}
	},
	samples: {
		upload: [
			{
				tool: 'create_upload',
				input: { filename: 'sample-0.png' },
				value: {
					image_key: 'img_1',
					upload_url: 'https://uploads.studio.example/put/1',
				},
			},
		],
		answer: {
			accepted: { ok: true, value: { task_id: 't_1' }, id: 't_1' },
		},
		poll: {
			waiting: {
				id: 't_1',
				calls: [
					{
						tool: 'get_task',
						input: { task_id: 't_1' },
						value: { status: 'running' },
					},
				],
			},
			done: {
				id: 't_1',
				calls: [
					{
						tool: 'get_task',
						input: { task_id: 't_1' },
						value: { status: 'success' },
					},
					{
						tool: 'export_model',
						input: {
							task_id: 't_1',
							format: 'glb',
							idempotency_key: 'exp:t_1',
						},
						value: {
							status: 'success',
							model_url: 'https://cdn.studio.example/t_1.glb?v=1',
						},
					},
				],
			},
			exportFailed: {
				id: 't_1',
				calls: [
					{
						tool: 'get_task',
						input: { task_id: 't_1' },
						value: { status: 'success' },
					},
					{
						tool: 'export_model',
						input: {
							task_id: 't_1',
							format: 'glb',
							idempotency_key: 'exp:t_1',
						},
						value: { status: 'fail' },
					},
				],
			},
		},
		lookup: {
			found: {
				label: 'att_1',
				tool: 'create_model',
				id: 't_1',
				calls: [
					{
						tool: 'lookup_by_key',
						input: { idempotency_key: 'att_1' },
						value: { status: 'found', task_id: 't_1' },
					},
				],
			},
			missing: {
				label: 'att_2',
				tool: 'create_model',
				calls: [
					{
						tool: 'lookup_by_key',
						input: { idempotency_key: 'att_2' },
						error: '{"code":"not_found"}',
					},
				],
			},
		},
	},
})
`,
			)
			writeFileSync(
				join(dir, 'pica.config.ts'),
				`import { definePica } from '@celados/pica/config'
import { studio } from './studio-mcp.ts'

export default definePica({
	providers: [studio({ account: 'cli-acc', usdPerCredit: 0.0036 })],
})
`,
			)

			const runCli = async (args: string[], stdin?: string) => {
				const proc = Bun.spawn([BIN, ...args], {
					cwd: dir,
					env: {
						...process.env,
						HOME: dir,
						XDG_CONFIG_HOME: join(dir, 'cfg'),
						XDG_CACHE_HOME: join(dir, 'cache'),
						PATH: `${binDir}:${process.env.PATH ?? ''}`,
						PICA_FAKE_MCPX_BRIDGE: bridge.url,
					},
					stdin: stdin !== undefined ? new Response(stdin) : 'ignore',
					stdout: 'pipe',
					stderr: 'pipe',
				})
				const [stdout, stderr, code] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				])
				return { stdout, stderr, code }
			}

			// 1. Offline config.check -> zero mcpx calls!
			const offline = await runCli(['config.check', '{ offline: true }'])
			expect(offline.code).toBe(0)
			expect(offline.stdout).toContain('prefix: studiomcp')
			expect(offline.stdout).not.toContain('failed:')
			expect(bridge.calls).toHaveLength(0)

			// 2. Live config.check -> runs probe through fake mcpx with explicit account!
			const live = await runCli(['config.check'])
			expect(live.code).toBe(0)
			expect(live.stdout).toContain('studiomcp:cli-acc')
			expect(live.stdout).toContain('status: ok')
			expect(
				bridge.calls.some(
					(c) => c.tool === 'list_tasks' && c.account === 'cli-acc',
				),
			).toBe(true)

			// 3. query finds the MCP extension model in merged catalog
			const query = await runCli([
				'query',
				`{ sql: "SELECT id, default_usd FROM models WHERE id = 'studiomcp:text-to-3d'" }`,
			])
			expect(query.code).toBe(0)
			expect(query.stdout).toContain('studiomcp:text-to-3d')
			expect(query.stdout).toContain('0.072')

			// 4. plan quotes the MCP extension model without calling mcpx
			const beforePlan = bridge.calls.length
			const plan = await runCli(
				['plan', '--code', '-'],
				`await generate('studiomcp:text-to-3d', { prompt: 'a ceramic owl' })\n`,
			)
			expect(plan.code).toBe(0)
			expect(plan.stdout).toContain('studiomcp:text-to-3d')
			expect(plan.stdout).toContain('$0.072')
			expect(bridge.calls.length).toBe(beforePlan)
		} finally {
			bridge.stop()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
