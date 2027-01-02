import type { Model } from './types.ts'

/**
 * Renders a provider's native JSON Schema into the TypeScript signature an
 * agent writes `generate(...)` calls against (`spec(id)` in SQL).
 *
 * Web APIs only: plain data in, text out.
 */

export type SchemaRole = 'params' | 'response'

type Property = {
	type?: string | readonly string[]
	format?: string
	const?: unknown
	description?: string
	default?: unknown
	enum?: readonly unknown[]
	minimum?: number
	maximum?: number
	exclusiveMinimum?: number | boolean
	exclusiveMaximum?: number | boolean
	minItems?: number
	maxItems?: number
	items?: Property
	anyOf?: readonly Property[]
	oneOf?: readonly Property[]
	allOf?: readonly Property[]
	not?: Property
	properties?: Record<string, Property>
	additionalProperties?: boolean | Property
	required?: readonly string[]
	'x-fal-order-properties'?: readonly string[]
	'x-fal'?: Record<string, unknown>
}

type BoundOverride = {
	min?: number
	max?: number
}

type ChildBounds = Record<string, BoundOverride>

const positiveFinite = (value: unknown): number | undefined =>
	typeof value === 'number' && Number.isFinite(value) && value > 0
		? value
		: undefined

/**
 * Extracts stricter numeric bounds declared on a parent field (such as
 * `image_size`'s `x-fal` dimension limits or explicit `max edge <N>px`
 * description) so nested generic DTOs (e.g. `ImageSize` with `maximum: 14142`)
 * do not contradict the adjacent parent field description.
 */
function childBoundsOf(prop: Property): ChildBounds | undefined {
	const bounds: ChildBounds = {}
	const tighten = (field: 'width' | 'height', patch: BoundOverride) => {
		const cur = bounds[field] ?? {}
		if (
			patch.min !== undefined &&
			(cur.min === undefined || patch.min > cur.min)
		) {
			cur.min = patch.min
		}
		if (
			patch.max !== undefined &&
			(cur.max === undefined || patch.max < cur.max)
		) {
			cur.max = patch.max
		}
		bounds[field] = cur
	}

	const xfal = prop['x-fal']
	if (xfal && typeof xfal === 'object') {
		const minW = positiveFinite(xfal.min_width)
		const maxW = positiveFinite(xfal.max_width)
		const minH = positiveFinite(xfal.min_height)
		const maxH = positiveFinite(xfal.max_height)
		if (minW !== undefined || maxW !== undefined)
			tighten('width', { min: minW, max: maxW })
		if (minH !== undefined || maxH !== undefined)
			tighten('height', { min: minH, max: maxH })
	}

	if (prop.description) {
		const edgeMatch =
			/\bmax(?:imum)?\s+(?:edge|dimension)\s*(?:<=|of|:)?\s*(\d{2,5})\s*(?:px|pixels)?\b/iu.exec(
				prop.description,
			)
		if (edgeMatch) {
			const cap = Number(edgeMatch[1])
			if (Number.isFinite(cap) && cap > 0) {
				tighten('width', { max: cap })
				tighten('height', { max: cap })
			}
		}
	}

	return Object.keys(bounds).length > 0 ? bounds : undefined
}

/** A fixed-length array up to this many items reads as a tuple. */
const MAX_TUPLE = 8

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u

const formatKey = (key: string) =>
	IDENTIFIER.test(key) ? key : JSON.stringify(key)

/** Whether a type is a union at its top level, outside any `{}`, `[]` or `()`. */
const isUnion = (type: string) => {
	let depth = 0
	for (let index = 0; index < type.length; index++) {
		const char = type[index]
		if (char === '{' || char === '[' || char === '(') depth++
		else if (char === '}' || char === ']' || char === ')') depth--
		else if (depth === 0 && type.startsWith(' | ', index)) return true
	}
	return false
}

const parenthesized = (type: string) => (isUnion(type) ? `(${type})` : type)

const uniqueTypes = (types: readonly string[]): string[] => {
	const out: string[] = []
	for (const type of types) {
		if (!out.includes(type)) out.push(type)
	}
	return out
}

const fileType = (role: SchemaRole) =>
	role === 'response' ? 'File' : 'File | string'

/**
 * The fields of an object schema. For `anyOf` object variants, every variant's
 * fields appear, and a field is required only when every variant requires it.
 */
function fieldsOf(schema: Property): {
	properties: Record<string, Property>
	required: string[]
	order?: readonly string[]
} {
	if (schema.properties) {
		return {
			properties: schema.properties,
			required: [...(schema.required ?? [])],
			...(schema['x-fal-order-properties']
				? { order: schema['x-fal-order-properties'] }
				: {}),
		}
	}
	const variants = (schema.anyOf ?? []).filter((variant) => variant.properties)
	if (variants.length === 0) return { properties: {}, required: [] }
	const properties: Record<string, Property> = {}
	for (const variant of variants) Object.assign(properties, variant.properties)
	const required = variants
		.map((variant) => new Set(variant.required ?? []))
		.reduce((common, own) => new Set([...common].filter((f) => own.has(f))))
	return { properties, required: [...required] }
}

/** Whether a schema forbids every value (`{ not: {} }`), so callers must not pass it. */
const isNeverSchema = (prop: Property) =>
	prop.not !== undefined && Object.keys(prop.not).length === 0

/** Ordered entries of an object: required fields first, then optional, preserving vendor order. */
function orderedEntries(
	properties: Record<string, Property>,
	requiredSet: ReadonlySet<string>,
	vendorOrder?: readonly string[],
): [string, Property][] {
	const keys = Object.keys(properties)
	const baseKeys = vendorOrder
		? [
				...vendorOrder.filter((key) => Object.hasOwn(properties, key)),
				...keys.filter((key) => !vendorOrder.includes(key)),
			]
		: keys
	const req: [string, Property][] = []
	const opt: [string, Property][] = []
	for (const key of baseKeys) {
		const prop = properties[key]!
		if (isNeverSchema(prop)) continue
		if (requiredSet.has(key)) req.push([key, prop])
		else opt.push([key, prop])
	}
	return [...req, ...opt]
}

function primitiveTypeOf(
	type: string,
	prop: Property,
	indent: string,
	role: SchemaRole,
	childBounds?: ChildBounds,
): string {
	switch (type) {
		case 'null':
			return 'null'
		case 'string':
			return prop.format === 'file' ? fileType(role) : 'string'
		case 'integer':
		case 'number':
			return 'number'
		case 'boolean':
			return 'boolean'
		case 'array': {
			if (!prop.items) return 'unknown[]'
			const itemType = typeOf(prop.items, indent, role)
			const length = prop.minItems
			if (
				length !== undefined &&
				length === prop.maxItems &&
				length > 0 &&
				length <= MAX_TUPLE
			)
				return `[${Array.from({ length }, () => itemType).join(', ')}]`
			return `${parenthesized(itemType)}[]`
		}
		case 'object': {
			if (prop.format === 'file') return fileType(role)
			if (prop.properties) return objectOf(prop, indent, role, childBounds)
			if (
				prop.additionalProperties &&
				typeof prop.additionalProperties === 'object'
			) {
				return `Record<string, ${typeOf(prop.additionalProperties, indent, role)}>`
			}
			return 'Record<string, unknown>'
		}
		default:
			return 'unknown'
	}
}

/**
 * A property's TypeScript type.
 * - `format: 'file'` renders as `File | string` in params and `File` in responses.
 * - In params, `anyOf` drops `null` (optional fields already have `?`); in
 *   responses, `null` is kept so callers check for it.
 * - `oneOf` always keeps `null`.
 */
function typeOf(
	prop: Property,
	indent: string,
	role: SchemaRole,
	inheritedBounds?: ChildBounds,
): string {
	const childBounds = childBoundsOf(prop) ?? inheritedBounds
	if (prop.format === 'file') return fileType(role)
	if (prop.const !== undefined) return JSON.stringify(prop.const)
	if (prop.anyOf) {
		const keepNull = role === 'response'
		const variants = uniqueTypes(
			prop.anyOf
				.filter((variant) => keepNull || variant.type !== 'null')
				.map((variant) => typeOf(variant, indent, role, childBounds))
				.filter((type) => type !== 'unknown'),
		)
		return variants.length > 0 ? variants.join(' | ') : 'unknown'
	}
	if (prop.oneOf) {
		const variants = uniqueTypes(
			prop.oneOf.map((variant) => typeOf(variant, indent, role, childBounds)),
		)
		return variants.length > 0 ? variants.join(' | ') : 'unknown'
	}
	if (prop.enum)
		return prop.enum.map((value) => JSON.stringify(value)).join(' | ')
	if (Array.isArray(prop.type)) {
		const keepNull = role === 'response'
		const list = prop.type.filter((t) => keepNull || t !== 'null')
		const effective = list.length > 0 ? list : prop.type
		const variants = uniqueTypes(
			effective.map((t) => primitiveTypeOf(t, prop, indent, role, childBounds)),
		)
		return variants.length > 0 ? variants.join(' | ') : 'unknown'
	}
	if (typeof prop.type === 'string')
		return primitiveTypeOf(prop.type, prop, indent, role, childBounds)
	if (prop.properties) return objectOf(prop, indent, role, childBounds)
	return 'unknown'
}

/** Collapses newlines and excess whitespace so inline comments stay single-line. */
const singleLine = (text: string) => text.replace(/\s+/gu, ' ').trim()

type Bound = { op: '>=' | '>' | '<=' | '<'; value: number }

function formatNumericRange(
	prop: Property,
	override?: BoundOverride,
): string | null {
	let lower: Bound | null =
		typeof prop.exclusiveMinimum === 'number'
			? { op: '>', value: prop.exclusiveMinimum }
			: prop.minimum !== undefined
				? {
						op: prop.exclusiveMinimum === true ? '>' : '>=',
						value: prop.minimum,
					}
				: null
	let upper: Bound | null =
		typeof prop.exclusiveMaximum === 'number'
			? { op: '<', value: prop.exclusiveMaximum }
			: prop.maximum !== undefined
				? {
						op: prop.exclusiveMaximum === true ? '<' : '<=',
						value: prop.maximum,
					}
				: null

	if (override?.min !== undefined) {
		if (
			lower === null ||
			override.min > lower.value ||
			(override.min === lower.value && lower.op === '>=')
		) {
			lower = { op: '>=', value: override.min }
		}
	}
	if (override?.max !== undefined) {
		if (
			upper === null ||
			override.max < upper.value ||
			(override.max === upper.value && upper.op === '<=')
		) {
			upper = { op: '<=', value: override.max }
		}
	}

	if (lower && upper) {
		if (lower.op === '>=' && upper.op === '<=') {
			return `range: ${lower.value}~${upper.value}`
		}
		return `range: ${lower.op}${lower.value}, ${upper.op}${upper.value}`
	}
	if (lower) return `range: ${lower.op}${lower.value}`
	if (upper) return `range: ${upper.op}${upper.value}`
	return null
}

/** The comment after a field: its description, default and range, when the schema gives them. */
function commentOf(prop: Property, override?: BoundOverride): string {
	const parts: string[] = []
	if (prop.description) {
		const text = singleLine(prop.description)
		if (text) parts.push(text)
	}
	if (prop.default !== undefined)
		parts.push(`default: ${JSON.stringify(prop.default)}`)
	const range = formatNumericRange(prop, override)
	if (range) parts.push(range)
	return parts.length > 0 ? ` // ${parts.join(', ')}` : ''
}

/** An object type literal: required fields first, then optional, at `indent` + 2 spaces. */
function objectOf(
	schema: Property,
	indent: string,
	role: SchemaRole,
	childBounds?: ChildBounds,
): string {
	const { properties, required, order } = fieldsOf(schema)
	const requiredSet = new Set(required)
	const entries = orderedEntries(properties, requiredSet, order)
	if (entries.length === 0) {
		if (
			schema.additionalProperties &&
			typeof schema.additionalProperties === 'object'
		) {
			return `Record<string, ${typeOf(schema.additionalProperties, indent, role)}>`
		}
		if (schema.additionalProperties === true && !schema.properties)
			return 'Record<string, unknown>'
		return '{}'
	}
	const inner = `${indent}  `
	const lines = entries.map(
		([key, prop]) =>
			`${inner}${formatKey(key)}${requiredSet.has(key) ? '' : '?'}: ${typeOf(prop, inner, role)}${commentOf(prop, childBounds?.[key])}`,
	)
	return ['{', ...lines, `${indent}}`].join('\n')
}

/** Whether a schema publishes concrete response structure (properties or union variants). */
export function hasKnownStructure(
	schema: Record<string, unknown> | undefined,
): boolean {
	if (!schema) return false
	const prop = schema as Property
	if (prop.format === 'file') return true
	if (prop.oneOf && prop.oneOf.length > 0) return true
	if (prop.anyOf && prop.anyOf.length > 0) return true
	if (prop.properties && Object.keys(prop.properties).length > 0) return true
	if (prop.type && prop.type !== 'object') return true
	return false
}

export type JsonSchemaToTsOptions = {
	role?: SchemaRole
}

/**
 * JSON Schema of a model's params or response → `type <name> = …`.
 * Top-level `oneOf` renders as a union of variants; `anyOf` object variants
 * merge into one object with common required fields first.
 */
export function jsonSchemaToTs(
	schema: Record<string, unknown>,
	name = 'Params',
	options: JsonSchemaToTsOptions = {},
): string {
	const role = options.role ?? (name === 'Response' ? 'response' : 'params')
	const root = schema as Property
	if (root.oneOf && root.oneOf.length > 0) {
		return `type ${name} =\n${root.oneOf
			.map((variant) => `  | ${typeOf(variant, '  ', role)}`)
			.join('\n')}`
	}
	if (root.type && root.type !== 'object' && !root.properties) {
		return `type ${name} = ${typeOf(root, '', role)}`
	}
	return `type ${name} = ${objectOf(root, '', role)}`
}

export type RenderSpecOptions = {
	/** Formatted unit price label (e.g. `$0.04 / image`), shown in the header. */
	price?: string | null
}

/**
 * One model's signature: header with copyable `generate(...)`
 * call and price, then `type Params` and `type Response` (or `unknown` when
 * the provider publishes no response schema).
 */
export function renderSpec(
	model: Model,
	options: RenderSpecOptions = {},
): string {
	const headerParts = [model.id, model.task]
	if (options.price) headerParts.push(options.price)
	if (model.status === 'deprecated') headerParts.push('deprecated')

	const lines: string[] = [`// ${headerParts.join(' · ')}`]
	const desc = singleLine(model.description)
	if (desc && desc !== model.id) lines.push(`// ${desc}`)
	lines.push(
		`generate(${JSON.stringify(model.id)}, params: Params, { take? }): Promise<Job<Response>>`,
		'',
		jsonSchemaToTs(model.inputSchema, 'Params', { role: 'params' }),
		'',
		hasKnownStructure(model.outputSchema)
			? jsonSchemaToTs(model.outputSchema!, 'Response', { role: 'response' })
			: 'type Response = unknown // Response schema not published by provider',
	)
	return lines.join('\n')
}

/** Multiple models' signatures, separated by a blank line. */
export function renderSpecs(
	models: readonly Model[],
	options: { prices?: ReadonlyMap<string, string | null> } = {},
): string {
	return models
		.map((model) => renderSpec(model, { price: options.prices?.get(model.id) }))
		.join('\n\n')
}
