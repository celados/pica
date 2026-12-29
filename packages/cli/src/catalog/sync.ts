import type { CatalogModel, CatalogSnapshot } from '@celados/pica-core/catalog'

import { sortSnapshot } from '@celados/pica-core/catalog'
import { collectFalCatalog } from '@celados/pica-fal/catalog'
import { collectHiggsfieldCatalog } from '@celados/pica-higgsfield/catalog'
import { mcpxCall } from '@celados/pica-higgsfield/mcpx'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { readSnapshotFile, writeSnapshotFile } from './db.ts'

export const DEFAULT_SNAPSHOT_PATH = fileURLToPath(
	new URL('../../catalog/snapshot.json.gz', import.meta.url),
)

export const CATALOG_VENDORS = ['fal', 'hf'] as const
export type CatalogVendor = (typeof CATALOG_VENDORS)[number]

export type SafetyCheckResult = { ok: true } | { ok: false; reasons: string[] }

type VendorFailure = {
	id: string
	stage: string
	reason: string
}

const MAX_FAILURE_RATIO = 0.1
const MIN_RETAINED_RATIO = 0.8

const isCatalogVendor = (value: string): value is CatalogVendor =>
	value === 'fal' || value === 'hf'

const isPricedModel = (model: CatalogModel): boolean =>
	model.unitPrice !== null || model.defaultCredits !== null

/** Parses `bun run catalog` CLI flags (`--only fal|hf`, `--force`). */
export function parseSyncArgs(argv: readonly string[]): {
	vendors: CatalogVendor[]
	force: boolean
} {
	let force = false
	const selected: CatalogVendor[] = []

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]!
		if (arg === '--force') {
			force = true
			continue
		}
		if (arg === '--only' || arg.startsWith('--only=')) {
			const raw = arg === '--only' ? argv[++i] : arg.slice('--only='.length)
			if (!raw) {
				throw new Error(
					`--only requires a vendor (${CATALOG_VENDORS.join(' or ')}).`,
				)
			}
			for (const part of raw.split(',')) {
				const trimmed = part.trim().toLowerCase()
				if (!isCatalogVendor(trimmed)) {
					throw new Error(
						`Unknown vendor "${part}" for --only (expected ${CATALOG_VENDORS.join(' or ')}).`,
					)
				}
				if (!selected.includes(trimmed)) selected.push(trimmed)
			}
			continue
		}
		throw new Error(
			`Unknown argument "${arg}". Usage: bun run catalog [--only fal|hf] [--force]`,
		)
	}

	return {
		vendors: selected.length > 0 ? selected : [...CATALOG_VENDORS],
		force,
	}
}

/**
 * Guards against overwriting a vendor's healthy rows with a partial/broken run.
 * Counts failures and retention per vendor so one broken vendor cannot hide
 * behind another.
 */
export function checkOverwriteSafety(args: {
	vendor: CatalogVendor
	listed: number
	parsed: number
	priced: number
	schemaFailures: number
	previous: CatalogSnapshot | null
	force?: boolean
}): SafetyCheckResult {
	const prefix = `[${args.vendor}]`
	if (args.parsed === 0) {
		return {
			ok: false,
			reasons: [
				`${prefix} 0 models were parsed; refusing to write an empty vendor slice.`,
			],
		}
	}
	if (args.force) return { ok: true }

	const reasons: string[] = []
	if (args.listed > 0) {
		const failureRatio = args.schemaFailures / args.listed
		if (failureRatio > MAX_FAILURE_RATIO) {
			reasons.push(
				`${prefix} Too many schema failures: ${args.schemaFailures}/${args.listed} (${(failureRatio * 100).toFixed(1)}% > ${(MAX_FAILURE_RATIO * 100).toFixed(0)}% limit).`,
			)
		}
	}

	const prevVendorModels = args.previous
		? args.previous.models.filter((m) => m.provider === args.vendor)
		: []

	if (prevVendorModels.length > 0) {
		const prevCount = prevVendorModels.length
		if (args.parsed < Math.floor(prevCount * MIN_RETAINED_RATIO)) {
			reasons.push(
				`${prefix} Model count dropped sharply: ${args.parsed} vs previous ${prevCount} (below ${(MIN_RETAINED_RATIO * 100).toFixed(0)}% threshold).`,
			)
		}
		const prevPriced = prevVendorModels.filter(isPricedModel).length
		if (
			prevPriced > 0 &&
			args.priced < Math.floor(prevPriced * MIN_RETAINED_RATIO)
		) {
			reasons.push(
				`${prefix} Priced/quoted model count dropped sharply: ${args.priced} vs previous ${prevPriced} (below ${(MIN_RETAINED_RATIO * 100).toFixed(0)}% threshold).`,
			)
		}
	}

	return reasons.length === 0 ? { ok: true } : { ok: false, reasons }
}

/**
 * Merges refreshed vendor slices into an existing snapshot, preserving rows of
 * vendors not in `refreshed` verbatim and sorting deterministically.
 */
export function mergeCatalogSnapshots(args: {
	previous: CatalogSnapshot | null
	refreshed: ReadonlyMap<CatalogVendor, readonly CatalogModel[]>
	generatedAt: string
}): CatalogSnapshot {
	const preserved = args.previous
		? args.previous.models.filter(
				(model) =>
					!isCatalogVendor(model.provider) ||
					!args.refreshed.has(model.provider),
			)
		: []
	const combined: CatalogModel[] = [...preserved]
	for (const models of args.refreshed.values()) {
		combined.push(...models)
	}
	return sortSnapshot({
		version: 1,
		generatedAt: args.generatedAt,
		models: combined,
	})
}

function reportFailures(
	vendor: CatalogVendor,
	failures: readonly VendorFailure[],
): void {
	if (failures.length === 0) return
	console.error(`\n[${vendor}] Failed models (${failures.length}):`)
	for (const failure of failures) {
		console.error(`  - [${failure.stage}] ${failure.id}: ${failure.reason}`)
	}
}

async function main(): Promise<void> {
	let parsedArgs: { vendors: CatalogVendor[]; force: boolean }
	try {
		parsedArgs = parseSyncArgs(process.argv.slice(2))
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error))
		process.exit(1)
	}
	const { vendors, force } = parsedArgs

	const falApiKey = process.env.FAL_KEY?.trim() ?? ''
	const hfAccount = process.env.HF_ACCOUNT?.trim() ?? ''

	if (vendors.includes('fal') && !falApiKey) {
		console.error(
			'FAL_KEY is required to refresh fal. Run with:\n  latch --profile agent run <tpl> -- bun run catalog\nOr refresh Higgsfield alone with: HF_ACCOUNT=<account> bun run catalog --only hf',
		)
		process.exit(1)
	}
	if (vendors.includes('hf') && !hfAccount) {
		console.error(
			'HF_ACCOUNT is required to refresh hf. Run with:\n  HF_ACCOUNT=<account> bun run catalog --only hf',
		)
		process.exit(1)
	}

	const previous = existsSync(DEFAULT_SNAPSHOT_PATH)
		? readSnapshotFile(DEFAULT_SNAPSHOT_PATH)
		: null

	const started = performance.now()
	const refreshed = new Map<CatalogVendor, readonly CatalogModel[]>()
	const safetyReasons: string[] = []
	const summaryParts: string[] = []

	if (vendors.includes('fal')) {
		console.error('Syncing fal model catalog (free read-only endpoints)...')
		const result = await collectFalCatalog({
			apiKey: falApiKey,
			concurrency: 3,
			paceMs: 250,
			onProgress: (event) => {
				if (event.phase === 'list') {
					console.error(`  [fal list] ${event.done} active models`)
				} else if (
					event.done === event.total ||
					event.done % 200 < (event.phase === 'openapi' ? 10 : 50)
				) {
					console.error(
						`  [fal ${event.phase}] ${event.done}/${event.total ?? '?'}`,
					)
				}
			},
		})

		const schemaFailures = result.failures.filter(
			(f) => f.stage === 'openapi',
		).length
		reportFailures(
			'fal',
			result.failures.map((f) => ({
				id: f.endpoint,
				stage: f.stage,
				reason: f.reason,
			})),
		)

		const safety = checkOverwriteSafety({
			vendor: 'fal',
			listed: result.listed,
			parsed: result.snapshot.models.length,
			priced: result.pricedCount,
			schemaFailures,
			previous,
			force,
		})
		if (!safety.ok) safetyReasons.push(...safety.reasons)
		else {
			refreshed.set('fal', result.snapshot.models)
			const quotable = result.snapshot.models.filter((m) => m.quotable).length
			summaryParts.push(
				`fal: ${result.snapshot.models.length} (${result.pricedCount} priced, ${quotable} quotable, ${result.failures.length} failures)`,
			)
		}
	}

	if (vendors.includes('hf')) {
		console.error(
			'Syncing Higgsfield model catalog (free read-only models_explore + estimate_*_cost)...',
		)
		const call = mcpxCall({ account: hfAccount })
		const result = await collectHiggsfieldCatalog({
			call,
			concurrency: 4,
			paceMs: 100,
			onProgress: (event) => {
				if (event.phase === 'list') {
					console.error(`  [hf list] ${event.done} models`)
				} else if (event.done === event.total || event.done % 25 === 0) {
					console.error(
						`  [hf ${event.phase}] ${event.done}/${event.total ?? '?'}`,
					)
				}
			},
		})

		const schemaFailures = result.failures.filter(
			(f) => f.stage === 'get',
		).length
		reportFailures(
			'hf',
			result.failures.map((f) => ({
				id: f.modelId,
				stage: f.stage,
				reason: f.reason,
			})),
		)

		const safety = checkOverwriteSafety({
			vendor: 'hf',
			listed: result.listed,
			parsed: result.snapshot.models.length,
			priced: result.quotedCount,
			schemaFailures,
			previous,
			force,
		})
		if (!safety.ok) safetyReasons.push(...safety.reasons)
		else {
			refreshed.set('hf', result.snapshot.models)
			const quotable = result.snapshot.models.filter((m) => m.quotable).length
			summaryParts.push(
				`hf: ${result.snapshot.models.length} (${result.quotedCount} credit-quoted, ${quotable} quotable, ${result.failures.length} failures)`,
			)
		}
	}

	if (safetyReasons.length > 0) {
		console.error('\nRefusing to overwrite catalog snapshot:')
		for (const reason of safetyReasons) {
			console.error(`  * ${reason}`)
		}
		console.error('Pass --force to override if this drop is expected.')
		process.exit(1)
	}

	const merged = mergeCatalogSnapshots({
		previous,
		refreshed,
		generatedAt: new Date().toISOString(),
	})

	// Defense in depth: never let the refresh account string enter the snapshot.
	if (hfAccount.length >= 4) {
		const serialized = JSON.stringify(merged)
		if (serialized.toLowerCase().includes(hfAccount.toLowerCase())) {
			console.error(
				'Refusing to write snapshot: HF_ACCOUNT value appeared in serialized snapshot payload.',
			)
			process.exit(1)
		}
	}

	const bytes = writeSnapshotFile(DEFAULT_SNAPSHOT_PATH, merged)
	const elapsedSec = ((performance.now() - started) / 1000).toFixed(1)
	console.error(
		`\nWrote ${DEFAULT_SNAPSHOT_PATH} (${(bytes / 1024).toFixed(1)} KB) in ${elapsedSec}s: ${merged.models.length} total models (${summaryParts.join('; ')}).`,
	)
}

if (import.meta.main) {
	await main()
}
