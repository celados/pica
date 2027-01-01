import type { CatalogModel } from '@celados/pica-core/catalog'
import type { RateCard } from '@celados/pica-core/pricing'
import type {
	Balance,
	OutputFile,
	Polled,
	Prepared,
	PreparedRequest,
	Provider,
	ProviderRequest,
	SubmitTurn,
} from '@celados/pica-core/provider'

import {
	deriveMedia,
	extractExamples,
	extractFields,
} from '@celados/pica-core/catalog'
import { isRecord } from '@celados/pica-core/pointer'
import { costNanoUsd, quoteOf } from '@celados/pica-core/pricing'
import { normalizeTask } from '@celados/pica-core/types'

import type {
	ExtensionFileFacts,
	ExtensionPrice,
	PriceBound,
} from '../docs/extension.d.ts'
import type {
	Vendor,
	VendorAccount,
	VendorCheckEntry,
} from '../vendors/vendor.ts'
import type { McpTransportOverrides } from './mcp.ts'
import type {
	ExtensionAccountData,
	ExtensionModelDef,
	ValidatedExtensionDef,
} from './shared.ts'

import { catalogEntries, validExample } from './catalog.ts'
import { ExtensionAuthorError } from './errors.ts'
import {
	balanceHttpRaw,
	checkHttpAccount,
	pollHttpRaw,
	readHttp,
	recoverHttp,
	resolveSettings,
	submitHttp,
} from './http.ts'
import {
	balanceMcpRaw,
	checkMcpAccount,
	pollMcpRaw,
	recoverMcp,
	submitMcp,
} from './mcp.ts'
import { isOutputMark } from './output.ts'
import {
	checkModelSchema,
	collectOutputUriPaths,
	formatSelfCheckFailure,
	runExtensionSelfCheck,
} from './self-check.ts'
import {
	abortIfNeeded,
	isNonNegativeFinite,
	messageOf,
	sanitize,
	SECRET_TIMEOUT_MS,
} from './shared.ts'

export const VALID_BOUNDS: readonly PriceBound[] = [
	'exact',
	'upper',
	'estimate',
]
const VALID_BOUND_SET: ReadonlySet<string> = new Set(VALID_BOUNDS)

/** Validates a raw return value of `model.price()`, returning an actionable error when invalid. */
function validatePriceResult(
	raw: unknown,
): { ok: true; price: ExtensionPrice } | { ok: false; reason: string } {
	if (raw === null || raw === undefined) {
		return { ok: false, reason: `returned ${String(raw)}` }
	}
	if (!isRecord(raw)) {
		return {
			ok: false,
			reason: `returned ${typeof raw} instead of { credits, bound } or { usd, bound }`,
		}
	}
	const hasCredits = 'credits' in raw && raw.credits !== undefined
	const hasUsd = 'usd' in raw && raw.usd !== undefined
	if (hasCredits && hasUsd) {
		return {
			ok: false,
			reason:
				'returned both "credits" and "usd"; return only one unit ({ credits, bound } or { usd, bound })',
		}
	}
	if (!hasCredits && !hasUsd) {
		const keys = Object.keys(raw)
		return {
			ok: false,
			reason: `returned invalid unit (keys: ${keys.join(', ') || 'none'}). Return { credits: <non-negative number>, bound } or { usd: <non-negative number>, bound }`,
		}
	}
	if (typeof raw.bound !== 'string' || !VALID_BOUND_SET.has(raw.bound)) {
		return {
			ok: false,
			reason: `bound was ${JSON.stringify(raw.bound)}; expected 'exact' | 'upper' | 'estimate'`,
		}
	}
	const bound = raw.bound as PriceBound
	const unit = hasCredits ? 'credits' : 'usd'
	const amount = raw[unit]
	if (!isNonNegativeFinite(amount)) {
		return {
			ok: false,
			reason: `${unit} must be a non-negative finite number (got ${JSON.stringify(amount)})`,
		}
	}
	return {
		ok: true,
		price: hasCredits ? { credits: amount, bound } : { usd: amount, bound },
	}
}

export function setAtPath(
	target: Record<string, unknown>,
	path: string,
	value: unknown,
): void {
	const parts = path.split('.')
	let cursor: Record<string, unknown> = target
	for (let i = 0; i < parts.length - 1; i += 1) {
		const rawSeg = parts[i]!
		const isArray = rawSeg.endsWith('[]')
		const key = isArray ? rawSeg.slice(0, -2) : rawSeg
		if (isArray) {
			const existing = Array.isArray(cursor[key]) ? cursor[key] : [{}]
			if (!isRecord(existing[0])) existing[0] = {}
			cursor[key] = existing
			cursor = existing[0] as Record<string, unknown>
		} else {
			if (!isRecord(cursor[key])) cursor[key] = {}
			cursor = cursor[key] as Record<string, unknown>
		}
	}
	const last = parts[parts.length - 1]!
	if (last.endsWith('[]')) cursor[last.slice(0, -2)] = [value]
	else cursor[last] = value
}

function syntheticFileInputsForModel(
	model: ExtensionModelDef,
	baseInput: Record<string, unknown>,
): {
	input: Record<string, unknown>
	files: Record<string, ExtensionFileFacts>
} {
	const fileFields = extractFields(model.input, 'params').filter(
		(f) => f.isFile,
	)
	const cloned = structuredClone(baseInput)
	const files: Record<string, ExtensionFileFacts> = {}
	for (let i = 0; i < fileFields.length; i += 1) {
		const field = fileFields[i]!
		const sha256 = String(i + 1).padStart(64, 'a')
		setAtPath(cloned, field.path, { $file: sha256 })
		files[sha256] = {
			sha256,
			mediaType: field.path.toLowerCase().includes('video')
				? 'video/mp4'
				: field.path.toLowerCase().includes('audio')
					? 'audio/mpeg'
					: 'image/png',
			bytes: 16_384,
			width: 1024,
			height: 1024,
			durationSec: 5,
		}
	}
	return { input: cloned, files }
}

/**
 * Evaluates `model.price()` on `input`. When the model declares file inputs and
 * `price()` throws or returns null only because `files` is empty, retries once
 * with synthetic `FileFacts` so `quotable` stays `1` while default USD stays null.
 */
export function evalModelPriceWithFileFallback(
	model: ExtensionModelDef,
	input: Record<string, unknown>,
):
	| { kind: 'ok'; price: ExtensionPrice }
	| { kind: 'needs_file'; price: ExtensionPrice }
	| { kind: 'unpriced'; reason: string }
	| { kind: 'none' } {
	if (!model.price) return { kind: 'none' }
	const hasFiles = extractFields(model.input, 'params').some((f) => f.isFile)
	const retryWithFiles = () => {
		if (!hasFiles) return null
		try {
			const checked = validatePriceResult(
				model.price!(syntheticFileInputsForModel(model, input)),
			)
			return checked.ok
				? { kind: 'needs_file' as const, price: checked.price }
				: null
		} catch {
			return null
		}
	}
	try {
		const raw = model.price({ input, files: {} })
		const checked = validatePriceResult(raw)
		if (checked.ok) return { kind: 'ok', price: checked.price }
		if (raw === null || raw === undefined) {
			const fallback = retryWithFiles()
			if (fallback) return fallback
		}
		return { kind: 'unpriced', reason: checked.reason }
	} catch (error) {
		const fallback = retryWithFiles()
		if (fallback) return fallback
		return { kind: 'unpriced', reason: `threw: ${messageOf(error)}` }
	}
}

function sourceUrlOf(def: ValidatedExtensionDef): string {
	return def.transport === 'http' ? def.baseUrl : def.mcp.url
}

function fileFactsOf(
	files: ProviderRequest['files'],
): Record<string, ExtensionFileFacts> {
	const result: Record<string, ExtensionFileFacts> = {}
	for (const [key, facts] of Object.entries(files)) {
		result[key] = {
			sha256: facts.sha256,
			mediaType: facts.contentType,
			bytes: facts.size,
			...(facts.width !== undefined ? { width: facts.width } : {}),
			...(facts.height !== undefined ? { height: facts.height } : {}),
			...(facts.durationSeconds !== undefined
				? { durationSec: facts.durationSeconds }
				: {}),
		}
	}
	return result
}

async function buildPreparedPrice(args: {
	def: ValidatedExtensionDef
	model: ExtensionModelDef | undefined
	account: ExtensionAccountData
	request: ProviderRequest
	signal: AbortSignal
}): Promise<Prepared['price']> {
	const { def, model, account, request, signal } = args
	let raw: unknown
	if (def.transport === 'http' && def.quote) {
		const quote = def.quote
		raw = await readHttp({
			def,
			account,
			signal,
			where: 'quote()',
			read: (ctx) =>
				quote(
					structuredClone({
						model: request.model,
						input: request.input,
						files: fileFactsOf(request.files),
						listPrice: request.listPrice ?? null,
					}),
					ctx,
				),
		})
	} else {
		if (!model?.price) return null
		try {
			raw = model.price({
				input: request.input,
				files: fileFactsOf(request.files),
			})
		} catch {
			return null
		}
	}
	const validated = validatePriceResult(raw)
	if (!validated.ok) return null
	const { price } = validated
	const url = sourceUrlOf(def)

	if ('credits' in price) {
		if (account.usdPerCredit === undefined) return null
		const rateCard: RateCard = {
			version: `${def.prefix}:${request.model}:extension`,
			source: { provider: def.prefix, url, verifiedAt: 'extension' },
			baseUsd: 0,
			rates: [{ meter: 'credit', unitUsd: account.usdPerCredit }],
		}
		return {
			rateCard,
			quote: quoteOf(rateCard, {
				usage: [{ meter: 'credit', quantity: price.credits }],
				bound: price.bound,
			}),
		}
	}

	const rateCard: RateCard = {
		version: `${def.prefix}:${request.model}:extension`,
		source: { provider: def.prefix, url, verifiedAt: 'extension' },
		baseUsd: 0,
		rates: [{ meter: 'request', unitUsd: price.usd }],
	}
	return {
		rateCard,
		quote: quoteOf(rateCard, {
			usage: [{ meter: 'request', quantity: 1 }],
			bound: price.bound,
		}),
	}
}

function foldOutputs(value: unknown, files: OutputFile[]): unknown {
	if (isOutputMark(value)) {
		const index = files.length
		files.push({
			url: value.url,
			...(value.contentType ? { contentType: value.contentType } : {}),
			...(value.extra ? { extra: value.extra } : {}),
		})
		return { $output: index }
	}
	if (Array.isArray(value)) {
		return value.map((item) => foldOutputs(item, files))
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {}
		for (const [key, child] of Object.entries(value)) {
			out[key] = foldOutputs(child, files)
		}
		return out
	}
	return value
}

function parsePrepared(prepared: PreparedRequest): {
	model: string
	input: Record<string, unknown>
} {
	if (typeof prepared.model !== 'string' || !isRecord(prepared.input)) {
		throw new Error('Invalid prepared extension request.')
	}
	return { model: prepared.model, input: prepared.input }
}

function isDefaultCallExample(
	inputSchema: Record<string, unknown>,
	example: Record<string, unknown> | undefined,
): example is Record<string, unknown> {
	if (!example) return false
	const required = Array.isArray(inputSchema.required)
		? inputSchema.required.filter((k): k is string => typeof k === 'string')
		: []
	const requiredSet = new Set(required)
	const exampleKeys = Object.entries(example)
		.filter(([, value]) => value !== undefined)
		.map(([key]) => key)
	if (exampleKeys.length !== requiredSet.size) return false
	return exampleKeys.every((key) => requiredSet.has(key))
}

function buildCatalogModel(
	prefix: string,
	model: ExtensionModelDef,
	canQuote: boolean,
): CatalogModel {
	const task = normalizeTask(model.task)
	const fields = [
		...extractFields(model.input, 'params'),
		...(model.output ? extractFields(model.output, 'response') : []),
	]
	const examples = extractExamples(
		model.input,
		model.example ? [model.example] : [],
	)
	const { takes, makes } = deriveMedia({ task, category: null, fields })
	const evaluated = model.example
		? evalModelPriceWithFileFallback(model, model.example)
		: { kind: 'none' as const }
	const isDefault = isDefaultCallExample(model.input, model.example)
	const defaultCredits =
		isDefault && evaluated.kind === 'ok' && 'credits' in evaluated.price
			? evaluated.price.credits
			: null
	const quotable =
		typeof model.price === 'function' &&
		(model.example === undefined ||
			evaluated.kind === 'ok' ||
			evaluated.kind === 'needs_file')
	return {
		id: `${prefix}:${model.id}`,
		provider: prefix,
		name: model.name,
		description: model.description,
		task,
		category: null,
		takes,
		makes,
		unitPrice: model.unitPrice ?? null,
		unit: model.unit ?? null,
		defaultCredits,
		quotable: canQuote || quotable,
		popularityRank: null,
		releasedAt: null,
		updatedAt: null,
		tags: [],
		family: null,
		kind: 'inference',
		license: null,
		fields,
		examples,
		inputSchema: model.input,
		outputSchema: model.output ?? null,
	}
}

function parsePollResult(args: {
	prefix: string
	raw: unknown
	wire: Record<string, unknown>
	secrets: readonly string[]
}): Polled {
	const { prefix, raw, wire, secrets } = args
	if (!isRecord(raw) || typeof raw.kind !== 'string') {
		return {
			kind: 'no_answer',
			reason: `Extension "${prefix}" poll() returned an unrecognised value.`,
		}
	}
	switch (raw.kind) {
		case 'waiting':
			return { kind: 'waiting' }
		case 'no_answer':
			return {
				kind: 'no_answer',
				reason:
					typeof raw.message === 'string' && raw.message.trim().length > 0
						? sanitize(raw.message, secrets)
						: `Extension "${prefix}" poll() returned no_answer.`,
			}
		case 'failed':
			if (typeof raw.message !== 'string') {
				return {
					kind: 'no_answer',
					reason: `Extension "${prefix}" poll() failed result must include a message string.`,
				}
			}
			return { kind: 'failed', message: sanitize(raw.message, secrets) }
		case 'done': {
			const files: OutputFile[] = []
			const data = foldOutputs(raw.data, files)
			const hasCredits =
				raw.credits !== undefined &&
				raw.credits !== null &&
				isNonNegativeFinite(raw.credits)
			const hasUsd =
				raw.usd !== undefined &&
				raw.usd !== null &&
				isNonNegativeFinite(raw.usd)
			const frozenRate =
				typeof wire.usdPerCredit === 'number' &&
				isNonNegativeFinite(wire.usdPerCredit)
					? wire.usdPerCredit
					: undefined
			const costNanoUsd = hasUsd
				? Math.round((raw.usd as number) * 1e9)
				: hasCredits && frozenRate !== undefined
					? Math.round((raw.credits as number) * frozenRate * 1e9)
					: undefined
			return {
				kind: 'done',
				data,
				files,
				...(hasCredits
					? { providerUsage: { credits: raw.credits as number } }
					: {}),
				...(costNanoUsd !== undefined ? { costNanoUsd } : {}),
			}
		}
		default:
			// Unrecognised status is always no_answer, never failed.
			return {
				kind: 'no_answer',
				reason: `Extension "${prefix}" poll() returned unknown state "${raw.kind}".`,
			}
	}
}

function parseBalanceResult(prefix: string, raw: unknown): Balance {
	if (!isRecord(raw)) {
		return {
			kind: 'no_answer',
			reason: `Extension "${prefix}" balance() returned an invalid value.`,
		}
	}
	const usd =
		raw.usd === undefined || raw.usd === null
			? null
			: isNonNegativeFinite(raw.usd)
				? raw.usd
				: null
	const credits =
		raw.credits === undefined || raw.credits === null
			? null
			: isNonNegativeFinite(raw.credits)
				? raw.credits
				: null
	const plan = typeof raw.plan === 'string' ? raw.plan : null
	return { kind: 'ok', usd, credits, plan }
}

function extensionCatalog(
	def: ValidatedExtensionDef,
	asAccount: (account: VendorAccount) => ExtensionAccountData,
): Vendor['catalog'] {
	if (def.transport !== 'http' || !def.catalog) return undefined
	const source = def.catalog
	const quotable = Boolean(def.quote)
	const common = {
		baseUrl: def.baseUrl,
		label: def.label,
		quotable,
		parse: (raw: unknown, report?: (message: string) => void) =>
			catalogEntries({
				label: def.label,
				raw,
				prefix: def.prefix,
				report,
				build: (model) => buildCatalogModel(def.prefix, model, quotable),
			}),
	}
	if ('file' in source) return { kind: 'file', ...source, ...common }
	if ('url' in source) return { kind: 'url', ...source, ...common }
	return {
		kind: 'collect',
		entries: (raw, report) =>
			catalogEntries({
				label: def.label,
				raw,
				report,
				prefix: def.prefix,
				build: (entry) => entry,
			}),
		...common,
		key: source.key,
		ttlMs: source.ttlMs,
		collect: (raw, signal) =>
			readHttp({
				def,
				account: asAccount(raw),
				signal,
				where: 'catalog.collect()',
				read: source.collect,
			}),
	}
}

function createExtensionProvider(
	def: ValidatedExtensionDef,
	account: ExtensionAccountData,
	modelById: ReadonlyMap<string, ExtensionModelDef>,
	checkBeforeSend: (
		id: string,
		catalogUris?: readonly string[],
	) => Promise<void>,
	mcpOverrides?: McpTransportOverrides,
): Provider {
	const id = `${def.prefix}:${account.account}`

	const hasRecovery =
		def.label !== undefined &&
		(def.find !== undefined || def.lookup !== undefined)
	const recover: Provider['recover'] = hasRecovery
		? {
				kind: 'lookup',
				async lookup(wire, sentAt, signal) {
					return def.transport === 'http'
						? await recoverHttp({ def, account, wire, sentAt, signal })
						: await recoverMcp({
								def,
								account,
								wire,
								sentAt,
								signal,
								overrides: mcpOverrides,
							})
				},
			}
		: { kind: 'none' }

	return {
		id,
		prefix: def.prefix,
		recover,
		async prepare(request, signal) {
			const model = modelById.get(request.model)
			let catalogUris: string[] | undefined
			if (def.transport === 'http' && def.catalog) {
				if (!request.inputSchema)
					throw new ExtensionAuthorError(
						`Missing catalog schema for ${def.prefix}:${request.model}.`,
					)
				const errors = checkModelSchema(
					{ id: request.model, input: request.inputSchema },
					def.label,
				)
				if (errors.length > 0) throw new ExtensionAuthorError(errors.join(' '))
				catalogUris = [
					...collectOutputUriPaths([{ output: request.outputSchema }]),
				]
			} else if (!model) {
				throw new Error(`Unknown ${def.prefix} model "${request.model}".`)
			}
			const price = await buildPreparedPrice({
				def,
				model,
				account,
				request,
				signal,
			})
			return {
				request: {
					model: request.model,
					input: request.input,
					...(catalogUris ? { catalogUris } : {}),
				},
				price,
			}
		},
		measure(price, _request, outcome) {
			const reportedCredits = outcome.providerUsage?.credits
			if (
				reportedCredits !== undefined &&
				isNonNegativeFinite(reportedCredits) &&
				price.rateCard.rates.some((r) => r.meter === 'credit')
			) {
				return costNanoUsd(price.rateCard, [
					{ meter: 'credit', quantity: reportedCredits },
				])
			}
			return price.quote.nanoUsd
		},
		async submit(prepared, turn: SubmitTurn) {
			abortIfNeeded(turn.signal)
			const { model, input } = parsePrepared(prepared)
			const uris = prepared.catalogUris
			const ensureSelfChecked = () =>
				checkBeforeSend(
					model,
					def.transport === 'http' && def.catalog
						? Array.isArray(uris)
							? uris.filter((uri): uri is string => typeof uri === 'string')
							: []
						: undefined,
				)

			// Caller must never set the attempt label field.
			if (
				def.label !== undefined &&
				Object.hasOwn(input, def.label) &&
				input[def.label] !== undefined
			) {
				return {
					kind: 'rejected',
					message: `Parameter "${def.label}" is reserved by ${def.prefix} for attempt tracking and cannot be set.`,
				}
			}

			if (def.transport === 'http') {
				return await submitHttp({
					def,
					account,
					model,
					input,
					turn,
					ensureSelfChecked,
				})
			}

			const modelDef = modelById.get(model)
			if (!modelDef?.tool) {
				throw new Error(`Unknown ${def.prefix} model "${model}".`)
			}
			return await submitMcp({
				def,
				account,
				modelDef,
				input,
				turn,
				ensureSelfChecked,
				overrides: mcpOverrides,
			})
		},
		async poll(wire, ticket, signal): Promise<Polled> {
			if (signal.aborted) {
				return { kind: 'no_answer', reason: 'aborted' }
			}
			if (def.transport === 'http') {
				const res = await pollHttpRaw({
					def,
					account,
					wire,
					ticketId: ticket.id,
					signal,
				})
				if (!res.ok) return { kind: 'no_answer', reason: res.reason }
				return parsePollResult({
					prefix: def.prefix,
					raw: res.raw,
					wire,
					secrets: res.secrets,
				})
			}
			const res = await pollMcpRaw({
				def,
				account,
				wire,
				ticketId: ticket.id,
				signal,
				overrides: mcpOverrides,
			})
			if (!res.ok) return { kind: 'no_answer', reason: res.reason }
			return parsePollResult({
				prefix: def.prefix,
				raw: res.raw,
				wire,
				secrets: [],
			})
		},
		async balance(signal): Promise<Balance> {
			if (signal.aborted) {
				return { kind: 'no_answer', reason: 'aborted' }
			}
			const res =
				def.transport === 'http'
					? await balanceHttpRaw({ def, account, signal })
					: await balanceMcpRaw({
							def,
							account,
							signal,
							overrides: mcpOverrides,
						})
			if (res.kind === 'none') {
				return { kind: 'ok', usd: null, credits: null, plan: null }
			}
			if (res.kind === 'account') return res
			if (res.kind === 'no_answer') return res
			return parseBalanceResult(def.prefix, res.raw)
		},
	}
}

export function createExtensionVendor(
	def: ValidatedExtensionDef,
	asAccount: (account: VendorAccount) => ExtensionAccountData,
	mcpOverrides?: McpTransportOverrides,
): Vendor {
	const modelById = new Map(
		def.models.map((model) => [
			model.id,
			model.example && !validExample(model.input, model.example)
				? { ...model, example: undefined }
				: model,
		]),
	)
	const canQuote = def.transport === 'http' && Boolean(def.quote)
	const catalogModels = Array.from(modelById.values(), (m) =>
		buildCatalogModel(def.prefix, m, canQuote),
	)
	const catalog = extensionCatalog(def, asAccount)
	const secretKeys = Object.entries(def.settings)
		.filter(([, kind]) => kind === 'secret')
		.map(([key]) => key)

	const checked = new Set<string>()
	const ensureSelfChecked = async (
		id: string,
		catalogUris?: readonly string[],
	): Promise<void> => {
		const key = catalog ? JSON.stringify(catalogUris) : id
		if (checked.has(key)) return
		const model = modelById.get(id)
		const report = await runExtensionSelfCheck(
			{
				...def,
				models: model ? [model] : [],
			},
			catalogUris,
		)
		if (!report.ok) {
			throw new ExtensionAuthorError(formatSelfCheckFailure(def.prefix, report))
		}
		checked.add(key)
	}

	const makeProvider = (raw: VendorAccount) =>
		createExtensionProvider(
			def,
			asAccount(raw),
			modelById,
			ensureSelfChecked,
			mcpOverrides,
		)

	const offlineCredentials: Vendor['offlineCredentials'] =
		def.transport === 'http' && secretKeys.length > 0
			? {
					kind: 'check',
					async confirm(accounts) {
						const reasons: string[] = []
						for (const raw of accounts) {
							if (raw.kind !== def.prefix) continue
							const account = asAccount(raw)
							try {
								await resolveSettings(
									def,
									account,
									AbortSignal.timeout(SECRET_TIMEOUT_MS),
								)
								return { ok: true }
							} catch (error) {
								reasons.push(messageOf(error))
							}
						}
						return {
							ok: false,
							message:
								reasons.join(' ') ||
								`No account is configured for ${def.prefix}.`,
							hint: `Set ${secretKeys.join(', ')} for ${def.prefix} in pica.config.ts (env:, file: or latch://).`,
						}
					},
				}
			: { kind: 'none' }

	return {
		prefix: def.prefix,
		models: catalogModels,
		...(catalog ? { catalog } : {}),
		provider: makeProvider,
		async check(raw, signal): Promise<VendorCheckEntry> {
			const account = asAccount(raw)
			if (def.transport === 'mcp') {
				return await checkMcpAccount({
					def,
					account,
					signal,
					overrides: mcpOverrides,
				})
			}
			return await checkHttpAccount({
				def,
				account,
				secretKeys,
				signal,
				readBalance: (s) => makeProvider(account).balance(s),
			})
		},
		offlineCredentials,
		async explainUnpriced(context) {
			if (canQuote)
				return {
					reason: context.accounts.some(
						(a) => asAccount(a).usdPerCredit !== undefined,
					)
						? 'provider could not price this request'
						: 'provider could not price this request. For credit-based quotes, set usdPerCredit in pica.config.ts',
				}
			const model = modelById.get(context.model)
			if (!model?.price) {
				return {
					reason: `${def.name} model "${context.model}" has no price function`,
				}
			}
			const hasCreditRate = context.accounts.some(
				(each) => asAccount(each).usdPerCredit !== undefined,
			)
			if (!hasCreditRate) {
				return {
					reason: `set usdPerCredit on ${def.prefix} in pica.config.ts to price credit-based models`,
				}
			}
			return { reason: 'provider could not price this request' }
		},
		usdPerCredit(raw) {
			return asAccount(raw).usdPerCredit ?? null
		},
		isModelId(bareId) {
			return modelById.has(bareId) || /^[a-z0-9][a-z0-9._/-]*$/iu.test(bareId)
		},
		defaultCallUsd(model, usdPerCredit) {
			const bareId = model.id.startsWith(`${def.prefix}:`)
				? model.id.slice(def.prefix.length + 1)
				: model.id
			const found = modelById.get(bareId)
			if (!found || !isDefaultCallExample(found.input, found.example)) {
				return null
			}
			const evaluated = evalModelPriceWithFileFallback(found, found.example)
			if (evaluated.kind !== 'ok') return null
			if ('usd' in evaluated.price)
				return Number(evaluated.price.usd.toFixed(6))
			return usdPerCredit !== null
				? Number((evaluated.price.credits * usdPerCredit).toFixed(6))
				: null
		},
		selfCheck: () => runExtensionSelfCheck(def),
	}
}
