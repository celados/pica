// Built CLI end-to-end tests for R2 second-copy mirroring, catch-up, restore
// before BYTES_LOST, and file.sign skipping vendor uploads.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FakeFal } from './fake-fal.ts'
import { FakeS3 } from './fake-s3.ts'
import { fromFile } from './from-file.ts'

const BIN = join(import.meta.dir, '..', 'dist', 'pica')
const PRELOAD = join(import.meta.dir, 'fal-preload.ts')

const FAL_SECRET = 'fal-r2-test-secret'
const R2_AK = 'r2-test-access-key'
const R2_SK = 'r2-test-secret-key'

const TWO_STEPS = `
const still = await generate('fal:acme/draw', { prompt: 'a red boat' })
const edit = await generate('fal:acme/edit', {
	prompt: 'at sunset',
	image_url: still.result.images[0],
})
edit
`

describe('R2 second copy and signed URLs', () => {
	let fal: FakeFal
	let s3: FakeS3
	let dir: string

	beforeEach(() => {
		fal = new FakeFal()
		s3 = new FakeS3({
			bucket: 'pica-media',
			accessKeyId: R2_AK,
			secretAccessKey: R2_SK,
		})
		fal.s3 = s3
		dir = mkdtempSync(join(tmpdir(), 'pica-r2-'))
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal, r2 } from '@celados/pica/config'
export default definePica({
	providers: [fal({ apiKey: 'env:FAL_KEY' })],
	storage: r2({
		accountId: 'acct99',
		bucket: 'pica-media',
		accessKeyId: 'env:R2_ACCESS_KEY_ID',
		secretAccessKey: 'env:R2_SECRET_ACCESS_KEY',
		prefix: 'runs',
	}),
})`,
		)
	})

	afterEach(() => {
		fal.stop()
		rmSync(dir, { recursive: true, force: true })
	})

	async function pica(...args: string[]) {
		const proc = Bun.spawn(
			[process.execPath, '--preload', PRELOAD, BIN, ...args],
			{
				cwd: dir,
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				env: {
					...process.env,
					PICA_HOME: join(dir, 'home'),
					XDG_CACHE_HOME: join(dir, 'cache'),
					PICA_TEST_FAL: fal.url,
					PICA_WAIT_SECONDS: '15',
					FAL_KEY: FAL_SECRET,
					R2_ACCESS_KEY_ID: R2_AK,
					R2_SECRET_ACCESS_KEY: R2_SK,
				},
			},
		)
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		])
		const text = stdout + stderr
		for (const secret of [FAL_SECRET, R2_AK, R2_SK]) {
			expect(text).not.toContain(secret)
		}
		return { stdout, stderr, text, code }
	}

	test('mirrors results to R2 and signs input files so fal skips uploading', async () => {
		writeFileSync(join(dir, 'script.js'), TWO_STEPS)
		const run = await pica('run', ...fromFile('script.js'))
		expect(run.code).toBe(0)
		expect(fal.sent).toHaveLength(2)
		// Step 1's output was mirrored to R2, so step 2 signed it directly without uploading to fal.
		expect(fal.uploads).toBe(0)
		const imageUrl = String(fal.sent[1]?.input.image_url ?? '')
		expect(imageUrl).toStartWith(
			'https://acct99.r2.cloudflarestorage.com/pica-media/runs/',
		)
		expect(imageUrl).toContain('X-Amz-Signature=')
		// Fetching the signed URL from FakeS3 returns the real image bytes.
		const signedRes = await s3.fetch(imageUrl)
		expect(signedRes.status).toBe(200)
		expect(signedRes.headers.get('content-type')).toBe('image/png')
		expect(s3.objects.size).toBeGreaterThanOrEqual(1)
	})

	test('R2 being down never fails or re-pays a result, and a later run catches it up', async () => {
		s3.down = true
		writeFileSync(
			join(dir, 'one.js'),
			`await generate('fal:acme/draw', { prompt: 'cloud boat' })`,
		)
		const first = await pica('run', ...fromFile('one.js'))
		expect(first.code).toBe(0)
		expect(first.text).toContain('not copied to storage yet')
		expect(fal.sent).toHaveLength(1)
		expect(s3.objects.size).toBe(0)
		expect((await pica('job.wait')).text).toContain('notCopied')

		// R2 comes back up; `pica job.wait` catches up uncopied files without calling fal again.
		s3.down = false
		const wait = await pica('job.wait')
		expect(wait.code).toBe(0)
		expect(fal.sent).toHaveLength(1)
		expect(s3.objects.size).toBe(1)
	})

	test('a storage that hangs keeps no finished result waiting', async () => {
		s3.hung = true
		writeFileSync(join(dir, 'script.js'), TWO_STEPS)
		const started = Date.now()
		const run = await pica('run', ...fromFile('script.js'))
		expect(run.code).toBe(0)
		// Both steps together wait once, well under the 15 s of the run.
		expect(Date.now() - started).toBeLessThan(10_000)
		expect(run.text).toContain('not copied to storage yet')
		expect(fal.sent).toHaveLength(2)
		// Nor is a wait for one job told that all is done.
		const id = /job_[0-9a-z]{26}/u.exec(run.text)![0]
		expect((await pica('job.wait', '--jobs', id)).text).toContain('notCopied')
	}, 30_000)

	test('restores locally missing bytes from R2 before BYTES_LOST, and never calls R2 down BYTES_LOST', async () => {
		writeFileSync(
			join(dir, 'one.js'),
			`await generate('fal:acme/draw', { prompt: 'durable boat' })`,
		)
		expect((await pica('run', ...fromFile('one.js'))).code).toBe(0)
		expect(fal.sent).toHaveLength(1)
		expect(s3.objects.size).toBe(1)

		// Delete local files AND expire fal's CDN URL.
		rmSync(join(dir, 'home', 'files'), { recursive: true, force: true })
		fal.filesGone = true

		// While R2 is temporarily down, it must NOT say BYTES_LOST (could cause double pay via retry).
		s3.down = true
		const unreachable = await pica('run', ...fromFile('one.js'))
		expect(unreachable.code).toBe(1)
		expect(unreachable.text).toContain('PROVIDER_UNREACHABLE')
		expect(unreachable.text).not.toContain('BYTES_LOST')
		expect(fal.sent).toHaveLength(1)

		// When R2 returns, the bytes are brought back locally without paying again.
		s3.down = false
		const restored = await pica('run', ...fromFile('one.js'))
		expect(restored.code).toBe(0)
		expect(fal.sent).toHaveLength(1)
		expect(s3.gets.length).toBeGreaterThanOrEqual(1)

		// Only when local, R2, and fal all lose the bytes does BYTES_LOST occur.
		rmSync(join(dir, 'home', 'files'), { recursive: true, force: true })
		s3.objects.clear()
		const lost = await pica('run', ...fromFile('one.js'))
		expect(lost.code).toBe(1)
		expect(lost.text).toContain('BYTES_LOST')
		expect(fal.sent).toHaveLength(1)
	}, 20_000)

	test('falls back to vendor upload when R2 is down during step 2 input signing', async () => {
		writeFileSync(
			join(dir, 'step1.js'),
			`await generate('fal:acme/draw', { prompt: 'fallback boat' })`,
		)
		expect((await pica('run', ...fromFile('step1.js'))).code).toBe(0)
		expect(s3.objects.size).toBe(1)

		// Take R2 down before step 2: file.sign cannot verify the copy, so fal uploads from local disk instead.
		s3.down = true
		writeFileSync(
			join(dir, 'step2.js'),
			`const still = await generate('fal:acme/draw', { prompt: 'fallback boat' })
await generate('fal:acme/edit', { prompt: 'rainy', image_url: still.result.images[0] })`,
		)
		const run = await pica('run', ...fromFile('step2.js'))
		expect(run.code).toBe(0)
		expect(fal.sent).toHaveLength(2)
		expect(fal.uploads).toBe(1)
	})
})
