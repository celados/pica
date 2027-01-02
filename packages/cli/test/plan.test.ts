// End-to-end tests for `pica plan` against the built CLI and fake fal.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Ledger } from '../src/ledger/ledger.ts'
import { FakeFal } from './fake-fal.ts'
import { fromFile } from './from-file.ts'

const BIN = join(import.meta.dir, '..', 'dist', 'pica')
const PRELOAD = join(import.meta.dir, 'fal-preload.ts')
const PIXEL = join(import.meta.dir, 'pixel.png')
const KEY = 'key-that-must-not-be-shown'

let fal: FakeFal
let dir: string

beforeEach(() => {
	fal = new FakeFal()
	dir = mkdtempSync(join(tmpdir(), 'pica-plan-'))
})

afterEach(() => {
	fal.stop()
	rmSync(dir, { recursive: true, force: true })
})

function start(
	args: string[],
	options: { stdin?: string; wait?: number; key?: string | null } = {},
) {
	const env: Record<string, string | undefined> = {
		...process.env,
		PICA_HOME: join(dir, 'home'),
		XDG_CACHE_HOME: join(dir, 'cache'),
		PICA_TEST_FAL: fal.url,
		PICA_WAIT_SECONDS: String(options.wait ?? 20),
	}
	if (options.key === null) delete env.FAL_KEY
	else env.FAL_KEY = options.key ?? KEY
	const proc = Bun.spawn(
		[process.execPath, '--preload', PRELOAD, BIN, ...args],
		{
			cwd: dir,
			stdin: new Blob([options.stdin ?? '']),
			stdout: 'pipe',
			stderr: 'pipe',
			env,
		},
	)
	const done = (async () => {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		])
		expect(stdout + stderr).not.toContain(KEY)
		return { stdout, stderr, text: stdout + stderr, code }
	})()
	return { proc, done }
}

const pica = async (...args: string[]) => await start(args).done

function snapshotLedger() {
	const path = join(dir, 'home', 'ledger.db')
	if (!existsSync(path)) return null
	const ledger = new Ledger(path, { readOnly: true })
	return ledger.tables()
}

async function planScript(code: string) {
	writeFileSync(join(dir, 'script.js'), code)
	return await pica('plan', ...fromFile('script.js'))
}

async function runScript(code: string) {
	writeFileSync(join(dir, 'script.js'), code)
	return await pica('run', ...fromFile('script.js'))
}

describe('pica plan', () => {
	test('image -> video through a placeholder sends nothing, uploads nothing, and leaves ledger and disk untouched', async () => {
		const code = `
const still = await generate('fal:acme/draw-exact', { prompt: 'a boat', num_images: 1 })
const clip = await generate('fal:acme/video', {
	prompt: 'the boat sails',
	image_url: still.result.images[0],
})
await clip.pull('./out')
await clip.result.video.pull('./out/boat.mp4')
clip
`
		const planned = await planScript(code)
		expect(planned.code).toBe(0)
		expect(planned.stdout).toContain('fal:acme/draw-exact')
		expect(planned.stdout).toContain('known')
		expect(planned.stdout).toContain('$0.01 (exact)')
		expect(planned.stdout).toContain('fal:acme/video')
		expect(planned.stdout).toContain('estimated')
		expect(planned.stdout).toContain('$0.05 (exact)')
		expect(planned.stdout).toContain('Total: $0.06 new (1 known, 1 estimated)')
		expect(planned.stdout).toContain('fits perRunUsd ($0.06 / $5.00)')
		expect(planned.stdout).toContain('fits perDayUsd ($0.06 / $20.00 left')
		expect(fal.sent).toHaveLength(0)
		expect(fal.uploads).toBe(0)
		expect(existsSync(join(dir, 'out'))).toBe(false)
		expect(existsSync(join(dir, 'home', 'ledger.db'))).toBe(false)
	})

	test('supports --code - via stdin and local input files without modifying the ledger', async () => {
		copyFileSync(PIXEL, join(dir, 'input.png'))
		const code = `await generate('fal:acme/edit', { prompt: 'night', image_url: file('./input.png') })`
		const planned = await start(['plan', '--code', '-'], { stdin: code }).done
		expect(planned.code).toBe(0)
		expect(planned.stdout).toContain('fal:acme/edit')
		expect(planned.stdout).toContain('known')
		expect(planned.stdout).toContain('$0.01 (estimate)')
		expect(fal.sent).toHaveLength(0)
		expect(fal.uploads).toBe(0)
		expect(existsSync(join(dir, 'home', 'ledger.db'))).toBe(false)
	})

	test('hits then new ones: reuses done jobs and quotes new downstream steps as known', async () => {
		const step1 = `await generate('fal:acme/draw-exact', { prompt: 'a boat', num_images: 1 })`
		expect((await runScript(step1)).code).toBe(0)
		expect(fal.sent).toHaveLength(1)
		const before = snapshotLedger()

		const twoSteps = `
const still = await generate('fal:acme/draw-exact', { prompt: 'a boat', num_images: 1 })
const clip = await generate('fal:acme/video', {
	prompt: 'the boat sails',
	image_url: still.result.images[0],
})
clip
`
		const planned = await planScript(twoSteps)
		expect(planned.code).toBe(0)
		expect(planned.stdout).toMatch(
			/job_[0-9a-z]{26}\s+fal:acme\/draw-exact\s+hit\s+\$0 \(reused\)/u,
		)
		expect(planned.stdout).toMatch(
			/job_[0-9a-z]{26}\s+fal:acme\/video\s+known\s+\$0\.05 \(exact\)/u,
		)
		expect(planned.stdout).toContain('Total: $0.05 new (1 known, 1 hit, exact)')
		expect(fal.sent).toHaveLength(1)
		expect(fal.uploads).toBe(0)
		expect(snapshotLedger()).toEqual(before)
	})

	test('reports a running job without following it, and marks downstream as estimated', async () => {
		fal.working = true
		writeFileSync(
			join(dir, 'step1.js'),
			`await generate('fal:acme/draw-exact', { prompt: 'slow boat', num_images: 1 })`,
		)
		const pending = await start(['run', ...fromFile('step1.js')], { wait: 1 })
			.done
		expect(pending.code).toBe(1)
		expect(pending.text).toContain('PENDING')
		const sentBefore = fal.sent.length
		const before = snapshotLedger()

		const planned = await planScript(`
const still = await generate('fal:acme/draw-exact', { prompt: 'slow boat', num_images: 1 })
await generate('fal:acme/video', { prompt: 'drifts', image_url: still.result.images[0] })
`)
		expect(planned.code).toBe(0)
		expect(planned.stdout).toMatch(
			/job_[0-9a-z]{26}\s+fal:acme\/draw-exact\s+running\s+\$0 \(paid already\)/u,
		)
		expect(planned.stdout).toMatch(
			/\(pending\)\s+fal:acme\/video\s+estimated\s+\$0\.05 \(exact\)/u,
		)
		expect(planned.stdout).toContain(
			'Total: $0.05 new (1 estimated, 1 running)',
		)
		expect(fal.sent).toHaveLength(sentBefore)
		expect(snapshotLedger()).toEqual(before)
	})

	test('stops cleanly (exit 0) on reading a non-file field, even inside try/catch', async () => {
		const planned = await planScript(`
const still = await generate('fal:acme/draw-exact', { prompt: 'a boat', num_images: 1 })
let desc = ''
try { desc = still.result.description } catch { desc = 'fallback' }
await generate('fal:acme/draw-exact', { prompt: desc, num_images: 1 })
`)
		expect(planned.code).toBe(0)
		expect(planned.stdout).toContain('fal:acme/draw-exact')
		expect(planned.stdout).toContain(
			'Stopped early: script read result.description',
		)
		// Fallback after the caught read must never be planned.
		expect(planned.stdout.match(/fal:acme\/draw-exact/gu)).toHaveLength(2) // 1 step line + 1 stopped-early line
		expect(fal.sent).toHaveLength(0)
	})

	test('stops cleanly (exit 0) on reading an unknown array length, a file metric, or an opaque response', async () => {
		const unknownLen = await planScript(`
const layers = await generate('fal:acme/layers', { prompt: 'split', max_images: 4 })
for (const img of layers.result.images) {
	await generate('fal:acme/edit', { prompt: 'x', image_url: img })
}
`)
		expect(unknownLen.code).toBe(0)
		expect(unknownLen.stdout).toContain(
			'Stopped early: script read result.images.length',
		)
		expect(unknownLen.stdout).not.toContain('fal:acme/edit')

		const fileMetric = await planScript(`
const still = await generate('fal:acme/draw-exact', { prompt: 'a boat', num_images: 1 })
const w = still.result.images[0].width
await generate('fal:acme/draw-exact', { prompt: 'w=' + w })
`)
		expect(fileMetric.code).toBe(0)
		expect(fileMetric.stdout).toContain(
			'Stopped early: script read result.images[0].width',
		)

		const opaque = await planScript(`
const res = await generate('fal:acme/opaque', { prompt: 'hi' })
res.result.choices
`)
		expect(opaque.code).toBe(0)
		expect(opaque.stdout).toContain(
			'Stopped early: script read result of step 1 (fal:acme/opaque',
		)
		expect(fal.sent).toHaveLength(0)
	})

	test('Promise.all marks concurrent independent calls as known in order and expands known-count arrays', async () => {
		const planned = await planScript(`
const [a, b] = await Promise.all([
	generate('fal:acme/draw-exact', { prompt: 'one', num_images: 2 }),
	generate('fal:acme/draw-exact', { prompt: 'two', num_images: 1 }),
])
await Promise.all(
	a.result.images.map((img, i) => generate('fal:acme/video', { prompt: 'clip ' + i, image_url: img })),
)
`)
		expect(planned.code).toBe(0)
		const lines = planned.stdout.trim().split('\n')
		expect(lines[0]).toContain('fal:acme/draw-exact')
		expect(lines[0]).toContain('known')
		expect(lines[0]).toContain('$0.02 (exact)')
		expect(lines[1]).toContain('fal:acme/draw-exact')
		expect(lines[1]).toContain('known')
		expect(lines[1]).toContain('$0.01 (exact)')
		expect(lines[2]).toContain('fal:acme/video')
		expect(lines[2]).toContain('estimated')
		expect(lines[3]).toContain('fal:acme/video')
		expect(lines[3]).toContain('estimated')
		expect(planned.stdout).toContain('Total: $0.13 new (2 known, 2 estimated)')
		expect(fal.sent).toHaveLength(0)
	})

	test('a failed job in the ledger throws catchable JOB_FAILED just like run', async () => {
		// Seed a settled `failed: rejected` attempt in the ledger.
		expect(
			(
				await runScript(
					`await generate('fal:acme/draw', { prompt: 'refuse me' })`,
				)
			).code,
		).toBe(1)
		const before = snapshotLedger()

		const caught = await planScript(`
let out
try { out = await generate('fal:acme/draw', { prompt: 'refuse me' }) }
catch (error) {
	if (error.code !== 'JOB_FAILED') throw error
	out = await generate('fal:acme/draw-exact', { prompt: 'fine', num_images: 1 })
}
out
`)
		expect(caught.code).toBe(0)
		expect(caught.stdout).toContain('failed')
		expect(caught.stdout).toContain('fal:acme/draw-exact')
		expect(caught.stdout).toContain('known')
		expect(caught.stdout).toContain('Total: $0.01 new (1 known, exact)')
		expect(fal.sent).toHaveLength(0)
		expect(snapshotLedger()).toEqual(before)

		const uncaught = await planScript(
			`await generate('fal:acme/draw', { prompt: 'refuse me' })`,
		)
		expect(uncaught.code).toBe(1)
		expect(uncaught.text).toContain('JOB_FAILED')
	})

	test('reports over-budget against both perRunUsd and remaining perDayUsd', async () => {
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal } from '@celados/pica/config'
export default definePica({
	providers: [fal({ apiKey: 'env:FAL_KEY' })],
	budget: { perRunUsd: 0.015, perDayUsd: 0.025 },
})`,
		)
		// Spend $0.01 today so $0.015 is left of perDayUsd.
		expect(
			(
				await runScript(
					`await generate('fal:acme/draw-exact', { prompt: 'spent', num_images: 1 })`,
				)
			).code,
		).toBe(0)
		const before = snapshotLedger()

		const planned = await planScript(`
await Promise.all([
	generate('fal:acme/draw-exact', { prompt: 'a', num_images: 1 }),
	generate('fal:acme/draw-exact', { prompt: 'b', num_images: 1 }),
])
`)
		expect(planned.code).toBe(0)
		expect(planned.stdout).toContain('EXCEEDS perRunUsd ($0.02 > $0.015)')
		expect(planned.stdout).toContain(
			'EXCEEDS perDayUsd ($0.02 > $0.015 left of $0.025; $0.01 spent today)',
		)
		expect(fal.sent).toHaveLength(1)
		expect(snapshotLedger()).toEqual(before)
	})

	test('explains why there is no price and checks budget.allowUnpriced, plus upstream-dependent pricing', async () => {
		const blocked = await planScript(`
await Promise.all([
	generate('fal:acme/unpriced', { prompt: 'a' }),
	generate('fal:acme/noprice', { prompt: 'b' }),
	generate('fal:acme/sized', { prompt: 'c', image_size: 'auto' }),
])
`)
		expect(blocked.code).toBe(0)
		expect(blocked.stdout).toContain('billed by units ($0.05 / units)')
		expect(blocked.stdout).toContain('provider published no price')
		expect(blocked.stdout).toContain('state image_size as { width, height }')
		expect(blocked.stdout).toContain('blocked (not in budget.allowUnpriced)')
		expect(blocked.stdout).toContain(
			'Unpriced: blocked for fal:acme/unpriced, fal:acme/noprice, fal:acme/sized',
		)
		expect(blocked.stdout).not.toContain('fits perRunUsd')
		expect(blocked.stdout).not.toContain('fits perDayUsd')
		expect(blocked.stdout).toContain('unverified against perRunUsd')

		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal } from '@celados/pica/config'
export default definePica({
	providers: [fal({ apiKey: 'env:FAL_KEY' })],
	budget: { allowUnpriced: ['fal:acme/unpriced'] },
})`,
		)
		const allowed = await planScript(
			`await generate('fal:acme/unpriced', { prompt: 'a' })`,
		)
		expect(allowed.code).toBe(0)
		expect(allowed.stdout).toContain('allowed by budget.allowUnpriced')
		expect(allowed.stdout).not.toContain('Unpriced: blocked')

		// Downstream video edit whose pricing depends on upstream video duration.
		const upstreamDep = await planScript(`
const still = await generate('fal:acme/draw-exact', { prompt: 'boat', num_images: 1 })
const clip = await generate('fal:acme/video', { prompt: 'sail', image_url: still.result.images[0] })
await generate('fal:alibaba/happy-wan/edit-video', { prompt: 'sunset', video_url: clip.result.video })
`)
		expect(upstreamDep.code).toBe(0)
		expect(upstreamDep.stdout).toContain('fal:alibaba/happy-wan/edit-video')
		expect(upstreamDep.stdout).toContain('depends on upstream')
		expect(fal.sent).toHaveLength(0)
	})

	test('a key that is missing or refused is named, not worked around with allowUnpriced', async () => {
		writeFileSync(
			join(dir, 'script.js'),
			`await generate('fal:acme/draw-exact', { prompt: 'a' })`,
		)
		const plan = ['plan', ...fromFile('script.js')]
		fal.invalidKeys.add('refused-key')
		const [missing, refused] = [
			await start(plan, { key: null }).done,
			await start(plan, { key: 'refused-key' }).done,
		]
		expect(missing.stdout).toContain('The key at env:FAL_KEY cannot be read.')
		expect(refused.stdout).toContain('fal refused the key')
		for (const each of [missing, refused]) {
			expect(each.code).toBe(0)
			expect(each.stdout).toContain('Price not read: fal:acme/draw-exact.')
			expect(each.stdout).not.toContain('allowUnpriced')
		}
		expect(fal.sent).toHaveLength(0)
	})

	test('plan then run costs exactly what plan quoted for known + exact', async () => {
		const code = `
const [a, b] = await Promise.all([
	generate('fal:acme/draw-exact', { prompt: 'one', num_images: 2 }),
	generate('fal:acme/draw-exact', { prompt: 'two', num_images: 3 }),
])
{ a: a.id, b: b.id }
`
		const planned = await planScript(code)
		expect(planned.code).toBe(0)
		expect(planned.stdout).toContain('$0.02 (exact)')
		expect(planned.stdout).toContain('$0.03 (exact)')
		expect(planned.stdout).toContain('Total: $0.05 new (2 known, exact)')
		expect(fal.sent).toHaveLength(0)

		const ran = await runScript(code)
		expect(ran.code).toBe(0)
		expect(fal.sent).toHaveLength(2)

		const spend = await pica(
			'query',
			'--sql',
			'SELECT round(sum(cost_usd), 6) AS total FROM jobs',
		)
		expect(spend.code).toBe(0)
		expect(spend.text).toContain('total: 0.05')
	})

	test('script, lint and param mistakes fail as errors without sending anything', async () => {
		const badParam = await planScript(
			`await generate('fal:acme/draw-exact', { promt: 'x' })`,
		)
		expect(badParam.code).toBe(1)
		expect(badParam.text).toContain('INVALID_PARAMS')
		expect(badParam.text).toContain('did you mean "prompt"')

		const lintErr = await planScript(
			`await generate('fal:acme/draw-exact', { prompt: 'x' + Date.now() })`,
		)
		expect(lintErr.code).toBe(64)
		expect(lintErr.text).toContain('the clock')

		const wholeJob = await planScript(`
const still = await generate('fal:acme/draw-exact', { prompt: 'boat', num_images: 1 })
await generate('fal:acme/video', { prompt: 'x', image_url: still })
`)
		expect(wholeJob.code).toBe(1)
		expect(wholeJob.text).toContain('job.result.<field>')

		expect(fal.sent).toHaveLength(0)
	})

	test('downloads https:// inputs without writing to ledger, dedupes identical requests, and supports job(id)', async () => {
		const downloaded = await planScript(`
const a = await generate('fal:acme/edit', { prompt: 'sky', image_url: file('https://v3.fal.media/ref.png') })
const b = await generate('fal:acme/edit', { prompt: 'sky', image_url: file('https://v3.fal.media/ref.png') })
{ a, b }
`)
		expect(downloaded.code).toBe(0)
		expect(downloaded.stdout).toContain('same job as above')
		expect(downloaded.stdout).toContain('Total: $0.01 new (1 known)')
		expect(downloaded.text).toContain('take: 1')
		expect(fal.sent).toHaveLength(0)
		expect(existsSync(join(dir, 'home', 'ledger.db'))).toBe(false)

		// Seed a done job and reference it via job(id) inside plan.
		const seeded = await runScript(
			`await generate('fal:acme/draw-exact', { prompt: 'seed', num_images: 1 })`,
		)
		const id = /job_[0-9a-z]{26}/u.exec(seeded.text)![0]
		const before = snapshotLedger()
		const viaJob = await planScript(`
const prev = await job('${id}')
await generate('fal:acme/video', { prompt: 'from prev', image_url: prev.result.images[0] })
`)
		expect(viaJob.code).toBe(0)
		expect(viaJob.stdout).toMatch(
			/job_[0-9a-z]{26}\s+fal:acme\/video\s+known\s+\$0\.05 \(exact\)/u,
		)
		expect(snapshotLedger()).toEqual(before)
	})

	test('uses root pica just like run: const plan/run and typeof plan/run behave identically', async () => {
		const assigned = `
const plan = await generate('fal:acme/draw-exact', { prompt: 'named plan', num_images: 1 })
const run = await generate('fal:acme/draw-exact', { prompt: 'named run', num_images: 1 })
{ plan: plan.id, run: run.id }
`
		const plannedAssigned = await planScript(assigned)
		expect(plannedAssigned.code).toBe(0)
		expect(plannedAssigned.stdout).toContain('Total: $0.02 new')

		const ranAssigned = await runScript(assigned)
		expect(ranAssigned.code).toBe(0)

		const typesCode = `
const a = await generate('fal:acme/draw-exact', { prompt: 'plan=' + typeof plan, num_images: 1 })
const b = await generate('fal:acme/draw-exact', { prompt: 'run=' + typeof run, num_images: 1 })
{ a: a.id, b: b.id }
`
		const plannedTypes = await planScript(typesCode)
		expect(plannedTypes.code).toBe(0)
		const ranTypes = await runScript(typesCode)
		expect(ranTypes.code).toBe(0)
		expect(fal.sent.slice(-2).map((each) => each.input.prompt)).toEqual([
			'plan=undefined',
			'run=undefined',
		])
		// Re-planning hits both jobs because `plan` and `run` computed identical identities.
		const rePlanned = await planScript(typesCode)
		expect(rePlanned.code).toBe(0)
		expect(rePlanned.stdout).toContain('2 hit')
		expect(rePlanned.stdout).not.toContain('known')
	})

	test('runs statelessly without saving a session snapshot when holding a 6M-char local value', async () => {
		const planned = await planScript(`
const big = 'x'.repeat(6_000_000)
const job = await generate('fal:acme/draw-exact', { prompt: 'size ' + big.length, num_images: 1 })
job.id
`)
		expect(planned.code).toBe(0)
		expect(planned.stdout).toContain('$0.01 (exact)')
		expect(planned.stderr).not.toContain('SNAPSHOT_FAILED')
		expect(fal.sent).toHaveLength(0)
	})
})
