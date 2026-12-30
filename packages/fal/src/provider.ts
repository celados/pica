import type {
	Prepared,
	PreparedRequest,
	Provider,
	ProviderRequest,
	SubmitTurn,
	Submitted,
	Ticket,
	Wire,
} from '@celados/pica-core/provider'

import { filesOf, isFileRef, replaceValues } from '@celados/pica-core/file'
import { isRecord } from '@celados/pica-core/pointer'
import {
	costNanoUsd,
	externalEstimate,
	externalMeasure,
	externalRateCard,
	quoteOf,
} from '@celados/pica-core/pricing'

import {
	bytesToBase64,
	FAL_QUEUE_BASE,
	fetchBalance,
	fetchPricing,
	isValidEndpoint,
	lookupRequests,
	parseSubmitResponse,
	pollQueue,
	readStreamBytes,
	sanitizeError,
	SUBMIT_TIMEOUT_MS,
	uploadToFalStorage,
	type ExternalPrice,
	type FetchLike,
} from './client.ts'
import { INPUT_FILE_OVERRIDES, isBase64InputField } from './openapi.ts'
import {
	hasPricingSupplement,
	measureSupplement,
	supplementPricing,
} from './pricing.ts'

const PRICE_CACHE_TTL_MS = 5 * 60_000
const SIGNED_URL_TTL_SECONDS = 24 * 60 * 60

export type FalProviderOptions = {
	/** Account label (e.g. `'main'`), forming `Provider.id = 'fal:<account>'`. */
	account: string
	/**
	 * fal API key, or how to read it, asked for once and only when needed. Never
	 * written into wire, tickets, logs or errors. Optional for `describe`.
	 */
	apiKey?: string | (() => Promise<string>)
	/** Injectable fetch implementation for testing or custom runtimes. */
	fetch?: FetchLike
	/** Injectable clock for rate card dates. */
	now?: () => Date
}

/** `live` is false for the catalog's price, which may be a day old. */
type ReadPrice = ExternalPrice & { live: boolean }

type PreparedFalRequest = {
	endpoint: string
	input: Record<string, unknown>
}

function parsePrepared(prepared: PreparedRequest): PreparedFalRequest {
	const endpoint = prepared.endpoint
	const input = prepared.input
	if (typeof endpoint !== 'string' || !isValidEndpoint(endpoint)) {
		throw new Error(`Invalid prepared fal endpoint: ${String(endpoint)}`)
	}
	if (!isRecord(input)) {
		throw new Error('Prepared fal request input must be an object')
	}
	return { endpoint, input }
}

function parseWire(wire: Wire): {
	endpoint: string
	input: Record<string, unknown>
} {
	const endpoint = wire.endpoint
	const input = wire.input
	if (typeof endpoint !== 'string' || !isValidEndpoint(endpoint)) {
		throw new Error(`Invalid fal wire endpoint: ${String(endpoint)}`)
	}
	if (!isRecord(input)) {
		throw new Error('Invalid fal wire input')
	}
	return { endpoint, input }
}

/** What the model uses for a field the caller left out, by its own schema. */
function defaultsOf(
	schema: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const fields = isRecord(schema?.properties) ? schema.properties : {}
	return Object.fromEntries(
		Object.entries(fields).flatMap(([name, field]) =>
			isRecord(field) && field.default !== undefined && field.default !== null
				? [[name, field.default]]
				: [],
		),
	)
}

function abortIfNeeded(signal: AbortSignal): void {
	if (signal.aborted) {
		throw signal.reason ?? new DOMException('Aborted', 'AbortError')
	}
}

type ResolvedInputs =
	| {
			ok: true
			sendInput: Record<string, unknown>
			wireInput: Record<string, unknown>
	  }
	| { ok: false; submitted: Submitted }

function hasBase64Overrides(endpoint: string): boolean {
	const overrides = INPUT_FILE_OVERRIDES[endpoint]
	return overrides
		? overrides.some((entry) => entry.encoding === 'base64')
		: false
}

/** Collects sha256 hashes partitioned into URL-uploaded vs base64-inlined sets. */
function partitionFileHashes(
	endpoint: string,
	input: Record<string, unknown>,
): { urlHashes: string[]; base64Hashes: string[] } {
	if (!hasBase64Overrides(endpoint)) {
		return { urlHashes: filesOf(input), base64Hashes: [] }
	}
	const urlSet = new Set<string>()
	const base64Set = new Set<string>()
	const visit = (value: unknown, path: string): void => {
		if (isFileRef(value)) {
			if (isBase64InputField(endpoint, path)) base64Set.add(value.$file)
			else urlSet.add(value.$file)
			return
		}
		if (Array.isArray(value)) {
			for (const item of value) visit(item, path)
			return
		}
		if (isRecord(value)) {
			for (const [key, child] of Object.entries(value)) {
				visit(child, path ? `${path}.${key}` : key)
			}
		}
	}
	visit(input, '')
	return { urlHashes: [...urlSet], base64Hashes: [...base64Set] }
}

function rewriteWithBase64Overrides(
	endpoint: string,
	value: unknown,
	path: string,
	urls: ReadonlyMap<string, string>,
	base64s: ReadonlyMap<string, string>,
	mode: 'send' | 'wire',
): unknown {
	if (isFileRef(value)) {
		if (isBase64InputField(endpoint, path)) {
			// Never write raw file bytes into `wire`: keep the `$file` reference.
			return mode === 'send' ? base64s.get(value.$file) : { $file: value.$file }
		}
		return urls.get(value.$file)
	}
	if (Array.isArray(value)) {
		return value.map((item) =>
			rewriteWithBase64Overrides(endpoint, item, path, urls, base64s, mode),
		)
	}
	if (isRecord(value)) {
		return Object.fromEntries(
			Object.entries(value).map(([key, child]) => [
				key,
				rewriteWithBase64Overrides(
					endpoint,
					child,
					path ? `${path}.${key}` : key,
					urls,
					base64s,
					mode,
				),
			]),
		)
	}
	return value
}

async function resolveInputFiles(args: {
	endpoint: string
	input: Record<string, unknown>
	turn: SubmitTurn
	apiKey: string
	fetchImpl: FetchLike
}): Promise<ResolvedInputs> {
	const { endpoint, input, turn, apiKey, fetchImpl } = args
	const { urlHashes, base64Hashes } = partitionFileHashes(endpoint, input)
	const urls = new Map<string, string>()
	const base64s = new Map<string, string>()

	for (const sha256 of urlHashes) {
		abortIfNeeded(turn.signal)
		const file = turn.files[sha256]
		if (!file) throw new Error(`Missing input file for sha256 ${sha256}`)
		if (file.sign) {
			const signedUrl = await file.sign(SIGNED_URL_TTL_SECONDS)
			abortIfNeeded(turn.signal)
			urls.set(sha256, signedUrl)
			continue
		}
		const stream = await file.open()
		const bytes = await readStreamBytes(stream, turn.signal)
		const uploaded = await uploadToFalStorage(
			apiKey,
			{ sha256, contentType: file.contentType, bytes },
			{ fetch: fetchImpl, signal: turn.signal },
		)
		if (!uploaded.ok) {
			return {
				ok: false,
				submitted: { kind: 'account', message: uploaded.message },
			}
		}
		urls.set(sha256, uploaded.url)
	}

	for (const sha256 of base64Hashes) {
		abortIfNeeded(turn.signal)
		const file = turn.files[sha256]
		if (!file) throw new Error(`Missing input file for sha256 ${sha256}`)
		const stream = await file.open()
		const bytes = await readStreamBytes(stream, turn.signal)
		base64s.set(sha256, bytesToBase64(bytes))
	}

	if (base64Hashes.length === 0) {
		const replaced = replaceValues(input, (value) =>
			isFileRef(value) ? urls.get(value.$file) : undefined,
		) as Record<string, unknown>
		return { ok: true, sendInput: replaced, wireInput: replaced }
	}

	return {
		ok: true,
		sendInput: rewriteWithBase64Overrides(
			endpoint,
			input,
			'',
			urls,
			base64s,
			'send',
		) as Record<string, unknown>,
		wireInput: rewriteWithBase64Overrides(
			endpoint,
			input,
			'',
			urls,
			base64s,
			'wire',
		) as Record<string, unknown>,
	}
}

/**
 * Creates a `Provider` adapter for fal (`fal:<endpoint>`).
 * Uses `recover: { kind: 'lookup' }` over `GET /v1/models/requests/by-endpoint`.
 */
export function createFalProvider(options: FalProviderOptions): Provider {
	const account = options.account.trim()
	if (!account) throw new Error('fal account name must not be empty')
	const source = options.apiKey ?? ''
	let reading: Promise<string> | null = null
	const readKey = async (): Promise<string> => {
		if (typeof source === 'string') return source
		reading ??= source()
		return await reading
	}
	const fetchImpl = options.fetch ?? fetch
	const now = options.now ?? (() => new Date())
	const priceCache = new Map<
		string,
		{ price: Promise<ReadPrice | null>; expiresAt: number }
	>()

	/**
	 * fal answers about ten price reads a minute, and says to come back in half a
	 * minute. With a catalog price at hand nobody waits for that.
	 */
	const readPrice = async (
		endpoint: string,
		apiKey: string,
		listPrice: ProviderRequest['listPrice'],
		signal: AbortSignal,
	): Promise<ReadPrice | null> => {
		try {
			const price = await fetchPricing(endpoint, apiKey, {
				fetch: fetchImpl,
				signal,
				...(listPrice ? { maxWaitMs: 0 } : {}),
			})
			return price && { ...price, live: true }
		} catch (error) {
			const status = error instanceof Error ? error.cause : null
			// A refused key is the account's trouble, not the price's.
			if (!listPrice || signal.aborted || status === 401 || status === 403)
				throw error
			return { ...listPrice, currency: 'USD', live: false }
		}
	}

	/** Many requests for one model ask for its price once. */
	const priceOf = async (request: ProviderRequest, signal: AbortSignal) => {
		const endpoint = request.model
		const ts = now().getTime()
		const cached = priceCache.get(endpoint)
		if (cached && cached.expiresAt > ts) return await cached.price
		const apiKey = await readKey()
		const price = apiKey
			? readPrice(endpoint, apiKey, request.listPrice, signal)
			: Promise.resolve(null)
		priceCache.set(endpoint, { price, expiresAt: ts + PRICE_CACHE_TTL_MS })
		price.catch(() => priceCache.delete(endpoint))
		return await price
	}

	const prepare = async (
		request: ProviderRequest,
		signal: AbortSignal,
	): Promise<Prepared> => {
		const endpoint = request.model
		if (!isValidEndpoint(endpoint)) {
			throw new Error(`Invalid fal endpoint: ${endpoint}`)
		}
		const preparedRequest: PreparedFalRequest = {
			endpoint,
			input: request.input,
		}

		if (hasPricingSupplement(endpoint)) {
			const supplemented = supplementPricing(
				endpoint,
				request.input,
				request.files,
			)
			return {
				request: preparedRequest,
				price: supplemented
					? { quote: supplemented.quote, rateCard: supplemented.rateCard }
					: null,
			}
		}

		const unitPrice = await priceOf(request, signal)
		if (!unitPrice) return { request: preparedRequest, price: null }

		const rateCard = externalRateCard({
			endpoint,
			price: unitPrice,
			now: now(),
		})
		if (!rateCard) return { request: preparedRequest, price: null }

		const estimate = externalEstimate(
			rateCard,
			request.input,
			defaultsOf(request.inputSchema),
		)
		if (!estimate) return { request: preparedRequest, price: null }

		return {
			request: preparedRequest,
			price: {
				quote: quoteOf(
					rateCard,
					unitPrice.live ? estimate : { ...estimate, bound: 'estimate' },
				),
				rateCard,
			},
		}
	}

	const submit = async (
		prepared: PreparedRequest,
		turn: SubmitTurn,
	): Promise<Submitted> => {
		const { endpoint, input } = parsePrepared(prepared)
		const apiKey = await readKey()
		if (!apiKey) {
			return { kind: 'account', message: 'fal API key is missing' }
		}

		const resolved = await resolveInputFiles({
			endpoint,
			input,
			turn,
			apiKey,
			fetchImpl,
		})
		if (!resolved.ok) return resolved.submitted

		abortIfNeeded(turn.signal)

		// Prepare every value synchronously before the gate so zero awaits occur
		// between `turn.send(wire)` and starting the paid `fetch`.
		const wire: Wire = { endpoint, input: resolved.wireInput }
		const url = `${FAL_QUEUE_BASE}/${endpoint}`
		const body = JSON.stringify(resolved.sendInput)
		const headers = {
			Authorization: `Key ${apiKey}`,
			'Content-Type': 'application/json',
		}
		// Once sent, the request must never be aborted by `turn.signal`.
		const submitSignal = AbortSignal.timeout(SUBMIT_TIMEOUT_MS)

		turn.send(wire)
		let responsePromise: Promise<Response>
		try {
			responsePromise = fetchImpl(url, {
				method: 'POST',
				headers,
				body,
				signal: submitSignal,
				redirect: 'error',
			})
		} catch (error) {
			return { kind: 'unknown', reason: sanitizeError(error, apiKey) }
		}

		let response: Response
		try {
			response = await responsePromise
		} catch (error) {
			return { kind: 'unknown', reason: sanitizeError(error, apiKey) }
		}
		return await parseSubmitResponse(response, apiKey)
	}

	const poll = async (wire: Wire, ticket: Ticket, signal: AbortSignal) => {
		const statusUrl = ticket.statusUrl
		const responseUrl = ticket.responseUrl
		if (typeof statusUrl !== 'string' || typeof responseUrl !== 'string') {
			return {
				kind: 'no_answer' as const,
				reason: 'ticket is missing statusUrl or responseUrl',
			}
		}
		void wire
		let apiKey: string
		try {
			apiKey = await readKey()
		} catch (error) {
			return { kind: 'no_answer' as const, reason: sanitizeError(error) }
		}
		return await pollQueue(apiKey, statusUrl, responseUrl, {
			fetch: fetchImpl,
			signal,
		})
	}

	const measure: Provider['measure'] = (price, request, outcome) => {
		const usage = hasPricingSupplement(request.model)
			? measureSupplement(request.model, outcome, request.input, request.files)
			: externalMeasure(price.rateCard, price.quote.usage, outcome)
		return usage && costNanoUsd(price.rateCard, usage)
	}

	return {
		id: `fal:${account}`,
		prefix: 'fal',
		prepare,
		measure,
		submit,
		poll,
		recover: {
			kind: 'lookup',
			lookup: async (wire, sentAt, signal) => {
				const parsed = parseWire(wire)
				return await lookupRequests(
					await readKey(),
					parsed.endpoint,
					parsed.input,
					sentAt,
					{ fetch: fetchImpl, signal },
				)
			},
		},
		balance: async (signal) => {
			let apiKey: string
			try {
				apiKey = await readKey()
			} catch (error) {
				return { kind: 'account', message: sanitizeError(error) }
			}
			return await fetchBalance(apiKey, { fetch: fetchImpl, signal })
		},
	}
}
