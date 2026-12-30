import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Loaded before every test file: a test that names no data folder of its own
// must not write into the ledger and the files of whoever runs it.
process.env.PICA_HOME = mkdtempSync(join(tmpdir(), 'pica-test-home-'))
process.env.PICA_LIVE = '0'
