import { createHiggsfieldProvider } from '@celados/pica-higgsfield/provider'
import { isValidHiggsfieldModel } from '@celados/pica-higgsfield/schema'
import { mcpxCall } from '@celados/pica-mcpx'
import * as v from 'valibot'

import type { Vendor, VendorAccount, VendorCheckEntry } from './vendor.ts'

import { HiggsfieldProviderSchema } from '../config/define.ts'
import { mask } from '../secrets.ts'

type HiggsfieldProviderAccount = v.InferOutput<typeof HiggsfieldProviderSchema>

function asHiggsfieldAccount(
	account: VendorAccount,
): HiggsfieldProviderAccount {
	const parsed = v.safeParse(HiggsfieldProviderSchema, account)
	if (!parsed.success) {
		throw new Error(`Invalid Higgsfield account "${account.account}".`)
	}
	return parsed.output
}

async function checkHiggsfieldAccount(
	raw: VendorAccount,
	signal: AbortSignal,
): Promise<VendorCheckEntry> {
	const account = asHiggsfieldAccount(raw)
	const id = `hf:${account.account}`
	const call = mcpxCall({ server: 'higgsfield', account: account.account })
	const outcome = await call(
		'models_explore',
		{ action: 'list', limit: 1 },
		signal,
	)
	if (outcome.kind === 'ok') return { id, status: 'ok' }
	if (outcome.kind === 'not_run') {
		switch (outcome.reason) {
			case 'auth':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action: `Sign in to Higgsfield account "${account.account}" in mcpx (\`mcpx account.list "{ server: 'higgsfield' }"\`), then run \`pica config.check\`.`,
				}
			case 'missing':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action:
						'Install `mcpx` and configure the `higgsfield` MCP server, then run `pica config.check`.',
				}
			case 'connect':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action:
						'Check mcpx and network access, then run `pica config.check`.',
				}
			case 'invalid':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action: `Check Higgsfield account "${account.account}" in pica.config.ts.`,
				}
			default: {
				const _exhaustive: never = outcome.reason
				return _exhaustive
			}
		}
	}
	return {
		id,
		status: 'error',
		reason: mask(outcome.message),
		action: `Check Higgsfield account "${account.account}" in mcpx (\`mcpx account.list "{ server: 'higgsfield' }"\`), then run \`pica config.check\`.`,
	}
}

export const hfVendor: Vendor = {
	prefix: 'hf',
	models: [],
	provider(raw) {
		const account = asHiggsfieldAccount(raw)
		return createHiggsfieldProvider({
			account: account.account,
			call: mcpxCall({ server: 'higgsfield', account: account.account }),
			usdPerCredit: account.usdPerCredit,
		})
	},
	check: checkHiggsfieldAccount,
	offlineCredentials: { kind: 'none' },
	explainUnpriced: async () => ({
		reason: 'provider could not price this request',
	}),
	usdPerCredit: (raw) => asHiggsfieldAccount(raw).usdPerCredit,
	isModelId: isValidHiggsfieldModel,
	defaultCallUsd(model, usdPerCredit) {
		return model.defaultCredits !== null && usdPerCredit !== null
			? Number((model.defaultCredits * usdPerCredit).toFixed(6))
			: null
	},
}
