import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as v from 'valibot'

import packageJson from '../../package.json' with { type: 'json' }
import { isAlive } from '../boards/store.ts'

const record = v.object({
	pid: v.pipe(v.number(), v.integer(), v.minValue(1)),
	port: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535)),
	key: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
})
export type Instance = v.InferOutput<typeof record>
export const origin = (port: number) => 'http://127.0.0.1:' + port
export const proof = (key: string, value: string) =>
	createHmac('sha256', key).update(value).digest('hex')

/** One per release: after an update nobody is served by the page of the last one. */
export const recordPath = (home: string) =>
	join(home, `live-${packageJson.version}.json`)

export function recorded(home: string): Instance | null {
	try {
		return v.parse(record, JSON.parse(readFileSync(recordPath(home), 'utf8')))
	} catch {
		return null
	}
}

/**
 * Asks the recorded server itself. Its process id proves only that it is gone:
 * after a restart of the machine the same number may be any other program.
 */
export async function find(
	home: string,
): Promise<{ state: 'ready' | 'gone' | 'busy'; instance: Instance | null }> {
	const instance = recorded(home)
	if (!instance || !isAlive(instance.pid)) return { state: 'gone', instance }
	// The port may belong to someone else by now. Never send it a board key.
	const nonce = randomUUID()
	try {
		const res = await fetch(origin(instance.port) + '/ping/' + nonce, {
			signal: AbortSignal.timeout(120),
			redirect: 'error',
		})
		const ours = (await res.text()) === proof(instance.key, nonce)
		return { state: ours ? 'ready' : 'gone', instance }
	} catch (error) {
		const slow = error instanceof Error && error.name === 'TimeoutError'
		return { state: slow ? 'busy' : 'gone', instance }
	}
}

/** Null when another server was recorded since `gone` was read. */
export function publish(
	home: string,
	port: number,
	gone: Instance | null,
): Instance | null {
	if (recorded(home)?.key !== gone?.key) return null
	const instance = {
		pid: process.pid,
		port,
		key: randomBytes(32).toString('hex'),
	}
	const tmp = recordPath(home) + '.' + instance.pid
	writeFileSync(tmp, JSON.stringify(instance), { mode: 0o600 })
	renameSync(tmp, recordPath(home))
	return instance
}

export function retire(home: string, instance: Instance) {
	if (recorded(home)?.key === instance.key) unlinkSync(recordPath(home))
}
