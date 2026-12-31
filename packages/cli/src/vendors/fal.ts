import { externalAdvice, externalRateCard } from '@celados/pica-core/pricing'
import {
	detailOf,
	isValidEndpoint,
	sanitizeError,
} from '@celados/pica-fal/client'
import {
	defaultCallUsd,
	formatExternalPrice,
	hasPricingSupplement,
} from '@celados/pica-fal/pricing'
import { createFalProvider } from '@celados/pica-fal/provider'
import * as v from 'valibot'

import type { Vendor, VendorAccount, VendorCheckEntry } from './vendor.ts'

import { FalProviderSchema } from '../config/define.ts'
import { mask, placeOf, readSecret } from '../secrets.ts'

const FAL_CHECK_URL =
	'https://api.fal.ai/v1/models/pricing?endpoint_id=fal-ai/flux/schnell'

type FalProviderAccount = v.InferOutput<typeof FalProviderSchema>

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error)

function asFalAccount(account: VendorAccount): FalProviderAccount {
	const parsed = v.safeParse(FalProviderSchema, account)
	if (!parsed.success) {
		throw new Error(`Invalid fal account "${account.account}".`)
	}
	return parsed.output
}

const readKey = async (account: FalProviderAccount) =>
	await readSecret(account.apiKey, AbortSignal.timeout(30_000))

async function firstFalKey(
	accounts: readonly VendorAccount[],
): Promise<string> {
	const reasons: string[] = []
	for (const raw of accounts) {
		if (raw.kind !== 'fal') continue
		const account = asFalAccount(raw)
		try {
			return await readKey(account)
		} catch (error) {
			reasons.push(messageOf(error))
		}
	}
	throw new Error(reasons.join(' ') || 'No account is configured for fal.')
}

async function checkFalAccount(
	raw: VendorAccount,
	signal: AbortSignal,
): Promise<VendorCheckEntry> {
	const account = asFalAccount(raw)
	const id = `fal:${account.account}`
	let apiKey: string
	try {
		apiKey = await readSecret(account.apiKey, signal)
	} catch (error) {
		return {
			id,
			status: 'error',
			reason: mask(messageOf(error)),
			action: `Set the secret at ${placeOf(account.apiKey)}, or update apiKey in pica.config.ts (env:, file: or latch://).`,
		}
	}

	try {
		const response = await fetch(FAL_CHECK_URL, {
			headers: { Authorization: `Key ${apiKey}` },
			signal,
			redirect: 'error',
		})
		if (response.ok) return { id, status: 'ok' }
		const text = await response.text().catch(() => '')
		const detail = sanitizeError(detailOf(text), apiKey)
		if (response.status === 401 || response.status === 403) {
			return {
				id,
				status: 'error',
				reason: mask(
					detail
						? `fal refused the key (HTTP ${response.status}): ${detail}`
						: `fal refused the key (HTTP ${response.status})`,
				),
				action: `Replace the key at ${placeOf(account.apiKey)} and run \`pica config.check\`.`,
			}
		}
		return {
			id,
			status: 'error',
			reason: mask(
				detail
					? `fal pricing read failed (HTTP ${response.status}): ${detail}`
					: `fal pricing read failed (HTTP ${response.status})`,
			),
			action: 'Check network access to api.fal.ai and run `pica config.check`.',
		}
	} catch (error) {
		return {
			id,
			status: 'error',
			reason: mask(sanitizeError(error, apiKey)),
			action: 'Check network access to api.fal.ai and run `pica config.check`.',
		}
	}
}

export const falVendor: Vendor = {
	prefix: 'fal',
	models: [],
	provider(raw) {
		const account = asFalAccount(raw)
		return createFalProvider({
			account: account.account,
			apiKey: async () => await readKey(account),
		})
	},
	check: checkFalAccount,
	offlineCredentials: {
		kind: 'check',
		async confirm(accounts) {
			try {
				await firstFalKey(accounts)
				return { ok: true }
			} catch (error) {
				return {
					ok: false,
					message: messageOf(error),
					hint: 'Set it, or point apiKey in pica.config.ts at it (env:, file: or latch://).',
				}
			}
		},
	},
	async explainUnpriced(context) {
		if (hasPricingSupplement(context.model)) {
			return { reason: 'pricing supplement does not cover these parameters' }
		}
		try {
			await firstFalKey(context.accounts)
		} catch (error) {
			return {
				reason: mask(
					error instanceof Error
						? error.message
						: 'API key unavailable for live pricing',
				),
				unread: true,
			}
		}
		if (!context.listPrice) return { reason: 'provider published no price' }
		const price = { ...context.listPrice, currency: 'USD' }
		const card = externalRateCard({
			endpoint: context.model,
			price,
			now: new Date(),
		})
		const billed = `billed by ${price.unit} (${formatExternalPrice(price)})`
		return { reason: card ? `${billed}: ${externalAdvice(card)}` : billed }
	},
	usdPerCredit: () => null,
	isModelId: isValidEndpoint,
	defaultCallUsd(model) {
		return defaultCallUsd({
			endpoint: model.id.slice('fal:'.length),
			unitPrice: model.unitPrice,
			unit: model.unit,
			inputSchema: model.inputSchema ?? undefined,
		})
	},
}
