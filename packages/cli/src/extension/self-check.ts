import { canonical } from '@celados/pica-core/canonical'
import { extractFields } from '@celados/pica-core/catalog'
import { isRecord } from '@celados/pica-core/pointer'
import { isSafePublicHttpsUrl } from '@celados/pica-core/public-url'
import { validateSchema } from '@celados/pica-core/schema'

import type {
	ExtensionHttp,
	ExtensionMcp,
	ExtensionPut,
	ExtensionSampleResponse,
	ExtensionUploadFile,
	McpAnswerReply,
	McpSampleCall,
} from '../docs/extension.d.ts'
import type {
	ExtensionModelDef,
	ValidatedExtensionDef,
	ValidatedHttpExtensionDef,
	ValidatedMcpExtensionDef,
} from './shared.ts'

import { mask } from '../secrets.ts'
import { evalModelPriceWithFileFallback, setAtPath } from './adapter.ts'
import { ExtensionAuthorError } from './errors.ts'
import { resolveEndpointUrl } from './http.ts'
import { isOutputMark } from './output.ts'
import { isPromiseLike } from './shared.ts'

export const ANSWER_KINDS = ['accepted', 'rejected', 'busy', 'account'] as const
export const POLL_KINDS = ['waiting', 'done', 'failed', 'no_answer'] as const
export const SAMPLE_ANSWER_KEYS = ANSWER_KINDS
export const SAMPLE_POLL_KEYS = [
	'waiting',
	'done',
	'failed',
	'expired',
	'refreshed',
] as const
export const MCP_SAMPLE_POLL_KEYS = [
	'waiting',
	'exporting',
	'done',
	'failed',
	'expired',
	'exportFailed',
	'refreshed',
] as const

export type SelfCheckReport = {
	readonly prefix: string
	readonly ok: boolean
	readonly passed: readonly string[]
	readonly notChecked: readonly string[]
	readonly failed: readonly {
		readonly check: string
		readonly message: string
	}[]
}

const SYNTHETIC_SECRET = 'pica-self-check-secret-9f8e7d6c5b4a'
const LIKELY_FILE_RE =
	/(?:^|_)(?:image|file|video|audio|mask|photo|picture|mesh|avatar|portrait)s?$|(?:_url|_uri|Url|Uri|File|Image|Video|Audio|Mask)$/u
const NON_FILE_URL_RE = /(?:webhook|callback|notify|redirect|return)/iu
const SIGNED_QUERY_RE =
	/^(?:signature|sig|x-(?:amz|goog|oss)-(?:signature|credential)|token|expires|exp|policy|credential|auth|awsaccesskeyid|se|sp|sv)$/iu
const FILE_EXT_RE =
	/\.(?:png|jpe?g|webp|gif|svg|mp4|webm|mov|mp3|wav|ogg|flac|glb|gltf|obj|fbx|usdz|stl|ply|zip|pdf|bin)$/iu
const OUTPUT_URL_KEY_RE =
	/(?:url|uri|file|image|video|audio|model|mesh|texture|pbr|preview|render|download|asset|output|media|glb|mp4|png|jpe?g|webp)/iu

const msgOf = (e: unknown) => (e instanceof Error ? e.message : String(e))
const isNonNeg = (v: unknown): v is number =>
	typeof v === 'number' && Number.isFinite(v) && v >= 0
const sanitize = (text: string, secrets: readonly string[]) =>
	mask(secrets.reduce((s, k) => (k ? s.replaceAll(k, '[secret]') : s), text))

const describeGot = (raw: unknown): string => {
	if (raw === null || raw === undefined) return String(raw)
	if (!isRecord(raw)) return `${typeof raw} (${JSON.stringify(raw)})`
	return typeof raw.kind === 'string'
		? `{ kind: ${JSON.stringify(raw.kind)} }`
		: `{ ${Object.keys(raw).join(', ')} }`
}

function checkAmounts(obj: Record<string, unknown>, where: string) {
	for (const k of ['credits', 'usd'] as const) {
		const v = obj[k]
		if (v !== undefined && v !== null && !isNonNeg(v))
			return `${where}: ${k} must be a non-negative finite number (got ${JSON.stringify(v)}).`
	}
	return null
}

function mockHttp(
	def: ValidatedHttpExtensionDef,
	where: string,
	res: unknown,
): ExtensionHttp {
	const clone = () => structuredClone(res)
	const check = (
		p: string,
		q?: Record<string, string | number | boolean | undefined>,
	) => resolveEndpointUrl(def.baseUrl, p, def.prefix, where, q)
	return {
		get: async (p, o) => (check(p, o?.query), clone()),
		postForm: async (p, fields) => {
			check(p)
			if (!isRecord(fields))
				throw new ExtensionAuthorError(
					`Extension "${def.prefix}" ${where}: postForm() requires a fields object.`,
				)
			return clone()
		},
		postJson: async (p, body) => (check(p), JSON.stringify(body), clone()),
	}
}

/**
 * Strictly matches `(tool, input)` against `calls` after enforcing `def.mcp.free`.
 * Any call not listed in `calls` fails immediately (proposal 2026-12-31 §9).
 */
function mockMcp(
	def: ValidatedMcpExtensionDef,
	where: string,
	calls: readonly McpSampleCall[],
): ExtensionMcp {
	return async (tool, input = {}) => {
		if (typeof tool !== 'string' || !def.mcp.free.has(tool)) {
			throw new ExtensionAuthorError(
				`Extension "${def.prefix}" ${where}: MCP tool "${String(tool)}" is not in mcp.free (allowed: ${def.mcp.freeList.join(', ') || 'none'}).`,
			)
		}
		if (!isRecord(input)) {
			throw new ExtensionAuthorError(
				`Extension "${def.prefix}" ${where}: mcp("${tool}") input must be a plain object.`,
			)
		}
		const want = canonical(input)
		const hit = calls.find(
			(entry) => entry.tool === tool && canonical(entry.input) === want,
		)
		if (!hit) {
			const expected = calls
				.map((c) => `${c.tool}(${JSON.stringify(c.input)})`)
				.join(', ')
			throw new Error(
				`unexpected MCP call ${tool}(${JSON.stringify(input)}); sample only expects: ${expected || 'none'}`,
			)
		}
		if ('error' in hit && typeof hit.error === 'string') {
			throw new Error(hit.error)
		}
		return structuredClone(hit.value)
	}
}

function mockPut(prefix: string): { put: ExtensionPut; urls: string[] } {
	const urls: string[] = []
	const put: ExtensionPut = async (url, _file, headers) => {
		if (typeof url !== 'string' || !isSafePublicHttpsUrl(url)) {
			throw new ExtensionAuthorError(
				`Extension "${prefix}" upload() put() requires a public https:// URL (got ${JSON.stringify(url)}).`,
			)
		}
		if (headers !== undefined && !isRecord(headers)) {
			throw new ExtensionAuthorError(
				`Extension "${prefix}" upload() put() headers must be an object of strings.`,
			)
		}
		urls.push(url)
	}
	return { put, urls }
}

function fakeUploadFile(i: number): ExtensionUploadFile {
	const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, i & 0xff])
	return {
		sha256: String(i + 1).padStart(64, '0'),
		contentType: 'image/png',
		size: bytes.byteLength,
		name: `sample-${i}.png`,
		bytes: async () => bytes.slice(),
		blob: async () => new Blob([bytes.slice()], { type: 'image/png' }),
	}
}

function isLikelyFileField(name: string, schema: Record<string, unknown>) {
	if (
		NON_FILE_URL_RE.test(name) ||
		Array.isArray(schema.enum) ||
		'const' in schema
	)
		return false
	const target =
		schema.type === 'array' && isRecord(schema.items) ? schema.items : schema
	if (target.type !== 'string') return false
	if (typeof target.format === 'string' && target.format.length > 0)
		return false
	return LIKELY_FILE_RE.test(name)
}

export function checkModelSchema(
	model: Pick<ExtensionModelDef, 'id' | 'input'>,
	label?: string,
) {
	const errors: string[] = []
	const props = isRecord(model.input.properties) ? model.input.properties : {}
	const defined = Object.keys(props).join(', ') || 'none'
	if (Array.isArray(model.input.required)) {
		for (const req of model.input.required) {
			if (typeof req === 'string' && !Object.hasOwn(props, req))
				errors.push(
					`model "${model.id}" input schema: required field "${req}" is not defined in input.properties (defined: ${defined}). Add "${req}" to input.properties or fix the typo in required.`,
				)
		}
	}
	if (label !== undefined && Object.hasOwn(props, label))
		errors.push(
			`model "${model.id}" input schema: remove reserved label field "${label}" from input.properties; Pica writes "${label}" automatically and refuses caller-supplied values.`,
		)
	for (const [key, prop] of Object.entries(props)) {
		if (isRecord(prop) && isLikelyFileField(key, prop))
			errors.push(
				`model "${model.id}" input schema: field "${key}" looks like an input file, but has no format. Use file() (or JSON Schema format: 'file') if Pica should upload it via upload(), or v.pipe(v.string(), v.url()) (format: 'uri') if the vendor takes the text as it is.`,
			)
	}
	return errors
}

export function collectOutputUriPaths(
	models: readonly Pick<ExtensionModelDef, 'output'>[],
) {
	const paths = new Set<string>()
	const walk = (node: unknown, prefix: string) => {
		if (!isRecord(node)) return
		if (node.format === 'uri' && prefix) paths.add(prefix)
		if (node.type === 'array' && isRecord(node.items))
			walk(node.items, `${prefix}[]`)
		if (isRecord(node.properties))
			for (const [k, v] of Object.entries(node.properties))
				walk(v, prefix ? `${prefix}.${k}` : k)
		for (const b of ['anyOf', 'oneOf', 'allOf'] as const)
			if (Array.isArray(node[b])) for (const v of node[b]) walk(v, prefix)
	}
	for (const m of models) if (m.output) walk(m.output, '')
	return paths
}

function isSuspiciousUrl(urlStr: string, key: string) {
	try {
		const u = new URL(urlStr)
		for (const k of u.searchParams.keys())
			if (SIGNED_QUERY_RE.test(k)) return true
		return FILE_EXT_RE.test(u.pathname) || OUTPUT_URL_KEY_RE.test(key)
	} catch {
		return false
	}
}

function inspectPollData(value: unknown, allowedUris: ReadonlySet<string>) {
	const urls: string[] = []
	const unmarked: string[] = []
	const anyUrls: string[] = []
	const walk = (node: unknown, path: string, key: string): unknown => {
		if (isOutputMark(node)) {
			urls.push(node.url)
			return { $output: urls.length - 1 }
		}
		if (typeof node === 'string' && /^https?:\/\//iu.test(node)) {
			const norm = path.replace(/^data\./u, '').replace(/\[\d+\]/gu, '[]')
			if (!allowedUris.has(norm)) {
				anyUrls.push(path)
				if (isSuspiciousUrl(node, key)) unmarked.push(path)
			} else return { $uri: norm }
			return node
		}
		if (Array.isArray(node))
			return node.map((x, i) => walk(x, `${path}[${i}]`, key))
		if (isRecord(node))
			return Object.fromEntries(
				Object.entries(node).map(([k, v]) => [k, walk(v, `${path}.${k}`, k)]),
			)
		return node
	}
	return { urls, unmarked, anyUrls, shape: canonical(walk(value, 'data', '')) }
}

const mapStrings = (
	value: unknown,
	fn: (s: string) => string | null,
): unknown =>
	typeof value === 'string'
		? fn(value)
		: Array.isArray(value)
			? value.map((x) => mapStrings(x, fn))
			: isRecord(value)
				? Object.fromEntries(
						Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]),
					)
				: value

function duplicateItemWith(
	value: unknown,
	needle: string,
	state = { added: false },
): unknown {
	if (Array.isArray(value)) {
		return value.flatMap((item) => {
			if (
				!state.added &&
				JSON.stringify(item).includes(JSON.stringify(needle))
			) {
				state.added = true
				const copy = structuredClone(item)
				if (isRecord(copy))
					for (const k of ['id', 'task_id', 'job_id', 'request_id'])
						if (typeof copy[k] === 'string') copy[k] = `${copy[k]}_dup`
				return [structuredClone(item), copy]
			}
			return [duplicateItemWith(item, needle, state)]
		})
	}
	return isRecord(value)
		? Object.fromEntries(
				Object.entries(value).map(([k, v]) => [
					k,
					duplicateItemWith(v, needle, state),
				]),
			)
		: value
}

const distinctRef = (ref: unknown, i: number): unknown =>
	i === 0
		? structuredClone(ref)
		: typeof ref === 'string'
			? `${ref}_${i}`
			: isRecord(ref)
				? mapStrings(ref, (s) => (s.length > 4 ? `${s}_${i}` : s))
				: structuredClone(ref)

function deleteAtPath(target: Record<string, unknown>, path: string): void {
	const parts = path.split('.').map((p) => p.replace(/\[\]$/u, ''))
	let cur: Record<string, unknown> = target
	for (const key of parts.slice(0, -1)) {
		const next = cur[key]
		cur = (
			Array.isArray(next) && isRecord(next[0])
				? next[0]
				: isRecord(next)
					? next
					: null
		) as Record<string, unknown>
		if (!cur) return
	}
	delete cur[parts.at(-1)!]
}

const leafStrings = (value: unknown): string[] =>
	typeof value === 'string' && value.length > 0
		? [value]
		: Array.isArray(value)
			? value.flatMap(leafStrings)
			: isRecord(value)
				? Object.values(value).flatMap(leafStrings)
				: []

function checkSubmitOne(
	def: ValidatedExtensionDef,
	model: ExtensionModelDef,
	input: Record<string, unknown>,
	secrets: readonly string[],
	requiredFile?: { path: string; ref: unknown },
): string | null {
	const where = `submit() (model "${model.id}")`
	let first: unknown
	let second: unknown
	try {
		first = def.submit({ model: model.id, input: structuredClone(input) })
		if (isPromiseLike(first))
			return `${where}: submit() must be synchronous (not async); perform file uploads in upload(), not submit().`
		second = def.submit({ model: model.id, input: structuredClone(input) })
	} catch (e) {
		return `${where}: threw ${msgOf(e)}.`
	}

	let json: Record<string, unknown>
	let prefixText = ''
	if (def.transport === 'http') {
		if (
			!isRecord(first) ||
			typeof first.path !== 'string' ||
			!isRecord(first.json)
		)
			return `${where}: must return { path: string, json: object } (got ${describeGot(first)}).`
		try {
			resolveEndpointUrl(def.baseUrl, first.path, def.prefix, 'submit()')
		} catch (e) {
			return msgOf(e)
				.replace(`Extension "${def.prefix}" `, '')
				.replace(/^submit\(\):/u, `${where}:`)
		}
		json = first.json
		prefixText = `${first.path}\n`
	} else {
		if (!isRecord(first))
			return `${where}: must return a plain tool input object (got ${describeGot(first)}).`
		json = first
	}

	if (
		def.label !== undefined &&
		Object.hasOwn(json, def.label) &&
		json[def.label] !== undefined
	)
		return `${where}: must not set label field "${def.label}" in json; Pica writes the attempt id into "${def.label}" automatically.`
	try {
		if (canonical(first) !== canonical(second))
			return `${where}: returned different results on two identical calls (must be deterministic; avoid Date.now(), Math.random(), or randomUUID()).`
	} catch (e) {
		return `${where}: returned non-JSON value: ${msgOf(e)}.`
	}
	const combined = `${prefixText}${JSON.stringify(json)}`
	if (secrets.some((s) => combined.includes(s)))
		return `${where}: request path or json contains a secret. Send secrets only via headers().`
	if (requiredFile) {
		const leaves = leafStrings(requiredFile.ref)
		const tokens =
			leaves.length > 0
				? leaves
				: [JSON.stringify(requiredFile.ref) ?? String(requiredFile.ref)]
		if (!tokens.some((t) => combined.includes(t)))
			return `${where}: dropped uploaded input file "${requiredFile.path}" from the request json.`
	}
	return null
}

function checkModelSubmit(
	def: ValidatedExtensionDef,
	model: ExtensionModelDef,
	example: Record<string, unknown>,
	refFor: (i: number) => unknown,
	secrets: readonly string[],
): string | null {
	const fileFields = extractFields(model.input, 'params').filter(
		(f) => f.isFile,
	)
	if (fileFields.length > 0 && !def.upload)
		return `model "${model.id}" declares file input(s) (${fileFields.map((f) => f.path).join(', ')}), but defineProvider has no upload() function.`
	if (fileFields.length === 0)
		return checkSubmitOne(def, model, structuredClone(example), secrets)

	const reqTop = new Set(
		Array.isArray(model.input.required)
			? model.input.required.filter((k): k is string => typeof k === 'string')
			: [],
	)
	for (let i = 0; i < fileFields.length; i += 1) {
		const target = fileFields[i]!
		const input = structuredClone(example)
		for (let j = 0; j < fileFields.length; j += 1) {
			const other = fileFields[j]!
			if (other.path === target.path) continue
			const top = other.path.split('.')[0]!.replace(/\[\]$/u, '')
			if (!reqTop.has(top)) deleteAtPath(input, other.path)
			else if (Object.hasOwn(input, top))
				setAtPath(input, other.path, refFor(j))
		}
		const ref = refFor(i)
		setAtPath(input, target.path, ref)
		const err = checkSubmitOne(def, model, input, secrets, {
			path: target.path,
			ref,
		})
		if (err) return err
	}
	return null
}

const matchFind = (items: unknown, label: string) =>
	Array.isArray(items)
		? items.filter(
				(it): it is { id: string } =>
					isRecord(it) &&
					typeof it.id === 'string' &&
					it.id.length > 0 &&
					it.label === label,
			)
		: null

async function checkHttpFindSample(
	def: ValidatedHttpExtensionDef,
	sample: NonNullable<
		NonNullable<ValidatedHttpExtensionDef['samples']>['find']
	>,
): Promise<string | null> {
	const [a, b] = ['att_self_check_alpha', 'att_self_check_beta']
	let hits = 0
	const bodyA = mapStrings(sample.body, (s) =>
		s === sample.label ? ((hits += 1), a) : s,
	)
	if (hits === 0)
		return `samples.find: label ${JSON.stringify(sample.label)} was not found anywhere in samples.find.body. Set samples.find.label to the exact example label string inside samples.find.body.`
	const run = (body: unknown) =>
		def.find!({ sentAt: new Date(0) }, { http: mockHttp(def, 'find()', body) })
	try {
		const itemsA = await run(bodyA)
		const mA = matchFind(itemsA, a)
		if (!mA)
			return `find() (sample "find"): returned ${typeof itemsA} instead of an array.`
		if (mA.length !== 1) {
			const hasLabel =
				Array.isArray(itemsA) &&
				itemsA.some(
					(it) =>
						isRecord(it) && typeof it.label === 'string' && it.label.length > 0,
				)
			const detail = hasLabel
				? `none uniquely matching string label "${a}"`
				: `with no string label field (expected "${a}")`
			return `find() (sample "find"): returned ${Array.isArray(itemsA) ? itemsA.length : 0} item(s) ${detail}. Return [{ id: string, label: string }] reading the vendor's label field so Pica can match attempts.`
		}
		if (sample.id !== undefined && mA[0]!.id !== sample.id)
			return `find() (sample "find"): expected id ${JSON.stringify(sample.id)} but got ${JSON.stringify(mA[0]!.id)}.`
		const mB = matchFind(
			await run(mapStrings(sample.body, (s) => (s === sample.label ? b : s))),
			b,
		)
		if ((matchFind(itemsA, b)?.length ?? 1) !== 0 || mB?.length !== 1)
			return 'find() (sample "find"): confused two distinct attempt labels. Return each item\'s own label string from the vendor response without hardcoding it.'
		const mNone = matchFind(
			await run(
				mapStrings(sample.body, (s) => (s === sample.label ? null : s)),
			),
			a,
		)
		if ((mNone?.length ?? 1) !== 0)
			return 'find() (sample "find"): an item without a label was still matched. Leave label undefined/null when the vendor omits it.'
		const dup = { added: false }
		const bodyDup = duplicateItemWith(bodyA, a, dup)
		if (dup.added && (matchFind(await run(bodyDup), a)?.length ?? 1) === 1)
			return 'find() (sample "find"): duplicated items with the same label collapsed to one match; return every item from the vendor history list.'
		return null
	} catch (e) {
		return `find() (sample "find"): threw ${msgOf(e)}.`
	}
}

async function expectKind(
	where: string,
	expected: string,
	valid: string,
	invoke: () => unknown | Promise<unknown>,
	needMsg = false,
): Promise<
	{ ok: true; value: Record<string, unknown> } | { ok: false; error: string }
> {
	let got: unknown
	try {
		got = await invoke()
	} catch (e) {
		return { ok: false, error: `${where}: threw ${msgOf(e)}.` }
	}
	if (!isRecord(got) || got.kind !== expected) {
		const shape = needMsg
			? `{ kind: '${expected}', message }`
			: expected === 'accepted'
				? "{ kind: 'accepted', id }"
				: expected === 'done'
					? "{ kind: 'done', data }"
					: `{ kind: '${expected}' }`
		return {
			ok: false,
			error: `${where}: expected ${shape} but got ${describeGot(got)}. Valid ${valid}.`,
		}
	}
	if (needMsg && (typeof got.message !== 'string' || !got.message.trim()))
		return {
			ok: false,
			error: `${where}: returned { kind: '${expected}' } without a non-empty string message.`,
		}
	return { ok: true, value: got }
}

const rewriteHttpUrls = (value: unknown, seq = { n: 0 }): unknown =>
	mapStrings(value, (t) => {
		if (!/^https?:\/\//iu.test(t)) return t
		try {
			const u = new URL(t)
			u.searchParams.set('pica_refresh', `v2_${++seq.n}`)
			return u.toString()
		} catch {
			return t
		}
	})

function validatePollDoneValue(
	value: Record<string, unknown>,
	allowedUris: ReadonlySet<string>,
	deferLinks = false,
):
	| { ok: true; folded: ReturnType<typeof inspectPollData>; deferred?: true }
	| { ok: false; error: string } {
	const amtErr = checkAmounts(value, 'poll() (sample "done")')
	if (amtErr) return { ok: false, error: amtErr }
	const folded = inspectPollData(value.data, allowedUris)
	if (folded.unmarked.length > 0) {
		if (deferLinks && folded.urls.length > 0)
			return { ok: true, folded, deferred: true }
		const paths = folded.unmarked.map((p) => `"${p}"`).join(', ')
		return {
			ok: false,
			error: `poll() (sample "done"): unmarked file/signed URL(s) at ${paths}. Wrap delivered files with output(url) from '@celados/pica/extension', or declare v.pipe(v.string(), v.url()) (JSON Schema format: 'uri') in model.output if a link is not a delivery.`,
		}
	}
	if (folded.urls.length === 0) {
		const extra = folded.anyUrls[0]
			? ` (found raw URL at "${folded.anyUrls[0]}")`
			: ''
		return {
			ok: false,
			error: `poll() (sample "done"): returned no output() files${extra}. Wrap delivered file URLs in data with output(url) from '@celados/pica/extension'.`,
		}
	}
	return { ok: true, folded }
}

function validatePollRefreshValue(
	value: Record<string, unknown>,
	doneFold: ReturnType<typeof inspectPollData>,
	allowedUris: ReadonlySet<string>,
): string | null {
	const next = inspectPollData(value.data, allowedUris)
	if (
		next.urls.length !== doneFold.urls.length ||
		next.shape !== doneFold.shape
	)
		return `poll() (sample "refresh"): re-poll changed file slots (got ${next.urls.length} file(s), expected ${doneFold.urls.length} at the same field paths).`
	if (!next.urls.some((u, i) => u !== doneFold.urls[i]))
		return 'poll() (sample "refresh"): re-poll returned identical file URLs even though the vendor returned fresh ones; do not cache or hardcode download URLs in poll().'
	return null
}

/**
 * Runs the offline self-check for an HTTP or MCP extension using its `samples`.
 * Zero network calls, no test framework, milliseconds.
 */
export async function runExtensionSelfCheck(
	def: ValidatedExtensionDef,
	catalogUris?: readonly string[],
): Promise<SelfCheckReport> {
	const passed: string[] = []
	const notChecked: string[] = []
	const failed: { check: string; message: string }[] = []
	const secrets: string[] = []
	const settings: Record<string, unknown> = {}
	for (const [k, kind] of Object.entries(def.settings)) {
		if (kind === 'secret') {
			const val = `${SYNTHETIC_SECRET}-${secrets.length}`
			secrets.push(val)
			settings[k] = val
		} else
			settings[k] = kind === 'string' ? 'sample' : kind === 'number' ? 1 : true
	}

	const fail = (check: string, message: string) =>
		failed.push({ check, message: sanitize(message, secrets) })
	const pass = (check: string) => passed.push(check)
	const skip = (check: string) => notChecked.push(check)
	const record = (check: string, err: string | null) =>
		err ? fail(check, err) : pass(check)
	const runTry = async (
		check: string,
		where: string,
		fn: () => string | null | Promise<string | null>,
	) => {
		try {
			record(check, await fn())
		} catch (e) {
			fail(check, `${where}: threw ${msgOf(e)}.`)
		}
	}

	if (def.transport === 'http' && def.headers) {
		await runTry('headers', 'headers()', () => {
			const h = def.headers!(settings)
			const bad = isRecord(h)
				? Object.entries(h).find(([, v]) => typeof v !== 'string')
				: null
			return !isRecord(h)
				? `headers(): must return an object of string headers (got ${typeof h}).`
				: bad
					? `headers(): header "${bad[0]}" must be a string (got ${typeof bad[1]}).`
					: null
		})
	}

	let uploadRef: unknown
	let hasUploadRef = false
	if (def.upload) {
		if (def.transport === 'http') {
			if (def.samples?.upload === undefined) skip('upload')
			else {
				await runTry('upload', 'upload() (sample "upload")', async () => {
					const ref = await def.upload!(fakeUploadFile(0), {
						http: mockHttp(def, 'upload()', def.samples!.upload),
					})
					if (ref === undefined || ref === null)
						return `upload() (sample "upload"): returned ${String(ref)}; return the uploaded file token/URL/object to put into submit().`
					if (secrets.some((s) => (JSON.stringify(ref) ?? '').includes(s)))
						return 'upload() (sample "upload"): returned value contains a secret.'
					uploadRef = ref
					hasUploadRef = true
					return null
				})
			}
		} else {
			if (def.samples?.upload === undefined) skip('upload')
			else {
				await runTry('upload', 'upload() (sample "upload")', async () => {
					const putMock = mockPut(def.prefix)
					const ref = await def.upload!(fakeUploadFile(0), {
						mcp: mockMcp(def, 'upload()', def.samples!.upload!),
						put: putMock.put,
					})
					if (ref === undefined || ref === null)
						return `upload() (sample "upload"): returned ${String(ref)}; return the uploaded file token/key to put into submit().`
					uploadRef = ref
					hasUploadRef = true
					return null
				})
			}
		}
	}

	const refFor = (i: number) =>
		hasUploadRef ? distinctRef(uploadRef, i) : `__pica_self_check_file_${i}__`
	for (const model of def.models) {
		const schemaErrors = checkModelSchema(model, def.label)
		if (schemaErrors.length > 0)
			for (const err of schemaErrors) fail(`model.${model.id}.schema`, err)
		else pass(`model.${model.id}.schema`)

		if (model.example === undefined) {
			skip(`model.${model.id}.example`)
			if (model.price) skip(`model.${model.id}.price`)
			skip(`model.${model.id}.submit`)
			continue
		}
		const issues = validateSchema(model.input, model.example, {
			rejectUnknown: true,
		})
		record(
			`model.${model.id}.example`,
			issues.length > 0
				? `model "${model.id}" example does not match input schema: ${issues
						.slice(0, 3)
						.map((i) => `${i.path || '(root)'}: ${i.message}`)
						.join('; ')}. Fix example or input schema.`
				: null,
		)
		if (model.price) {
			const ev = evalModelPriceWithFileFallback(model, model.example)
			record(
				`model.${model.id}.price`,
				ev.kind === 'unpriced'
					? `price() (model "${model.id}", example): ${ev.reason}.`
					: null,
			)
		}
		record(
			`model.${model.id}.submit`,
			checkModelSubmit(def, model, model.example, refFor, secrets),
		)
	}

	const answerValid =
		"answer() kinds are 'accepted', 'rejected', 'busy', or 'account'"
	const pollValid =
		"poll() kinds are 'waiting', 'done', 'failed', or 'no_answer'"
	const allowedUris = catalogUris
		? new Set(catalogUris)
		: collectOutputUriPaths(def.models)

	if (def.transport === 'http') {
		const answerSamples = def.samples?.answer
		for (const kind of ANSWER_KINDS) {
			const raw = answerSamples?.[kind]
			const list: (ExtensionSampleResponse & { id?: string })[] =
				raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]
			if (list.length === 0) {
				skip(`answer.${kind}`)
				continue
			}
			let allOk = true
			for (let i = 0; i < list.length; i += 1) {
				const s = list[i]!
				const tag = list.length > 1 ? `${kind}[${i}]` : kind
				const res = await expectKind(
					`answer() (sample "${tag}")`,
					kind,
					answerValid,
					() =>
						def.answer({
							status: s.status ?? 200,
							body: structuredClone(s.body),
						}),
					kind !== 'accepted',
				)
				if (!res.ok) {
					fail(`answer.${kind}`, res.error)
					allOk = false
				} else if (kind === 'accepted') {
					const idErr =
						typeof res.value.id !== 'string' || !res.value.id.trim()
							? `answer() (sample "accepted"): returned { kind: 'accepted' } without a non-empty string id (got ${JSON.stringify(res.value.id)}). Return { kind: 'accepted', id: '<vendor-task-id>' }.`
							: s.id !== undefined && res.value.id !== s.id
								? `answer() (sample "accepted"): expected id ${JSON.stringify(s.id)} but got ${JSON.stringify(res.value.id)}.`
								: null
					if (idErr) {
						fail('answer.accepted', idErr)
						allOk = false
					}
				}
			}
			if (allOk) pass(`answer.${kind}`)
		}

		const pollSamples = def.samples?.poll
		const taskId = answerSamples?.accepted?.id ?? 'sample_task_1'
		for (const [key, expected, needMsg] of [
			['waiting', 'waiting', false],
			['failed', 'failed', true],
			['expired', 'failed', true],
		] as const) {
			const body = pollSamples?.[key]
			if (body === undefined) {
				skip(`poll.${key}`)
				continue
			}
			const res = await expectKind(
				`poll() (sample "${key}")`,
				expected,
				pollValid,
				() => def.poll({ id: taskId }, { http: mockHttp(def, 'poll()', body) }),
				needMsg,
			)
			record(`poll.${key}`, res.ok ? null : res.error)
		}

		if (pollSamples?.done === undefined) {
			skip('poll.done')
			skip('poll.refresh')
		} else {
			const res = await expectKind(
				'poll() (sample "done")',
				'done',
				pollValid,
				() =>
					def.poll(
						{ id: taskId },
						{ http: mockHttp(def, 'poll()', pollSamples.done) },
					),
			)
			let doneFold: ReturnType<typeof inspectPollData> | null = null
			if (!res.ok) fail('poll.done', res.error)
			else {
				// Offline config.check never fetches a catalog. The pre-send check has its URI declarations.
				const checkDone = validatePollDoneValue(
					res.value,
					allowedUris,
					def.catalog !== undefined && catalogUris === undefined,
				)
				if (!checkDone.ok) fail('poll.done', checkDone.error)
				else if (checkDone.deferred) skip('poll.done')
				else {
					doneFold = checkDone.folded
					pass('poll.done')
				}
			}
			if (!doneFold) skip('poll.refresh')
			else {
				const refreshBody =
					pollSamples.refreshed ?? rewriteHttpUrls(pollSamples.done)
				const r = await expectKind(
					'poll() (sample "refresh")',
					'done',
					pollValid,
					() =>
						def.poll(
							{ id: taskId },
							{ http: mockHttp(def, 'poll()', refreshBody) },
						),
				)
				if (!r.ok) fail('poll.refresh', r.error)
				else
					record(
						'poll.refresh',
						validatePollRefreshValue(r.value, doneFold, allowedUris),
					)
			}
		}

		if (def.samples?.find !== undefined && (!def.find || !def.label))
			fail(
				'find',
				'samples.find was provided, but defineProvider is missing label or find(). Set label: "<request-field>" and find() so Pica writes the label and can recover lost answers.',
			)
		else if (def.find) {
			if (!def.samples?.find) skip('find')
			else record('find', await checkHttpFindSample(def, def.samples.find))
		}

		if (def.balance) {
			if (def.samples?.balance === undefined) skip('balance')
			else {
				await runTry('balance', 'balance() (sample "balance")', async () => {
					const got = await def.balance!({
						http: mockHttp(def, 'balance()', def.samples!.balance),
					})
					return !isRecord(got)
						? `balance() (sample "balance"): must return an object { credits?, usd?, plan? } (got ${typeof got}).`
						: checkAmounts(got, 'balance() (sample "balance")')
				})
			}
		}
	} else {
		// MCP self-check: answer, poll (multi-step), lookup/find, balance.
		const answerSamples = def.samples?.answer
		for (const kind of ANSWER_KINDS) {
			const raw = answerSamples?.[kind]
			const list: (McpAnswerReply & { id?: string })[] =
				raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]
			if (list.length === 0) {
				skip(`answer.${kind}`)
				continue
			}
			let allOk = true
			for (let i = 0; i < list.length; i += 1) {
				const s = list[i]!
				const tag = list.length > 1 ? `${kind}[${i}]` : kind
				const reply: McpAnswerReply = s.ok
					? { ok: true, value: structuredClone(s.value) }
					: { ok: false, message: s.message }
				const res = await expectKind(
					`answer() (sample "${tag}")`,
					kind,
					answerValid,
					() => def.answer(reply),
					kind !== 'accepted',
				)
				if (!res.ok) {
					fail(`answer.${kind}`, res.error)
					allOk = false
				} else if (kind === 'accepted') {
					const idErr =
						typeof res.value.id !== 'string' || !res.value.id.trim()
							? `answer() (sample "accepted"): returned { kind: 'accepted' } without a non-empty string id (got ${JSON.stringify(res.value.id)}).`
							: s.id !== undefined && res.value.id !== s.id
								? `answer() (sample "accepted"): expected id ${JSON.stringify(s.id)} but got ${JSON.stringify(res.value.id)}.`
								: null
					if (idErr) {
						fail('answer.accepted', idErr)
						allOk = false
					}
				}
			}
			if (allOk) pass(`answer.${kind}`)
		}

		const pollSamples = def.samples?.poll
		for (const [key, expected, needMsg, optional] of [
			['waiting', 'waiting', false, false],
			['exporting', 'waiting', false, true],
			['failed', 'failed', true, false],
			['expired', 'failed', true, false],
			['exportFailed', 'no_answer', true, true],
		] as const) {
			const sample = pollSamples?.[key]
			if (!sample) {
				if (!optional) skip(`poll.${key}`)
				continue
			}
			const res = await expectKind(
				`poll() (sample "${key}")`,
				expected,
				pollValid,
				() =>
					def.poll(
						{ id: sample.id },
						{ mcp: mockMcp(def, `poll() (${key})`, sample.calls) },
					),
				needMsg,
			)
			record(`poll.${key}`, res.ok ? null : res.error)
		}

		const doneSample = pollSamples?.done
		if (!doneSample) {
			skip('poll.done')
			skip('poll.refresh')
		} else {
			const res = await expectKind(
				'poll() (sample "done")',
				'done',
				pollValid,
				() =>
					def.poll(
						{ id: doneSample.id },
						{ mcp: mockMcp(def, 'poll() (done)', doneSample.calls) },
					),
			)
			let doneFold: ReturnType<typeof inspectPollData> | null = null
			if (!res.ok) fail('poll.done', res.error)
			else {
				const checkDone = validatePollDoneValue(res.value, allowedUris)
				if (!checkDone.ok) fail('poll.done', checkDone.error)
				else {
					doneFold = checkDone.folded
					pass('poll.done')
				}
			}
			if (!doneFold) skip('poll.refresh')
			else {
				const seq = { n: 0 }
				const refreshed = pollSamples.refreshed ?? {
					id: doneSample.id,
					calls: doneSample.calls.map((c) =>
						'error' in c && c.error !== undefined
							? c
							: {
									tool: c.tool,
									input: c.input,
									value: rewriteHttpUrls(c.value, seq),
								},
					),
				}
				const r = await expectKind(
					'poll() (sample "refresh")',
					'done',
					pollValid,
					() =>
						def.poll(
							{ id: refreshed.id },
							{ mcp: mockMcp(def, 'poll() (refresh)', refreshed.calls) },
						),
				)
				if (!r.ok) fail('poll.refresh', r.error)
				else
					record(
						'poll.refresh',
						validatePollRefreshValue(r.value, doneFold, allowedUris),
					)
			}
		}

		if (def.lookup) {
			const foundSample = def.samples?.lookup?.found
			if (!foundSample) skip('lookup.found')
			else {
				await runTry('lookup.found', 'lookup() (sample "found")', async () => {
					const got = await def.lookup!(
						{ label: foundSample.label, tool: foundSample.tool },
						{ mcp: mockMcp(def, 'lookup() (found)', foundSample.calls) },
					)
					if (!isRecord(got) || got.id !== foundSample.id) {
						return `lookup() (sample "found"): expected { id: ${JSON.stringify(foundSample.id)} } but got ${describeGot(got)}.`
					}
					return null
				})
			}
			const missingSample = def.samples?.lookup?.missing
			if (!missingSample) skip('lookup.missing')
			else {
				await runTry(
					'lookup.missing',
					'lookup() (sample "missing")',
					async () => {
						const got = await def.lookup!(
							{ label: missingSample.label, tool: missingSample.tool },
							{ mcp: mockMcp(def, 'lookup() (missing)', missingSample.calls) },
						)
						if (got !== null && got !== undefined) {
							return `lookup() (sample "missing"): expected null/undefined when task is not found (or unconfirmed / wrong tool), got ${describeGot(got)}.`
						}
						return null
					},
				)
			}
		} else if (def.find) {
			const findSample = def.samples?.find
			if (!findSample) skip('find')
			else {
				await runTry('find', 'find() (sample "find")', async () => {
					const items = await def.find!(
						{ sentAt: new Date(0) },
						{ mcp: mockMcp(def, 'find()', findSample.calls) },
					)
					const matched = matchFind(items, findSample.label)
					if (!matched) {
						return `find() (sample "find"): returned ${typeof items} instead of an array.`
					}
					if (matched.length !== 1) {
						return `find() (sample "find"): expected 1 item matching label ${JSON.stringify(findSample.label)}, got ${matched.length}.`
					}
					if (findSample.id !== undefined && matched[0]!.id !== findSample.id) {
						return `find() (sample "find"): expected id ${JSON.stringify(findSample.id)} but got ${JSON.stringify(matched[0]!.id)}.`
					}
					return null
				})
			}
		}

		if (def.balance) {
			if (def.samples?.balance === undefined) skip('balance')
			else {
				await runTry('balance', 'balance() (sample "balance")', async () => {
					const got = await def.balance!({
						mcp: mockMcp(def, 'balance()', def.samples!.balance!),
					})
					return !isRecord(got)
						? `balance() (sample "balance"): must return an object { credits?, usd?, plan? } (got ${typeof got}).`
						: checkAmounts(got, 'balance() (sample "balance")')
				})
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

export const formatSelfCheckFailure = (
	prefix: string,
	report: SelfCheckReport,
): string =>
	`Extension "${prefix}" failed offline self-check before sending:\n${report.failed.map((f) => `- [${f.check}] ${f.message}`).join('\n')}`
