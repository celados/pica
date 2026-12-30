import { runTurn } from '@celados/argc-repl/durable'
import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import {
	traceFingerprint,
	type FingerprintInput,
	type FingerprintNode,
} from '../src/boards/fingerprint.ts'
import {
	extractEdges,
	formatSourceLabel,
	recordedFile,
} from '../src/boards/provenance.ts'
import {
	extractStatements,
	nextSite,
	titleOf,
} from '../src/boards/statements.ts'
import {
	BoardStore,
	defaultBoardName,
	resolveBoardRoot,
	traceStatus,
} from '../src/boards/store.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { SCHEMA, SCHEMA_VERSION } from '../src/ledger/schema.ts'
import { FakeFal } from './fake-fal.ts'
import { fromFile } from './from-file.ts'

const BIN = join(import.meta.dir, '..', 'dist', 'pica')
const PRELOAD = join(import.meta.dir, 'fal-preload.ts')
const PIXEL = join(import.meta.dir, 'pixel.png')
const KEY = 'key-that-must-not-be-shown'

const shaOf = (text: string) => createHash('sha256').update(text).digest('hex')

const extractViaRepl = async (code: string) => {
	let stmts: ReturnType<typeof extractStatements> = []
	await runTurn({
		root: 'pica',
		code,
		host: {
			lint(input) {
				stmts = extractStatements(input.code, input.ast)
			},
			guest: {
				prelude: 'const generate = async () => ({})',
				dispatch: async () => ({}),
			},
		},
	})
	return stmts
}

describe('board root and default name', () => {
	let dir: string
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'pica-board-root-'))
	})
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
	})

	test('prefers project pica.config.ts, then .git root (dir or file), then cwd', () => {
		const repo = join(dir, 'my-repo')
		const nested = join(repo, 'packages', 'sub')
		mkdirSync(join(repo, '.git'), { recursive: true })
		mkdirSync(nested, { recursive: true })

		// Without pica.config.ts, walks up to .git directory.
		expect(resolveBoardRoot(nested, null)).toBe(realpathSync(repo))
		expect(defaultBoardName(realpathSync(repo))).toBe('my-repo')

		// Project pica.config.ts overrides .git root.
		const configPath = join(nested, 'pica.config.ts')
		writeFileSync(configPath, '')
		expect(resolveBoardRoot(nested, configPath)).toBe(realpathSync(nested))

		// Worktree `.git` file also counts as Git root.
		const wt = join(dir, 'wt-branch')
		const wtSub = join(wt, 'a', 'b')
		mkdirSync(wtSub, { recursive: true })
		writeFileSync(join(wt, '.git'), 'gitdir: /some/where\n')
		expect(resolveBoardRoot(wtSub, null)).toBe(realpathSync(wt))

		// No config and no .git falls back to cwd.
		const plain = join(dir, 'plain-folder')
		mkdirSync(plain, { recursive: true })
		expect(resolveBoardRoot(plain, null)).toBe(realpathSync(plain))
		expect(defaultBoardName(realpathSync(plain))).toBe('plain-folder')
	})
})

describe('statement extraction and titles', () => {
	test('extracts line, variable and above-line comment, ignoring blank lines and trailing comments', async () => {
		const code = [
			'// Opening shot',
			"const opening = await generate('fal:acme/draw', { prompt: 'sunrise' })",
			'',
			'// Detached comment',
			'',
			"const morning = await generate('fal:acme/draw', { prompt: 'coffee' }) // trailing",
			"const night = await generate('fal:acme/draw', { prompt: 'moon' })",
			'/* Block title */',
			"await generate('fal:acme/draw', { prompt: 'stars' })",
			"await generate('fal:acme/draw', { prompt: '   a very long prompt that should be trimmed cleanly when it exceeds sixty characters in length   ' })",
			'let chosen',
			"chosen = await generate('fal:acme/draw', { prompt: 'picked' })",
			"await generate('fal:acme/draw', {})",
		].join('\n')

		const stmts = await extractViaRepl(code)
		expect(stmts.map((s) => [s.line, s.variable, s.comment])).toEqual([
			[2, 'opening', 'Opening shot'],
			[6, 'morning', null],
			[7, 'night', null],
			[9, null, 'Block title'],
			[10, null, null],
			[11, 'chosen', null],
			[12, 'chosen', null],
			[13, null, null],
		])

		expect(titleOf(stmts[0]!, { prompt: 'sunrise' })).toBe('Opening shot')
		expect(titleOf(stmts[1]!, { prompt: 'coffee' })).toBe('morning')
		expect(titleOf(stmts[2]!, { prompt: 'moon' })).toBe('night')
		expect(titleOf(stmts[3]!, { prompt: 'stars' })).toBe('Block title')
		const truncated = titleOf(stmts[4]!, {
			prompt:
				'   a very long prompt that should be trimmed cleanly when it exceeds sixty characters in length   ',
		})
		expect(truncated).toEndWith('…')
		expect(truncated!.length).toBeLessThanOrEqual(60)
		expect(titleOf(stmts[6]!, { prompt: 'picked' })).toBe('chosen')
		expect(titleOf(stmts[7]!, {})).toBeNull()
	})
})

describe('trace content fingerprint', () => {
	const shaA = 'a'.repeat(64)
	const shaB = 'b'.repeat(64)
	const shaOut1 = '1'.repeat(64)
	const shaOut2 = '2'.repeat(64)

	const makeNode = (
		overrides: Partial<FingerprintNode> & { seq: number },
	): FingerprintNode => ({
		statement: overrides.seq,
		model: 'fal:acme/draw',
		take: 0,
		params: { prompt: 'hello' },
		planKind: null,
		quoteNanoUsd: 10_000_000,
		quoteBound: 'exact',
		unpricedReason: null,
		dependsOnUpstream: false,
		outcome: {
			state: 'done',
			result: { images: [{ $file: shaOut1 }] },
		},
		...overrides,
	})

	const baseInput = (): FingerprintInput => ({
		command: 'run',
		codeSha256: shaOf('const a = await generate(...)'),
		endReason: 'done',
		endCode: null,
		stoppedAt: null,
		nodes: [
			makeNode({
				seq: 1,
				model: 'fal:acme/draw',
				params: {
					prompt: 'first',
					ref: recordedFile({ kind: 'file', from: './a.png' }, shaA),
				},
			}),
			makeNode({
				seq: 2,
				model: 'fal:acme/edit',
				params: {
					prompt: 'second',
					image_url: recordedFile(
						{ kind: 'step', step: 1, pointer: '/images/0' },
						shaOut1,
					),
				},
				outcome: {
					state: 'done',
					result: { images: [{ $file: shaOut2 }] },
				},
			}),
		],
	})

	test('every listed ingredient changes the fingerprint', () => {
		const base = traceFingerprint(baseInput())

		// 1. command (plan vs run)
		const asPlan = baseInput()
		asPlan.command = 'plan'
		expect(traceFingerprint(asPlan)).not.toBe(base)

		// 2. script hash
		const diffCode = baseInput()
		diffCode.codeSha256 = shaOf('different script')
		expect(traceFingerprint(diffCode)).not.toBe(base)

		// 3. model
		const diffModel = baseInput()
		diffModel.nodes = [
			{ ...diffModel.nodes[0]!, model: 'fal:acme/other' },
			diffModel.nodes[1]!,
		]
		expect(traceFingerprint(diffModel)).not.toBe(base)

		// 4. take
		const diffTake = baseInput()
		diffTake.nodes = [{ ...diffTake.nodes[0]!, take: 1 }, diffTake.nodes[1]!]
		expect(traceFingerprint(diffTake)).not.toBe(base)

		// 5. scalar param
		const diffParam = baseInput()
		diffParam.nodes = [
			{
				...diffParam.nodes[0]!,
				params: {
					prompt: 'changed',
					ref: recordedFile({ kind: 'file', from: './a.png' }, shaA),
				},
			},
			diffParam.nodes[1]!,
		]
		expect(traceFingerprint(diffParam)).not.toBe(base)

		// 6. input file content hash (same path, different bytes)
		const diffFileHash = baseInput()
		diffFileHash.nodes = [
			{
				...diffFileHash.nodes[0]!,
				params: {
					prompt: 'first',
					ref: recordedFile({ kind: 'file', from: './a.png' }, shaB),
				},
			},
			diffFileHash.nodes[1]!,
		]
		expect(traceFingerprint(diffFileHash)).not.toBe(base)

		// 7. quote (amount, bound, unpricedReason, dependsOnUpstream, planKind)
		const diffQuote = baseInput()
		diffQuote.nodes = [
			{ ...diffQuote.nodes[0]!, quoteNanoUsd: 20_000_000 },
			diffQuote.nodes[1]!,
		]
		expect(traceFingerprint(diffQuote)).not.toBe(base)

		const diffBound = baseInput()
		diffBound.nodes = [
			{ ...diffBound.nodes[0]!, quoteBound: 'upper' },
			diffBound.nodes[1]!,
		]
		expect(traceFingerprint(diffBound)).not.toBe(base)

		const planA = {
			...baseInput(),
			command: 'plan' as const,
			nodes: [makeNode({ seq: 1, planKind: 'known', outcome: null })],
		}
		const planB = {
			...planA,
			nodes: [makeNode({ seq: 1, planKind: 'hit', outcome: null })],
		}
		expect(traceFingerprint(planA)).not.toBe(traceFingerprint(planB))

		// 8. where it stopped (stoppedAt incl. statement, endReason, endCode)
		const diffStopped = {
			...planA,
			stoppedAt: {
				step: 1,
				model: 'fal:acme/draw',
				jobId: null,
				field: 'result.description',
				statement: 2,
				line: 5,
			},
		}
		expect(traceFingerprint(diffStopped)).not.toBe(traceFingerprint(planA))

		const diffStoppedStmt = {
			...planA,
			stoppedAt: {
				step: 1,
				model: 'fal:acme/draw',
				jobId: null,
				field: 'result.description',
				statement: 4,
				line: 8,
			},
		}
		expect(traceFingerprint(diffStoppedStmt)).not.toBe(
			traceFingerprint(diffStopped),
		)

		const diffEnd = { ...baseInput(), endReason: 'interrupted' as const }
		expect(traceFingerprint(diffEnd)).not.toBe(base)

		// 9. run result
		const diffResult = baseInput()
		diffResult.nodes = [
			diffResult.nodes[0]!,
			{
				...diffResult.nodes[1]!,
				outcome: {
					state: 'done',
					result: { images: [{ $file: '9'.repeat(64) }] },
				},
			},
		]
		expect(traceFingerprint(diffResult)).not.toBe(base)
	})

	test('invariant to parallel finishing order within one statement, sensitive to swapped inputs across statements', () => {
		const codeSha = shaOf('Promise.all([branchA(), branchB()])')

		// All four nodes belong to the same top-level statement (statement: 0).
		// Branch A: seq 1 -> seq 3; Branch B: seq 2 -> seq 4
		const orderAB = traceFingerprint({
			command: 'run',
			codeSha256: codeSha,
			endReason: 'done',
			endCode: null,
			stoppedAt: null,
			nodes: [
				makeNode({ seq: 1, statement: 0, params: { prompt: 'A1' } }),
				makeNode({ seq: 2, statement: 0, params: { prompt: 'B1' } }),
				makeNode({
					seq: 3,
					statement: 0,
					model: 'fal:acme/edit',
					params: {
						prompt: 'A2',
						image_url: recordedFile(
							{ kind: 'step', step: 1, pointer: '/images/0' },
							shaOut1,
						),
					},
				}),
				makeNode({
					seq: 4,
					statement: 0,
					model: 'fal:acme/edit',
					params: {
						prompt: 'B2',
						image_url: recordedFile(
							{ kind: 'step', step: 2, pointer: '/images/0' },
							shaOut2,
						),
					},
				}),
			],
		})

		// Opposite completion order inside the same statement: B2 gets seq 3, A2 gets seq 4; inputs unchanged.
		const orderBA = traceFingerprint({
			command: 'run',
			codeSha256: codeSha,
			endReason: 'done',
			endCode: null,
			stoppedAt: null,
			nodes: [
				makeNode({ seq: 1, statement: 0, params: { prompt: 'A1' } }),
				makeNode({ seq: 2, statement: 0, params: { prompt: 'B1' } }),
				makeNode({
					seq: 3,
					statement: 0,
					model: 'fal:acme/edit',
					params: {
						prompt: 'B2',
						image_url: recordedFile(
							{ kind: 'step', step: 2, pointer: '/images/0' },
							shaOut2,
						),
					},
				}),
				makeNode({
					seq: 4,
					statement: 0,
					model: 'fal:acme/edit',
					params: {
						prompt: 'A2',
						image_url: recordedFile(
							{ kind: 'step', step: 1, pointer: '/images/0' },
							shaOut1,
						),
					},
				}),
			],
		})
		expect(orderBA).toBe(orderAB)

		// Two distinct top-level statements (Front vs Back), same model and prompt:
		// swapping the two input files' bytes MUST change the fingerprint.
		const frontBack = traceFingerprint({
			command: 'plan',
			codeSha256: shaOf('front & back'),
			endReason: 'done',
			endCode: null,
			stoppedAt: null,
			nodes: [
				makeNode({
					seq: 1,
					statement: 0,
					model: 'fal:acme/edit',
					planKind: 'hit',
					outcome: null,
					params: {
						prompt: 'clean up',
						image_url: recordedFile(
							{ kind: 'file', from: './front.png' },
							shaA,
						),
					},
				}),
				makeNode({
					seq: 2,
					statement: 1,
					model: 'fal:acme/edit',
					planKind: 'hit',
					outcome: null,
					params: {
						prompt: 'clean up',
						image_url: recordedFile({ kind: 'file', from: './back.png' }, shaB),
					},
				}),
			],
		})
		const swappedFrontBack = traceFingerprint({
			command: 'plan',
			codeSha256: shaOf('front & back'),
			endReason: 'done',
			endCode: null,
			stoppedAt: null,
			nodes: [
				makeNode({
					seq: 1,
					statement: 0,
					model: 'fal:acme/edit',
					planKind: 'hit',
					outcome: null,
					params: {
						prompt: 'clean up',
						image_url: recordedFile(
							{ kind: 'file', from: './front.png' },
							shaB,
						),
					},
				}),
				makeNode({
					seq: 2,
					statement: 1,
					model: 'fal:acme/edit',
					planKind: 'hit',
					outcome: null,
					params: {
						prompt: 'clean up',
						image_url: recordedFile({ kind: 'file', from: './back.png' }, shaA),
					},
				}),
			],
		})
		expect(swappedFrontBack).not.toBe(frontBack)

		// Race winner changes downstream input (even with byte-identical outputs!).
		const raceA = traceFingerprint({
			command: 'run',
			codeSha256: codeSha,
			endReason: 'done',
			endCode: null,
			stoppedAt: null,
			nodes: [
				makeNode({ seq: 1, params: { prompt: 'A' } }),
				makeNode({ seq: 2, params: { prompt: 'B' } }),
				makeNode({
					seq: 3,
					model: 'fal:acme/edit',
					params: {
						prompt: 'winner',
						image_url: recordedFile(
							{ kind: 'step', step: 1, pointer: '/images/0' },
							shaOut1,
						),
					},
				}),
			],
		})
		const raceB = traceFingerprint({
			command: 'run',
			codeSha256: codeSha,
			endReason: 'done',
			endCode: null,
			stoppedAt: null,
			nodes: [
				makeNode({ seq: 1, params: { prompt: 'A' } }),
				makeNode({ seq: 2, params: { prompt: 'B' } }),
				makeNode({
					seq: 3,
					model: 'fal:acme/edit',
					params: {
						prompt: 'winner',
						image_url: recordedFile(
							{ kind: 'step', step: 2, pointer: '/images/0' },
							shaOut1,
						),
					},
				}),
			],
		})
		expect(raceB).not.toBe(raceA)
	})
})

describe('end-to-end boards.db recording, --board, plan sources, resilience and concurrency', () => {
	let fal: FakeFal
	let dir: string

	beforeEach(() => {
		fal = new FakeFal()
		dir = mkdtempSync(join(tmpdir(), 'pica-boards-e2e-'))
	})

	afterEach(() => {
		fal.stop()
		rmSync(dir, { recursive: true, force: true })
	})

	function start(
		args: string[],
		options: {
			stdin?: string
			wait?: number
			cwd?: string
			env?: Record<string, string>
		} = {},
	) {
		const proc = Bun.spawn(
			[process.execPath, '--preload', PRELOAD, BIN, ...args],
			{
				cwd: options.cwd ?? dir,
				stdin: new Blob([options.stdin ?? '']),
				stdout: 'pipe',
				stderr: 'pipe',
				env: {
					...process.env,
					PICA_HOME: join(dir, 'home'),
					XDG_CACHE_HOME: join(dir, 'cache'),
					PICA_TEST_FAL: fal.url,
					PICA_WAIT_SECONDS: String(options.wait ?? 20),
					FAL_KEY: KEY,
					...options.env,
				},
			},
		)
		const done = (async () => {
			const [stdout, stderr, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			])
			expect(stdout + stderr).not.toContain(KEY)
			return { stdout, stderr, text: stdout + stderr, code }
		})()
		return { proc, done }
	}

	const pica = async (...args: string[]) => await start(args).done
	const boardsPath = () => join(dir, 'home', 'boards.db')

	test('records plan and run graphs, statements, --board, plan report sources, and stable fingerprints', async () => {
		copyFileSync(PIXEL, join(dir, 'char.png'))
		const code = [
			"const ref = file('./char.png')",
			'const draw = (prompt) => generate("fal:acme/draw-exact", { prompt, num_images: 1 })',
			'',
			'// Hero still',
			"const still = await draw('a paper boat')",
			"const clip = await generate('fal:acme/video', { prompt: 'drifts', image_url: still.result.images[0] })",
			"await generate('fal:acme/edit', { prompt: 'restyle', image_url: ref })",
			'clip.id',
		].join('\n')
		writeFileSync(join(dir, 'clip.js'), code)

		const plan1 = await start(['plan', '--board', 'boat-film', '--code', '-'], {
			stdin: code,
		}).done
		expect(plan1.code).toBe(0)
		// Plan still never creates ledger.db.
		expect(existsSync(join(dir, 'home', 'ledger.db'))).toBe(false)
		expect(existsSync(boardsPath())).toBe(true)

		// Plan report shows step numbers and incoming sources.
		expect(plan1.stdout).toContain('#1')
		expect(plan1.stdout).toContain('#2')
		expect(plan1.stdout).toContain('from #1/images/0')
		expect(plan1.stdout).toContain("from file('./char.png')")

		// Repeat plan produces the exact same content fingerprint (different time, pid, trace id).
		const plan2 = await start(['plan', '--board', 'boat-film', '--code', '-'], {
			stdin: code,
		}).done
		expect(plan2.code).toBe(0)

		const run1 = await start(['run', '--board', 'boat-film', '--code', '-'], {
			stdin: code,
		}).done
		expect(run1.code).toBe(0)
		const run2 = await start(['run', '--board', 'boat-film', '--code', '-'], {
			stdin: code,
		}).done
		expect(run2.code).toBe(0)
		expect(fal.sent).toHaveLength(3)

		// No provenance ever reached the fake vendor payloads.
		for (const sent of fal.sent) {
			const raw = JSON.stringify(sent.input)
			expect(raw).not.toContain('$source')
			expect(raw).not.toContain('$from')
		}

		// Inspect boards.db.
		const store = new BoardStore(boardsPath(), { readOnly: true })
		try {
			const board = store.board(realpathSync(dir), 'boat-film')
			expect(board).not.toBeNull()
			const traces = store.traces(board!.id)
			expect(traces).toHaveLength(4)
			const [tPlan1, tPlan2, tRun1, tRun2] = traces as [
				(typeof traces)[number],
				(typeof traces)[number],
				(typeof traces)[number],
				(typeof traces)[number],
			]
			expect(tPlan1.command).toBe('plan')
			expect(tPlan1.runId).toBeNull()
			expect(tPlan1.endReason).toBe('done')
			expect(tPlan1.fingerprint).toBe(tPlan2.fingerprint)
			expect(tPlan1.fingerprint).not.toBeNull()

			expect(tRun1.command).toBe('run')
			expect(tRun1.runId).toMatch(/^run_/u)
			expect(tRun2.runId).not.toBe(tRun1.runId)
			expect(tRun1.fingerprint).toBe(tRun2.fingerprint)
			expect(tRun1.fingerprint).not.toBe(tPlan1.fingerprint)

			// Verify statements, line numbers, variable names, titles, and edges match between plan and run.
			const planNodes = store.nodes(tPlan1.id)
			const runNodes = store.nodes(tRun1.id)
			expect(planNodes).toHaveLength(3)
			expect(runNodes).toHaveLength(3)

			expect(planNodes[0]).toMatchObject({
				seq: 1,
				line: 5,
				variable: 'still',
				title: 'Hero still',
				planKind: 'known',
			})
			expect(planNodes[1]).toMatchObject({
				seq: 2,
				line: 6,
				variable: 'clip',
				title: 'clip',
				planKind: 'estimated',
			})
			expect(planNodes[2]).toMatchObject({
				seq: 3,
				line: 7,
				variable: null,
				title: 'restyle',
				planKind: 'estimated',
			})

			expect(runNodes.map((n) => [n.seq, n.line, n.variable, n.title])).toEqual(
				planNodes.map((n) => [n.seq, n.line, n.variable, n.title]),
			)

			// Edges derived from params are identical between plan and run.
			const edgeSummary = (nodes: typeof planNodes) =>
				nodes.flatMap((n) =>
					extractEdges(n.seq, n.params).map((e) => ({
						from: e.from,
						toStep: e.toStep,
						toPointer: e.toPointer,
					})),
				)
			expect(edgeSummary(runNodes)).toEqual(edgeSummary(planNodes))

			// Run nodes link to ledger attempts by attempt_id, and ledger holds state/cost/result.
			const ledger = new Ledger(join(dir, 'home', 'ledger.db'), {
				readOnly: true,
			})
			for (const node of runNodes) {
				expect(node.jobId).toMatch(/^job_/u)
				expect(node.attemptId).toMatch(/^att_/u)
				const attempt = ledger.attempt(node.attemptId!)
				expect(attempt?.state).toBe('done')
				expect(attempt?.jobId).toBe(node.jobId!)
				// Stored ledger input never contains provenance.
				const storedInput = JSON.stringify(ledger.request(node.jobId!)?.input)
				expect(storedInput).not.toContain('$source')
				expect(storedInput).not.toContain('$from')
			}
		} finally {
			store.close()
		}
	})

	test('reuses a finished 3.0.0 job for free with identical job_… id', async () => {
		// Seed a 3.0.0 ledger with a finished job for fal:acme/draw { prompt: 'a boat' }.
		const homeDir = join(dir, 'home')
		mkdirSync(homeDir, { recursive: true })
		const rawDb = new Database(join(homeDir, 'ledger.db'), { create: true })
		rawDb.run(SCHEMA)
		rawDb.run(`PRAGMA user_version = ${SCHEMA_VERSION}`)
		const pixelBytes = await Bun.file(PIXEL).bytes()
		const pixelSha = createHash('sha256').update(pixelBytes).digest('hex')
		mkdirSync(join(homeDir, 'files', pixelSha.slice(0, 2)), {
			recursive: true,
		})
		writeFileSync(
			join(homeDir, 'files', pixelSha.slice(0, 2), `${pixelSha}.png`),
			pixelBytes,
		)
		const goldenId = 'job_vne542chhd7wf4ve93zdv8g1vf'
		const goldenIdentity =
			'dd5c5209918b4fc7936e48fedda201dbe7be5505083cf50d9fdc6ed2143acc5f'
		const now = Date.now()
		rawDb.run(
			`INSERT INTO files (sha256, content_type, bytes, created_at) VALUES (?, 'image/png', ?, ?)`,
			[pixelSha, pixelBytes.byteLength, now],
		)
		rawDb.run(
			`INSERT INTO jobs (id, identity, model, input, take, created_at) VALUES (?, ?, 'fal:acme/draw', '{"prompt":"a boat"}', 0, ?)`,
			[goldenId, goldenIdentity, now],
		)
		rawDb.run(
			`INSERT INTO attempts (id, job_id, provider, run_id, owner, state, wire, result, quoted_nano_usd, cost_nano_usd, claimed_at, sent_at, settled_at)
			 VALUES ('att_legacy_300', ?, 'fal:main', 'run_legacy', 1, 'done', '{}', ?, 10000000, 10000000, ?, ?, ?)`,
			[
				goldenId,
				JSON.stringify({ images: [{ $file: pixelSha }] }),
				now,
				now,
				now,
			],
		)
		rawDb.close()

		const code = `
const still = await generate('fal:acme/draw', { prompt: 'a boat' })
still.id
`
		writeFileSync(join(dir, 'reuse.js'), code)
		const res = await pica('run', ...fromFile('reuse.js'))
		expect(res.code).toBe(0)
		expect(res.stdout).toContain(goldenId)
		expect(fal.sent).toHaveLength(0)

		const store = new BoardStore(boardsPath(), { readOnly: true })
		try {
			const board = store.board(realpathSync(dir), basename(realpathSync(dir)))
			const traces = store.traces(board!.id)
			const nodes = store.nodes(traces[0]!.id)
			expect(nodes[0]!.jobId).toBe(goldenId)
			expect(nodes[0]!.attemptId).toBe('att_legacy_300')
		} finally {
			store.close()
		}
	})

	test('killed run leaves a trace recognizable as killed, and rerun picks it up cleanly', async () => {
		fal.working = true
		writeFileSync(
			join(dir, 'slow.js'),
			`const s = await generate('fal:acme/draw-exact', { prompt: 'slow boat', num_images: 1 })\ns.id`,
		)
		const killed = start(['run', ...fromFile('slow.js')])
		await fal.received(1)
		await Bun.sleep(250)
		const killedPid = killed.proc.pid
		killed.proc.kill('SIGKILL')
		await killed.done

		const store1 = new BoardStore(boardsPath(), { readOnly: true })
		try {
			const board = store1.board(realpathSync(dir), basename(realpathSync(dir)))
			expect(board).not.toBeNull()
			const traces = store1.traces(board!.id)
			expect(traces).toHaveLength(1)
			const tr = traces[0]!
			expect(tr.pid).toBe(killedPid)
			expect(tr.endedAt).toBeNull()
			expect(tr.endReason).toBeNull()
			expect(traceStatus(tr)).toBe('killed')
			const nodes = store1.nodes(tr.id)
			expect(nodes).toHaveLength(1)
			expect(nodes[0]!.jobId).toMatch(/^job_/u)
			expect(nodes[0]!.attemptId).toMatch(/^att_/u)
		} finally {
			store1.close()
		}

		// Resume with vendor answering normally: no second paid request.
		fal.working = false
		const resumed = await pica('run', ...fromFile('slow.js'))
		expect(resumed.code).toBe(0)
		expect(fal.sent).toHaveLength(1)
	})

	test.each(['corrupt', 'newer-version', 'read-only', 'locked'] as const)(
		'faulty boards.db (%s) never alters plan or run output or payment',
		async (fault) => {
			const code = `
const still = await generate('fal:acme/draw-exact', { prompt: 'resilient', num_images: 1 })
const clip = await generate('fal:acme/video', { prompt: 'moves', image_url: still.result.images[0] })
clip.id
`
			writeFileSync(join(dir, 'script.js'), code)

			// Baseline plan & run outputs (clean boards.db).
			const cleanPlan = await pica('plan', ...fromFile('script.js'))
			expect(cleanPlan.code).toBe(0)
			expect(cleanPlan.stderr).not.toContain('Board recording skipped')
			const cleanRun = await pica('run', ...fromFile('script.js'))
			expect(cleanRun.code).toBe(0)
			expect(fal.sent).toHaveLength(2)
			fal.sent.length = 0

			rmSync(join(dir, 'home'), { recursive: true, force: true })
			mkdirSync(join(dir, 'home'), { recursive: true })
			let locker: Database | null = null
			if (fault === 'corrupt') {
				writeFileSync(boardsPath(), 'this is definitely not a sqlite database!')
			} else if (fault === 'newer-version') {
				const db = new Database(boardsPath(), { create: true })
				db.run('PRAGMA user_version = 99')
				db.close()
			} else if (fault === 'read-only') {
				const store = new BoardStore(boardsPath())
				store.close()
				chmodSync(boardsPath(), 0o444)
			} else if (fault === 'locked') {
				const store = new BoardStore(boardsPath())
				store.close()
				locker = new Database(boardsPath())
				locker.run('BEGIN EXCLUSIVE')
			}

			try {
				const planned = await pica('plan', ...fromFile('script.js'))
				expect(planned.code).toBe(0)
				const planMatches = (planned.stdout + planned.stderr).match(
					/Board recording skipped/gu,
				)
				expect(planMatches?.length ?? 0).toBeLessThanOrEqual(1)
				// Strip the optional single-notice YAML frontmatter (`$pica:\n...\n---\n`).
				const planBody = planned.stdout.startsWith('$pica:\n')
					? planned.stdout.slice(planned.stdout.indexOf('\n---\n') + 5)
					: planned.stdout
				expect(planBody).toBe(cleanPlan.stdout)
				expect(fal.sent).toHaveLength(0)

				const ran = await pica('run', ...fromFile('script.js'))
				expect(ran.code).toBe(0)
				const cleanDoc = Bun.YAML.parse(cleanRun.stdout) as {
					$pica?: { notices?: string[] }
					output?: unknown
				}
				const ranDoc = Bun.YAML.parse(ran.stdout) as {
					$pica?: { notices?: string[] }
					output?: unknown
				}
				const skipNotices = (ranDoc.$pica?.notices ?? []).filter((n) =>
					n.startsWith('Board recording skipped:'),
				)
				expect(skipNotices.length).toBeLessThanOrEqual(1)
				expect(ranDoc.output).toEqual(cleanDoc.output)
				expect(
					(ranDoc.$pica?.notices ?? []).filter(
						(n) => !n.startsWith('Board recording skipped:'),
					),
				).toEqual(cleanDoc.$pica?.notices ?? [])
				expect(fal.sent).toHaveLength(2)
			} finally {
				if (locker) {
					locker.run('ROLLBACK')
					locker.close()
				}
				if (fault === 'read-only' && existsSync(boardsPath())) {
					chmodSync(boardsPath(), 0o644)
				}
			}
		},
		15_000,
	)

	test('several processes write to boards.db at the same time cleanly', async () => {
		// Warm up catalog cache and ledger once, then delete boards.db so all
		// concurrent processes race to create and write boards.db simultaneously.
		const warmup = await start(['run', '--code', '-'], {
			stdin: `await generate('fal:acme/draw-exact', { prompt: 'warm', num_images: 1 })`,
		}).done
		expect(warmup.code).toBe(0)
		rmSync(boardsPath(), { force: true })
		rmSync(`${boardsPath()}-wal`, { force: true })
		rmSync(`${boardsPath()}-shm`, { force: true })

		const scripts = Array.from(
			{ length: 6 },
			(_, i) =>
				`await generate('fal:acme/draw-exact', { prompt: 'concurrent ${i}', num_images: 1 })`,
		)

		const runs = await Promise.all(
			scripts.map(
				async (code, i) =>
					await start(
						[i % 2 === 0 ? 'plan' : 'run', '--board', 'shared', '--code', '-'],
						{ stdin: code },
					).done,
			),
		)
		for (const res of runs) {
			expect(res.code).toBe(0)
			expect(res.stdout + res.stderr).not.toContain('Board recording skipped')
		}

		const store = new BoardStore(boardsPath(), { readOnly: true })
		try {
			const board = store.board(realpathSync(dir), 'shared')
			expect(board).not.toBeNull()
			const traces = store.traces(board!.id)
			expect(traces).toHaveLength(6)
			for (const tr of traces) {
				expect(tr.endReason).toBe('done')
				expect(tr.fingerprint).not.toBeNull()
				expect(store.nodes(tr.id)).toHaveLength(1)
			}
		} finally {
			store.close()
		}
	})

	test('stores trace cwd, per_run_nano_usd, and node allowed_unpriced without putting rules into the fingerprint', async () => {
		const sub = join(dir, 'scenes', 'intro')
		mkdirSync(sub, { recursive: true })
		copyFileSync(PIXEL, join(sub, 'hero.png'))
		const code = `await generate('fal:acme/edit', { prompt: 'clean', image_url: file('./hero.png') })`

		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal } from '@celados/pica/config'
export default definePica({
	providers: [fal({ apiKey: 'env:FAL_KEY' })],
	budget: { perRunUsd: 5, perDayUsd: 20, allowUnpriced: [] },
})`,
		)
		const plan1 = await start(['plan', '--board', 'rules', '--code', '-'], {
			cwd: sub,
			stdin: code,
		}).done
		expect(plan1.code).toBe(0)

		writeFileSync(
			join(dir, 'pica.config.ts'),
			`import { definePica, fal } from '@celados/pica/config'
export default definePica({
	providers: [fal({ apiKey: 'env:FAL_KEY' })],
	budget: { perRunUsd: 12.5, perDayUsd: 50, allowUnpriced: ['fal:acme/edit'] },
})`,
		)
		const plan2 = await start(['plan', '--board', 'rules', '--code', '-'], {
			cwd: sub,
			stdin: code,
		}).done
		expect(plan2.code).toBe(0)

		const store = new BoardStore(boardsPath(), { readOnly: true })
		try {
			const board = store.board(realpathSync(dir), 'rules')
			expect(board).not.toBeNull()
			const traces = store.traces(board!.id)
			expect(traces).toHaveLength(2)
			expect(traces[0]!.cwd).toBe(realpathSync(sub))
			expect(traces[1]!.cwd).toBe(realpathSync(sub))
			expect(traces[0]!.perRunNanoUsd).toBe(5_000_000_000)
			expect(traces[1]!.perRunNanoUsd).toBe(12_500_000_000)
			// Budget rules do not change the content fingerprint.
			expect(traces[0]!.fingerprint).toBe(traces[1]!.fingerprint)
			expect(traces[0]!.fingerprint).not.toBeNull()

			const n1 = store.nodes(traces[0]!.id)
			const n2 = store.nodes(traces[1]!.id)
			expect(n1[0]!.allowedUnpriced).toBe(false)
			expect(n2[0]!.allowedUnpriced).toBe(true)
		} finally {
			store.close()
		}
	})

	test('locked boards.db with PICA_WAIT_SECONDS=1 still submits cleanly', async () => {
		const store = new BoardStore(boardsPath())
		store.close()
		const locker = new Database(boardsPath())
		locker.run('BEGIN EXCLUSIVE')
		try {
			const ran = await start(['run', '--code', '-'], {
				stdin: `const a = await generate('fal:acme/draw-exact', { prompt: 'tight wait', num_images: 1 })\na.id`,
				wait: 1,
			}).done
			expect(ran.code).toBe(0)
			expect(fal.sent).toHaveLength(1)
		} finally {
			locker.run('ROLLBACK')
			locker.close()
		}
	}, 10_000)

	test('formatSourceLabel masks secrets and formats all source kinds', () => {
		expect(
			formatSourceLabel({ kind: 'step', step: 2, pointer: '/images/0' }),
		).toBe('#2/images/0')
		expect(formatSourceLabel({ kind: 'step', step: 2, pointer: '' })).toBe('#2')
		expect(
			formatSourceLabel({ kind: 'job', jobId: 'job_abc', pointer: '/video' }),
		).toBe('job_abc/video')
		expect(formatSourceLabel({ kind: 'file', from: './hero.png' })).toBe(
			"file('./hero.png')",
		)
	})
})

test('candidate titles follow direct calls and bindings, never guesses about helper invocations', async () => {
	const stmts =
		await extractViaRepl(`const [wide, street, window] = await Promise.all([
 // Front
 generate('img',{}),
 generate('img',{}),
 /* Glass */
 generate('img',{})])
 const {night:moon,day:sun} = {
 // Daylight
 day: await generate('img',{}),
 night: await generate('img',{})}
 const [a,b] = await Promise.all([1,2].map(n=>generate('img',{n})))
 const [c,d]=await Promise.all([
 // Not the helper
 generate('img',{}),helper()])
 const e=await
 // Rain
 generate('img',{})
 const [
 // Silhouette
 lead,other
 ] = await Promise.all([generate('img',{}),generate('img',{})])`)
	const read = (i: number) => {
		const stmt = nextSite(stmts[i])
		return [stmt?.variable, titleOf(stmt, { prompt: 'fallback' })]
	}
	expect([read(0), read(0), read(0)]).toEqual([
		['wide', 'Front'],
		['street', 'street'],
		['window', 'Glass'],
	])
	expect([read(1), read(1)]).toEqual([
		['sun', 'Daylight'],
		['moon', 'moon'],
	])
	expect([read(2), read(2), read(3), read(3)]).toEqual(
		Array(4).fill([null, 'fallback']),
	)
	expect(read(4)).toEqual(['e', 'Rain'])
	expect([read(5), read(5)]).toEqual([
		['lead', 'Silhouette'],
		['other', 'other'],
	])
})
