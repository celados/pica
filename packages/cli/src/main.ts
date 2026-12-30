#!/usr/bin/env -S bun --install=disable

import app from './index.ts'

if (process.argv[2] === '--catalog-refresh') {
	const { runRefreshWorker } = await import('./catalog/cache.ts')
	process.exit(await runRefreshWorker())
}

process.exit(await app.run())
