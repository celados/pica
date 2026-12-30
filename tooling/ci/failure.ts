import { gh, read } from './gh'

type Job = {
	id: number
	name: string
	conclusion: string | null
	html_url: string
	steps?: { name: string; conclusion: string | null }[]
}

const COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g')
const STAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z /
const PASSED = new Set(['success', 'skipped', 'neutral'])

/**
 * The end of the step that failed: from after its header up to the first
 * `Process completed with exit code`, since the post steps that follow it say
 * nothing. A log without that line (cancelled, timed out) gives its own end.
 */
export function stepTail(log: string, count = 60) {
	const lines = log
		.split(/\r?\n/)
		.map((line) => line.replace(STAMP, '').replace(COLOR, ''))
	const end = lines.findIndex((line) =>
		line.startsWith('##[error]Process completed with exit code'),
	)
	if (end < 0) return lines.filter(Boolean).slice(-count).join('\n')
	const header = lines.findLastIndex(
		(line, at) => at < end && line.startsWith('##[group]Run '),
	)
	const body =
		header < 0
			? 0
			: lines.findIndex(
					(line, at) => at > header && line.startsWith('##[endgroup]'),
				) + 1
	return lines.slice(Math.max(body, end + 1 - count), end + 1).join('\n')
}

/** Why a workflow run failed, in the failing job's own words. */
export async function failure(repo: string, run: number, retryMs = 5_000) {
	const { jobs } = await read<{ jobs: Job[] }>(
		`${repo}/actions/runs/${run}/jobs?per_page=100`,
	)
	const failed = jobs.filter((job) => !PASSED.has(job.conclusion ?? ''))
	if (!failed.length)
		return 'It ended without a failed job: is the workflow file valid?'
	const parts: string[] = []
	for (const job of failed) {
		const step = job.steps?.find((s) => !PASSED.has(s.conclusion ?? ''))
		parts.push(
			`${job.name}: ${job.conclusion}${step ? ` at "${step.name}"` : ''} (${job.html_url})`,
		)
		// The log lands a few seconds after the job's conclusion.
		for (let left = 5; ; left--)
			try {
				parts.push(stepTail(await gh(`${repo}/actions/jobs/${job.id}/logs`)))
				break
			} catch (error) {
				if (left === 0) {
					parts.push(`No log: ${(error as Error).message}`)
					break
				}
				await Bun.sleep(retryMs)
			}
	}
	return parts.join('\n')
}
