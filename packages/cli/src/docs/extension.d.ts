/**
 * @file HTTP or MCP provider extension in one TS file. Start from `extension.md`.
 */
import type * as valibot from 'valibot'

/** `'secret'` accepts `env:`, `file:`, `latch://` or raw value, masked everywhere. */
export type SettingKind = 'secret' | 'string' | 'number' | 'boolean'

export type PriceBound = 'exact' | 'upper' | 'estimate'

/** Vendor's own unit (never convert credits to USD). `0` is $0, not unpriced. */
export type ExtensionPrice =
	| { credits: number; bound: PriceBound }
	| { usd: number; bound: PriceBound }

export type ExtensionFileFacts = {
	readonly sha256: string
	readonly mediaType?: string
	readonly bytes?: number
	readonly width?: number
	readonly height?: number
	readonly durationSec?: number
}

/** Input file handed to `upload()`. Uploaded once per unique file per submit. */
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

/** Free-read/upload HTTP client pinned to `baseUrl`, `redirect: 'error'`, relative paths only. */
export type ExtensionHttp = {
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

/** Calls one free tool in `mcp.free`; rejects unlisted tools, throws on tool error. */
export type ExtensionMcp = (
	tool: string,
	input?: Record<string, unknown>,
) => Promise<unknown>

/** Uploads one input file via PUT to a public https URL (`redirect: 'error'`, no auth). */
export type ExtensionPut = (
	url: string,
	file: ExtensionUploadFile,
	headers?: Record<string, string>,
) => Promise<void>

/**
 * Paid submit classification. Unrecognised -> `unknown` (never retried).
 * HTTP 401 is `account`; 429/403 are NOT proof — match the vendor's own code.
 */
export type ExtensionAnswer =
	| { kind: 'accepted'; id: string }
	| { kind: 'rejected'; message: string }
	| { kind: 'busy'; message: string }
	/** `scope: 'request'`: too little left for this job only. */
	| { kind: 'account'; message: string; scope?: 'request' }

export type McpAnswerReply =
	| { ok: true; value: unknown }
	| { ok: false; message: string }

/**
 * `poll()` state. Unrecognised -> `undefined` (`no_answer`, never `failed`).
 * Use `no_answer` when a paid job finished but a post-step (e.g. export) failed.
 * Wrap every delivered file URL in `output(url)`.
 */
export type ExtensionPollResult =
	| { kind: 'waiting' }
	| { kind: 'failed'; message: string }
	| { kind: 'no_answer'; message: string }
	| {
			kind: 'done'
			data: unknown
			credits?: number | null
			usd?: number | null
	  }

export type ExtensionFindItem = { id: string; label?: string | null }
export type ExtensionBalance = {
	credits?: number | null
	usd?: number | null
	plan?: string | null
}
export type ExtensionSampleResponse = { status?: number; body: unknown }

type AnswerSamples<T> = {
	accepted?: T & { id?: string }
	rejected?: T | T[]
	busy?: T | T[]
	account?: T | T[]
}

export type ExtensionSamples = {
	upload?: unknown
	answer?: AnswerSamples<ExtensionSampleResponse>
	poll?: {
		waiting?: unknown
		done?: unknown
		failed?: unknown
		expired?: unknown
		refreshed?: unknown
	}
	find?: { body: unknown; label: string; id?: string }
	balance?: unknown
}

/** One mocked MCP call in `samples`: matched strictly by `tool` + `input`. */
export type McpSampleCall = {
	tool: string
	input: Record<string, unknown>
} & ({ value: unknown; error?: never } | { error: string; value?: never })

export type McpPollSample = { id: string; calls: readonly McpSampleCall[] }

/** MCP offline self-check samples (unmatched tool calls fail immediately). */
export type McpExtensionSamples = {
	upload?: readonly McpSampleCall[]
	answer?: AnswerSamples<McpAnswerReply>
	poll?: {
		waiting?: McpPollSample
		exporting?: McpPollSample
		done?: McpPollSample
		failed?: McpPollSample
		expired?: McpPollSample
		exportFailed?: McpPollSample
		refreshed?: McpPollSample
	}
	lookup?: {
		found?: {
			label: string
			tool: string
			id: string
			calls: readonly McpSampleCall[]
		}
		missing?: { label: string; tool: string; calls: readonly McpSampleCall[] }
	}
	find?: { label: string; id?: string; calls: readonly McpSampleCall[] }
	balance?: readonly McpSampleCall[]
}

export type FileSchema = valibot.BaseSchema<
	string | { readonly $file: string },
	string,
	valibot.StringIssue
>

export type ExtensionSchema = valibot.GenericSchema | Record<string, unknown>

type ModelInput<T extends ExtensionSchema> = [T] extends [valibot.GenericSchema]
	? valibot.InferInput<T>
	: Record<string, unknown>

type BaseModel<TInput extends ExtensionSchema> = {
	id: string
	name: string
	description?: string
	task: string
	/** Valibot (`v.object`, `file()`, `v.pipe(v.string(), v.url())`) or JSON Schema. */
	input: TInput
	/** Non-delivery links: `v.pipe(v.string(), v.url())` (`format: 'uri'`). */
	output?: ExtensionSchema
	example?: Record<string, unknown>
	/** Quotes in `credits` or `usd`. Valibot types `input` via `v.InferInput`. */
	price?: (args: {
		input: ModelInput<TInput>
		files: Record<string, ExtensionFileFacts>
	}) => ExtensionPrice | null | undefined
}

export type ExtensionModel<TInput extends ExtensionSchema = ExtensionSchema> =
	BaseModel<TInput> & { tool?: never }

export type McpExtensionModel<
	TInput extends ExtensionSchema = ExtensionSchema,
> = BaseModel<TInput> & {
	/** Paid MCP tool name (must not appear in `mcp.free`). */
	tool: string
}

/** MCP channel config; login belongs to `mcpx`. */
export type McpExtensionConfig = {
	server: string
	/** Shown in setup hints only. */
	url: string
	/** Free read run by `config.check` and before every paid submit. */
	probe: { tool: string; input?: Record<string, unknown> }
	/** Free tools callable from `upload`, `poll`, `lookup`/`find`, `balance`. */
	free: readonly string[]
}

type BaseDef = {
	prefix: string
	name: string
	/** Top-level JSON field where Pica writes `attemptId`. Required with `find`/`lookup`. */
	label?: string
}

type Recovery<Ctx, LookupArgs> =
	| {
			find?: (
				args: { sentAt: Date },
				ctx: Ctx,
			) => Promise<readonly ExtensionFindItem[]>
			lookup?: never
	  }
	| {
			/** Exact lookup by `label`; return `null` when absent (never resends). */
			lookup?: (
				args: LookupArgs,
				ctx: Ctx,
			) => Promise<{ id: string } | null | undefined>
			find?: never
	  }

export type HttpExtensionDefinition<
	TModels extends readonly ExtensionSchema[] = readonly ExtensionSchema[],
> = BaseDef & {
	settings?: Record<string, SettingKind>
	baseUrl: string
	mcp?: never
	headers?: (settings: Record<string, unknown>) => Record<string, string>
	models: { [K in keyof TModels]: ExtensionModel<TModels[K]> }
	upload?: (
		file: ExtensionUploadFile,
		ctx: { http: ExtensionHttp },
	) => Promise<unknown>
	submit: (args: { model: string; input: Record<string, unknown> }) => {
		path: string
		json: Record<string, unknown>
	}
	answer: (args: {
		status: number
		body: unknown
	}) => ExtensionAnswer | null | undefined
	poll: (
		args: { id: string },
		ctx: { http: ExtensionHttp },
	) => Promise<ExtensionPollResult | null | undefined>
	balance?: (ctx: {
		http: ExtensionHttp
	}) => Promise<ExtensionBalance | null | undefined>
	samples?: ExtensionSamples
} & Recovery<{ http: ExtensionHttp }, { label: string }>

export type McpExtensionDefinition<
	TModels extends readonly ExtensionSchema[] = readonly ExtensionSchema[],
> = BaseDef & {
	mcp: McpExtensionConfig
	baseUrl?: never
	headers?: never
	settings?: never
	models: { [K in keyof TModels]: McpExtensionModel<TModels[K]> }
	upload?: (
		file: ExtensionUploadFile,
		ctx: { mcp: ExtensionMcp; put: ExtensionPut },
	) => Promise<unknown>
	submit: (args: {
		model: string
		input: Record<string, unknown>
	}) => Record<string, unknown>
	answer: (reply: McpAnswerReply) => ExtensionAnswer | null | undefined
	poll: (
		args: { id: string },
		ctx: { mcp: ExtensionMcp },
	) => Promise<ExtensionPollResult | null | undefined>
	balance?: (ctx: {
		mcp: ExtensionMcp
	}) => Promise<ExtensionBalance | null | undefined>
	samples?: McpExtensionSamples
} & Recovery<{ mcp: ExtensionMcp }, { label: string; tool: string }>

export type ExtensionDefinition<
	TModels extends readonly ExtensionSchema[] = readonly ExtensionSchema[],
> = HttpExtensionDefinition<TModels> | McpExtensionDefinition<TModels>

type OutputMark = { readonly url: string }

/** Valibot namespace provided by Pica (no external deps needed). */
export * as v from 'valibot'

/** Declares a file input or delivered file output (`format: 'file'`). */
export declare function file(description?: string): FileSchema

/** Marks a delivered file URL anywhere in `poll()`'s `done.data` (lists included). */
export declare function output(
	url: string,
	options?: { contentType?: string; extra?: Record<string, unknown> },
): OutputMark

/** Defines an HTTP or MCP extension; example in `extension.md`. */
export declare function defineProvider<
	const TModels extends readonly ExtensionSchema[],
>(
	definition: HttpExtensionDefinition<TModels>,
): (account?: Record<string, unknown>) => { kind: string; account: string }
export declare function defineProvider<
	const TModels extends readonly ExtensionSchema[],
>(
	definition: McpExtensionDefinition<TModels>,
): (account: { account: string; usdPerCredit?: number }) => {
	kind: string
	account: string
}
