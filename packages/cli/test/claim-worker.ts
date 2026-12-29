// One of several processes that open the same new ledger and claim one job.
import { identityOf } from '@celados/pica-core/identity'

import { Ledger } from '../src/ledger/ledger.ts'

const [, , path] = process.argv
if (!path) throw new Error('usage: claim-worker <ledger>')
const request = { model: 'fal:x', input: { prompt: 'cat' }, take: 0 }
const job = await identityOf(request)
const claim = new Ledger(path).claim({
	job,
	request,
	provider: 'fal:main',
	price: null,
	budget: { perRunNanoUsd: 1, perDayNanoUsd: 1, dayStart: 0 },
	runId: String(process.pid),
	owner: process.pid,
	replaces: null,
	now: Date.now(),
})
console.log(claim.kind)
