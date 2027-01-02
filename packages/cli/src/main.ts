#!/usr/bin/env -S bun --install=disable

declare const __LIVE_ASSETS__: Record<string, string>
if (process.argv[2] === '--live-server') {
	const { startServer } = await import('./live/server.ts')
	await startServer(__LIVE_ASSETS__)
} else {
	if (process.argv[2] === '--catalog-refresh') {
		const { runRefreshWorker } = await import('./catalog/refresh-worker.ts')
		process.exit(await runRefreshWorker())
	}

	const { default: app } = await import('./index.ts')
	process.exit(await app.run())
}
export {}
