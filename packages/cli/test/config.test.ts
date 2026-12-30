import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	definePica,
	fal,
	higgsfield,
	parseLayer,
	r2,
	resolveConfig,
} from '../src/config/define.ts'
import { loadConfig } from '../src/config/load.ts'
import { mask, readSecret } from '../src/secrets.ts'
import { FakeFal } from './fake-fal.ts'
import { FakeS3 } from './fake-s3.ts'

const BIN = join(import.meta.dir, '..', 'dist', 'pica')
const PRELOAD = join(import.meta.dir, 'fal-preload.ts')

const thrown = (act: () => unknown): string => {
	try {
		act()
	} catch (error) {
		return String(error)
	}
	return ''
}

describe('config', () => {
	test('takes a key written out, and hides it from then on', async () => {
		const account = fal({ apiKey: ' abc:my-own-key\n' })
		expect(account.apiKey).toBe('abc:my-own-key')
		expect(mask('Key abc:my-own-key')).toBe('Key [secret]')
		expect(await readSecret(account.apiKey, AbortSignal.timeout(1000))).toBe(
			'abc:my-own-key',
		)
	})

	test('refuses no key, and a reference nothing here can read', () => {
		expect(thrown(() => fal({ apiKey: '  ' }))).toContain('is empty')
		expect(thrown(() => fal({ apiKey: 'vault://team/fal' }))).toContain(
			'can be read from env:, file: or latch://',
		)
	})

	test('normalizes the R2 prefix', () => {
		const badPrefix = thrown(() =>
			r2({
				accountId: 'acct123',
				bucket: 'media',
				accessKeyId: 'env:R2_ACCESS_KEY_ID',
				secretAccessKey: 'env:R2_SECRET_ACCESS_KEY',
				prefix: '../escape',
			}),
		)
		expect(badPrefix).toContain('..')

		const storage = r2({
			accountId: 'acct123',
			bucket: 'my-bucket',
			accessKeyId: 'env:R2_ACCESS_KEY_ID',
			secretAccessKey: 'env:R2_SECRET_ACCESS_KEY',
			prefix: '/pica/assets/',
		})
		const config = definePica({
			providers: [fal({ apiKey: 'env:FAL_KEY' })],
			storage,
		})
		expect(config.storage).toEqual({
			kind: 'r2',
			accountId: 'acct123',
			bucket: 'my-bucket',
			accessKeyId: 'env:R2_ACCESS_KEY_ID',
			secretAccessKey: 'env:R2_SECRET_ACCESS_KEY',
			prefix: 'pica/assets',
		})
	})

	test('has a budget unless told otherwise, and tells accounts apart by name', () => {
		const account = fal({ apiKey: 'env:FAL_KEY' })
		expect(resolveConfig({ providers: [account] }, {}).budget).toMatchObject({
			perRunUsd: 5,
			perDayUsd: 20,
		})
		expect(
			thrown(() => parseLayer({ providers: [account, account] })),
		).toContain('different names')
		const second = fal({ account: 'second', apiKey: 'env:FAL_KEY_2' })
		expect(definePica({ providers: [account, second] }).providers).toHaveLength(
			2,
		)
	})
})

test('a project file over the shared one: a list replaces the other, a limit stands alone', () => {
	const shared = definePica({
		providers: [
			fal({ account: 'team', apiKey: 'env:FAL_KEY' }),
			higgsfield({ account: 'one', usdPerCredit: 0.05 }),
		],
		outDir: './shared-out',
		budget: { perDayUsd: 8, allowUnpriced: ['fal:acme/odd'] },
	})
	expect(
		resolveConfig(definePica({ budget: { perRunUsd: 1 } }), shared),
	).toEqual({
		providers: shared.providers!,
		outDir: './shared-out',
		storage: undefined,
		budget: { perRunUsd: 1, perDayUsd: 8, allowUnpriced: ['fal:acme/odd'] },
	})
	const own = [fal({ apiKey: 'env:OTHER' })]
	expect(resolveConfig(definePica({ providers: own }), shared)).toMatchObject({
		providers: own,
		budget: { perDayUsd: 8 },
	})
})

test('a secret that was read is hidden from then on', async () => {
	process.env.PICA_TEST_SECRET = 'hush-hush'
	const value = await readSecret(
		'env:PICA_TEST_SECRET',
		AbortSignal.timeout(1000),
	)
	expect(mask(`bearer ${value}`)).toBe('bearer [secret]')
	delete process.env.PICA_TEST_SECRET
})

describe('pica config.init and pica config.check', () => {
	const FAL_SECRET = 'fal-secret-never-shown'
	const R2_AK = 'r2-ak-never-shown'
	const R2_SK = 'r2-sk-never-shown'

	let fakeFal: FakeFal
	let fakeS3: FakeS3
	let dir: string

	beforeEach(() => {
		fakeFal = new FakeFal()
		fakeS3 = new FakeS3({
			bucket: 'pica-assets',
			accessKeyId: R2_AK,
			secretAccessKey: R2_SK,
		})
		fakeFal.s3 = fakeS3
		dir = mkdtempSync(join(tmpdir(), 'pica-cfg-'))
		mkdirSync(join(dir, 'bin'))
		symlinkSync(join(import.meta.dir, 'fake-mcpx.ts'), join(dir, 'bin', 'mcpx'))
	})

	afterEach(() => {
		fakeFal.stop()
		rmSync(dir, { recursive: true, force: true })
	})

	async function pica(
		args: string[],
		envOverrides: Record<string, string | undefined> = {},
		cwd = dir,
	) {
		const env: Record<string, string | undefined> = {
			...process.env,
			PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
			PICA_HOME: join(dir, 'home'),
			XDG_CACHE_HOME: join(dir, 'cache'),
			PICA_TEST_FAL: fakeFal.url,
			FAL_KEY: undefined,
			R2_ACCESS_KEY_ID: undefined,
			R2_SECRET_ACCESS_KEY: undefined,
			...envOverrides,
		}
		const cleanEnv = Object.fromEntries(
			Object.entries(env).filter(
				(entry): entry is [string, string] => typeof entry[1] === 'string',
			),
		)
		const proc = Bun.spawn(
			[process.execPath, '--preload', PRELOAD, BIN, ...args],
			{
				cwd,
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				env: cleanEnv,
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

	test('config.init writes a working config for FAL_KEY + mcpx Higgsfield accounts and refuses to overwrite', async () => {
		const init = await pica(['config.init'], {
			FAL_KEY: FAL_SECRET,
			PICA_TEST_MCPX_ACCOUNTS: 'work:ready,spare:reauth_required',
		})
		expect(init.code).toBe(0)
		expect(init.stdout).toContain('pica.config.ts')
		expect(init.stdout).toContain('usdPerCredit')
		expect(init.stdout).toContain('spare')
		expect(init.stdout).toContain('pica config.check')

		const written = readFileSync(join(dir, 'pica.config.ts'), 'utf8')
		expect(written).not.toContain(FAL_SECRET)
		expect(written).toContain("fal({ apiKey: 'env:FAL_KEY' })")
		expect(written).toContain(
			"higgsfield({ account: 'work', usdPerCredit: 0.05 })",
		)
		expect(written).toContain(
			"higgsfield({ account: 'spare', usdPerCredit: 0.05 })",
		)
		expect(written).toContain(
			'divide your Higgsfield plan price by the credits',
		)

		// Generated file loads cleanly through loadConfig.
		const loaded = await loadConfig(dir)
		expect(
			loaded.config.providers.map((p) => `${p.kind}:${p.account}`),
		).toEqual(['fal:main', 'hf:work', 'hf:spare'])

		// Refuses to replace an existing file.
		const again = await pica(['config.init'], { FAL_KEY: FAL_SECRET })
		expect(again.code).toBe(1)
		expect(again.text).toContain('CONFIG_EXISTS')
		expect(readFileSync(join(dir, 'pica.config.ts'), 'utf8')).toBe(written)
	})

	const SHARED = `import { definePica, fal, higgsfield } from '@celados/pica/config'
export default definePica({
	providers: [
		fal({ account: 'team', apiKey: 'env:FAL_KEY' }),
		higgsfield({ account: 'work', usdPerCredit: 0.05 }),
		higgsfield({ account: 'spare', usdPerCredit: 0.04 }),
	],
})`

	/** As a team shares it: `$PICA_HOME/pica.config.ts` is a link to its file. */
	const share = () => {
		mkdirSync(join(dir, 'home'), { recursive: true })
		mkdirSync(join(dir, 'team'))
		writeFileSync(join(dir, 'team', 'pica.config.ts'), SHARED)
		symlinkSync(
			join(dir, 'team', 'pica.config.ts'),
			join(dir, 'home', 'pica.config.ts'),
		)
	}

	test('the accounts table tells what each shared account has left, and why one is not ready', async () => {
		share()
		const all = await pica(
			[
				'query',
				'--sql',
				`SELECT a.id, a.priority, a.plan, a.balance_usd, a.credits, a.usd_per_credit, a.state, a.trouble, sum(s.usd) AS spent
FROM accounts a LEFT JOIN spend s ON s.provider = a.id GROUP BY a.id ORDER BY a.provider, a.priority`,
			],
			{ FAL_KEY: FAL_SECRET, PICA_TEST_HF_SIGNED_OUT: 'spare' },
		)
		expect(all.code).toBe(0)
		const { rows } = Bun.YAML.parse(all.stdout) as {
			rows: Record<string, unknown>[]
		}
		expect(rows).toEqual([
			{
				id: 'fal:team',
				priority: 1,
				plan: null,
				balance_usd: 9.75,
				credits: null,
				usd_per_credit: null,
				state: 'ready',
				trouble: null,
				spent: null,
			},
			{
				id: 'hf:work',
				priority: 1,
				plan: 'plus',
				balance_usd: null,
				credits: 120.5,
				usd_per_credit: 0.05,
				state: 'ready',
				trouble: null,
				spent: null,
			},
			{
				id: 'hf:spare',
				priority: 2,
				plan: null,
				balance_usd: null,
				credits: null,
				usd_per_credit: 0.04,
				state: 'refused',
				trouble: expect.stringContaining('sign in again'),
				spent: null,
			},
		])

		fakeFal.invalidKeys.add(FAL_SECRET)
		const refused = await pica(
			[
				'query',
				'--sql',
				`SELECT a.state, a.trouble, (SELECT count(*) FROM models m WHERE m.provider = a.provider) AS n FROM accounts a WHERE a.provider = 'fal'`,
			],
			{ FAL_KEY: FAL_SECRET },
		)
		expect(refused.stdout).toContain('state: refused')
		expect(refused.stdout).toContain('HTTP 401')
		expect(refused.stdout).not.toContain('n: 0')
	})

	test('models of both vendors compare by what one default call costs', async () => {
		share()
		const help = await pica(['query', '--help'], {})
		const example =
			/pica query --sql - <<'SQL'\n(SELECT id, name, default_usd\n[\s\S]*?)\nSQL/u
				.exec(help.stdout)![1]!
				.replace('image-to-video', 'text-to-image')
		const asked = await pica(['query', '--sql', example], {
			FAL_KEY: FAL_SECRET,
		})
		const { rows } = Bun.YAML.parse(asked.stdout) as {
			rows: { id: string; default_usd: number }[]
		}
		const usd = Object.fromEntries(rows.map((row) => [row.id, row.default_usd]))
		expect(usd['fal:acme/draw']).toBe(0.01)
		// Half a credit at $0.05.
		expect(usd['hf:draw']).toBe(0.025)

		// The same beside past work, and without a price when the config is broken.
		const price = "SELECT default_usd FROM models WHERE id = 'hf:draw'"
		const beside = await pica(
			['query', '--sql', `${price} AND id NOT IN (SELECT model FROM jobs)`],
			{ FAL_KEY: FAL_SECRET },
		)
		expect(beside.stdout).toContain('0.025')
		writeFileSync(join(dir, 'pica.config.ts'), 'export default 1')
		const broken = await pica(['query', '--sql', price], {})
		expect(broken).toMatchObject({ code: 0 })
		expect(broken.stdout).toContain('default_usd: null')
	})

	test('the config table tells what applies here, which file says so, and no secret', async () => {
		share()
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, r2 } from '@celados/pica/config'
export default definePica({
	budget: { perRunUsd: 1 },
	outDir: './out',
	storage: r2({ accountId: 'acct', bucket: 'media', prefix: 'pica', accessKeyId: 'env:R2_ID', secretAccessKey: 'env:R2_SECRET' }),
})`,
		)
		const below = join(dir, 'below')
		mkdirSync(below)
		const asked = await pica(
			['query', '--sql', 'SELECT * FROM config'],
			{ FAL_KEY: FAL_SECRET },
			below,
		)
		expect(asked.code).toBe(0)
		expect(asked.text).not.toContain('env:')
		const { rows } = Bun.YAML.parse(asked.stdout) as {
			rows: { key: string; value: string | null; file: string | null }[]
		}
		const here = realpathSync(dir)
		const own = join(here, 'pica.config.ts')
		const team = join(here, 'team', 'pica.config.ts')
		expect(rows.map((row) => [row.key, row.value, row.file])).toEqual([
			['providers', '["fal:team","hf:work","hf:spare"]', team],
			['budget.perRunUsd', '1', own],
			['budget.perDayUsd', '20', null],
			['budget.allowUnpriced', '[]', null],
			['outDir', join(here, 'out'), own],
			['storage', 'r2:acct/media/pica', own],
		])
	})

	test('config.init over a shared config writes only what is the project’s own', async () => {
		share()
		const init = await pica(['config.init'], { FAL_KEY: FAL_SECRET })
		expect(init.code).toBe(0)
		expect(readFileSync(join(dir, 'pica.config.ts'), 'utf8')).not.toContain(
			'fal(',
		)
		const check = await pica(['config.check'], { FAL_KEY: FAL_SECRET })
		expect(check.code).toBe(0)
		expect(check.stdout).toContain(join('team', 'pica.config.ts'))
		expect(check.stdout).toContain('hf:spare')
	})

	test('config.init works with only Higgsfield accounts or with nothing configured', async () => {
		// Only Higgsfield
		const hfOnly = await pica(['config.init'], {
			PICA_TEST_MCPX_ACCOUNTS: 'work:ready',
		})
		expect(hfOnly.code).toBe(0)
		const hfFile = readFileSync(join(dir, 'pica.config.ts'), 'utf8')
		expect(hfFile).not.toContain('fal(')
		expect(hfFile).toContain(
			"higgsfield({ account: 'work', usdPerCredit: 0.05 })",
		)

		// Nothing configured
		rmSync(join(dir, 'pica.config.ts'))
		const none = await pica(['config.init'], {
			PICA_TEST_MCPX_NO_HF: '1',
		})
		expect(none.code).toBe(0)
		expect(none.stdout).toContain('Set FAL_KEY')
		const starter = readFileSync(join(dir, 'pica.config.ts'), 'utf8')
		expect(starter).toContain("fal({ apiKey: 'env:FAL_KEY' })")
		expect(starter).not.toContain('higgsfield')
	})

	test('config.check verifies fal, Higgsfield, local storage and R2 (probe written, read, deleted) with zero paid calls', async () => {
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal, higgsfield, r2 } from '@celados/pica/config'
export default definePica({
	providers: [
		fal({ apiKey: 'env:FAL_KEY' }),
		higgsfield({ account: 'work', usdPerCredit: 0.05 }),
	],
	storage: r2({
		accountId: 'acct123',
		bucket: 'pica-assets',
		accessKeyId: 'env:R2_ACCESS_KEY_ID',
		secretAccessKey: 'env:R2_SECRET_ACCESS_KEY',
		prefix: 'proj',
	}),
})`,
		)
		const check = await pica(['config.check'], {
			FAL_KEY: FAL_SECRET,
			R2_ACCESS_KEY_ID: R2_AK,
			R2_SECRET_ACCESS_KEY: R2_SK,
		})
		expect(check.code).toBe(0)
		expect(check.stdout).toContain('fal:main')
		expect(check.stdout).toContain('hf:work')
		expect(check.stdout).toContain('r2:acct123/pica-assets/proj')
		expect(check.stdout).toContain('status: ok')
		// Never called a paid queue endpoint.
		expect(fakeFal.sent).toHaveLength(0)
		// R2 probe wrote, read back, and cleaned up its tiny object.
		expect(fakeS3.puts.some((k) => k.startsWith('proj/.pica-check-'))).toBe(
			true,
		)
		expect(fakeS3.gets.some((k) => k.startsWith('proj/.pica-check-'))).toBe(
			true,
		)
		expect(fakeS3.deletes.some((k) => k.startsWith('proj/.pica-check-'))).toBe(
			true,
		)
		expect(fakeS3.objects.size).toBe(0)
	})

	test('config.check exits 0 when at least one provider can generate, reporting broken ones and broken R2 with actions', async () => {
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal, higgsfield, r2 } from '@celados/pica/config'
export default definePica({
	providers: [
		fal({ apiKey: 'env:FAL_KEY' }),
		higgsfield({ account: 'broken', usdPerCredit: 0.05 }),
	],
	storage: r2({
		accountId: 'acct123',
		bucket: 'pica-assets',
		accessKeyId: 'env:R2_ACCESS_KEY_ID',
		secretAccessKey: 'env:R2_SECRET_ACCESS_KEY',
	}),
})`,
		)
		const check = await pica(['config.check'], {
			FAL_KEY: FAL_SECRET,
			PICA_TEST_HF_SIGNED_OUT: 'broken',
			R2_ACCESS_KEY_ID: 'wrong-ak',
			R2_SECRET_ACCESS_KEY: 'wrong-sk',
		})
		expect(check.code).toBe(0)
		expect(check.stdout).toContain('fal:main')
		expect(check.stdout).toContain('hf:broken')
		expect(check.stdout).toContain('status: error')
		expect(check.stdout).toContain('Sign in to Higgsfield')
		expect(check.stdout).toContain('HTTP 403')
		expect(check.stdout).not.toContain('wrong-ak')
		expect(check.stdout).not.toContain('wrong-sk')
	})

	test('keys kept in a file beside the config work, and are never printed', async () => {
		const config = join(dir, 'pica.config.ts')
		writeFileSync(
			join(dir, '.secret.ts'),
			`export const k = { fal: '${FAL_SECRET}', id: 'plain-ak', secret: 'plain-sk' }`,
		)
		const text = `import { definePica, fal, r2 } from '@celados/pica/config'
import { k } from './.secret.ts'
export default definePica({
	providers: [fal({ apiKey: k.fal })],
	storage: r2({ accountId: 'acct123', bucket: 'pica-assets', accessKeyId: k.id, secretAccessKey: k.secret }),
})`
		writeFileSync(config, text)
		const good = await pica(['config.check'])
		expect(good.code).toBe(0)
		expect(good.stdout).toContain('Check R2 credentials')

		fakeFal.invalidKeys.add(FAL_SECRET)
		const refused = await pica(['config.check'])
		expect(refused.text).toContain('Replace the key at pica.config.ts')

		// Written on the very line that is wrong.
		writeFileSync(config, text.replace('k.fal })]', `'${FAL_SECRET}' ]`))
		const broken = await pica(['config.check'])
		expect(broken.code).not.toBe(0)
		for (const each of [good, refused, broken])
			for (const key of [FAL_SECRET, 'plain-ak', 'plain-sk'])
				expect(each.text).not.toContain(key)
	})

	test('config.check exits 1 when nothing can generate', async () => {
		fakeFal.invalidKeys.add(FAL_SECRET)
		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal, higgsfield } from '@celados/pica/config'
export default definePica({
	providers: [
		fal({ apiKey: 'env:FAL_KEY' }),
		higgsfield({ account: 'out', usdPerCredit: 0.05 }),
	],
})`,
		)
		const check = await pica(['config.check'], {
			FAL_KEY: FAL_SECRET,
			PICA_TEST_HF_SIGNED_OUT: 'out',
		})
		expect(check.code).toBe(1)
		expect(check.text).toContain('NOTHING_READY')
		expect(check.text).toContain('fal refused the key (HTTP 401)')
		expect(check.text).toContain('Replace the key at env:FAL_KEY')
		expect(check.text).toContain('Sign in to Higgsfield')

		// Default config with no FAL_KEY also exits 1 cleanly.
		rmSync(join(dir, 'pica.config.ts'))
		const noKey = await pica(['config.check'])
		expect(noKey.code).toBe(1)
		expect(noKey.text).toContain('NOTHING_READY')
		expect(noKey.text).toContain('env:FAL_KEY')
	})
})
