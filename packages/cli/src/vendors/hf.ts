import {
	createHiggsfieldProvider,
	probeHiggsfield,
} from '@celados/pica-higgsfield/provider'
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
	const outcome = await probeHiggsfield(call, signal)
	if (outcome.kind === 'ok') return { id, status: 'ok' }
	const accountHint = `Higgsfield account "${account.account}" in mcpx (\`mcpx account.list "{ server: 'higgsfield' }"\`), then run \`pica config.check\`.`
	const action =
		outcome.kind === 'not_run'
			? {
					auth: `Sign in to ${accountHint}`,
					missing:
						'Install `mcpx` and configure the `higgsfield` MCP server, then run `pica config.check`.',
					connect:
						'Check mcpx and network access, then run `pica config.check`.',
					invalid: `Check Higgsfield account "${account.account}" in pica.config.ts.`,
				}[outcome.reason]
			: `Check ${accountHint}`
	return { id, status: 'error', reason: mask(outcome.message), action }
}

export const hfVendor: Vendor = {
	prefix: 'hf',
	models: [],
	catalog: { kind: 'published' },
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
