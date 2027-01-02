import type { Storage } from '@celados/pica-core/storage'

import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LocalFiles } from '../src/files/local.ts'
import { R2Storage } from '../src/files/r2.ts'
import { FakeS3 } from './fake-s3.ts'

const bytes = readFileSync(join(import.meta.dir, 'pixel.png'))
const sha256 = createHash('sha256').update(bytes).digest('hex')
const otherBytes = new TextEncoder().encode('some other content')
const otherSha = createHash('sha256').update(otherBytes).digest('hex')
const absentSha = '0'.repeat(64)

const streamOf = (data: Uint8Array) =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(data.subarray(0, Math.ceil(data.byteLength / 2)))
			controller.enqueue(data.subarray(Math.ceil(data.byteLength / 2)))
			controller.close()
		},
	})

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
	const chunks: Uint8Array[] = []
	for await (const chunk of stream) chunks.push(chunk)
	return Buffer.concat(chunks)
}

type StorageHarness = {
	storage: Storage
	leftovers(): number
	cleanup(): void
}

/**
 * One storage contract suite shared by both LocalFiles and R2Storage
 * (backed by an in-process S3 fake with zero network).
 */
function storageContract(name: string, create: () => StorageHarness) {
	describe(`storage contract: ${name}`, () => {
		test('puts and reads back the exact same bytes', async () => {
			const h = create()
			try {
				const { signal } = new AbortController()
				const meta = { contentType: 'image/png', size: bytes.length }
				await h.storage.put(sha256, streamOf(bytes), meta, signal)
				expect(await h.storage.has(sha256)).toBe(true)
				const stream = await h.storage.get(sha256, signal)
				expect(stream).not.toBeNull()
				expect((await readAll(stream!)).equals(bytes)).toBe(true)
				expect(h.leftovers()).toBe(0)
			} finally {
				h.cleanup()
			}
		})

		test('refuses bytes whose hash or size does not match and leaves nothing', async () => {
			const h = create()
			try {
				const { signal } = new AbortController()
				const meta = { contentType: 'image/png', size: bytes.length }
				await expect(
					h.storage.put(sha256, streamOf(otherBytes), meta, signal),
				).rejects.toThrow('are not')
				expect(await h.storage.has(sha256)).toBe(false)
				expect(await h.storage.get(sha256, signal)).toBeNull()

				const wrongSize = { contentType: 'image/png', size: bytes.length + 1 }
				await expect(
					h.storage.put(sha256, streamOf(bytes), wrongSize, signal),
				).rejects.toThrow('are not')
				expect(await h.storage.has(sha256)).toBe(false)
				expect(h.leftovers()).toBe(0)
			} finally {
				h.cleanup()
			}
		})

		test('put twice (sequential and concurrent) is a no-op with intact bytes', async () => {
			const h = create()
			try {
				const { signal } = new AbortController()
				const meta = { contentType: 'image/png', size: bytes.length }
				await Promise.all([
					h.storage.put(sha256, streamOf(bytes), meta, signal),
					h.storage.put(sha256, streamOf(bytes), meta, signal),
				])
				await h.storage.put(sha256, streamOf(bytes), meta, signal)
				expect(await h.storage.has(sha256)).toBe(true)
				const stream = await h.storage.get(sha256, signal)
				expect((await readAll(stream!)).equals(bytes)).toBe(true)
				expect(h.leftovers()).toBe(0)
			} finally {
				h.cleanup()
			}
		})

		test('absent hash returns false from has and null from get', async () => {
			const h = create()
			try {
				const { signal } = new AbortController()
				expect(await h.storage.has(absentSha)).toBe(false)
				expect(await h.storage.get(absentSha, signal)).toBeNull()
			} finally {
				h.cleanup()
			}
		})

		test('abort before or during put leaves nothing visible', async () => {
			const h = create()
			try {
				const meta = { contentType: 'image/png', size: bytes.length }

				// Pre-aborted signal
				const pre = new AbortController()
				pre.abort(new Error('stopped early'))
				await expect(
					h.storage.put(sha256, streamOf(bytes), meta, pre.signal),
				).rejects.toThrow()
				expect(await h.storage.has(sha256)).toBe(false)
				expect(h.leftovers()).toBe(0)

				// Mid-stream abort
				const mid = new AbortController()
				const slow = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(bytes.subarray(0, 10))
						queueMicrotask(() => mid.abort(new Error('cut mid-stream')))
					},
				})
				await expect(
					h.storage.put(
						otherSha,
						slow,
						{
							contentType: 'text/plain',
							size: otherBytes.length,
						},
						mid.signal,
					),
				).rejects.toThrow()
				expect(await h.storage.has(otherSha)).toBe(false)
				expect(
					await h.storage.get(otherSha, new AbortController().signal),
				).toBeNull()
				expect(h.leftovers()).toBe(0)
			} finally {
				h.cleanup()
			}
		})
	})
}

storageContract('LocalFiles', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pica-contract-local-'))
	const local = new LocalFiles(dir)
	return {
		storage: local,
		leftovers: () => readdirSync(join(dir, 'tmp')).length,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	}
})

storageContract('R2Storage (in-process FakeS3)', () => {
	const s3 = new FakeS3({
		bucket: 'pica-bucket',
		accessKeyId: 'test-ak',
		secretAccessKey: 'test-sk',
	})
	const r2 = new R2Storage({
		accountId: 'acct123',
		bucket: 'pica-bucket',
		prefix: 'pica',
		credentials: { accessKeyId: 'test-ak', secretAccessKey: 'test-sk' },
		fetch: s3.fetch,
	})
	return {
		storage: r2,
		leftovers: () => 0,
		cleanup: () => s3.objects.clear(),
	}
})

describe('files on this machine', () => {
	const root = mkdtempSync(join(tmpdir(), 'pica-files-'))
	afterAll(() => rmSync(root, { recursive: true, force: true }))

	const { signal } = new AbortController()
	const files = new LocalFiles(root)
	const body = () => new Blob([bytes]).stream()
	const leftovers = () => readdirSync(join(root, 'tmp'))

	test('an empty file is no file, whatever it is called', async () => {
		await Promise.all(
			['image/svg+xml', 'model/obj', 'video/mp4'].map(async (contentType) =>
				expect(
					files.ingest(streamOf(new Uint8Array()), { contentType }, signal),
				).rejects.toThrow('empty'),
			),
		)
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

describe('R2Storage details', () => {
	test('an object of another size is broken, and is written again', async () => {
		const keys = { accessKeyId: 'id', secretAccessKey: 'secret' }
		const s3 = new FakeS3({ bucket: 'assets', ...keys })
		const r2 = new R2Storage({
			accountId: 'acct42',
			bucket: 'assets',
			credentials: keys,
			fetch: s3.fetch,
		})
		const { signal } = new AbortController()
		const meta = { contentType: 'image/png', size: bytes.length }
		await r2.put(sha256, streamOf(bytes), meta, signal)
		const [stored] = s3.objects.values()
		stored!.bytes = bytes.slice(0, 1)
		await r2.put(sha256, streamOf(bytes), meta, signal)
		const back = await r2.get(sha256, signal)
		expect(await new Response(back).bytes()).toEqual(bytes)
	})

	test('formats id, signs readable SigV4 URLs, and verifies probe check without leaking secrets', async () => {
		const secretKey = 'super-secret-r2-key'
		const accessKey = 'super-secret-r2-id'
		const s3 = new FakeS3({
			bucket: 'assets',
			accessKeyId: accessKey,
			secretAccessKey: secretKey,
		})
		const r2 = new R2Storage({
			accountId: 'acct42',
			bucket: 'assets',
			prefix: '/media/',
			credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
			fetch: s3.fetch,
		})
		expect(r2.id).toBe('r2:acct42/assets/media')
		const noPrefix = new R2Storage({
			accountId: 'acct42',
			bucket: 'assets',
			credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
			fetch: s3.fetch,
		})
		expect(noPrefix.id).toBe('r2:acct42/assets')

		const { signal } = new AbortController()
		await r2.put(
			sha256,
			streamOf(bytes),
			{ contentType: 'image/png', size: bytes.length },
			signal,
		)
		expect(r2.url.kind).toBe('signed')
		if (r2.url.kind === 'signed') {
			const signedUrl = await r2.url.sign(sha256, 3600)
			expect(signedUrl).toContain(
				'https://acct42.r2.cloudflarestorage.com/assets/media/',
			)
			expect(signedUrl).toContain('X-Amz-Signature=')
			const res = await s3.fetch(signedUrl)
			expect(res.status).toBe(200)
			expect(res.headers.get('content-type')).toBe('image/png')
			expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true)
		}

		// Probe writes, reads back, and deletes its own object.
		await r2.check(signal)
		expect(s3.deletes.some((key) => key.startsWith('media/.pica-check-'))).toBe(
			true,
		)
		expect([...s3.objects.keys()]).toEqual([
			`media/${sha256.slice(0, 2)}/${sha256}`,
		])

		// Aborting during PUT commit leaves nothing in S3.
		const midAbort = new AbortController()
		const slowS3 = new FakeS3({
			bucket: 'assets',
			accessKeyId: accessKey,
			secretAccessKey: secretKey,
			onBeforePutCommit: async () => {
				midAbort.abort(new Error('aborted during PUT'))
			},
		})
		const slowR2 = new R2Storage({
			accountId: 'acct42',
			bucket: 'assets',
			credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
			fetch: slowS3.fetch,
		})
		await expect(
			slowR2.put(
				sha256,
				streamOf(bytes),
				{ contentType: 'image/png', size: bytes.length },
				midAbort.signal,
			),
		).rejects.toThrow()
		expect(slowS3.objects.size).toBe(0)

		// Wrong credentials fail cleanly without leaking the secret.
		const badR2 = new R2Storage({
			accountId: 'acct42',
			bucket: 'assets',
			credentials: {
				accessKeyId: 'wrong-ak-value',
				secretAccessKey: 'wrong-sk-value',
			},
			fetch: s3.fetch,
		})
		let errorText = ''
		try {
			await badR2.check(signal)
		} catch (error) {
			errorText = String(error)
		}
		expect(errorText).toContain('HTTP 403')
		expect(errorText).not.toContain('wrong-ak-value')
		expect(errorText).not.toContain('wrong-sk-value')
	})
})

test('a type that says nothing gives way to the URL, whichever way it is spelled', async () => {
	const root = mkdtempSync(join(tmpdir(), 'pica-types-'))
	try {
		const files = new LocalFiles(root)
		const typed = async (contentType: string | undefined, url: string) =>
			await files.ingest(
				// Nothing in them says what they are.
				streamOf(new Uint8Array([0, 1, 2, 3])),
				{ url, ...(contentType ? { contentType } : {}) },
				AbortSignal.timeout(5000),
			)
		const unnamed = [
			undefined,
			'application/octet-stream',
			'binary/octet-stream',
			'Binary/Octet-Stream; charset=binary',
		]
		for (const said of unnamed) {
			const image = await typed(said, 'https://cdn.example/a/pixel.png?sig=1')
			expect(image.contentType).toBe('image/png')
			expect(
				(await typed(said, 'https://cdn.example/a/cube.glb')).contentType,
			).toBe('model/gltf-binary')
			expect((await typed(said, 'https://cdn.example/a')).contentType).toBe(
				'application/octet-stream',
			)
		}
		expect(
			(await typed('image/webp', 'https://cdn.example/a.png')).contentType,
		).toBe('image/webp')
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
