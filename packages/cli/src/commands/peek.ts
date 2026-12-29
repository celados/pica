import { defineBase, domainError } from '@celados/argc'
import { isValidEndpoint } from '@celados/pica-fal/client'
import { isValidHiggsfieldModel } from '@celados/pica-higgsfield/schema'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

import {
	checkCatalogForMissing,
	ensureCatalogDb,
	formatCatalogAge,
	maybeSpawnBackgroundRefresh,
	type EnsureCatalogOptions,
} from '../catalog/cache.ts'
import { lookupCatalogModel, renderCatalogSpec } from '../catalog/db.ts'
import { similarModelsInCatalog } from '../similar.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

function validateModelId(raw: string): string {
	if (raw.startsWith('hf:')) {
		const name = raw.slice(3)
		if (isValidHiggsfieldModel(name)) return raw
		throw domainError('MODEL_NOT_FOUND', `Invalid Higgsfield model: ${raw}`, {
			hint: 'Expected `hf:<model>` (e.g. `hf:nano_banana_3`), never `hf:auto`.',
		})
	}
	if (raw.startsWith('fal:')) {
		const endpoint = raw.slice('fal:'.length)
		if (isValidEndpoint(endpoint)) return raw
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
	catalog?: EnsureCatalogOptions & {
		checkIntervalMs?: number
		missingCooldownMs?: number
		skipBackgroundRefresh?: boolean
	}
}

/**
 * Renders one or more models' TypeScript signatures strictly from the local
 * model catalog (no API key, no account, no vendor network calls). If an id is
 * absent locally, checks `latest.json` once (rate-limited to 1/min) before
 * reporting `MODEL_NOT_FOUND` with local suggestions and the catalog's age.
 */
export async function peekModels(
	models: readonly string[],
	options: PeekOptions = {},
): Promise<string> {
	const ids = models.map(validateModelId)
	const ensured = await ensureCatalogDb(options.catalog)

	let records = ids.map((id) => ({
		id,
		record: lookupCatalogModel(ensured.dbPath, id),
	}))

	if (records.some((entry) => entry.record === null)) {
		const refreshed = await checkCatalogForMissing({
			cacheDir: ensured.cacheDir,
			baseUrl: options.catalog?.baseUrl,
			tableVersion: options.catalog?.tableVersion,
			fetch: options.catalog?.fetch,
			now: options.catalog?.now,
			cooldownMs: options.catalog?.missingCooldownMs,
		})
		if (refreshed.updated) {
			records = ids.map((id) => ({
				id,
				record: lookupCatalogModel(ensured.dbPath, id),
			}))
		}
	}

	const missing = records.find((entry) => entry.record === null)
	if (missing) {
		const suggestions = similarModelsInCatalog(ensured.dbPath, missing.id)
		const age = formatCatalogAge(
			ensured.generatedAt,
			options.catalog?.now?.() ?? Date.now(),
		)
		const ageNote = `Catalog snapshot: ${ensured.generatedAt ?? 'unknown'} (${age}).`
		throw domainError('MODEL_NOT_FOUND', `Model not found: ${missing.id}`, {
			hint:
				suggestions.length > 0
					? `Try one of: ${suggestions.join(', ')}. ${ageNote}`
					: `Find models with \`pica query --help\`. ${ageNote}`,
			...(suggestions.length > 0 ? { did_you_mean: suggestions } : {}),
		})
	}

	if (!options.catalog?.skipBackgroundRefresh) {
		maybeSpawnBackgroundRefresh({
			cacheDir: ensured.cacheDir,
			now: options.catalog?.now,
			checkIntervalMs: options.catalog?.checkIntervalMs,
		})
	}

	return records.map((entry) => renderCatalogSpec(entry.record!)).join('\n\n')
}

export default base.command(
	{
		description:
			"One or more models' native params and response types as TypeScript (from the local catalog; no key or account needed).",
		examples: [
			'pica peek fal:bytedance/seedream/v5.5/text-to-image',
			'pica peek fal:bytedance/seedream/v5.5/text-to-image hf:nano_banana_3',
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
	async (ctx) => await peekModels(ctx.input.models),
)
