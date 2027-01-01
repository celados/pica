/** @file HTTP and MCP extensions. See `extension.md`. */
import type * as valibot from 'valibot'

type Fields = Record<string, unknown>

/** Masked value, env:, file: or latch://. */
export type SettingKind = 'secret' | 'string' | 'number' | 'boolean'

export type PriceBound = 'exact' | 'upper' | 'estimate'

/** Vendor units. Zero is free. */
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

/** Once per distinct file per submit. */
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

/** Free reads/uploads. Relative to baseUrl, no redirects. */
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
		fields: Fields,
		options?: { headers?: Record<string, string> },
	): Promise<unknown>
	postJson(
		path: string,
		body: unknown,
		options?: { headers?: Record<string, string> },
	): Promise<unknown>
}

/** Only mcp.free tools. Errors throw. */
export type ExtensionMcp = (tool: string, input?: Fields) => Promise<unknown>

/** Public HTTPS, no auth or redirects. */
export type ExtensionPut = (
	url: string,
	file: ExtensionUploadFile,
	headers?: Record<string, string>,
) => Promise<void>

/** Unknown → never retry. HTTP 401 → account. For 429/403 check vendor code. */
export type ExtensionAnswer =
	| { kind: 'accepted'; id: string }
	| { kind: 'rejected'; message: string }
	| { kind: 'busy'; message: string }
	/** Insufficient for this job only. */
	| { kind: 'account'; message: string; scope?: 'request' }

export type McpAnswerReply =
	| { ok: true; value: unknown }
	| { ok: false; message: string }

/** Unknown replies and failed exports → no_answer. Mark files with output(). */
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

/** Exact tool + input match. */
export type McpSampleCall = {
	tool: string
	input: Fields
} & ({ value: unknown; error?: never } | { error: string; value?: never })

export type McpPollSample = { id: string; calls: readonly McpSampleCall[] }

/** Unmatched calls fail. */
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

export type ExtensionSchema = valibot.GenericSchema | Fields

type ModelInput<T extends ExtensionSchema> = [T] extends [valibot.GenericSchema]
	? valibot.InferInput<T>
	: Fields

type BaseModel<TInput extends ExtensionSchema> = {
	id: string
	name: string
	description?: string
	task: string
	/** Valibot or JSON Schema. */
	input: TInput
	/** Non-file links use format: uri. */
	output?: ExtensionSchema
	example?: Fields
	/** Infers Valibot input. */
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
	/** Paid tool, outside mcp.free. */
	tool: string
}

/** Login via mcpx. */
export type McpExtensionConfig = {
	server: string
	/** Hints only. */
	url: string
	/** Free check before submit. */
	probe: { tool: string; input?: Fields }
	/** Allowed free tools. */
	free: readonly string[]
}

type BaseDef = {
	prefix: string
	name: string
	/** Pica writes attemptId here. Required for find/lookup. */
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
			/** Exact label match, null if absent. */
			lookup?: (
				args: LookupArgs,
				ctx: Ctx,
			) => Promise<{ id: string } | null | undefined>
			find?: never
	  }

/** JSON only. Unit price is for discovery. */
export type CatalogEntry = Omit<BaseModel<Fields>, 'price' | 'output'> & {
	output?: Fields
} & ({ unitPrice: number; unit: string } | { unitPrice?: never; unit?: never })

/** File/URL holds CatalogEntry[]. Only free reads in collect(). */
export type ExtensionCatalog =
	| { file: string }
	| { url: string; ttlMs?: number }
	| {
			/** Non-secret cache version for this collector and visibility scope. */
			key: string
			ttlMs?: number
			collect(ctx: { http: ExtensionHttp }): Promise<readonly CatalogEntry[]>
	  }

export type HttpExtensionDefinition<
	TModels extends readonly ExtensionSchema[] = readonly ExtensionSchema[],
> = BaseDef & {
	settings?: Record<string, SettingKind>
	baseUrl: string
	mcp?: never
	headers?: (settings: Fields) => Record<string, string>
	/** Free per-account quote. Overrides price(). */
	quote?: (
		args: {
			model: string
			input: Fields
			files: Record<string, ExtensionFileFacts>
			listPrice: { unitPrice: number; unit: string } | null
		},
		ctx: { http: ExtensionHttp },
	) => Promise<ExtensionPrice | null>
	upload?: (
		file: ExtensionUploadFile,
		ctx: { http: ExtensionHttp },
	) => Promise<unknown>
	submit: (args: { model: string; input: Fields }) => {
		path: string
		json: Fields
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
} & Recovery<{ http: ExtensionHttp }, { label: string }> &
	(
		| {
				models: { [K in keyof TModels]: ExtensionModel<TModels[K]> }
				catalog?: never
		  }
		| { catalog: ExtensionCatalog; models?: never }
	)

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
	submit: (args: { model: string; input: Fields }) => Fields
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

/** Bundled Valibot. */
export * as v from 'valibot'

/** Input or delivered file. */
export declare function file(description?: string): FileSchema

/** Mark file URLs in done.data. */
export declare function output(
	url: string,
	options?: { contentType?: string; extra?: Fields },
): OutputMark

/** See extension.md. */
export declare function defineProvider<
	const TModels extends readonly ExtensionSchema[],
>(
	definition: HttpExtensionDefinition<TModels>,
): (account?: Fields) => { kind: string; account: string }
export declare function defineProvider<
	const TModels extends readonly ExtensionSchema[],
>(
	definition: McpExtensionDefinition<TModels>,
): (account: { account: string; usdPerCredit?: number }) => {
	kind: string
	account: string
}
