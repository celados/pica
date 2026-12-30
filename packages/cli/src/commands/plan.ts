import type { LogEntry } from '@celados/argc'
import type { ReplyContext } from '@celados/argc-repl/durable'

import { defineBase } from '@celados/argc'
import { ReplError } from '@celados/argc-repl'
import { replFailure, runTurn, settle } from '@celados/argc-repl/durable'
import { fileScheme, ref } from '@celados/argc/ref'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import * as v from 'valibot'

import { link } from '../live/link.ts'
import { reviewFlag, waitForReview, requireLive, remind } from '../live/wait.ts'
import {
	createPlanHost,
	finishPlanTrace,
	formatPlanReport,
	type PlanState,
} from '../script/plan-host.ts'
import { mask } from '../secrets.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

const codeField = ref(v.string(), [fileScheme], {
	description: 'JavaScript to plan; `-` reads it from stdin (use a heredoc).',
})

const boardField = v.optional(
	v.pipe(
		v.string(),
		v.nonEmpty(),
		v.description(
			'Board name to group plans under; defaults to the project folder name.',
		),
	),
)

function cacheDir() {
	const xdg = process.env.XDG_CACHE_HOME
	return join(
		xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.cache'),
		'pica',
		'plan',
	)
}

function logLine(entry: LogEntry): string {
	const text = entry.args
		.map((x) => (typeof x === 'string' ? x : (JSON.stringify(x) ?? String(x))))
		.join(' ')
	return entry.level === 'error' || entry.level === 'warn'
		? `${entry.level}: ${text}`
		: text
}

export default base.command(
	{
		description:
			'Dry-run a script without paying and report what it would reuse, create, where each step gets its files from, and what it would cost. From a file: `pica plan --code - < clip.js`. Runs the script itself, with generate() answering from past work or with a placeholder. Lists each call in order as `hit` (done before, free), `running` (paid already), `known` (new) or `estimated` (new, and it follows a job that is not done, so a real run may ask for something else), with its quote, bound (or why it has no price) and file sources against perRunUsd and what is left of perDayUsd. Stops cleanly (exit 0) if the script reads a value that does not exist yet.',
		examples: [
			'pica plan --code - < clip.js',
			"pica plan --code - <<'EOF'\nconst still = await generate('fal:fal-ai/flux/schnell', { prompt: 'a paper boat' })\nawait generate('fal:fal-ai/ltx-video/image-to-video', { prompt: 'drifts away', image_url: still.result.images[0] })\nEOF",
		],
		input: v.object({ code: codeField, board: boardField, review: reviewFlag }),
		stdin: 'code',
	},
	async (ctx) => {
		const { input, io } = ctx
		if (input.review) requireLive()
		const state: PlanState = {
			env: null,
			steps: [],
			stopped: null,
			stopController: new AbortController(),
			recorder: null,
			finished: false,
		}
		const host = createPlanHost(process.cwd(), state, {
			code: input.code,
			board: input.board,
			quoteSignal: io.signal,
		})
		const reply: ReplyContext = {
			cli: 'pica',
			command: 'plan',
			slotKey: 'plan',
			mask,
			outDir: cacheDir,
			code: input.code,
		}
		let noticed = false
		const emitNotice = () => {
			if (!noticed && state.recorder?.notice) {
				noticed = true
				io.notice(state.recorder.notice)
			}
		}

		let facts
		try {
			facts = await runTurn({
				root: 'pica',
				code: input.code,
				host,
				signal: AbortSignal.any([io.signal, state.stopController.signal]),
			})
		} catch (cause) {
			if (!state.finished && state.recorder) {
				await finishPlanTrace(
					state,
					cause instanceof ReplError
						? cause
						: new ReplError(
								'FAILED',
								cause instanceof Error ? cause.message : String(cause),
							),
				)
			}
			emitNotice()
			state.env?.close?.()
			state.recorder?.close()
			if (cause instanceof ReplError)
				throw replFailure(cause, reply, undefined, undefined, 'admission')
			throw cause
		}

		await finishPlanTrace(state, facts.error)
		const url =
			input.review && (!facts.error || state.stopped !== null)
				? null
				: await link(state.recorder ?? null, (line) => io.notice(line))

		// Real error (not our early-stop signal): report as an error just like `run`.
		if (facts.error && state.stopped === null) {
			if (url) io.notice('Live: ' + url)
			emitNotice()
			return settle(facts, io, reply)
		}

		if (facts.logs.length > 0) {
			io.disclose({ logs: facts.logs.map(logLine) })
		}
		for (const notice of facts.notices) io.notice(notice)
		emitNotice()
		if (state.stopped === null) {
			for (const warning of facts.warnings) io.warn(warning)
		}

		const report = formatPlanReport(state)
		if (input.review)
			return report + (await waitForReview(state.recorder ?? null, io, report))
		remind(state.recorder ?? null, io)
		return url ? report + 'Live: ' + url + '\n' : report
	},
)
