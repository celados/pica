import type { Task } from '@celados/pica-core/types'

import { isRecord } from '@celados/pica-core/pointer'
import { normalizeTask } from '@celados/pica-core/types'
import * as v from 'valibot'

import type { Vendor, VendorAccount } from '../vendors/vendor.ts'
import type {
	ExtensionAccountData,
	ExtensionModelDef,
	SettingKind,
	ValidatedExtensionDef,
} from './adapter.ts'

import { ConfigError } from '../config/error.ts'
import { Secret, Usd } from '../config/secret.ts'
import { createExtensionVendor } from './adapter.ts'

export { output } from './output.ts'

const EXTENSION_VENDOR = Symbol('pica.extension.vendor')
const EXTENSION_ACCOUNT = Symbol('pica.extension.account')

const PREFIX_RE = /^[a-z][a-z0-9-]*$/u
const RESERVED_PREFIXES: ReadonlySet<string> = new Set(['fal', 'hf', 'pica'])
const RESERVED_SETTINGS: ReadonlySet<string> = new Set([
	'kind',
	'account',
	'usdPerCredit',
])
const SETTING_KINDS: ReadonlySet<string> = new Set([
	'secret',
	'string',
	'number',
	'boolean',
])
const ACCOUNT_NAME = v.pipe(v.string(), v.regex(/^[\w.-]+$/u))

export type ExtensionAccount = ExtensionAccountData & {
	readonly [EXTENSION_ACCOUNT]: true
	readonly [EXTENSION_VENDOR]: Vendor
}

export type ExtensionDefinition = {
	prefix: string
	name: string
	settings?: Record<string, SettingKind>
	baseUrl: string
	headers?: ValidatedExtensionDef['headers']
	models: {
		id: string
		name: string
		description?: string
		task: Task | string
		input: Record<string, unknown>
		output?: Record<string, unknown>
		example?: Record<string, unknown>
		price?: ExtensionModelDef['price']
	}[]
	upload?: ValidatedExtensionDef['upload']
	submit: ValidatedExtensionDef['submit']
	label?: string
	answer: ValidatedExtensionDef['answer']
	poll: ValidatedExtensionDef['poll']
	find?: ValidatedExtensionDef['find']
	balance?: ValidatedExtensionDef['balance']
	samples?: unknown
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
			`defineProvider(${prefix}): find requires label so the base can match attempts`,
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
		if (!isRecord(entry.input)) {
			failDef(
				`defineProvider(${prefix}): model "${entry.id}" requires an input JSON Schema object`,
			)
		}
		if (entry.output !== undefined && !isRecord(entry.output)) {
			failDef(
				`defineProvider(${prefix}): model "${entry.id}" output must be a JSON Schema object`,
			)
		}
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
			input: entry.input,
			...(entry.output ? { output: entry.output } : {}),
			...(entry.example ? { example: entry.example } : {}),
			...(entry.price
				? { price: entry.price as ExtensionModelDef['price'] }
				: {}),
		})
	}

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
	}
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
export function defineProvider(definition: ExtensionDefinition) {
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
