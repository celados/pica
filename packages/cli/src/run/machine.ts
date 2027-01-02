import type { Machine } from './executor.ts'

const DOWNLOAD_MS = 10 * 60_000
const REFUSED_STATUS = new Set([401, 403])
const GONE_STATUS = new Set([404, 410])

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		// It runs, but belongs to someone else.
		return (error as { code?: unknown }).code === 'EPERM'
	}
}

export const machine: Machine = {
	now: () => Date.now(),
	sleep: (ms, signal) =>
		new Promise((resolve) => {
			if (signal.aborted) return resolve()
			const done = () => {
				clearTimeout(timer)
				signal.removeEventListener('abort', done)
				resolve()
			}
			const timer = setTimeout(done, ms)
			signal.addEventListener('abort', done)
		}),
	pid: process.pid,
	isAlive,
	async download(url, signal) {
		const response = await fetch(url, {
			signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_MS)]),
		})
		const host = new URL(url).host
		if (REFUSED_STATUS.has(response.status))
			return {
				kind: 'refused',
				message: `HTTP ${response.status} from ${host}`,
			}
		if (GONE_STATUS.has(response.status))
			return { kind: 'gone', message: `HTTP ${response.status} from ${host}` }
		// 206 is a part, 204 is nothing: neither is the file.
		if (response.status !== 200 || !response.body)
			throw new Error(`HTTP ${response.status} from ${host}`)
		const contentType = response.headers.get('content-type')
		return {
			kind: 'ok',
			body: response.body,
			...(contentType ? { contentType } : {}),
		}
	},
}
