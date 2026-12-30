import { createHmac, randomBytes } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as v from 'valibot'

import { isAlive } from '../boards/store.ts'

const version = 1
const record = v.object({
	version: v.literal(version),
	pid: v.pipe(v.number(), v.integer(), v.minValue(1)),
	port: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535)),
	key: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
})
export type Instance = v.InferOutput<typeof record>
export const origin = (port: number) => 'http://127.0.0.1:' + port
export const proof = (key: string, value: string) =>
	createHmac('sha256', key).update(value).digest('hex')
const path = (home: string) => join(home, `live-v${version}.json`)

export function current(home: string) {
	try {
		const instance = v.parse(
			record,
			JSON.parse(readFileSync(path(home), 'utf8')),
		)
		return isAlive(instance.pid) ? instance : null
	} catch {
		return null
	}
}

export function publish(home: string, port: number): Instance | null {
	if (current(home)) return null
	const instance = {
		version,
		pid: process.pid,
		port,
		key: randomBytes(32).toString('hex'),
	} as const
	const tmp = path(home) + '.' + instance.pid
	writeFileSync(tmp, JSON.stringify(instance), { mode: 0o600 })
	renameSync(tmp, path(home))
	return instance
}
