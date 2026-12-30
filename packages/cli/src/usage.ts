import type { UsageErrorHook } from '@celados/argc'

/** `repl clip.js` and `repl < clip.js` get the call they were meant to be. */
export const nameTheScript: UsageErrorHook = ({ code, command, argv }) => {
	if (code !== 'INVALID_INPUT' || (command !== 'repl' && command !== 'plan'))
		return
	const file = argv.find((each) => /^[\w./-]+\.[cm]?[jt]s$/u.test(each))
	return {
		hint: `A script comes in as --code: pica ${command} --code - < ${file ?? 'script.js'}, or a short one with --code - <<'JS'`,
	}
}
