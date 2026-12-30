import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { dataDir } from '../paths.ts'
import { current, origin, proof } from './registry.ts'

export const enabled = () =>
	process.env.PICA_LIVE !== undefined
		? process.env.PICA_LIVE !== '0'
		: !process.env.CI && process.env.NODE_ENV !== 'test'

async function connect(home: string) {
	const instance = current(home)
	if (!instance) return null
	// A stale port may now belong to someone else. Never send it a board key.
	const nonce = randomUUID()
	const res = await fetch(origin(instance.port) + '/ping/' + nonce, {
		signal: AbortSignal.timeout(120),
		redirect: 'error',
	})
	return res.ok && (await res.text()) === proof(instance.key, nonce)
		? instance
		: null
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
			const until = performance.now() + 450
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
