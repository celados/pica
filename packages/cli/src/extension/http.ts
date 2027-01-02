import type { Submitted, SubmitTurn, Wire } from '@celados/pica-core/provider'

import { filesOf, isFileRef, replaceValues } from '@celados/pica-core/file'
import { isRecord } from '@celados/pica-core/pointer'
import { messageOf } from '@celados/pica-core/words'

import type { ExtensionHttp } from '../docs/extension.d.ts'
import type { VendorCheckEntry } from '../vendors/vendor.ts'
import type {
	ExtensionAccountData,
	ValidatedHttpExtensionDef,
} from './shared.ts'

import { mask, placeOf, readSecret } from '../secrets.ts'
import {
	AddressMismatchError,
	ExtensionAuthorError,
	ExtensionNetworkError,
} from './errors.ts'
import {
	abortIfNeeded,
	combineSignal,
	isAbortError,
	isPromiseLike,
	isUploadFile,
	makeUploadFile,
	matchFindItems,
	parseAnswer,
	parseLookupItem,
	READ_TIMEOUT_MS,
	sanitize,
	SUBMIT_TIMEOUT_MS,
	UPLOAD_TIMEOUT_MS,
} from './shared.ts'

/**
 * Joins an extension path onto `baseUrl`, preserving any base path (e.g. `/v3`)
 * and rejecting absolute URLs, protocol-relative paths, or `..` escapes.
 */
export function resolveEndpointUrl(
	baseUrl: string,
	rawPath: string,
	prefix: string,
	where: string,
	query?: Record<string, string | number | boolean | undefined>,
): string {
	if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
		throw new ExtensionAuthorError(
			`Extension "${prefix}" ${where}: path must be a non-empty string relative to baseUrl (e.g. "/generate").`,
		)
	}
	if (/^[a-z][a-z0-9+.-]*:/iu.test(rawPath) || rawPath.startsWith('//')) {
		throw new ExtensionAuthorError(
			`Extension "${prefix}" ${where}: path "${rawPath}" must be relative to baseUrl (e.g. "/generate"), not a full URL.`,
		)
	}
	const base = new URL(baseUrl)
	const [pathPart, rawSearch] = rawPath.split('?', 2)
	const segments = (pathPart ?? '').split('/')
	if (segments.some((seg) => seg === '..')) {
		throw new ExtensionAuthorError(
			`Extension "${prefix}" ${where}: path "${rawPath}" must not contain "..".`,
		)
	}
	const joinedPath = `${base.pathname.replace(/\/+$/u, '')}/${(pathPart ?? '').replace(/^\/+/u, '')}`
	const url = new URL(base.origin)
	url.pathname = joinedPath
	if (rawSearch !== undefined) url.search = rawSearch
	if (query) {
		for (const [key, value] of Object.entries(query)) {
			if (value !== undefined) url.searchParams.set(key, String(value))
		}
	}
	if (url.origin !== base.origin) {
		throw new ExtensionAuthorError(
			`Extension "${prefix}" ${where}: path "${rawPath}" escaped baseUrl origin.`,
		)
	}
	return url.toString()
}

export async function resolveSettings(
	def: ValidatedHttpExtensionDef,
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
	def: ValidatedHttpExtensionDef,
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

export async function readHttp<T>(args: {
	def: ValidatedHttpExtensionDef
	account: ExtensionAccountData
	signal: AbortSignal
	where: 'catalog.collect()' | 'quote()'
	read: (ctx: { http: ExtensionHttp }) => Promise<T>
}): Promise<T> {
	const { def, account, signal, where } = args
	abortIfNeeded(signal)
	const { settings, secrets } = await resolveSettings(def, account, signal)
	const http = createHttpClient({
		prefix: def.prefix,
		baseUrl: def.baseUrl,
		headers: resolveHeaders(def, settings, secrets),
		secrets,
		signal,
		timeoutMs: READ_TIMEOUT_MS,
		where,
	})
	try {
		const result = await args.read({ http })
		abortIfNeeded(signal)
		return result
	} catch (error) {
		abortIfNeeded(signal)
		const message = `Extension "${def.prefix}" ${where}: ${sanitize(error, secrets)}`
		if (error instanceof ExtensionAuthorError)
			throw new ExtensionAuthorError(message)
		throw new Error(message)
	}
}

export async function recoverHttp(args: {
	def: ValidatedHttpExtensionDef
	account: ExtensionAccountData
	wire: Wire
	sentAt: Date
	signal: AbortSignal
}): Promise<{ id: string }[]> {
	const { def, account, wire, sentAt, signal } = args
	if (typeof wire.baseUrl === 'string' && wire.baseUrl !== def.baseUrl) {
		throw new AddressMismatchError(
			`Attempt was sent to ${wire.baseUrl}, but ${def.prefix} is now configured for ${def.baseUrl}. Point ${def.prefix} back to ${wire.baseUrl} to recover it.`,
		)
	}
	const expectedLabel =
		typeof wire.label === 'string' && wire.label.length > 0 ? wire.label : null
	if (expectedLabel === null) return []
	const { settings, secrets } = await resolveSettings(def, account, signal)
	const vendorHeaders = resolveHeaders(def, settings, secrets)
	if (def.lookup) {
		const http = createHttpClient({
			prefix: def.prefix,
			baseUrl: def.baseUrl,
			headers: vendorHeaders,
			secrets,
			signal,
			timeoutMs: READ_TIMEOUT_MS,
			where: 'lookup()',
		})
		let raw: unknown
		try {
			raw = await def.lookup({ label: expectedLabel }, { http })
		} catch (error) {
			throw new Error(sanitize(error, secrets))
		}
		return parseLookupItem(raw)
	}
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
	return matchFindItems(def.prefix, items, expectedLabel)
}

export async function submitHttp(args: {
	def: ValidatedHttpExtensionDef
	account: ExtensionAccountData
	model: string
	input: Record<string, unknown>
	turn: SubmitTurn
	ensureSelfChecked: () => Promise<void>
}): Promise<Submitted> {
	const { def, account, model, input, turn, ensureSelfChecked } = args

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

	// Check before uploading or sending, including on account failover.
	await ensureSelfChecked()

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
	if (isPromiseLike(built)) {
		throw new ExtensionAuthorError(
			`Extension "${def.prefix}" submit() must be synchronous (not async) and return { path, json }; perform file uploads in upload(), not submit().`,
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
		if (Object.hasOwn(payload, def.label) && payload[def.label] !== undefined) {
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

	return parseAnswer(answered, `HTTP ${status}`, secrets)
}

export async function pollHttpRaw(args: {
	def: ValidatedHttpExtensionDef
	account: ExtensionAccountData
	wire: Wire
	ticketId: string
	signal: AbortSignal
}): Promise<
	| { ok: true; raw: unknown; secrets: readonly string[] }
	| { ok: false; reason: string }
> {
	const { def, account, wire, ticketId, signal } = args
	if (typeof wire.baseUrl === 'string' && wire.baseUrl !== def.baseUrl) {
		return {
			ok: false,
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
		return { ok: false, reason: mask(messageOf(error)) }
	}
	let vendorHeaders: Record<string, string>
	try {
		vendorHeaders = resolveHeaders(def, settings, secrets)
	} catch (error) {
		return { ok: false, reason: sanitize(error, secrets) }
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
	try {
		const raw = await def.poll({ id: ticketId }, { http })
		return { ok: true, raw, secrets }
	} catch (error) {
		return { ok: false, reason: sanitize(error, secrets) }
	}
}

export async function balanceHttpRaw(args: {
	def: ValidatedHttpExtensionDef
	account: ExtensionAccountData
	signal: AbortSignal
}): Promise<
	| { kind: 'none' }
	| { kind: 'ok'; raw: unknown }
	| { kind: 'account'; message: string }
	| { kind: 'no_answer'; reason: string }
> {
	const { def, account, signal } = args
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
	if (!def.balance) return { kind: 'none' }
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
	try {
		return { kind: 'ok', raw: await def.balance({ http }) }
	} catch (error) {
		if (
			error instanceof ExtensionNetworkError &&
			(error.status === 401 || error.status === 403)
		) {
			return { kind: 'account', message: error.message }
		}
		return { kind: 'no_answer', reason: sanitize(error, secrets) }
	}
}

export async function checkHttpAccount(args: {
	def: ValidatedHttpExtensionDef
	account: ExtensionAccountData
	secretKeys: readonly string[]
	signal: AbortSignal
	readBalance: (
		signal: AbortSignal,
	) => Promise<
		| { kind: 'ok' }
		| { kind: 'account'; message: string }
		| { kind: 'no_answer'; reason: string }
	>
}): Promise<VendorCheckEntry> {
	const { def, account, secretKeys, signal, readBalance } = args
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
	const left = await readBalance(signal)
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
}
