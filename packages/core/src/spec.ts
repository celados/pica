import type { Model } from './types.ts'

/**
 * Client-side rendering of a model spec for an agent to read. The server
 * sends JSON Schema (`models.specs`); this turns it into the TypeScript an agent
 * writes its input against and reads its result as. Adapted from the old
 * picadabra `schema-to-ts`.
 *
 * Browser-safe: plain data in, text out.
 */

type Property = {
	type?: string
	description?: string
	default?: unknown
	enum?: unknown[]
	minimum?: number
	maximum?: number
	minItems?: number
	maxItems?: number
	items?: Property
	anyOf?: Property[]
	oneOf?: Property[]
	properties?: Record<string, Property>
	required?: string[]
}

type ObjectSchema = {
	properties?: Record<string, Property>
	required?: string[]
	anyOf?: ObjectSchema[]
}

/** A fixed-length array up to this many items reads as a tuple. */
const MAX_TUPLE = 8

/**
 * The fields of a schema. For `anyOf` object variants, every variant's fields
 * appear, and a field is required only when every variant requires it.
 */
const fieldsOf = (schema: ObjectSchema): ObjectSchema => {
	if (schema.properties) return schema
	const variants = (schema.anyOf ?? []).filter((variant) => variant.properties)
	if (variants.length === 0) return { properties: {}, required: [] }
	const properties: Record<string, Property> = {}
	for (const variant of variants) Object.assign(properties, variant.properties)
	const required = variants
		.map((variant) => new Set(variant.required ?? []))
		.reduce((common, own) => new Set([...common].filter((f) => own.has(f))))
	return { properties, required: [...required] }
}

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

/**
 * A property's type. `anyOf` is fal's way of writing an optional field, so
 * its `null` is dropped; `oneOf` is a real union and keeps it. An object with
 * fields is written out, indented one level deeper than `indent`.
 */
const typeOf = (prop: Property, indent: string): string => {
	if (prop.anyOf) {
		const variants = prop.anyOf
			.filter((variant) => variant.type !== 'null')
			.map((variant) => typeOf(variant, indent))
			.filter((type) => type !== 'unknown')
		return variants.length > 0 ? variants.join(' | ') : 'unknown'
	}
	if (prop.oneOf)
		return prop.oneOf.map((variant) => typeOf(variant, indent)).join(' | ')
	if (prop.enum)
		return prop.enum.map((value) => JSON.stringify(value)).join(' | ')
	switch (prop.type) {
		case 'null':
			return 'null'
		case 'string':
			return 'string'
		case 'integer':
		case 'number':
			return 'number'
		case 'boolean':
			return 'boolean'
		case 'array': {
			if (!prop.items) return 'unknown[]'
			const itemType = typeOf(prop.items, indent)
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
		case 'object':
			return prop.properties ? objectOf(prop, indent) : 'object'
		default:
			return 'unknown'
	}
}

/** The comment after a field: its description, default and range, when the schema gives them. */
const commentOf = (prop: Property): string => {
	const parts: string[] = []
	if (prop.description) parts.push(prop.description)
	if (prop.default !== undefined)
		parts.push(`default: ${JSON.stringify(prop.default)}`)
	if (prop.minimum !== undefined || prop.maximum !== undefined)
		parts.push(`range: ${prop.minimum ?? ''}~${prop.maximum ?? ''}`)
	return parts.length > 0 ? ` // ${parts.join(', ')}` : ''
}

/** An object type literal, its fields one per line at `indent` plus one tab stop. */
const objectOf = (schema: ObjectSchema, indent: string): string => {
	const { properties = {}, required = [] } = fieldsOf(schema)
	const requiredSet = new Set(required)
	const inner = `${indent}  `
	const lines = Object.entries(properties).map(
		([key, prop]) =>
			`${inner}${key}${requiredSet.has(key) ? '' : '?'}: ${typeOf(prop, inner)}${commentOf(prop)}`,
	)
	return lines.length === 0 ? '{}' : ['{', ...lines, `${indent}}`].join('\n')
}

/**
 * JSON Schema of a model's input or result → `type <name> = …`. A top-level
 * `oneOf` (a result per mode) is a union of its variants; `anyOf` object
 * variants (fal's inputs) merge into one object.
 */
export const jsonSchemaToTs = (
	schema: Record<string, unknown>,
	name = 'Input',
): string => {
	const variants = (schema as { oneOf?: Property[] }).oneOf
	if (variants)
		return `type ${name} =\n${variants
			.map((variant) => `  | ${typeOf(variant, '  ')}`)
			.join('\n')}`
	return `type ${name} = ${objectOf(schema as ObjectSchema, '')}`
}

/**
 * One model's section: its id, task and status, its description, then its
 * input and, when known, its result as TypeScript.
 */
export const renderSpec = (model: Model): string =>
	[
		`## ${model.id}`,
		`${model.task} · ${model.status}`,
		'',
		model.description,
		'',
		'```ts',
		jsonSchemaToTs(model.inputSchema),
		...(model.outputSchema
			? ['', jsonSchemaToTs(model.outputSchema, 'Output')]
			: []),
		'```',
	].join('\n')

/** The text an agent reads before it calls the models, one section each. */
export const renderSpecs = (models: readonly Model[]): string =>
	models.map(renderSpec).join('\n\n')
