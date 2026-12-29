import { describe, expect, test } from 'bun:test'

import { definePica, fal, parseConfig } from '../src/config/define.ts'
import { mask, readSecret } from '../src/secrets.ts'

const thrown = (act: () => unknown): string => {
	try {
		act()
	} catch (error) {
		return String(error)
	}
	return ''
}

describe('config', () => {
	test('refuses a key written out, without repeating it', () => {
		const said = thrown(() => fal({ apiKey: 'abc:real-key-by-mistake' }))
		expect(said).toContain('must be a reference')
		expect(said).not.toContain('real-key-by-mistake')
	})

	test('has a budget unless told otherwise, and one account per provider', () => {
		const account = fal({ apiKey: 'env:FAL_KEY' })
		expect(definePica({ providers: [account] }).budget).toMatchObject({
			perRunUsd: 5,
			perDayUsd: 20,
		})
		expect(
			thrown(() => parseConfig({ providers: [account, account] })),
		).toContain('one account per provider')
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
