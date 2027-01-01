import type { InputFile, Submitted } from '@celados/pica-core/provider'
import type { Task } from '@celados/pica-core/types'

import { isRecord } from '@celados/pica-core/pointer'

import type {
	ExtensionAnswer,
	ExtensionBalance,
	ExtensionCatalog,
	HttpExtensionDefinition,
	ExtensionFileFacts,
	ExtensionFindItem,
	ExtensionHttp,
	ExtensionMcp,
	ExtensionPollResult,
	ExtensionPrice,
	ExtensionPut,
	ExtensionSamples,
	McpAnswerReply,
	McpExtensionConfig,
	McpExtensionSamples,
	ExtensionUploadFile as PublicUploadFile,
	SettingKind,
} from '../docs/extension.d.ts'
import type { VendorAccount } from '../vendors/vendor.ts'

import { mask } from '../secrets.ts'
import { ExtensionNetworkError } from './errors.ts'

export const SUBMIT_TIMEOUT_MS = 30_000
export const READ_TIMEOUT_MS = 30_000
export const UPLOAD_TIMEOUT_MS = 120_000
export const SECRET_TIMEOUT_MS = 30_000

const UPLOAD_FILE_MARK = Symbol('pica.extension.uploadFile')

export type ExtensionModelDef = {
	readonly id: string
	readonly name: string
	readonly description: string
	readonly task: Task
	readonly unitPrice?: number
	readonly unit?: string
	/** Paid MCP tool name (present on MCP extensions only). */
	readonly tool?: string
	readonly input: Record<string, unknown>
	readonly output?: Record<string, unknown>
	readonly example?: Record<string, unknown>
	readonly price?: (args: {
		input: Record<string, unknown>
		files: Record<string, ExtensionFileFacts>
	}) => ExtensionPrice | null | undefined
}

type ExtensionUploadFile = Omit<PublicUploadFile, 'blob'> & {
	readonly [UPLOAD_FILE_MARK]: true
	blob(): Promise<Blob>
}

export type ValidatedHttpExtensionDef = {
	readonly transport: 'http'
	readonly prefix: string
	readonly name: string
	readonly settings: Readonly<Record<string, SettingKind>>
	readonly baseUrl: string
	readonly headers?: (
		settings: Record<string, unknown>,
	) => Record<string, string>
	readonly catalog?: ExtensionCatalog
	readonly quote?: HttpExtensionDefinition['quote']
	readonly models: readonly ExtensionModelDef[]
	readonly upload?: (
		file: PublicUploadFile,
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
	readonly lookup?: (
		args: { label: string },
		ctx: { http: ExtensionHttp },
	) => Promise<{ id: string } | null | undefined>
	readonly balance?: (ctx: {
		http: ExtensionHttp
	}) => Promise<ExtensionBalance | null | undefined>
	readonly samples?: ExtensionSamples
}

export type ValidatedMcpExtensionDef = {
	readonly transport: 'mcp'
	readonly prefix: string
	readonly name: string
	readonly settings: Readonly<Record<string, SettingKind>>
	readonly mcp: {
		readonly server: string
		readonly url: string
		readonly probe: {
			readonly tool: string
			readonly input: Record<string, unknown>
		}
		readonly free: ReadonlySet<string>
		readonly freeList: readonly string[]
	} & Pick<McpExtensionConfig, 'server' | 'url'>
	readonly models: readonly ExtensionModelDef[]
	readonly upload?: (
		file: PublicUploadFile,
		ctx: { mcp: ExtensionMcp; put: ExtensionPut },
	) => Promise<unknown>
	readonly submit: (args: {
		model: string
		input: Record<string, unknown>
	}) => Record<string, unknown>
	readonly label?: string
	readonly answer: (reply: McpAnswerReply) => ExtensionAnswer | null | undefined
	readonly poll: (
		args: { id: string },
		ctx: { mcp: ExtensionMcp },
	) => Promise<ExtensionPollResult | null | undefined>
	readonly find?: (
		args: { sentAt: Date },
		ctx: { mcp: ExtensionMcp },
	) => Promise<readonly ExtensionFindItem[]>
	readonly lookup?: (
		args: { label: string; tool: string },
		ctx: { mcp: ExtensionMcp },
	) => Promise<{ id: string } | null | undefined>
	readonly balance?: (ctx: {
		mcp: ExtensionMcp
	}) => Promise<ExtensionBalance | null | undefined>
	readonly samples?: McpExtensionSamples
}

export type ValidatedExtensionDef =
	| ValidatedHttpExtensionDef
	| ValidatedMcpExtensionDef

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

export const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error)

export function sanitize(error: unknown, secrets: readonly string[]): string {
	let text = messageOf(error)
	for (const secret of secrets) {
		if (secret.length > 0) text = text.replaceAll(secret, '[secret]')
	}
	return mask(text)
}

export function isAbortError(error: unknown, signal: AbortSignal): boolean {
	if (signal.aborted) return true
	return error instanceof DOMException && error.name === 'AbortError'
}

export function abortIfNeeded(signal: AbortSignal): void {
	if (signal.aborted) {
		throw signal.reason ?? new DOMException('Aborted', 'AbortError')
	}
}

export function combineSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs)
	return signal ? AbortSignal.any([signal, timeout]) : timeout
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		'then' in value &&
		typeof (value as { then?: unknown }).then === 'function'
	)
}

export function isNonNegativeFinite(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function isUploadFile(value: unknown): value is ExtensionUploadFile {
	return (
		typeof value === 'object' &&
		value !== null &&
		UPLOAD_FILE_MARK in value &&
		(value as Record<PropertyKey, unknown>)[UPLOAD_FILE_MARK] === true
	)
}

export function makeUploadFile(inputFile: InputFile): ExtensionUploadFile {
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

export function parseAnswer(
	answered: unknown,
	context: string,
	secrets: readonly string[],
): Submitted {
	if (!isRecord(answered) || typeof answered.kind !== 'string') {
		return { kind: 'unknown', reason: `Unrecognised response (${context})` }
	}
	switch (answered.kind) {
		case 'accepted':
			if (typeof answered.id === 'string' && answered.id.length > 0) {
				return { kind: 'accepted', ticket: { id: answered.id } }
			}
			return {
				kind: 'unknown',
				reason: `Invalid accepted id in response (${context})`,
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
				reason: `Invalid rejected answer (${context})`,
			}
		case 'busy':
			if (typeof answered.message === 'string') {
				return { kind: 'busy', message: sanitize(answered.message, secrets) }
			}
			return {
				kind: 'unknown',
				reason: `Invalid busy answer (${context})`,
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
				reason: `Invalid account answer (${context})`,
			}
		default:
			return {
				kind: 'unknown',
				reason: `Unrecognised answer kind "${answered.kind}" (${context})`,
			}
	}
}

/** Matches a raw `find()` array against `expectedLabel`; exactly one match or none. */
export function matchFindItems(
	prefix: string,
	items: unknown,
	expectedLabel: string,
): { id: string }[] {
	if (!Array.isArray(items)) {
		throw new Error(`Extension "${prefix}" find() must return an array.`)
	}
	const matches: { id: string }[] = []
	for (const item of items) {
		if (!isRecord(item)) continue
		if (typeof item.id !== 'string' || item.id.length === 0) continue
		if (typeof item.label !== 'string' || item.label !== expectedLabel) continue
		matches.push({ id: item.id })
	}
	// Exactly one matching label, or stay unknown.
	return matches.length === 1 ? matches : []
}

/** Normalizes a raw `lookup()` return value into 0 or 1 ticket (null/empty -> stay unknown). */
export function parseLookupItem(raw: unknown): { id: string }[] {
	if (raw === null || raw === undefined) return []
	if (isRecord(raw) && typeof raw.id === 'string' && raw.id.length > 0) {
		return [{ id: raw.id }]
	}
	return []
}
