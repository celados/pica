import { isRecord } from '@celados/pica-core/pointer'
import { normalizeTask } from '@celados/pica-core/types'
import * as v from 'valibot'

import type {
	ExtensionDefinition,
	ExtensionSampleResponse,
	ExtensionSamples,
	ExtensionSchema,
	SettingKind,
} from '../docs/extension.d.ts'
import type { Vendor, VendorAccount } from '../vendors/vendor.ts'
import type {
	ExtensionAccountData,
	ExtensionModelDef,
	ValidatedExtensionDef,
} from './adapter.ts'

import { ConfigError } from '../config/error.ts'
import { Secret, Usd } from '../config/secret.ts'
import { createExtensionVendor } from './adapter.ts'
import { file, resolveModelSchema } from './schema.ts'
import { SAMPLE_ANSWER_KEYS, SAMPLE_POLL_KEYS } from './self-check.ts'

export type { ExtensionDefinition }
export { output } from './output.ts'
export { file, v }

const EXTENSION_VENDOR = Symbol('pica.extension.vendor')
const EXTENSION_ACCOUNT = Symbol('pica.extension.account')

const PREFIX_RE = /^[a-z][a-z0-9-]*$/u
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
const SAMPLE_TOP_KEYS: ReadonlySet<string> = new Set([
	'upload',
	'answer',
	'poll',
	'find',
	'balance',
])
const SAMPLE_ANSWER_KEY_SET: ReadonlySet<string> = new Set(SAMPLE_ANSWER_KEYS)
const SAMPLE_POLL_KEY_SET: ReadonlySet<string> = new Set(SAMPLE_POLL_KEYS)
const ACCOUNT_NAME = v.pipe(v.string(), v.regex(/^[\w.-]+$/u))

export type ExtensionAccount = ExtensionAccountData & {
	readonly [EXTENSION_ACCOUNT]: true
	readonly [EXTENSION_VENDOR]: Vendor
}

function failDef(message: string): never {
	throw new ConfigError(message)
}

function validateBaseUrl(raw: unknown, prefix: string): string {
	if (typeof raw !== 'string' || raw.trim().length === 0) {
		failDef(`defineProvider(${prefix}): baseUrl must be an http(s) URL string`)
	}
	let parsed: URL
	try {
		parsed = new URL(raw)
	} catch {
		failDef(`defineProvider(${prefix}): baseUrl is not a valid URL`)
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		failDef(`defineProvider(${prefix}): baseUrl must use http: or https:`)
	}
	return parsed.toString().replace(/\/+$/u, '')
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
	const baseUrl = validateBaseUrl(raw.baseUrl, prefix)

	const settings: Record<string, SettingKind> = {}
	if (raw.settings !== undefined) {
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

	if (raw.headers !== undefined && typeof raw.headers !== 'function') {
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
			`defineProvider(${prefix}): submit() must be synchronous (not async) and return { path, json }; perform file uploads in upload(), not submit().`,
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
	if (raw.find !== undefined && label === undefined) {
		failDef(
			`defineProvider(${prefix}): find() requires label (top-level request body field name, e.g. label: 'external_task_id') so Pica writes the attempt id into each request and can match it in find().`,
		)
	}

	if (!Array.isArray(raw.models) || raw.models.length === 0) {
		failDef(`defineProvider(${prefix}): models must be a non-empty array`)
	}
	const seenIds = new Set<string>()
	const models: ExtensionModelDef[] = []
	for (const entry of raw.models) {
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
			input,
			...(outputSchema ? { output: outputSchema } : {}),
			...(entry.example ? { example: entry.example } : {}),
			...(entry.price
				? { price: entry.price as ExtensionModelDef['price'] }
				: {}),
		})
	}

	const samples =
		raw.samples !== undefined ? validateSamples(raw.samples, prefix) : undefined

	return {
		prefix,
		name: raw.name.trim(),
		settings,
		baseUrl,
		...(raw.headers
			? { headers: raw.headers as ValidatedExtensionDef['headers'] }
			: {}),
		models,
		...(raw.upload
			? { upload: raw.upload as ValidatedExtensionDef['upload'] }
			: {}),
		submit: raw.submit as ValidatedExtensionDef['submit'],
		...(label !== undefined ? { label } : {}),
		answer: raw.answer as ValidatedExtensionDef['answer'],
		poll: raw.poll as ValidatedExtensionDef['poll'],
		...(raw.find ? { find: raw.find as ValidatedExtensionDef['find'] } : {}),
		...(raw.balance
			? { balance: raw.balance as ValidatedExtensionDef['balance'] }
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

function validateSamples(raw: unknown, prefix: string): ExtensionSamples {
	if (!isRecord(raw)) {
		failDef(`defineProvider(${prefix}): samples must be an object`)
	}
	for (const key of Object.keys(raw)) {
		if (!SAMPLE_TOP_KEYS.has(key)) {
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

/**
 * Defines a custom provider extension. Returns the function a user calls in
 * `pica.config.ts` (e.g. `tripo({ apiKey: 'latch://…', usdPerCredit: 0 })`).
 */
export function defineProvider<
	const TModels extends readonly ExtensionSchema[],
>(definition: ExtensionDefinition<TModels>) {
	const validated = validateDefinition(definition)

	const settingEntries: Record<string, v.GenericSchema> = {}
	for (const [key, kind] of Object.entries(validated.settings)) {
		settingEntries[key] = schemaForSetting(kind)
	}
	const AccountSchema = v.strictObject({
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

	const vendor = createExtensionVendor(validated, asAccount)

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
