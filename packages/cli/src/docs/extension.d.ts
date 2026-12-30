/**
 * @file Write a provider for a vendor Pica does not have: one TypeScript file,
 * used in `pica.config.ts`. Start from the example in `extension.md`.
 */
import type * as valibot from 'valibot'

/** `'secret'` accepts `env:NAME`, `file:<path>`, `latch://…` or raw value, masked in all output. */
export type SettingKind = 'secret' | 'string' | 'number' | 'boolean'

/** Price precision returned by `price()`. */
export type PriceBound = 'exact' | 'upper' | 'estimate'

/**
 * Price in vendor's own unit. Never convert credits to USD yourself: Pica
 * multiplies `credits` by `usdPerCredit` and freezes the rate at submit. `0` is $0.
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
 * Free-read/upload HTTP client pinned to `baseUrl` with `headers` and
 * `redirect: 'error'`. Paths must be relative (no `https://`, no `..`).
 * Never call a paid submit endpoint through `http`.
 */
export type ExtensionHttp = {
	get(
		path: string,
		options?: {
			query?: Record<string, string | number | boolean | undefined>
			headers?: Record<string, string>
		},
	): Promise<unknown>
	/** A value may be `ExtensionUploadFile` itself: name and type go with it. */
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
 * Classifies the paid submit response. Unrecognised (`undefined`/`null`) is
 * `unknown` (never retried). 401 is handled as `account`; 429 and 403 are NOT
 * proof of non-acceptance (proxies return them) — match the vendor's own code.
 */
export type ExtensionAnswer =
	| { kind: 'accepted'; id: string }
	| { kind: 'rejected'; message: string }
	| { kind: 'busy'; message: string }
	/**
	 * Account cannot serve this request; next account is tried. Default: set aside
	 * for the run (refused key). `scope: 'request'`: too little left for this job
	 * only; still tried for cheaper ones.
	 */
	| { kind: 'account'; message: string; scope?: 'request' }

/**
 * Task state from `poll()`. Unrecognised status -> return `undefined` (`no_answer`,
 * never `failed`). Wrap every delivered file URL in `output(url)`. Report
 * `credits` or `usd` in vendor's unit; missing `credits` falls back to the quote.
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

/** One vendor task from `find()`. Base compares `label` itself. */
export type ExtensionFindItem = {
	id: string
	label?: string | null
}

/** Account balance from `balance()`. */
export type ExtensionBalance = {
	credits?: number | null
	usd?: number | null
	plan?: string | null
}

/** One raw HTTP response pasted from the vendor's API document. */
export type ExtensionSampleResponse = {
	/** HTTP status (defaults to 200). */
	status?: number
	body: unknown
}

/**
 * Example responses from the vendor doc for offline self-check
 * (`pica config.check "{ offline: true }"`, and once per process before the
 * first paid submit). Omitted samples are `not_checked`, never `passed`.
 */
export type ExtensionSamples = {
	upload?: unknown
	answer?: {
		accepted?: ExtensionSampleResponse & { id?: string }
		rejected?: ExtensionSampleResponse | ExtensionSampleResponse[]
		busy?: ExtensionSampleResponse | ExtensionSampleResponse[]
		account?: ExtensionSampleResponse | ExtensionSampleResponse[]
	}
	poll?: {
		waiting?: unknown
		done?: unknown
		failed?: unknown
		/** Expired job/files response (must map to `failed`). */
		expired?: unknown
		/** Optional second `done` with refreshed URLs; otherwise derived from `done`. */
		refreshed?: unknown
	}
	find?: {
		body: unknown
		/** Example label string already present inside `body`. */
		label: string
		id?: string
	}
	balance?: unknown
}

/** Valibot schema returned by `file()` (converts to `{ type: 'string', format: 'file' }`). */
export type FileSchema = valibot.BaseSchema<
	string | { readonly $file: string },
	string,
	valibot.StringIssue
>

/** Valibot schema (converted to JSON Schema at load) or plain JSON Schema object. */
export type ExtensionSchema = valibot.GenericSchema | Record<string, unknown>

type ModelInput<T extends ExtensionSchema> = [T] extends [valibot.GenericSchema]
	? valibot.InferInput<T>
	: Record<string, unknown>

/** One model declared by the extension. */
export type ExtensionModel<TInput extends ExtensionSchema = ExtensionSchema> = {
	/** Bare model id (without `<prefix>:`). */
	id: string
	name: string
	description?: string
	/** e.g. `'text-to-image'`, `'image-to-image'`, `'text-to-3d'`, `'image-to-3d'`, `'image-to-video'`. */
	task: string
	/**
	 * Parameters as Valibot (`v.object`, `file()`, `v.pipe(v.string(), v.url())`
	 * for non-upload URLs) or plain JSON Schema (`format: 'file'` / `'uri'`).
	 * Declarative only: no `transform` or async; `v.optional(x, def)` never fills requests.
	 */
	input: TInput
	/**
	 * Optional response schema (Valibot or JSON Schema) for `spec(id)` and `makes`.
	 * Mark non-delivery links with `v.pipe(v.string(), v.url())` (`format: 'uri'`).
	 */
	output?: ExtensionSchema
	/** Valid example call (file fields take any URL, never fetched). Required-only fills `default_usd`. */
	example?: Record<string, unknown>
	/** Quotes in `credits` or `usd`. Valibot schemas type `input` via `v.InferInput`. */
	price?: (args: {
		input: ModelInput<TInput>
		files: Record<string, ExtensionFileFacts>
	}) => ExtensionPrice | null | undefined
}

export type ExtensionDefinition<
	TModels extends readonly ExtensionSchema[] = readonly ExtensionSchema[],
> = {
	/** Permanent ledger prefix (`[a-z][a-z0-9-]*`; not `fal`, `hf`, `pica`). */
	prefix: string
	name: string
	/** Account settings accepted by the returned factory (besides `account`, `usdPerCredit`). */
	settings?: Record<string, SettingKind>
	/** Base `http(s)://` URL; stored in `wire` so recovery never queries another host. */
	baseUrl: string
	headers?: (settings: Record<string, unknown>) => Record<string, string>
	models: { [K in keyof TModels]: ExtensionModel<TModels[K]> }
	/** Uploads one unique input file before the gate; return value goes into `input`. */
	upload?: (
		file: ExtensionUploadFile,
		ctx: { http: ExtensionHttp },
	) => Promise<unknown>
	/**
	 * Synchronously builds `{ path, json }`. Base sends POST once with timeout and
	 * `redirect: 'error'`. Must be deterministic and must NOT set `label`.
	 */
	submit: (args: { model: string; input: Record<string, unknown> }) => {
		path: string
		json: Record<string, unknown>
	}
	/** Top-level JSON field where Pica writes `attemptId` (not idempotency). Required with `find`. */
	label?: string
	/** Classifies HTTP 2xx and 4xx (except 401) paid submit responses. */
	answer: (args: {
		status: number
		body: unknown
	}) => ExtensionAnswer | null | undefined
	/** Reads task state/result by vendor `id`; re-called when a download URL expires. */
	poll: (
		args: { id: string },
		ctx: { http: ExtensionHttp },
	) => Promise<ExtensionPollResult | null | undefined>
	/**
	 * Lists vendor tasks with labels to recover a lost submit answer. Query a
	 * window around `sentAt`, not up to now (self-check passes 1970). Throw on
	 * bad response: an empty list means not found.
	 */
	find?: (
		args: { sentAt: Date },
		ctx: { http: ExtensionHttp },
	) => Promise<readonly ExtensionFindItem[]>
	balance?: (ctx: {
		http: ExtensionHttp
	}) => Promise<ExtensionBalance | null | undefined>
	samples?: ExtensionSamples
}

type OutputMark = { readonly url: string }

/** Valibot namespace provided by Pica so extensions need no dependencies. */
export * as v from 'valibot'

/** Declares a file input or delivered file output (`{ type: 'string', format: 'file' }`). */
export declare function file(description?: string): FileSchema

/**
 * Marks a delivered file URL anywhere in `poll()`'s `done.data` (lists included)
 * so Pica downloads, probes, stores it as `File` and refreshes on 401/403/404/410.
 */
export declare function output(
	url: string,
	options?: { contentType?: string; extra?: Record<string, unknown> },
): OutputMark

/**
 * Defines a provider extension and returns the account factory for
 * `pica.config.ts`. Example and check flow: `pica @doc.peek extension.md`.
 */
export declare function defineProvider<
	const TModels extends readonly ExtensionSchema[],
>(
	definition: ExtensionDefinition<TModels>,
): (account?: Record<string, unknown>) => { kind: string; account: string }
