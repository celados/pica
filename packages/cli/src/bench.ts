import type { CatalogModel } from '@celados/pica-core/catalog'
import type { JobRequest } from '@celados/pica-core/identity'
import type { FileFacts, Provider } from '@celados/pica-core/provider'
import type { Storage } from '@celados/pica-core/storage'
import type { Model } from '@celados/pica-core/types'

import { domainError } from '@celados/argc'
import { filesOf, isFileRef, replaceValues } from '@celados/pica-core/file'
import { validateSchema } from '@celados/pica-core/schema'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import type { CatalogModelRecord } from './catalog/db.ts'
import type { PicaConfig } from './config/define.ts'
import type { Attempt } from './ledger/ledger.ts'
import type { Outcome, Stop } from './run/executor.ts'
import type { Vendor, VendorAccount } from './vendors/vendor.ts'

import {
	catalogDbPath,
	checkCatalogForMissing,
	ensureCatalogDb,
	maybeSpawnBackgroundRefresh,
} from './catalog/cache.ts'
import { lookupCatalogModel } from './catalog/db.ts'
import { ConfigError } from './config/define.ts'
import { loadConfig } from './config/load.ts'
import { LocalFiles } from './files/local.ts'
import { R2Storage } from './files/r2.ts'
import { Ledger } from './ledger/ledger.ts'
import { cacheDir, dataDir } from './paths.ts'
import { Run } from './run/executor.ts'
import { machine } from './run/machine.ts'
import { mask, readSecret } from './secrets.ts'
import { modelNotFound, specCommand } from './similar.ts'
import { requireVendor, vendorOf } from './vendors/vendor.ts'

/** How long one command waits for results, below the two minutes agents allow. */
const WAIT_MS = 85_000

const waitMs = () => {
	const seconds = Number(process.env.PICA_WAIT_SECONDS)
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : WAIT_MS
}

/** One command in all: the wait, then the time a request already sent gets to answer. */
export const turnMs = () => waitMs() + 30_000

export const nano = (usd: number) => Math.round(usd * 1e9)

export const startOfToday = () => new Date().setHours(0, 0, 0, 0)

/** In the order of the config: the first account of a vendor is asked first. */
export const providersOf = (
	config: { readonly providers: readonly VendorAccount[] },
	vendors: readonly Vendor[],
): Provider[] =>
	config.providers.map((account) =>
		requireVendor(vendors, account.kind).provider(account),
	)

/** Builds the configured remote storage (second copy), or null when none is set. */
function storageOf(config: PicaConfig): R2Storage | null {
	const { storage } = config
	if (!storage) return null
	switch (storage.kind) {
		case 'r2':
			return new R2Storage({
				accountId: storage.accountId,
				bucket: storage.bucket,
				prefix: storage.prefix,
				credentials: async () => {
					const signal = AbortSignal.timeout(30_000)
					const [accessKeyId, secretAccessKey] = await Promise.all([
						readSecret(storage.accessKeyId, signal),
						readSecret(storage.secretAccessKey, signal),
					])
					return { accessKeyId, secretAccessKey }
				},
			})
		default: {
			const _exhaustive: never = storage.kind
			return _exhaustive
		}
	}
}

/** Said before a job is recorded: when a vendor can confirm keys offline, do so first. */
export async function requireCredentials(
	accounts: readonly VendorAccount[],
	prefix: string,
	vendors: readonly Vendor[],
): Promise<void> {
	const vendor = vendorOf(vendors, prefix)
	if (!vendor || vendor.offlineCredentials.kind === 'none') return
	const own = accounts.filter((each) => each.kind === prefix)
	const check = await vendor.offlineCredentials.confirm(own)
	if (!check.ok) {
		throw domainError('KEY_MISSING', check.message, { hint: check.hint })
	}
}

/** The config, or what is wrong with it said as a command's own failure. */
export async function readConfig(cwd: string) {
	try {
		return await loadConfig(cwd)
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error
		throw domainError('INVALID_CONFIG', mask(error.message), {
			hint: 'Fix that file; its types: pica @doc.peek config.d.ts',
		})
	}
}

/** Everything one command works with: the machine's ledger and files, the project's config. */
export type Bench = {
	ledger: Ledger
	files: LocalFiles
	storage: Storage | null
	outDir: string
	/** The project's `pica.config.ts` path, or null when none applies. */
	projectConfig: string | null
	/** Effective budget limits and allowUnpriced list in force for this run. */
	budget: PicaConfig['budget']
	/** One run of a command: it stops waiting after `waitMs`. */
	run(options?: { runId?: string; onAttempt?: (attempt: Attempt) => void }): Run
	/** Refuses what the model would, before anything is recorded or paid. */
	validate(request: JobRequest, signal: AbortSignal): Promise<void>
}

export function openLedger(): Ledger {
	mkdirSync(dataDir(), { recursive: true })
	return new Ledger(join(dataDir(), 'ledger.db'))
}

export const openFiles = () => new LocalFiles(join(dataDir(), 'files'))

export const listPriceOf = (
	record: CatalogModelRecord,
): { unitPrice: number; unit: string } | null =>
	record.unitPrice !== null && record.unit !== null
		? { unitPrice: record.unitPrice, unit: record.unit }
		: null

function vendorModelRecord(
	vendors: readonly Vendor[],
	id: string,
): CatalogModelRecord | null {
	const colon = id.indexOf(':')
	if (colon <= 0) return null
	const vendor = vendorOf(vendors, id.slice(0, colon))
	const own: CatalogModel | undefined = vendor?.models.find(
		(each) => each.id === id,
	)
	if (!own?.inputSchema) return null
	return {
		model: {
			id: own.id,
			description: own.description,
			task: own.task,
			status: 'active',
			inputSchema: own.inputSchema,
			...(own.outputSchema ? { outputSchema: own.outputSchema } : {}),
		},
		category: own.category,
		unitPrice: own.unitPrice,
		unit: own.unit,
		defaultCredits: own.defaultCredits,
		generatedAt: null,
	}
}

export async function openBench(cwd: string): Promise<Bench> {
	const { config, vendors, root, projectConfig } = await loadConfig(cwd)
	const ledger = openLedger()
	const files = openFiles()
	const storage = storageOf(config)
	const providers = providersOf(config, vendors)
	const schemaCache = new Map<string, CatalogModelRecord>()
	const catalogSchema = (id: string) => {
		let record = schemaCache.get(id) ?? null
		if (!record) {
			record = vendorModelRecord(vendors, id)
			if (!record) {
				const dbPath = catalogDbPath(cacheDir())
				if (dbPath === null) return null
				record = lookupCatalogModel(dbPath, id)
			}
			if (!record) return null
			schemaCache.set(id, record)
		}
		const listPrice = listPriceOf(record)
		return {
			inputSchema: record.model.inputSchema,
			outputSchema: record.model.outputSchema,
			category: record.category,
			...(listPrice ? { listPrice } : {}),
		}
	}
	return {
		ledger,
		files,
		storage,
		outDir: resolve(root, config.outDir),
		projectConfig,
		budget: config.budget,
		run: (options) =>
			new Run({
				ledger,
				files,
				...(storage ? { storage } : {}),
				providers,
				machine,
				runId: options?.runId ?? `run_${randomUUID()}`,
				budget: {
					perRunNanoUsd: nano(config.budget.perRunUsd),
					perDayNanoUsd: nano(config.budget.perDayUsd),
					dayStart: startOfToday(),
				},
				allowUnpriced: new Set(config.budget.allowUnpriced),
				deadline: Date.now() + waitMs(),
				catalogSchema,
				...(options?.onAttempt ? { onAttempt: options.onAttempt } : {}),
			}),
		validate: async (request) => {
			const record = await describeModel(providers, request.model, vendors)
			schemaCache.set(request.model, record)
			validateInput(record.model, request.input)
			await requireCredentials(
				config.providers,
				request.model.split(':')[0]!,
				vendors,
			)
		},
	}
}

/** Asks the accounts of one vendor in order until one can answer. */
export async function askInOrder<T>(
	accounts: readonly Provider[],
	ask: (provider: Provider) => Promise<T>,
): Promise<T> {
	const reasons = new Set<string>()
	for (const account of accounts)
		try {
			return await ask(account)
		} catch (error) {
			reasons.add(error instanceof Error ? error.message : String(error))
		}
	throw domainError('PROVIDER_UNREACHABLE', [...reasons].join(' '), {
		hint: 'Nothing was sent. Run the same again, or let a person check the account.',
	})
}

/**
 * Resolves a model's schema and metadata from the local catalog. A model absent
 * from the catalog cannot be generated (without a schema nothing guards a paid
 * request): checks `latest.json` at most once a minute before failing with
 * `MODEL_NOT_FOUND`, local suggestions, and the catalog's age.
 */
export async function describeModel(
	providers: readonly Provider[],
	id: string,
	vendors: readonly Vendor[],
): Promise<CatalogModelRecord> {
	const accounts = providers.filter((each) => id.startsWith(`${each.prefix}:`))
	if (accounts.length === 0)
		throw domainError('PROVIDER_MISSING', `No provider serves ${id}.`, {
			hint: `A model id starts with its provider: ${[...new Set(providers.map((each) => `${each.prefix}:…`))].join(', ')}. Add others in pica.config.ts (config.d.ts).`,
		})

	const own = vendorModelRecord(vendors, id)
	if (own) return own

	const ensured = await ensureCatalogDb({ vendors })
	let record = lookupCatalogModel(ensured.dbPath, id)
	if (!record) {
		const refreshed = await checkCatalogForMissing({
			cacheDir: ensured.cacheDir,
			vendors,
		})
		if (refreshed.updated) {
			record = lookupCatalogModel(refreshed.dbPath, id)
		}
	}
	if (record) {
		maybeSpawnBackgroundRefresh({ cacheDir: ensured.cacheDir })
		return record
	}

	throw modelNotFound(ensured, id, { vendors })
}

export function validateInput(
	model: Model,
	input: Record<string, unknown>,
	isFilePlaceholder?: (value: Record<string, unknown>) => boolean,
): void {
	// A file goes wherever the vendor takes an address, marked or not.
	const checked = replaceValues(input, (value) =>
		isFileRef(value) || isFilePlaceholder?.(value)
			? 'https://file.invalid/'
			: undefined,
	)
	const issues = validateSchema(model.inputSchema, checked, {
		rejectUnknown: true,
	})
	if (issues.length === 0) return
	throw domainError(
		'INVALID_PARAMS',
		`${model.id}: ${issues
			.slice(0, 5)
			.map((issue) => `${issue.path || 'params'} ${issue.message}`)
			.join('; ')}.`,
		{ hint: `Its parameters: ${specCommand(model.id)}` },
	)
}

/** What to do about a stop, as commands that can be run as they are. */
export function adviceOf(stop: Stop, next: string): string {
	switch (stop.code) {
		case 'PENDING':
			return `Already paid and still being made. Go on with it, as often as it takes: ${next}`
		case 'UNKNOWN_SUBMIT':
			return `Run the same again later, it keeps looking for the request: ${next}\nTo give up on it and allow paying again: pica job.retry --attempt ${stop.attemptId}`
		case 'CHECK_BY_HAND':
			return `Look at the newest generations of that account on the provider's site. Only when it is not there, allow paying again: pica job.retry --attempt ${stop.attemptId}`
		case 'ACCOUNT_REFUSED':
			return `A person must fix the provider account (key or balance). Then run the same again: ${next}`
		case 'BUDGET_EXCEEDED':
			return 'Raise budget.perRunUsd or budget.perDayUsd in pica.config.ts, if the user agrees. What is done stays done.'
		case 'PRICE_UNKNOWN':
			return 'Pick a model with a price, or, if the user agrees, list this one in budget.allowUnpriced in pica.config.ts.'
		case 'PROVIDER_MISSING':
			return 'Configure that account in pica.config.ts again: a job is only read back with the account that sent it.'
		case 'PROVIDER_UNREACHABLE':
			return `Nothing was sent. Run the same again: ${next}`
		case 'BYTES_LOST':
			return `To generate it again, and pay again: pica job.retry --attempt ${stop.attemptId}`
		case 'NOT_SENT':
			return 'Run the script that asks for it.'
		case 'EXTENSION_ERROR':
			return `Fix the extension function named above, then run the same again: ${next}`
		default: {
			const _exhaustive: never = stop.code
			return _exhaustive
		}
	}
}

export const usdOf = (nanoUsd: number | null) =>
	nanoUsd === null ? null : Number((nanoUsd / 1e9).toFixed(6))

export type StoredFile = FileFacts & { path: string }

/** A stored file's facts and where it is on disk. */
export function storedFile(bench: Bench, sha256: string): StoredFile {
	const facts = bench.ledger.file(sha256)
	const path = bench.files.pathOf(sha256)
	if (!facts || path === null)
		throw domainError('FILE_NOT_FOUND', `No file ${sha256} on this machine.`)
	return { ...facts, path }
}

/** A finished job as a script and a command see it: files with what is known of them. */
export function viewOf(bench: Bench, done: Outcome & { kind: 'done' }) {
	const fileOf = (sha256: string, extra?: unknown) => {
		const { sha256: $file, ...facts } = storedFile(bench, sha256)
		return { ...(extra as object | undefined), ...facts, $file }
	}
	const { result } = done
	return {
		id: done.jobId,
		result: replaceValues(result, (value) =>
			isFileRef(value)
				? fileOf(value.$file, (value as { extra?: unknown }).extra)
				: undefined,
		),
		assets: filesOf(result).map((sha256) => fileOf(sha256)),
		costUsd: usdOf(done.costNanoUsd),
	}
}
