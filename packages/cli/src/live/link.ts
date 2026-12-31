import { spawn } from 'node:child_process'
import { resolve } from 'node:path'

import { dataDir } from '../paths.ts'
import { find, origin, proof } from './registry.ts'

export const enabled = () =>
	process.env.PICA_LIVE !== undefined
		? process.env.PICA_LIVE !== '0'
		: !process.env.CI && process.env.NODE_ENV !== 'test'

async function connect(home: string) {
	const { state, instance } = await find(home)
	return state === 'ready' ? instance : null
}

export async function link(
	trace: { boardId: string | null; traceId: string | null } | null,
	notice: (line: string) => void,
) {
	if (!enabled() || !trace?.traceId || !trace.boardId) return null
	try {
		const home = dataDir()
		let server = await connect(home)
		if (!server) {
			const child = spawn(
				process.execPath,
				[resolve(process.argv[1]!), '--live-server'],
				{
					detached: true,
					cwd: home,
					stdio: 'ignore',
					env: { PICA_HOME: home, PATH: process.env.PATH },
				},
			)
			let ended = false
			child.once('error', () => {
				ended = true
			})
			child.once('exit', () => {
				ended = true
			})
			child.unref()
			// Concurrent cold starts can spend over a second loading the embedded
			// viewer before one process publishes. Stop as soon as it answers.
			const until = performance.now() + 2000
			do {
				await Bun.sleep(12)
				server = await connect(home)
			} while (!server && !ended && performance.now() < until)
		}
		if (server)
			return `${origin(server.port)}/${proof(server.key, trace.boardId)}/${trace.boardId}/${trace.traceId}/`
	} catch {
		/* Optional even when the data directory is read-only. */
	}
	notice('Live page unavailable. Reopen later with pica live.')
	return null
}
