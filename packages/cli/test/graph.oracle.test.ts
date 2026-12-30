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
		run: (options) =>
			new Run({
				ledger,
				files,
				providers: [provider],
				machine,
				runId: `run_sim_${++runCounter}`,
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
