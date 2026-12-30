import type { UsageErrorHook } from '@celados/argc'

const SCRIPT = /^[\w./-]+\.[cm]?[jt]s$/u
const BARE_ARG = /^[\w./:@+=-]+$/u

const quote = (arg: string) =>
	BARE_ARG.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`

/** `repl …`, `run clip.js`, `plan clip.js` and `job.wait job_…` get the call they were meant to be. */
export const nameTheInput: UsageErrorHook = ({
	code,
	command,
	got,
	attemptedPaths,
	argv,
}) => {
	if (code === 'UNKNOWN_COMMAND') {
		if (command === '@doc.peek' && got === 'commands.md::repl')
			return {
				hint: "pica repl was renamed to pica run: pica @doc.peek 'commands.md::run'",
				did_you_mean: 'commands.md::run',
			}
		if (command === undefined && attemptedPaths?.at(-1) === 'repl') {
			const rest = argv.slice(1)
			const equivalent =
				rest.length === 0
					? 'pica run --code - < script.js'
					: rest.length === 1 && SCRIPT.test(rest[0]!)
						? `pica run --code - < ${quote(rest[0]!)}`
						: `pica run ${rest.map(quote).join(' ')}`
			return {
				hint: `pica repl was renamed to pica run: ${equivalent}`,
				did_you_mean: 'run',
			}
		}
		return
	}
	if (code !== 'INVALID_INPUT') return
	if (command === 'run' || command === 'plan') {
		const file = argv.find((each) => SCRIPT.test(each)) ?? 'script.js'
		return {
			hint: `A script comes in as --code: pica ${command} --code - < ${file}, or a short one with --code - <<'JS'`,
		}
	}
	const jobs = argv.filter((each) => each.startsWith('job_'))
	if ((command === 'job.wait' || command === 'job.pull') && jobs.length > 0)
		return {
			hint: `pica ${command} ${jobs.map((id) => `--jobs ${id}`).join(' ')}`,
		}
}
