import { defineBase, domainError, group } from '@celados/argc'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { resolve } from 'node:path'
import * as v from 'valibot'

import { readConfig } from '../bench.ts'
import { atomicWriteFile, isCatalogOffline } from '../catalog/cache.ts'
import { collectCatalog } from '../catalog/source.ts'
import { mask } from '../secrets.ts'
import { vendorOf } from '../vendors/vendor.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

export default group(
	{ description: 'Build a model catalog for your own team' },
	{
		export: base.command(
			{
				description:
					'Run one HTTP extension’s free collector and atomically replace a local JSON file. No uploads or generation. Check the file for private data before sharing it.',
				input: v.object({
					provider: v.pipe(
						v.string(),
						v.nonEmpty(),
						v.description('Provider prefix with a catalog.collect function.'),
					),
					out: v.pipe(
						v.string(),
						v.endsWith('.json'),
						v.description('Destination .json file in an existing directory.'),
					),
				}),
			},
			async (ctx) => {
				const { provider, out } = ctx.input
				const { config, vendors } = await readConfig(process.cwd())
				const source = vendorOf(vendors, provider)?.catalog
				const accounts = config.providers.filter((a) => a.kind === provider)
				if (!accounts.length || source?.kind !== 'collect')
					throw domainError(
						'COLLECTOR_MISSING',
						`No configured collector for ${provider}.`,
						{
							hint: 'Use a provider with catalog.collect in pica.config.ts. See pica @doc.peek extension.md.',
						},
					)
				if (isCatalogOffline())
					throw domainError(
						'CATALOG_UNAVAILABLE',
						'PICA_OFFLINE disables collection.',
						{ hint: 'Unset PICA_OFFLINE to refresh the file.' },
					)
				const notices: string[] = []
				let data: string
				let count: number
				try {
					const raw = await collectCatalog(
						source,
						accounts,
						AbortSignal.timeout(60_000),
					)
					const entries = source.entries(raw, (message) =>
						notices.push(message),
					)
					data = JSON.stringify(entries) + '\n'
					count = entries.length
				} catch {
					throw domainError(
						'CATALOG_UNAVAILABLE',
						`Could not collect a valid catalog for ${provider}.`,
						{
							hint: 'Check catalog.collect and the configured accounts. The destination was left untouched.',
						},
					)
				}
				if (mask(data) !== data)
					throw domainError(
						'CATALOG_PRIVATE',
						'A credential was found in the catalog.',
						{ hint: 'Remove it from catalog.collect before exporting.' },
					)
				try {
					atomicWriteFile(resolve(out), data)
				} catch {
					throw domainError('CATALOG_WRITE_FAILED', `Could not write ${out}.`, {
						hint: 'Use an existing writable directory and a .json filename.',
					})
				}
				return {
					provider,
					models: count,
					out,
					...(notices.length ? { notices } : {}),
				}
			},
		),
	},
)
