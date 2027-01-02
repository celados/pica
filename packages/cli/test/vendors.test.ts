import type { CatalogModel, CatalogSnapshot } from '@celados/pica-core/catalog'
import type { Provider } from '@celados/pica-core/provider'

import { runTurn } from '@celados/argc-repl/durable'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
	Vendor,
	VendorAccount,
	VendorCheckEntry,
} from '../src/vendors/vendor.ts'

import { readAccounts } from '../src/accounts.ts'
import { providersOf, requireCredentials } from '../src/bench.ts'
import { buildCatalogDbFile, writeCacheState } from '../src/catalog/cache.ts'
import { executeQuery, type CatalogModelRecord } from '../src/catalog/db.ts'
import { inspectSqlTables } from '../src/catalog/schema.ts'
import { checkVendorAccounts } from '../src/commands/config.ts'
import {
	createPlanHost,
	formatPlanReport,
	type PlanEnv,
	type PlanState,
} from '../src/script/plan-host.ts'
import { modelNotFound } from '../src/similar.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'
import { usdPerCreditByVendor } from '../src/vendors/vendor.ts'
import { catalogTestOptions } from './query-options.ts'

type AcmeAccount = VendorAccount & {
	readonly kind: 'acme'
	readonly token?: string
	readonly usdPerCredit?: number
}

function isAcmeAccount(account: VendorAccount): account is AcmeAccount {
	return account.kind === 'acme'
}

const ACME_MODEL: CatalogModel = {
	id: 'acme:mesh-v1',
	provider: 'acme',
	name: 'Acme Mesh v1',
	description: 'Turns a sketch into a 3D mesh.',
	task: 'image-to-3d',
	category: '3d',
	takes: ['image'],
	makes: ['3d'],
	unitPrice: null,
	unit: null,
	defaultCredits: 10,
	quotable: true,
	popularityRank: 1,
	releasedAt: null,
	updatedAt: null,
	tags: ['3d', 'mesh'],
	family: 'acme',
	kind: 'inference',
	license: 'commercial',
	fields: [],
	examples: [],
	inputSchema: {
		type: 'object',
		required: ['prompt'],
		properties: { prompt: { type: 'string' } },
	},
	outputSchema: {
		type: 'object',
		properties: { mesh_url: { type: 'string', format: 'file' } },
	},
}

const ACME_USD_MODEL: CatalogModel = {
	...ACME_MODEL,
	id: 'acme:draft-v1',
	name: 'Acme Draft v1',
	unitPrice: 0.03,
	unit: 'mesh',
	defaultCredits: null,
}

const HF_MODEL: CatalogModel = {
	...ACME_MODEL,
	id: 'hf:draw',
	provider: 'hf',
	name: 'HF Draw',
	defaultCredits: 4,
}

function makeAcmeProvider(account: AcmeAccount): Provider {
	return {
		id: `acme:${account.account}`,
		prefix: 'acme',
		prepare: async () => ({ request: {}, price: null }),
		measure: () => null,
		submit: async () => ({ kind: 'rejected', message: 'not used in test' }),
		poll: async () => ({ kind: 'waiting' }),
		recover: { kind: 'none' },
		balance: async () =>
			account.token
				? { kind: 'ok', usd: null, credits: 50, plan: 'studio' }
				: { kind: 'account', message: 'acme token missing' },
	}
}

const acmeVendor: Vendor = {
	prefix: 'acme',
	models: [ACME_MODEL],
	provider(account) {
		if (!isAcmeAccount(account)) throw new Error('expected acme account')
		return makeAcmeProvider(account)
	},
	async check(account): Promise<VendorCheckEntry> {
		if (!isAcmeAccount(account)) throw new Error('expected acme account')
		const id = `acme:${account.account}`
		if (!account.token) {
			return {
				id,
				status: 'error',
				reason: 'acme token is not set',
				action: 'Set token for acme in pica.config.ts.',
			}
		}
		return { id, status: 'ok' }
	},
	offlineCredentials: {
		kind: 'check',
		async confirm(accounts) {
			const hasToken = accounts.some(
				(each) => isAcmeAccount(each) && Boolean(each.token),
			)
			if (hasToken) return { ok: true }
			return {
				ok: false,
				message: 'No acme token can be read.',
				hint: 'Set token on your acme account in pica.config.ts.',
			}
		},
	},
	async explainUnpriced(context) {
		return {
			reason: `acme model "${context.model}" requires an enterprise quote`,
		}
	},
	usdPerCredit(account) {
		return isAcmeAccount(account) && account.usdPerCredit !== undefined
			? account.usdPerCredit
			: null
	},
	isModelId(bareId) {
		return /^[a-z0-9-]+$/u.test(bareId)
	},
	defaultCallUsd(model) {
		return model.unitPrice
	},
}

const ALL_VENDORS: readonly Vendor[] = [...BUILTIN_VENDORS, acmeVendor]

const tempDir = mkdtempSync(join(tmpdir(), 'pica-vendors-test-'))
afterAll(() => rmSync(tempDir, { recursive: true, force: true }))

describe('Vendor abstraction with a third runtime vendor', () => {
	test('built-in vendors bring no inline models today; a third vendor can bring its own', () => {
		for (const builtin of BUILTIN_VENDORS) {
			expect(builtin.models).toEqual([])
		}
		expect(acmeVendor.models).toEqual([ACME_MODEL])
	})

	test('bench, accounts, and config.check work for a third vendor without touching them', async () => {
		const good: AcmeAccount = {
			kind: 'acme',
			account: 'studio',
			token: 'tok_live',
			usdPerCredit: 0.02,
		}
		const missing: AcmeAccount = {
			kind: 'acme',
			account: 'empty',
			usdPerCredit: 0.02,
		}

		// providersOf
		const providers = providersOf({ providers: [good] }, ALL_VENDORS)
		expect(providers.map((each) => each.id)).toEqual(['acme:studio'])
		expect(providers[0]!.prefix).toBe('acme')

		// requireCredentials (offline confirmation)
		await expect(
			requireCredentials([good], 'acme', ALL_VENDORS),
		).resolves.toBeUndefined()
		await expect(
			requireCredentials([missing], 'acme', ALL_VENDORS),
		).rejects.toMatchObject({
			body: {
				code: 'KEY_MISSING',
				message: 'No acme token can be read.',
				hint: 'Set token on your acme account in pica.config.ts.',
			},
		})
		// A vendor without offline credential checks does not fail offline.
		await expect(
			requireCredentials([], 'hf', ALL_VENDORS),
		).resolves.toBeUndefined()

		// readAccounts
		const rows = await readAccounts({ providers: [good, missing] }, ALL_VENDORS)
		expect(rows).toEqual([
			{
				id: 'acme:studio',
				provider: 'acme',
				account: 'studio',
				priority: 1,
				plan: 'studio',
				balance_usd: null,
				credits: 50,
				usd_per_credit: 0.02,
				state: 'ready',
				trouble: null,
			},
			{
				id: 'acme:empty',
				provider: 'acme',
				account: 'empty',
				priority: 2,
				plan: null,
				balance_usd: null,
				credits: null,
				usd_per_credit: 0.02,
				state: 'refused',
				trouble: 'acme token missing',
			},
		])

		// config.check
		const checked = await checkVendorAccounts(
			[good, missing],
			AbortSignal.timeout(5_000),
			ALL_VENDORS,
		)
		expect(checked).toEqual([
			{ id: 'acme:studio', status: 'ok' },
			{
				id: 'acme:empty',
				status: 'error',
				reason: 'acme token is not set',
				action: 'Set token for acme in pica.config.ts.',
			},
		])
	})

	test('catalog schema, cache indexing, credit pricing in query, and similar-id suggestions honor the third vendor', async () => {
		// inspectSqlTables uses vendor.isModelId
		expect(
			inspectSqlTables(
				"SELECT id FROM models WHERE id IN ('acme:mesh-v1', 'acme:bad id')",
				ALL_VENDORS,
			).namedModelIds,
		).toEqual(['acme:mesh-v1'])

		// buildCatalogDbFile uses vendor.defaultCallUsd
		const cacheDir = mkdtempSync(join(tempDir, 'catalog-'))
		const snapshot: CatalogSnapshot = {
			version: 1,
			generatedAt: '2026-12-30T00:00:00.000Z',
			models: [ACME_MODEL, ACME_USD_MODEL, HF_MODEL],
		}
		const sha = 'c'.repeat(64)
		const dbPath = buildCatalogDbFile(snapshot, sha, cacheDir, ALL_VENDORS)
		writeCacheState(cacheDir, {
			sha256: sha,
			generatedAt: snapshot.generatedAt,
			checkedAt: Date.now(),
			missingCheckedAt: Date.now(),
			backoffUntil: null,
			consecutiveFailures: 0,
			lastError: null,
		})

		// executeQuery converts credit prices per vendor prefix without cross-talk
		const configuredAccounts: readonly (
			| AcmeAccount
			| { kind: 'hf'; account: string; usdPerCredit: number }
		)[] = [
			{ kind: 'acme', account: 'first', token: 'tok', usdPerCredit: 0.02 },
			{ kind: 'acme', account: 'second', token: 'tok', usdPerCredit: 0.99 },
			{ kind: 'hf', account: 'work', usdPerCredit: 0.05 },
		]
		const rates = usdPerCreditByVendor(configuredAccounts, ALL_VENDORS)
		expect(rates.get('acme')).toBe(0.02)
		expect(rates.get('hf')).toBe(0.05)

		const queried = await executeQuery(
			'SELECT id, default_usd FROM models ORDER BY id',
			{
				...catalogTestOptions({
					cacheDir,
					skipBackgroundRefresh: true,
				}),
				vendors: [
					...BUILTIN_VENDORS,
					{ ...acmeVendor, models: [], catalog: { kind: 'published' } },
				],
				usdPerCredit: async () => rates,
			},
		)
		expect(queried.rows).toEqual([
			{ id: 'acme:draft-v1', default_usd: 0.03 },
			{ id: 'acme:mesh-v1', default_usd: 0.2 },
			{ id: 'hf:draw', default_usd: 0.2 },
		])

		// similar.ts suggests the third vendor when prefix is omitted or written with a slash
		const bareMissing = modelNotFound(
			{ dbPath, generatedAt: snapshot.generatedAt },
			'mesh-v1',
			{ vendors: ALL_VENDORS },
		)
		expect(bareMissing.body).toMatchObject({ did_you_mean: ['acme:mesh-v1'] })

		const slashMissing = modelNotFound(
			{ dbPath, generatedAt: snapshot.generatedAt },
			'acme/mesh-v1',
			{ vendors: ALL_VENDORS },
		)
		expect(slashMissing.body).toMatchObject({
			did_you_mean: ['acme:mesh-v1'],
		})
	})

	test('plan-host asks the third vendor why a request cannot be priced', async () => {
		const account: AcmeAccount = {
			kind: 'acme',
			account: 'studio',
			token: 'tok_live',
			usdPerCredit: 0.02,
		}
		const record: CatalogModelRecord = {
			model: {
				id: ACME_MODEL.id,
				description: ACME_MODEL.description,
				task: ACME_MODEL.task,
				status: 'active',
				inputSchema: ACME_MODEL.inputSchema!,
				outputSchema: ACME_MODEL.outputSchema!,
			},
			provider: 'acme',
			category: ACME_MODEL.category,
			unitPrice: null,
			unit: null,
			defaultUsd: null,
			defaultCredits: null,
			quotable: false,
			generatedAt: '2026-12-30T00:00:00.000Z',
		}
		const env: PlanEnv = {
			config: {
				providers: [account],
				budget: { perRunUsd: 5, perDayUsd: 20, allowUnpriced: [] },
			},
			projectConfig: null,
			ledger: {
				current: () => null,
				request: () => null,
				file: () => null,
				fileFrom: () => null,
				spentSince: () => 0,
			},
			files: { pathOf: () => null },
			providers: providersOf({ providers: [account] }, ALL_VENDORS),
			vendors: ALL_VENDORS,
			describe: async () => record,
		}
		const state: PlanState = {
			env: null,
			steps: [],
			stopped: null,
			stopController: new AbortController(),
			recorder: null,
			finished: false,
		}
		const code = `await generate('acme:mesh-v1', { prompt: 'a wooden chair' })`
		await runTurn({
			root: 'pica',
			code,
			host: createPlanHost(tempDir, state, {
				code,
				record: false,
				openEnv: async () => env,
			}),
		})
		const report = formatPlanReport(state)
		expect(report).toContain(
			'acme model "mesh-v1" requires an enterprise quote',
		)
	})
})
