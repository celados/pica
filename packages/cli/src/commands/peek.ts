import { defineBase, domainError } from '@celados/argc'
import { closestName } from '@celados/pica-core/schema'
import { renderSpecs } from '@celados/pica-core/spec'
import {
	fetchPricing,
	isValidEndpoint,
	searchModels,
	type FetchLike,
} from '@celados/pica-fal/client'
import {
	formatExternalPrice,
	SUPPLEMENTED_ENDPOINTS,
} from '@celados/pica-fal/pricing'
import { createFalProvider } from '@celados/pica-fal/provider'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

import { loadConfig } from '../config/load.ts'
import { readSecret } from '../secrets.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

function parseModelTarget(raw: string): { prefix: 'fal'; endpoint: string } {
	if (raw.startsWith('fal:')) {
		const endpoint = raw.slice('fal:'.length)
		if (isValidEndpoint(endpoint)) return { prefix: 'fal', endpoint }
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
		hint: 'Pass one or more `fal:<endpoint>` ids, e.g. `pica peek fal:bytedance/seedream/v5.5/text-to-image`.',
	})
}

export async function suggestSimilar(
	endpoint: string,
	apiKey: string | undefined,
	fetchImpl: FetchLike | undefined,
	signal: AbortSignal,
): Promise<string[]> {
	const suggestions: string[] = []
	try {
		const query = endpoint.split('/').slice(-2).join(' ')
		const found = await searchModels(
			apiKey || undefined,
			{ query, limit: 5 },
			{ fetch: fetchImpl, signal },
		)
		for (const item of found) {
			if (!suggestions.includes(item.id)) suggestions.push(item.id)
		}
	} catch {
		// Fall back to offline known endpoints below.
	}
	if (suggestions.length === 0) {
		const near = closestName(endpoint, SUPPLEMENTED_ENDPOINTS)
		if (near) suggestions.push(`fal:${near}`)
	}
	return suggestions.slice(0, 5)
}

type PeekOptions = {
	apiKey?: string
	fetch?: FetchLike
	signal?: AbortSignal
}

export async function peekModels(
	models: readonly string[],
	options: PeekOptions = {},
): Promise<string> {
	const apiKey = options.apiKey ?? ''
	const signal = options.signal ?? AbortSignal.timeout(20_000)
	const targets = models.map(parseModelTarget)
	const provider = createFalProvider({
		account: 'peek',
		apiKey,
		fetch: options.fetch,
	})

	const results = await Promise.all(
		targets.map(async (target, index) => {
			const raw = models[index]!
			const [described, livePrice] = await Promise.all([
				provider.describe(target.endpoint, signal),
				apiKey
					? fetchPricing(target.endpoint, apiKey, {
							fetch: options.fetch,
							signal,
						}).catch(() => null)
					: Promise.resolve(null),
			])
			return { raw, target, described, livePrice }
		}),
	)

	const missing = results.find((entry) => entry.described === null)
	if (missing) {
		const suggestions = await suggestSimilar(
			missing.target.endpoint,
			apiKey || undefined,
			options.fetch,
			signal,
		)
		const hint =
			suggestions.length > 0
				? `Try one of: ${suggestions.join(', ')}.`
				: `Verify the endpoint id on https://fal.ai/models (expected \`fal:<owner>/<model>\`).`
		throw domainError('MODEL_NOT_FOUND', `Model not found: ${missing.raw}`, {
			hint,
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

/** Types need no key, only the price does: without one it is left out. */
async function priceKey(): Promise<string> {
	try {
		const { config } = await loadConfig(process.cwd())
		return await readSecret(
			config.providers[0]!.apiKey,
			AbortSignal.timeout(10_000),
		)
	} catch {
		return ''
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
				v.description('One or more model ids, e.g. `fal:<endpoint>`.'),
			),
		}),
		positional: ['models'],
	},
	async (ctx) => {
		return await peekModels(ctx.input.models, { apiKey: await priceKey() })
	},
)
