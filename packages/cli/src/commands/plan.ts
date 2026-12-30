import type { LogEntry } from '@celados/argc'
import type { Lease, ReplyContext } from '@celados/argc-repl/durable'

import { defineBase } from '@celados/argc'
import { ReplError } from '@celados/argc-repl'
import { replFailure, runTurn, settle } from '@celados/argc-repl/durable'
import { fileScheme, ref } from '@celados/argc/ref'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import * as v from 'valibot'

import {
	createPlanHost,
	formatPlanReport,
	type PlanState,
} from '../repl/plan-host.ts'
import { mask } from '../secrets.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

const codeField = ref(v.string(), [fileScheme], {
	description: 'JavaScript to plan; `-` reads it from stdin (use a heredoc).',
})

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

/** In-memory no-op lease so `runTurn` runs the script statelessly and aborts cleanly on early stop. */
function planLease(signal: AbortSignal): Lease<unknown> {
	return {
		checkout() {
			return {
				ticket: { epoch: 'plan', sessionId: 'plan', turn: 1n, base: 0n },
				context: {},
				signal,
				bucket: cacheDir(),
			}
		},
		check() {},
		finish() {
			return { kind: 'committed', generation: 1n }
		},
		resolve() {
			return { kind: 'committed', generation: 1n }
		},
	}
}

export default base.command(
	{
		description:
			'Dry-run a script without paying and report what it would reuse, create and cost. From a file: `pica plan --code - < clip.js`. Runs the script itself, with generate() answering from past work or with a placeholder. Lists each call in order as `hit` (done before, free), `running` (paid already), `known` (new) or `estimated` (new, and it follows a job that is not done, so a real run may ask for something else), with its quote and bound (or why it has no price) against perRunUsd and what is left of perDayUsd. Stops cleanly (exit 0) if the script reads a value that does not exist yet.',
		examples: [
			'pica plan --code - < clip.js',
			"pica plan --code - <<'EOF'\nconst still = await generate('fal:fal-ai/flux/schnell', { prompt: 'a paper boat' })\nawait generate('fal:fal-ai/ltx-video/image-to-video', { prompt: 'drifts away', image_url: still.result.images[0] })\nEOF",
		],
		input: v.object({ code: codeField }),
		stdin: 'code',
	},
	async (ctx) => {
		const { input, io } = ctx
		const state: PlanState = {
			env: null,
			steps: [],
			stopped: null,
			stopController: new AbortController(),
		}
		const host = createPlanHost(process.cwd(), state)
		const reply: ReplyContext = {
			cli: 'pica',
			command: 'plan',
			slotKey: 'plan',
			mask,
			outDir: cacheDir,
			code: input.code,
		}

		let facts
		try {
			facts = await runTurn({
				root: 'plan',
				lease: planLease(state.stopController.signal),
				id: 'plan',
				code: input.code,
				host,
				signal: io.signal,
			})
		} catch (cause) {
			if (cause instanceof ReplError)
				throw replFailure(cause, reply, undefined, undefined, 'admission')
			throw cause
		}

		// Real error (not our early-stop signal): report as an error just like `repl`.
		if (facts.error && state.stopped === null) {
			return settle(facts, io, reply)
		}

		if (facts.logs.length > 0) {
			io.disclose({ logs: facts.logs.map(logLine) })
		}
		for (const notice of facts.notices) io.notice(notice)
		if (state.stopped === null) {
			for (const warning of facts.warnings) io.warn(warning)
		}

		return formatPlanReport(state)
	},
)
