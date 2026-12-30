import type { RuntimeIO } from '@celados/argc'
import type { ReplHost } from '@celados/argc-repl'
import type { ReplyContext, TurnFacts } from '@celados/argc-repl/durable'

import { ArgcError, defineBase } from '@celados/argc'
import { ReplError } from '@celados/argc-repl'
import { replFailure, runTurn, settle } from '@celados/argc-repl/durable'
import { fileScheme, ref } from '@celados/argc/ref'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { join } from 'node:path'
import * as v from 'valibot'

import { link } from '../live/link.ts'
import { reviewFlag, waitForReview, requireLive, remind } from '../live/wait.ts'
import { cacheDir } from '../paths.ts'
import {
	createRunHost,
	finishRunTrace,
	type RunTraceState,
} from '../script/host.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

const codeField = ref(v.string(), [fileScheme], {
	description: 'JavaScript to run; `-` reads it from stdin (use a heredoc).',
})

const boardField = v.optional(
	v.pipe(
		v.string(),
		v.nonEmpty(),
		v.description(
			'Board name to group runs under; defaults to the project folder name.',
		),
	),
)

/** Where per-run audit records (`exec_<n>.yaml`, latest 64) are stored. */
export function runRecordDir(): string {
	return join(cacheDir(), 'run')
}

/** A thrown admission/setup failure rendered as the argc error it corresponds to. */
function asFailure(cause: unknown, reply: ReplyContext): unknown {
	if (cause instanceof ArgcError) return cause
	if (cause instanceof ReplError)
		return replFailure(cause, reply, undefined, undefined, 'admission')
	return replFailure(
		new ReplError(
			'ASSEMBLY_FAILED',
			`The script could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
		),
		reply,
	)
}

/**
 * Runs one stateless script turn through `argc-repl/durable` and settles its
 * output, disclosure (`$pica.effects`, `$pica.logs`), audit record
 * (`exec_<n>.yaml`), and exit status. Exported for unit-testing host hooks
 * such as `$pica.effects`.
 */
export async function executeRunTurn<C>(
	code: string,
	io: RuntimeIO,
	host: ReplHost<C>,
	options: {
		outDir?: () => string
		onFinished?: (facts: TurnFacts) => void
	} = {},
): Promise<unknown> {
	const envReplDir = process.env.ARGC_REPL_DIR
	io.setOutputContext?.({
		scope: 'run',
		...(envReplDir ? { dir: join(envReplDir, 'run', 'out') } : {}),
	})

	const reply: ReplyContext = {
		cli: 'pica',
		command: 'run',
		slotKey: 'run',
		...(host.mask ? { mask: host.mask } : {}),
		...(host.docHint ? { docHint: host.docHint } : {}),
		outDir: options.outDir ?? runRecordDir,
		code,
	}

	let facts
	try {
		facts = await runTurn({
			root: 'pica',
			code,
			host,
			signal: io.signal,
		})
	} catch (cause) {
		throw asFailure(cause, reply)
	}

	options.onFinished?.(facts)
	return settle(facts, io, reply)
}

export default base.command(
	{
		description:
			'Run a script with generate(model, params), file(from) and job(id). From a file: `pica run --code - < clip.js`. Top-level `await` and `return` work, and the last expression (a bare trailing object literal too) is printed as YAML. Each run starts fresh: completed jobs are reused from the ledger at no cost, running ones are picked up, and only new requests are paid. If a run times out (`PENDING`), run the same file again. `console.*` goes to `$pica.logs`; every run is recorded in `~/.cache/pica/run/exec_<n>.yaml` (latest 64 kept). Guest API: `pica @doc.peek pica.d.ts`.',
		examples: [
			'pica run --code - < clip.js',
			"pica run --code - <<'EOF'\nconst hero = await generate('fal:fal-ai/flux/schnell', { prompt: 'a red bicycle' })\nawait hero.pull('./public/hero')\nhero\nEOF",
		],
		input: v.object({ code: codeField, board: boardField, review: reviewFlag }),
		stdin: 'code',
	},
	async (ctx) => {
		const { input, io } = ctx
		if (input.review) requireLive()
		const state: RunTraceState = {
			recorder: null,
			bench: null,
			finished: false,
		}
		let output: unknown
		let url: string | null = null
		let noticed = false
		const emitNotice = () => {
			if (!noticed && state.recorder?.notice) {
				noticed = true
				io.notice(state.recorder.notice)
			}
		}
		try {
			const result = await executeRunTurn(
				input.code,
				io,
				createRunHost(input.code, {
					board: input.board,
					state,
					async onTrace(recorder) {
						url = await link(recorder, (line) => io.notice(line))
						if (url) console.error('Live: ' + url)
					},
				}),
				{
					onFinished: (facts) => {
						output = facts.output
						finishRunTrace(state, facts.error)
						if (url) io.notice('Live: ' + url)
						emitNotice()
					},
				},
			)
			if (input.review)
				// First, or a long result cuts off what the person said.
				return {
					review: await waitForReview(state.recorder, io, output),
					result: output,
				}
			remind(state.recorder, io)
			return result
		} catch (cause) {
			if (!state.finished && state.recorder) {
				finishRunTrace(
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
			throw cause
		} finally {
			state.bench?.close?.()
			state.recorder?.close()
		}
	},
)
