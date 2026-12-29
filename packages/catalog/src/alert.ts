import { isRecord } from '@celados/pica-core/pointer'

// Tells crier when the hourly catalog workflow keeps failing. Runs after the
// publish step, whatever its outcome. The token goes into a header, never argv.

const ALERT_AFTER = 3
const REMIND_EVERY_RUNS = 24

export type CatalogAlert = 'failing' | 'recovered' | null

/** How many runs failed in a row, newest first, up to the last good one. */
export function failuresInARow(conclusions: readonly unknown[]): number {
	const decided = conclusions.filter(
		(each) => each === 'success' || each === 'failure' || each === 'timed_out',
	)
	const good = decided.indexOf('success')
	return good === -1 ? decided.length : good
}

/**
 * What to post after this run. One failure is a blip. While it goes on the
 * reminder follows the run number, not the count: GitHub lists 100 runs a page,
 * so the count stops growing.
 */
export function alertFor(run: {
	ok: boolean
	failedBefore: number
	runNumber: number
}): CatalogAlert {
	if (run.ok) return run.failedBefore >= ALERT_AFTER ? 'recovered' : null
	const failed = run.failedBefore + 1
	if (failed === ALERT_AFTER) return 'failing'
	return failed > ALERT_AFTER && run.runNumber % REMIND_EVERY_RUNS === 0
		? 'failing'
		: null
}

function need(name: string): string {
	const value = process.env[name]?.trim()
	if (!value) throw new Error(`${name} is not set`)
	return value
}

async function priorConclusions(runId: string): Promise<unknown[]> {
	const url = `${need('GITHUB_API_URL')}/repos/${need('GITHUB_REPOSITORY')}/actions/workflows/catalog.yml/runs?per_page=100&status=completed`
	const response = await fetch(url, {
		headers: {
			authorization: `Bearer ${need('GH_TOKEN')}`,
			accept: 'application/vnd.github+json',
		},
		signal: AbortSignal.timeout(20_000),
	})
	if (!response.ok) throw new Error(`GitHub runs: HTTP ${response.status}`)
	const body: unknown = await response.json()
	if (!isRecord(body) || !Array.isArray(body.workflow_runs))
		throw new Error('GitHub runs: unexpected answer')
	return body.workflow_runs
		.filter(isRecord)
		.filter((run) => String(run.id) !== runId)
		.map((run) => run.conclusion)
}

async function main(): Promise<void> {
	const url = process.env.CRIER_HOOKS_URL?.trim()
	const token = process.env.CRIER_HOOKS_TOKEN?.trim()
	if (!url || !token) {
		console.error('CRIER_HOOKS_URL or CRIER_HOOKS_TOKEN is not set: no alert.')
		return
	}
	const runId = need('GITHUB_RUN_ID')
	const failedBefore = failuresInARow(await priorConclusions(runId))
	const alert = alertFor({
		ok: need('PUBLISH_OUTCOME') === 'success',
		failedBefore,
		runNumber: Number(need('GITHUB_RUN_NUMBER')),
	})
	if (!alert) {
		console.error(`Nothing to post (${failedBefore} failed runs before this).`)
		return
	}
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
		},
		body: JSON.stringify({
			kind: 'pica.catalog_stale',
			key: 'pica-catalog',
			id: `${runId}-${need('GITHUB_RUN_ATTEMPT')}`,
			title:
				alert === 'failing'
					? `Pica model catalog: ${failedBefore + 1} failed runs in a row`
					: 'Pica model catalog refreshes again',
			facts: { run_id: runId },
			links: [
				{
					label: 'Run',
					url: `${need('GITHUB_SERVER_URL')}/${need('GITHUB_REPOSITORY')}/actions/runs/${runId}`,
				},
			],
			...(alert === 'recovered' ? { resolved: true } : {}),
		}),
		signal: AbortSignal.timeout(20_000),
	})
	if (!response.ok) throw new Error(`crier: HTTP ${response.status}`)
	console.error(`Posted: ${alert}.`)
}

if (import.meta.main) {
	main().catch((error) => {
		// The publish step already decides whether the run is red.
		console.error(
			`::warning::${error instanceof Error ? error.message : String(error)}`,
		)
	})
}
