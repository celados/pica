// What `pica.config.ts` imports from `@celados/pica/config`.
import * as v from 'valibot'

import type { ExtensionAccount } from '../extension/define.ts'
import type { Vendor } from '../vendors/vendor.ts'

import { extensionVendorOf, isExtensionAccount } from '../extension/define.ts'
import { ConfigError } from './error.ts'
import { Secret, Usd } from './secret.ts'

export { ConfigError } from './error.ts'

const FalAccount = v.strictObject({
	/** Names the account in the ledger; changing the key does not change it. */
	account: v.optional(v.pipe(v.string(), v.regex(/^[\w.-]+$/u)), 'main'),
	apiKey: Secret,
})

const HiggsfieldAccount = v.strictObject({
	/** As `mcpx` names it. */
	account: v.pipe(v.string(), v.regex(/^[\w.@-]+$/u)),
	usdPerCredit: Usd,
})

const R2StorageConfig = v.strictObject({
	accountId: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9_-]*$/iu)),
	bucket: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9.-]*$/iu)),
	accessKeyId: Secret,
	secretAccessKey: Secret,
	prefix: v.optional(
		v.pipe(
			v.string(),
			v.check(
				(value) => !value.includes('..') && !/[\x00-\x1f\s]/u.test(value),
				'must not contain ".." or whitespace',
			),
			v.transform((value) => value.replace(/^\/+|\/+$/gu, '')),
		),
		'',
	),
})

const StorageConfig = v.variant('kind', [
	v.strictObject({ kind: v.literal('r2'), ...R2StorageConfig.entries }),
])

export const FalProviderSchema = v.strictObject({
	kind: v.literal('fal'),
	...FalAccount.entries,
})

export const HiggsfieldProviderSchema = v.strictObject({
	kind: v.literal('hf'),
	...HiggsfieldAccount.entries,
})

const BuiltinProviderConfig = v.variant('kind', [
	FalProviderSchema,
	HiggsfieldProviderSchema,
])

const ExtensionProviderSchema = v.custom<ExtensionAccount>(
	isExtensionAccount,
	'a provider account from fal(), higgsfield(), or defineProvider()',
)

const ProviderConfig = v.union([BuiltinProviderConfig, ExtensionProviderSchema])

function hasDistinctExtensionPrefix(
	all: v.InferOutput<typeof ProviderConfig>[],
): boolean {
	const seen = new Map<string, Vendor>()
	for (const each of all) {
		const vendor = extensionVendorOf(each)
		if (!vendor) continue
		const existing = seen.get(vendor.prefix)
		if (existing && existing !== vendor) return false
		seen.set(vendor.prefix, vendor)
	}
	return true
}

/** One `pica.config.ts` as written: what it leaves out, the next one says. */
const Layer = v.strictObject({
	providers: v.optional(
		v.pipe(
			v.array(ProviderConfig),
			v.minLength(1),
			v.check(
				(all) =>
					new Set(all.map((each) => `${each.kind}:${each.account}`)).size ===
					all.length,
				'two accounts of one provider need different names (account)',
			),
			v.check(
				hasDistinctExtensionPrefix,
				'two different provider extensions cannot share the same prefix',
			),
		),
	),
	outDir: v.optional(v.pipe(v.string(), v.nonEmpty())),
	storage: v.optional(StorageConfig),
	budget: v.optional(
		v.strictObject({
			perRunUsd: v.optional(Usd),
			perDayUsd: v.optional(Usd),
			allowUnpriced: v.optional(v.array(v.string())),
		}),
	),
})

export type ConfigLayer = v.InferOutput<typeof Layer>

export type PicaConfig = {
	providers: NonNullable<ConfigLayer['providers']>
	outDir: string
	storage: ConfigLayer['storage']
	budget: { perRunUsd: number; perDayUsd: number; allowUnpriced: string[] }
}

function parse<S extends v.GenericSchema>(
	schema: S,
	value: unknown,
): v.InferOutput<S> {
	const parsed = v.safeParse(schema, value)
	if (parsed.success) return parsed.output
	const issue = parsed.issues[0]
	const reason =
		issue.kind === 'validation' && issue.type === 'check'
			? issue.message
			: `expected ${issue.expected ?? 'another value'}`
	throw new ConfigError(
		`${v.getDotPath(issue) ?? 'the config'}: ${reason}`.trim(),
	)
}

export const fal = (account: v.InferInput<typeof FalAccount>) => ({
	kind: 'fal' as const,
	...parse(FalAccount, account),
})

export const higgsfield = (
	account: v.InferInput<typeof HiggsfieldAccount>,
) => ({
	kind: 'hf' as const,
	...parse(HiggsfieldAccount, account),
})

export const r2 = (storage: v.InferInput<typeof R2StorageConfig>) => ({
	kind: 'r2' as const,
	...parse(R2StorageConfig, storage),
})

export const definePica = (config: v.InferInput<typeof Layer>): ConfigLayer =>
	parse(Layer, config)

export const parseLayer = (value: unknown): ConfigLayer => parse(Layer, value)

/**
 * The project's own file over the shared one over the defaults. A list is
 * replaced whole; a budget limit by limit, so naming one does not lift another.
 */
export function resolveConfig(
	project: ConfigLayer,
	shared: ConfigLayer,
): PicaConfig {
	const limit = <K extends keyof PicaConfig['budget']>(
		name: K,
		fallback: PicaConfig['budget'][K],
	) =>
		(project.budget?.[name] ??
			shared.budget?.[name] ??
			fallback) as PicaConfig['budget'][K]
	return {
		providers: project.providers ??
			shared.providers ?? [fal({ apiKey: 'env:FAL_KEY' })],
		outDir: project.outDir ?? shared.outDir ?? './pica-files',
		storage: project.storage ?? shared.storage,
		budget: {
			perRunUsd: limit('perRunUsd', 5),
			perDayUsd: limit('perDayUsd', 20),
			allowUnpriced: limit('allowUnpriced', []),
		},
	}
}

/** Built-in vendors plus any unique extension vendors configured in `config.providers`. */
export function vendorsOfConfig(
	config: Pick<PicaConfig, 'providers'>,
	builtins: readonly Vendor[],
): readonly Vendor[] {
	const out: Vendor[] = [...builtins]
	const seen = new Set(builtins.map((each) => each.prefix))
	for (const account of config.providers) {
		const vendor = extensionVendorOf(account)
		if (!vendor || seen.has(vendor.prefix)) continue
		seen.add(vendor.prefix)
		out.push(vendor)
	}
	return out
}
