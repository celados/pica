import { isRecord } from '@celados/pica-core/pointer'
import { validateSchema } from '@celados/pica-core/schema'
import { normalizeTask } from '@celados/pica-core/types'
import * as v from 'valibot'

import type { ExtensionCatalog } from '../docs/extension.d.ts'
import type { ExtensionModelDef } from './shared.ts'

import { ConfigError } from '../config/error.ts'
import { checkModelSchema } from './self-check.ts'

const nonempty = v.pipe(v.string(), v.trim(), v.nonEmpty())
const ttlMs = v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0)))
const sourceSchema = v.union([
	v.strictObject({ file: nonempty }),
	v.strictObject({
		url: v.pipe(nonempty, v.url(), v.regex(/^https?:\/\//iu)),
		ttlMs,
	}),
	v.strictObject({
		key: nonempty,
		ttlMs,
		collect: v.custom<Extract<ExtensionCatalog, { key: string }>['collect']>(
			(value) => typeof value === 'function',
		),
	}),
])

export function parseCatalogSource(
	raw: unknown,
	prefix: string,
): ExtensionCatalog {
	const result = v.safeParse(sourceSchema, raw)
	if (!result.success) {
		throw new ConfigError(
			`defineProvider(${prefix}): catalog requires { file }, { url, ttlMs? } or { key, collect, ttlMs? }. Use a non-secret version key and a non-negative integer ttlMs.`,
		)
	}
	return result.output
}

const nodeType = v.picklist([
	'object',
	'array',
	'string',
	'number',
	'integer',
	'boolean',
	'null',
])
const child: v.GenericSchema = v.lazy(() => schemaNode)
const branches = v.optional(v.pipe(v.array(child), v.nonEmpty()))
const schemaNode = v.object({
	$ref: v.optional(v.never()),
	type: v.optional(
		v.union([nodeType, v.pipe(v.array(nodeType), v.nonEmpty())]),
	),
	properties: v.optional(v.record(v.string(), child)),
	required: v.optional(v.array(v.string())),
	enum: v.optional(v.array(v.unknown())),
	items: v.optional(child),
	additionalProperties: v.optional(v.union([v.boolean(), child])),
	dependentRequired: v.optional(v.record(v.string(), v.array(v.string()))),
	anyOf: branches,
	oneOf: branches,
	allOf: branches,
	not: v.optional(child),
})

// Keep the caller's whole schema, including annotations outside the validator's vocabulary.
const jsonSchema = v.custom<Record<string, unknown>>(
	(value) => isRecord(value) && v.is(schemaNode, value),
)

const entrySchema = v.object({
	id: v.pipe(
		v.string(),
		v.regex(/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/iu),
	),
	name: nonempty,
	task: nonempty,
	description: v.optional(v.string()),
	input: jsonSchema,
	output: v.optional(jsonSchema),
	example: v.optional(v.unknown()),
	unitPrice: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0))),
	unit: v.optional(nonempty),
})

export function validExample(
	input: Record<string, unknown>,
	example: unknown,
): example is Record<string, unknown> {
	return (
		isRecord(example) &&
		validateSchema(input, example, { rejectUnknown: true }).length === 0
	)
}

function parseEntry(value: unknown, label?: string): ExtensionModelDef | null {
	const entry = v.safeParse(entrySchema, value)
	if (!entry.success) return null
	const {
		id,
		name,
		task,
		input,
		output,
		example,
		description,
		unitPrice,
		unit,
	} = entry.output
	if ((unitPrice === undefined) !== (unit === undefined)) return null
	if (input.type !== undefined && input.type !== 'object') return null
	if (!isRecord(input.properties) && input.type !== 'object') return null
	if (checkModelSchema({ id, input }, label).length > 0) return null
	return {
		id,
		name,
		task: normalizeTask(task),
		input,
		description: description ?? '',
		...(output ? { output } : {}),
		...(validExample(input, example) ? { example } : {}),
		...(unitPrice !== undefined && unit ? { unitPrice, unit } : {}),
	}
}

export function catalogEntries<T extends { id: string }>(args: {
	raw: unknown
	prefix: string
	label?: string
	build: (entry: ExtensionModelDef) => T
	report?: (message: string) => void
}): T[] {
	const { raw, prefix, build, report } = args
	if (!Array.isArray(raw))
		throw new Error(`Expected a JSON array of ${prefix} catalog entries.`)
	const models: T[] = []
	const seen = new Set<string>()
	let invalidExamples = 0
	for (const value of raw) {
		let model: T
		try {
			const entry = parseEntry(value, args.label)
			if (!entry) continue
			model = build(entry)
			if (isRecord(value) && value.example !== undefined && !entry.example)
				invalidExamples++
		} catch {
			// One malformed nested schema must not discard the other endpoints.
			continue
		}
		if (seen.has(model.id))
			throw new Error(`Duplicate model id in ${prefix} catalog.`)
		seen.add(model.id)
		models.push(model)
	}
	if (models.length === 0)
		throw new Error(
			`No valid models in ${prefix} catalog. Check model ids and input schemas.`,
		)
	if (models.length !== raw.length)
		report?.(
			`${prefix}: skipped ${raw.length - models.length} invalid catalog entries.`,
		)
	if (invalidExamples)
		report?.(`${prefix}: ignored ${invalidExamples} invalid examples.`)
	return models
}
