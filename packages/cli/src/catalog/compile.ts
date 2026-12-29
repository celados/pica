import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
	deterministicGzip,
	readSnapshotFile,
	serializeCatalogDb,
} from './db.ts'

const SNAPSHOT_PATH = fileURLToPath(
	new URL('../../catalog/snapshot.json.gz', import.meta.url),
)
const DIST_DB_PATH = fileURLToPath(
	new URL('../../dist/catalog.db.gz', import.meta.url),
)

/**
 * Build-time compiler: turns the committed provider-neutral JSON snapshot into
 * a compact gzipped SQLite DB (`dist/catalog.db.gz`) shipped beside `dist/pica`.
 */
function main(): void {
	const started = performance.now()
	const snapshot = readSnapshotFile(SNAPSHOT_PATH)
	const rawDb = serializeCatalogDb(snapshot)
	const gz = deterministicGzip(rawDb)
	mkdirSync(dirname(DIST_DB_PATH), { recursive: true })
	const tmp = `${DIST_DB_PATH}.tmp-${process.pid}`
	writeFileSync(tmp, gz)
	renameSync(tmp, DIST_DB_PATH)
	const elapsed = Math.round(performance.now() - started)
	console.log(
		`dist/catalog.db.gz  ${(gz.byteLength / 1024).toFixed(1)} kB (raw ${(rawDb.byteLength / 1024).toFixed(1)} kB, ${snapshot.models.length} models, ${elapsed}ms)`,
	)
}

if (import.meta.main) {
	main()
}
