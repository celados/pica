import type { Provider } from '@celados/pica-core/provider'

import { closestName } from '@celados/pica-core/schema'
import { searchModels, type FetchLike } from '@celados/pica-fal/client'
import { SUPPLEMENTED_ENDPOINTS } from '@celados/pica-fal/pricing'
import { mcpxCall } from '@celados/pica-higgsfield/mcpx'
import { suggestHiggsfieldModels } from '@celados/pica-higgsfield/provider'

type Options = { apiKey?: string; fetch?: FetchLike; signal: AbortSignal }

async function similarFalModels(
	endpoint: string,
	options: Options,
): Promise<string[]> {
	const query = endpoint.split('/').slice(-2).join(' ')
	const found = await searchModels(
		options.apiKey || undefined,
		{ query, limit: 5 },
		{ fetch: options.fetch, signal: options.signal },
	).catch(() => [])
	const ids = [...new Set(found.map((item) => item.id))]
	if (ids.length > 0) return ids
	const near = closestName(endpoint, SUPPLEMENTED_ENDPOINTS)
	return near ? [`fal:${near}`] : []
}

/** Full ids that exist and look like one that does not, best first. */
export async function similarModels(
	id: string,
	provider: Pick<Provider, 'id' | 'prefix'>,
	options: Options,
): Promise<string[]> {
	const name = id.slice(provider.prefix.length + 1)
	if (provider.prefix === 'fal') return await similarFalModels(name, options)
	return await suggestHiggsfieldModels(
		mcpxCall({ account: provider.id.slice(provider.prefix.length + 1) }),
		name.replaceAll('_', ' '),
		options.signal,
	)
}
