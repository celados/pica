// What `pica.config.ts` imports from `@celados/pica/config`.
import * as v from 'valibot'

import { isSecretRef } from '../secrets.ts'

const Usd = v.pipe(v.number(), v.finite(), v.minValue(0))

const FalAccount = v.strictObject({
	/** Names the account in the ledger; changing the key does not change it. */
	account: v.optional(v.pipe(v.string(), v.regex(/^[\w.-]+$/u)), 'main'),
	apiKey: v.pipe(
		v.string(),
		v.check(
			isSecretRef,
			'must be a reference (env:, file: or latch://), never the key itself',
		),
	),
})

const HiggsfieldAccount = v.strictObject({
	/** As `mcpx` names it. */
	account: v.pipe(v.string(), v.regex(/^[\w.@-]+$/u)),
	usdPerCredit: Usd,
})

const ProviderConfig = v.variant('kind', [
	v.strictObject({ kind: v.literal('fal'), ...FalAccount.entries }),
	v.strictObject({ kind: v.literal('hf'), ...HiggsfieldAccount.entries }),
])

const Config = v.strictObject({
	providers: v.pipe(
		v.array(ProviderConfig),
		v.minLength(1),
		v.check(
			(all) =>
				new Set(all.map((each) => `${each.kind}:${each.account}`)).size ===
				all.length,
			'two accounts of one provider need different names (account)',
		),
	),
	outDir: v.optional(v.pipe(v.string(), v.nonEmpty()), './pica-files'),
	budget: v.optional(
		v.strictObject({
			perRunUsd: v.optional(Usd, 5),
			perDayUsd: v.optional(Usd, 20),
			allowUnpriced: v.optional(v.array(v.string()), []),
		}),
		{},
	),
})

export type PicaConfig = v.InferOutput<typeof Config>

/** Never repeats a value: it may be a key pasted by mistake. */
export class ConfigError extends Error {}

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

export const definePica = (config: v.InferInput<typeof Config>): PicaConfig =>
	parse(Config, config)

export const parseConfig = (value: unknown): PicaConfig => parse(Config, value)
