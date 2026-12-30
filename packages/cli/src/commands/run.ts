import type { RuntimeIO } from '@celados/argc'
import type { ReplHost } from '@celados/argc-repl'
import type { ReplyContext } from '@celados/argc-repl/durable'

import { ArgcError, defineBase } from '@celados/argc'
import { ReplError } from '@celados/argc-repl'
import { replFailure, runTurn, settle } from '@celados/argc-repl/durable'
import { fileScheme, ref } from '@celados/argc/ref'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { join } from 'node:path'
import * as v from 'valibot'

import { cacheDir } from '../paths.ts'
import { createRunHost } from '../script/host.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

const codeField = ref(v.string(), [fileScheme], {
	description: 'JavaScript to run; `-` reads it from stdin (use a heredoc).',
})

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
	options: { outDir?: () => string } = {},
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
		input: v.object({ code: codeField }),
		stdin: 'code',
	},
	async ({ input, io }) =>
		await executeRunTurn(input.code, io, createRunHost(input.code)),
)
