import { canonical } from '@celados/pica-core/canonical'
import { extractFields } from '@celados/pica-core/catalog'
import { isRecord } from '@celados/pica-core/pointer'
import { validateSchema } from '@celados/pica-core/schema'

import type {
	ExtensionFileFacts,
	ExtensionHttp,
	ExtensionPrice,
	ExtensionSampleResponse,
	ExtensionUploadFile,
	PriceBound,
} from '../docs/extension.d.ts'
import type { ExtensionModelDef, ValidatedExtensionDef } from './adapter.ts'

import { mask } from '../secrets.ts'
import { ExtensionAuthorError } from './errors.ts'
import { isOutputMark } from './output.ts'

export const VALID_BOUNDS: readonly PriceBound[] = [
	'exact',
	'upper',
	'estimate',
]
export const ANSWER_KINDS = ['accepted', 'rejected', 'busy', 'account'] as const
export const POLL_KINDS = ['waiting', 'done', 'failed'] as const
export const SAMPLE_ANSWER_KEYS = [
	'accepted',
	'rejected',
	'busy',
	'account',
] as const
export const SAMPLE_POLL_KEYS = [
	'waiting',
	'done',
	'failed',
	'expired',
	'refreshed',
] as const

const VALID_BOUND_SET: ReadonlySet<string> = new Set(VALID_BOUNDS)

type SelfCheckFailure = {
	readonly check: string
	readonly message: string
}

export type SelfCheckReport = {
	readonly prefix: string
	readonly ok: boolean
	readonly passed: readonly string[]
	readonly notChecked: readonly string[]
	readonly failed: readonly SelfCheckFailure[]
}

const SYNTHETIC_SECRET_BASE = 'pica-self-check-secret-9f8e7d6c5b4a'

const FILE_FIELD_EXACT = new Set([
	'image',
	'file',
	'video',
	'audio',
	'mask',
	'photo',
	'picture',
	'mesh',
	'avatar',
	'portrait',
	'init_image',
	'source_image',
	'reference_image',
	'input_image',
	'control_image',
	'mask_image',
	'start_image',
	'end_image',
	'first_frame',
	'last_frame',
	'input_video',
	'source_video',
	'input_audio',
	'source_audio',
	'input_file',
	'source_file',
])

const FILE_FIELD_SUFFIX_RE =
	/(?:_url|_uri|_file|_image|_video|_audio|_mask|_photo|_mesh|Url|Uri|File|Image|Video|Audio|Mask)$/u
const NON_FILE_URL_RE = /(?:webhook|callback|notify|redirect|return)/iu

const SIGNED_QUERY_KEYS = new Set([
	'signature',
	'sig',
	'x-amz-signature',
	'x-goog-signature',
	'x-oss-signature',
	'token',
	'expires',
	'exp',
	'policy',
	'credential',
	'x-amz-credential',
	'auth',
	'awsaccesskeyid',
	'se',
	'sp',
	'sv',
])

const FILE_EXT_RE =
	/\.(?:png|jpe?g|webp|gif|svg|mp4|webm|mov|mp3|wav|ogg|flac|glb|gltf|obj|fbx|usdz|stl|ply|zip|pdf|bin)$/iu

const OUTPUT_URL_KEY_RE =
	/(?:url|uri|file|image|video|audio|model|mesh|texture|pbr|preview|render|download|asset|output|media|glb|mp4|png|jpg|jpeg|webp)/iu

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error)

function isNonNegativeFinite(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		'then' in value &&
		typeof (value as { then?: unknown }).then === 'function'
	)
}

function sanitizeText(text: string, secrets: readonly string[]): string {
	let out = text
	for (const secret of secrets) {
		if (secret.length > 0) out = out.replaceAll(secret, '[secret]')
	}
	return mask(out)
}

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
			`Extension "${prefix}" ${where}: path "${rawPath}" escaped baseUrl origin.`,
		)
	}
	return url.toString()
}

type PriceValidation =
	| { ok: true; price: ExtensionPrice }
	| { ok: false; reason: string }

/** Validates a raw return value of `model.price()`, returning an actionable error when invalid. */
export function validatePriceResult(raw: unknown): PriceValidation {
	if (raw === null || raw === undefined) {
		return { ok: false, reason: `returned ${String(raw)}` }
	}
	if (!isRecord(raw)) {
		return {
			ok: false,
			reason: `returned ${typeof raw} instead of { credits, bound } or { usd, bound }`,
		}
	}
	const keys = Object.keys(raw)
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
	if (hasCredits) {
		if (!isNonNegativeFinite(raw.credits)) {
			return {
				ok: false,
				reason: `credits must be a non-negative finite number (got ${JSON.stringify(raw.credits)})`,
			}
		}
		return { ok: true, price: { credits: raw.credits, bound } }
	}
	if (!isNonNegativeFinite(raw.usd)) {
		return {
			ok: false,
			reason: `usd must be a non-negative finite number (got ${JSON.stringify(raw.usd)})`,
		}
	}
	return { ok: true, price: { usd: raw.usd, bound } }
}

function setAtPath(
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
	if (last.endsWith('[]')) {
		const key = last.slice(0, -2)
		cursor[key] = [value]
	} else {
		cursor[last] = value
	}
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

type EvalPriceResult =
	| { kind: 'ok'; price: ExtensionPrice }
	| { kind: 'needs_file'; price: ExtensionPrice }
	| { kind: 'unpriced'; reason: string }
	| { kind: 'none' }

/**
 * Evaluates `model.price()` on `input`. When the model declares file inputs and
 * `price()` throws or returns null only because `files` is empty, retries once
 * with synthetic `FileFacts` so `quotable` stays `1` while default USD stays null.
 */
export function evalModelPriceWithFileFallback(
	model: ExtensionModelDef,
	input: Record<string, unknown>,
): EvalPriceResult {
	if (!model.price) return { kind: 'none' }

	const hasFileInputs = extractFields(model.input, 'params').some(
		(f) => f.isFile,
	)

	let firstError: string | null = null
	let firstRaw: unknown
	try {
		firstRaw = model.price({ input, files: {} })
	} catch (error) {
		firstError = messageOf(error)
	}

	if (firstError === null) {
		const checked = validatePriceResult(firstRaw)
		if (checked.ok) return { kind: 'ok', price: checked.price }
		// If price returned null/undefined on empty files, see if real files unlock it.
		if ((firstRaw === null || firstRaw === undefined) && hasFileInputs) {
			const withFiles = syntheticFileInputsForModel(model, input)
			try {
				const retryRaw = model.price(withFiles)
				const retryChecked = validatePriceResult(retryRaw)
				if (retryChecked.ok) {
					return { kind: 'needs_file', price: retryChecked.price }
				}
			} catch {
				// Fall through to report the issue.
			}
		}
		return { kind: 'unpriced', reason: checked.reason }
	}

	if (hasFileInputs) {
		const withFiles = syntheticFileInputsForModel(model, input)
		try {
			const retryRaw = model.price(withFiles)
			const retryChecked = validatePriceResult(retryRaw)
			if (retryChecked.ok) {
				return { kind: 'needs_file', price: retryChecked.price }
			}
		} catch {
			// Fall through to report the original error.
		}
	}

	return { kind: 'unpriced', reason: `threw: ${firstError}` }
}

function createMockHttp(args: {
	prefix: string
	baseUrl: string
	where: string
	response: unknown
	calls: { method: string; path: string }[]
}): ExtensionHttp {
	const clone = () => structuredClone(args.response)
	return {
		async get(path, options) {
			resolveEndpointUrl(
				args.baseUrl,
				path,
				args.prefix,
				args.where,
				options?.query,
			)
			args.calls.push({ method: 'GET', path })
			return clone()
		},
		async postForm(path, fields) {
			resolveEndpointUrl(args.baseUrl, path, args.prefix, args.where)
			if (!isRecord(fields)) {
				throw new ExtensionAuthorError(
					`Extension "${args.prefix}" ${args.where}: postForm() requires a fields object.`,
				)
			}
			args.calls.push({ method: 'POST_FORM', path })
			return clone()
		},
		async postJson(path, body) {
			resolveEndpointUrl(args.baseUrl, path, args.prefix, args.where)
			try {
				JSON.stringify(body)
			} catch (error) {
				throw new ExtensionAuthorError(
					`Extension "${args.prefix}" ${args.where}: postJson() body is not JSON: ${messageOf(error)}`,
				)
			}
			args.calls.push({ method: 'POST_JSON', path })
			return clone()
		},
	}
}

function makeFakeUploadFile(index: number): ExtensionUploadFile {
	const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, index & 0xff])
	return {
		sha256: String(index + 1).padStart(64, '0'),
		contentType: 'image/png',
		size: bytes.byteLength,
		name: `sample-${index}.png`,
		async bytes() {
			return bytes.slice()
		},
		async blob() {
			return new Blob([bytes.slice()], { type: 'image/png' })
		},
	}
}

function isLikelyFileField(
	name: string,
	propSchema: Record<string, unknown>,
): boolean {
	if (NON_FILE_URL_RE.test(name)) return false
	if (Array.isArray(propSchema.enum) || 'const' in propSchema) return false
	const isStringSchema =
		propSchema.type === 'string' ||
		(propSchema.type === 'array' &&
			isRecord(propSchema.items) &&
			propSchema.items.type === 'string')
	if (!isStringSchema) return false
	const format =
		propSchema.type === 'array' && isRecord(propSchema.items)
			? propSchema.items.format
			: propSchema.format
	if (format === 'file') return false
	const lower = name.toLowerCase()
	return FILE_FIELD_EXACT.has(lower) || FILE_FIELD_SUFFIX_RE.test(name)
}

function checkModelSchema(
	model: ExtensionModelDef,
	label: string | undefined,
): string[] {
	const errors: string[] = []
	const props = isRecord(model.input.properties) ? model.input.properties : {}
	const propKeys = Object.keys(props)

	if (Array.isArray(model.input.required)) {
		for (const req of model.input.required) {
			if (typeof req !== 'string') continue
			if (!Object.hasOwn(props, req)) {
				const defined = propKeys.length > 0 ? propKeys.join(', ') : 'none'
				errors.push(
					`model "${model.id}" input schema: required field "${req}" is not defined in input.properties (defined: ${defined}). Add "${req}" to input.properties or fix the typo in required.`,
				)
			}
		}
	}

	if (label !== undefined && Object.hasOwn(props, label)) {
		errors.push(
			`model "${model.id}" input schema: remove reserved label field "${label}" from input.properties; Pica writes "${label}" automatically and refuses caller-supplied values.`,
		)
	}

	for (const [key, prop] of Object.entries(props)) {
		if (!isRecord(prop)) continue
		if (isLikelyFileField(key, prop)) {
			errors.push(
				`model "${model.id}" input schema: field "${key}" looks like an input file, but has no format: 'file'. Add format: 'file' so Pica uploads it via upload() and passes the uploaded reference to submit().`,
			)
		}
	}

	return errors
}

function synthesizeInput(
	schema: Record<string, unknown>,
): Record<string, unknown> {
	const props = isRecord(schema.properties) ? schema.properties : {}
	const required = Array.isArray(schema.required)
		? new Set(schema.required.filter((k): k is string => typeof k === 'string'))
		: new Set<string>()
	const out: Record<string, unknown> = {}
	for (const [key, prop] of Object.entries(props)) {
		if (!required.has(key) || !isRecord(prop)) continue
		if (Array.isArray(prop.enum) && prop.enum.length > 0) {
			out[key] = prop.enum[0]
		} else if (prop.type === 'number' || prop.type === 'integer') {
			out[key] = 1
		} else if (prop.type === 'boolean') {
			out[key] = false
		} else if (prop.type === 'array') {
			out[key] = []
		} else if (prop.type === 'object') {
			out[key] = {}
		} else {
			out[key] = 'sample'
		}
	}
	return out
}

function leafStringsOf(value: unknown, out: string[] = []): string[] {
	if (typeof value === 'string' && value.length > 0) {
		out.push(value)
	} else if (Array.isArray(value)) {
		for (const item of value) leafStringsOf(item, out)
	} else if (isRecord(value)) {
		for (const child of Object.values(value)) leafStringsOf(child, out)
	}
	return out
}

function looksLikeUnmarkedFileUrl(
	urlStr: string,
	keyName: string,
): { suspicious: boolean; reason: string } {
	if (!/^https?:\/\//iu.test(urlStr)) {
		return { suspicious: false, reason: '' }
	}
	let parsed: URL
	try {
		parsed = new URL(urlStr)
	} catch {
		return { suspicious: false, reason: '' }
	}
	for (const paramKey of parsed.searchParams.keys()) {
		if (SIGNED_QUERY_KEYS.has(paramKey.toLowerCase())) {
			return { suspicious: true, reason: 'signed URL' }
		}
	}
	if (FILE_EXT_RE.test(parsed.pathname)) {
		return { suspicious: true, reason: 'file URL' }
	}
	if (OUTPUT_URL_KEY_RE.test(keyName)) {
		return { suspicious: true, reason: 'file URL' }
	}
	return { suspicious: false, reason: '' }
}

function inspectPollData(
	value: unknown,
	path = 'data',
	keyName = '',
	state: {
		marked: { path: string; url: string }[]
		unmarked: { path: string; reason: string }[]
		anyUrls: string[]
	} = { marked: [], unmarked: [], anyUrls: [] },
) {
	if (isOutputMark(value)) {
		state.marked.push({ path, url: value.url })
		return state
	}
	if (typeof value === 'string') {
		if (/^https?:\/\//iu.test(value)) {
			state.anyUrls.push(path)
			const check = looksLikeUnmarkedFileUrl(value, keyName)
			if (check.suspicious) {
				state.unmarked.push({ path, reason: check.reason })
			}
		}
		return state
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i += 1) {
			inspectPollData(value[i], `${path}[${i}]`, keyName, state)
		}
		return state
	}
	if (isRecord(value)) {
		for (const [k, child] of Object.entries(value)) {
			inspectPollData(child, `${path}.${k}`, k, state)
		}
		return state
	}
	return state
}

function foldMarkedOutputs(value: unknown, files: { url: string }[]): unknown {
	if (isOutputMark(value)) {
		const index = files.length
		files.push({ url: value.url })
		return { $output: index }
	}
	if (Array.isArray(value)) {
		return value.map((item) => foldMarkedOutputs(item, files))
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {}
		for (const [k, child] of Object.entries(value)) {
			out[k] = foldMarkedOutputs(child, files)
		}
		return out
	}
	return value
}

function rewriteUrls(value: unknown, tag: string, count = { n: 0 }): unknown {
	if (typeof value === 'string' && /^https?:\/\//iu.test(value)) {
		try {
			const parsed = new URL(value)
			count.n += 1
			parsed.searchParams.set('pica_refresh', `${tag}_${count.n}`)
			return parsed.toString()
		} catch {
			return value
		}
	}
	if (Array.isArray(value)) {
		return value.map((item) => rewriteUrls(item, tag, count))
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {}
		for (const [k, child] of Object.entries(value)) {
			out[k] = rewriteUrls(child, tag, count)
		}
		return out
	}
	return value
}

function replaceStringValues(
	value: unknown,
	from: string,
	to: string | null,
	replaced = { count: 0 },
): unknown {
	if (typeof value === 'string') {
		if (value === from) {
			replaced.count += 1
			return to
		}
		return value
	}
	if (Array.isArray(value)) {
		return value.map((item) => replaceStringValues(item, from, to, replaced))
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {}
		for (const [k, child] of Object.entries(value)) {
			const next = replaceStringValues(child, from, to, replaced)
			if (next !== null) out[k] = next
			else out[k] = null
		}
		return out
	}
	return value
}

function duplicateItemContaining(
	value: unknown,
	needle: string,
	done = { added: false },
): unknown {
	if (Array.isArray(value)) {
		const out: unknown[] = []
		for (const item of value) {
			if (
				!done.added &&
				JSON.stringify(item).includes(JSON.stringify(needle))
			) {
				done.added = true
				out.push(structuredClone(item))
				const copy = structuredClone(item)
				// Give the duplicate a distinct task id when possible so both look like distinct tasks with the same label.
				if (isRecord(copy)) {
					for (const idKey of ['id', 'task_id', 'job_id', 'request_id']) {
						if (typeof copy[idKey] === 'string') {
							copy[idKey] = `${copy[idKey]}_dup`
						}
					}
				}
				out.push(copy)
			} else {
				out.push(duplicateItemContaining(item, needle, done))
			}
		}
		return out
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {}
		for (const [k, child] of Object.entries(value)) {
			out[k] = duplicateItemContaining(child, needle, done)
		}
		return out
	}
	return value
}

function describeReceived(raw: unknown): string {
	if (raw === null || raw === undefined) return String(raw)
	if (!isRecord(raw)) return `${typeof raw} (${JSON.stringify(raw)})`
	if (typeof raw.kind === 'string') {
		return `{ kind: ${JSON.stringify(raw.kind)} }`
	}
	const keys = Object.keys(raw)
	return `{ ${keys.join(', ')} }`
}

function asSampleList(
	entry: ExtensionSampleResponse | ExtensionSampleResponse[] | undefined,
): ExtensionSampleResponse[] {
	if (entry === undefined) return []
	return Array.isArray(entry) ? entry : [entry]
}

function matchFindLabel(
	items: unknown,
	expectedLabel: string,
): { ok: true; matches: { id: string }[] } | { ok: false; reason: string } {
	if (!Array.isArray(items)) {
		return { ok: false, reason: `returned ${typeof items} instead of an array` }
	}
	const matches: { id: string }[] = []
	for (const item of items) {
		if (!isRecord(item)) continue
		if (typeof item.id !== 'string' || item.id.length === 0) continue
		if (typeof item.label !== 'string' || item.label !== expectedLabel) continue
		matches.push({ id: item.id })
	}
	return { ok: true, matches }
}

/**
 * Runs the offline self-check for an extension using its own `samples`.
 * Zero network calls, no test framework, milliseconds.
 */
export async function runExtensionSelfCheck(
	def: ValidatedExtensionDef,
): Promise<SelfCheckReport> {
	const passed: string[] = []
	const notChecked: string[] = []
	const failed: SelfCheckFailure[] = []

	const secrets: string[] = []
	const syntheticSettings: Record<string, unknown> = {}
	let secretIdx = 0
	for (const [key, kind] of Object.entries(def.settings)) {
		if (kind === 'secret') {
			const val = `${SYNTHETIC_SECRET_BASE}-${secretIdx}`
			secretIdx += 1
			secrets.push(val)
			syntheticSettings[key] = val
		} else if (kind === 'string') {
			syntheticSettings[key] = 'sample'
		} else if (kind === 'number') {
			syntheticSettings[key] = 1
		} else {
			syntheticSettings[key] = true
		}
	}

	const fail = (check: string, message: string) => {
		failed.push({ check, message: sanitizeText(message, secrets) })
	}
	const pass = (check: string) => {
		passed.push(check)
	}
	const skip = (check: string) => {
		notChecked.push(check)
	}

	// 1. headers()
	if (def.headers) {
		try {
			const h = def.headers(syntheticSettings)
			if (!isRecord(h)) {
				fail(
					'headers',
					`headers(): must return an object of string headers (got ${typeof h}).`,
				)
			} else {
				const badKey = Object.entries(h).find(([, v]) => typeof v !== 'string')
				if (badKey) {
					fail(
						'headers',
						`headers(): header "${badKey[0]}" must be a string (got ${typeof badKey[1]}).`,
					)
				} else {
					pass('headers')
				}
			}
		} catch (error) {
			fail('headers', `headers(): threw ${messageOf(error)}.`)
		}
	}

	// 2. upload() (when declared)
	let sampleUploadRef: unknown = undefined
	let hasSampleUploadRef = false
	if (def.upload) {
		if (def.samples?.upload === undefined) {
			skip('upload')
		} else {
			const calls: { method: string; path: string }[] = []
			const mockHttp = createMockHttp({
				prefix: def.prefix,
				baseUrl: def.baseUrl,
				where: 'upload()',
				response: def.samples.upload,
				calls,
			})
			try {
				const ref = await def.upload(makeFakeUploadFile(0), { http: mockHttp })
				if (ref === undefined || ref === null) {
					fail(
						'upload',
						`upload() (sample "upload"): returned ${String(ref)}; return the uploaded file token/URL/object to put into submit().`,
					)
				} else {
					const serialized = JSON.stringify(ref) ?? ''
					if (secrets.some((s) => serialized.includes(s))) {
						fail(
							'upload',
							'upload() (sample "upload"): returned value contains a secret.',
						)
					} else {
						sampleUploadRef = ref
						hasSampleUploadRef = true
						pass('upload')
					}
				}
			} catch (error) {
				fail(
					'upload',
					`upload() (sample "upload"): failed with ${messageOf(error)}.`,
				)
			}
		}
	}

	// 3. Models: schema, example, price, submit (determinism, file usage, label, path, no secrets)
	for (const model of def.models) {
		const schemaErrors = checkModelSchema(model, def.label)
		if (schemaErrors.length > 0) {
			for (const err of schemaErrors) fail(`model.${model.id}.schema`, err)
		} else {
			pass(`model.${model.id}.schema`)
		}

		// Example schema conformance
		if (model.example === undefined) {
			skip(`model.${model.id}.example`)
		} else {
			const issues = validateSchema(model.input, model.example)
			if (issues.length > 0) {
				const detail = issues
					.slice(0, 3)
					.map((i) => `${i.path || '(root)'}: ${i.message}`)
					.join('; ')
				fail(
					`model.${model.id}.example`,
					`model "${model.id}" example does not match input schema: ${detail}. Fix example or input schema.`,
				)
			} else {
				pass(`model.${model.id}.example`)
			}
		}

		// Price check on example (with synthetic FileFacts fallback when model has file inputs)
		if (model.price) {
			if (model.example === undefined) {
				skip(`model.${model.id}.price`)
			} else {
				const evaluated = evalModelPriceWithFileFallback(model, model.example)
				if (evaluated.kind === 'ok' || evaluated.kind === 'needs_file') {
					pass(`model.${model.id}.price`)
				} else if (evaluated.kind === 'unpriced') {
					fail(
						`model.${model.id}.price`,
						`price() (model "${model.id}", example): ${evaluated.reason}.`,
					)
				}
			}
		}

		// Submit check: deterministic, valid relative path, uses every file, no label set, no secret leak
		const fileFields = extractFields(model.input, 'params').filter(
			(f) => f.isFile,
		)
		if (fileFields.length > 0 && !def.upload) {
			fail(
				`model.${model.id}.submit`,
				`model "${model.id}" declares file input(s) (${fileFields.map((f) => f.path).join(', ')}), but defineProvider has no upload() function.`,
			)
			continue
		}

		const baseInput = model.example
			? structuredClone(model.example)
			: synthesizeInput(model.input)

		const expectedFileTokens: { field: string; tokens: string[] }[] = []
		for (let i = 0; i < fileFields.length; i += 1) {
			const field = fileFields[i]!
			const refValue = hasSampleUploadRef
				? structuredClone(sampleUploadRef)
				: `__pica_self_check_file_${i}__`
			setAtPath(baseInput, field.path, refValue)
			const leaves = leafStringsOf(refValue)
			expectedFileTokens.push({
				field: field.path,
				tokens:
					leaves.length > 0
						? leaves
						: [JSON.stringify(refValue) ?? String(refValue)],
			})
		}

		let first: unknown
		let second: unknown
		try {
			first = def.submit({
				model: model.id,
				input: structuredClone(baseInput),
			})
			if (isPromiseLike(first)) {
				fail(
					`model.${model.id}.submit`,
					`submit() (model "${model.id}"): submit() must be synchronous (not async) and return { path, json }; perform file uploads in upload(), not submit().`,
				)
				continue
			}
			second = def.submit({
				model: model.id,
				input: structuredClone(baseInput),
			})
		} catch (error) {
			fail(
				`model.${model.id}.submit`,
				`submit() (model "${model.id}"): threw ${messageOf(error)}.`,
			)
			continue
		}

		if (
			!isRecord(first) ||
			typeof first.path !== 'string' ||
			!isRecord(first.json)
		) {
			fail(
				`model.${model.id}.submit`,
				`submit() (model "${model.id}"): must return { path: string, json: object } (got ${describeReceived(first)}).`,
			)
			continue
		}

		try {
			resolveEndpointUrl(def.baseUrl, first.path, def.prefix, 'submit()')
		} catch (error) {
			const cleanMsg = messageOf(error).replace(
				`Extension "${def.prefix}" `,
				'',
			)
			fail(
				`model.${model.id}.submit`,
				cleanMsg.replace(/^submit\(\):/u, `submit() (model "${model.id}"):`),
			)
			continue
		}

		if (
			def.label !== undefined &&
			Object.hasOwn(first.json, def.label) &&
			first.json[def.label] !== undefined
		) {
			fail(
				`model.${model.id}.submit`,
				`submit() (model "${model.id}"): must not set label field "${def.label}" in json; Pica writes the attempt id into "${def.label}" automatically.`,
			)
			continue
		}

		let firstCanon: string
		let secondCanon: string
		try {
			firstCanon = canonical(first)
			secondCanon = canonical(second)
		} catch (error) {
			fail(
				`model.${model.id}.submit`,
				`submit() (model "${model.id}"): returned non-JSON value: ${messageOf(error)}.`,
			)
			continue
		}

		if (firstCanon !== secondCanon) {
			fail(
				`model.${model.id}.submit`,
				`submit() (model "${model.id}"): returned different results on two identical calls (must be deterministic; avoid Date.now(), Math.random(), or randomUUID()).`,
			)
			continue
		}

		const bodyStr = JSON.stringify(first.json)
		const combined = `${first.path}\n${bodyStr}`
		if (secrets.some((s) => combined.includes(s))) {
			fail(
				`model.${model.id}.submit`,
				`submit() (model "${model.id}"): request path or json contains a secret. Send secrets only via headers().`,
			)
			continue
		}

		let missingFile: string | null = null
		for (const expected of expectedFileTokens) {
			const present = expected.tokens.some((tok) => combined.includes(tok))
			if (!present) {
				missingFile = expected.field
				break
			}
		}
		if (missingFile !== null) {
			fail(
				`model.${model.id}.submit`,
				`submit() (model "${model.id}"): dropped uploaded input file "${missingFile}" from the request json.`,
			)
			continue
		}

		pass(`model.${model.id}.submit`)
	}

	// 4. answer() samples
	const answerSamples = def.samples?.answer
	// 4a. accepted
	if (answerSamples?.accepted === undefined) {
		skip('answer.accepted')
	} else {
		const sample = answerSamples.accepted
		const status = sample.status ?? 200
		try {
			const got = def.answer({ status, body: structuredClone(sample.body) })
			if (!isRecord(got) || got.kind !== 'accepted') {
				fail(
					'answer.accepted',
					`answer() (sample "accepted"): expected { kind: 'accepted', id } but got ${describeReceived(got)}. Valid answer() kinds are 'accepted', 'rejected', 'busy', or 'account'.`,
				)
			} else if (typeof got.id !== 'string' || got.id.trim().length === 0) {
				fail(
					'answer.accepted',
					`answer() (sample "accepted"): returned { kind: 'accepted' } without a non-empty string id (got ${JSON.stringify(got.id)}). Return { kind: 'accepted', id: '<vendor-task-id>' }.`,
				)
			} else if (sample.id !== undefined && got.id !== sample.id) {
				fail(
					'answer.accepted',
					`answer() (sample "accepted"): expected id ${JSON.stringify(sample.id)} but got ${JSON.stringify(got.id)}.`,
				)
			} else {
				pass('answer.accepted')
			}
		} catch (error) {
			fail(
				'answer.accepted',
				`answer() (sample "accepted"): threw ${messageOf(error)}.`,
			)
		}
	}

	// 4b. rejected / busy / account
	for (const kind of ['rejected', 'busy', 'account'] as const) {
		const list = asSampleList(answerSamples?.[kind])
		if (list.length === 0) {
			skip(`answer.${kind}`)
			continue
		}
		let allOk = true
		for (let i = 0; i < list.length; i += 1) {
			const sample = list[i]!
			const label = list.length > 1 ? `${kind}[${i}]` : kind
			const status = sample.status ?? 200
			try {
				const got = def.answer({ status, body: structuredClone(sample.body) })
				if (!isRecord(got) || got.kind !== kind) {
					fail(
						`answer.${kind}`,
						`answer() (sample "${label}"): expected { kind: '${kind}', message } but got ${describeReceived(got)}. Valid answer() kinds are 'accepted', 'rejected', 'busy', or 'account'.`,
					)
					allOk = false
				} else if (
					typeof got.message !== 'string' ||
					got.message.trim().length === 0
				) {
					fail(
						`answer.${kind}`,
						`answer() (sample "${label}"): returned { kind: '${kind}' } without a non-empty string message.`,
					)
					allOk = false
				}
			} catch (error) {
				fail(
					`answer.${kind}`,
					`answer() (sample "${label}"): threw ${messageOf(error)}.`,
				)
				allOk = false
			}
		}
		if (allOk) pass(`answer.${kind}`)
	}

	// 5. poll() samples
	const pollSamples = def.samples?.poll
	const sampleTaskId = answerSamples?.accepted?.id ?? 'sample_task_1'

	// 5a. waiting
	if (pollSamples?.waiting === undefined) {
		skip('poll.waiting')
	} else {
		const calls: { method: string; path: string }[] = []
		const http = createMockHttp({
			prefix: def.prefix,
			baseUrl: def.baseUrl,
			where: 'poll()',
			response: pollSamples.waiting,
			calls,
		})
		try {
			const got = await def.poll({ id: sampleTaskId }, { http })
			if (!isRecord(got) || got.kind !== 'waiting') {
				fail(
					'poll.waiting',
					`poll() (sample "waiting"): expected { kind: 'waiting' } but got ${describeReceived(got)}. Valid poll() kinds are 'waiting', 'done', or 'failed'.`,
				)
			} else {
				pass('poll.waiting')
			}
		} catch (error) {
			fail(
				'poll.waiting',
				`poll() (sample "waiting"): threw ${messageOf(error)}.`,
			)
		}
	}

	// 5b. failed & expired
	for (const sampleName of ['failed', 'expired'] as const) {
		const sampleBody = pollSamples?.[sampleName]
		if (sampleBody === undefined) {
			skip(`poll.${sampleName}`)
			continue
		}
		const calls: { method: string; path: string }[] = []
		const http = createMockHttp({
			prefix: def.prefix,
			baseUrl: def.baseUrl,
			where: 'poll()',
			response: sampleBody,
			calls,
		})
		try {
			const got = await def.poll({ id: sampleTaskId }, { http })
			if (!isRecord(got) || got.kind !== 'failed') {
				fail(
					`poll.${sampleName}`,
					`poll() (sample "${sampleName}"): expected { kind: 'failed', message } but got ${describeReceived(got)}. Valid poll() kinds are 'waiting', 'done', or 'failed'.`,
				)
			} else if (
				typeof got.message !== 'string' ||
				got.message.trim().length === 0
			) {
				fail(
					`poll.${sampleName}`,
					`poll() (sample "${sampleName}"): returned { kind: 'failed' } without a non-empty string message.`,
				)
			} else {
				pass(`poll.${sampleName}`)
			}
		} catch (error) {
			fail(
				`poll.${sampleName}`,
				`poll() (sample "${sampleName}"): threw ${messageOf(error)}.`,
			)
		}
	}

	// 5c. done + unmarked file links + refreshed URL alignment
	let doneFiles: { url: string }[] = []
	let doneFoldedJson: string | null = null
	if (pollSamples?.done === undefined) {
		skip('poll.done')
		skip('poll.refresh')
	} else {
		const calls: { method: string; path: string }[] = []
		const http = createMockHttp({
			prefix: def.prefix,
			baseUrl: def.baseUrl,
			where: 'poll()',
			response: pollSamples.done,
			calls,
		})
		let doneOk = false
		try {
			const got = await def.poll({ id: sampleTaskId }, { http })
			if (!isRecord(got) || got.kind !== 'done') {
				fail(
					'poll.done',
					`poll() (sample "done"): expected { kind: 'done', data } but got ${describeReceived(got)}. Valid poll() kinds are 'waiting', 'done', or 'failed'.`,
				)
			} else if (
				got.credits !== undefined &&
				got.credits !== null &&
				!isNonNegativeFinite(got.credits)
			) {
				fail(
					'poll.done',
					`poll() (sample "done"): credits must be a non-negative finite number (got ${JSON.stringify(got.credits)}).`,
				)
			} else if (
				got.usd !== undefined &&
				got.usd !== null &&
				!isNonNegativeFinite(got.usd)
			) {
				fail(
					'poll.done',
					`poll() (sample "done"): usd must be a non-negative finite number (got ${JSON.stringify(got.usd)}).`,
				)
			} else {
				const inspected = inspectPollData(got.data)
				const unmarked = inspected.unmarked
				if (unmarked.length > 0) {
					const firstUnmarked = unmarked[0]!
					fail(
						'poll.done',
						`poll() (sample "done"): unmarked ${firstUnmarked.reason} at "${firstUnmarked.path}". Wrap every delivered file URL with output(url) from '@celados/pica/extension' so Pica downloads and stores it.`,
					)
				} else if (
					inspected.marked.length === 0 &&
					inspected.anyUrls.length > 0
				) {
					fail(
						'poll.done',
						`poll() (sample "done"): returned no output() files, but found raw URL at "${inspected.anyUrls[0]}". Wrap delivered file URLs with output(url) from '@celados/pica/extension'.`,
					)
				} else if (inspected.marked.length === 0) {
					fail(
						'poll.done',
						`poll() (sample "done"): returned no output() files. Wrap delivered file URLs in data with output(url) from '@celados/pica/extension'.`,
					)
				} else {
					const files: { url: string }[] = []
					const folded = foldMarkedOutputs(got.data, files)
					doneFiles = files
					doneFoldedJson = canonical(folded)
					doneOk = true
					pass('poll.done')
				}
			}
		} catch (error) {
			fail('poll.done', `poll() (sample "done"): threw ${messageOf(error)}.`)
		}

		// Re-poll with refreshed URLs to confirm expired-address refresh preserves every file slot.
		if (!doneOk) {
			skip('poll.refresh')
		} else {
			const refreshBody =
				pollSamples.refreshed !== undefined
					? pollSamples.refreshed
					: rewriteUrls(pollSamples.done, 'v2')
			const refreshCalls: { method: string; path: string }[] = []
			const refreshHttp = createMockHttp({
				prefix: def.prefix,
				baseUrl: def.baseUrl,
				where: 'poll()',
				response: refreshBody,
				calls: refreshCalls,
			})
			try {
				const refreshed = await def.poll(
					{ id: sampleTaskId },
					{ http: refreshHttp },
				)
				if (!isRecord(refreshed) || refreshed.kind !== 'done') {
					fail(
						'poll.refresh',
						`poll() (sample "refresh"): expected { kind: 'done', data } on re-poll after an expired download address, got ${describeReceived(refreshed)}.`,
					)
				} else {
					const nextFiles: { url: string }[] = []
					const nextFolded = canonical(
						foldMarkedOutputs(refreshed.data, nextFiles),
					)
					const changed = nextFiles.some(
						(file, i) => file.url !== doneFiles[i]?.url,
					)
					if (
						nextFiles.length !== doneFiles.length ||
						nextFolded !== doneFoldedJson
					) {
						fail(
							'poll.refresh',
							`poll() (sample "refresh"): re-poll changed file slots (got ${nextFiles.length} file(s), expected ${doneFiles.length} at the same field paths).`,
						)
					} else if (!changed) {
						fail(
							'poll.refresh',
							'poll() (sample "refresh"): re-poll returned identical file URLs even though the vendor returned fresh ones; do not cache or hardcode download URLs in poll().',
						)
					} else {
						pass('poll.refresh')
					}
				}
			} catch (error) {
				fail(
					'poll.refresh',
					`poll() (sample "refresh"): threw ${messageOf(error)}.`,
				)
			}
		}
	}

	// 6. find() & label matching
	if (def.samples?.find !== undefined && (!def.find || !def.label)) {
		fail(
			'find',
			'samples.find was provided, but defineProvider is missing label or find(). Set label: "<request-field>" and find() so Pica writes the label and can recover lost answers.',
		)
	} else if (def.find) {
		if (!def.samples?.find) {
			skip('find')
		} else {
			const sample = def.samples.find
			const attemptA = 'att_self_check_alpha'
			const attemptB = 'att_self_check_beta'

			const replacedA = { count: 0 }
			const bodyA = replaceStringValues(
				sample.body,
				sample.label,
				attemptA,
				replacedA,
			)
			if (replacedA.count === 0) {
				fail(
					'find',
					`samples.find: label ${JSON.stringify(sample.label)} was not found anywhere in samples.find.body. Set samples.find.label to the exact example label string inside samples.find.body.`,
				)
			} else {
				const runFind = async (body: unknown) => {
					const calls: { method: string; path: string }[] = []
					const http = createMockHttp({
						prefix: def.prefix,
						baseUrl: def.baseUrl,
						where: 'find()',
						response: body,
						calls,
					})
					return await def.find!({ sentAt: new Date(0) }, { http })
				}
				try {
					const itemsA = await runFind(bodyA)
					const matchA = matchFindLabel(itemsA, attemptA)
					const crossB = matchFindLabel(itemsA, attemptB)
					const bodyB = replaceStringValues(sample.body, sample.label, attemptB)
					const itemsB = await runFind(bodyB)
					const matchB = matchFindLabel(itemsB, attemptB)
					const bodyStripped = replaceStringValues(
						sample.body,
						sample.label,
						null,
					)
					const itemsStripped = await runFind(bodyStripped)
					const matchStripped = matchFindLabel(itemsStripped, attemptA)
					const dupState = { added: false }
					const bodyDup = duplicateItemContaining(bodyA, attemptA, dupState)
					const itemsDup = dupState.added ? await runFind(bodyDup) : []
					const matchDup = dupState.added
						? matchFindLabel(itemsDup, attemptA)
						: { ok: true as const, matches: [] }

					if (!matchA.ok) {
						fail('find', `find() (sample "find"): ${matchA.reason}.`)
					} else if (matchA.matches.length !== 1) {
						const count = Array.isArray(itemsA) ? itemsA.length : 0
						const hasAnyLabel =
							Array.isArray(itemsA) &&
							itemsA.some(
								(item) =>
									isRecord(item) &&
									typeof item.label === 'string' &&
									item.label.length > 0,
							)
						const detail = hasAnyLabel
							? `none uniquely matching string label "${attemptA}"`
							: `with no string label field (expected "${attemptA}")`
						fail(
							'find',
							`find() (sample "find"): returned ${count} item(s) ${detail}. Return [{ id: string, label: string }] reading the vendor's label field so Pica can match attempts.`,
						)
					} else if (
						sample.id !== undefined &&
						matchA.matches[0]!.id !== sample.id
					) {
						fail(
							'find',
							`find() (sample "find"): expected id ${JSON.stringify(sample.id)} but got ${JSON.stringify(matchA.matches[0]!.id)}.`,
						)
					} else if (
						!crossB.ok ||
						crossB.matches.length !== 0 ||
						!matchB.ok ||
						matchB.matches.length !== 1
					) {
						fail(
							'find',
							'find() (sample "find"): confused two distinct attempt labels. Return each item\'s own label string from the vendor response without hardcoding it.',
						)
					} else if (!matchStripped.ok || matchStripped.matches.length !== 0) {
						fail(
							'find',
							'find() (sample "find"): an item without a label was still matched. Leave label undefined/null when the vendor omits it.',
						)
					} else if (
						dupState.added &&
						(!matchDup.ok || matchDup.matches.length === 1)
					) {
						fail(
							'find',
							'find() (sample "find"): duplicated items with the same label collapsed to one match; return every item from the vendor history list.',
						)
					} else {
						pass('find')
					}
				} catch (error) {
					fail('find', `find() (sample "find"): threw ${messageOf(error)}.`)
				}
			}
		}
	}

	// 7. balance()
	if (def.balance) {
		if (def.samples?.balance === undefined) {
			skip('balance')
		} else {
			const calls: { method: string; path: string }[] = []
			const http = createMockHttp({
				prefix: def.prefix,
				baseUrl: def.baseUrl,
				where: 'balance()',
				response: def.samples.balance,
				calls,
			})
			try {
				const got = await def.balance({ http })
				if (!isRecord(got)) {
					fail(
						'balance',
						`balance() (sample "balance"): must return an object { credits?, usd?, plan? } (got ${typeof got}).`,
					)
				} else if (
					got.credits !== undefined &&
					got.credits !== null &&
					!isNonNegativeFinite(got.credits)
				) {
					fail(
						'balance',
						`balance() (sample "balance"): credits must be a non-negative finite number (got ${JSON.stringify(got.credits)}).`,
					)
				} else if (
					got.usd !== undefined &&
					got.usd !== null &&
					!isNonNegativeFinite(got.usd)
				) {
					fail(
						'balance',
						`balance() (sample "balance"): usd must be a non-negative finite number (got ${JSON.stringify(got.usd)}).`,
					)
				} else {
					pass('balance')
				}
			} catch (error) {
				fail(
					'balance',
					`balance() (sample "balance"): threw ${messageOf(error)}.`,
				)
			}
		}
	}

	return {
		prefix: def.prefix,
		ok: failed.length === 0,
		passed,
		notChecked,
		failed,
	}
}

export function formatSelfCheckFailure(
	prefix: string,
	report: SelfCheckReport,
): string {
	const lines = report.failed.map((f) => `- [${f.check}] ${f.message}`)
	return `Extension "${prefix}" failed offline self-check before sending:\n${lines.join('\n')}`
}
