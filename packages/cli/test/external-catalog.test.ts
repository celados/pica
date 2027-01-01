import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cli = join(import.meta.dir, '../dist/pica')
const example = join(
	import.meta.dir,
	'../../../examples/wavespeed/wavespeed.ts',
)
const key = 'mock-catalog-test-only'
const first = 'studio/draw'
const added = 'studio/draw/new'
const input = {
	properties: {
		prompt: { type: 'string' },
		size: { type: 'string', default: '1024*1024' },
	},
	required: ['prompt'],
}

function fixture(source: 'file' | 'collect') {
	const dir = mkdtempSync(join(tmpdir(), 'pica-external-'))
	const calls: { reads: number; prices: unknown[]; submits: unknown[] } = {
		reads: 0,
		prices: [],
		submits: [],
	}
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const url = new URL(request.url)
			if (url.pathname === '/output.png')
				return new Response(Bun.file(join(import.meta.dir, 'pixel.png')))
			if (request.headers.get('authorization') !== `Bearer ${key}`)
				return new Response(null, { status: 401 })
			const reply = (data: unknown) => Response.json({ code: 200, data })
			switch (`${request.method} ${url.pathname}`) {
				case 'GET /api/v3/models': {
					calls.reads++
					const endpoint = {
						type: 'model_run',
						method: 'POST',
						api_path: `/api/v3/${first}`,
						request_schema: input,
					}
					const model = {
						model_id: first,
						name: 'Draw',
						type: 'text-to-image',
						base_price: 0.5,
						api_schema: { api_schemas: [endpoint] },
					}
					return reply([
						model,
						{ ...model, model_id: 'studio/mismatched-path' },
						{ model_id: 'missing-schema' },
					])
				}
				case 'POST /api/v3/model/price':
					calls.prices.push(await request.json())
					return reply({
						model_id: added,
						currency: 'USD',
						price: 0.5,
						discounted_price: 0.12,
					})
				case `POST /api/v3/${added}`:
					calls.submits.push(await request.json())
					return reply({ id: 'p1', status: 'created' })
				case 'GET /api/v3/predictions/p1/result':
					return reply({
						id: 'p1',
						status: 'completed',
						outputs: [`${url.origin}/output.png`],
					})
				default:
					return new Response(null, { status: 404 })
			}
		},
	})
	writeFileSync(join(dir, 'wavespeed.ts'), readFileSync(example))
	writeFileSync(
		join(dir, 'pica.config.ts'),
		`
import { definePica } from '@celados/pica/config'
import { defineProvider } from '@celados/pica/extension'
import { waveSpeedSite } from './wavespeed.ts'

const mock = defineProvider({
	...waveSpeedSite,
	baseUrl: 'http://127.0.0.1:${server.port}/api/v3',
	catalog: ${source === 'file' ? "{ file: import.meta.dir + '/models.json' }" : 'waveSpeedSite.catalog'},
})
export default definePica({providers:[mock({apiKey: 'env:MOCK_CATALOG_KEY'})]})
`,
	)
	return {
		dir,
		calls,
		publish(models: unknown[]) {
			writeFileSync(join(dir, 'models.json'), JSON.stringify(models))
		},
		async run(...args: string[]) {
			const child = Bun.spawn([process.execPath, cli, ...args], {
				cwd: dir,
				env: {
					PATH: process.env.PATH,
					HOME: dir,
					PICA_HOME: join(dir, 'home'),
					PICA_CACHE_DIR: join(dir, 'cache'),
					PICA_CATALOG_URL: 'http://127.0.0.1:9/',
					PICA_OFFLINE: source === 'file' ? '1' : '0',
					PICA_NO_REFRESH: '1',
					PICA_LIVE: '0',
					PICA_WAIT_SECONDS: '10',
					MOCK_CATALOG_KEY: key,
				},
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
			})
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			])
			expect(stdout + stderr).not.toContain(key)
			expect(code, stdout + stderr).toBe(0)
			return stdout
		},
		async [Symbol.asyncDispose]() {
			await server.stop(true)
			rmSync(dir, { recursive: true, force: true })
		},
	}
}

test('a project collector needs no official catalog and is not rerun on a warm query', async () => {
	await using site = fixture('collect')
	const sql = "SELECT id, spec(id) FROM models WHERE provider='wavespeed'"
	for (let i = 0; i < 2; i++) {
		const rows = await site.run('query', '--sql', sql)
		expect(rows).toContain(`wavespeed:${first}`)
		expect(rows).toContain('prompt: string')
		expect(rows).not.toContain('mismatched-path')
	}
	expect(site.calls).toEqual({ reads: 1, prices: [], submits: [] })
	await site.run(
		'catalog.export',
		'--provider',
		'wavespeed',
		'--out',
		'snapshot.json',
	)
	const text = readFileSync(join(site.dir, 'snapshot.json'), 'utf8')
	expect(text).not.toContain(key)
	expect(JSON.parse(text)).toMatchObject([{ id: first, input, unitPrice: 0.5 }])
	expect(site.calls).toEqual({ reads: 2, prices: [], submits: [] })
	await using peer = fixture('file')
	peer.publish(JSON.parse(text))
	expect(await peer.run('query', '--sql', sql)).toContain('wavespeed:' + first)
	expect(peer.calls.reads).toBe(0)
}, 30000)

test('publishing only model data updates spec, quote and execution without connecting to the official catalog', async () => {
	await using site = fixture('file')
	const model = {
		id: first,
		name: 'Draw',
		task: 'text-to-image',
		input,
		unit: 'request',
		unitPrice: 0.5,
	}
	site.publish([model])
	const sql = "SELECT id, spec(id) FROM models WHERE provider='wavespeed'"
	expect(await site.run('query', '--sql', sql)).not.toContain(added)

	site.publish([
		{ ...model, example: { prompt: 123 } },
		{ ...model, id: 'studio/invalid', input: { type: 'number' } },
		{ ...model, id: added },
	])
	const next = await site.run('query', '--sql', sql)
	expect(next).toContain(`wavespeed:${added}`)
	expect(next).toContain('prompt: string')
	expect(next).not.toContain('studio/invalid')

	const script = `const image = await generate('wavespeed:${added}', { prompt: 'a lamp' })\nimage`
	const plan = await site.run('plan', '--code', script)
	expect(plan).toContain('$0.12')
	expect(plan).toContain('estimate')
	expect(site.calls.prices).toEqual([
		{ model_id: added, input: { prompt: 'a lamp' } },
	])
	expect(site.calls.submits).toHaveLength(0)

	const delivered = await site.run('run', '--code', script)
	expect(delivered).toContain('image/png')
	expect(site.calls.submits).toEqual([{ prompt: 'a lamp' }])
	site.publish([model])
	expect(await site.run('query', '--sql', sql)).not.toContain(added)
	const reused = await site.run('run', '--code', script)
	expect(reused).toContain('image/png')
	expect(site.calls.submits).toHaveLength(1)
	expect(site.calls.reads).toBe(0)
}, 60000)
