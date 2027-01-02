import type { McpCall } from '@celados/pica-mcpx/transport'

import {
	misfitsOf,
	rehearseHiggsfield,
} from '@celados/pica-higgsfield/rehearsal'
import { mcpxCall } from '@celados/pica-mcpx'

import {
	parseBuildArgs,
	publishCatalog,
	publishSeedDirectory,
	readSeedDir,
} from './build.ts'
import {
	createHiggsfieldHttpCall,
	type HiggsfieldHttpSession,
} from './hf-mcp.ts'
import {
	decryptTokenRecord,
	parseEncryptionKey,
	R2TokenStore,
	resolveHiggsfieldAccessToken,
	signInHiggsfield,
} from './hf-token.ts'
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

function readHfTokenConfigFromEnv(): {
	store: R2TokenStore
	encryptionKey: Uint8Array
	secrets: string[]
} | null {
	const bucket = process.env.HF_TOKEN_R2_BUCKET?.trim() ?? ''
	const accessKeyId = process.env.HF_TOKEN_R2_ACCESS_KEY_ID?.trim() ?? ''
	const secretAccessKey =
		process.env.HF_TOKEN_R2_SECRET_ACCESS_KEY?.trim() ?? ''
	const rawKey = process.env.HF_TOKEN_KEY?.trim() ?? ''
	const explicitEndpoint = process.env.HF_TOKEN_R2_ENDPOINT?.trim() ?? ''
	if (
		!bucket &&
		!accessKeyId &&
		!secretAccessKey &&
		!rawKey &&
		!explicitEndpoint
	) {
		return null
	}
	const endpoint = explicitEndpoint || (process.env.R2_ENDPOINT?.trim() ?? '')
	if (!endpoint || !bucket || !accessKeyId || !secretAccessKey || !rawKey) {
		throw new Error(
			'Incomplete Higgsfield token configuration: set HF_TOKEN_R2_ENDPOINT (or R2_ENDPOINT), HF_TOKEN_R2_BUCKET, HF_TOKEN_R2_ACCESS_KEY_ID, HF_TOKEN_R2_SECRET_ACCESS_KEY, and HF_TOKEN_KEY.',
		)
	}
	const objectKey = process.env.HF_TOKEN_R2_KEY?.trim() || undefined
	return {
		store: new R2TokenStore({
			endpoint,
			bucket,
			...(objectKey ? { key: objectKey } : {}),
			accessKeyId,
			secretAccessKey,
		}),
		encryptionKey: parseEncryptionKey(rawKey),
		secrets: [accessKeyId, secretAccessKey, rawKey],
	}
}

function formatIds(label: string, ids: readonly string[]): string {
	if (ids.length === 0) return `${label}: 0`
	const preview = ids.slice(0, 15).join(', ')
	const rest = ids.length > 15 ? ` (+${ids.length - 15} more)` : ''
	return `${label}: ${ids.length} (${preview}${rest})`
}

async function runHfLogin(): Promise<void> {
	const tokenCfg = readHfTokenConfigFromEnv()
	if (!tokenCfg) {
		throw new Error(
			'--hf-login requires HF_TOKEN_R2_ENDPOINT (or R2_ENDPOINT), HF_TOKEN_R2_BUCKET, HF_TOKEN_R2_ACCESS_KEY_ID, HF_TOKEN_R2_SECRET_ACCESS_KEY, and HF_TOKEN_KEY.',
		)
	}
	const metadataUrl = process.env.HF_OAUTH_METADATA_URL?.trim() || undefined
	const scope = process.env.HF_OAUTH_SCOPE?.trim() || undefined
	const result = await signInHiggsfield({
		store: tokenCfg.store,
		encryptionKey: tokenCfg.encryptionKey,
		...(metadataUrl ? { metadataUrl } : {}),
		...(scope ? { scope } : {}),
		onUrl: (url) => {
			console.error(
				`Open in a browser on this machine, signed in as the account made for CI:\n${url}`,
			)
		},
	})
	console.error(
		`Stored encrypted Higgsfield token: etag=${result.etag} scope="${result.scope}" expiresAt=${new Date(result.expiresAt).toISOString()}`,
	)
}

async function runHfRefresh(): Promise<void> {
	const tokenCfg = readHfTokenConfigFromEnv()
	if (!tokenCfg) {
		throw new Error(
			'--hf-refresh requires HF_TOKEN_R2_ENDPOINT (or R2_ENDPOINT), HF_TOKEN_R2_BUCKET, HF_TOKEN_R2_ACCESS_KEY_ID, HF_TOKEN_R2_SECRET_ACCESS_KEY, and HF_TOKEN_KEY.',
		)
	}
	const refreshed = await resolveHiggsfieldAccessToken({
		store: tokenCfg.store,
		encryptionKey: tokenCfg.encryptionKey,
		forceRefresh: true,
	})
	const reread = await tokenCfg.store.get()
	if (!reread) {
		throw new Error(
			'Read-back verification failed: token object missing in R2.',
		)
	}
	const decrypted = decryptTokenRecord(reread.bytes, tokenCfg.encryptionKey)
	if (decrypted.expiresAt !== refreshed.expiresAt) {
		throw new Error(
			'Read-back verification failed: decrypted expiresAt does not match refreshed token.',
		)
	}
	console.error(
		`Refreshed and verified Higgsfield token: etag=${reread.etag} expiresAt=${new Date(decrypted.expiresAt).toISOString()} updatedAt=${decrypted.updatedAt}`,
	)
}

async function main(): Promise<void> {
	const args = parseBuildArgs(process.argv.slice(2))

	if (args.hfLogin) {
		await runHfLogin()
		return
	}
	if (args.hfRefresh) {
		await runHfRefresh()
		return
	}

	const falApiKey = process.env.FAL_KEY?.trim() || undefined
	const hfAccount = process.env.HF_ACCOUNT?.trim() || undefined
	const hfTokenCfg = readHfTokenConfigFromEnv()
	const baseUrl = process.env.PICA_CATALOG_BASE_URL?.trim() || undefined
	const forbiddenValues: string[] = [
		hfAccount,
		falApiKey,
		process.env.R2_ACCESS_KEY_ID?.trim(),
		process.env.R2_SECRET_ACCESS_KEY?.trim(),
		...(hfTokenCfg?.secrets ?? []),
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

	let hfCall: McpCall | undefined
	let hfHttpSession: HiggsfieldHttpSession | null = null
	if (args.vendors.includes('hf')) {
		if (hfTokenCfg && hfAccount) {
			throw new Error(
				'Both HF_TOKEN_* and HF_ACCOUNT are set; unset one so the transport is unambiguous.',
			)
		}
		if (hfTokenCfg) {
			const resolved = await resolveHiggsfieldAccessToken({
				store: hfTokenCfg.store,
				encryptionKey: hfTokenCfg.encryptionKey,
			})
			forbiddenValues.push(resolved.accessToken)
			console.error(
				`Higgsfield token ready (refreshed=${resolved.refreshed}, expiresAt=${new Date(resolved.expiresAt).toISOString()})`,
			)
			const mcpUrl = process.env.HF_MCP_URL?.trim() || undefined
			hfHttpSession = createHiggsfieldHttpCall({
				accessToken: resolved.accessToken,
				...(mcpUrl ? { url: mcpUrl } : {}),
			})
			hfCall = hfHttpSession.call
		} else if (hfAccount) {
			hfCall = mcpxCall({ server: 'higgsfield', account: hfAccount })
		} else {
			throw new Error(
				'Higgsfield collection requires either HF_TOKEN_* (private R2 encrypted OAuth token) or HF_ACCOUNT (local mcpx).',
			)
		}
	}

	try {
		const seed = args.seedDir ? readSeedDir(args.seedDir) : null
		const started = performance.now()
		const result = await publishCatalog({
			vendors: args.vendors,
			store: args.dryRun ? (args.seedDir ? null : store) : store,
			initialSnapshot: seed?.snapshot ?? null,
			baseUrl,
			falApiKey,
			...(hfCall ? { hfCall } : {}),
			forbiddenValues,
			dryRun: args.dryRun,
			force: args.force,
			reestimateAll: args.reestimateAll,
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
		// After publishing: the catalog is good, but what Pica sends is not.
		if (hfHttpSession) {
			const misfits = misfitsOf(
				await hfHttpSession.toolSchemas(),
				await rehearseHiggsfield(),
			)
			if (misfits.length > 0)
				throw new Error(
					`Higgsfield changed its tools; every user's call fails until packages/higgsfield fits them and is released:\n${misfits.join('\n')}`,
				)
			console.error('Higgsfield tools still take every call Pica makes')
		}
	} finally {
		await hfHttpSession?.close()
	}
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error))
		process.exit(1)
	})
}
