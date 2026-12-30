// Property test for live canvas step 1 (§8 step 1):
// Generates random scripts combining loops, Promise.all, helper functions,
// duplicate requests, multi-image outputs, byte-identical outputs across
// distinct steps and within a single step, local file() inputs, and job()
// references. Verifies against FakeVendor + real Ledger + real Run + boards.db:
//   1. The edges recorded by `plan` equal those recorded by `run`.
//   2. The paid requests of `run` with recording ON equal those with recording OFF.
//   3. Provenance never enters `job_…` ids, ledger inputs, or vendor requests.
//   4. A broken `boards.db` never stops or alters a run.
// Replays deterministically with `PICA_SEED=<n>`.

import type { Link, Received } from '@celados/pica-testkit/vendor'

import { runTurn } from '@celados/argc-repl/durable'
import { canonical } from '@celados/pica-core/canonical'
import { identityOf } from '@celados/pica-core/identity'
import { isRecord } from '@celados/pica-core/pointer'
import { FakeVendor, type FakeModel } from '@celados/pica-testkit/vendor'
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Bench } from '../src/bench.ts'
import type { CatalogModelRecord } from '../src/catalog/db.ts'
import type { PicaConfig } from '../src/config/define.ts'
import type { Machine } from '../src/run/executor.ts'

import {
	extractEdges,
	isRecordedFile,
	type FileSource,
} from '../src/boards/provenance.ts'
import { BoardStore, type NodeRecord } from '../src/boards/store.ts'
import { LocalFiles } from '../src/files/local.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { Run } from '../src/run/executor.ts'
import {
	createRunHost,
	finishRunTrace,
	type RunTraceState,
} from '../src/script/host.ts'
import {
	createPlanHost,
	finishPlanTrace,
	formatPlanReport,
	type PlanEnv,
	type PlanState,
} from '../src/script/plan-host.ts'

const UNIT = 10_000_000 // $0.01

const MODELS: Record<string, FakeModel> = {
	one: {
		fileNanoUsd: UNIT,
		files: 1,
		quote: 'exact',
		bill: 'measured',
		answers: 'later',
	},
	multi: {
		fileNanoUsd: UNIT,
		files: 3,
		quote: 'exact',
		bill: 'measured',
		answers: 'later',
	},
	twin: {
		fileNanoUsd: UNIT,
		files: 2,
		quote: 'exact',
		bill: 'measured',
		answers: 'later',
	},
	edit: {
		fileNanoUsd: UNIT,
		files: 1,
		quote: 'exact',
		bill: 'measured',
		answers: 'later',
	},
	mix: {
		fileNanoUsd: UNIT,
		files: 2,
		quote: 'exact',
		bill: 'measured',
		answers: 'later',
	},
}

const fileOutputSchema = {
	type: 'object',
	format: 'file',
	properties: { at: { type: 'integer' } },
}

function catalogRecordOf(name: string): CatalogModelRecord {
	const spec = MODELS[name]!
	const inputProps: Record<string, unknown> = {
		prompt: { type: 'string' },
	}
	const required = ['prompt']
	if (name === 'edit') {
		inputProps.image_url = { type: 'string' }
		required.push('image_url')
	} else if (name === 'mix') {
		inputProps.image_url = { type: 'string' }
		inputProps.ref_url = { type: 'string' }
		required.push('image_url', 'ref_url')
	}
	return {
		model: {
			id: `sim:${name}`,
			description: `Simulated model ${name}`,
			task:
				name === 'edit' || name === 'mix' ? 'image-to-image' : 'text-to-image',
			status: 'active',
			inputSchema: {
				type: 'object',
				properties: inputProps,
				required,
			},
			outputSchema: {
				type: 'object',
				properties: {
					out: {
						type: 'array',
						minItems: spec.files,
						maxItems: spec.files,
						items: fileOutputSchema,
					},
					seed: { type: 'integer' },
				},
			},
		},
		category: 'image',
		unitPrice: spec.fileNanoUsd / 1e9,
		unit: 'image',
		defaultCredits: null,
		generatedAt: '2026-12-30T00:00:00.000Z',
	}
}

const CONFIG: PicaConfig = {
	providers: [],
	outDir: './out',
	storage: undefined,
	budget: { perRunUsd: 100, perDayUsd: 1000, allowUnpriced: [] },
}

/** Simple deterministic xorshift32 PRNG. */
class Rng {
	#state: number
	constructor(seed: number) {
		this.#state = seed >>> 0 || 1
	}
	next(): number {
		let x = this.#state
		x ^= x << 13
		x ^= x >>> 17
		x ^= x << 5
		this.#state = x >>> 0
		return this.#state / 0x1_0000_0000
	}
	int(max: number): number {
		return Math.floor(this.next() * max)
	}
	pick<T>(items: readonly T[]): T {
		return items[this.int(items.length)]!
	}
	bool(p = 0.5): boolean {
		return this.next() < p
	}
}

const IDENTICAL_BYTES = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
])

function makeWorld(seed: number, rootDir: string, seededJobId: string) {
	const rng = new Rng(seed)
	let clock = 1_000_000
	const ledger = new Ledger(':memory:')
	const filesDir = join(rootDir, 'files')
	mkdirSync(filesDir, { recursive: true })
	const files = new LocalFiles(filesDir)

	const vendor = new FakeVendor({
		prefix: 'sim',
		recovery: 'lookup',
		models: MODELS,
		now: () => clock,
		fate: () => ({
			fails: false,
			readyAt: clock + rng.int(10),
			listedAt: clock,
		}),
	})

	const link: Link = {
		wait: async () => {
			// Random micro-delays shuffle parallel branch completion orders.
			const ticks = rng.int(4)
			clock += ticks
			for (let i = 0; i < ticks; i += 1) await Promise.resolve()
		},
		trouble: () => null,
	}

	const provider = vendor.provider('main', link)
	const machine: Machine = {
		now: () => {
			clock += 1
			return clock
		},
		sleep: async (ms) => {
			clock += Math.max(1, ms)
			await Promise.resolve()
		},
		pid: 4242,
		isAlive: () => true,
		download: async (url) => {
			const name = url.slice('https://files.example/'.length)
			// `twin` outputs ALWAYS share IDENTICAL_BYTES across all steps and indices!
			const match = /^(.*)-(\d+)$/u.exec(name)
			const reqId = match ? match[1]! : name
			const index = match ? match[2]! : '0'
			const req = vendor.received.find((each) => each.id === reqId)
			const bytes =
				req?.model === 'twin'
					? IDENTICAL_BYTES
					: new TextEncoder().encode(
							`bytes:${req ? `${req.model}:${req.body}` : name}:${index}`,
						)
			return {
				body: new Blob([bytes]).stream(),
				contentType: 'image/png',
			}
		},
	}

	// Pre-seed a done job so scripts can reference `job(seededJobId)`.
	const seedBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6])
	const seedSha = createHash('sha256').update(seedBytes).digest('hex')
	const seedDir = join(filesDir, seedSha.slice(0, 2))
	mkdirSync(seedDir, { recursive: true })
	writeFileSync(join(seedDir, `${seedSha}.png`), seedBytes)
	ledger.addFile(
		{ sha256: seedSha, contentType: 'image/png', size: seedBytes.byteLength },
		null,
		clock,
	)
	const seedReq = {
		model: 'sim:one',
		input: { prompt: 'pre-seeded' },
		take: 0,
	}
	const claim = ledger.claim({
		job: {
			id: seededJobId,
			identity: `seed_${seededJobId}`,
			input: canonical(seedReq.input),
		},
		request: seedReq,
		provider: 'sim:main',
		price: null,
		budget: {
			perRunNanoUsd: 100e9,
			perDayNanoUsd: 1000e9,
			dayStart: 0,
		},
		runId: 'run_seed',
		owner: 1,
		replaces: null,
		now: clock,
	})
	if (claim.kind === 'claimed') {
		ledger.send(
			claim.attempt.id,
			{ model: 'one', body: seedReq.input },
			{ owner: 1, sentAt: clock },
			false,
		)
		ledger.delivering(claim.attempt.id, {
			data: { out: [{ $output: 0 }], seed: 1 },
			files: [{ sha256: seedSha }],
		})
		ledger.done(
			claim.attempt.id,
			{ out: [{ $file: seedSha }], seed: 1 },
			UNIT,
			clock,
		)
	}

	let runCounter = 0
	const bench: Bench = {
		ledger,
		files,
		storage: null,
		outDir: join(rootDir, 'out'),
		projectConfig: null,
		budget: CONFIG.budget,
		run: (options) =>
			new Run({
				ledger,
				files,
				providers: [provider],
				machine,
				runId: options?.runId ?? `run_sim_${++runCounter}`,
				budget: {
					perRunNanoUsd: 100e9,
					perDayNanoUsd: 1000e9,
					dayStart: 0,
				},
				allowUnpriced: new Set(),
				deadline: clock + 1_000_000,
				catalogSchema: (id) => {
					const name = id.slice('sim:'.length)
					const rec = catalogRecordOf(name)
					return {
						inputSchema: rec.model.inputSchema,
						outputSchema: rec.model.outputSchema,
						category: rec.category,
					}
				},
				...(options?.onAttempt ? { onAttempt: options.onAttempt } : {}),
			}),
		validate: async (request) => {
			const raw = JSON.stringify(request.input)
			if (raw.includes('$source') || raw.includes('$from')) {
				throw new Error('provenance leaked into validated request.input')
			}
		},
	}

	const planEnv: PlanEnv = {
		config: CONFIG,
		projectConfig: null,
		ledger,
		files,
		providers: [provider],
		describe: async (id) => catalogRecordOf(id.slice('sim:'.length)),
	}

	return { vendor, ledger, bench, planEnv }
}

/**
 * Generates a random script exercising loops, Promise.all, helper functions,
 * duplicate requests, multi-image steps, byte-identical outputs, file(), and job().
 */
function generateRandomScript(
	seed: number,
	seededJobId: string,
	localFileA: string,
	localFileB: string,
): string {
	const rng = new Rng(seed)
	const lines: string[] = [
		`const fA = file(${JSON.stringify(localFileA)})`,
		`const fB = file(${JSON.stringify(localFileB)})`,
		`const old = await job(${JSON.stringify(seededJobId)})`,
		`const draw = (model, prompt, take = 0) => generate(model, { prompt }, { take })`,
		`const edit = (prompt, img) => generate('sim:edit', { prompt, image_url: img })`,
		`const mix = (prompt, a, b) => generate('sim:mix', { prompt, image_url: a, ref_url: b })`,
	]

	type FileExpr = string
	const pool: FileExpr[] = ['fA', 'fB', 'old.result.out[0]']
	let counter = 0
	const nextPrompt = (tag: string) => `${tag}_${seed}_${++counter}`

	// 1. Two byte-identical `sim:twin` steps (always included to guard against content-hash edge matching).
	lines.push(
		`// Byte-identical twins`,
		`const [t1, t2] = await Promise.all([draw('sim:twin', ${JSON.stringify(nextPrompt('twinA'))}), draw('sim:twin', ${JSON.stringify(nextPrompt('twinB'))})])`,
	)
	pool.push(
		't1.result.out[0]',
		't1.result.out[1]',
		't2.result.out[0]',
		't2.result.out[1]',
	)

	// 2. Multi-image step + loop over its images.
	const loopCount = 2 + rng.int(2)
	lines.push(
		`// Multi-image batch`,
		`const multi = await draw('sim:multi', ${JSON.stringify(nextPrompt('multi'))})`,
		`const looped = []`,
		`for (let i = 0; i < ${loopCount}; i++) {`,
		`  looped.push(await edit('loop_' + i + '_${seed}', multi.result.out[i % 3]))`,
		`}`,
	)
	pool.push(
		'multi.result.out[0]',
		'multi.assets[1]',
		'multi.result.out[2]',
		'looped[0].result.out[0]',
	)

	// 3. Duplicate request (sequential or concurrent) whose duplicate handle feeds a downstream step.
	const dupPrompt = nextPrompt('dup')
	if (rng.bool()) {
		lines.push(
			`const d1 = await draw('sim:one', ${JSON.stringify(dupPrompt)})`,
			`const d2 = await draw('sim:one', ${JSON.stringify(dupPrompt)})`,
			`const afterDup = await edit(${JSON.stringify(nextPrompt('afterDup'))}, d2.result.out[0])`,
		)
	} else {
		lines.push(
			`const [d1, d2] = await Promise.all([draw('sim:one', ${JSON.stringify(dupPrompt)}), draw('sim:one', ${JSON.stringify(dupPrompt)})])`,
			`const afterDup = await edit(${JSON.stringify(nextPrompt('afterDup'))}, d2.result.out[0])`,
		)
	}
	pool.push('d1.result.out[0]', 'afterDup.result.out[0]')

	// 4. Random parallel multi-step chains in Promise.all (exercises out-of-order completion).
	const branchCount = 2 + rng.int(3)
	const branches: string[] = []
	for (let b = 0; b < branchCount; b += 1) {
		const src1 = rng.pick(pool)
		const src2 = rng.pick(pool)
		const p1 = nextPrompt(`b${b}_1`)
		const p2 = nextPrompt(`b${b}_2`)
		if (rng.bool()) {
			branches.push(
				`(async () => { const s = await mix(${JSON.stringify(p1)}, ${src1}, ${src2}); return await edit(${JSON.stringify(p2)}, s.result.out[${rng.int(2)}]) })()`,
			)
		} else {
			branches.push(
				`(async () => { const s = await edit(${JSON.stringify(p1)}, ${src1}); return await mix(${JSON.stringify(p2)}, s.result.out[0], ${src2}) })()`,
			)
		}
	}
	lines.push(`const parallel = await Promise.all([${branches.join(', ')}])`)

	// 5. Final fan-in consuming parallel outputs + twin outputs.
	const finalA = `parallel[${rng.int(branchCount)}].result.out[0]`
	const finalB = rng.pick([
		't1.result.out[1]',
		't2.result.out[0]',
		'fB',
		'old.result.out[0]',
	])
	lines.push(
		`const fin = await mix(${JSON.stringify(nextPrompt('final'))}, ${finalA}, ${finalB})`,
		`fin`,
	)

	return lines.join('\n')
}

/**
 * Computes order-independent structural edges for a trace's nodes so `plan`
 * (placeholders, no output sha256) and `run` (real files, arbitrary parallel
 * completion order) can be compared directly.
 */
function canonicalEdgesOf(nodes: readonly NodeRecord[]): string[] {
	const bySeq = new Map<number, NodeRecord>()
	for (const node of nodes) bySeq.set(node.seq, node)

	const sigMemo = new Map<number, string>()
	const stripDynamic = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(stripDynamic)
		if (!isRecord(value)) return value
		if (isRecordedFile(value)) {
			const src = value.$source
			switch (src.kind) {
				case 'step':
					return { $step: sigOf(src.step), pointer: src.pointer }
				case 'file':
					return { $file: src.from }
				case 'job':
					return { $job: src.jobId, pointer: src.pointer }
				default: {
					const _exhaustive: never = src
					return _exhaustive
				}
			}
		}
		const out: Record<string, unknown> = {}
		for (const key of Object.keys(value).sort()) {
			out[key] = stripDynamic(value[key])
		}
		return out
	}

	const sigOf = (seq: number): string => {
		const cached = sigMemo.get(seq)
		if (cached) return cached
		const node = bySeq.get(seq)!
		const sig = createHash('sha256')
			.update(
				canonical({
					model: node.model,
					take: node.take,
					params: stripDynamic(node.params),
				}),
			)
			.digest('hex')
			.slice(0, 16)
		sigMemo.set(seq, sig)
		return sig
	}

	const formatFrom = (source: FileSource): string => {
		switch (source.kind) {
			case 'step':
				return `step:${sigOf(source.step)}:${source.pointer}`
			case 'file':
				return `file:${source.from}`
			case 'job':
				return `job:${source.jobId}:${source.pointer}`
			default: {
				const _exhaustive: never = source
				return _exhaustive
			}
		}
	}

	const edges: string[] = []
	for (const node of nodes) {
		const toSig = sigOf(node.seq)
		for (const edge of extractEdges(node.seq, node.params)) {
			edges.push(`${formatFrom(edge.from)} -> ${toSig}:${edge.toPointer}`)
		}
	}
	return edges.sort()
}

function summarizePaid(received: readonly Received[]): string[] {
	return received
		.map((each) =>
			canonical({
				model: each.model,
				body: each.body,
				costNanoUsd: each.costNanoUsd,
			}),
		)
		.sort()
}

const tempRoot = mkdtempSync(join(tmpdir(), 'pica-graph-oracle-'))
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }))

const localFileA = join(tempRoot, 'local-a.png')
const localFileB = join(tempRoot, 'local-b.png')
// Intentionally byte-identical local files at different paths!
writeFileSync(localFileA, IDENTICAL_BYTES)
writeFileSync(localFileB, IDENTICAL_BYTES)

const SEEDED_JOB_ID = (
	await identityOf({
		model: 'sim:one',
		input: { prompt: 'pre-seeded' },
		take: 0,
	})
).id

async function checkSeed(seed: number): Promise<void> {
	const caseDir = join(tempRoot, `seed-${seed}`)
	mkdirSync(caseDir, { recursive: true })
	const code = generateRandomScript(seed, SEEDED_JOB_ID, localFileA, localFileB)
	const dbPath = join(caseDir, 'boards.db')

	// 1. Run `plan` with recording ON.
	const planWorld = makeWorld(seed, join(caseDir, 'plan'), SEEDED_JOB_ID)
	const planLedgerBefore = planWorld.ledger.tables()
	const planState: PlanState = {
		env: null,
		steps: [],
		stopped: null,
		stopController: new AbortController(),
		recorder: null,
		finished: false,
	}
	const planFacts = await runTurn({
		root: 'pica',
		code,
		host: createPlanHost(caseDir, planState, {
			code,
			board: `seed-${seed}`,
			boardsDbPath: dbPath,
			openEnv: async () => planWorld.planEnv,
		}),
	})
	await finishPlanTrace(planState, planFacts.error)
	if (planFacts.error) {
		throw new Error(
			`PICA_SEED=${seed}: plan failed unexpectedly: ${planFacts.error.message}`,
		)
	}
	if (planWorld.vendor.received.length !== 0) {
		throw new Error(`PICA_SEED=${seed}: plan sent a paid request`)
	}
	expect(planWorld.ledger.tables()).toEqual(planLedgerBefore)

	// 2. Run `run` with recording ON.
	const runWorld = makeWorld(seed + 10_000, join(caseDir, 'run'), SEEDED_JOB_ID)
	const runState: RunTraceState = {
		recorder: null,
		bench: null,
		finished: false,
	}
	const runFacts = await runTurn({
		root: 'pica',
		code,
		host: createRunHost(code, {
			cwd: caseDir,
			board: `seed-${seed}`,
			state: runState,
			boardsDbPath: dbPath,
			openBench: async () => runWorld.bench,
			skipHarvest: true,
		}),
	})
	finishRunTrace(runState, runFacts.error)
	if (runFacts.error) {
		throw new Error(
			`PICA_SEED=${seed}: run (recorded) failed: ${runFacts.error.message}`,
		)
	}

	// 3. Run `run` with recording OFF.
	const plainWorld = makeWorld(
		seed + 20_000,
		join(caseDir, 'plain'),
		SEEDED_JOB_ID,
	)
	const plainFacts = await runTurn({
		root: 'pica',
		code,
		host: createRunHost(code, {
			cwd: caseDir,
			record: false,
			openBench: async () => plainWorld.bench,
			skipHarvest: true,
		}),
	})
	if (plainFacts.error) {
		throw new Error(
			`PICA_SEED=${seed}: run (unrecorded) failed: ${plainFacts.error.message}`,
		)
	}

	// 4. Compare recorded edges of `plan` vs `run`.
	const store = new BoardStore(dbPath, { readOnly: true })
	let planNodes: NodeRecord[]
	let runNodes: NodeRecord[]
	try {
		planNodes = store.nodes(planState.recorder!.traceId!)
		runNodes = store.nodes(runState.recorder!.traceId!)
	} finally {
		store.close()
	}

	const planEdges = canonicalEdgesOf(planNodes)
	const runEdges = canonicalEdgesOf(runNodes)
	if (canonical(planEdges) !== canonical(runEdges)) {
		throw new Error(`PICA_SEED=${seed}: plan edges differ from run edges`)
	}
	if (planNodes.length !== runNodes.length) {
		throw new Error(
			`PICA_SEED=${seed}: plan node count (${planNodes.length}) != run node count (${runNodes.length})`,
		)
	}

	// 5. Compare paid requests (recorded vs unrecorded) and ensure zero provenance leakage.
	const paidRecorded = summarizePaid(runWorld.vendor.received)
	const paidPlain = summarizePaid(plainWorld.vendor.received)
	if (canonical(paidRecorded) !== canonical(paidPlain)) {
		throw new Error(
			`PICA_SEED=${seed}: paid requests with recording differ from recording off`,
		)
	}
	for (const req of runWorld.vendor.received) {
		if (req.body.includes('$source') || req.body.includes('$from')) {
			throw new Error(
				`PICA_SEED=${seed}: provenance leaked into vendor request body`,
			)
		}
	}

	// 6. Verify every job id matches unrecorded run and has no provenance in ledger input.
	const recordedJobIds = runWorld.ledger
		.tables()
		.jobs.map((j) => String(j.id))
		.sort()
	const plainJobIds = plainWorld.ledger
		.tables()
		.jobs.map((j) => String(j.id))
		.sort()
	if (canonical(recordedJobIds) !== canonical(plainJobIds)) {
		throw new Error(`PICA_SEED=${seed}: job ids changed when recording`)
	}
	for (const node of runNodes) {
		if (!node.jobId || !node.attemptId) {
			throw new Error(
				`PICA_SEED=${seed}: missing job_id or attempt_id on node ${node.seq}`,
			)
		}
		const stored = runWorld.ledger.request(node.jobId)
		const storedJson = JSON.stringify(stored?.input ?? null)
		if (storedJson.includes('$source') || storedJson.includes('$from')) {
			throw new Error(`PICA_SEED=${seed}: provenance leaked into ledger input`)
		}
		const attempt = runWorld.ledger.attempt(node.attemptId)
		if (attempt?.state !== 'done' || attempt.jobId !== node.jobId) {
			throw new Error(
				`PICA_SEED=${seed}: node attempt_id does not resolve to done ledger attempt`,
			)
		}
	}
}

const FIXED_SEEDS = [1, 2, 3, 4, 5, 42, 99, 1337, 2026]
const envSeed = process.env.PICA_SEED ? Number(process.env.PICA_SEED) : null
const SEEDS =
	envSeed !== null && Number.isFinite(envSeed)
		? [envSeed]
		: [...FIXED_SEEDS, Math.floor(Math.random() * 1_000_000) + 10_000]

describe('graph recording property oracle', () => {
	test.each(SEEDS)(
		'plan and run record identical edges and recording never changes paid requests (seed %i)',
		async (seed) => {
			await checkSeed(seed)
		},
	)

	test('provenance never enters job_… ids even when identical bytes come from different sources', async () => {
		const caseDir = join(tempRoot, 'provenance-id-check')
		mkdirSync(caseDir, { recursive: true })
		const world = makeWorld(7, caseDir, SEEDED_JOB_ID)
		const code = `
const t = await generate('sim:twin', { prompt: 'make twin' })
const fromStep = await generate('sim:edit', { prompt: 'same edit', image_url: t.result.out[0] })
const fromFile = await generate('sim:edit', { prompt: 'same edit', image_url: file(${JSON.stringify(localFileA)}) })
{ fromStep: fromStep.id, fromFile: fromFile.id }
`
		const state: RunTraceState = {
			recorder: null,
			bench: null,
			finished: false,
		}
		const facts = await runTurn({
			root: 'pica',
			code,
			host: createRunHost(code, {
				cwd: caseDir,
				state,
				boardsDbPath: join(caseDir, 'boards.db'),
				openBench: async () => world.bench,
				skipHarvest: true,
			}),
		})
		finishRunTrace(state, facts.error)
		expect(facts.error).toBeUndefined()
		const output = facts.output as { fromStep: string; fromFile: string }
		const expectedSha = createHash('sha256')
			.update(IDENTICAL_BYTES)
			.digest('hex')
		const expectedEdit = await identityOf({
			model: 'sim:edit',
			input: { prompt: 'same edit', image_url: { $file: expectedSha } },
			take: 0,
		})
		expect(output.fromStep).toBe(expectedEdit.id)
		expect(output.fromFile).toBe(expectedEdit.id)
		// Only 2 paid requests total: 1 twin + 1 edit (fromFile reused fromStep for free!).
		expect(world.vendor.received).toHaveLength(2)
		for (const req of world.vendor.received) {
			expect(req.body).not.toContain('$source')
		}
	})

	test('job.assets deduplicates repeated files in first-seen order matching 3.1.0 job ids', async () => {
		const caseDir = join(tempRoot, 'assets-dedup-check')
		mkdirSync(caseDir, { recursive: true })
		const world = makeWorld(11, caseDir, SEEDED_JOB_ID)

		// Pre-seed a finished job whose result names shaA twice (out[0], out[1]) and shaB once (out[2]).
		const bytesA = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 20, 30, 40])
		const bytesB = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 50, 60, 70, 80])
		const shaA = createHash('sha256').update(bytesA).digest('hex')
		const shaB = createHash('sha256').update(bytesB).digest('hex')
		for (const [sha, bytes] of [
			[shaA, bytesA],
			[shaB, bytesB],
		] as const) {
			const folder = join(caseDir, 'files', sha.slice(0, 2))
			mkdirSync(folder, { recursive: true })
			writeFileSync(join(folder, `${sha}.png`), bytes)
			world.ledger.addFile(
				{ sha256: sha, contentType: 'image/png', size: bytes.byteLength },
				null,
				1_000_000,
			)
		}
		const dupResultReq = {
			model: 'sim:multi',
			input: { prompt: 'repeats-first-file' },
			take: 0,
		}
		const dupJob = await identityOf(dupResultReq)
		const claim = world.ledger.claim({
			job: dupJob,
			request: dupResultReq,
			provider: 'sim:main',
			price: null,
			budget: { perRunNanoUsd: 100e9, perDayNanoUsd: 1000e9, dayStart: 0 },
			runId: 'run_seed_dup',
			owner: 1,
			replaces: null,
			now: 1_000_000,
		})
		if (claim.kind === 'claimed') {
			world.ledger.send(
				claim.attempt.id,
				{ model: 'multi', body: dupResultReq.input },
				{ owner: 1, sentAt: 1_000_000 },
				false,
			)
			world.ledger.delivering(claim.attempt.id, {
				data: {
					out: [{ $output: 0 }, { $output: 1 }, { $output: 2 }],
					seed: 1,
				},
				files: [{ sha256: shaA }, { sha256: shaA }, { sha256: shaB }],
			})
			world.ledger.done(
				claim.attempt.id,
				{
					out: [{ $file: shaA }, { $file: shaA }, { $file: shaB }],
					seed: 1,
				},
				UNIT,
				1_000_000,
			)
		}

		// In 3.1.0 (`filesOf`), `job.assets` is `[shaA, shaB]`, so `assets[1]` is `shaB` (first seen at `/out/2`).
		const code = `
const src = await generate('sim:multi', { prompt: 'repeats-first-file' })
const next = await generate('sim:edit', { prompt: 'use second unique asset', image_url: src.assets[1] })
{ count: src.assets.length, nextId: next.id }
`
		const dbPath = join(caseDir, 'boards.db')
		const state: RunTraceState = {
			recorder: null,
			bench: null,
			finished: false,
		}
		const facts = await runTurn({
			root: 'pica',
			code,
			host: createRunHost(code, {
				cwd: caseDir,
				state,
				boardsDbPath: dbPath,
				openBench: async () => world.bench,
				skipHarvest: true,
			}),
		})
		finishRunTrace(state, facts.error)
		expect(facts.error).toBeUndefined()

		const expectedNext = await identityOf({
			model: 'sim:edit',
			input: { prompt: 'use second unique asset', image_url: { $file: shaB } },
			take: 0,
		})
		expect(facts.output).toEqual({ count: 2, nextId: expectedNext.id })

		const store = new BoardStore(dbPath, { readOnly: true })
		try {
			const nodes = store.nodes(state.recorder!.traceId!)
			const edges = extractEdges(nodes[1]!.seq, nodes[1]!.params)
			expect(edges).toEqual([
				{
					from: { kind: 'step', step: nodes[0]!.seq, pointer: '/out/2' },
					fromSha256: shaB,
					toStep: nodes[1]!.seq,
					toPointer: '/image_url',
				},
			])
		} finally {
			store.close()
		}

		// `plan` on the same done job also deduplicates `assets` identically.
		const planState: PlanState = {
			env: null,
			steps: [],
			stopped: null,
			stopController: new AbortController(),
			recorder: null,
			finished: false,
		}
		const planFacts = await runTurn({
			root: 'pica',
			code,
			host: createPlanHost(caseDir, planState, {
				code,
				boardsDbPath: dbPath,
				openEnv: async () => world.planEnv,
			}),
		})
		await finishPlanTrace(planState, planFacts.error)
		expect(planFacts.error).toBeUndefined()
		expect(planState.steps[1]!.jobId).toBe(expectedNext.id)
		expect(planState.steps[1]!.sources).toEqual([
			{ kind: 'step', step: 1, pointer: '/out/2' },
		])
	})

	test('a first generate whose input download hangs does not hold up a second independent generate', async () => {
		const caseDir = join(tempRoot, 'independent-run-check')
		mkdirSync(caseDir, { recursive: true })
		const world = makeWorld(12, caseDir, SEEDED_JOB_ID)

		const hangRelease = Promise.withResolvers<void>()
		let slowStarted = false
		let fastCompletedWhileSlowHung = false

		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				if (new URL(req.url).pathname === '/hang.png') {
					slowStarted = true
					await hangRelease.promise
					return new Response(IDENTICAL_BYTES, {
						headers: { 'content-type': 'image/png' },
					})
				}
				return new Response('not found', { status: 404 })
			},
		})

		try {
			const slowUrl = `http://127.0.0.1:${server.port}/hang.png`
			const code = `
const slow = generate('sim:edit', { prompt: 'slow-input', image_url: file(${JSON.stringify(slowUrl)}) })
const fast = await generate('sim:one', { prompt: 'fast-independent' })
const doneSlow = await slow
{ fast: fast.id, slow: doneSlow.id }
`
			const state: RunTraceState = {
				recorder: null,
				bench: null,
				finished: false,
			}
			const baseRun = world.bench.run
			const observedBench: Bench = {
				...world.bench,
				run: (opts) =>
					baseRun({
						onAttempt: (attempt) => {
							opts?.onAttempt?.(attempt)
							if (
								attempt.state === 'done' &&
								world.ledger.request(attempt.jobId)?.input.prompt ===
									'fast-independent' &&
								slowStarted
							) {
								fastCompletedWhileSlowHung = true
								hangRelease.resolve()
							}
						},
					}),
			}

			const facts = await runTurn({
				root: 'pica',
				code,
				host: createRunHost(code, {
					cwd: caseDir,
					state,
					boardsDbPath: join(caseDir, 'boards.db'),
					openBench: async () => observedBench,
					skipHarvest: true,
				}),
			})
			finishRunTrace(state, facts.error)
			expect(facts.error).toBeUndefined()
			expect(fastCompletedWhileSlowHung).toBe(true)
			expect(world.vendor.received).toHaveLength(2)
		} finally {
			hangRelease.resolve()
			await server.stop(true)
		}
	})

	test('a throwing onAttempt callback never affects the executor', async () => {
		const caseDir = join(tempRoot, 'throwing-callback-check')
		mkdirSync(caseDir, { recursive: true })
		const world = makeWorld(13, caseDir, SEEDED_JOB_ID)
		let calls = 0
		const run = world.bench.run({
			onAttempt: () => {
				calls += 1
				throw new Error('recorder exploded')
			},
		})
		const outcome = await run.generate({
			model: 'sim:one',
			input: { prompt: 'callback-safe' },
			take: 0,
		})
		expect(outcome.kind).toBe('done')
		expect(calls).toBeGreaterThan(0)
	})

	test('a statement extraction surprise in lint never refuses a script in run or plan', () => {
		const makeExplodingAst = () => {
			let reads = 0
			return {
				type: 'Program',
				get body(): unknown {
					reads += 1
					// First read is `lintScript` (`Object.values`); second read is `extractStatements`.
					if (reads > 1) throw new Error('unexpected AST shape')
					return []
				},
			}
		}
		const runHost = createRunHost('1 + 1')
		expect(() =>
			runHost.lint?.({ code: '1 + 1', ast: makeExplodingAst() }),
		).not.toThrow()

		const planState: PlanState = {
			env: null,
			steps: [],
			stopped: null,
			stopController: new AbortController(),
		}
		const planHost = createPlanHost(tempRoot, planState, { code: '1 + 1' })
		expect(() =>
			planHost.lint?.({ code: '1 + 1', ast: makeExplodingAst() }),
		).not.toThrow()
	})

	test('a plan that stops early while another quote is in flight produces the same fingerprint each time', async () => {
		const caseDir = join(tempRoot, 'plan-early-stop-fp')
		mkdirSync(caseDir, { recursive: true })
		const dbPath = join(caseDir, 'boards.db')
		const code = `
const slow = generate('sim:one', { prompt: 'slow quote' })
const fast = await generate('sim:multi', { prompt: 'fast quote' })
let x = ''
try { x = fast.result.seed } catch { x = 'fallback' }
await generate('sim:one', { prompt: 'never-' + x })
`
		const runOnce = async (slowDelayMs: number) => {
			const world = makeWorld(
				14,
				join(caseDir, `d-${slowDelayMs}`),
				SEEDED_JOB_ID,
			)
			const baseProvider = world.planEnv.providers[0]!
			const delayedProvider = {
				...baseProvider,
				prepare: async (...args: Parameters<typeof baseProvider.prepare>) => {
					if (args[0].model === 'one' && slowDelayMs > 0) {
						await Bun.sleep(slowDelayMs)
					}
					return await baseProvider.prepare(...args)
				},
			}
			const planState: PlanState = {
				env: null,
				steps: [],
				stopped: null,
				stopController: new AbortController(),
				recorder: null,
				finished: false,
			}
			const quoteController = new AbortController()
			const facts = await runTurn({
				root: 'pica',
				code,
				signal: AbortSignal.any([
					quoteController.signal,
					planState.stopController.signal,
				]),
				host: createPlanHost(caseDir, planState, {
					code,
					board: 'early-stop',
					boardsDbPath: dbPath,
					quoteSignal: quoteController.signal,
					openEnv: async () => ({
						...world.planEnv,
						providers: [delayedProvider],
					}),
				}),
			})
			await finishPlanTrace(planState, facts.error)
			return planState
		}

		const fastFirst = await runOnce(0)
		const slowDelayed = await runOnce(120)

		expect(fastFirst.stopped?.field).toBe('result.seed')
		expect(slowDelayed.stopped?.field).toBe('result.seed')
		// Neither run executed the fallback after the caught stop.
		expect(fastFirst.steps).toHaveLength(2)
		expect(slowDelayed.steps).toHaveLength(2)

		const store = new BoardStore(dbPath, { readOnly: true })
		try {
			const board = store.board(realpathSync(caseDir), 'early-stop')
			const traces = store.traces(board!.id)
			expect(traces).toHaveLength(2)
			expect(traces[0]!.fingerprint).toBe(traces[1]!.fingerprint)
			expect(traces[0]!.fingerprint).not.toBeNull()
			expect(store.nodes(traces[0]!.id)).toHaveLength(2)
			expect(store.nodes(traces[1]!.id)).toHaveLength(2)
		} finally {
			store.close()
		}
	})

	test('a locked boards.db opens before the run deadline starts counting', async () => {
		const caseDir = join(tempRoot, 'locked-deadline-check')
		mkdirSync(caseDir, { recursive: true })
		const dbPath = join(caseDir, 'boards.db')
		const init = new BoardStore(dbPath)
		init.close()
		const locker = new Database(dbPath)
		locker.run('BEGIN EXCLUSIVE')
		try {
			const world = makeWorld(15, caseDir, SEEDED_JOB_ID)
			const baseProvider = world.planEnv.providers[0]!
			const realClockMachine: Machine = {
				now: () => Date.now(),
				sleep: async (ms) => await Bun.sleep(Math.min(ms, 5)),
				pid: process.pid,
				isAlive: () => true,
				download: async (url) => ({
					body: new Blob([new TextEncoder().encode(url)]).stream(),
					contentType: 'image/png',
				}),
			}
			const realClockBench: Bench = {
				...world.bench,
				run: (opts) =>
					new Run({
						ledger: world.ledger,
						files: world.bench.files,
						providers: [baseProvider],
						machine: realClockMachine,
						runId: opts?.runId ?? 'run_tight',
						budget: {
							perRunNanoUsd: 100e9,
							perDayNanoUsd: 1000e9,
							dayStart: 0,
						},
						allowUnpriced: new Set(),
						// Tight 80 ms real-clock deadline, shorter than the 140 ms lock timeout.
						deadline: Date.now() + 80,
						catalogSchema: (id) => {
							const rec = catalogRecordOf(id.slice('sim:'.length))
							return {
								inputSchema: rec.model.inputSchema,
								outputSchema: rec.model.outputSchema,
								category: rec.category,
							}
						},
						...(opts?.onAttempt ? { onAttempt: opts.onAttempt } : {}),
					}),
			}
			const code = `const a = await generate('sim:one', { prompt: 'must submit' })\na.id`
			const state: RunTraceState = {
				recorder: null,
				bench: null,
				finished: false,
			}
			const facts = await runTurn({
				root: 'pica',
				code,
				host: createRunHost(code, {
					cwd: caseDir,
					state,
					boardsDbPath: dbPath,
					boardStoreOptions: { busyTimeoutMs: 140 },
					openBench: async () => realClockBench,
					skipHarvest: true,
				}),
			})
			finishRunTrace(state, facts.error)
			expect(facts.error).toBeUndefined()
			expect(world.vendor.received).toHaveLength(1)
			expect(state.recorder?.notice).toContain('Board recording skipped')
		} finally {
			locker.run('ROLLBACK')
			locker.close()
		}
	})

	test('swapping input file bytes across two top-level statements changes the fingerprint', async () => {
		const caseDir = join(tempRoot, 'swapped-statements-fp')
		mkdirSync(caseDir, { recursive: true })
		const frontPath = join(caseDir, 'front.png')
		const backPath = join(caseDir, 'back.png')
		const bytesFront = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 1, 1, 1])
		const bytesBack = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 2, 2, 2])
		const code = `
const front = await generate('sim:edit', { prompt: 'same', image_url: file(${JSON.stringify(frontPath)}) })
const back = await generate('sim:edit', { prompt: 'same', image_url: file(${JSON.stringify(backPath)}) })
{ front, back }
`
		const dbPath = join(caseDir, 'boards.db')
		// Run once first so both jobs exist as `hit` in the shared ledger — then
		// both nodes in `plan` have identical `planKind: 'hit'` and differ ONLY by
		// their top-level statement index and input file bytes.
		const world = makeWorld(16, caseDir, SEEDED_JOB_ID)
		writeFileSync(frontPath, bytesFront)
		writeFileSync(backPath, bytesBack)
		await runTurn({
			root: 'pica',
			code,
			host: createRunHost(code, {
				cwd: caseDir,
				record: false,
				openBench: async () => world.bench,
				skipHarvest: true,
			}),
		})

		const planOnce = async (f: Uint8Array, b: Uint8Array) => {
			writeFileSync(frontPath, f)
			writeFileSync(backPath, b)
			const planState: PlanState = {
				env: null,
				steps: [],
				stopped: null,
				stopController: new AbortController(),
			}
			const facts = await runTurn({
				root: 'pica',
				code,
				host: createPlanHost(caseDir, planState, {
					code,
					board: 'swap-test',
					boardsDbPath: dbPath,
					openEnv: async () => world.planEnv,
				}),
			})
			await finishPlanTrace(planState, facts.error)
			expect(facts.error).toBeUndefined()
		}
		await planOnce(bytesFront, bytesBack)
		await planOnce(bytesBack, bytesFront)

		const store = new BoardStore(dbPath, { readOnly: true })
		try {
			const board = store.board(realpathSync(caseDir), 'swap-test')
			const traces = store.traces(board!.id)
			expect(traces).toHaveLength(2)
			expect(traces[0]!.fingerprint).not.toBe(traces[1]!.fingerprint)
		} finally {
			store.close()
		}
	})

	test('an unfinished quote past the grace cap records the step with a reason and leaves fingerprint null', async () => {
		const caseDir = join(tempRoot, 'unfinished-quote-check')
		mkdirSync(caseDir, { recursive: true })
		const dbPath = join(caseDir, 'boards.db')
		const code = `
const slow = generate('sim:one', { prompt: 'never finishes quoting' })
const fast = await generate('sim:multi', { prompt: 'traps early' })
fast.result.seed
`
		const releaseSlow = Promise.withResolvers<void>()
		try {
			const world = makeWorld(17, caseDir, SEEDED_JOB_ID)
			const baseProvider = world.planEnv.providers[0]!
			const hangingProvider = {
				...baseProvider,
				prepare: async (...args: Parameters<typeof baseProvider.prepare>) => {
					if (args[0].model === 'one') await releaseSlow.promise
					return await baseProvider.prepare(...args)
				},
			}
			const planState: PlanState = {
				env: null,
				steps: [],
				stopped: null,
				stopController: new AbortController(),
			}
			const quoteController = new AbortController()
			const facts = await runTurn({
				root: 'pica',
				code,
				signal: AbortSignal.any([
					quoteController.signal,
					planState.stopController.signal,
				]),
				host: createPlanHost(caseDir, planState, {
					code,
					board: 'unfinished-quote',
					boardsDbPath: dbPath,
					quoteSignal: quoteController.signal,
					openEnv: async () => ({
						...world.planEnv,
						providers: [hangingProvider],
					}),
				}),
			})
			await finishPlanTrace(planState, facts.error, { quoteGraceMs: 40 })

			const report = formatPlanReport(planState)
			expect(report).toContain('sim:one')
			expect(report).toContain(
				'no price: quote did not finish before plan stopped',
			)
			expect(report).not.toContain('Unpriced: blocked')

			const store = new BoardStore(dbPath, { readOnly: true })
			try {
				const board = store.board(realpathSync(caseDir), 'unfinished-quote')
				const traces = store.traces(board!.id)
				expect(traces).toHaveLength(1)
				expect(traces[0]!.fingerprint).toBeNull()
				const nodes = store.nodes(traces[0]!.id)
				expect(nodes).toHaveLength(2)
				expect(nodes[0]!.model).toBe('sim:one')
				expect(nodes[0]!.quoteNanoUsd).toBeNull()
				expect(nodes[0]!.unpricedReason).toBe(
					'quote did not finish before plan stopped',
				)
			} finally {
				store.close()
			}
		} finally {
			releaseSlow.resolve()
		}
	})

	test('stopping on the same field at different lines records distinct stopped_at statement/line and fingerprints', async () => {
		const caseDir = join(tempRoot, 'stop-line-check')
		mkdirSync(caseDir, { recursive: true })
		const dbPath = join(caseDir, 'boards.db')
		const flagPath = join(caseDir, 'flag.png')
		// Same script, two different lines stopping on `a.result.seed` depending on input file size.
		const code = [
			`const f = file(${JSON.stringify(flagPath)})`,
			`const a = await generate('sim:edit', { prompt: 'x', image_url: f })`,
			`const flag = await generate('sim:one', { prompt: 'branch' })`,
			`let pick = true`,
			`if (pick) { a.result.seed }`,
			`// later stop`,
			`a.result.seed`,
		].join('\n')
		const codeAlt = code.replace('let pick = true', 'let pick = false')
		writeFileSync(flagPath, IDENTICAL_BYTES)

		const runStop = async (script: string, tag: string) => {
			const world = makeWorld(18, join(caseDir, tag), SEEDED_JOB_ID)
			const planState: PlanState = {
				env: null,
				steps: [],
				stopped: null,
				stopController: new AbortController(),
			}
			const facts = await runTurn({
				root: 'pica',
				code: script,
				signal: planState.stopController.signal,
				host: createPlanHost(caseDir, planState, {
					code: script,
					board: 'stop-lines',
					boardsDbPath: dbPath,
					openEnv: async () => world.planEnv,
				}),
			})
			await finishPlanTrace(planState, facts.error)
			return planState
		}

		const s1 = await runStop(code, 'line5')
		const s2 = await runStop(codeAlt, 'line7')
		expect(s1.stopped).toMatchObject({
			field: 'result.seed',
			statement: 4,
			line: 5,
		})
		expect(s2.stopped).toMatchObject({
			field: 'result.seed',
			statement: 5,
			line: 7,
		})

		const store = new BoardStore(dbPath, { readOnly: true })
		try {
			const board = store.board(realpathSync(caseDir), 'stop-lines')
			const traces = store.traces(board!.id)
			expect(traces).toHaveLength(2)
			expect(traces[0]!.stoppedAt?.line).toBe(5)
			expect(traces[1]!.stoppedAt?.line).toBe(7)
			expect(traces[0]!.fingerprint).not.toBe(traces[1]!.fingerprint)
		} finally {
			store.close()
		}
	})

	test('earliest duplicate call owns line, variable, title and recorded params even when it resolves later', async () => {
		const caseDir = join(tempRoot, 'duplicate-origin-order')
		mkdirSync(caseDir, { recursive: true })
		const world = makeWorld(19, caseDir, SEEDED_JOB_ID)
		const dbPath = join(caseDir, 'boards.db')

		const releaseSlow = Promise.withResolvers<void>()
		const server = Bun.serve({
			port: 0,
			async fetch() {
				await releaseSlow.promise
				return new Response(IDENTICAL_BYTES, {
					headers: { 'content-type': 'image/png' },
				})
			},
		})
		try {
			const slowUrl = `http://127.0.0.1:${server.port}/same.png`
			const code = [
				'// Earlier call title',
				`const first = generate('sim:edit', { prompt: 'dup-origin', image_url: file(${JSON.stringify(slowUrl)}) })`,
				'// Later call title',
				`const second = await generate('sim:edit', { prompt: 'dup-origin', image_url: file(${JSON.stringify(localFileA)}) })`,
				'const firstDone = await first',
				'{ a: firstDone.id, b: second.id }',
			].join('\n')

			const baseRun = world.bench.run
			const observedBench: Bench = {
				...world.bench,
				run: (opts) =>
					baseRun({
						onAttempt: (attempt) => {
							opts?.onAttempt?.(attempt)
							// Release the slow first call only AFTER the second call has already finished!
							if (attempt.state === 'done') releaseSlow.resolve()
						},
					}),
			}
			const state: RunTraceState = {
				recorder: null,
				bench: null,
				finished: false,
			}
			const facts = await runTurn({
				root: 'pica',
				code,
				host: createRunHost(code, {
					cwd: caseDir,
					board: 'dup-origin',
					state,
					boardsDbPath: dbPath,
					openBench: async () => observedBench,
					skipHarvest: true,
				}),
			})
			finishRunTrace(state, facts.error)
			expect(facts.error).toBeUndefined()
			expect(world.vendor.received).toHaveLength(1)

			const store = new BoardStore(dbPath, { readOnly: true })
			try {
				const nodes = store.nodes(state.recorder!.traceId!)
				expect(nodes).toHaveLength(1)
				expect(nodes[0]).toMatchObject({
					statement: 0,
					line: 2,
					variable: 'first',
					title: 'Earlier call title',
				})
				const edges = extractEdges(nodes[0]!.seq, nodes[0]!.params)
				expect(edges[0]!.from).toEqual({ kind: 'file', from: slowUrl })
			} finally {
				store.close()
			}
		} finally {
			releaseSlow.resolve()
			await server.stop(true)
		}
	})

	test('plan job.pull() returns one file per place on a cached job with byte-identical outputs', async () => {
		const caseDir = join(tempRoot, 'plan-pull-by-place')
		mkdirSync(caseDir, { recursive: true })
		const world = makeWorld(20, caseDir, SEEDED_JOB_ID)
		// Run `sim:twin` first so it is cached in ledger with two byte-identical files at /out/0 and /out/1.
		const seedCode = `await generate('sim:twin', { prompt: 'cached-twin' })`
		await runTurn({
			root: 'pica',
			code: seedCode,
			host: createRunHost(seedCode, {
				cwd: caseDir,
				record: false,
				openBench: async () => world.bench,
				skipHarvest: true,
			}),
		})

		const code = `
const pic = await generate('sim:twin', { prompt: 'cached-twin' })
const pulled = await pic.pull()
await generate('sim:edit', { prompt: 'from-second-slot', image_url: pulled[1] })
`
		const dbPath = join(caseDir, 'boards.db')
		const planState: PlanState = {
			env: null,
			steps: [],
			stopped: null,
			stopController: new AbortController(),
		}
		const facts = await runTurn({
			root: 'pica',
			code,
			host: createPlanHost(caseDir, planState, {
				code,
				boardsDbPath: dbPath,
				openEnv: async () => world.planEnv,
			}),
		})
		await finishPlanTrace(planState, facts.error)
		expect(facts.error).toBeUndefined()
		expect(planState.steps).toHaveLength(2)
		expect(planState.steps[1]!.sources).toEqual([
			{ kind: 'step', step: 1, pointer: '/out/1' },
		])
	})

	test('plan job(id) reuses placeholders for a running job and resolves jobs planned in the same script', async () => {
		const caseDir = join(tempRoot, 'plan-job-reuse')
		mkdirSync(caseDir, { recursive: true })
		const world = makeWorld(21, caseDir, SEEDED_JOB_ID)

		// Seed an accepted (running) job in the ledger.
		const runningReq = {
			model: 'sim:one',
			input: { prompt: 'in-flight-job' },
			take: 0,
		}
		const runningJob = await identityOf(runningReq)
		const claim = world.ledger.claim({
			job: runningJob,
			request: runningReq,
			provider: 'sim:main',
			price: null,
			budget: { perRunNanoUsd: 100e9, perDayNanoUsd: 1000e9, dayStart: 0 },
			runId: 'run_running',
			owner: process.pid,
			replaces: null,
			now: 1_000_000,
		})
		if (claim.kind === 'claimed') {
			world.ledger.send(
				claim.attempt.id,
				{ model: 'one', body: runningReq.input },
				{ owner: process.pid, sentAt: 1_000_000 },
				false,
			)
			world.ledger.accepted(claim.attempt.id, { id: 'req_running_1' })
		}

		const code = `
const r1 = await job(${JSON.stringify(runningJob.id)})
const r2 = await job(${JSON.stringify(runningJob.id)})
const d1 = await generate('sim:edit', { prompt: 'same-downstream', image_url: r1.result.out[0] })
const d2 = await generate('sim:edit', { prompt: 'same-downstream', image_url: r2.result.out[0] })
const planned = await generate('sim:one', { prompt: 'brand-new-planned' })
const fetched = await job(planned.id)
await generate('sim:edit', { prompt: 'from-planned-job', image_url: fetched.result.out[0] })
`
		const dbPath = join(caseDir, 'boards.db')
		const planState: PlanState = {
			env: null,
			steps: [],
			stopped: null,
			stopController: new AbortController(),
		}
		const facts = await runTurn({
			root: 'pica',
			code,
			host: createPlanHost(caseDir, planState, {
				code,
				boardsDbPath: dbPath,
				openEnv: async () => world.planEnv,
			}),
		})
		await finishPlanTrace(planState, facts.error)
		expect(facts.error).toBeUndefined()

		// d1 and d2 dedupe to ONE node; planned + from-planned-job are 2 more -> 3 distinct nodes total.
		const store = new BoardStore(dbPath, { readOnly: true })
		try {
			const nodes = store.nodes(planState.recorder!.traceId!)
			expect(nodes).toHaveLength(3)
			expect(extractEdges(nodes[0]!.seq, nodes[0]!.params)[0]!.from).toEqual({
				kind: 'job',
				jobId: runningJob.id,
				pointer: '/out/0',
			})
			expect(extractEdges(nodes[2]!.seq, nodes[2]!.params)[0]!.from).toEqual({
				kind: 'step',
				step: nodes[1]!.seq,
				pointer: '/out/0',
			})
		} finally {
			store.close()
		}
		// Only one non-duplicate edit step was priced for r1/r2.
		expect(
			planState.steps.filter(
				(s) => s.model === 'sim:edit' && 'duplicate' in s && !s.duplicate,
			),
		).toHaveLength(2)
	})

	test('shallow file copies ({ ...file } and Object.assign) keep origin, hide $source from output/params, and stripped copies degrade to outside input', async () => {
		const caseDir = join(tempRoot, 'copy-provenance-check')
		mkdirSync(caseDir, { recursive: true })
		const world = makeWorld(22, caseDir, SEEDED_JOB_ID)
		const dbPath = join(caseDir, 'boards.db')
		const code = `
const s = await generate('sim:one', { prompt: 'origin' })
const spreadCopy = { ...s.result.out[0] }
const assignCopy = Object.assign({}, file(${JSON.stringify(localFileA)}))
const strippedCopy = { $file: s.result.out[0].$file }
await generate('sim:edit', { prompt: 'via-spread', image_url: spreadCopy })
await generate('sim:edit', { prompt: 'via-assign', image_url: assignCopy })
await generate('sim:edit', { prompt: 'via-stripped', image_url: strippedCopy })
{ file: s.result.out[0], copy: spreadCopy }
`
		const state: RunTraceState = {
			recorder: null,
			bench: null,
			finished: false,
		}
		const facts = await runTurn({
			root: 'pica',
			code,
			host: createRunHost(code, {
				cwd: caseDir,
				state,
				boardsDbPath: dbPath,
				openBench: async () => world.bench,
				skipHarvest: true,
			}),
		})
		finishRunTrace(state, facts.error)
		expect(facts.error).toBeUndefined()

		// Provenance never appears in projected output or vendor payloads.
		const outputJson = JSON.stringify(facts.output)
		expect(outputJson).not.toContain('$source')
		for (const req of world.vendor.received) {
			expect(req.body).not.toContain('$source')
		}

		const store = new BoardStore(dbPath, { readOnly: true })
		try {
			const nodes = store.nodes(state.recorder!.traceId!)
			expect(nodes).toHaveLength(4)
			expect(extractEdges(nodes[1]!.seq, nodes[1]!.params)[0]!.from).toEqual({
				kind: 'step',
				step: nodes[0]!.seq,
				pointer: '/out/0',
			})
			expect(extractEdges(nodes[2]!.seq, nodes[2]!.params)[0]!.from).toEqual({
				kind: 'file',
				from: localFileA,
			})
			// A bare `{ $file }` without provenance falls back to an outside sha256 input.
			const strippedEdge = extractEdges(nodes[3]!.seq, nodes[3]!.params)[0]!
			expect(strippedEdge.from.kind).toBe('file')
			if (strippedEdge.from.kind === 'file') {
				expect(strippedEdge.from.from).toStartWith('sha256:')
			}
		} finally {
			store.close()
		}
	})

	test('a corrupt or newer-version boards.db never stops or alters a run', async () => {
		const caseDir = join(tempRoot, 'faulty-db-check')
		mkdirSync(caseDir, { recursive: true })
		const corruptPath = join(caseDir, 'corrupt.db')
		writeFileSync(corruptPath, 'not sqlite bytes at all')
		const code = `
const a = await generate('sim:one', { prompt: 'must succeed' })
const b = await generate('sim:edit', { prompt: 'next', image_url: a.result.out[0] })
b.id
`
		const world = makeWorld(88, caseDir, SEEDED_JOB_ID)
		const state: RunTraceState = {
			recorder: null,
			bench: null,
			finished: false,
		}
		const facts = await runTurn({
			root: 'pica',
			code,
			host: createRunHost(code, {
				cwd: caseDir,
				state,
				boardsDbPath: corruptPath,
				openBench: async () => world.bench,
				skipHarvest: true,
			}),
		})
		finishRunTrace(state, facts.error)
		expect(facts.error).toBeUndefined()
		expect(typeof facts.output).toBe('string')
		expect(world.vendor.received).toHaveLength(2)
		expect(state.recorder?.notice).toContain('Board recording skipped')
	})
})
