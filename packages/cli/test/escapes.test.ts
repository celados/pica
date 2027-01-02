// Ways in which a promise was once broken, each through the whole CLI. A new one
// gets a line in docs/reliability.md as well.
import { afterAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { World } from './world.ts'

const PATIENCE = 90_000
const root = mkdtempSync(join(tmpdir(), 'pica-escapes-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

test.concurrent(
	'a pull through another name of an input does not replace it',
	async () => {
		using w = new World(root, 'alias', {
			script: `const a = await generate('fal:acme/edit', { prompt: 'color', image_url: file('./ref.png') })
await a.assets[0].pull('./original.png')`,
		})
		const input = Buffer.concat([
			readFileSync(join(w.dir, 'in.png')),
			Buffer.from('mine'),
		])
		writeFileSync(join(w.dir, 'original.png'), input)
		symlinkSync('original.png', join(w.dir, 'ref.png'))
		const first = await w.pica('run')
		expect(first.text).toContain('FILE_EXISTS')
		await w.pica('run')
		expect(readFileSync(join(w.dir, 'original.png')).equals(input)).toBe(true)
		expect(w.paid).toBe(1)
	},
	PATIENCE,
)

test.concurrent(
	'a shared config that cannot be followed stops, and does not drop its budget',
	async () => {
		using w = new World(root, 'dangling', {
			script: "await generate('fal:acme/draw', { prompt: 'a' })",
		})
		mkdirSync(join(w.dir, 'home'))
		symlinkSync(join(w.dir, 'gone.ts'), join(w.dir, 'home', 'pica.config.ts'))
		const ran = await w.pica('run')
		expect(ran.code).not.toBe(0)
		expect(ran.text).toContain('pica.config.ts')
		expect(ran.text).toContain('Mend the link')
		expect(w.paid).toBe(0)
	},
	PATIENCE,
)

test.concurrent(
	'a script takes the same branch in a plan as in a run',
	async () => {
		using w = new World(root, 'branch', {
			script: `const a = await generate('fal:acme/draw', { prompt: 'one' })
if (Array.isArray(a.result.images)) await generate('fal:acme/draw', { prompt: 'two' })`,
		})
		const plan = await w.pica('plan')
		expect(plan.text).toContain('$0.02 new')
		await w.pica('run')
		expect(w.paid).toBe(2)
	},
	PATIENCE,
)

test.concurrent(
	'a result no file is found in still counts against the budget',
	async () => {
		using w = new World(root, 'drift', {
			config:
				"providers: [fal({ apiKey: 'env:FAL_KEY' })], budget: { perDayUsd: 0.01 }",
			script: "await generate('fal:acme/draw', { prompt: 'one' })",
		})
		w.fal.fault = {
			at: /^GET queue\.fal\.run\/.*\/req_\d+$/u,
			answer: () => Response.json({ pictures: ['https://v3.fal.media/a.png'] }),
		}
		expect((await w.pica('run')).code).toBe(0)
		w.write('script.js', "await generate('fal:acme/draw', { prompt: 'two' })")
		const second = await w.pica('run')
		expect(second.text).toContain('BUDGET_EXCEEDED')
		expect(w.paid).toBe(1)
	},
	PATIENCE,
)

test.concurrent(
	'two installs at once both end with a whole pica',
	async () => {
		const dir = join(root, 'install')
		const util = join(dir, 'util')
		mkdirSync(util, { recursive: true })
		for (const n of [1, 2]) {
			const at = join(dir, 'download', `v${n}`)
			mkdirSync(at, { recursive: true })
			const program = `#!/bin/sh\necho ${n}\n`
			writeFileSync(join(at, 'pica'), program)
			const sha = createHash('sha256').update(program).digest('hex')
			writeFileSync(join(at, 'pica.sha256'), `${sha}  pica\n`)
		}
		// The first one is held between its copy and its rename.
		writeFileSync(
			join(util, 'cp'),
			`#!/bin/sh
"${Bun.which('cp')}" "$@"
[ "$PICA_VERSION" = 2 ] && exit 0
touch "${dir}/copied"
while ! [ -e "${dir}/go" ]; do sleep 0.02; done
`,
		)
		chmodSync(join(util, 'cp'), 0o755)
		const install = (version: number) =>
			Bun.spawn(['sh', join(import.meta.dir, '../../../install.sh')], {
				env: {
					...process.env,
					HOME: dir,
					PATH: `${util}:${process.env.PATH}`,
					PICA_VERSION: String(version),
					PICA_INSTALL_DIR: join(dir, 'bin'),
					PICA_RELEASES_URL: `file://${dir}`,
				},
				stdout: 'ignore',
				stderr: 'ignore',
			}).exited
		const first = install(1)
		while (!existsSync(join(dir, 'copied'))) await Bun.sleep(20)
		const second = await install(2)
		writeFileSync(join(dir, 'go'), '')
		expect([await first, second]).toEqual([0, 0])
		expect(readFileSync(join(dir, 'bin', 'pica'), 'utf8')).toMatch(
			/echo [12]\n$/u,
		)
	},
	PATIENCE,
)

test.concurrent(
	'the address of a file is no parameter, in a plan as in a run',
	async () => {
		using w = new World(root, 'url', {
			script: `const a = await generate('fal:acme/draw', { prompt: 'one' })
await generate('fal:acme/edit', { prompt: 'two', image_url: a.result.images[0].url })`,
		})
		const plan = await w.pica('plan')
		expect(plan.code).not.toBe(0)
		expect(plan.text).toContain('give the File itself')
		const ran = await w.pica('run')
		expect(ran.text).toContain('give the File itself')
		expect(w.paid).toBe(1)
	},
	PATIENCE,
)

test.concurrent(
	'two jobs pulled into one folder do not replace each other',
	async () => {
		using w = new World(root, 'folder', {
			script: `const a = await generate('fal:acme/draw', { prompt: 'one' })
const b = await generate('fal:acme/draw', { prompt: 'two' })
await a.pull('./out')
await b.pull('./out')`,
		})
		const ran = await w.pica('run')
		expect(ran.text).toContain('FILE_EXISTS')
		expect(ran.text).toContain('its own folder')
		w.write(
			'script.js',
			(await Bun.file(join(w.dir, 'script.js')).text()).replace(
				"b.pull('./out')",
				"b.pull('./other')",
			),
		)
		const again = await w.pica('run')
		expect(again.code, again.text).toBe(0)
		expect(w.paid).toBe(2)
	},
	PATIENCE,
)

test.concurrent(
	'a key beside the config is found from a folder below',
	async () => {
		using w = new World(root, 'below', {
			config: "providers: [fal({ apiKey: 'file:./key' })]",
			script: '',
		})
		w.write('key', 'a-key')
		mkdirSync(join(w.dir, 'sub'))
		writeFileSync(
			join(w.dir, 'sub', 'script.js'),
			"await generate('fal:acme/draw', { prompt: 'one' })",
		)
		const ran = await w.pica('run', {}, 'sub')
		expect(ran.code, ran.text).toBe(0)
		expect(w.paid).toBe(1)
	},
	PATIENCE,
)

test.concurrent(
	'a web page under a name that tells nothing is not the file',
	async () => {
		using w = new World(root, 'page', {
			script: "await generate('fal:acme/draw', { prompt: 'one' })",
		})
		w.fal.fault = {
			at: /^GET (?:v3\.fal\.media|queue\.fal\.run\/.*\/req_\d+$)/u,
			answer: (asked) =>
				asked.includes('fal.media')
					? new Response('<!doctype html><html>Sign in</html>', {
							headers: { 'content-type': 'text/html' },
						})
					: Response.json({
							images: [{ url: 'https://v3.fal.media/files/a' }],
						}),
		}
		const ran = await w.pica('run', { PICA_WAIT_SECONDS: '2' })
		expect(ran.code).not.toBe(0)
		expect(ran.text).toContain('a web page, not the file')
		w.fal.fault = null
		expect((await w.pica('run')).code).toBe(0)
		expect(w.paid).toBe(1)
	},
	PATIENCE,
)

test.concurrent(
	'a PNG that its vendor calls a JPEG is saved as the PNG it is',
	async () => {
		using w = new World(root, 'mislabelled', {
			script: `const a = await generate('fal:acme/draw', { prompt: 'one' })
await a.result.images[0].pull('./painting.png')`,
		})
		w.fal.fault = {
			at: /^GET (?:v3\.fal\.media|queue\.fal\.run\/.*\/req_\d+$)/u,
			answer: (asked) =>
				asked.includes('fal.media')
					? new Response(readFileSync(join(w.dir, 'in.png')), {
							headers: { 'content-type': 'image/jpeg' },
						})
					: Response.json({
							images: [
								{
									url: 'https://v3.fal.media/files/a/b.jpg',
									content_type: 'image/jpeg',
								},
							],
						}),
		}
		const ran = await w.pica('run')
		expect(ran.code, ran.text).toBe(0)
		expect(readFileSync(join(w.dir, 'painting.png'))).toEqual(
			readFileSync(join(w.dir, 'in.png')),
		)
	},
	PATIENCE,
)

test.concurrent(
	'an install goes on when its download breaks halfway',
	async () => {
		const dir = join(root, 'broken-install')
		mkdirSync(dir)
		const program = Buffer.from(`#!/bin/sh\necho 1\n${'#'.repeat(4000)}`)
		const sha = createHash('sha256').update(program).digest('hex')
		const asked: string[] = []
		using server = Bun.listen({
			hostname: '127.0.0.1',
			port: 0,
			socket: {
				data(socket, data) {
					const path = data.toString().split(' ')[1]!
					asked.push(path)
					const body = path.endsWith('.sha256') ? Buffer.from(sha) : program
					const half = asked.length === 1
					socket.write(
						Buffer.concat([
							Buffer.from(
								`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`,
							),
							half ? body.subarray(0, body.length / 2) : body,
						]),
					)
					socket.end()
				},
			},
		})
		const code = await Bun.spawn(
			['sh', join(import.meta.dir, '../../../install.sh')],
			{
				env: {
					...process.env,
					HOME: dir,
					PICA_INSTALL_DIR: join(dir, 'bin'),
					PICA_RELEASES_URL: `http://127.0.0.1:${server.port}`,
				},
				stdout: 'ignore',
				stderr: 'ignore',
			},
		).exited
		expect(code).toBe(0)
		expect(asked).toHaveLength(3)
		expect(readFileSync(join(dir, 'bin', 'pica')).equals(program)).toBe(true)
	},
	PATIENCE,
)
