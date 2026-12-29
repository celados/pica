import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LocalFiles } from '../src/files/local.ts'

const root = mkdtempSync(join(tmpdir(), 'pica-files-'))
afterAll(() => rmSync(root, { recursive: true }))

const { signal } = new AbortController()
const files = new LocalFiles(root)
const bytes = readFileSync(join(import.meta.dir, 'pixel.png'))
const sha256 = createHash('sha256').update(bytes).digest('hex')
const body = () => new Blob([bytes]).stream()
const leftovers = () => readdirSync(join(root, 'tmp'))

describe('files on this machine', () => {
	test('bytes that are not what they claim are never visible', async () => {
		const meta = { contentType: 'image/png', size: bytes.length }
		await expect(
			files.put(sha256, new Blob(['other']).stream(), meta, signal),
		).rejects.toThrow('are not')
		expect(await files.has(sha256)).toBe(false)
		expect(leftovers()).toEqual([])
	})

	test('a download that breaks leaves nothing', async () => {
		const broken = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes.subarray(0, 10))
				controller.error(new Error('reset'))
			},
		})
		await expect(files.ingest(broken, {}, signal)).rejects.toThrow('reset')
		expect(leftovers()).toEqual([])
	})

	test('a file is named by its hash, opens as what it is, and is stored once', async () => {
		const both = await Promise.all([
			files.ingest(body(), { url: 'https://x.example/a.png?sig=1' }, signal),
			files.ingest(body(), { contentType: 'image/png; q=1' }, signal),
		])
		for (const facts of both)
			expect(facts).toEqual({
				sha256,
				contentType: 'image/png',
				size: bytes.length,
				width: 1,
				height: 1,
			})
		const path = files.pathOf(sha256)
		expect(path).toEndWith(`/${sha256.slice(0, 2)}/${sha256}.png`)
		expect(readFileSync(path!).equals(bytes)).toBe(true)
		expect(readdirSync(join(root, sha256.slice(0, 2)))).toHaveLength(1)
		expect(leftovers()).toEqual([])
	})
})
