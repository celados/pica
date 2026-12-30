import type { UsageErrorHook } from '@celados/argc'

const SCRIPT = /^[\w./-]+\.[cm]?[jt]s$/u

/** `repl clip.js` and `job.wait job_…` get the call they were meant to be. */
export const nameTheInput: UsageErrorHook = ({ code, command, argv }) => {
	if (code !== 'INVALID_INPUT') return
	if (command === 'repl' || command === 'plan') {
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
