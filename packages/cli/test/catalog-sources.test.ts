import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ExtensionCatalog } from '../src/docs/extension.d.ts'

import { executeQuery } from '../src/catalog/db.ts'
import { openCatalog } from '../src/catalog/merged.ts'
import { vendorsOfConfig } from '../src/config/define.ts'
import { defineProvider } from '../src/extension/define.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'
import { catalogTestOptions } from './query-options.ts'

const root = mkdtempSync(join(tmpdir(), 'catalog-sources-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const model = (id: string) => ({
	id,
	name: id,
	task: 'text-to-image',
	input: {
		type: 'object',
		properties: { prompt: { type: 'string' } },
		required: ['prompt'],
	},
})
function site(prefix: string, catalog: ExtensionCatalog) {
	return defineProvider({
		prefix,
		catalog,
		name: prefix,
		baseUrl: 'https://example.invalid',
		settings: { apiKey: 'secret' },
		submit: () => ({ path: '/run', json: {} }),
		answer: () => undefined,
		poll: async () => undefined,
	})
}

test('local catalog is independent, immutable and keeps the last valid file', async () => {
	const cacheDir = join(root, 'local')
	const file = join(root, 'models.json')
	const accounts = [site('studio', { file })({ apiKey: 'env:UNSET' })]
	const vendors = vendorsOfConfig({ providers: accounts }, BUILTIN_VENDORS)
	let downloads = 0
	const opts = {
		...catalogTestOptions({
			cacheDir,
			skipBackgroundRefresh: true,
			fetch: async () => {
				downloads++
				throw new Error('no network')
			},
		}),
		vendors,
		accounts,
	}
	const query = () => executeQuery('SELECT id FROM models ORDER BY id', opts)
	writeFileSync(file, JSON.stringify([model('a')]))
	const initial = await query()
	expect(initial.rows).toEqual([{ id: 'studio:a' }])
	expect(initial.notice).toBeUndefined()
	expect(initial.snapshot_at).toBeTruthy()
	const view = () =>
		openCatalog({
			cacheDir,
			accounts,
			vendors,
			rates: new Map(),
			skipBackgroundRefresh: true,
		})
	const first = await view()
	expect((await view()).dbPath).toBe(first.dbPath)
	writeFileSync(file, '[')
	const stale = await query()
	expect(stale.rows).toEqual([{ id: 'studio:a' }])
	expect(stale.notice).toContain('last good')
	writeFileSync(file, JSON.stringify([model('b'), model('fal:bad')]))
	const next = await query()
	expect(next.rows).toEqual([{ id: 'studio:b' }])
	expect(next.notice).toContain('skipped 1')
	expect((await view()).dbPath).not.toBe(first.dbPath)
	expect(downloads).toBe(0)
})

test('HTTP catalogs share no provider authorization and only refresh a missing prefix', async () => {
	const hits: string[] = []
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(req) {
			const path = new URL(req.url).pathname
			hits.push(path)
			if (req.headers.has('authorization'))
				return new Response(null, { status: 401 })
			return Response.json([
				model('a'),
				...(hits.length > 2 ? [model('new')] : []),
			])
		},
	})
	try {
		const accounts = ['red', 'blue'].map((prefix) =>
			site(prefix, { url: server.url.href + prefix })({ apiKey: 'env:UNSET' }),
		)
		const vendors = vendorsOfConfig({ providers: accounts }, [])
		const opts = {
			...catalogTestOptions({
				cacheDir: join(root, 'url'),
				skipBackgroundRefresh: true,
				missingCooldownMs: 0,
			}),
			accounts,
			vendors,
		}
		expect(
			(await executeQuery('SELECT id FROM models', opts)).rows,
		).toHaveLength(2)
		expect(
			(await executeQuery("SELECT id FROM models WHERE id='red:new'", opts))
				.rows,
		).toEqual([{ id: 'red:new' }])
		expect(hits.sort()).toEqual(['/blue', '/red', '/red'])
	} finally {
		await server.stop(true)
	}
})

test('authenticated collection is isolated when a reference names another account', async () => {
	const previous = process.env.PICA_MOCK_TENANT
	let reads = 0
	const provider = site('studio', {
		key: 'shape-v1',
		collect: async () => {
			reads++
			return [model('draw' + reads)]
		},
	})
	const accounts = [
		provider({ account: 'disabled', apiKey: 'env:PICA_MOCK_UNSET_KEY' }),
		provider({ apiKey: 'env:PICA_MOCK_TENANT' }),
	]
	const vendors = vendorsOfConfig({ providers: accounts }, [])
	const opts = {
		...catalogTestOptions({
			cacheDir: join(root, 'collect'),
			skipBackgroundRefresh: true,
		}),
		accounts,
		vendors,
	}
	const query = async () =>
		(await executeQuery('SELECT id FROM models', opts)).rows
	try {
		process.env.PICA_MOCK_TENANT = 'account-a'
		const pair = await Promise.all([query(), query()])
		expect(pair[0]).toEqual([{ id: 'studio:draw1' }])
		expect(pair[1]).toEqual(pair[0])
		process.env.PICA_MOCK_TENANT = 'account-b'
		expect(await query()).toEqual([{ id: 'studio:draw2' }])
		expect(reads).toBe(2)
	} finally {
		if (previous === undefined) delete process.env.PICA_MOCK_TENANT
		else process.env.PICA_MOCK_TENANT = previous
	}
})
