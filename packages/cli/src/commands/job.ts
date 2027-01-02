import { defineBase, domainError, group } from '@celados/argc'
import { filesOf } from '@celados/pica-core/file'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { join } from 'node:path'
import * as v from 'valibot'

import type { Bench } from '../bench.ts'
import type { Outcome } from '../run/executor.ts'

import { adviceOf, openBench, usdOf, viewOf } from '../bench.ts'
import { exportJob } from '../export.ts'
import { mask } from '../secrets.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

const jobId = v.pipe(v.string(), v.minLength(1))

const FIND =
	"pica query --sql 'SELECT id, model, prompt, state FROM jobs ORDER BY created_at DESC LIMIT 20'"

const jobFlags = (ids: readonly string[]) => ids.flatMap((id) => ['--jobs', id])

function known(bench: Bench, ids: readonly string[]) {
	const missing = ids.filter((id) => !bench.ledger.request(id))
	if (missing.length)
		throw domainError('JOB_NOT_FOUND', `Not here: ${missing.join(', ')}.`, {
			hint: `Find it: ${FIND}`,
		})
}

const rowOf = (bench: Bench, outcome: Outcome) => {
	switch (outcome.kind) {
		case 'done': {
			const { id, assets, costUsd } = viewOf(bench, outcome)
			return { id, state: 'done', files: assets.map((f) => f.path), costUsd }
		}
		case 'failed':
			return {
				id: outcome.jobId,
				state: 'failed',
				attempt: outcome.attemptId,
				message: outcome.message,
			}
		case 'stopped':
			return {
				id: outcome.stop.jobId,
				state: outcome.stop.code,
				...(outcome.stop.attemptId ? { attempt: outcome.stop.attemptId } : {}),
				message: outcome.stop.message,
			}
		default: {
			const _exhaustive: never = outcome
			return _exhaustive
		}
	}
}

/** Fails unless every job came to an end, and says what the others need. */
function refuseUnsettled(bench: Bench, outcomes: Outcome[], next: string) {
	const stop = outcomes.find((each) => each.kind === 'stopped')?.stop
	if (!stop) return
	throw domainError(stop.code, stop.message, {
		hint: adviceOf(stop, next),
		retryable: stop.code === 'PENDING',
		jobs: outcomes.map((each) => rowOf(bench, each)),
	})
}

async function followAndCopy(bench: Bench, ids: readonly string[]) {
	known(bench, ids)
	const run = bench.run()
	try {
		const outcomes = await Promise.all(
			ids.map(async (id) => await run.follow(id)),
		)
		const files = outcomes.flatMap((each) =>
			each.kind === 'done' ? filesOf(each.result) : [],
		)
		return { outcomes, uncopied: run.uncopied(files) }
	} finally {
		run.close()
	}
}

const follow = async (bench: Bench, ids: readonly string[]) =>
	(await followAndCopy(bench, ids)).outcomes

/** Finishes and copies everything this machine has, and says what is left to copy. */
async function harvest(bench: Bench) {
	const run = bench.run()
	try {
		const outcomes = await run.harvest()
		const { storage, ledger } = bench
		const left = storage ? ledger.uncopiedFiles(storage.id) : []
		return { outcomes, uncopied: run.uncopied(left) }
	} finally {
		run.close()
	}
}

/** Whether a finished attempt still has its files; only lost ones may be paid for again. */
async function intact(bench: Bench, id: string): Promise<boolean> {
	const [outcome] = await follow(bench, [id])
	if (outcome?.kind !== 'stopped') return true
	if (outcome.stop.code === 'BYTES_LOST') return false
	throw domainError(outcome.stop.code, outcome.stop.message, {
		hint: `Whether its files are lost cannot be told now. Try again later.`,
	})
}

export default group(
	{ description: 'Finish, export and retry jobs already asked for' },
	{
		wait: base.command(
			{
				description:
					'Follow jobs to their end and store their files; without an id, everything this machine has in flight. Never starts one.',
				examples: [
					'pica job.wait',
					'pica job.wait --jobs job_0123456789abcdefghjkmnpqrs',
				],
				input: v.object({
					jobs: v.optional(
						v.pipe(v.array(jobId), v.description('Job ids; none for all.')),
						[],
					),
				}),
			},
			async ({ input }) => {
				const bench = await openBench(process.cwd())
				try {
					const { outcomes, uncopied } = input.jobs.length
						? await followAndCopy(bench, input.jobs)
						: await harvest(bench)
					refuseUnsettled(
						bench,
						outcomes,
						['pica job.wait', ...jobFlags(input.jobs)].join(' '),
					)
					return {
						jobs: outcomes.map((each) => rowOf(bench, each)),
						...(uncopied.count > 0
							? {
									notCopied: {
										files: uncopied.count,
										reason: mask(
											uncopied.reason ??
												'out of time; `pica job.wait` goes on with it',
										),
									},
								}
							: {}),
					}
				} finally {
					bench.close?.()
				}
			},
		),
		pull: base.command(
			{
				description:
					"Finish jobs, then write all their files and a result.json to the project: <dir>/<job>/, dir being the config's outDir unless given.",
				examples: [
					'pica job.pull --jobs job_0123456789abcdefghjkmnpqrs --dir ./public',
				],
				input: v.object({
					jobs: v.pipe(
						v.array(jobId),
						v.minLength(1),
						v.description('Job ids.'),
					),
					dir: v.optional(
						v.pipe(
							v.string(),
							v.nonEmpty(),
							v.description('Folder that gets one folder per job.'),
						),
					),
				}),
			},
			async ({ input }) => {
				const bench = await openBench(process.cwd())
				try {
					const outcomes = await follow(bench, input.jobs)
					const jobs = []
					for (const outcome of outcomes) {
						if (outcome.kind !== 'done') continue
						const files = await exportJob(
							bench,
							{ id: outcome.jobId, result: outcome.result },
							input.dir && join(input.dir, outcome.jobId),
							{ read: new Set(), written: new Map() },
						)
						jobs.push({ id: outcome.jobId, files: files.map((f) => f.path) })
					}
					refuseUnsettled(
						bench,
						outcomes,
						[
							'pica job.pull',
							...jobFlags(input.jobs),
							...(input.dir ? ['--dir', input.dir] : []),
						].join(' '),
					)
					const failed = outcomes.filter((each) => each.kind === 'failed')
					return {
						jobs,
						...(failed.length
							? { failed: failed.map((each) => rowOf(bench, each)) }
							: {}),
					}
				} finally {
					bench.close?.()
				}
			},
		),
		retry: base.command(
			{
				description:
					'Give up on one attempt so that the next run may pay again. Refused while it can still finish; what it cost stays counted.',
				examples: ['pica job.retry --attempt att_0123'],
				input: v.object({
					attempt: v.pipe(
						v.string(),
						v.description('The attempt id the failure named: att_…'),
					),
				}),
			},
			async ({ input }) => {
				const bench = await openBench(process.cwd())
				try {
					const { ledger } = bench
					if (input.attempt.startsWith('job_')) {
						const current = ledger.current(input.attempt)
						throw domainError(
							'ATTEMPT_NEEDED',
							'This is a job, not an attempt.',
							{
								hint: current
									? `Its attempt: pica job.retry --attempt ${current.id}`
									: `It has no attempt to give up. Jobs: ${FIND}`,
							},
						)
					}
					const attempt = ledger.attempt(input.attempt)
					const whole =
						attempt?.state !== 'done' || (await intact(bench, attempt.jobId))
					const answer = ledger.retry(input.attempt, whole, Date.now())
					if (answer.kind === 'refused')
						throw domainError(
							'RETRY_REFUSED',
							`${input.attempt} is kept: ${answer.reason}.`,
						)
					return {
						job: answer.jobId,
						dismissed: input.attempt,
						countedUsd: usdOf(
							attempt?.costNanoUsd ?? attempt?.price?.quote.nanoUsd ?? null,
						),
						next: 'Run the script that asks for it: it pays again.',
					}
				} finally {
					bench.close?.()
				}
			},
		),
	},
)
