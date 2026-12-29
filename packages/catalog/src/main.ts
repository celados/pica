import { mcpxCall } from '@celados/pica-higgsfield/mcpx'

import {
	parseBuildArgs,
	publishCatalog,
	publishSeedDirectory,
	readSeedDir,
} from './build.ts'
import { R2CatalogStore } from './store.ts'

function readR2StoreFromEnv(): R2CatalogStore | null {
	const endpoint = process.env.R2_ENDPOINT?.trim() ?? ''
	const bucket = process.env.R2_BUCKET?.trim() ?? ''
	const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim() ?? ''
	const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim() ?? ''
	if (!endpoint && !bucket && !accessKeyId && !secretAccessKey) return null
	if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
		throw new Error(
			'Incomplete R2 configuration: set R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY.',
		)
	}
	return new R2CatalogStore({
		endpoint,
		bucket,
		accessKeyId,
		secretAccessKey,
	})
}

function formatIds(label: string, ids: readonly string[]): string {
	if (ids.length === 0) return `${label}: 0`
	const preview = ids.slice(0, 15).join(', ')
	const rest = ids.length > 15 ? ` (+${ids.length - 15} more)` : ''
	return `${label}: ${ids.length} (${preview}${rest})`
}

async function main(): Promise<void> {
	const args = parseBuildArgs(process.argv.slice(2))
	const falApiKey = process.env.FAL_KEY?.trim() || undefined
	const hfAccount = process.env.HF_ACCOUNT?.trim() || undefined
	const baseUrl = process.env.PICA_CATALOG_BASE_URL?.trim() || undefined
	const forbiddenValues = [
		hfAccount,
		falApiKey,
		process.env.R2_ACCESS_KEY_ID?.trim(),
		process.env.R2_SECRET_ACCESS_KEY?.trim(),
	].filter((v): v is string => Boolean(v))

	const store = readR2StoreFromEnv()

	if (args.publishDir) {
		if (!store) {
			throw new Error(
				'--publish-dir requires R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY.',
			)
		}
		const res = await publishSeedDirectory({
			dir: args.publishDir,
			store,
			baseUrl,
			forbiddenValues,
		})
		console.error(
			`Published seed ${res.sha256}.json.zst (${(res.size / 1024).toFixed(1)} KB): ${JSON.stringify(res.models)}`,
		)
		return
	}

	if (!args.dryRun && !store) {
		throw new Error(
			'R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY are required unless --dry-run is passed.',
		)
	}
	if (args.vendors.includes('hf') && !hfAccount) {
		throw new Error(
			'HF_ACCOUNT is required for --only hf (e.g. HF_ACCOUNT=<account> bun run packages/catalog/src/main.ts --only hf).',
		)
	}

	const seed = args.seedDir ? readSeedDir(args.seedDir) : null
	const started = performance.now()
	const result = await publishCatalog({
		vendors: args.vendors,
		store: args.dryRun ? (args.seedDir ? null : store) : store,
		initialSnapshot: seed?.snapshot ?? null,
		baseUrl,
		falApiKey,
		...(args.vendors.includes('hf') && hfAccount
			? { hfCall: mcpxCall({ account: hfAccount }) }
			: {}),
		forbiddenValues,
		dryRun: args.dryRun,
		force: args.force,
		outDir: args.outDir,
		onProgress: (msg) => console.error(msg),
	})

	const elapsedSec = ((performance.now() - started) / 1000).toFixed(1)
	const jsonKb = (
		new TextEncoder().encode(result.packed.jsonText).byteLength / 1024
	).toFixed(1)
	const zstKb = (result.packed.zstdBytes.byteLength / 1024).toFixed(1)
	console.error(formatIds('added', result.diff.added))
	console.error(formatIds('changed', result.diff.changed))
	console.error(formatIds('gone', result.diff.gone))
	console.error(
		`${result.published ? 'Published' : args.dryRun ? 'Dry-run complete' : 'No changes'} in ${elapsedSec}s: sha256=${result.packed.sha256.slice(0, 12)} json=${jsonKb} KB zstd=${zstKb} KB models=${JSON.stringify(result.packed.manifest.models)}${result.pruned.length > 0 ? ` pruned=${result.pruned.length}` : ''}`,
	)
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error))
		process.exit(1)
	})
}
