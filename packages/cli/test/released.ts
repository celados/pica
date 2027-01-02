#!/usr/bin/env bun
// What a stranger gets today: the released pica, installed as the README says into
// an empty home, asked against the real fal. Free: it checks the account and plans,
// and never runs. Needs FAL_KEY. `bun run packages/cli/test/released.ts`
import {
	CATALOG_DEFAULT_BASE_URL,
	parseCatalogManifest,
	parseCatalogSnapshot,
} from '@celados/pica-core/catalog'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MAKES = ['image', 'video', 'audio', '3d'] as const
/** fal answers about ten price reads a minute. */
const EACH = 2

if (!process.env.FAL_KEY) throw new Error('FAL_KEY is not set')
const home = mkdtempSync(join(tmpdir(), 'pica-stranger-'))
/** How this machine reaches the network is no part of being a stranger. */
const proxies = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => /_proxy$/iu.test(name)),
)
const env = {
	...proxies,
	PATH: `${join(home, 'bin')}:${process.env.PATH}`,
	HOME: home,
	FAL_KEY: process.env.FAL_KEY,
	PICA_LIVE: '0',
}
const trouble: string[] = []

async function told(command: string[], input = ''): Promise<string> {
	const proc = Bun.spawn(command, {
		cwd: join(home, 'project'),
		env,
		stdin: new Blob([input]),
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])
	if (code !== 0)
		throw new Error(`${command.join(' ')} exited with ${code}:\n${out}${err}`)
	return out
}

/** The most used models that take nothing but words. */
async function popular(): Promise<{ id: string; param: string }[]> {
	const latest = await fetch(`${CATALOG_DEFAULT_BASE_URL}latest.json`)
	const { url } = parseCatalogManifest(await latest.json())
	const packed = await (await fetch(url)).bytes()
	const { models } = parseCatalogSnapshot(
		JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(packed))),
	)
	return MAKES.flatMap((media) =>
		models
			.filter(
				(each) =>
					each.provider === 'fal' &&
					each.quotable &&
					each.makes.includes(media) &&
					each.takes.every((take) => take === 'text'),
			)
			.map((each) => ({
				id: each.id,
				rank: each.popularityRank ?? Number.MAX_SAFE_INTEGER,
				required: (each.inputSchema as { required?: string[] }).required ?? [],
			}))
			.filter(({ required }) => required.length === 1)
			.toSorted((a, b) => a.rank - b.rank)
			.slice(0, EACH)
			.map(({ id, required }) => ({ id, param: required[0]! })),
	)
}

try {
	mkdirSync(join(home, 'project'))
	await told([
		'sh',
		join(import.meta.dir, '../../../install.sh'),
		'--dir',
		join(home, 'bin'),
	])
	console.log(`pica ${(await told(['pica', '--version'])).trim()}`)
	await told(['pica', 'config.init'])
	await told(['pica', 'config.check'])

	const models = await popular()
	if (models.length < MAKES.length)
		trouble.push(`only ${models.length} models to try`)
	for (const { id, param } of models) {
		const code = `await generate('${id}', { ${param}: 'a red boat at sunset' })`
		try {
			const plan = await told(['pica', 'plan', '--code', '-'], code)
			const price = /\$[\d.]+[^\n]*/u.exec(
				plan.split('\n').find((line) => line.includes(id)) ?? '',
			)?.[0]
			console.log(`${id}  ${price ?? 'NO PRICE'}`)
			if (!price) trouble.push(`${id} has no price:\n${plan}`)
		} catch (error) {
			trouble.push(String(error))
		}
	}
} catch (error) {
	trouble.push(String(error))
} finally {
	rmSync(home, { recursive: true, force: true })
}
for (const each of trouble) console.error(`\n${each}`)
process.exit(trouble.length > 0 ? 1 : 0)
