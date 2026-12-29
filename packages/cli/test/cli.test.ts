import { expect, test } from 'bun:test'
import { join } from 'node:path'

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

test('peek prints a model input and output as TypeScript', async () => {
	const { stdout, stderr, exitCode } = await run(
		'peek',
		'pica/bytedance/seedream-5.5',
	)
	expect(exitCode, stderr).toBe(0)
	expect(stdout).toContain('type Input = {')
	expect(stdout).toContain('type Output =')
})

test('an unknown model fails and names the ones there are', async () => {
	const { stderr, exitCode } = await run('peek', 'pica/none')
	expect(exitCode).toBe(1)
	expect(stderr).toContain('MODEL_NOT_FOUND')
	expect(stderr).toContain('pica/google/nano-banana-2.1')
})
