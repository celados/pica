import type { FetchLike } from '@celados/pica-fal/client'

import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import fixtures from '../../fal/test/fixtures/openapi-samples.json' with { type: 'json' }
import { peekModels } from '../src/commands/peek.ts'

// The bundle users install: `bun run test` builds it first.
const BIN = join(import.meta.dir, '..', 'dist', 'pica')

async function run(...args: string[]) {
	const proc = Bun.spawn([process.execPath, BIN, ...args], { stderr: 'pipe' })
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])
	return { stdout, stderr, exitCode }
}

describe('pica peek CLI binary', () => {
	test('rejects slash prefix and suggests fal:<endpoint>', async () => {
		const { stderr, exitCode } = await run(
			'peek',
			'fal/fal-ai/recraft/vectorize',
		)
		expect(exitCode).toBe(1)
		expect(stderr).toContain('MODEL_NOT_FOUND')
		expect(stderr).toContain('fal:fal-ai/recraft/vectorize')
	})

	test('rejects bare endpoint without provider prefix and suggests fal:', async () => {
		const { stderr, exitCode } = await run('peek', 'fal-ai/recraft/vectorize')
		expect(exitCode).toBe(1)
		expect(stderr).toContain('MODEL_NOT_FOUND')
		expect(stderr).toContain('fal:fal-ai/recraft/vectorize')
	})
})

describe('peekModels', () => {
	const docs = fixtures as Record<string, unknown>

	const mockFetch: FetchLike = async (input) => {
		const url = new URL(
			typeof input === 'string'
				? input
				: input instanceof URL
					? input.toString()
					: input.url,
		)
		if (url.pathname.endsWith('/openapi.json')) {
			const endpoint = url.searchParams.get('endpoint_id') ?? ''
			const doc = docs[endpoint]
			if (!doc) return new Response('not found', { status: 404 })
			return Response.json(doc)
		}
		if (url.pathname.endsWith('/models/pricing')) {
			const endpoint = url.searchParams.get('endpoint_id') ?? ''
			if (endpoint === 'fal-ai/recraft/vectorize') {
				return Response.json({
					prices: [
						{
							endpoint_id: endpoint,
							unit_price: 0.01,
							unit: 'image',
							currency: 'USD',
						},
					],
				})
			}
			return Response.json({ prices: [] })
		}
		if (url.pathname.endsWith('/models')) {
			return Response.json({
				models: [
					{
						endpoint_id: 'fal-ai/recraft/vectorize',
						metadata: {
							display_name: 'Recraft Vectorize',
							category: 'image-to-image',
						},
					},
				],
			})
		}
		return new Response('unexpected', { status: 500 })
	}

	test('renders one or multiple fal:<endpoint> models via describe with live price', async () => {
		const output = await peekModels(
			[
				'fal:fal-ai/recraft/vectorize',
				'fal:openrouter/router/openai/v1/chat/completions',
			],
			{ apiKey: 'test-key', fetch: mockFetch },
		)
		expect(output).toContain(
			'// fal:fal-ai/recraft/vectorize · image-to-image · $0.01 / image',
		)
		expect(output).toContain(
			'generate("fal:fal-ai/recraft/vectorize", params: Params, { take? }): Promise<Job<Response>>',
		)
		expect(output).toContain('image_url: File | string')
		expect(output).toContain('image: File')
		expect(output).toContain(
			'type Response = unknown // Response schema not published by provider',
		)
	})

	test('suggests similar fal ids when an endpoint is not found', async () => {
		await expect(
			peekModels(['fal:fal-ai/recraft/vectrize'], {
				apiKey: 'test-key',
				fetch: mockFetch,
			}),
		).rejects.toThrow(/Model not found: fal:fal-ai\/recraft\/vectrize/u)
		try {
			await peekModels(['fal:fal-ai/recraft/vectrize'], {
				apiKey: 'test-key',
				fetch: mockFetch,
			})
		} catch (error) {
			const detail = error as {
				body?: { hint?: string; did_you_mean?: string[] }
			}
			expect(detail.body?.did_you_mean).toContain(
				'fal:fal-ai/recraft/vectorize',
			)
			expect(detail.body?.hint).toContain('fal:fal-ai/recraft/vectorize')
		}
	})
})
