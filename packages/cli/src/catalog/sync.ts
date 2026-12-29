import type { CatalogSnapshot } from '@celados/pica-core/catalog'
import type { CatalogFailure } from '@celados/pica-fal/catalog'

import { collectFalCatalog } from '@celados/pica-fal/catalog'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { readSnapshotFile, writeSnapshotFile } from './db.ts'

export const DEFAULT_SNAPSHOT_PATH = fileURLToPath(
	new URL('../../catalog/snapshot.json.gz', import.meta.url),
)

export type SafetyCheckResult = { ok: true } | { ok: false; reasons: string[] }

const MAX_FAILURE_RATIO = 0.1
const MIN_RETAINED_RATIO = 0.8

/**
 * Guards against overwriting a healthy snapshot with a partial/broken run when
 * fal is rate-limiting or experiencing an outage.
 */
export function checkOverwriteSafety(args: {
	listed: number
	parsed: number
	priced: number
	schemaFailures: number
	previous: CatalogSnapshot | null
	force?: boolean
}): SafetyCheckResult {
	if (args.parsed === 0) {
		return {
			ok: false,
			reasons: ['0 models were parsed; refusing to write an empty snapshot.'],
		}
	}
	if (args.force) return { ok: true }

	const reasons: string[] = []
	if (args.listed > 0) {
		const failureRatio = args.schemaFailures / args.listed
		if (failureRatio > MAX_FAILURE_RATIO) {
			reasons.push(
				`Too many schema failures: ${args.schemaFailures}/${args.listed} (${(failureRatio * 100).toFixed(1)}% > ${(MAX_FAILURE_RATIO * 100).toFixed(0)}% limit).`,
			)
		}
	}

	if (args.previous && args.previous.models.length > 0) {
		const prevCount = args.previous.models.length
		if (args.parsed < Math.floor(prevCount * MIN_RETAINED_RATIO)) {
			reasons.push(
				`Model count dropped sharply: ${args.parsed} vs previous ${prevCount} (below ${(MIN_RETAINED_RATIO * 100).toFixed(0)}% threshold).`,
			)
		}
		const prevPriced = args.previous.models.filter(
			(m) => m.unitPrice !== null,
		).length
		if (
			prevPriced > 0 &&
			args.priced < Math.floor(prevPriced * MIN_RETAINED_RATIO)
		) {
			reasons.push(
				`Priced model count dropped sharply: ${args.priced} vs previous ${prevPriced} (below ${(MIN_RETAINED_RATIO * 100).toFixed(0)}% threshold).`,
			)
		}
	}

	return reasons.length === 0 ? { ok: true } : { ok: false, reasons }
}

function reportFailures(failures: readonly CatalogFailure[]): void {
	if (failures.length === 0) return
	console.error(`\nFailed models (${failures.length}):`)
	for (const failure of failures) {
		console.error(
			`  - [${failure.stage}] ${failure.endpoint}: ${failure.reason}`,
		)
	}
}

async function main(): Promise<void> {
	const args = process.argv.slice(2)
	const force = args.includes('--force')
	const apiKey = process.env.FAL_KEY?.trim() ?? ''
	if (!apiKey) {
		console.error(
			'FAL_KEY is required to fetch unit prices. Run with:\n  latch --profile agent run <tpl> -- bun run catalog',
		)
		process.exit(1)
	}

	const started = performance.now()
	console.error('Syncing fal model catalog (free read-only endpoints)...')
	const result = await collectFalCatalog({
		apiKey,
		concurrency: 3,
		paceMs: 250,
		onProgress: (event) => {
			if (event.phase === 'list') {
				console.error(`  [list] ${event.done} active models`)
			} else if (
				event.done === event.total ||
				event.done % 200 < (event.phase === 'openapi' ? 10 : 50)
			) {
				console.error(`  [${event.phase}] ${event.done}/${event.total ?? '?'}`)
			}
		},
	})

	const schemaFailures = result.failures.filter(
		(f) => f.stage === 'openapi',
	).length
	const previous = existsSync(DEFAULT_SNAPSHOT_PATH)
		? readSnapshotFile(DEFAULT_SNAPSHOT_PATH)
		: null

	reportFailures(result.failures)

	const safety = checkOverwriteSafety({
		listed: result.listed,
		parsed: result.snapshot.models.length,
		priced: result.pricedCount,
		schemaFailures,
		previous,
		force,
	})

	if (!safety.ok) {
		console.error('\nRefusing to overwrite catalog snapshot:')
		for (const reason of safety.reasons) {
			console.error(`  * ${reason}`)
		}
		console.error('Pass --force to override if this drop is expected.')
		process.exit(1)
	}

	const bytes = writeSnapshotFile(DEFAULT_SNAPSHOT_PATH, result.snapshot)
	const elapsedSec = ((performance.now() - started) / 1000).toFixed(1)
	const quotableCount = result.snapshot.models.filter((m) => m.quotable).length
	console.error(
		`\nWrote ${DEFAULT_SNAPSHOT_PATH} (${(bytes / 1024).toFixed(1)} KB) in ${elapsedSec}s: ${result.snapshot.models.length} models (${result.pricedCount} priced, ${quotableCount} quotable, ${result.failures.length} failures).`,
	)
}

if (import.meta.main) {
	await main()
}
