import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Snapshot } from '../../live/src/protocol.ts'

import { recorded, recordPath } from '../src/live/registry.ts'
import { FakeFal } from './fake-fal.ts'

const bin = join(import.meta.dir, '../dist/pica')
const preload = join(import.meta.dir, 'fal-preload.ts')
let dir: string
let home: string
let fake: FakeFal
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'pica-live-'))
	home = join(dir, 'home')
	fake = new FakeFal()
})
afterEach(() => {
	fake.stop()
	const instance = recorded(home)
	if (instance) process.kill(instance.pid, 'SIGTERM')
	rmSync(dir, { recursive: true, force: true })
})

function start(
	verb: string,
	script: string,
	board = 'film',
	live = '1',
	extra: string[] = [],
) {
	const proc = Bun.spawn(
		[
			process.execPath,
			'--preload',
			preload,
			bin,
			verb,
			...(verb === 'query' ? [] : ['--board', board]),
			...extra,
			...(script ? ['--code', script] : []),
		],
		{
			cwd: dir,
			env: {
				...process.env,
				PICA_HOME: home,
				XDG_CACHE_HOME: dir,
				PICA_LIVE: live,
				...(extra.length ? { PICA_WAIT_SECONDS: '1' } : {}),
				PICA_TEST_FAL: fake.url,
				FAL_KEY: 'fake-live-key',
				PATH: dir + ':' + process.env.PATH,
			},
			stdout: 'pipe',
			stderr: 'pipe',
		},
	)
	let stderr = ''
	const errors = (async () => {
		for await (const chunk of proc.stderr)
			stderr += new TextDecoder().decode(chunk)
		return stderr
	})()
	const done = Promise.all([proc.stdout.text(), errors, proc.exited]).then(
		([out, err, code]) => ({ out, err, code }),
	)
	return { proc, done, link: () => urlOf(stderr) }
}
const draw = (name: string) =>
	`await generate('fal:acme/draw',{prompt:'${name}'})`
function urlOf(text: string) {
	const url =
		/http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/brd_[\w-]+\/trc_[\w-]+\//u.exec(
			text,
		)?.[0]
	if (!url) throw new Error('Missing live link')
	return url
}
async function state(url: string): Promise<Snapshot> {
	const res = await fetch(url + 'state')
	expect(res.status).toBe(200)
	return JSON.parse(await res.text())
}

test('ten simultaneous starts elect one listener even when the preferred port is taken', async () => {
	let occupied
	try {
		occupied = Bun.serve({
			hostname: '127.0.0.1',
			port: 43179,
			fetch: () => new Response('occupied'),
		})
	} catch {
		/* Already occupied. */
	}
	try {
		const answers = await Promise.all(
			Array.from({ length: 10 }, (_, i) => start('plan', String(i)).done),
		)
		const urls = answers.map((a) => urlOf(a.out))
		expect(new Set(urls.map((u) => new URL(u).origin)).size).toBe(1)
		expect(new Set(urls).size).toBe(10)
		expect(recorded(home)?.port).not.toBe(43179)
		const snapshots = await Promise.all(urls.map(state))
		expect(snapshots.map((s) => s.code)).toEqual(
			answers.map((_, i) => String(i)),
		)
		expect(snapshots.filter((s) => s.latest === null)).toHaveLength(1)
		const run = await start('run', '42').done
		expect(run.code).toBe(0)
		expect(run.out).toContain('42')
		expect(urlOf(run.err) === urlOf(run.out)).toBe(true)
	} finally {
		await occupied?.stop(true)
	}
}, 15000)

test('the link reaches only this board, refuses foreign sites and non-reads, and checks planned bytes relative to trace cwd', async () => {
	const path = join(dir, 'asset.png')
	const pixel = readFileSync(join(import.meta.dir, 'pixel.png'))
	writeFileSync(path, pixel)
	const script =
		"await generate('fal:acme/edit',{prompt:'a',image_url:file('./asset.png')})"
	const a = urlOf((await start('plan', script).done).out)
	const b = urlOf((await start('plan', '1', 'other').done).out)
	const snapshot = await state(a)
	expect(snapshot.steps[0]?.quote).toBeGreaterThan(0)
	expect(existsSync(join(home, 'ledger.db'))).toBe(false)
	const file = 'file/' + snapshot.inputs[0]!.media!.hash
	expect(await (await fetch(a + file)).bytes()).toEqual(new Uint8Array(pixel))
	expect((await fetch(b + file)).status).toBe(404)
	expect(
		(
			await fetch(
				a.replace(
					new URL(a).pathname.split('/')[1]!,
					new URL(b).pathname.split('/')[1]!,
				),
			)
		).status,
	).toBe(404)
	expect(
		(await fetch(a + 'state', { headers: { Host: 'other.test' } })).status,
	).toBe(403)
	expect(
		(await fetch(a + 'state', { headers: { Origin: 'https://example.org' } }))
			.status,
	).toBe(403)
	expect((await fetch(a + 'state', { method: 'POST' })).status).toBe(403)
	writeFileSync(path, 'changed')
	expect((await fetch(a + file)).status).toBe(404)
	const plan = await start(
		'plan',
		`const still=await generate('fal:acme/draw-exact',{prompt:'boat'})
still.result.description`,
	).done
	expect((await state(urlOf(plan.out))).stopped?.step).toBe(1)
	expect(fake.sent).toHaveLength(0)
})

test('pica live reopens the latest trace without loading project configuration', async () => {
	const a = urlOf((await start('plan', '42').done).out)
	writeFileSync(join(dir, 'pica.config.ts'), "throw Error('must not run')")
	for (const command of ['open', 'xdg-open'])
		writeFileSync(join(dir, command), '#!/bin/sh\nprintf "%s" "$1" > opened', {
			mode: 0o755,
		})
	const answer = await start('live', '').done
	expect(answer.code).toBe(0)
	expect(urlOf(answer.out) === a).toBe(true)
	// The stand-in browser creates the file first and fills it a moment later.
	const opened = () =>
		existsSync(join(dir, 'opened'))
			? readFileSync(join(dir, 'opened'), 'utf8')
			: ''
	for (let n = 0; n < 200 && opened() !== a; n++) await Bun.sleep(10)
	expect(opened() === a).toBe(true)
})

test('a record left behind by a dead server does not block the next one, whoever has its process id now', async () => {
	mkdirSync(home, { recursive: true })
	const other = Bun.spawn(['sleep', '30'])
	const closed = Bun.serve({ port: 0, fetch: () => new Response() })
	const port = closed.port!
	await closed.stop(true)
	try {
		writeFileSync(
			recordPath(home),
			JSON.stringify({ pid: other.pid, port, key: 'a'.repeat(64) }),
		)
		const answers = await Promise.all(
			Array.from({ length: 4 }, (_, i) => start('plan', String(i)).done),
		)
		const origins = answers.map((a) => new URL(urlOf(a.out)).origin)
		expect(new Set(origins).size).toBe(1)
		expect(recorded(home)?.pid).not.toBe(other.pid)
	} finally {
		other.kill()
	}
}, 15000)

test('disabled or unable to publish: no link, same result, no extra submission', async () => {
	mkdirSync(recordPath(home), { recursive: true })
	for (const verb of ['plan', 'run']) {
		const off = await start(verb, '42', 'film', '0').done
		const failed = await start(verb, '42').done
		expect(off.code).toBe(0)
		expect(failed.code).toBe(off.code)
		expect(off.out + off.err).not.toContain('Live')
		expect(
			(failed.out + failed.err).match(/Live page unavailable/gu),
		).toHaveLength(1)
		for (const answer of [off, failed])
			expect(answer.out).toContain(verb === 'plan' ? 'No generations' : '42')
	}
	expect(fake.sent).toHaveLength(0)
})

test('SIGKILL leaves an accepted attempt visible on SSE. A rerun completes it without another submit; another script stays separate', async () => {
	fake.working = true
	const script = draw('first')
	const first = start('run', script)
	try {
		await fake.received(1)
		const other = start('run', draw('second'), 'other')
		try {
			await fake.received(2)
			const url = first.link()
			const response = await fetch(url + 'events', {
				signal: AbortSignal.timeout(10000),
			})
			const events = response
				.body!.pipeThrough(new TextDecoderStream())
				.getReader()
			let buffer = ''
			async function until(check: (snapshot: Snapshot) => boolean) {
				for (;;) {
					const line = buffer.indexOf('\n\n')
					if (line === -1) {
						const result = await events.read()
						if (result.done) throw Error('SSE ended')
						buffer += result.value
						continue
					}
					const message = buffer.slice(0, line)
					buffer = buffer.slice(line + 2)
					if (!message.startsWith('data: ')) continue
					const snapshot: Snapshot = JSON.parse(message.slice(6))
					if (check(snapshot)) return snapshot
				}
			}
			await until((s) => s.steps[0]?.state === 'running')
			first.proc.kill('SIGKILL')
			await first.done
			expect((await until((s) => s.status === 'killed')).steps[0]?.prompt).toBe(
				'first',
			)
			fake.working = false
			const rerun = await start('run', script).done
			expect(rerun.code).toBe(0)
			const old = await until((s) => s.steps[0]?.state === 'done' && !!s.latest)
			expect(old.steps[0]!.cost).toBeGreaterThan(0)
			expect(old.status).toBe('killed')
			await events.cancel()
			const resumed = await state(urlOf(rerun.err))
			expect(resumed.steps[0]?.reused).toBe(true)
			expect(resumed.steps[0]?.cost).toBeNull()
			expect(resumed.steps[0]?.outputs).toEqual(old.steps[0]!.outputs)
			const separate = await state(urlOf((await other.done).err))
			expect(separate.steps.map((s) => s.prompt)).toEqual(['second'])
			expect(separate.latest).toBeNull()
			expect(JSON.stringify(separate)).not.toMatch(
				/wire|ticket|draft|source_url|fake-live-key/u,
			)
			expect(fake.sent).toHaveLength(2)
		} finally {
			if (other.proc.exitCode === null) other.proc.kill()
		}
	} finally {
		if (first.proc.exitCode === null && first.proc.signalCode === null)
			first.proc.kill()
	}
}, 15000)

async function edit(url: string, body: object) {
	const res = await fetch(url + 'review', {
		method: 'POST',
		headers: {
			origin: new URL(url).origin,
			'content-type': 'application/json',
		},
		body: JSON.stringify(body),
	})
	expect(res.status).toBe(204)
}
const review = (verb: string, script: string, id?: string) =>
	start(verb, script, 'film', '1', id ? ['--review', id] : ['--review']).done

test('plan reuses the shared page, empty approval remains queryable, asking after take means a fresh review', async () => {
	const script = draw('fog')
	const url = urlOf((await start('plan', script).done).out)
	const waiting = review('plan', script)
	for (let n = 0; n < 150 && !(await state(url)).review; n++)
		await Bun.sleep(10)
	const id = (await state(url)).review!.id
	await edit(url, { kind: 'hand', revision: 0 })
	const answer = await waiting
	expect(answer.out).toContain(id + ': approved')
	expect((await state(url)).review?.takenAt).toBeTruthy()
	const query = await start('query', '', 'film', '1', [
		'--sql',
		'SELECT review, node, taken_at FROM reviews',
	]).done
	expect(query.out).toContain(id)
	expect(query.out).toContain('node: null')
	const again = await review('plan', script)
	expect(again.out + again.err).toContain('REVIEW_PENDING')
	expect(again.out + again.err).not.toContain(id)
	expect(fake.sent).toHaveLength(0)
}, 10000)

test('run timeout returns output, collecting twice never loads the project or sends another request', async () => {
	const script = draw('sunset') + '; 12345'
	const answer = await review('run', script)
	expect(answer.out + answer.err).toContain('REVIEW_PENDING')
	expect(answer.out + answer.err).toContain('12345')
	const url = urlOf(answer.err)
	const page = await state(url)
	const id = page.review!.id
	expect(answer.out + answer.err).toContain('pica live --review ' + id)
	await edit(url, {
		kind: 'mark',
		revision: 0,
		seq: Number(page.steps[0]!.id),
		pointer: null,
		verdict: 'pick',
		note: 'more fog\r\nand no birds\n',
	})
	await edit(url, { kind: 'hand', revision: 1 })
	const plain = await start('plan', '42').done
	expect(plain.out + plain.err).toContain('pica live --review ' + id)
	writeFileSync(join(dir, 'pica.config.ts'), "throw Error('must not run')")
	const a = await review('live', '', id)
	const b = await review('live', '', id)
	expect(a.code).toBe(0)
	expect(a.out).toBe(b.out)
	for (const part of [
		'1 picked',
		'job_',
		'.png',
		'  more fog\n  and no birds\n',
		'Next:',
	])
		expect(a.out).toContain(part)
	expect(fake.sent).toHaveLength(1)
}, 10000)

test('disabled reviews reject before running and a failed server preserves the result and recovery command', async () => {
	for (const verb of ['plan', 'run']) {
		const disabled = await start(verb, draw('blocked'), 'film', '0', [
			'--review',
		]).done
		expect(disabled.out + disabled.err).toContain('LIVE_DISABLED')
	}
	expect(existsSync(join(home, 'boards.db'))).toBe(false)
	expect(fake.sent).toHaveLength(0)
	mkdirSync(recordPath(home), { recursive: true })
	const failed = await review('run', draw('worked') + '; 13579')
	for (const value of [
		'13579',
		'REVIEW_UNAVAILABLE',
		'pica live --review rev_',
	])
		expect(failed.out + failed.err).toContain(value)
	expect(fake.sent).toHaveLength(1)
})

test('a stopped plan reports the approval boundary. A failed run never waits unless the script caught it', async () => {
	const script =
		"const still=await generate('fal:acme/draw-exact',{prompt:'boat'})\nstill.result.description"
	const plan = urlOf((await start('plan', script).done).out)
	await edit(plan, { kind: 'hand', revision: 0 })
	const approved = await review('plan', script)
	expect(approved.out).toContain('approved')
	expect(approved.out).toContain('Nothing after line 2 was shown')
	const failed = await review('run', draw('refuse me'))
	expect(failed.code).not.toBe(0)
	expect(failed.out + failed.err).not.toContain('REVIEW_')
	expect((await state(urlOf(failed.err))).review).toBeNull()
	const caught = await review('run', 'try {' + draw('refuse me') + '} catch {}')
	expect(caught.out + caught.err).toContain('REVIEW_PENDING')
}, 10000)

test('a long result hides neither the link nor what the person said', async () => {
	const script = "Array.from({length:4000},(_,i)=>'row '+i)"
	const pending = await review('run', script)
	const url = urlOf(pending.err)
	expect(pending.err).toMatch(/pica live --review rev_[\w-]{36} waits again/u)
	await edit(url, { kind: 'hand', revision: 0 })
	const answer = await review('run', script)
	expect(answer.out).toContain(': approved')
	expect(answer.out).toContain('nothing to run again')
	expect(answer.out).toContain('row 1')
}, 10000)

test('both commands preserve per-call comments and a handover without a choice names the unpicked group', async () => {
	const script = `const [wide, street, window]=await Promise.all([
 // Front
 generate('fal:acme/draw',{prompt:'far'}),
 generate('fal:acme/draw',{prompt:'close'}),
 // Glass
 generate('fal:acme/draw',{prompt:'near'})])`
	for (const verb of ['plan', 'run']) {
		const answer = await start(verb, script).done
		const url = urlOf(answer.out)
		const page = await state(url)
		expect(page.steps.map((s) => [s.prompt, s.title])).toEqual([
			['far', 'Front'],
			['close', 'street'],
			['near', 'Glass'],
		])
		if (verb === 'run') {
			await edit(url, { kind: 'hand', revision: 0 })
			const receipt = await review('live', '', (await state(url)).review!.id)
			expect(receipt.out).toContain(
				'No pick among 3 candidates: Front / street / Glass',
			)
		}
	}
}, 10000)
