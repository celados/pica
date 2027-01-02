import { cacheDir } from '../paths.ts'
import { BUILTIN_VENDORS } from '../vendors/builtins.ts'
import {
	adoptRefreshLock,
	isCatalogRefreshDisabled,
	refreshCatalogNow,
	releaseRefreshLock,
	tryAcquireRefreshLock,
	WORKER_TIMEOUT_MS,
} from './cache.ts'
import { refreshExtension } from './source.ts'

/**
 * Detached background refresh entrypoint (`pica --catalog-refresh`).
 * Silent, single-flight, bounded by a hard timeout, never fails loudly.
 */
export async function runRefreshWorker(): Promise<number> {
	if (isCatalogRefreshDisabled()) return 0
	const dir = cacheDir()
	const token = process.env.PICA_REFRESH_TOKEN?.trim()
	const held = token
		? (adoptRefreshLock(dir, token) ??
			tryAcquireRefreshLock(dir, { phase: 'running' }))
		: tryAcquireRefreshLock(dir, { phase: 'running' })
	if (!held) return 0

	const timeoutMs = Number(process.env.PICA_REFRESH_TIMEOUT_MS)
	const signal = AbortSignal.timeout(
		Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : WORKER_TIMEOUT_MS,
	)

	try {
		const prefix = process.env.PICA_REFRESH_EXTENSION
		if (prefix) {
			await refreshExtension(prefix, dir, signal)
			return 0
		}
		await refreshCatalogNow({
			vendors: BUILTIN_VENDORS,
			cacheDir: dir,
			signal,
			manifestTimeoutMs: 15_000,
			packageTimeoutMs: 30_000,
		})
	} catch {
		// Never write to terminal or crash loudly from background refresh.
	} finally {
		releaseRefreshLock(dir, held)
	}
	return 0
}
