// The `pica plan` host: runs the same script as `pica repl` without submitting,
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
import { filesOf, isFileRef, replaceValues } from '@celados/pica-core/file'
import { identityOf } from '@celados/pica-core/identity'
import { externalAdvice, externalRateCard } from '@celados/pica-core/pricing'
import {
	formatExternalPrice,
	hasPricingSupplement,
} from '@celados/pica-fal/pricing'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import type { CatalogModelRecord } from '../catalog/db.ts'
import type { PicaConfig } from '../config/define.ts'
import type { Attempt } from '../ledger/ledger.ts'
import type { PlanNode } from './placeholder.ts'

import {
	askInOrder,
	describeModel,
	falKeyOf,
	listPriceOf,
	nano,
	providersOf,
	startOfToday,
	turnMs,
	usdOf,
	validateInput,
} from '../bench.ts'
import { loadConfig } from '../config/load.ts'
import { Ledger } from '../ledger/ledger.ts'
import { dataDir } from '../paths.ts'
import { machine } from '../run/machine.ts'
import { mask } from '../secrets.ts'
import {
	badArguments,
	failureOf,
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

type PlanEnv = {
	config: PicaConfig
	ledger: ReadOnlyLedger
	files: { pathOf(sha256: string): string | null }
	providers: readonly Provider[]
}

function storedPathOf(root: string, sha256: string): string | null {
	const folder = join(root, sha256.slice(0, 2))
	if (!existsSync(folder)) return null
	const name = readdirSync(folder).find((file) => file.startsWith(`${sha256}.`))
	return name === undefined ? null : join(folder, name)
}

async function openPlanEnv(cwd: string): Promise<PlanEnv> {
	const { config } = await loadConfig(cwd)
	const ledgerPath = join(dataDir(), 'ledger.db')
	const filesRoot = join(dataDir(), 'files')
	const ledger: ReadOnlyLedger = existsSync(ledgerPath)
		? new Ledger(ledgerPath, { readOnly: true })
		: EMPTY_LEDGER
	const files = {
		pathOf: (sha256: string) =>
			existsSync(filesRoot) ? storedPathOf(filesRoot, sha256) : null,
	}
	return { config, ledger, files, providers: providersOf(config) }
}

type PlanStep =
	| {
			seq: number
			kind: 'hit'
			jobId: string
			model: string
			duplicate: boolean
	  }
	| {
			seq: number
			kind: 'running'
			jobId: string
			model: string
			state: Attempt['state']
			duplicate: boolean
	  }
	| {
			seq: number
			kind: 'failed'
			jobId: string
			model: string
			message: string
	  }
	| {
			seq: number
			kind: 'known' | 'estimated'
			jobId: string | null
			model: string
			/** Set when `estimated` matched an already-done or running ledger job. */
			ledgerState: 'hit' | 'running' | null
			quote: Quote | null
			unpricedReason: string | null
			allowedUnpriced: boolean
			dependsOnUpstream: boolean
			duplicate: boolean
	  }

type PlanStop = {
	step: number
	model: string
	jobId: string | null
	field: string
}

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
}

export type PlanState = {
	env: PlanEnv | null
	steps: PlanStep[]
	stopped: PlanStop | null
	stopController: AbortController
}

type PlanTurn = {
	env: PlanEnv
	files: ScriptFiles
	state: PlanState
	seq: number
	placeholderSeq: number
	/** True once a job whose result does not exist yet has been handed to the script. */
	tainted: boolean
	asked: Set<string>
	/** Placeholder id -> synthetic sha256 + metadata. */
	placeholderSha: Map<string, string>
	placeholderInfo: Map<string, PlaceholderMeta>
	planJobs: Map<string, PlanJobMeta>
}

const syntheticSha = (id: string) =>
	createHash('sha256').update(`pica:plan:placeholder:${id}`).digest('hex')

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

function doneViewOf(
	env: PlanEnv,
	jobId: string,
	attempt: Attempt & { state: 'done' },
) {
	const fileOf = (sha256: string, extra?: unknown) => {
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
		return { ...(extra as object | undefined), ...base, $file: sha256 }
	}
	const { result } = attempt
	return {
		$job: jobId,
		id: jobId,
		result: replaceValues(result, (value) =>
			isFileRef(value)
				? fileOf(value.$file, (value as { extra?: unknown }).extra)
				: undefined,
		),
		assets: filesOf(result).map((sha256) => fileOf(sha256)),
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
): Promise<string> {
	if (provider.prefix !== 'fal') return 'provider could not price this request'
	if (hasPricingSupplement(endpoint))
		return 'pricing supplement does not cover these parameters'
	try {
		await falKeyOf(env.config)
	} catch (error) {
		return mask(
			error instanceof Error
				? error.message
				: 'API key unavailable for live pricing',
		)
	}
	if (!listPrice) return 'provider published no price'
	const price = { ...listPrice, currency: 'USD' }
	const card = externalRateCard({ endpoint, price, now: new Date() })
	const billed = `billed by ${price.unit} (${formatExternalPrice(price)})`
	return card ? `${billed}: ${externalAdvice(card)}` : billed
}

function makePlanJobWire(
	turn: PlanTurn,
	described: Model,
	input: Record<string, unknown>,
	step: number,
	jobId: string | null,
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
	try {
		const first = await askInOrder(accounts, async (each) => ({
			provider: each,
			prepared: await each.prepare(makeProviderRequest(), signal),
		}))
		provider = first.provider
		quote = first.prepared.price?.quote ?? null
	} catch (error) {
		unpricedReason = mask(
			error instanceof Error ? error.message : String(error),
		)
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

	if (quote === null && unpricedReason === null) {
		unpricedReason = await explainUnpriced(
			turn.env,
			provider,
			endpoint,
			listPrice,
		)
	}

	return { quote, unpricedReason, dependsOnUpstream }
}

async function planGenerate(call: Call<PlanTurn>, args: readonly unknown[]) {
	const turn = call.context
	const seq = ++turn.seq
	const taintedAtCall = turn.tainted
	const { model, params, take } = parseGenerateArgs(args)

	const placeholderShas = new Set<string>()
	const input = (await resolveParams(
		turn.files,
		params,
		'params',
		call.signal,
		(id) => {
			const sha = turn.placeholderSha.get(id)
			if (!sha)
				throw badArguments(
					'Unknown placeholder file.',
					'Pass a file returned by an earlier generate() call.',
				)
			placeholderShas.add(sha)
			return { $file: sha }
		},
	)) as Record<string, unknown>

	const hasPlaceholder = placeholderShas.size > 0
	const request: JobRequest = { model, input, take }
	const { id } = await identityOf(request)
	const duplicate = turn.asked.has(id)
	if (duplicate && !hasPlaceholder)
		call.notice(
			`${id} was asked for twice and is one job. For another draw: generate(model, params, { take: ${request.take + 1} }).`,
		)
	turn.asked.add(id)

	const attempt = hasPlaceholder ? null : turn.env.ledger.current(id)

	if (attempt?.state === 'done') {
		turn.state.steps.push(
			taintedAtCall
				? {
						seq,
						kind: 'estimated',
						jobId: id,
						model,
						ledgerState: 'hit',
						quote: null,
						unpricedReason: null,
						allowedUnpriced: true,
						dependsOnUpstream: false,
						duplicate,
					}
				: { seq, kind: 'hit', jobId: id, model, duplicate },
		)
		return doneViewOf(turn.env, id, attempt)
	}

	if (
		attempt?.state === 'failed' &&
		(attempt.failure.kind === 'rejected' || attempt.failure.kind === 'failed')
	) {
		turn.state.steps.push({
			seq,
			kind: 'failed',
			jobId: id,
			model,
			message: attempt.failure.message,
		})
		throw jobFailedError({
			model,
			jobId: id,
			attemptId: attempt.id,
			message: attempt.failure.message,
		})
	}

	const described = await describeModel(turn.env.providers, model)

	if (attempt && isRunningAttempt(attempt)) {
		turn.state.steps.push(
			taintedAtCall
				? {
						seq,
						kind: 'estimated',
						jobId: id,
						model,
						ledgerState: 'running',
						quote: null,
						unpricedReason: null,
						allowedUnpriced: true,
						dependsOnUpstream: false,
						duplicate,
					}
				: {
						seq,
						kind: 'running',
						jobId: id,
						model,
						state: attempt.state,
						duplicate,
					},
		)
		return makePlanJobWire(turn, described.model, input, seq, id)
	}

	// New job: validate params just as `repl` would before claiming.
	validateInput(described.model, input)
	call.check()

	const accounts = turn.env.providers.filter((each) =>
		model.startsWith(`${each.prefix}:`),
	)
	const endpoint = model.slice(model.indexOf(':') + 1)
	const { quote, unpricedReason, dependsOnUpstream } = await quoteNewJob(
		turn,
		accounts,
		endpoint,
		described,
		request,
		placeholderShas,
		call.signal,
	)

	const allowedUnpriced = turn.env.config.budget.allowUnpriced.includes(model)
	const visibleId = hasPlaceholder ? null : id

	turn.state.steps.push({
		seq,
		kind: taintedAtCall ? 'estimated' : 'known',
		jobId: visibleId,
		model,
		ledgerState: null,
		quote,
		unpricedReason,
		allowedUnpriced,
		dependsOnUpstream,
		duplicate,
	})

	return makePlanJobWire(turn, described.model, input, seq, visibleId)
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
			const req = turn.env.ledger.request(id)
			if (!req) throw jobNotFoundError(id)
			const attempt = turn.env.ledger.current(id)
			if (attempt?.state === 'done') return doneViewOf(turn.env, id, attempt)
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
				const described = await describeModel(turn.env.providers, req.model)
				return makePlanJobWire(turn, described.model, req.input, 0, id)
			}
			throw domainError('NOT_SENT', 'Nothing was sent for it.', {
				hint: 'Run the script that asks for it.',
			})
		}
		case 'job.pull': {
			const [idOrToken, dir] = args as [string, unknown]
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
			return doneViewOf(turn.env, idOrToken, attempt).assets
		}
		case 'file.pull': {
			const [ref, to] = args as [Record<string, string>, unknown]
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
				ref.$file ?? (await turn.files.hashOf(ref.$from!, call.signal))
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
			}
		}
		default:
			throw new ReplError('UNKNOWN_OPERATION', `Unknown operation ${op}.`)
	}
}

export function createPlanHost(
	cwd: string,
	state: PlanState,
): ReplHost<PlanTurn> {
	return {
		async context() {
			const env = await openPlanEnv(cwd)
			state.env = env
			const fileStore: FileStoreView = {
				ledger: env.ledger,
				files: env.files,
			}
			return {
				env,
				files: new ScriptFiles(fileStore, { readOnly: true }),
				state,
				seq: 0,
				placeholderSeq: 0,
				tainted: false,
				asked: new Set(),
				placeholderSha: new Map(),
				placeholderInfo: new Map(),
				planJobs: new Map(),
			}
		},
		mask,
		lint(input) {
			lintScript(input.ast)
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
					const [step, model, jobId, field] = args as [
						number,
						string,
						string | null,
						string,
					]
					state.stopped ??= { step, model, jobId, field }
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

function formatUsd(nanoUsd: number): string {
	if (nanoUsd === 0) return '$0'
	const usd = nanoUsd / 1e9
	if (usd >= 0.01) {
		const fixed = usd.toFixed(6).replace(/0+$/u, '')
		const dot = fixed.indexOf('.')
		const decimals = dot === -1 ? 0 : fixed.length - dot - 1
		return `$${decimals < 2 ? usd.toFixed(2) : fixed}`
	}
	return `$${usd.toFixed(6).replace(/0+$/u, '')}`
}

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
			if (step.quote) {
				const notes = [
					step.quote.bound,
					...(step.dependsOnUpstream ? ['depends on upstream'] : []),
				]
				return `${formatUsd(step.quote.nanoUsd)} (${notes.join(', ')})`
			}
			const why = step.unpricedReason ?? 'no price'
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

export function formatPlanReport(state: PlanState): string {
	const steps = [...state.steps].sort((a, b) => a.seq - b.seq)
	const lines: string[] = []

	if (steps.length === 0) {
		lines.push('No generations.')
	} else {
		const rows = steps.map((step) => ({
			id: step.jobId ?? '(pending)',
			model: step.model,
			status: step.kind,
			detail: detailOf(step),
		}))
		const idWidth = Math.max(...rows.map((r) => r.id.length))
		const modelWidth = Math.max(...rows.map((r) => r.model.length))
		const statusWidth = Math.max(...rows.map((r) => r.status.length))
		for (const row of rows) {
			lines.push(
				`${row.id.padEnd(idWidth)}  ${row.model.padEnd(modelWidth)}  ${row.status.padEnd(statusWidth)}  ${row.detail}`,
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

	for (const step of newSteps) {
		if (step.kind === 'known') knownCount += 1
		else estimatedCount += 1
		if (step.quote) totalNano += step.quote.nanoUsd
		else {
			unpricedCount += 1
			if (!step.allowedUnpriced) blockedModels.add(step.model)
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
			totalNano <= perRunNano
				? `fits perRunUsd (${formatUsd(totalNano)} / ${formatUsd(perRunNano)})`
				: `EXCEEDS perRunUsd (${formatUsd(totalNano)} > ${formatUsd(perRunNano)})`
		const dayPart =
			spentTodayNano + totalNano <= perDayNano
				? `fits perDayUsd (${formatUsd(totalNano)} / ${formatUsd(dayLeftNano)} left of ${formatUsd(perDayNano)})`
				: `EXCEEDS perDayUsd (${formatUsd(totalNano)} > ${formatUsd(dayLeftNano)} left of ${formatUsd(perDayNano)}; ${formatUsd(spentTodayNano)} spent today)`
		lines.push(`Budget: ${runPart}, ${dayPart}`)
	}

	if (blockedModels.size > 0) {
		lines.push(
			`Unpriced: blocked for ${[...blockedModels].join(', ')} (add to budget.allowUnpriced in pica.config.ts to run)`,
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
