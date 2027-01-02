import { isRecord } from '@celados/pica-core/pointer'

// Tells crier when a scheduled catalog workflow keeps failing. Runs after the
// publish step, whatever its outcome. Each vendor workflow has its own alert
// series (`ALERT_WORKFLOW`, `ALERT_KEY`) so one vendor's failure neither hides
// nor resolves the other's. The token goes into a header, never argv.

const DEFAULT_ALERT_AFTER = 3
const DEFAULT_REMIND_EVERY_RUNS = 24

export type CatalogAlert = 'failing' | 'recovered' | null

export type AlertSeriesConfig = {
	workflow: string
	key: string
	label: string
	/** How many failed runs in a row are more than a blip. */
	alertAfter: number
	remindEveryRuns: number
	next?: string
}

/** Reads alert series settings from env, defaulting to the hourly fal workflow. */
export function readAlertConfig(
	env: Readonly<Record<string, string | undefined>>,
): AlertSeriesConfig {
	const workflow = env.ALERT_WORKFLOW?.trim() || 'catalog.yml'
	const key = env.ALERT_KEY?.trim() || 'pica-catalog'
	const label = env.ALERT_LABEL?.trim() || 'Pica model catalog'
	const count = (name: string, otherwise: number) => {
		const parsed = Number(env[name]?.trim())
		return Number.isInteger(parsed) && parsed > 0 ? parsed : otherwise
	}
	const next = env.ALERT_NEXT?.trim() || undefined
	return {
		workflow,
		key,
		label,
		alertAfter: count('ALERT_AFTER_RUNS', DEFAULT_ALERT_AFTER),
		remindEveryRuns: count(
			'ALERT_REMIND_EVERY_RUNS',
			DEFAULT_REMIND_EVERY_RUNS,
		),
		...(next ? { next } : {}),
	}
}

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
	alertAfter?: number
	remindEveryRuns?: number
}): CatalogAlert {
	const alertAfter = run.alertAfter ?? DEFAULT_ALERT_AFTER
	const remindEvery = run.remindEveryRuns ?? DEFAULT_REMIND_EVERY_RUNS
	if (run.ok) return run.failedBefore >= alertAfter ? 'recovered' : null
	const failed = run.failedBefore + 1
	if (failed === alertAfter) return 'failing'
	return failed > alertAfter && run.runNumber % remindEvery === 0
		? 'failing'
		: null
}

/** Builds the JSON body posted to crier hooks for one alert series. */
export function buildAlertPayload(args: {
	config: AlertSeriesConfig
	alert: Exclude<CatalogAlert, null>
	failedBefore: number
	runId: string
	runAttempt: string
	runUrl: string
}): Record<string, unknown> {
	return {
		kind: 'pica.catalog_stale',
		key: args.config.key,
		id: `${args.runId}-${args.runAttempt}`,
		title:
			args.alert === 'failing'
				? `${args.config.label}: ${args.failedBefore + 1} failed ${args.failedBefore === 0 ? 'run' : 'runs in a row'}`
				: `${args.config.label} refreshes again`,
		facts: { run_id: args.runId, workflow: args.config.workflow },
		links: [{ label: 'Run', url: args.runUrl }],
		...(args.alert === 'failing' && args.config.next
			? { next: args.config.next }
			: {}),
		...(args.alert === 'recovered' ? { resolved: true } : {}),
	}
}

function need(name: string): string {
	const value = process.env[name]?.trim()
	if (!value) throw new Error(`${name} is not set`)
	return value
}

async function priorConclusions(
	workflow: string,
	runId: string,
): Promise<unknown[]> {
	const url = `${need('GITHUB_API_URL')}/repos/${need('GITHUB_REPOSITORY')}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=100&status=completed`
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
	const config = readAlertConfig(process.env)
	const runId = need('GITHUB_RUN_ID')
	const failedBefore = failuresInARow(
		await priorConclusions(config.workflow, runId),
	)
	const alert = alertFor({
		ok: need('PUBLISH_OUTCOME') === 'success',
		failedBefore,
		runNumber: Number(need('GITHUB_RUN_NUMBER')),
		alertAfter: config.alertAfter,
		remindEveryRuns: config.remindEveryRuns,
	})
	if (!alert) {
		console.error(`Nothing to post (${failedBefore} failed runs before this).`)
		return
	}
	const payload = buildAlertPayload({
		config,
		alert,
		failedBefore,
		runId,
		runAttempt: need('GITHUB_RUN_ATTEMPT'),
		runUrl: `${need('GITHUB_SERVER_URL')}/${need('GITHUB_REPOSITORY')}/actions/runs/${runId}`,
	})
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
		},
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(20_000),
	})
	if (!response.ok) throw new Error(`crier: HTTP ${response.status}`)
	console.error(`Posted: ${alert} (${config.key}).`)
}

if (import.meta.main) {
	main().catch((error) => {
		// The publish step already decides whether the run is red.
		console.error(
			`::warning::${error instanceof Error ? error.message : String(error)}`,
		)
	})
}
