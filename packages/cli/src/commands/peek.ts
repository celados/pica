import type { Provider } from '@celados/pica-core/provider'

import { defineBase, domainError } from '@celados/argc'
import { renderSpecs } from '@celados/pica-core/spec'
import {
	fetchPricing,
	isValidEndpoint,
	type FetchLike,
} from '@celados/pica-fal/client'
import { formatExternalPrice } from '@celados/pica-fal/pricing'
import { createFalProvider } from '@celados/pica-fal/provider'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

import { askInOrder, falKeyOf, providersOf } from '../bench.ts'
import { loadConfig } from '../config/load.ts'
import { similarModels } from '../similar.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

type Target = { prefix: 'fal' | 'hf'; name: string }

function parseModelTarget(raw: string): Target {
	if (raw.startsWith('hf:')) return { prefix: 'hf', name: raw.slice(3) }
	if (raw.startsWith('fal:')) {
		const endpoint = raw.slice('fal:'.length)
		if (isValidEndpoint(endpoint)) return { prefix: 'fal', name: endpoint }
		throw domainError('MODEL_NOT_FOUND', `Invalid fal endpoint: ${raw}`, {
			hint: 'Expected `fal:<owner>/<model>` (e.g. `fal:bytedance/seedream/v5.5/text-to-image`).',
		})
	}
	if (raw.startsWith('fal/')) {
		const fixed = `fal:${raw.slice('fal/'.length)}`
		throw domainError('MODEL_NOT_FOUND', `Unknown model format: ${raw}`, {
			hint: `Use a colon provider prefix instead of a slash: \`pica peek ${fixed}\`.`,
			did_you_mean: [fixed],
		})
	}
	if (!raw.includes(':') && isValidEndpoint(raw)) {
		const fixed = `fal:${raw}`
		throw domainError('MODEL_NOT_FOUND', `Missing provider prefix: ${raw}`, {
			hint: `Prefix fal endpoints with \`fal:\`: \`pica peek ${fixed}\`.`,
			did_you_mean: [fixed],
		})
	}
	throw domainError('MODEL_NOT_FOUND', `Unsupported model id: ${raw}`, {
		hint: 'A model id is `fal:<endpoint>` or `hf:<model>`, e.g. `pica peek fal:bytedance/seedream/v5.5/text-to-image`.',
	})
}

type PeekOptions = {
	apiKey?: string
	/** The configured Higgsfield accounts. */
	higgsfield?: Provider[]
	fetch?: FetchLike
	signal?: AbortSignal
}

export async function peekModels(
	models: readonly string[],
	options: PeekOptions = {},
): Promise<string> {
	const apiKey = options.apiKey ?? ''
	const signal = options.signal ?? AbortSignal.timeout(20_000)
	const fal = createFalProvider({
		account: 'peek',
		apiKey,
		fetch: options.fetch,
	})
	const targets = models.map((raw) => {
		const target = parseModelTarget(raw)
		const accounts =
			target.prefix === 'fal' ? [fal] : (options.higgsfield ?? [])
		if (accounts.length === 0)
			throw domainError(
				'PROVIDER_MISSING',
				`No Higgsfield account is configured for ${raw}.`,
				{
					hint: 'Add higgsfield({ account, usdPerCredit }) to pica.config.ts: pica @doc.peek config.d.ts',
				},
			)
		return { raw, ...target, accounts }
	})

	const results = await Promise.all(
		targets.map(async (target) => {
			const [{ described, provider }, livePrice] = await Promise.all([
				askInOrder(target.accounts, async (provider) => ({
					provider,
					described: await provider.describe(target.name, signal),
				})),
				apiKey && target.prefix === 'fal'
					? fetchPricing(target.name, apiKey, {
							fetch: options.fetch,
							signal,
						}).catch(() => null)
					: Promise.resolve(null),
			])
			return { ...target, provider, described, livePrice }
		}),
	)

	const missing = results.find((entry) => entry.described === null)
	if (missing) {
		const suggestions = await similarModels(missing.raw, missing.provider, {
			apiKey,
			fetch: options.fetch,
			signal,
		})
		throw domainError('MODEL_NOT_FOUND', `Model not found: ${missing.raw}`, {
			hint:
				suggestions.length > 0
					? `Try one of: ${suggestions.join(', ')}.`
					: 'Find models with `pica query --help`.',
			...(suggestions.length > 0 ? { did_you_mean: suggestions } : {}),
		})
	}

	const prices = new Map<string, string | null>()
	const specs = results.map((entry) => {
		const model = entry.described!
		if (entry.livePrice) {
			prices.set(model.id, formatExternalPrice(entry.livePrice))
		}
		return model
	})

	return renderSpecs(specs, { prices })
}

/** The types of fal need no account, only its price does: without one it is left out. */
async function accounts(models: readonly string[]): Promise<PeekOptions> {
	try {
		const { config } = await loadConfig(process.cwd())
		return {
			apiKey: await falKeyOf(config).catch(() => ''),
			higgsfield: providersOf(config).filter((each) => each.prefix === 'hf'),
		}
	} catch (error) {
		if (models.some((id) => id.startsWith('hf:'))) throw error
		return {}
	}
}

export default base.command(
	{
		description:
			"One or more models' native params and response types as TypeScript.",
		examples: [
			'pica peek fal:bytedance/seedream/v5.5/text-to-image',
			'pica peek fal:bytedance/seedream/v5.5/text-to-image fal:fal-ai/recraft/vectorize',
		],
		input: v.object({
			models: v.pipe(
				v.array(v.pipe(v.string(), v.minLength(1))),
				v.minLength(1),
				v.description(
					'One or more model ids: `fal:<endpoint>` or `hf:<model>`.',
				),
			),
		}),
		positional: ['models'],
	},
	async (ctx) => {
		return await peekModels(ctx.input.models, await accounts(ctx.input.models))
	},
)
