import { isRecord } from '@celados/pica-core/pointer'
import { normalizeTask } from '@celados/pica-core/types'
import * as v from 'valibot'

import type {
	ExtensionDefinition,
	ExtensionSampleResponse,
	ExtensionSamples,
	ExtensionSchema,
	HttpExtensionDefinition,
	McpAnswerReply,
	McpExtensionDefinition,
	McpExtensionSamples,
	McpPollSample,
	McpSampleCall,
	SettingKind,
} from '../docs/extension.d.ts'
import type { Vendor, VendorAccount } from '../vendors/vendor.ts'
import type { McpTransportOverrides } from './mcp.ts'
import type {
	ExtensionAccountData,
	ExtensionModelDef,
	ValidatedExtensionDef,
	ValidatedHttpExtensionDef,
	ValidatedMcpExtensionDef,
} from './shared.ts'

import { ConfigError } from '../config/error.ts'
import { Secret, Usd } from '../config/secret.ts'
import { createExtensionVendor } from './adapter.ts'
import { parseCatalogSource } from './catalog.ts'
import { file, resolveModelSchema } from './schema.ts'
import {
	MCP_SAMPLE_POLL_KEYS,
	SAMPLE_ANSWER_KEYS,
	SAMPLE_POLL_KEYS,
} from './self-check.ts'

export { output } from './output.ts'
export { file, v }

const EXTENSION_VENDOR = Symbol('pica.extension.vendor')
const EXTENSION_ACCOUNT = Symbol('pica.extension.account')

const PREFIX_RE = /^[a-z][a-z0-9-]*$/u
const MCP_SERVER_RE = /^[a-z][A-Za-z0-9_]{0,47}$/u
const MCP_TOOL_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/u
const RESERVED_PREFIXES: ReadonlySet<string> = new Set(['fal', 'hf', 'pica'])
const RESERVED_SETTINGS: ReadonlySet<string> = new Set([
	'kind',
	'account',
	'usdPerCredit',
])
export const SETTING_KINDS_LIST: readonly SettingKind[] = [
	'secret',
	'string',
	'number',
	'boolean',
]
const SETTING_KINDS: ReadonlySet<string> = new Set(SETTING_KINDS_LIST)
const HTTP_SAMPLE_TOP_KEYS: ReadonlySet<string> = new Set([
	'upload',
	'answer',
	'poll',
	'find',
	'balance',
])
const MCP_SAMPLE_TOP_KEYS: ReadonlySet<string> = new Set([
	'upload',
	'answer',
	'poll',
	'lookup',
	'find',
	'balance',
])
const SAMPLE_ANSWER_KEY_SET: ReadonlySet<string> = new Set(SAMPLE_ANSWER_KEYS)
const SAMPLE_POLL_KEY_SET: ReadonlySet<string> = new Set(SAMPLE_POLL_KEYS)
const MCP_SAMPLE_POLL_KEY_SET: ReadonlySet<string> = new Set(
	MCP_SAMPLE_POLL_KEYS,
)
const ACCOUNT_NAME = v.pipe(v.string(), v.regex(/^[\w.-]+$/u))
const MCP_ACCOUNT_NAME = v.pipe(
	v.string(),
	v.regex(/^[a-z0-9][a-z0-9._@-]{0,63}$/iu),
)

export type ExtensionAccount = ExtensionAccountData & {
	readonly [EXTENSION_ACCOUNT]: true
	readonly [EXTENSION_VENDOR]: Vendor
}

function failDef(message: string): never {
	throw new ConfigError(message)
}

function validateHttpUrl(raw: unknown, prefix: string, field: string): string {
	if (typeof raw !== 'string' || raw.trim().length === 0) {
		failDef(`defineProvider(${prefix}): ${field} must be an http(s) URL string`)
	}
	let parsed: URL
	try {
		parsed = new URL(raw)
	} catch {
		failDef(`defineProvider(${prefix}): ${field} is not a valid URL`)
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		failDef(`defineProvider(${prefix}): ${field} must use http: or https:`)
	}
	return parsed.toString().replace(/\/+$/u, '')
}

function validateMcpConfig(
	raw: unknown,
	prefix: string,
): ValidatedMcpExtensionDef['mcp'] {
	if (!isRecord(raw)) {
		failDef(`defineProvider(${prefix}): mcp must be an object`)
	}
	const server = raw.server
	if (typeof server !== 'string' || !MCP_SERVER_RE.test(server)) {
		failDef(
			`defineProvider(${prefix}): mcp.server must be a valid mcpx server identifier (e.g. "tripo")`,
		)
	}
	const url = validateHttpUrl(raw.url, prefix, 'mcp.url')

	if (!isRecord(raw.probe)) {
		failDef(
			`defineProvider(${prefix}): mcp.probe requires { tool: string, input?: object }`,
		)
	}
	const probeTool = raw.probe.tool
	if (typeof probeTool !== 'string' || !MCP_TOOL_RE.test(probeTool)) {
		failDef(
			`defineProvider(${prefix}): mcp.probe.tool must be a valid MCP tool name`,
		)
	}
	if (raw.probe.input !== undefined && !isRecord(raw.probe.input)) {
		failDef(
			`defineProvider(${prefix}): mcp.probe.input must be a plain object when provided`,
		)
	}
	const probeInput = isRecord(raw.probe.input) ? raw.probe.input : {}

	if (!Array.isArray(raw.free)) {
		failDef(
			`defineProvider(${prefix}): mcp.free must be an array of free MCP tool names`,
		)
	}
	const free = new Set<string>()
	const freeList: string[] = []
	for (const item of raw.free) {
		if (typeof item !== 'string' || !MCP_TOOL_RE.test(item)) {
			failDef(
				`defineProvider(${prefix}): mcp.free entries must be valid MCP tool names (got ${JSON.stringify(item)})`,
			)
		}
		if (!free.has(item)) {
			free.add(item)
			freeList.push(item)
		}
	}

	return {
		server,
		url,
		probe: { tool: probeTool, input: probeInput },
		free,
		freeList,
	}
}

function validateDefinition(raw: unknown): ValidatedExtensionDef {
	if (!isRecord(raw)) {
		failDef('defineProvider: expected a provider definition object')
	}
	const prefix = raw.prefix
	if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) {
		failDef(
			'defineProvider: prefix must match /^[a-z][a-z0-9-]*$/ (lowercase letters, digits, hyphens)',
		)
	}
	if (RESERVED_PREFIXES.has(prefix)) {
		failDef(
			`defineProvider: prefix "${prefix}" is reserved (cannot be fal, hf or pica)`,
		)
	}
	if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
		failDef(`defineProvider(${prefix}): name must be a non-empty string`)
	}

	const hasBaseUrl = raw.baseUrl !== undefined
	const hasMcp = raw.mcp !== undefined
	if (hasBaseUrl && hasMcp) {
		failDef(
			`defineProvider(${prefix}): specify either baseUrl (HTTP) or mcp (MCP), not both`,
		)
	}
	if (!hasBaseUrl && !hasMcp) {
		failDef(
			`defineProvider(${prefix}): specify either baseUrl (HTTP) or mcp (MCP)`,
		)
	}
	const isMcp = hasMcp

	if (isMcp) {
		if (raw.headers !== undefined) {
			failDef(
				`defineProvider(${prefix}): headers() is only for HTTP extensions (not mcp)`,
			)
		}
		if (raw.settings !== undefined) {
			failDef(
				`defineProvider(${prefix}): MCP extensions do not take settings or secrets (login belongs to mcpx)`,
			)
		}
	}

	const mcpConfig = isMcp ? validateMcpConfig(raw.mcp, prefix) : undefined
	const baseUrl = isMcp
		? undefined
		: validateHttpUrl(raw.baseUrl, prefix, 'baseUrl')

	const settings: Record<string, SettingKind> = {}
	if (!isMcp && raw.settings !== undefined) {
		if (!isRecord(raw.settings)) {
			failDef(`defineProvider(${prefix}): settings must be an object`)
		}
		for (const [key, kind] of Object.entries(raw.settings)) {
			if (RESERVED_SETTINGS.has(key)) {
				failDef(
					`defineProvider(${prefix}): setting "${key}" is reserved by pica`,
				)
			}
			if (typeof kind !== 'string' || !SETTING_KINDS.has(kind)) {
				failDef(
					`defineProvider(${prefix}): setting "${key}" must be 'secret' | 'string' | 'number' | 'boolean'`,
				)
			}
			settings[key] = kind as SettingKind
		}
	}

	if (
		!isMcp &&
		raw.headers !== undefined &&
		typeof raw.headers !== 'function'
	) {
		failDef(`defineProvider(${prefix}): headers must be a function`)
	}
	if (raw.upload !== undefined && typeof raw.upload !== 'function') {
		failDef(`defineProvider(${prefix}): upload must be a function`)
	}
	if (typeof raw.submit !== 'function') {
		failDef(`defineProvider(${prefix}): submit must be a function`)
	}
	if (raw.submit.constructor.name === 'AsyncFunction') {
		failDef(
			isMcp
				? `defineProvider(${prefix}): submit() must be synchronous (not async) and return the tool arguments object; perform uploads in upload(), not submit().`
				: `defineProvider(${prefix}): submit() must be synchronous (not async) and return { path, json }; perform file uploads in upload(), not submit().`,
		)
	}
	if (typeof raw.answer !== 'function') {
		failDef(`defineProvider(${prefix}): answer must be a function`)
	}
	if (typeof raw.poll !== 'function') {
		failDef(`defineProvider(${prefix}): poll must be a function`)
	}
	if (raw.find !== undefined && typeof raw.find !== 'function') {
		failDef(`defineProvider(${prefix}): find must be a function`)
	}
	if (raw.lookup !== undefined && typeof raw.lookup !== 'function') {
		failDef(`defineProvider(${prefix}): lookup must be a function`)
	}
	if (raw.find !== undefined && raw.lookup !== undefined) {
		failDef(
			`defineProvider(${prefix}): specify either find() or lookup(), not both`,
		)
	}
	if (raw.balance !== undefined && typeof raw.balance !== 'function') {
		failDef(`defineProvider(${prefix}): balance must be a function`)
	}

	let label: string | undefined
	if (raw.label !== undefined) {
		if (
			typeof raw.label !== 'string' ||
			raw.label.trim().length === 0 ||
			/\s/u.test(raw.label)
		) {
			failDef(
				`defineProvider(${prefix}): label must be a non-empty field name without whitespace`,
			)
		}
		label = raw.label
	}
	if (
		(raw.find !== undefined || raw.lookup !== undefined) &&
		label === undefined
	) {
		const fn = raw.lookup !== undefined ? 'lookup()' : 'find()'
		failDef(
			`defineProvider(${prefix}): ${fn} requires label (top-level request body field name, e.g. label: 'external_task_id') so Pica writes the attempt id into each request and can recover it.`,
		)
	}

	if (isMcp && (raw.catalog !== undefined || raw.quote !== undefined)) {
		failDef(
			`defineProvider(${prefix}): catalog and quote are only available on HTTP extensions`,
		)
	}
	if (raw.quote !== undefined && typeof raw.quote !== 'function') {
		failDef(`defineProvider(${prefix}): quote must be a function`)
	}
	if (raw.models !== undefined && raw.catalog !== undefined) {
		failDef(`defineProvider(${prefix}): specify either models or catalog`)
	}
	const catalog =
		raw.catalog !== undefined
			? parseCatalogSource(raw.catalog, prefix)
			: undefined
	const entries = catalog ? [] : raw.models
	if (!Array.isArray(entries) || (!catalog && entries.length === 0)) {
		failDef(`defineProvider(${prefix}): models must be a non-empty array`)
	}
	const seenIds = new Set<string>()
	const models: ExtensionModelDef[] = []
	for (const entry of entries) {
		if (!isRecord(entry)) {
			failDef(`defineProvider(${prefix}): each model must be an object`)
		}
		if (
			typeof entry.id !== 'string' ||
			entry.id.length === 0 ||
			entry.id.includes(':') ||
			/\s/u.test(entry.id)
		) {
			failDef(
				`defineProvider(${prefix}): model id must be a non-empty string without ":" or whitespace`,
			)
		}
		if (seenIds.has(entry.id)) {
			failDef(`defineProvider(${prefix}): duplicate model id "${entry.id}"`)
		}
		seenIds.add(entry.id)
		if (typeof entry.name !== 'string' || entry.name.trim().length === 0) {
			failDef(
				`defineProvider(${prefix}): model "${entry.id}" requires a non-empty name`,
			)
		}
		if (typeof entry.task !== 'string' || entry.task.trim().length === 0) {
			failDef(`defineProvider(${prefix}): model "${entry.id}" requires a task`)
		}
		let tool: string | undefined
		if (isMcp) {
			if (typeof entry.tool !== 'string' || !MCP_TOOL_RE.test(entry.tool)) {
				failDef(
					`defineProvider(${prefix}): MCP model "${entry.id}" requires a valid paid tool name`,
				)
			}
			if (mcpConfig!.free.has(entry.tool)) {
				failDef(
					`defineProvider(${prefix}): paid tool "${entry.tool}" (model "${entry.id}") must not appear in mcp.free`,
				)
			}
			if (mcpConfig!.probe.tool === entry.tool) {
				failDef(
					`defineProvider(${prefix}): mcp.probe.tool "${entry.tool}" must be a free read, not paid model "${entry.id}"'s tool`,
				)
			}
			tool = entry.tool
		} else if (entry.tool !== undefined) {
			failDef(
				`defineProvider(${prefix}): model "${entry.id}" tool is only valid on MCP extensions`,
			)
		}

		const input = resolveModelSchema(entry.input, {
			prefix,
			modelId: entry.id,
			slot: 'input',
		})
		const outputSchema =
			entry.output !== undefined
				? resolveModelSchema(entry.output, {
						prefix,
						modelId: entry.id,
						slot: 'output',
					})
				: undefined
		if (entry.example !== undefined && !isRecord(entry.example)) {
			failDef(
				`defineProvider(${prefix}): model "${entry.id}" example must be an object`,
			)
		}
		if (entry.price !== undefined && typeof entry.price !== 'function') {
			failDef(
				`defineProvider(${prefix}): model "${entry.id}" price must be a function`,
			)
		}
		models.push({
			id: entry.id,
			name: entry.name.trim(),
			description:
				typeof entry.description === 'string' ? entry.description : '',
			task: normalizeTask(entry.task),
			...(tool !== undefined ? { tool } : {}),
			input,
			...(outputSchema ? { output: outputSchema } : {}),
			...(entry.example ? { example: entry.example } : {}),
			...(entry.price
				? { price: entry.price as ExtensionModelDef['price'] }
				: {}),
		})
	}

	if (isMcp) {
		const samples =
			raw.samples !== undefined
				? validateMcpSamples(raw.samples, prefix)
				: undefined
		return {
			transport: 'mcp',
			prefix,
			name: raw.name.trim(),
			settings: {},
			mcp: mcpConfig!,
			models,
			...(raw.upload
				? { upload: raw.upload as ValidatedMcpExtensionDef['upload'] }
				: {}),
			submit: raw.submit as ValidatedMcpExtensionDef['submit'],
			...(label !== undefined ? { label } : {}),
			answer: raw.answer as ValidatedMcpExtensionDef['answer'],
			poll: raw.poll as ValidatedMcpExtensionDef['poll'],
			...(raw.find
				? { find: raw.find as ValidatedMcpExtensionDef['find'] }
				: {}),
			...(raw.lookup
				? { lookup: raw.lookup as ValidatedMcpExtensionDef['lookup'] }
				: {}),
			...(raw.balance
				? { balance: raw.balance as ValidatedMcpExtensionDef['balance'] }
				: {}),
			...(samples !== undefined ? { samples } : {}),
		}
	}

	const samples =
		raw.samples !== undefined
			? validateHttpSamples(raw.samples, prefix)
			: undefined

	return {
		transport: 'http',
		prefix,
		name: raw.name.trim(),
		settings,
		baseUrl: baseUrl!,
		...(catalog ? { catalog } : {}),
		...(raw.quote
			? { quote: raw.quote as ValidatedHttpExtensionDef['quote'] }
			: {}),
		...(raw.headers
			? { headers: raw.headers as ValidatedHttpExtensionDef['headers'] }
			: {}),
		models,
		...(raw.upload
			? { upload: raw.upload as ValidatedHttpExtensionDef['upload'] }
			: {}),
		submit: raw.submit as ValidatedHttpExtensionDef['submit'],
		...(label !== undefined ? { label } : {}),
		answer: raw.answer as ValidatedHttpExtensionDef['answer'],
		poll: raw.poll as ValidatedHttpExtensionDef['poll'],
		...(raw.find
			? { find: raw.find as ValidatedHttpExtensionDef['find'] }
			: {}),
		...(raw.lookup
			? { lookup: raw.lookup as ValidatedHttpExtensionDef['lookup'] }
			: {}),
		...(raw.balance
			? { balance: raw.balance as ValidatedHttpExtensionDef['balance'] }
			: {}),
		...(samples !== undefined ? { samples } : {}),
	}
}

function validateSampleResponse(
	raw: unknown,
	where: string,
	allowId: boolean,
): ExtensionSampleResponse & { id?: string } {
	if (!isRecord(raw) || !('body' in raw)) {
		failDef(`${where}: expected { status?: number, body: <vendor JSON> }`)
	}
	if (
		raw.status !== undefined &&
		(typeof raw.status !== 'number' ||
			!Number.isInteger(raw.status) ||
			raw.status < 100 ||
			raw.status > 599)
	) {
		failDef(`${where}.status: expected an HTTP status code (100–599)`)
	}
	if (allowId && raw.id !== undefined && typeof raw.id !== 'string') {
		failDef(`${where}.id: expected a string`)
	}
	return {
		...(raw.status !== undefined ? { status: raw.status as number } : {}),
		body: raw.body,
		...(allowId && typeof raw.id === 'string' ? { id: raw.id } : {}),
	}
}

function validateHttpSamples(raw: unknown, prefix: string): ExtensionSamples {
	if (!isRecord(raw)) {
		failDef(`defineProvider(${prefix}): samples must be an object`)
	}
	for (const key of Object.keys(raw)) {
		if (!HTTP_SAMPLE_TOP_KEYS.has(key)) {
			failDef(
				`defineProvider(${prefix}): unknown samples key "${key}" (expected upload, answer, poll, find, or balance)`,
			)
		}
	}

	const out: ExtensionSamples = {}
	if (raw.upload !== undefined) out.upload = raw.upload
	if (raw.balance !== undefined) out.balance = raw.balance

	if (raw.answer !== undefined) {
		if (!isRecord(raw.answer)) {
			failDef(`defineProvider(${prefix}): samples.answer must be an object`)
		}
		for (const key of Object.keys(raw.answer)) {
			if (!SAMPLE_ANSWER_KEY_SET.has(key)) {
				failDef(
					`defineProvider(${prefix}): unknown samples.answer key "${key}" (expected accepted, rejected, busy, or account)`,
				)
			}
		}
		const ans: NonNullable<ExtensionSamples['answer']> = {}
		if (raw.answer.accepted !== undefined) {
			ans.accepted = validateSampleResponse(
				raw.answer.accepted,
				`defineProvider(${prefix}): samples.answer.accepted`,
				true,
			)
		}
		for (const kind of ['rejected', 'busy', 'account'] as const) {
			const entry = raw.answer[kind]
			if (entry === undefined) continue
			const where = `defineProvider(${prefix}): samples.answer.${kind}`
			if (Array.isArray(entry)) {
				ans[kind] = entry.map((item, i) =>
					validateSampleResponse(item, `${where}[${i}]`, false),
				)
			} else {
				ans[kind] = validateSampleResponse(entry, where, false)
			}
		}
		out.answer = ans
	}

	if (raw.poll !== undefined) {
		if (!isRecord(raw.poll)) {
			failDef(`defineProvider(${prefix}): samples.poll must be an object`)
		}
		for (const key of Object.keys(raw.poll)) {
			if (!SAMPLE_POLL_KEY_SET.has(key)) {
				failDef(
					`defineProvider(${prefix}): unknown samples.poll key "${key}" (expected waiting, done, failed, expired, or refreshed)`,
				)
			}
		}
		out.poll = {
			...(raw.poll.waiting !== undefined ? { waiting: raw.poll.waiting } : {}),
			...(raw.poll.done !== undefined ? { done: raw.poll.done } : {}),
			...(raw.poll.failed !== undefined ? { failed: raw.poll.failed } : {}),
			...(raw.poll.expired !== undefined ? { expired: raw.poll.expired } : {}),
			...(raw.poll.refreshed !== undefined
				? { refreshed: raw.poll.refreshed }
				: {}),
		}
	}

	if (raw.find !== undefined) {
		if (
			!isRecord(raw.find) ||
			!('body' in raw.find) ||
			typeof raw.find.label !== 'string' ||
			raw.find.label.length === 0
		) {
			failDef(
				`defineProvider(${prefix}): samples.find requires { body: <vendor JSON>, label: '<example label in body>', id?: '<expected task id>' }`,
			)
		}
		if (raw.find.id !== undefined && typeof raw.find.id !== 'string') {
			failDef(`defineProvider(${prefix}): samples.find.id must be a string`)
		}
		out.find = {
			body: raw.find.body,
			label: raw.find.label,
			...(typeof raw.find.id === 'string' ? { id: raw.find.id } : {}),
		}
	}

	return out
}

function validateMcpSampleCalls(
	raw: unknown,
	where: string,
): readonly McpSampleCall[] {
	if (!Array.isArray(raw)) {
		failDef(
			`${where}: expected an array of { tool, input, value | error } call samples`,
		)
	}
	return raw.map((item, i) => {
		const at = `${where}[${i}]`
		if (!isRecord(item) || typeof item.tool !== 'string' || !item.tool) {
			failDef(`${at}: expected { tool: string, input: object, value | error }`)
		}
		if (!isRecord(item.input)) {
			failDef(`${at}.input: expected a plain object`)
		}
		const hasValue = 'value' in item && item.value !== undefined
		const hasError = 'error' in item && item.error !== undefined
		if (hasValue === hasError) {
			failDef(`${at}: provide either value or error (not both, not neither)`)
		}
		if (hasError && typeof item.error !== 'string') {
			failDef(`${at}.error: expected a string`)
		}
		return hasError
			? { tool: item.tool, input: item.input, error: item.error as string }
			: { tool: item.tool, input: item.input, value: item.value }
	})
}

function validateMcpAnswerReply(
	raw: unknown,
	where: string,
	allowId: boolean,
): McpAnswerReply & { id?: string } {
	if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
		failDef(
			`${where}: expected { ok: true, value } or { ok: false, message: string }`,
		)
	}
	if (raw.ok) {
		if (!('value' in raw)) {
			failDef(`${where}: { ok: true } requires a value field`)
		}
		if (allowId && raw.id !== undefined && typeof raw.id !== 'string') {
			failDef(`${where}.id: expected a string`)
		}
		return {
			ok: true,
			value: raw.value,
			...(allowId && typeof raw.id === 'string' ? { id: raw.id } : {}),
		}
	}
	if (typeof raw.message !== 'string') {
		failDef(`${where}: { ok: false } requires a message string`)
	}
	return { ok: false, message: raw.message }
}

function validateMcpPollSample(raw: unknown, where: string): McpPollSample {
	if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) {
		failDef(`${where}: expected { id: string, calls: [...] }`)
	}
	return {
		id: raw.id,
		calls: validateMcpSampleCalls(raw.calls, `${where}.calls`),
	}
}

function validateMcpSamples(raw: unknown, prefix: string): McpExtensionSamples {
	if (!isRecord(raw)) {
		failDef(`defineProvider(${prefix}): samples must be an object`)
	}
	for (const key of Object.keys(raw)) {
		if (!MCP_SAMPLE_TOP_KEYS.has(key)) {
			failDef(
				`defineProvider(${prefix}): unknown samples key "${key}" (expected upload, answer, poll, lookup, find, or balance)`,
			)
		}
	}

	const out: McpExtensionSamples = {}
	if (raw.upload !== undefined) {
		out.upload = validateMcpSampleCalls(
			raw.upload,
			`defineProvider(${prefix}): samples.upload`,
		)
	}
	if (raw.balance !== undefined) {
		out.balance = validateMcpSampleCalls(
			raw.balance,
			`defineProvider(${prefix}): samples.balance`,
		)
	}
	if (raw.answer !== undefined) {
		if (!isRecord(raw.answer)) {
			failDef(`defineProvider(${prefix}): samples.answer must be an object`)
		}
		for (const key of Object.keys(raw.answer)) {
			if (!SAMPLE_ANSWER_KEY_SET.has(key)) {
				failDef(
					`defineProvider(${prefix}): unknown samples.answer key "${key}" (expected accepted, rejected, busy, or account)`,
				)
			}
		}
		const ans: NonNullable<McpExtensionSamples['answer']> = {}
		if (raw.answer.accepted !== undefined) {
			ans.accepted = validateMcpAnswerReply(
				raw.answer.accepted,
				`defineProvider(${prefix}): samples.answer.accepted`,
				true,
			)
		}
		for (const kind of ['rejected', 'busy', 'account'] as const) {
			const entry = raw.answer[kind]
			if (entry === undefined) continue
			const where = `defineProvider(${prefix}): samples.answer.${kind}`
			if (Array.isArray(entry)) {
				ans[kind] = entry.map((item, i) =>
					validateMcpAnswerReply(item, `${where}[${i}]`, false),
				)
			} else {
				ans[kind] = validateMcpAnswerReply(entry, where, false)
			}
		}
		out.answer = ans
	}
	if (raw.poll !== undefined) {
		if (!isRecord(raw.poll)) {
			failDef(`defineProvider(${prefix}): samples.poll must be an object`)
		}
		for (const key of Object.keys(raw.poll)) {
			if (!MCP_SAMPLE_POLL_KEY_SET.has(key)) {
				failDef(
					`defineProvider(${prefix}): unknown samples.poll key "${key}" (expected ${MCP_SAMPLE_POLL_KEYS.join(', ')})`,
				)
			}
		}
		const pollOut: NonNullable<McpExtensionSamples['poll']> = {}
		for (const key of MCP_SAMPLE_POLL_KEYS) {
			if (raw.poll[key] !== undefined) {
				pollOut[key] = validateMcpPollSample(
					raw.poll[key],
					`defineProvider(${prefix}): samples.poll.${key}`,
				)
			}
		}
		out.poll = pollOut
	}
	if (raw.lookup !== undefined) {
		if (!isRecord(raw.lookup)) {
			failDef(`defineProvider(${prefix}): samples.lookup must be an object`)
		}
		for (const key of Object.keys(raw.lookup)) {
			if (key !== 'found' && key !== 'missing') {
				failDef(
					`defineProvider(${prefix}): unknown samples.lookup key "${key}" (expected found or missing)`,
				)
			}
		}
		const lookupOut: NonNullable<McpExtensionSamples['lookup']> = {}
		if (raw.lookup.found !== undefined) {
			const f = raw.lookup.found
			const where = `defineProvider(${prefix}): samples.lookup.found`
			if (
				!isRecord(f) ||
				typeof f.label !== 'string' ||
				!f.label ||
				typeof f.tool !== 'string' ||
				!f.tool ||
				typeof f.id !== 'string' ||
				!f.id
			) {
				failDef(
					`${where}: expected { label: string, tool: string, id: string, calls: [...] }`,
				)
			}
			lookupOut.found = {
				label: f.label,
				tool: f.tool,
				id: f.id,
				calls: validateMcpSampleCalls(f.calls, `${where}.calls`),
			}
		}
		if (raw.lookup.missing !== undefined) {
			const m = raw.lookup.missing
			const where = `defineProvider(${prefix}): samples.lookup.missing`
			if (
				!isRecord(m) ||
				typeof m.label !== 'string' ||
				!m.label ||
				typeof m.tool !== 'string' ||
				!m.tool
			) {
				failDef(
					`${where}: expected { label: string, tool: string, calls: [...] }`,
				)
			}
			lookupOut.missing = {
				label: m.label,
				tool: m.tool,
				calls: validateMcpSampleCalls(m.calls, `${where}.calls`),
			}
		}
		out.lookup = lookupOut
	}
	if (raw.find !== undefined) {
		const where = `defineProvider(${prefix}): samples.find`
		if (
			!isRecord(raw.find) ||
			typeof raw.find.label !== 'string' ||
			!raw.find.label
		) {
			failDef(`${where}: expected { label: string, id?: string, calls: [...] }`)
		}
		if (raw.find.id !== undefined && typeof raw.find.id !== 'string') {
			failDef(`${where}.id: expected a string`)
		}
		out.find = {
			label: raw.find.label,
			...(typeof raw.find.id === 'string' ? { id: raw.find.id } : {}),
			calls: validateMcpSampleCalls(raw.find.calls, `${where}.calls`),
		}
	}

	return out
}

function schemaForSetting(kind: SettingKind): v.GenericSchema {
	switch (kind) {
		case 'secret':
			return Secret
		case 'string':
			return v.string()
		case 'number':
			return v.pipe(v.number(), v.finite())
		case 'boolean':
			return v.boolean()
		default: {
			const _exhaustive: never = kind
			return _exhaustive
		}
	}
}

function buildProvider(
	definition: ExtensionDefinition<readonly ExtensionSchema[]>,
	mcpOverrides?: McpTransportOverrides,
): (raw?: Record<string, unknown>) => ExtensionAccount {
	const validated = validateDefinition(definition)

	const settingEntries: Record<string, v.GenericSchema> = {}
	for (const [key, kind] of Object.entries(validated.settings)) {
		settingEntries[key] = schemaForSetting(kind)
	}
	const AccountSchema =
		validated.transport === 'mcp'
			? v.strictObject({
					account: MCP_ACCOUNT_NAME,
					usdPerCredit: v.optional(Usd),
				})
			: v.strictObject({
					account: v.optional(ACCOUNT_NAME, 'main'),
					usdPerCredit: v.optional(Usd),
					...settingEntries,
				})

	const asAccount = (account: VendorAccount): ExtensionAccountData => {
		if (!isExtensionAccount(account) || account[EXTENSION_VENDOR] !== vendor) {
			throw new Error(
				`Invalid ${validated.prefix} account "${account.account}".`,
			)
		}
		return account
	}

	const vendor = createExtensionVendor(validated, asAccount, mcpOverrides)

	return (raw: Record<string, unknown> = {}): ExtensionAccount => {
		const parsed = v.safeParse(AccountSchema, raw)
		if (!parsed.success) {
			const issue: v.BaseIssue<unknown> = parsed.issues[0]
			const reason =
				issue.kind === 'validation' && issue.type === 'check'
					? issue.message
					: `expected ${issue.expected ?? 'another value'}`
			const path = v.getDotPath(issue)
			throw new ConfigError(
				`${validated.prefix}${path ? `.${path}` : ''}: ${reason}`,
			)
		}
		const outputObj = parsed.output as Record<string, unknown>
		const settings: Record<string, unknown> = {}
		for (const key of Object.keys(validated.settings)) {
			settings[key] = outputObj[key]
		}
		const accountName = outputObj.account as string
		const usdPerCredit = outputObj.usdPerCredit as number | undefined
		return {
			kind: validated.prefix,
			account: accountName,
			...(usdPerCredit !== undefined ? { usdPerCredit } : {}),
			settings,
			[EXTENSION_ACCOUNT]: true,
			[EXTENSION_VENDOR]: vendor,
		}
	}
}

/**
 * Defines a custom HTTP or MCP provider extension. Returns the function a user
 * calls in `pica.config.ts`.
 */
export function defineProvider<
	const TModels extends readonly ExtensionSchema[],
>(
	definition: HttpExtensionDefinition<TModels>,
): (raw?: Record<string, unknown>) => ExtensionAccount
export function defineProvider<
	const TModels extends readonly ExtensionSchema[],
>(
	definition: McpExtensionDefinition<TModels>,
): (raw: { account: string; usdPerCredit?: number }) => ExtensionAccount
export function defineProvider<
	const TModels extends readonly ExtensionSchema[],
>(
	definition: ExtensionDefinition<TModels>,
): (raw?: Record<string, unknown>) => ExtensionAccount
export function defineProvider<
	const TModels extends readonly ExtensionSchema[],
>(
	definition: ExtensionDefinition<TModels>,
): (raw?: Record<string, unknown>) => ExtensionAccount {
	return buildProvider(definition)
}

/** Internal test helper injecting a fake MCP transport / fetch for offline tests. */
export function defineMcpProviderForTest<
	const TModels extends readonly ExtensionSchema[],
>(
	definition: McpExtensionDefinition<TModels>,
	mcpOverrides: McpTransportOverrides,
): (raw: { account: string; usdPerCredit?: number }) => ExtensionAccount {
	return buildProvider(definition, mcpOverrides)
}

export function isExtensionAccount(value: unknown): value is ExtensionAccount {
	return (
		typeof value === 'object' &&
		value !== null &&
		EXTENSION_ACCOUNT in value &&
		(value as Record<PropertyKey, unknown>)[EXTENSION_ACCOUNT] === true &&
		EXTENSION_VENDOR in value
	)
}

export function extensionVendorOf(account: VendorAccount): Vendor | null {
	return isExtensionAccount(account) ? account[EXTENSION_VENDOR] : null
}
