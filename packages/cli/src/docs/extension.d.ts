/**
 * @file Write a provider for a vendor Pica does not have: one TypeScript file,
 * used in `pica.config.ts`. Start from the example in `extension.md`.
 */

/**
 * Setting types declared on an extension.
 * `'secret'` accepts `env:NAME`, `file:<path>`, `latch://…` or the value itself,
 * and is masked in every output.
 */
export type SettingKind = 'secret' | 'string' | 'number' | 'boolean'

/** Price precision returned by `price()`. */
export type PriceBound = 'exact' | 'upper' | 'estimate'

/**
 * Price in the vendor's own unit. Never convert credits to dollars yourself:
 * Pica multiplies `credits` by the account's `usdPerCredit` and freezes the rate
 * at submit. `0` means free ($0), not unpriced.
 */
export type ExtensionPrice =
	| { credits: number; bound: PriceBound }
	| { usd: number; bound: PriceBound }

/** Probed facts about an input file passed to `price()`. */
export type ExtensionFileFacts = {
	readonly sha256: string
	readonly mediaType?: string
	readonly bytes?: number
	readonly width?: number
	readonly height?: number
	readonly durationSec?: number
}

/** Input file handed to `upload()`. Each unique file is uploaded once per submit. */
export type ExtensionUploadFile = {
	readonly sha256: string
	readonly contentType: string
	readonly size: number
	readonly name: string
	bytes(): Promise<Uint8Array>
	blob(): Promise<{
		readonly size: number
		readonly type: string
		arrayBuffer(): Promise<ArrayBuffer>
	}>
}

/**
 * Free-read and upload HTTP client pinned to `baseUrl` with `headers` applied
 * and `redirect: 'error'`. Paths must be relative to `baseUrl` (no `https://`,
 * no `..`). Never call a paid submit endpoint through `http`.
 */
export type ExtensionHttp = {
	get(
		path: string,
		options?: {
			query?: Record<string, string | number | boolean | undefined>
			headers?: Record<string, string>
		},
	): Promise<unknown>
	/** A value may be the `ExtensionUploadFile` itself: name and type go with it. */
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

/**
 * How `answer()` classifies the paid submit response.
 * Anything unrecognised (`undefined` / `null`) becomes `unknown` (never retried).
 * HTTP 401 is handled by the base as `account`; HTTP 429 and 403 are NOT proof
 * of non-acceptance (proxies return them too) — match the vendor's own error code.
 */
export type ExtensionAnswer =
	| { kind: 'accepted'; id: string }
	| { kind: 'rejected'; message: string }
	| { kind: 'busy'; message: string }
	/**
	 * This account cannot serve it; the next one is asked. By default it is set
	 * aside for the rest of the run (a refused key). `scope: 'request'`: it only
	 * has too little left for this request, and is still asked for cheaper ones.
	 */
	| { kind: 'account'; message: string; scope?: 'request' }

/**
 * How `poll()` reports task state.
 * Return `undefined` for an unrecognised status: Pica treats it as `no_answer`,
 * never `failed` (a guessed failure would trigger paid fallback models).
 * Wrap every delivered file URL in `output(url)`. Report `credits` or `usd` in
 * the vendor's own unit; missing `credits` falls back to the quote.
 */
export type ExtensionPollResult =
	| { kind: 'waiting' }
	| { kind: 'failed'; message: string }
	| {
			kind: 'done'
			data: unknown
			credits?: number | null
			usd?: number | null
	  }

/** One vendor task returned by `find()`. The base compares `label` itself. */
export type ExtensionFindItem = {
	id: string
	label?: string | null
}

/** Account balance returned by `balance()`. */
export type ExtensionBalance = {
	credits?: number | null
	usd?: number | null
	plan?: string | null
}

/** One raw HTTP response pasted from the vendor's API document. */
export type ExtensionSampleResponse = {
	/** HTTP status code from the doc (defaults to 200). */
	status?: number
	/** Raw JSON response body from the doc. */
	body: unknown
}

/**
 * Example vendor responses pasted from the API doc for the offline self-check
 * (`pica config.check`, and once per process before the first paid request).
 * Every sample names what it is an example of; an omitted sample is reported as
 * `not_checked`, never as `passed`.
 */
export type ExtensionSamples = {
	/** Raw response body returned to `upload()`'s HTTP call. */
	upload?: unknown
	/** Raw submit responses tested against `answer()`. */
	answer?: {
		accepted?: ExtensionSampleResponse & { id?: string }
		rejected?: ExtensionSampleResponse | ExtensionSampleResponse[]
		busy?: ExtensionSampleResponse | ExtensionSampleResponse[]
		account?: ExtensionSampleResponse | ExtensionSampleResponse[]
	}
	/** Raw poll responses tested against `poll()`. */
	poll?: {
		waiting?: unknown
		done?: unknown
		failed?: unknown
		/** Vendor response when a job or its files expired (must map to `failed`). */
		expired?: unknown
		/** Optional second `done` response with refreshed URLs; otherwise derived from `done`. */
		refreshed?: unknown
	}
	/** Raw history response tested against `find()` and base label matching. */
	find?: {
		/** Raw JSON response body from the vendor's history endpoint. */
		body: unknown
		/** The example label string already present inside `body`. */
		label: string
		/** Optional expected task id for the matching item. */
		id?: string
	}
	/** Raw response body returned to `balance()`'s HTTP call. */
	balance?: unknown
}

/** One model declared by the extension. */
export type ExtensionModel = {
	/** Bare model id (without `<prefix>:`). */
	id: string
	name: string
	description?: string
	/** e.g. `'text-to-image'`, `'image-to-image'`, `'text-to-3d'`, `'image-to-3d'`, `'image-to-video'`. */
	task: string
	/**
	 * Native JSON Schema for parameters. Mark file inputs with `format: 'file'`
	 * (uploaded via `upload()`), or `format: 'uri'` if the vendor takes a plain URL string.
	 */
	input: Record<string, unknown>
	/**
	 * Optional JSON Schema for response (used by `spec(id)` and `makes`).
	 * Mark non-delivery links with `format: 'uri'` so self-check knows not to require `output()`.
	 */
	output?: Record<string, unknown>
	/**
	 * Valid example call; for a file input any URL will do, it is never fetched.
	 * When it sets only `required` fields, Pica computes
	 * `models.default_usd` from it.
	 */
	example?: Record<string, unknown>
	/** Quotes one request in `credits` or `usd` before submit. */
	price?: (args: {
		input: Record<string, unknown>
		files: Record<string, ExtensionFileFacts>
	}) => ExtensionPrice | null | undefined
}

export type ExtensionDefinition = {
	/** Permanent ledger prefix (`[a-z][a-z0-9-]*`; cannot be `fal`, `hf`, `pica`). */
	prefix: string
	name: string
	/** Account settings accepted by the returned factory (in addition to `account` and `usdPerCredit`). */
	settings?: Record<string, SettingKind>
	/** Base `http(s)://` URL; recorded in `wire` so recovery never queries another host. */
	baseUrl: string
	/** Builds request headers from resolved settings (secrets are already decrypted). */
	headers?: (settings: Record<string, unknown>) => Record<string, string>
	models: ExtensionModel[]
	/** Uploads one unique input file before the gate and returns the value placed into `input`. */
	upload?: (
		file: ExtensionUploadFile,
		ctx: { http: ExtensionHttp },
	) => Promise<unknown>
	/**
	 * Synchronously builds the paid request `{ path, json }`.
	 * The base sends the POST itself, once, with timeout and `redirect: 'error'`.
	 * Must be deterministic and must NOT set `label` (the base writes `attemptId`).
	 */
	submit: (args: { model: string; input: Record<string, unknown> }) => {
		path: string
		json: Record<string, unknown>
	}
	/**
	 * Top-level request JSON field where Pica writes `attemptId` (never an
	 * idempotency key; used by `find()` to recover a lost submit answer).
	 * Required when `find` is provided.
	 */
	label?: string
	/** Classifies HTTP 2xx and 4xx (other than 401) responses to the paid submit. */
	answer: (args: {
		status: number
		body: unknown
	}) => ExtensionAnswer | null | undefined
	/** Reads task state and result by vendor ticket `id`; also re-called when a download URL expires. */
	poll: (
		args: { id: string },
		ctx: { http: ExtensionHttp },
	) => Promise<ExtensionPollResult | null | undefined>
	/**
	 * Lists vendor tasks with their labels so the base can recover a lost submit
	 * answer. `sentAt` is when that request was sent: ask for a window around it,
	 * not up to now (the self-check passes 1970). Throw when the vendor's answer
	 * is not a list: an empty one says the task was not found.
	 */
	find?: (
		args: { sentAt: Date },
		ctx: { http: ExtensionHttp },
	) => Promise<readonly ExtensionFindItem[]>
	/** Optional free balance read shown in `pica query --sql "SELECT * FROM accounts"` and `config.check`. */
	balance?: (ctx: {
		http: ExtensionHttp
	}) => Promise<ExtensionBalance | null | undefined>
	/** Raw vendor responses from the API doc for the offline self-check. */
	samples?: ExtensionSamples
}

type OutputMark = { readonly url: string }

/**
 * Marks a delivered file URL anywhere inside `poll()`'s `done.data`, lists
 * included (`urls.map((url) => output(url))`), so Pica downloads,
 * probes and stores it as a `File` (and refreshes it on 401/403/404/410).
 */
export declare function output(
	url: string,
	options?: { contentType?: string; extra?: Record<string, unknown> },
): OutputMark

/**
 * Defines a provider extension and returns the account factory used in
 * `pica.config.ts`. A whole one, and how to check it: `pica @doc.peek extension.md`.
 */
export declare function defineProvider(
	definition: ExtensionDefinition,
): (account?: Record<string, unknown>) => { kind: string; account: string }
