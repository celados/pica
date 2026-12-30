import type { CatalogModel } from '@celados/pica-core/catalog'
import type { Bound, RateCard } from '@celados/pica-core/pricing'
import type {
	Balance,
	FileFacts,
	InputFile,
	OutputFile,
	Polled,
	Prepared,
	PreparedRequest,
	Provider,
	ProviderRequest,
	Submitted,
	SubmitTurn,
	Ticket,
	Wire,
} from '@celados/pica-core/provider'
import type { Task } from '@celados/pica-core/types'

import {
	deriveMedia,
	extractExamples,
	extractFields,
} from '@celados/pica-core/catalog'
import { filesOf, isFileRef, replaceValues } from '@celados/pica-core/file'
import { isRecord } from '@celados/pica-core/pointer'
import { costNanoUsd, quoteOf } from '@celados/pica-core/pricing'
import { normalizeTask } from '@celados/pica-core/types'

import type {
	Vendor,
	VendorAccount,
	VendorCheckEntry,
} from '../vendors/vendor.ts'

import { mask, placeOf, readSecret } from '../secrets.ts'
import {
	AddressMismatchError,
	ExtensionAuthorError,
	ExtensionNetworkError,
} from './errors.ts'
import { isOutputMark } from './output.ts'

/** A paid submit that has not answered by then is `unknown`, never retried. */
const SUBMIT_TIMEOUT_MS = 30_000
const READ_TIMEOUT_MS = 30_000
const UPLOAD_TIMEOUT_MS = 120_000
const SECRET_TIMEOUT_MS = 30_000

const UPLOAD_FILE_MARK = Symbol('pica.extension.uploadFile')

export type SettingKind = 'secret' | 'string' | 'number' | 'boolean'

type ExtensionPrice =
	| { credits: number; bound: Bound }
	| { usd: number; bound: Bound }

export type ExtensionModelDef = {
	readonly id: string
	readonly name: string
	readonly description: string
	readonly task: Task
	readonly input: Record<string, unknown>
	readonly output?: Record<string, unknown>
	readonly example?: Record<string, unknown>
	readonly price?: (args: {
		input: Record<string, unknown>
		files: Record<string, FileFacts>
	}) => ExtensionPrice | null | undefined
}

type ExtensionUploadFile = {
	readonly [UPLOAD_FILE_MARK]: true
	readonly sha256: string
	readonly contentType: string
	readonly size: number
	readonly name: string
	bytes(): Promise<Uint8Array>
	blob(): Promise<Blob>
}

type ExtensionHttp = {
	get(
		path: string,
		options?: {
			query?: Record<string, string | number | boolean | undefined>
			headers?: Record<string, string>
		},
	): Promise<unknown>
	postForm(
		path: string,
		fields: Record<string, unknown>,
		options?: { headers?: Record<string, string> },
	): Promise<unknown>
	postJson(
		path: string,
		body: unknown,
		options?: { headers?: Record<string, string> },
	): Promise<unknown>
}

type ExtensionAnswer =
	| { kind: 'accepted'; id: string }
	| { kind: 'rejected'; message: string }
	| { kind: 'busy'; message: string }
	| { kind: 'account'; message: string; scope?: 'request' }

type ExtensionPollResult =
	| { kind: 'waiting' }
	| { kind: 'failed'; message: string }
	| {
			kind: 'done'
			data: unknown
			credits?: number | null
			usd?: number | null
	  }

type ExtensionFindItem = {
	id: string
	label?: string | null
}

type ExtensionBalance = {
	credits?: number | null
	usd?: number | null
	plan?: string | null
}

export type ValidatedExtensionDef = {
	readonly prefix: string
	readonly name: string
	readonly settings: Readonly<Record<string, SettingKind>>
	readonly baseUrl: string
	readonly headers?: (
		settings: Record<string, unknown>,
	) => Record<string, string>
	readonly models: readonly ExtensionModelDef[]
	readonly upload?: (
		file: ExtensionUploadFile,
		ctx: { http: ExtensionHttp },
	) => Promise<unknown>
	readonly submit: (args: {
		model: string
		input: Record<string, unknown>
	}) => { path: string; json: Record<string, unknown> }
	readonly label?: string
	readonly answer: (args: {
		status: number
		body: unknown
	}) => ExtensionAnswer | null | undefined
	readonly poll: (
		args: { id: string },
		ctx: { http: ExtensionHttp },
	) => Promise<ExtensionPollResult | null | undefined>
	readonly find?: (
		args: { sentAt: Date },
		ctx: { http: ExtensionHttp },
	) => Promise<readonly ExtensionFindItem[]>
	readonly balance?: (ctx: {
		http: ExtensionHttp
	}) => Promise<ExtensionBalance | null | undefined>
}

export type ExtensionAccountData = VendorAccount & {
	readonly usdPerCredit?: number
	readonly settings: Readonly<Record<string, unknown>>
}

const CONTENT_EXTENSIONS: Readonly<Record<string, string>> = {
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/webp': 'webp',
	'image/gif': 'gif',
	'image/svg+xml': 'svg',
	'video/mp4': 'mp4',
	'video/webm': 'webm',
	'audio/mpeg': 'mp3',
	'audio/wav': 'wav',
	'audio/ogg': 'ogg',
	'model/gltf-binary': 'glb',
	'model/gltf+json': 'gltf',
	'application/pdf': 'pdf',
}

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error)

function sanitize(error: unknown, secrets: readonly string[]): string {
	let text = messageOf(error)
	for (const secret of secrets) {
		if (secret.length > 0) text = text.replaceAll(secret, '[secret]')
	}
	return mask(text)
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
	if (signal.aborted) return true
	return error instanceof DOMException && error.name === 'AbortError'
}

function abortIfNeeded(signal: AbortSignal): void {
	if (signal.aborted) {
		throw signal.reason ?? new DOMException('Aborted', 'AbortError')
	}
}

function combineSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs)
	return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/**
 * Joins an extension path onto `baseUrl`, preserving any base path (e.g. `/v3`)
 * and rejecting absolute URLs or origin escapes.
 */
function resolveEndpointUrl(
	baseUrl: string,
	rawPath: string,
	prefix: string,
	where: string,
	query?: Record<string, string | number | boolean | undefined>,
): string {
	if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
		throw new ExtensionAuthorError(
			`Extension "${prefix}" ${where} requires a non-empty path.`,
		)
	}
	if (/^[a-z][a-z0-9+.-]*:/iu.test(rawPath) || rawPath.startsWith('//')) {
		throw new ExtensionAuthorError(
			`Extension "${prefix}" ${where} path must be relative to baseUrl (got "${rawPath}").`,
		)
	}
	const base = new URL(baseUrl)
	const [pathPart, rawSearch] = rawPath.split('?', 2)
	const segments = (pathPart ?? '').split('/')
	if (segments.some((seg) => seg === '..')) {
		throw new ExtensionAuthorError(
			`Extension "${prefix}" ${where} path must not contain ".." (got "${rawPath}").`,
		)
	}
	const joinedPath = `${base.pathname.replace(/\/+$/u, '')}/${(pathPart ?? '').replace(/^\/+/u, '')}`
	const url = new URL(base.origin)
	url.pathname = joinedPath
	if (rawSearch !== undefined) {
		url.search = rawSearch
	}
	if (query) {
		for (const [key, value] of Object.entries(query)) {
			if (value === undefined) continue
			url.searchParams.set(key, String(value))
		}
	}
	if (url.origin !== base.origin) {
		throw new ExtensionAuthorError(
			`Extension "${prefix}" ${where} path escaped baseUrl origin.`,
		)
	}
	return url.toString()
}

function isUploadFile(value: unknown): value is ExtensionUploadFile {
	return (
		typeof value === 'object' &&
		value !== null &&
		UPLOAD_FILE_MARK in value &&
		(value as Record<PropertyKey, unknown>)[UPLOAD_FILE_MARK] === true
	)
}

function makeUploadFile(inputFile: InputFile): ExtensionUploadFile {
	const ext = CONTENT_EXTENSIONS[inputFile.contentType] ?? 'bin'
	let cached: Promise<Uint8Array> | null = null
	const readBytes = (): Promise<Uint8Array> => {
		if (!cached) {
			cached = (async () => {
				try {
					const stream = await inputFile.open()
					const chunks: Uint8Array[] = []
					let total = 0
					for await (const chunk of stream) {
						const part =
							chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
						chunks.push(part)
						total += part.byteLength
					}
					const out = new Uint8Array(total)
					let offset = 0
					for (const part of chunks) {
						out.set(part, offset)
						offset += part.byteLength
					}
					return out
				} catch (error) {
					throw new ExtensionNetworkError(messageOf(error))
				}
			})()
		}
		return cached
	}
	return {
		[UPLOAD_FILE_MARK]: true,
		sha256: inputFile.sha256,
		contentType: inputFile.contentType,
		size: inputFile.size,
		name: `file.${ext}`,
		bytes: readBytes,
		async blob() {
			const data = await readBytes()
			return new Blob([data.slice()], { type: inputFile.contentType })
		},
	}
}

async function resolveSettings(
	def: ValidatedExtensionDef,
	account: ExtensionAccountData,
	signal: AbortSignal,
): Promise<{
	settings: Record<string, unknown>
	secrets: string[]
}> {
	const settings: Record<string, unknown> = {}
	const secrets: string[] = []
	for (const [key, kind] of Object.entries(def.settings)) {
		const raw = account.settings[key]
		if (kind === 'secret') {
			if (typeof raw !== 'string') {
				throw new Error(`Missing secret setting "${key}" for ${def.prefix}.`)
			}
			const value = await readSecret(raw, signal)
			settings[key] = value
			secrets.push(value)
		} else {
			settings[key] = raw
		}
	}
	return { settings, secrets }
}

function resolveHeaders(
	def: ValidatedExtensionDef,
	settings: Record<string, unknown>,
	secrets: readonly string[],
): Record<string, string> {
	if (!def.headers) return {}
	let raw: unknown
	try {
		raw = def.headers(settings)
	} catch (error) {
		throw new ExtensionAuthorError(
			`Extension "${def.prefix}" failed in headers(): ${sanitize(error, secrets)}`,
		)
	}
	if (!isRecord(raw)) {
		throw new ExtensionAuthorError(
			`Extension "${def.prefix}" headers() must return an object of string headers.`,
		)
	}
	const out: Record<string, string> = {}
	for (const [key, value] of Object.entries(raw)) {
		if (typeof value !== 'string') {
			throw new ExtensionAuthorError(
				`Extension "${def.prefix}" headers()["${key}"] must be a string.`,
			)
		}
		out[key] = value
	}
	return out
}

function createHttpClient(args: {
	prefix: string
	baseUrl: string
	headers: Record<string, string>
	secrets: readonly string[]
	signal: AbortSignal
	timeoutMs: number
	where: string
}): ExtensionHttp {
	const runJson = async (url: string, init: RequestInit): Promise<unknown> => {
		let response: Response
		try {
			response = await fetch(url, {
				...init,
				signal: combineSignal(args.signal, args.timeoutMs),
				redirect: 'error',
			})
		} catch (error) {
			if (isAbortError(error, args.signal)) throw error
			throw new ExtensionNetworkError(sanitize(error, args.secrets))
		}
		let text: string
		try {
			text = await response.text()
		} catch (error) {
			if (isAbortError(error, args.signal)) throw error
			throw new ExtensionNetworkError(sanitize(error, args.secrets))
		}
		if (!response.ok) {
			const detail = sanitize(text.slice(0, 200), args.secrets)
			throw new ExtensionNetworkError(
				detail
					? `HTTP ${response.status}: ${detail}`
					: `HTTP ${response.status}`,
				response.status,
			)
		}
		try {
			return JSON.parse(text) as unknown
		} catch {
			throw new ExtensionNetworkError(
				`HTTP ${response.status} returned non-JSON body`,
				response.status,
			)
		}
	}

	return {
		async get(path, options) {
			const url = resolveEndpointUrl(
				args.baseUrl,
				path,
				args.prefix,
				args.where,
				options?.query,
			)
			return await runJson(url, {
				method: 'GET',
				headers: { ...args.headers, ...options?.headers },
			})
		},
		async postForm(path, fields, options) {
			const url = resolveEndpointUrl(
				args.baseUrl,
				path,
				args.prefix,
				args.where,
			)
			if (!isRecord(fields)) {
				throw new ExtensionAuthorError(
					`Extension "${args.prefix}" ${args.where} postForm() requires a fields object.`,
				)
			}
			const form = new FormData()
			for (const [key, value] of Object.entries(fields)) {
				if (value === undefined || value === null) continue
				if (isUploadFile(value)) {
					form.append(key, await value.blob(), value.name)
				} else if (value instanceof Blob) {
					form.append(key, value)
				} else if (
					typeof value === 'string' ||
					typeof value === 'number' ||
					typeof value === 'boolean'
				) {
					form.append(key, String(value))
				} else {
					throw new ExtensionAuthorError(
						`Extension "${args.prefix}" ${args.where} postForm() field "${key}" has unsupported type.`,
					)
				}
			}
			const headers: Record<string, string> = {
				...args.headers,
				...options?.headers,
			}
			// Never clobber multipart boundary with a manual content-type header.
			for (const headerKey of Object.keys(headers)) {
				if (headerKey.toLowerCase() === 'content-type') {
					delete headers[headerKey]
				}
			}
			return await runJson(url, { method: 'POST', headers, body: form })
		},
		async postJson(path, body, options) {
			const url = resolveEndpointUrl(
				args.baseUrl,
				path,
				args.prefix,
				args.where,
			)
			let serialized: string
			try {
				serialized = JSON.stringify(body)
			} catch (error) {
				throw new ExtensionAuthorError(
					`Extension "${args.prefix}" ${args.where} postJson() body is not JSON: ${sanitize(error, args.secrets)}`,
				)
			}
			return await runJson(url, {
				method: 'POST',
				headers: {
					...args.headers,
					'content-type': 'application/json',
					...options?.headers,
				},
				body: serialized,
			})
		},
	}
}

const VALID_BOUNDS: ReadonlySet<string> = new Set([
	'exact',
	'upper',
	'estimate',
])

function isBound(value: unknown): value is Bound {
	return typeof value === 'string' && VALID_BOUNDS.has(value)
}

function isNonNegativeFinite(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function buildPreparedPrice(args: {
	def: ValidatedExtensionDef
	model: ExtensionModelDef
	account: ExtensionAccountData
	request: ProviderRequest
}): Prepared['price'] {
	const { def, model, account, request } = args
	if (!model.price) return null
	let raw: unknown
	try {
		raw = model.price({ input: request.input, files: request.files })
	} catch {
		return null
	}
	if (!isRecord(raw) || !isBound(raw.bound)) return null
	const bound = raw.bound

	if ('credits' in raw && isNonNegativeFinite(raw.credits)) {
		if (account.usdPerCredit === undefined) return null
		const rateCard: RateCard = {
			version: `${def.prefix}:${model.id}:extension`,
			source: {
				provider: def.prefix,
				url: def.baseUrl,
				verifiedAt: 'extension',
			},
			baseUsd: 0,
			rates: [{ meter: 'credit', unitUsd: account.usdPerCredit }],
		}
		return {
			rateCard,
			quote: quoteOf(rateCard, {
				usage: [{ meter: 'credit', quantity: raw.credits }],
				bound,
			}),
		}
	}

	if ('usd' in raw && isNonNegativeFinite(raw.usd)) {
		const rateCard: RateCard = {
			version: `${def.prefix}:${model.id}:extension`,
			source: {
				provider: def.prefix,
				url: def.baseUrl,
				verifiedAt: 'extension',
			},
			baseUsd: 0,
			rates: [{ meter: 'request', unitUsd: raw.usd }],
		}
		return {
			rateCard,
			quote: quoteOf(rateCard, {
				usage: [{ meter: 'request', quantity: 1 }],
				bound,
			}),
		}
	}

	return null
}

function parseAnswer(
	answered: unknown,
	status: number,
	secrets: readonly string[],
): Submitted {
	if (!isRecord(answered) || typeof answered.kind !== 'string') {
		return { kind: 'unknown', reason: `Unrecognised response (HTTP ${status})` }
	}
	switch (answered.kind) {
		case 'accepted':
			if (typeof answered.id === 'string' && answered.id.length > 0) {
				return { kind: 'accepted', ticket: { id: answered.id } }
			}
			return {
				kind: 'unknown',
				reason: `Invalid accepted id in response (HTTP ${status})`,
			}
		case 'rejected':
			if (typeof answered.message === 'string') {
				return {
					kind: 'rejected',
					message: sanitize(answered.message, secrets),
				}
			}
			return {
				kind: 'unknown',
				reason: `Invalid rejected answer (HTTP ${status})`,
			}
		case 'busy':
			if (typeof answered.message === 'string') {
				return { kind: 'busy', message: sanitize(answered.message, secrets) }
			}
			return {
				kind: 'unknown',
				reason: `Invalid busy answer (HTTP ${status})`,
			}
		case 'account':
			if (typeof answered.message === 'string') {
				return {
					kind: 'account',
					message: sanitize(answered.message, secrets),
					...(answered.scope === 'request' ? { scope: 'request' } : {}),
				}
			}
			return {
				kind: 'unknown',
				reason: `Invalid account answer (HTTP ${status})`,
			}
		default:
			return {
				kind: 'unknown',
				reason: `Unrecognised answer kind "${answered.kind}" (HTTP ${status})`,
			}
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

function evalModelPrice(
	model: ExtensionModelDef,
	input: Record<string, unknown>,
): ExtensionPrice | null {
	if (!model.price) return null
	let raw: unknown
	try {
		raw = model.price({ input, files: {} })
	} catch {
		return null
	}
	if (!isRecord(raw) || !isBound(raw.bound)) return null
	if ('credits' in raw && isNonNegativeFinite(raw.credits)) {
		return { credits: raw.credits, bound: raw.bound }
	}
	if ('usd' in raw && isNonNegativeFinite(raw.usd)) {
		return { usd: raw.usd, bound: raw.bound }
	}
	return null
}

function buildCatalogModel(
	prefix: string,
	model: ExtensionModelDef,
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
	const samplePrice = model.example
		? evalModelPrice(model, model.example)
		: null
	const isDefault = isDefaultCallExample(model.input, model.example)
	const defaultCredits =
		isDefault && samplePrice && 'credits' in samplePrice
			? samplePrice.credits
			: null
	const quotable =
		typeof model.price === 'function' &&
		(model.example === undefined || samplePrice !== null)
	return {
		id: `${prefix}:${model.id}`,
		provider: prefix,
		name: model.name,
		description: model.description,
		task,
		category: null,
		takes,
		makes,
		unitPrice: null,
		unit: null,
		defaultCredits,
		quotable,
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

function createExtensionProvider(
	def: ValidatedExtensionDef,
	account: ExtensionAccountData,
	modelById: ReadonlyMap<string, ExtensionModelDef>,
): Provider {
	const id = `${def.prefix}:${account.account}`

	const recover: Provider['recover'] =
		def.label !== undefined && def.find !== undefined
			? {
					kind: 'lookup',
					async lookup(wire, sentAt, signal) {
						if (
							typeof wire.baseUrl === 'string' &&
							wire.baseUrl !== def.baseUrl
						) {
							throw new AddressMismatchError(
								`Attempt was sent to ${wire.baseUrl}, but ${def.prefix} is now configured for ${def.baseUrl}. Point ${def.prefix} back to ${wire.baseUrl} to recover it.`,
							)
						}
						const expectedLabel =
							typeof wire.label === 'string' && wire.label.length > 0
								? wire.label
								: null
						if (expectedLabel === null) return []
						const { settings, secrets } = await resolveSettings(
							def,
							account,
							signal,
						)
						const vendorHeaders = resolveHeaders(def, settings, secrets)
						const http = createHttpClient({
							prefix: def.prefix,
							baseUrl: def.baseUrl,
							headers: vendorHeaders,
							secrets,
							signal,
							timeoutMs: READ_TIMEOUT_MS,
							where: 'find()',
						})
						let items: unknown
						try {
							items = await def.find!({ sentAt }, { http })
						} catch (error) {
							throw new Error(sanitize(error, secrets))
						}
						if (!Array.isArray(items)) {
							throw new Error(
								`Extension "${def.prefix}" find() must return an array.`,
							)
						}
						const matches: Ticket[] = []
						for (const item of items) {
							if (!isRecord(item)) continue
							if (typeof item.id !== 'string' || item.id.length === 0) continue
							if (
								typeof item.label !== 'string' ||
								item.label !== expectedLabel
							)
								continue
							matches.push({ id: item.id })
						}
						// Exactly one matching label, or stay unknown.
						return matches.length === 1 ? matches : []
					},
				}
			: { kind: 'none' }

	return {
		id,
		prefix: def.prefix,
		recover,
		async prepare(request) {
			const model = modelById.get(request.model)
			if (!model) {
				throw new Error(`Unknown ${def.prefix} model "${request.model}".`)
			}
			const price = buildPreparedPrice({ def, model, account, request })
			return {
				request: { model: request.model, input: request.input },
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

			let settings: Record<string, unknown>
			let secrets: string[]
			try {
				const resolved = await resolveSettings(def, account, turn.signal)
				settings = resolved.settings
				secrets = resolved.secrets
			} catch (error) {
				if (isAbortError(error, turn.signal)) throw error
				return { kind: 'account', message: mask(messageOf(error)) }
			}

			const vendorHeaders = resolveHeaders(def, settings, secrets)

			const uniqueHashes = filesOf(input)
			const uploaded = new Map<string, unknown>()
			if (uniqueHashes.length > 0) {
				if (!def.upload) {
					throw new ExtensionAuthorError(
						`Extension "${def.prefix}" received a file input but defines no upload() function.`,
					)
				}
				const uploadHttp = createHttpClient({
					prefix: def.prefix,
					baseUrl: def.baseUrl,
					headers: vendorHeaders,
					secrets,
					signal: turn.signal,
					timeoutMs: UPLOAD_TIMEOUT_MS,
					where: 'upload()',
				})
				for (const sha256 of uniqueHashes) {
					abortIfNeeded(turn.signal)
					const inputFile = turn.files[sha256]
					if (!inputFile) {
						throw new Error(`Missing input file ${sha256}.`)
					}
					const uploadFile = makeUploadFile(inputFile)
					let ref: unknown
					try {
						ref = await def.upload(uploadFile, { http: uploadHttp })
					} catch (error) {
						if (error instanceof ExtensionNetworkError) {
							if (error.status === 401) {
								return { kind: 'account', message: error.message }
							}
							if (
								error.status !== undefined &&
								error.status >= 400 &&
								error.status < 500 &&
								error.status !== 408 &&
								error.status !== 429
							) {
								throw new ExtensionAuthorError(
									`Extension "${def.prefix}" upload() was refused: ${error.message}`,
								)
							}
							throw error
						}
						if (isAbortError(error, turn.signal)) throw error
						if (error instanceof ExtensionAuthorError) throw error
						throw new ExtensionAuthorError(
							`Extension "${def.prefix}" failed in upload(): ${sanitize(error, secrets)}`,
						)
					}
					if (ref === undefined || ref === null) {
						throw new ExtensionAuthorError(
							`Extension "${def.prefix}" upload() returned ${String(ref)}; expected a file reference.`,
						)
					}
					uploaded.set(sha256, ref)
				}
			}

			const replaced = replaceValues(input, (value) =>
				isFileRef(value) ? uploaded.get(value.$file) : undefined,
			)
			const resolvedInput = isRecord(replaced) ? replaced : {}

			let built: unknown
			try {
				built = def.submit({ model, input: resolvedInput })
			} catch (error) {
				if (error instanceof ExtensionAuthorError) throw error
				throw new ExtensionAuthorError(
					`Extension "${def.prefix}" failed in submit(): ${sanitize(error, secrets)}`,
				)
			}
			if (
				!isRecord(built) ||
				typeof built.path !== 'string' ||
				!isRecord(built.json)
			) {
				throw new ExtensionAuthorError(
					`Extension "${def.prefix}" submit() must return { path: string, json: object }.`,
				)
			}

			const url = resolveEndpointUrl(
				def.baseUrl,
				built.path,
				def.prefix,
				'submit()',
			)
			const payload: Record<string, unknown> = { ...built.json }
			if (def.label !== undefined) {
				if (
					Object.hasOwn(payload, def.label) &&
					payload[def.label] !== undefined
				) {
					throw new ExtensionAuthorError(
						`Extension "${def.prefix}" submit() must not set label field "${def.label}"; the base writes it.`,
					)
				}
				payload[def.label] = turn.attemptId
			}

			let bodyText: string
			try {
				bodyText = JSON.stringify(payload)
			} catch (error) {
				throw new ExtensionAuthorError(
					`Extension "${def.prefix}" submit().json is not JSON: ${sanitize(error, secrets)}`,
				)
			}

			const wire: Wire = {
				baseUrl: def.baseUrl,
				path: built.path,
				...(def.label !== undefined ? { label: turn.attemptId } : {}),
				...(account.usdPerCredit !== undefined
					? { usdPerCredit: account.usdPerCredit }
					: {}),
			}

			abortIfNeeded(turn.signal)
			const submitSignal = AbortSignal.timeout(SUBMIT_TIMEOUT_MS)
			turn.send(wire)
			const responsePromise = fetch(url, {
				method: 'POST',
				headers: {
					...vendorHeaders,
					'content-type': 'application/json',
				},
				body: bodyText,
				signal: submitSignal,
				redirect: 'error',
			})

			let response: Response
			try {
				response = await responsePromise
			} catch (error) {
				return { kind: 'unknown', reason: sanitize(error, secrets) }
			}

			const status = response.status
			let text: string
			try {
				text = await response.text()
			} catch (error) {
				return { kind: 'unknown', reason: sanitize(error, secrets) }
			}

			if (status === 401) {
				const detail = sanitize(text.slice(0, 200), secrets)
				return {
					kind: 'account',
					message: detail ? `HTTP 401: ${detail}` : 'HTTP 401',
				}
			}

			if (status < 200 || status >= 500 || (status >= 300 && status < 400)) {
				return { kind: 'unknown', reason: `HTTP ${status}` }
			}

			let body: unknown
			try {
				body = JSON.parse(text) as unknown
			} catch {
				return {
					kind: 'unknown',
					reason: `HTTP ${status} returned non-JSON body`,
				}
			}

			let answered: unknown
			try {
				answered = def.answer({ status, body })
			} catch (error) {
				return {
					kind: 'unknown',
					reason: `Extension "${def.prefix}" answer() threw: ${sanitize(error, secrets)}`,
				}
			}

			return parseAnswer(answered, status, secrets)
		},
		async poll(wire, ticket, signal): Promise<Polled> {
			if (signal.aborted) {
				return { kind: 'no_answer', reason: 'aborted' }
			}
			if (typeof wire.baseUrl === 'string' && wire.baseUrl !== def.baseUrl) {
				return {
					kind: 'no_answer',
					reason: `Attempt was sent to ${wire.baseUrl}, but ${def.prefix} is now configured for ${def.baseUrl}.`,
				}
			}
			let settings: Record<string, unknown>
			let secrets: string[]
			try {
				const resolved = await resolveSettings(def, account, signal)
				settings = resolved.settings
				secrets = resolved.secrets
			} catch (error) {
				return { kind: 'no_answer', reason: mask(messageOf(error)) }
			}

			let vendorHeaders: Record<string, string>
			try {
				vendorHeaders = resolveHeaders(def, settings, secrets)
			} catch (error) {
				return { kind: 'no_answer', reason: sanitize(error, secrets) }
			}

			const http = createHttpClient({
				prefix: def.prefix,
				baseUrl: def.baseUrl,
				headers: vendorHeaders,
				secrets,
				signal,
				timeoutMs: READ_TIMEOUT_MS,
				where: 'poll()',
			})

			let raw: unknown
			try {
				raw = await def.poll({ id: ticket.id }, { http })
			} catch (error) {
				return { kind: 'no_answer', reason: sanitize(error, secrets) }
			}
			if (!isRecord(raw) || typeof raw.kind !== 'string') {
				return {
					kind: 'no_answer',
					reason: `Extension "${def.prefix}" poll() returned an unrecognised value.`,
				}
			}
			switch (raw.kind) {
				case 'waiting':
					return { kind: 'waiting' }
				case 'failed':
					if (typeof raw.message !== 'string') {
						return {
							kind: 'no_answer',
							reason: `Extension "${def.prefix}" poll() failed result must include a message string.`,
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
						reason: `Extension "${def.prefix}" poll() returned unknown state "${raw.kind}".`,
					}
			}
		},
		async balance(signal): Promise<Balance> {
			if (signal.aborted) {
				return { kind: 'no_answer', reason: 'aborted' }
			}
			let settings: Record<string, unknown>
			let secrets: string[]
			try {
				const resolved = await resolveSettings(def, account, signal)
				settings = resolved.settings
				secrets = resolved.secrets
			} catch (error) {
				if (isAbortError(error, signal)) {
					return { kind: 'no_answer', reason: 'aborted' }
				}
				return { kind: 'account', message: mask(messageOf(error)) }
			}
			if (!def.balance) {
				return { kind: 'ok', usd: null, credits: null, plan: null }
			}
			let vendorHeaders: Record<string, string>
			try {
				vendorHeaders = resolveHeaders(def, settings, secrets)
			} catch (error) {
				return { kind: 'no_answer', reason: sanitize(error, secrets) }
			}
			const http = createHttpClient({
				prefix: def.prefix,
				baseUrl: def.baseUrl,
				headers: vendorHeaders,
				secrets,
				signal,
				timeoutMs: READ_TIMEOUT_MS,
				where: 'balance()',
			})
			let raw: unknown
			try {
				raw = await def.balance({ http })
			} catch (error) {
				if (
					error instanceof ExtensionNetworkError &&
					(error.status === 401 || error.status === 403)
				) {
					return { kind: 'account', message: error.message }
				}
				return { kind: 'no_answer', reason: sanitize(error, secrets) }
			}
			if (!isRecord(raw)) {
				return {
					kind: 'no_answer',
					reason: `Extension "${def.prefix}" balance() returned an invalid value.`,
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
		},
	}
}

export function createExtensionVendor(
	def: ValidatedExtensionDef,
	asAccount: (account: VendorAccount) => ExtensionAccountData,
): Vendor {
	const modelById = new Map(def.models.map((m) => [m.id, m]))
	const catalogModels = def.models.map((m) => buildCatalogModel(def.prefix, m))
	const secretKeys = Object.entries(def.settings)
		.filter(([, kind]) => kind === 'secret')
		.map(([key]) => key)

	const makeProvider = (raw: VendorAccount) =>
		createExtensionProvider(def, asAccount(raw), modelById)

	const offlineCredentials: Vendor['offlineCredentials'] =
		secretKeys.length > 0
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
		provider: makeProvider,
		async check(raw, signal): Promise<VendorCheckEntry> {
			const account = asAccount(raw)
			const id = `${def.prefix}:${account.account}`
			for (const key of secretKeys) {
				const ref = account.settings[key]
				if (typeof ref !== 'string') {
					return {
						id,
						status: 'error',
						reason: `Missing secret "${key}" for ${id}.`,
						action: `Set ${key} for ${def.prefix} in pica.config.ts (env:, file: or latch://).`,
					}
				}
				try {
					await readSecret(ref, signal)
				} catch (error) {
					return {
						id,
						status: 'error',
						reason: mask(messageOf(error)),
						action: `Set the secret at ${placeOf(ref)}, or update ${key} in pica.config.ts (env:, file: or latch://).`,
					}
				}
			}
			if (!def.balance) return { id, status: 'ok' }
			const left = await makeProvider(account).balance(signal)
			if (left.kind === 'ok') return { id, status: 'ok' }
			if (left.kind === 'account') {
				return {
					id,
					status: 'error',
					reason: mask(left.message),
					action: `Check ${def.name} credentials in pica.config.ts and run \`pica config.check\`.`,
				}
			}
			return {
				id,
				status: 'error',
				reason: mask(left.reason),
				action: `Check network access to ${def.baseUrl} and run \`pica config.check\`.`,
			}
		},
		offlineCredentials,
		async explainUnpriced(context) {
			const model = modelById.get(context.model)
			if (!model?.price) {
				return `${def.name} model "${context.model}" has no price function`
			}
			const hasCreditRate = context.accounts.some(
				(each) => asAccount(each).usdPerCredit !== undefined,
			)
			if (!hasCreditRate) {
				return `set usdPerCredit on ${def.prefix} in pica.config.ts to price credit-based models`
			}
			return 'provider could not price this request'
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
			const quoted = evalModelPrice(found, found.example)
			if (!quoted) return null
			if ('usd' in quoted) return Number(quoted.usd.toFixed(6))
			return usdPerCredit !== null
				? Number((quoted.credits * usdPerCredit).toFixed(6))
				: null
		},
	}
}
