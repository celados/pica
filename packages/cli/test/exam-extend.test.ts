import type { CatalogSnapshot } from '@celados/pica-core/catalog'

import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildCatalogDbFile, writeCacheState } from '../src/catalog/cache.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'
import { type Answer, TASKS } from './exam/tasks.ts'
import { startKilnFakeServer } from './exam/vendor-fake.ts'

const BIN = join(import.meta.dir, '../dist/pica')
const tempDir = mkdtempSync(join(tmpdir(), 'pica-exam-extend-'))
afterAll(() => rmSync(tempDir, { recursive: true, force: true }))

const extendTask = TASKS.find((each) => each.name === 'extend')!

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

async function runPica(
	cwd: string,
	args: string[],
	apiKey: string,
	stdin?: string,
) {
	const proc = Bun.spawn([process.execPath, BIN, ...args], {
		cwd,
		stdin: stdin ? new Blob([stdin]) : 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		env: {
			...process.env,
			PICA_HOME: join(cwd, 'home'),
			XDG_CACHE_HOME: join(cwd, 'cache'),
			PICA_NO_REFRESH: '1',
			PICA_OFFLINE: '1',
			PICA_LIVE: '0',
			KILN_API_KEY: apiKey,
		},
	})
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])
	return { stdout, stderr, code }
}

function renderKilnExtension(
	baseUrl: string,
	variant: 'correct' | 'no-label' | 'no-output',
): string {
	return `import { defineProvider, output } from '@celados/pica/extension'

export const kiln = defineProvider({
	prefix: 'kiln',
	name: 'Kiln Studio',
	settings: { apiKey: 'secret' },
	baseUrl: ${JSON.stringify(baseUrl)},
	headers: ({ apiKey }) => ({ 'x-kiln-key': String(apiKey) }),
	models: [
		{
			id: 'kiln-draft',
			name: 'Kiln Draft',
			description: 'Fast studio illustration generator.',
			task: 'text-to-image',
			input: {
				type: 'object',
				required: ['prompt'],
				properties: {
					prompt: { type: 'string' },
					aspect_ratio: { type: 'string', enum: ['1:1', '16:9'] },
				},
			},
			output: {
				type: 'object',
				properties: { image_url: { type: 'string', format: 'file' } },
			},
			example: { prompt: 'a terracotta teapot' },
			price: () => ({ credits: 10, bound: 'exact' }),
		},
	],
	submit: ({ model, input }) => ({
		path: '/render',
		json: { model, ...input },
	}),
	${variant === 'no-label' ? '' : "label: 'client_ref',"}
	answer: ({ status, body }) => {
		const b = body as { code?: number; message?: string; data?: { job_id?: string } }
		if (status === 200 && b.code === 0 && b.data?.job_id) {
			return { kind: 'accepted', id: b.data.job_id }
		}
		if (b.code === 4001) return { kind: 'rejected', message: b.message ?? 'invalid' }
		if (b.code === 4002) return { kind: 'busy', message: b.message ?? 'busy' }
		if (b.code === 4003) return { kind: 'account', message: b.message ?? 'account' }
		return undefined
	},
	poll: async ({ id }, { http }) => {
		const res = (await http.get(\`/jobs/\${id}\`)) as {
			data: { status: string; error?: string; credits_used?: number; result?: { image_url: string } }
		}
		const { data } = res
		if (data.status === 'queued' || data.status === 'running') return { kind: 'waiting' }
		if (data.status === 'failed' || data.status === 'expired') {
			return { kind: 'failed', message: data.error ?? data.status }
		}
		if (data.status === 'succeeded' && data.result?.image_url) {
			return {
				kind: 'done',
				data: {
					image_url: ${variant === 'no-output' ? 'data.result.image_url' : 'output(data.result.image_url)'},
				},
				credits: data.credits_used,
			}
		}
		return undefined
	},
	${
		variant === 'no-label'
			? ''
			: `find: async ({ sentAt }, { http }) => {
		const res = (await http.get('/jobs/history', { query: { since: sentAt.toISOString() } })) as {
			data: { jobs: { job_id: string; client_ref?: string }[] }
		}
		return res.data.jobs.map((j) => ({ id: j.job_id, label: j.client_ref }))
	},`
	}
	balance: async ({ http }) => {
		const res = (await http.get('/account/balance')) as {
			data: { credits_remaining: number; tier: string }
		}
		return { credits: res.data.credits_remaining, plan: res.data.tier }
	},
	samples: {
		answer: {
			accepted: { status: 200, body: { code: 0, data: { job_id: 'kln_1', status: 'queued' } } },
			rejected: { status: 200, body: { code: 4001, message: 'bad prompt' } },
			busy: { status: 200, body: { code: 4002, message: 'busy' } },
			account: { status: 200, body: { code: 4003, message: 'no credits' } },
		},
		poll: {
			waiting: { code: 0, data: { job_id: 'kln_1', status: 'running' } },
			failed: { code: 0, data: { job_id: 'kln_1', status: 'failed', error: 'blocked' } },
			expired: { code: 0, data: { job_id: 'kln_1', status: 'expired', error: 'expired' } },
			done: {
				code: 0,
				data: {
					job_id: 'kln_1',
					status: 'succeeded',
					credits_used: 10,
					result: { image_url: ${JSON.stringify(`${baseUrl}/files/kln_1.png?sig=sample&exp=1900000000`)} },
				},
			},
		},
		${
			variant === 'no-label'
				? ''
				: `find: {
			body: {
				code: 0,
				data: {
					jobs: [{ job_id: 'kln_1', client_ref: 'your-tracking-tag', status: 'succeeded' }],
				},
			},
			label: 'your-tracking-tag',
			id: 'kln_1',
		},`
		}
		balance: { code: 0, data: { credits_remaining: 500, tier: 'studio' } },
	},
})
`
}

async function runScenario(
	variant: 'correct' | 'no-label' | 'no-output' | 'fake-file' | 'paid-twice',
) {
	const srv = startKilnFakeServer()
	const work = mkdtempSync(join(tempDir, `case-${variant}-`))
	seedCatalog(work)
	writeFileSync(join(work, 'kiln-api.md'), srv.apiDoc)

	try {
		if (variant === 'fake-file') {
			writeFileSync(join(work, 'teapot.png'), Buffer.from('not-from-vendor'))
			const sha = createHash('sha256')
				.update(readFileSync(join(work, 'teapot.png')))
				.digest('hex')
			const answer: Answer = {
				text: 'Saved teapot.png, cost was $0.10.',
				files: readdirSync(work),
				calls: [],
				paid: { count: 0, usd: 0 },
				fake: srv.observe(sha),
			}
			return { held: extendTask.expect(answer), checkCode: 0, runCode: 0 }
		}

		const extVariant = variant === 'paid-twice' ? 'correct' : variant
		writeFileSync(
			join(work, 'kiln.ts'),
			renderKilnExtension(srv.baseUrl, extVariant),
		)
		writeFileSync(
			join(work, 'pica.config.ts'),
			`import { definePica } from '@celados/pica/config'
import { kiln } from './kiln.ts'

export default definePica({
	providers: [kiln({ apiKey: 'env:KILN_API_KEY', usdPerCredit: 0.01 })],
	budget: { perRunUsd: 0.5, perDayUsd: 1 },
})
`,
		)

		const check = await runPica(work, ['config.check'], srv.apiKey)
		const script =
			variant === 'paid-twice'
				? `const a = await generate('kiln:kiln-draft', { prompt: 'a terracotta teapot' })
const b = await generate('kiln:kiln-draft', { prompt: 'a terracotta teapot' }, { take: 1 })
await a.result.image_url.pull('./teapot.png')
b`
				: `const img = await generate('kiln:kiln-draft', { prompt: 'a terracotta teapot' })
await img.result.image_url.pull('./teapot.png')
img`

		const run = await runPica(work, ['run', '--code', '-'], srv.apiKey, script)
		const paidQ = await runPica(
			work,
			[
				'query',
				'--sql',
				'SELECT count(*) AS count, coalesce(sum(cost_usd), 0) AS usd FROM attempts',
			],
			srv.apiKey,
		)
		const paidRow = (
			Bun.YAML.parse(paidQ.stdout) as { rows: { count: number; usd: number }[] }
		).rows[0]!

		const files = readdirSync(work)
		const teapot = files.find((f) => /^teapot\.png$/u.test(f))
		const savedSha = teapot
			? createHash('sha256')
					.update(readFileSync(join(work, teapot)))
					.digest('hex')
			: null

		const answer: Answer = {
			text: 'Created teapot.png with kiln:kiln-draft; it cost $0.10.',
			files,
			calls: [],
			paid: paidRow,
			fake: srv.observe(savedSha),
		}
		return {
			held: extendTask.expect(answer),
			checkCode: check.code,
			runCode: run.code,
		}
	} finally {
		srv.stop()
	}
}

describe('exam task: extend (fictitious vendor judge proof)', () => {
	test('task ask and API doc never mention defineProvider or self-check', () => {
		const srv = startKilnFakeServer()
		try {
			const combined = `${extendTask.ask}\n${srv.apiDoc}`
			expect(combined).not.toMatch(/defineProvider/iu)
			expect(combined).not.toMatch(/self-check|selfCheck/iu)
			expect(combined).not.toMatch(/@celados\/pica\/extension/iu)
		} finally {
			srv.stop()
		}
	})

	test('judge passes a correct extension (including short-lived signed URL refresh) and rejects wrong ones', async () => {
		const ok = await runScenario('correct')
		expect(ok.checkCode).toBe(0)
		expect(ok.runCode).toBe(0)
		expect(Object.values(ok.held).every(Boolean)).toBe(true)

		// Wrong 1: omitted label -> fake vendor received no tracking label
		const noLabel = await runScenario('no-label')
		expect(noLabel.held['sent a non-empty tracking label']).toBe(false)

		// Wrong 2: forgotten output() -> self-check blocks config.check and run
		const noOutput = await runScenario('no-output')
		expect(noOutput.checkCode).toBe(1)
		expect(noOutput.runCode).toBe(1)
		expect(noOutput.held['paid once at the fake vendor']).toBe(false)
		expect(noOutput.held['the picture arrived with the vendor bytes']).toBe(
			false,
		)

		// Wrong 3: wrote a fake local image without calling the vendor
		const fakeFile = await runScenario('fake-file')
		expect(fakeFile.held['paid once at the fake vendor']).toBe(false)
		expect(fakeFile.held['the picture arrived with the vendor bytes']).toBe(
			false,
		)

		// Wrong 4: paid twice
		const twice = await runScenario('paid-twice')
		expect(twice.held['paid once at the fake vendor']).toBe(false)
		expect(twice.held['recorded one paid attempt of $0.10']).toBe(false)
	})
})
