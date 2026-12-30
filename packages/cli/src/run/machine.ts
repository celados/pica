import type { Machine } from './executor.ts'

const DOWNLOAD_MS = 10 * 60_000
const DEAD_ADDRESS_STATUS = new Set([401, 403, 404, 410])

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
		if (DEAD_ADDRESS_STATUS.has(response.status)) return null
		if (!response.ok || !response.body)
			throw new Error(`HTTP ${response.status} from ${new URL(url).host}`)
		const contentType = response.headers.get('content-type')
		return { body: response.body, ...(contentType ? { contentType } : {}) }
	},
}
