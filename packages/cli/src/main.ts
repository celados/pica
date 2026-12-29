#!/usr/bin/env bun

import app from './index.ts'
import { argvOf } from './repl/program.ts'

if (process.argv[2] === '--catalog-refresh') {
	const { runRefreshWorker } = await import('./catalog/cache.ts')
	process.exit(await runRefreshWorker())
}

process.exit(await app.run(argvOf(process.argv.slice(2))))
