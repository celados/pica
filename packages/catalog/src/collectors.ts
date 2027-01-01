import type { CatalogModel } from '@celados/pica-core/catalog'
import type { FetchLike } from '@celados/pica-fal/client'
import type { McpCall } from '@celados/pica-mcpx/transport'

import { collectFalCatalogIncremental } from '@celados/pica-fal/catalog'
import { collectHiggsfieldCatalogIncremental } from '@celados/pica-higgsfield/catalog'

export type CollectionOptions = {
	falApiKey?: string
	falFetch?: FetchLike
	hfCall?: McpCall
	reestimateAll?: boolean
	concurrency?: number
	paceMs?: number
	maxWaitMs?: number
	now?: () => Date
	signal?: AbortSignal
	onProgress?: (message: string) => void
}

export const collectors = {
	fal(options: CollectionOptions, previous: readonly CatalogModel[]) {
		return collectFalCatalogIncremental({
			previous,
			apiKey: options.falApiKey,
			fetch: options.falFetch,
			signal: options.signal,
			concurrency: options.concurrency,
			paceMs: options.paceMs,
			maxWaitMs: options.maxWaitMs,
			now: options.now,
			onProgress: (ev) => {
				if (ev.phase === 'list') {
					options.onProgress?.(`  [fal list] ${ev.done} active models`)
				} else if (
					ev.done === ev.total ||
					ev.done % 200 < (ev.phase === 'openapi' ? 10 : 50)
				) {
					options.onProgress?.(
						`  [fal ${ev.phase}] ${ev.done}/${ev.total ?? '?'}`,
					)
				}
			},
		})
	},
	hf(options: CollectionOptions, previous: readonly CatalogModel[]) {
		if (!options.hfCall) {
			throw new Error('Higgsfield transport is required for --only hf.')
		}
		return collectHiggsfieldCatalogIncremental({
			previous,
			call: options.hfCall,
			signal: options.signal,
			concurrency: options.concurrency,
			paceMs: options.paceMs,
			reestimateAll: options.reestimateAll,
			now: options.now,
			onProgress: (ev) => {
				if (ev.phase === 'list') {
					options.onProgress?.(`  [hf list] ${ev.done} models`)
				} else if (ev.done === ev.total || ev.done % 25 === 0) {
					options.onProgress?.(
						`  [hf ${ev.phase}] ${ev.done}/${ev.total ?? '?'}`,
					)
				}
			},
		})
	},
}
