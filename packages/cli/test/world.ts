// One person's machine: a folder with a config and a script, both vendors faked
// beside it, and the CLI run in it as an agent runs it.
import {
	copyFileSync,
	mkdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { FakeFal } from './fake-fal.ts'
import { fromFile } from './from-file.ts'

// A mutant lives in the sources (`mutants.ts`), everything else tries the build.
const PROGRAM = process.env.PICA_MUTANT
	? [
			'--preload',
			join(import.meta.dir, 'mutate.ts'),
			join(import.meta.dir, '..', 'src', 'main.ts'),
		]
	: [join(import.meta.dir, '..', 'dist', 'pica')]

export type Said = { text: string; code: number }

export class World {
	readonly fal = new FakeFal()
	readonly dir: string

	constructor(
		root: string,
		name: string,
		options: { config?: string; script: string },
	) {
		this.dir = join(root, name.replaceAll(/[^a-z\d]+/giu, '-'))
		mkdirSync(join(this.dir, 'bin'), { recursive: true })
		symlinkSync(
			join(import.meta.dir, 'fake-mcpx.ts'),
			join(this.dir, 'bin', 'mcpx'),
		)
		copyFileSync(join(import.meta.dir, 'pixel.png'), join(this.dir, 'in.png'))
		this.write('mcpx.log', '')
		this.write(
			'pica.config.ts',
			`import { definePica, fal, higgsfield } from '@celados/pica/config'
export default definePica({ ${options.config ?? "providers: [fal({ apiKey: 'env:FAL_KEY' })]"} })`,
		)
		this.write('script.js', options.script)
	}

	write(name: string, text: string) {
		writeFileSync(join(this.dir, name), text)
	}

	async pica(
		command: 'plan' | 'run',
		env: Record<string, string> = {},
		/** The folder it is run from, below this one. */
		from = '.',
	): Promise<Said> {
		const proc = Bun.spawn(
			[
				process.execPath,
				'--preload',
				join(import.meta.dir, 'fal-preload.ts'),
				...PROGRAM,
				command,
				...fromFile('script.js'),
			],
			{
				cwd: join(this.dir, from),
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				env: {
					...process.env,
					PATH: `${join(this.dir, 'bin')}:${process.env.PATH}`,
					PICA_HOME: join(this.dir, 'home'),
					PICA_LIVE: '0',
					XDG_CACHE_HOME: join(this.dir, 'cache'),
					PICA_TEST_FAL: this.fal.url,
					PICA_TEST_MCPX_LOG: join(this.dir, 'mcpx.log'),
					PICA_WAIT_SECONDS: '15',
					FAL_KEY: 'a-key',
					...env,
				},
			},
		)
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		])
		return { text: stdout + stderr, code }
	}

	/** Requests that a vendor received and may charge for. */
	get paid() {
		return (
			this.fal.sent.length +
			this.fal.faulted +
			readFileSync(join(this.dir, 'mcpx.log'), 'utf8')
				.split('\n')
				.filter((line) => line.endsWith('generate_image')).length
		)
	}

	[Symbol.dispose]() {
		this.fal.stop()
	}
}
