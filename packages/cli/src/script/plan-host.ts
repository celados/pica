// The `pica plan` host: runs the same script as `pica run` without submitting,
// uploading, or writing to the ledger or disk. Reports each `generate` in order,
// what is reused/running/new, its quote and bound (or why it has no price), the
// total against `perRunUsd` and `perDayUsd`, and stops cleanly (exit 0) if the
// script reads a value that does not exist yet.
import type { JobRequest } from '@celados/pica-core/identity'
import type { Quote } from '@celados/pica-core/pricing'
import type {
	FileFacts,
	Provider,
	ProviderRequest,
} from '@celados/pica-core/provider'
import type { Model } from '@celados/pica-core/types'

import { domainError } from '@celados/argc'
import { ReplError, type Call, type ReplHost } from '@celados/argc-repl'
import { filesOf } from '@celados/pica-core/file'
import { identityOf } from '@celados/pica-core/identity'
import { filesAt } from '@celados/pica-core/result'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import type { EndReason, StoppedAt } from '../boards/fingerprint.ts'
import type { FileSource, JobSource } from '../boards/provenance.ts'
import type { StatementInfo } from '../boards/statements.ts'
import type { BoardStoreOptions } from '../boards/store.ts'
import type { CatalogModelRecord } from '../catalog/db.ts'
import type { CatalogSession } from '../catalog/merged.ts'
import type { PicaConfig } from '../config/define.ts'
import type { Attempt } from '../ledger/ledger.ts'
import type { Unpriced, Vendor, VendorAccount } from '../vendors/vendor.ts'
import type { PlanNode } from './placeholder.ts'

import {
	askInOrder,
	describeModel,
	listPriceOf,
	nano,
	providersOf,
	startOfToday,
	turnMs,
	usdOf,
	validateInput,
} from '../bench.ts'
import {
	extractEdges,
	formatSourceLabel,
	parseFileSource,
	parseJobSource,
} from '../boards/provenance.ts'
import { TraceRecorder } from '../boards/recorder.ts'
import { extractStatements, nextSite, titleOf } from '../boards/statements.ts'
import { catalogSessions, openCatalog } from '../catalog/merged.ts'
import { loadConfig } from '../config/load.ts'
import { Ledger } from '../ledger/ledger.ts'
import { formatUsd } from '../money.ts'
import { dataDir } from '../paths.ts'
import { machine } from '../run/machine.ts'
import { mask } from '../secrets.ts'
import { usdPerCreditByVendor, vendorOf } from '../vendors/vendor.ts'
import {
	badArguments,
	failureOf,
	fileSourceOf,
	hydrateJobResult,
	isJobFailure,
	jobFailedError,
	jobNotFoundError,
	parseGenerateArgs,
	resolveParams,
	SANDBOX_HINT,
} from './common.ts'
import { ScriptFiles, type FileStoreView } from './files.ts'
import { guestPrelude, RESERVED, VIEW } from './guest.ts'
import { lintScript } from './lint.ts'
import { buildPlaceholders } from './placeholder.ts'

/** Same claim lease as executor.ts: an alive claim counts as running. */
const CLAIM_LEASE_MS = 10 * 60_000

const UNFINISHED_QUOTE_REASON = 'quote did not finish before plan stopped'

type ReadOnlyLedger = Pick<
	Ledger,
	'current' | 'request' | 'file' | 'fileFrom' | 'spentSince'
>

const EMPTY_LEDGER: ReadOnlyLedger = {
	current: () => null,
	request: () => null,
	file: () => null,
	fileFrom: () => null,
	spentSince: () => 0,
}

export type PlanEnv = {
	config: Pick<PicaConfig, 'budget'> & {
		readonly providers: readonly VendorAccount[]
	}
	projectConfig: string | null
	ledger: ReadOnlyLedger
	files: { pathOf(sha256: string): string | null }
	providers: readonly Provider[]
	vendors: readonly Vendor[]
	/** Opens the command's single catalog session on demand. */
	openCatalog?: (model: string) => Promise<CatalogSession>
	/** Releases cached model lookups for this command. */
	close?: () => void
	/** Test seam: resolve model schema without touching the on-disk catalog. */
	describe?: (model: string) => Promise<CatalogModelRecord>
}

function storedPathOf(root: string, sha256: string): string | null {
	const folder = join(root, sha256.slice(0, 2))
	if (!existsSync(folder)) return null
	const name = readdirSync(folder).find((file) => file.startsWith(`${sha256}.`))
	return name === undefined ? null : join(folder, name)
}

async function openPlanEnv(cwd: string): Promise<PlanEnv> {
	const { config, vendors, projectConfig } = await loadConfig(cwd)
	const ledgerPath = join(dataDir(), 'ledger.db')
	const filesRoot = join(dataDir(), 'files')
	const ledger: ReadOnlyLedger = existsSync(ledgerPath)
		? new Ledger(ledgerPath, { readOnly: true })
		: EMPTY_LEDGER
	const files = {
		pathOf: (sha256: string) =>
			existsSync(filesRoot) ? storedPathOf(filesRoot, sha256) : null,
	}
	const rates = usdPerCreditByVendor(config.providers, vendors)
	const sessions = catalogSessions({
		vendors,
		rates,
		accounts: config.providers,
	})
	return {
		config,
		projectConfig,
		ledger,
		files,
		providers: providersOf(config, vendors),
		vendors,
		openCatalog: sessions.open,
		close: sessions.close,
	}
}

async function describePlanModel(
	env: PlanEnv,
	model: string,
): Promise<CatalogModelRecord> {
	if (env.describe) return await env.describe(model)
	if (env.openCatalog) {
		return await describeModel(
			env.providers,
			model,
			env.vendors,
			await env.openCatalog(model),
		)
	}
	const session = await openCatalog({
		target: model.split(':')[0],
		accounts: env.config.providers,
		vendors: env.vendors,
		rates: usdPerCreditByVendor(env.config.providers, env.vendors),
	})
	try {
		return await describeModel(env.providers, model, env.vendors, session)
	} finally {
		session.close()
	}
}

type PlanStepBase = {
	/** Monotonic call order for printing rows. */
	seq: number
	/** 1-based distinct node index in the trace (reused on duplicates). */
	nodeSeq: number
	/** Incoming file sources for this step. */
	sources: FileSource[]
}

type PlanStep =
	| (PlanStepBase & {
			kind: 'hit'
			jobId: string
			model: string
			duplicate: boolean
	  })
	| (PlanStepBase & {
			kind: 'running'
			jobId: string
			model: string
			state: Attempt['state']
			duplicate: boolean
	  })
	| (PlanStepBase & {
			kind: 'failed'
			jobId: string
			model: string
			message: string
	  })
	| (PlanStepBase & {
			kind: 'known' | 'estimated'
			jobId: string | null
			model: string
			/** Set when `estimated` matched an already-done or running ledger job. */
			ledgerState: 'hit' | 'running' | null
			quote: Quote | null
			unpricedReason: string | null
			/** The vendor could not be asked: allowing an unpriced model does not help. */
			priceUnread?: boolean
			allowedUnpriced: boolean
			dependsOnUpstream: boolean
			duplicate: boolean
			/** True while its quote is still running or timed out on early stop. */
			quotePending?: boolean
	  })

type PlanJobMeta = {
	step: number
	model: string
	jobId: string | null
	assets: PlanNode
}

type PlaceholderMeta = {
	node: PlanNode
	step: number
	model: string
	jobId: string | null
	source: FileSource
}

type ExistingNode =
	| {
			seq: number
			kind: 'ok'
			stepKind: 'hit' | 'running' | 'known' | 'estimated'
			jobId: string | null
			model: string
			ledgerState: 'hit' | 'running' | null
			runningState?: Attempt['state']
			wire: unknown
	  }
	| {
			seq: number
			kind: 'failed'
			jobId: string
			model: string
			attemptId: string
			message: string
	  }

export type PlanState = {
	env: PlanEnv | null
	steps: PlanStep[]
	stopped: StoppedAt | null
	stopController: AbortController
	recorder?: TraceRecorder | null
	finished?: boolean
	/** The wait for late quotes is over: what comes in now is left out. */
	sealed?: boolean
	/** In-flight quote tasks started before an early stop; awaited before fingerprinting. */
	pendingQuotes?: Set<Promise<void>>
	/** Callbacks to mark still-running quote nodes as unfinished when the grace cap elapses. */
	unfinishedQuotes?: Map<number, () => void>
}

type PlanHostOptions = {
	code: string
	board?: string | undefined
	record?: boolean
	boardsDbPath?: string
	boardStoreOptions?: BoardStoreOptions
	/** Abort signal for in-flight quotes (decoupled from `PLAN_STOP` so early stops stay deterministic). */
	quoteSignal?: AbortSignal
	/** Test seam: provide an in-memory `PlanEnv` instead of reading config/ledger from disk. */
	openEnv?: (cwd: string) => Promise<PlanEnv>
}

type PlanTurn = {
	env: PlanEnv
	files: ScriptFiles
	state: PlanState
	recorder: TraceRecorder | null
	statements: StatementInfo[]
	quoteSignal: AbortSignal
	callSeq: number
	nodeSeq: number
	placeholderSeq: number
	/** True once a job whose result does not exist yet has been handed to the script. */
	tainted: boolean
	/** Distinct request key (`identityOf`) -> already-allocated node + wire. */
	nodeByKey: Map<string, ExistingNode>
	/** Running external `job(id)` -> cached placeholder wire so repeated `job(id)` hands out the same placeholders. */
	runningJobWires: Map<string, unknown>
	/** Serializes node allocation in guest call order without serializing quoting. */
	registerChain: Promise<void>
	/** Placeholder id -> synthetic sha256 + metadata. */
	placeholderSha: Map<string, string>
	placeholderInfo: Map<string, PlaceholderMeta>
	planJobs: Map<string, PlanJobMeta>
}

const syntheticSha = (id: string) =>
	createHash('sha256').update(`pica:plan:placeholder:${id}`).digest('hex')

/**
 * Waits for any in-flight quotes started before an early stop (bounded by
 * `quoteGraceMs`, default 5 s), then finalizes the trace recorded for a `plan`
 * turn. If any quote did not finish, marks those nodes with that reason and
 * leaves `fingerprint` null so the incomplete trace never matches.
 */
export async function finishPlanTrace(
	state: PlanState,
	error: ReplError | undefined,
	options: { quoteGraceMs?: number } = {},
): Promise<void> {
	if (state.finished) return
	state.finished = true
	const graceMs = options.quoteGraceMs ?? 5_000
	if (state.pendingQuotes && state.pendingQuotes.size > 0) {
		let timer: ReturnType<typeof setTimeout> | undefined
		await Promise.race([
			Promise.allSettled([...state.pendingQuotes]),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, graceMs)
			}),
		])
		clearTimeout(timer)
	}
	state.sealed = true
	const incomplete =
		(state.unfinishedQuotes !== undefined && state.unfinishedQuotes.size > 0) ||
		(state.pendingQuotes !== undefined && state.pendingQuotes.size > 0)
	if (state.unfinishedQuotes) {
		for (const markUnfinished of state.unfinishedQuotes.values()) {
			markUnfinished()
		}
		state.unfinishedQuotes.clear()
	}
	try {
		if (!state.recorder) return
		let endReason: EndReason = 'done'
		let endCode: string | null = state.stopped ? 'PLAN_STOP' : null
		if (error && state.stopped === null) {
			endReason =
				error.code === 'BUDGET_EXCEEDED'
					? 'budget'
					: error.code === 'INTERRUPTED'
						? 'interrupted'
						: 'error'
			endCode = error.code
		}
		state.recorder.finish({
			endReason,
			endCode,
			stoppedAt: state.stopped,
			incomplete,
		})
	} finally {
		state.env?.close?.()
	}
}

const isRunningAttempt = (attempt: Attempt): boolean => {
	switch (attempt.state) {
		case 'sending':
		case 'unknown':
		case 'accepted':
		case 'delivering':
			return true
		case 'claimed':
			return (
				machine.isAlive(attempt.owner) &&
				machine.now() - attempt.claimedAt < CLAIM_LEASE_MS
			)
		case 'done':
		case 'failed':
			return false
		default: {
			const _exhaustive: never = attempt
			return _exhaustive
		}
	}
}

function doneFileOf(
	env: PlanEnv,
	sha256: string,
	pointer: string,
	jobSource: JobSource,
	extra?: unknown,
) {
	const facts = env.ledger.file(sha256)
	const path = env.files.pathOf(sha256) ?? ''
	const base = facts
		? {
				contentType: facts.contentType,
				size: facts.size,
				...(facts.width === undefined ? {} : { width: facts.width }),
				...(facts.height === undefined ? {} : { height: facts.height }),
				...(facts.durationSeconds === undefined
					? {}
					: { durationSeconds: facts.durationSeconds }),
				...(facts.fps === undefined ? {} : { fps: facts.fps }),
				path,
			}
		: { contentType: 'application/octet-stream', size: 0, path }
	return {
		...(extra as object | undefined),
		...base,
		$file: sha256,
		$source: fileSourceOf(jobSource, pointer),
	}
}

function doneViewOf(
	env: PlanEnv,
	jobId: string,
	attempt: Attempt & { state: 'done' },
	jobSource: JobSource,
) {
	const { result, assets } = hydrateJobResult(
		attempt.result,
		(sha256, pointer, extra) =>
			doneFileOf(env, sha256, pointer, jobSource, extra),
	)
	return {
		$job: jobId,
		$jobSource: jobSource,
		id: jobId,
		result,
		assets,
		costUsd: usdOf(attempt.costNanoUsd),
	}
}

function buildFileFactsMap(
	files: ScriptFiles,
	input: Record<string, unknown>,
	placeholderShas: ReadonlySet<string>,
	syntheticMeta?: { width: number; height: number; durationSeconds: number },
): Record<string, FileFacts> {
	const out: Record<string, FileFacts> = {}
	for (const sha256 of filesOf(input)) {
		if (placeholderShas.has(sha256)) {
			if (syntheticMeta) {
				out[sha256] = {
					sha256,
					contentType: 'application/octet-stream',
					size: 1024,
					...syntheticMeta,
				}
			}
			continue
		}
		const facts = files.factsOf(sha256)
		if (facts) out[sha256] = facts
	}
	return out
}

async function explainUnpriced(
	env: PlanEnv,
	provider: Provider,
	endpoint: string,
	listPrice: ReturnType<typeof listPriceOf>,
	inputSchema: Record<string, unknown>,
): Promise<Unpriced> {
	const vendor = vendorOf(env.vendors, provider.prefix)
	if (!vendor) return { reason: 'provider could not price this request' }
	const accounts = env.config.providers.filter(
		(each) => each.kind === provider.prefix,
	)
	return await vendor.explainUnpriced({
		accounts,
		model: endpoint,
		listPrice,
		inputSchema,
	})
}

function makePlanJobWire(
	turn: PlanTurn,
	described: Model,
	input: Record<string, unknown>,
	step: number,
	jobId: string | null,
	jobSource: JobSource,
) {
	const built = buildPlaceholders(
		described,
		input,
		() => `ph_${++turn.placeholderSeq}`,
	)
	const token = `plan_job_${step}_${turn.placeholderSeq}`
	turn.planJobs.set(token, {
		step,
		model: described.id,
		jobId,
		assets: built.assets,
	})
	const indexNodes = (node: PlanNode): void => {
		switch (node.kind) {
			case 'file':
				turn.placeholderSha.set(node.id, syntheticSha(node.id))
				turn.placeholderInfo.set(node.id, {
					node,
					step,
					model: described.id,
					jobId,
					source: fileSourceOf(jobSource, node.pointer),
				})
				return
			case 'object':
				for (const child of Object.values(node.props)) indexNodes(child)
				return
			case 'array':
				for (const child of node.items) indexNodes(child)
				return
			case 'unknown-array':
				for (const child of node.guaranteed) indexNodes(child)
				return
			case 'trap':
				return
			default: {
				const _exhaustive: never = node
				return _exhaustive
			}
		}
	}
	indexNodes(built.result)
	turn.tainted = true
	return {
		$planJob: token,
		id: jobId,
		step,
		model: described.id,
		result: built.result,
		assets: built.assets,
	}
}

async function quoteNewJob(
	turn: PlanTurn,
	accounts: readonly Provider[],
	endpoint: string,
	described: CatalogModelRecord,
	request: JobRequest,
	placeholderShas: ReadonlySet<string>,
	signal: AbortSignal,
): Promise<{
	quote: Quote | null
	unpricedReason: string | null
	priceUnread: boolean
	dependsOnUpstream: boolean
}> {
	const listPrice = listPriceOf(described)
	const makeProviderRequest = (syntheticMeta?: {
		width: number
		height: number
		durationSeconds: number
	}): ProviderRequest => ({
		model: endpoint,
		take: request.take,
		input: request.input,
		files: buildFileFactsMap(
			turn.files,
			request.input,
			placeholderShas,
			syntheticMeta,
		),
		inputSchema: described.model.inputSchema,
		...(described.model.outputSchema
			? { outputSchema: described.model.outputSchema }
			: {}),
		category: described.category,
		...(listPrice ? { listPrice } : {}),
	})

	let provider = accounts[0]!
	let quote: Quote | null = null
	let unpricedReason: string | null = null
	let unpricedByVendor = ''
	let priceUnread = false
	try {
		const first = await askInOrder(accounts, async (each) => ({
			provider: each,
			prepared: await each.prepare(makeProviderRequest(), signal),
		}))
		provider = first.provider
		quote = first.prepared.price?.quote ?? null
		unpricedByVendor = mask(first.prepared.unpriced ?? '')
	} catch (error) {
		unpricedReason = mask(
			error instanceof Error ? error.message : String(error),
		)
		priceUnread = true
	}

	let dependsOnUpstream = false
	if (placeholderShas.size > 0 && unpricedReason === null) {
		try {
			const probed = await provider.prepare(
				makeProviderRequest({
					width: 512,
					height: 512,
					durationSeconds: 10,
				}),
				signal,
			)
			const probeQuote = probed.price?.quote ?? null
			if (quote === null && probeQuote !== null) {
				dependsOnUpstream = true
				unpricedReason = 'depends on upstream file dimensions/duration'
			} else if (
				quote !== null &&
				probeQuote !== null &&
				(quote.nanoUsd !== probeQuote.nanoUsd ||
					quote.bound !== probeQuote.bound)
			) {
				dependsOnUpstream = true
			}
		} catch {
			// Ignore probe failures: the primary quote already stands.
		}
	}

	if (quote === null && unpricedReason === null && unpricedByVendor) {
		unpricedReason = unpricedByVendor
	} else if (quote === null && unpricedReason === null) {
		const why = await explainUnpriced(
			turn.env,
			provider,
			endpoint,
			listPrice,
			described.model.inputSchema,
		)
		unpricedReason = why.reason
		priceUnread = why.unread ?? false
	}

	return { quote, unpricedReason, priceUnread, dependsOnUpstream }
}

function recordDuplicateStep(
	turn: PlanTurn,
	callSeq: number,
	existing: Extract<ExistingNode, { kind: 'ok' }>,
): void {
	if (existing.stepKind === 'hit') {
		turn.state.steps.push({
			seq: callSeq,
			nodeSeq: existing.seq,
			sources: [],
			kind: 'hit',
			jobId: existing.jobId!,
			model: existing.model,
			duplicate: true,
		})
	} else if (existing.stepKind === 'running') {
		turn.state.steps.push({
			seq: callSeq,
			nodeSeq: existing.seq,
			sources: [],
			kind: 'running',
			jobId: existing.jobId!,
			model: existing.model,
			state: existing.runningState ?? 'accepted',
			duplicate: true,
		})
	} else {
		turn.state.steps.push({
			seq: callSeq,
			nodeSeq: existing.seq,
			sources: [],
			kind: existing.stepKind,
			jobId: existing.jobId,
			model: existing.model,
			ledgerState: existing.ledgerState,
			quote: null,
			unpricedReason: null,
			allowedUnpriced: true,
			dependsOnUpstream: false,
			duplicate: true,
		})
	}
}

async function planGenerate(call: Call<PlanTurn>, args: readonly unknown[]) {
	const turn = call.context
	const pendingQuotes = (turn.state.pendingQuotes ??= new Set())
	const unfinishedQuotes = (turn.state.unfinishedQuotes ??= new Map())
	const runWork = async (): Promise<unknown> => {
		const callSeq = ++turn.callSeq
		const stmt = nextSite(turn.statements[call.statement])
		const taintedAtCall = turn.tainted
		const prevReg = turn.registerChain
		const regDone = Promise.withResolvers<void>()
		turn.registerChain = regDone.promise

		type NewJobWork = {
			nodeSeq: number
			model: string
			take: number
			request: JobRequest
			recordedParams: Record<string, unknown>
			placeholderShas: Set<string>
			described: CatalogModelRecord
			visibleId: string | null
			wire: unknown
			stmt: StatementInfo | null
			planKind: 'known' | 'estimated'
			allowedUnpriced: boolean
			step: Extract<PlanStep, { kind: 'known' | 'estimated' }>
		}

		let newJob: NewJobWork | null = null
		try {
			const { model, params, take } = parseGenerateArgs(args)
			const placeholderShas = new Set<string>()
			const resolved = await resolveParams(
				turn.files,
				params,
				'params',
				turn.quoteSignal,
				(id) => {
					const sha = turn.placeholderSha.get(id)
					const info = turn.placeholderInfo.get(id)
					if (!sha || !info)
						throw badArguments(
							'Unknown placeholder file.',
							'Pass a file returned by an earlier generate() call.',
						)
					placeholderShas.add(sha)
					return { $file: sha, source: info.source }
				},
			)

			const hasPlaceholder = placeholderShas.size > 0
			const request: JobRequest = { model, input: resolved.input, take }
			const { id } = await identityOf(request)

			await prevReg

			const existing = turn.nodeByKey.get(id)
			if (existing) {
				if (existing.kind === 'failed') {
					turn.state.steps.push({
						seq: callSeq,
						nodeSeq: existing.seq,
						sources: [],
						kind: 'failed',
						jobId: existing.jobId,
						model: existing.model,
						message: existing.message,
					})
					throw jobFailedError({
						model: existing.model,
						jobId: existing.jobId,
						attemptId: existing.attemptId,
						message: existing.message,
					})
				}
				if (!hasPlaceholder && !turn.state.stopped) {
					call.notice(
						`${id} was asked for twice and is one job. For another draw: generate(model, params, { take: ${request.take + 1} }).`,
					)
				}
				recordDuplicateStep(turn, callSeq, existing)
				return existing.wire
			}

			const allowedUnpriced =
				turn.env.config.budget.allowUnpriced.includes(model)
			const attempt = hasPlaceholder ? null : turn.env.ledger.current(id)

			if (attempt?.state === 'done') {
				const nodeSeq = ++turn.nodeSeq
				const sources = extractEdges(nodeSeq, resolved.recorded).map(
					(edge) => edge.from,
				)
				const planKind = taintedAtCall ? 'estimated' : 'hit'
				const wire = doneViewOf(turn.env, id, attempt, {
					kind: 'step',
					step: nodeSeq,
				})
				turn.nodeByKey.set(id, {
					seq: nodeSeq,
					kind: 'ok',
					stepKind: planKind,
					jobId: id,
					model,
					ledgerState: taintedAtCall ? 'hit' : null,
					wire,
				})
				turn.state.steps.push(
					taintedAtCall
						? {
								seq: callSeq,
								nodeSeq,
								sources,
								kind: 'estimated',
								jobId: id,
								model,
								ledgerState: 'hit',
								quote: null,
								unpricedReason: null,
								allowedUnpriced: true,
								dependsOnUpstream: false,
								duplicate: false,
							}
						: {
								seq: callSeq,
								nodeSeq,
								sources,
								kind: 'hit',
								jobId: id,
								model,
								duplicate: false,
							},
				)
				turn.recorder?.recordNode({
					seq: nodeSeq,
					model,
					take,
					params: resolved.recorded,
					statement: Number.isInteger(call.statement) ? call.statement : null,
					line: stmt?.line ?? null,
					variable: stmt?.variable ?? null,
					title: titleOf(stmt, resolved.input),
					planKind: 'hit',
					quoteNanoUsd: null,
					quoteBound: null,
					unpricedReason: null,
					allowedUnpriced,
					dependsOnUpstream: false,
					jobId: id,
					attemptId: attempt.id,
				})
				return wire
			}

			if (
				attempt?.state === 'failed' &&
				(attempt.failure.kind === 'rejected' ||
					attempt.failure.kind === 'failed')
			) {
				const nodeSeq = ++turn.nodeSeq
				const sources = extractEdges(nodeSeq, resolved.recorded).map(
					(edge) => edge.from,
				)
				turn.nodeByKey.set(id, {
					seq: nodeSeq,
					kind: 'failed',
					jobId: id,
					model,
					attemptId: attempt.id,
					message: attempt.failure.message,
				})
				turn.state.steps.push({
					seq: callSeq,
					nodeSeq,
					sources,
					kind: 'failed',
					jobId: id,
					model,
					message: attempt.failure.message,
				})
				turn.recorder?.recordNode({
					seq: nodeSeq,
					model,
					take,
					params: resolved.recorded,
					statement: Number.isInteger(call.statement) ? call.statement : null,
					line: stmt?.line ?? null,
					variable: stmt?.variable ?? null,
					title: titleOf(stmt, resolved.input),
					planKind: 'failed',
					quoteNanoUsd: null,
					quoteBound: null,
					unpricedReason: null,
					allowedUnpriced,
					dependsOnUpstream: false,
					jobId: id,
					attemptId: attempt.id,
				})
				throw jobFailedError({
					model,
					jobId: id,
					attemptId: attempt.id,
					message: attempt.failure.message,
				})
			}

			const described = await describePlanModel(turn.env, model)

			if (attempt && isRunningAttempt(attempt)) {
				const nodeSeq = ++turn.nodeSeq
				const sources = extractEdges(nodeSeq, resolved.recorded).map(
					(edge) => edge.from,
				)
				const planKind = taintedAtCall ? 'estimated' : 'running'
				const wire = makePlanJobWire(
					turn,
					described.model,
					resolved.input,
					nodeSeq,
					id,
					{ kind: 'step', step: nodeSeq },
				)
				turn.nodeByKey.set(id, {
					seq: nodeSeq,
					kind: 'ok',
					stepKind: planKind,
					jobId: id,
					model,
					ledgerState: taintedAtCall ? 'running' : null,
					runningState: attempt.state,
					wire,
				})
				turn.state.steps.push(
					taintedAtCall
						? {
								seq: callSeq,
								nodeSeq,
								sources,
								kind: 'estimated',
								jobId: id,
								model,
								ledgerState: 'running',
								quote: null,
								unpricedReason: null,
								allowedUnpriced: true,
								dependsOnUpstream: false,
								duplicate: false,
							}
						: {
								seq: callSeq,
								nodeSeq,
								sources,
								kind: 'running',
								jobId: id,
								model,
								state: attempt.state,
								duplicate: false,
							},
				)
				turn.recorder?.recordNode({
					seq: nodeSeq,
					model,
					take,
					params: resolved.recorded,
					statement: Number.isInteger(call.statement) ? call.statement : null,
					line: stmt?.line ?? null,
					variable: stmt?.variable ?? null,
					title: titleOf(stmt, resolved.input),
					planKind: 'running',
					quoteNanoUsd: attempt.price?.quote.nanoUsd ?? null,
					quoteBound: attempt.price?.quote.bound ?? null,
					unpricedReason: null,
					allowedUnpriced,
					dependsOnUpstream: false,
					jobId: id,
					attemptId: attempt.id,
				})
				return wire
			}

			// New job: validate params just as `run` would before claiming.
			validateInput(described.model, resolved.input)
			turn.quoteSignal.throwIfAborted()

			const nodeSeq = ++turn.nodeSeq
			const sources = extractEdges(nodeSeq, resolved.recorded).map(
				(edge) => edge.from,
			)
			const visibleId = hasPlaceholder ? null : id
			const planKind = taintedAtCall ? 'estimated' : 'known'
			const wire = makePlanJobWire(
				turn,
				described.model,
				resolved.input,
				nodeSeq,
				visibleId,
				{ kind: 'step', step: nodeSeq },
			)
			turn.nodeByKey.set(id, {
				seq: nodeSeq,
				kind: 'ok',
				stepKind: planKind,
				jobId: visibleId,
				model,
				ledgerState: null,
				wire,
			})

			// Record the node and step immediately before quoting so an early stop
			// whose quote cap elapses never drops the step from the trace or report.
			const step: Extract<PlanStep, { kind: 'known' | 'estimated' }> = {
				seq: callSeq,
				nodeSeq,
				sources,
				kind: planKind,
				jobId: visibleId,
				model,
				ledgerState: null,
				quote: null,
				unpricedReason: UNFINISHED_QUOTE_REASON,
				allowedUnpriced,
				dependsOnUpstream: false,
				duplicate: false,
				quotePending: true,
			}
			turn.state.steps.push(step)
			const recordSnapshot = (args: {
				quoteNanoUsd: number | null
				quoteBound: 'exact' | 'upper' | 'estimate' | null
				unpricedReason: string | null
				dependsOnUpstream: boolean
			}) => {
				turn.recorder?.recordNode({
					seq: nodeSeq,
					model,
					take,
					params: resolved.recorded,
					statement: Number.isInteger(call.statement) ? call.statement : null,
					line: stmt?.line ?? null,
					variable: stmt?.variable ?? null,
					title: titleOf(stmt, resolved.input),
					planKind,
					quoteNanoUsd: args.quoteNanoUsd,
					quoteBound: args.quoteBound,
					unpricedReason: args.unpricedReason,
					allowedUnpriced,
					dependsOnUpstream: args.dependsOnUpstream,
					jobId: visibleId,
					attemptId: null,
				})
			}
			recordSnapshot({
				quoteNanoUsd: null,
				quoteBound: null,
				unpricedReason: null,
				dependsOnUpstream: false,
			})
			unfinishedQuotes.set(nodeSeq, () => {
				step.quotePending = true
				step.unpricedReason = UNFINISHED_QUOTE_REASON
				recordSnapshot({
					quoteNanoUsd: null,
					quoteBound: null,
					unpricedReason: UNFINISHED_QUOTE_REASON,
					dependsOnUpstream: false,
				})
			})

			newJob = {
				nodeSeq,
				model,
				take,
				request,
				recordedParams: resolved.recorded,
				placeholderShas,
				described,
				visibleId,
				wire,
				stmt,
				planKind,
				allowedUnpriced,
				step,
			}
		} finally {
			regDone.resolve()
		}

		const accounts = turn.env.providers.filter((each) =>
			newJob.model.startsWith(`${each.prefix}:`),
		)
		const endpoint = newJob.model.slice(newJob.model.indexOf(':') + 1)
		const { quote, unpricedReason, priceUnread, dependsOnUpstream } =
			await quoteNewJob(
				turn,
				accounts,
				endpoint,
				newJob.described,
				newJob.request,
				newJob.placeholderShas,
				turn.quoteSignal,
			)

		if (!turn.state.sealed) {
			unfinishedQuotes.delete(newJob.nodeSeq)
			newJob.step.quote = quote
			newJob.step.unpricedReason = unpricedReason
			newJob.step.priceUnread = priceUnread
			newJob.step.dependsOnUpstream = dependsOnUpstream
			newJob.step.quotePending = false
			turn.recorder?.recordNode({
				seq: newJob.nodeSeq,
				model: newJob.model,
				take: newJob.take,
				params: newJob.recordedParams,
				statement: Number.isInteger(call.statement) ? call.statement : null,
				line: newJob.stmt?.line ?? null,
				variable: newJob.stmt?.variable ?? null,
				title: titleOf(newJob.stmt, newJob.request.input),
				planKind: newJob.planKind,
				quoteNanoUsd: quote?.nanoUsd ?? null,
				quoteBound: quote?.bound ?? null,
				unpricedReason,
				allowedUnpriced: newJob.allowedUnpriced,
				dependsOnUpstream,
				jobId: newJob.visibleId,
				attemptId: null,
			})
		}

		return newJob.wire
	}

	const promise = runWork()
	const tracked = promise.then(
		() => undefined,
		() => undefined,
	)
	pendingQuotes.add(tracked)
	void tracked.finally(() => pendingQuotes.delete(tracked))
	return await promise
}

async function planDispatch(
	op: string,
	args: readonly unknown[],
	call: Call<PlanTurn>,
): Promise<unknown> {
	const turn = call.context
	if (turn.state.stopped)
		return call.end(new ReplError('PLAN_STOP', 'Plan stopped early.'))
	switch (op) {
		case 'generate':
			return await planGenerate(call, args)
		case 'job': {
			const id = String(args[0])
			const planned = turn.nodeByKey.get(id)
			if (planned) {
				if (planned.kind === 'failed')
					throw jobFailedError({
						model: planned.model,
						jobId: planned.jobId,
						attemptId: planned.attemptId,
						message: planned.message,
					})
				return planned.wire
			}
			const req = turn.env.ledger.request(id)
			if (!req) throw jobNotFoundError(id)
			const attempt = turn.env.ledger.current(id)
			const jobSource: JobSource = { kind: 'job', jobId: id }
			if (attempt?.state === 'done')
				return doneViewOf(turn.env, id, attempt, jobSource)
			if (
				attempt?.state === 'failed' &&
				(attempt.failure.kind === 'rejected' ||
					attempt.failure.kind === 'failed')
			)
				throw jobFailedError({
					model: req.model,
					jobId: id,
					attemptId: attempt.id,
					message: attempt.failure.message,
				})
			if (attempt && isRunningAttempt(attempt)) {
				const cached = turn.runningJobWires.get(id)
				if (cached) return cached
				const described = await describePlanModel(turn.env, req.model)
				const wire = makePlanJobWire(
					turn,
					described.model,
					req.input,
					0,
					id,
					jobSource,
				)
				turn.runningJobWires.set(id, wire)
				return wire
			}
			throw domainError('NOT_SENT', 'Nothing was sent for it.', {
				hint: 'Run the script that asks for it.',
			})
		}
		case 'job.pull': {
			const [idOrToken, dir, rawJobSource] = args as [string, unknown, unknown]
			if (dir !== undefined && (typeof dir !== 'string' || !dir))
				throw badArguments(
					'job.pull(dir?) takes a folder path when given.',
					'Omit dir to use outDir from pica.config.ts.',
				)
			const planned = turn.planJobs.get(idOrToken)
			if (planned) {
				return {
					$planNode: planned.assets,
					step: planned.step,
					model: planned.model,
					jobId: planned.jobId,
				}
			}
			const attempt = turn.env.ledger.current(idOrToken)
			if (attempt?.state !== 'done')
				throw new Error(`${idOrToken} is not finished.`)
			const jobSource = parseJobSource(rawJobSource) ?? {
				kind: 'job' as const,
				jobId: idOrToken,
			}
			// Return one file per place in the result, matching `exportJob` in `run`.
			return filesAt(attempt.result).map(({ pointer, file }) =>
				doneFileOf(turn.env, file.$file, pointer, jobSource, file.extra),
			)
		}
		case 'file.pull': {
			const [ref, to] = args as [Record<string, unknown>, unknown]
			if (typeof to !== 'string' || !to)
				throw badArguments(
					'file.pull(path) takes the path to write.',
					'job.pull() names the files itself.',
				)
			if (typeof ref.$placeholder === 'string') {
				const meta = turn.placeholderInfo.get(ref.$placeholder)
				if (!meta) throw badArguments('Unknown placeholder file.', '')
				return {
					$planNode: meta.node,
					step: meta.step,
					model: meta.model,
					jobId: meta.jobId,
				}
			}
			const hash =
				typeof ref.$file === 'string'
					? ref.$file
					: await turn.files.hashOf(String(ref.$from), call.signal)
			const source =
				parseFileSource(ref.$source) ??
				(typeof ref.$from === 'string'
					? { kind: 'file' as const, from: ref.$from }
					: { kind: 'file' as const, from: `sha256:${hash}` })
			const facts = turn.files.factsOf(hash)
			return {
				...(facts
					? {
							contentType: facts.contentType,
							size: facts.size,
							...(facts.width === undefined ? {} : { width: facts.width }),
							...(facts.height === undefined ? {} : { height: facts.height }),
							...(facts.durationSeconds === undefined
								? {}
								: { durationSeconds: facts.durationSeconds }),
							...(facts.fps === undefined ? {} : { fps: facts.fps }),
						}
					: { contentType: 'application/octet-stream', size: 0 }),
				path: to,
				$file: hash,
				$source: source,
			}
		}
		default:
			throw new ReplError('UNKNOWN_OPERATION', `Unknown operation ${op}.`)
	}
}

export function createPlanHost(
	cwd: string,
	state: PlanState,
	options: PlanHostOptions,
): ReplHost<PlanTurn> {
	let statements: StatementInfo[] = []
	return {
		async context() {
			const env = await (options.openEnv ?? openPlanEnv)(cwd)
			state.env = env
			let recorder: TraceRecorder | null = null
			if (options.record !== false) {
				recorder = new TraceRecorder({
					command: 'plan',
					code: options.code,
					cwd,
					projectConfigPath: env.projectConfig,
					perRunNanoUsd: nano(env.config.budget.perRunUsd),
					boardName: options.board,
					runId: null,
					...(options.boardsDbPath ? { dbPath: options.boardsDbPath } : {}),
					...(options.boardStoreOptions
						? { storeOptions: options.boardStoreOptions }
						: {}),
				})
			}
			state.recorder = recorder
			const fileStore: FileStoreView = {
				ledger: env.ledger,
				files: env.files,
			}
			return {
				env,
				files: new ScriptFiles(fileStore, { readOnly: true }),
				state,
				recorder,
				statements,
				quoteSignal: options.quoteSignal ?? new AbortController().signal,
				callSeq: 0,
				nodeSeq: 0,
				placeholderSeq: 0,
				tainted: false,
				nodeByKey: new Map(),
				runningJobWires: new Map(),
				registerChain: Promise.resolve(),
				placeholderSha: new Map(),
				placeholderInfo: new Map(),
				planJobs: new Map(),
			}
		},
		mask,
		lint(input) {
			lintScript(input.ast)
			try {
				statements = extractStatements(input.code, input.ast)
			} catch {
				statements = []
			}
		},
		get limits() {
			const ms = turnMs()
			return { timeoutMs: ms, endGraceMs: 5_000, maxCalls: 4096 }
		},
		describeError: failureOf,
		sandboxHint: SANDBOX_HINT,
		guest: {
			prelude: guestPrelude('plan'),
			reserved: RESERVED,
			view: VIEW,
			sync(name, args) {
				if (name === 'stop') {
					const [step, model, jobId, field, rawStatement] = args as [
						number,
						string,
						string | null,
						string,
						unknown,
					]
					const statement =
						typeof rawStatement === 'number' &&
						Number.isInteger(rawStatement) &&
						rawStatement >= 0
							? rawStatement
							: null
					const line =
						statement !== null ? (statements[statement]?.line ?? null) : null
					state.stopped ??= { step, model, jobId, field, statement, line }
					state.stopController.abort()
					throw new ReplError(
						'PLAN_STOP',
						`Stopped at ${field} (${model}), which does not exist yet.`,
					)
				}
				throw new ReplError('UNKNOWN_OPERATION', `Unknown sync op ${name}.`)
			},
			async dispatch(op, args, call) {
				try {
					return await planDispatch(op, args, call)
				} catch (cause) {
					if (isJobFailure(cause)) throw cause
					return call.end(failureOf(cause))
				}
			},
		},
	}
}

// --- formatting --------------------------------------------------------------

function detailOf(step: PlanStep): string {
	switch (step.kind) {
		case 'hit':
			return step.duplicate ? '$0 (same job as above)' : '$0 (reused)'
		case 'running':
			return step.duplicate ? '$0 (same job as above)' : '$0 (paid already)'
		case 'failed':
			return `$0 (failed: ${step.message})`
		case 'known':
		case 'estimated': {
			if (step.duplicate) return '$0 (same job as above)'
			if (step.ledgerState === 'hit') return '$0 (hit if reached)'
			if (step.ledgerState === 'running') return '$0 (running if reached)'
			if (step.quotePending)
				return `no price: ${step.unpricedReason ?? UNFINISHED_QUOTE_REASON}`
			if (step.quote) {
				const notes = [
					step.quote.bound,
					...(step.dependsOnUpstream ? ['depends on upstream'] : []),
				]
				return `${formatUsd(step.quote.nanoUsd)} (${notes.join(', ')})`
			}
			const why = step.unpricedReason ?? 'no price'
			if (step.priceUnread) return `no price: ${why}`
			const policy = step.allowedUnpriced
				? 'allowed by budget.allowUnpriced'
				: 'blocked (not in budget.allowUnpriced)'
			return `no price: ${why} — ${policy}`
		}
		default: {
			const _exhaustive: never = step
			return _exhaustive
		}
	}
}

function sourcesOf(step: PlanStep): string {
	if (step.sources.length === 0) return ''
	const seen = new Set<string>()
	const labels: string[] = []
	for (const source of step.sources) {
		const label = formatSourceLabel(source)
		if (!seen.has(label)) {
			seen.add(label)
			labels.push(label)
		}
	}
	return labels.length > 0 ? `from ${labels.join(', ')}` : ''
}

export function formatPlanReport(state: PlanState): string {
	const steps = [...state.steps].sort((a, b) => a.seq - b.seq)
	const lines: string[] = []

	if (steps.length === 0) {
		lines.push('No generations.')
	} else {
		const rows = steps.map((step) => ({
			num: `#${step.nodeSeq}`,
			id: step.jobId ?? '(pending)',
			model: step.model,
			status: step.kind,
			detail: detailOf(step),
			from: sourcesOf(step),
		}))
		const numWidth = Math.max(...rows.map((r) => r.num.length))
		const idWidth = Math.max(...rows.map((r) => r.id.length))
		const modelWidth = Math.max(...rows.map((r) => r.model.length))
		const statusWidth = Math.max(...rows.map((r) => r.status.length))
		const detailWidth = Math.max(...rows.map((r) => r.detail.length))
		for (const row of rows) {
			const prefix = `${row.num.padEnd(numWidth)}  ${row.id.padEnd(idWidth)}  ${row.model.padEnd(modelWidth)}  ${row.status.padEnd(statusWidth)}  `
			lines.push(
				row.from
					? `${prefix}${row.detail.padEnd(detailWidth)}  ${row.from}`
					: `${prefix}${row.detail}`,
			)
		}
	}

	const newSteps = steps.filter(
		(step): step is Extract<PlanStep, { kind: 'known' | 'estimated' }> =>
			(step.kind === 'known' || step.kind === 'estimated') &&
			!step.duplicate &&
			step.ledgerState === null,
	)

	let totalNano = 0
	let knownCount = 0
	let estimatedCount = 0
	let unpricedCount = 0
	const blockedModels = new Set<string>()
	const unreadModels = new Set<string>()

	for (const step of newSteps) {
		if (step.kind === 'known') knownCount += 1
		else estimatedCount += 1
		if (step.quote) totalNano += step.quote.nanoUsd
		else {
			unpricedCount += 1
			if (step.quotePending) continue
			if (step.priceUnread) unreadModels.add(step.model)
			else if (!step.allowedUnpriced) blockedModels.add(step.model)
		}
	}

	const hitCount = steps.filter(
		(step) =>
			step.kind === 'hit' ||
			(step.kind === 'estimated' && step.ledgerState === 'hit'),
	).length
	const runningCount = steps.filter(
		(step) =>
			step.kind === 'running' ||
			(step.kind === 'estimated' && step.ledgerState === 'running'),
	).length

	const counts: string[] = []
	if (knownCount > 0) counts.push(`${knownCount} known`)
	if (estimatedCount > 0) counts.push(`${estimatedCount} estimated`)
	if (hitCount > 0) counts.push(`${hitCount} hit`)
	if (runningCount > 0) counts.push(`${runningCount} running`)
	if (unpricedCount > 0) counts.push(`${unpricedCount} unpriced`)

	const allExact =
		newSteps.length > 0 &&
		state.stopped === null &&
		unpricedCount === 0 &&
		newSteps.every(
			(step) => step.kind === 'known' && step.quote?.bound === 'exact',
		)
	const plus = unpricedCount > 0 || state.stopped !== null ? '+' : ''
	const totalLabel = `${formatUsd(totalNano)}${plus} new`
	const qualifier = allExact ? ', exact' : ''

	lines.push('')
	lines.push(
		counts.length > 0
			? `Total: ${totalLabel} (${counts.join(', ')}${qualifier})`
			: `Total: ${totalLabel}`,
	)

	if (state.env) {
		const { budget } = state.env.config
		const perRunNano = nano(budget.perRunUsd)
		const perDayNano = nano(budget.perDayUsd)
		const spentTodayNano = state.env.ledger.spentSince(startOfToday())
		const dayLeftNano = Math.max(0, perDayNano - spentTodayNano)

		const runPart =
			totalNano > perRunNano
				? `EXCEEDS perRunUsd (${formatUsd(totalNano)} > ${formatUsd(perRunNano)})`
				: unpricedCount > 0
					? `unverified against perRunUsd (${formatUsd(totalNano)}+ priced / ${formatUsd(perRunNano)}; ${unpricedCount} unpriced)`
					: `fits perRunUsd (${formatUsd(totalNano)} / ${formatUsd(perRunNano)})`
		const dayPart =
			spentTodayNano + totalNano > perDayNano
				? `EXCEEDS perDayUsd (${formatUsd(totalNano)} > ${formatUsd(dayLeftNano)} left of ${formatUsd(perDayNano)}; ${formatUsd(spentTodayNano)} spent today)`
				: unpricedCount > 0
					? `unverified against perDayUsd (${formatUsd(totalNano)}+ priced / ${formatUsd(dayLeftNano)} left of ${formatUsd(perDayNano)}; ${unpricedCount} unpriced)`
					: `fits perDayUsd (${formatUsd(totalNano)} / ${formatUsd(dayLeftNano)} left of ${formatUsd(perDayNano)})`
		lines.push(`Budget: ${runPart}, ${dayPart}`)
	}

	if (unreadModels.size > 0) {
		lines.push(
			`Price not read: ${[...unreadModels].join(', ')}. Nothing can be sent until the reason above is fixed; \`pica config.check\` shows every account.`,
		)
	}

	if (blockedModels.size > 0) {
		lines.push(
			`Unpriced: blocked for ${[...blockedModels].join(', ')} (correct the request if the reason above is in it; else add it to budget.allowUnpriced in pica.config.ts to run)`,
		)
	}

	if (state.stopped) {
		const { step, model, jobId, field } = state.stopped
		const where =
			step > 0
				? `step ${step} (${model}${jobId ? `, ${jobId}` : ''})`
				: `${model}${jobId ? ` (${jobId})` : ''}`
		lines.push(
			`Stopped early: script read ${field} of ${where}, which exists only after it runs. The steps above are planned; any after it are not.`,
		)
	}

	return `${lines.join('\n')}\n`
}
