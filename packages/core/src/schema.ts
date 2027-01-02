import type { Issue } from './types.ts'

import { isFileRef } from './file.ts'
import { isRecord } from './pointer.ts'

/**
 * General JSON Schema validator for native provider input and output schemas.
 * Web APIs only; recognizes `{ $file: sha256 }` and `{ $output: index }` file
 * placeholders alongside plain strings for `format: file`.
 */

type SchemaNode = {
	type?: string | readonly string[]
	format?: string
	const?: unknown
	enum?: readonly unknown[]
	anyOf?: readonly SchemaNode[]
	oneOf?: readonly SchemaNode[]
	allOf?: readonly SchemaNode[]
	not?: SchemaNode
	errorMessage?: string
	required?: readonly string[]
	dependentRequired?: Record<string, readonly string[]>
	properties?: Record<string, SchemaNode>
	additionalProperties?: boolean | SchemaNode
	items?: SchemaNode
	minimum?: number
	maximum?: number
	exclusiveMinimum?: number
	exclusiveMaximum?: number
	multipleOf?: number
	minLength?: number
	maxLength?: number
	pattern?: string
	minItems?: number
	maxItems?: number
}

export type ValidateOptions = {
	/**
	 * Reject properties not declared in `properties` unless `additionalProperties`
	 * explicitly allows them (`true` or a schema). Defaults to `false`.
	 */
	rejectUnknown?: boolean
	/**
	 * Hold strings to `pattern` too. Off for what a person writes: a vendor's
	 * pattern may be of another language's kind, and it checks that itself.
	 */
	patterns?: boolean
}

/** Whether a value is a `{ $output: <index> }` delivered file placeholder. */
export function isOutputRef(value: unknown): value is { $output: number } {
	if (!isRecord(value)) return false
	const keys = Object.keys(value)
	return (
		keys.length === 1 &&
		keys[0] === '$output' &&
		typeof value.$output === 'number' &&
		Number.isInteger(value.$output) &&
		value.$output >= 0
	)
}

function compile(pattern: string): RegExp | null {
	try {
		return new RegExp(pattern, 'u')
	} catch {
		return null
	}
}

function editDistance(a: string, b: string): number {
	const m = a.length
	const n = b.length
	const prev = new Array<number>(n + 1)
	const curr = new Array<number>(n + 1)
	for (let j = 0; j <= n; j += 1) prev[j] = j
	for (let i = 1; i <= m; i += 1) {
		curr[0] = i
		for (let j = 1; j <= n; j += 1) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1
			curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
		}
		for (let j = 0; j <= n; j += 1) prev[j] = curr[j]!
	}
	return prev[n]!
}

/** Closest candidate to `target` by Levenshtein distance, or null when none is close. */
export function closestName(
	target: string,
	candidates: readonly string[],
): string | null {
	const lower = target.toLowerCase()
	const maxDistance = Math.max(2, Math.floor(target.length / 2))
	let best: string | null = null
	let bestDistance = maxDistance + 1
	for (const candidate of candidates) {
		const distance = editDistance(lower, candidate.toLowerCase())
		if (distance < bestDistance) {
			bestDistance = distance
			best = candidate
		}
	}
	return best
}

const describe = (value: unknown) => JSON.stringify(value)

/** Own properties only: `constructor` or `__proto__` never resolve to Object.prototype. */
const ownProperty = (
	properties: Record<string, SchemaNode> | undefined,
	key: string,
): SchemaNode | undefined =>
	properties && Object.hasOwn(properties, key) ? properties[key] : undefined

/** Every name `schema` and the schemas composed into it declare for one object. */
const declaredNames = (schema: SchemaNode): string[] => [
	...Object.keys(schema.properties ?? {}),
	...[schema.allOf, schema.anyOf, schema.oneOf].flatMap(
		(parts) => parts?.flatMap(declaredNames) ?? [],
	),
]

const REQUIRED = 'is required'

/** Why no variant fits: what they all miss, else the nearest one's own issues. */
function noneFits(variants: Issue[][], path: string): Issue[] {
	const issues = variants.flat()
	if (issues.every((issue) => issue.message === REQUIRED)) {
		const names = new Set(issues.map((issue) => issue.path.split('.').at(-1)))
		return [{ path, message: `needs ${[...names].join(' or ')}` }]
	}
	const [nearest] = variants
		.filter((each) => each.every((issue) => issue.path !== path))
		.toSorted((a, b) => a.length - b.length)
	if (nearest) return nearest
	const reasons = new Set(
		issues.filter((issue) => issue.path === path).map((each) => each.message),
	)
	return [{ path, message: [...reasons].join(', or ') }]
}

/**
 * `known` are the names other schemas of the same object declare: a part of an
 * `anyOf` that speaks of one field does not make the others unknown.
 */
function checkSingleType(
	type: string,
	schema: SchemaNode,
	value: unknown,
	path: string,
	options: ValidateOptions,
	known: readonly string[],
): Issue[] {
	const at = (message: string) => [{ path, message }]
	switch (type) {
		case 'null':
			return value === null ? [] : at('must be null')
		case 'string': {
			if (schema.format === 'file' && (isFileRef(value) || isOutputRef(value)))
				return []
			if (typeof value !== 'string')
				return at(
					schema.format === 'file'
						? 'must be a File or string'
						: 'must be a string',
				)
			if (options.patterns && schema.pattern !== undefined) {
				const pattern = compile(schema.pattern)
				if (pattern && !pattern.test(value))
					return at(`must match ${schema.pattern}`)
			}
			if (schema.minLength !== undefined && value.length < schema.minLength)
				return at(`must be at least ${schema.minLength} characters`)
			if (schema.maxLength !== undefined && value.length > schema.maxLength)
				return at(`must be at most ${schema.maxLength} characters`)
			return []
		}
		case 'integer':
		case 'number': {
			if (typeof value !== 'number' || !Number.isFinite(value))
				return at('must be a number')
			if (type === 'integer' && !Number.isInteger(value))
				return at('must be an integer')
			if (
				(schema.minimum !== undefined && value < schema.minimum) ||
				(schema.maximum !== undefined && value > schema.maximum)
			)
				return at(
					`must be from ${schema.minimum ?? '-∞'} to ${schema.maximum ?? '∞'}`,
				)
			if (
				schema.exclusiveMinimum !== undefined &&
				value <= schema.exclusiveMinimum
			)
				return at(`must be greater than ${schema.exclusiveMinimum}`)
			if (
				schema.exclusiveMaximum !== undefined &&
				value >= schema.exclusiveMaximum
			)
				return at(`must be less than ${schema.exclusiveMaximum}`)
			// 0.3 / 0.1 is not whole in floating point.
			if (
				schema.multipleOf !== undefined &&
				Math.abs(
					value / schema.multipleOf - Math.round(value / schema.multipleOf),
				) > 1e-9
			)
				return at(`must be a multiple of ${schema.multipleOf}`)
			return []
		}
		case 'boolean':
			return typeof value === 'boolean' ? [] : at('must be true or false')
		case 'array': {
			if (!Array.isArray(value)) return at('must be an array')
			if (
				schema.minItems !== undefined &&
				schema.minItems === schema.maxItems &&
				value.length !== schema.minItems
			)
				return at(`must have exactly ${schema.minItems} items`)
			if (schema.minItems !== undefined && value.length < schema.minItems)
				return at(`must have at least ${schema.minItems} items`)
			if (schema.maxItems !== undefined && value.length > schema.maxItems)
				return at(`must have at most ${schema.maxItems} items`)
			const items = schema.items
			return items
				? value.flatMap((item, index) =>
						checkNode(
							items,
							item,
							path ? `${path}.${index}` : String(index),
							options,
						),
					)
				: []
		}
		case 'object': {
			if (schema.format === 'file' && (isFileRef(value) || isOutputRef(value)))
				return []
			if (!isRecord(value)) return at('must be an object')
			const child = (key: string) => (path ? `${path}.${key}` : key)
			const issues: Issue[] = []
			for (const key of schema.required ?? [])
				if (!Object.hasOwn(value, key) || value[key] === undefined)
					issues.push({ path: child(key), message: REQUIRED })
			const knownKeys = [...known, ...declaredNames(schema)]
			const isUnknown = (key: string) =>
				schema.additionalProperties === false ||
				(options.rejectUnknown === true &&
					schema.properties !== undefined &&
					schema.additionalProperties !== true &&
					typeof schema.additionalProperties !== 'object' &&
					!knownKeys.includes(key))
			for (const [key, item] of Object.entries(value)) {
				const property = ownProperty(schema.properties, key)
				if (property) {
					if (item !== undefined)
						issues.push(...checkNode(property, item, child(key), options))
				} else if (
					schema.additionalProperties &&
					typeof schema.additionalProperties === 'object'
				) {
					if (item !== undefined)
						issues.push(
							...checkNode(
								schema.additionalProperties,
								item,
								child(key),
								options,
							),
						)
				} else if (isUnknown(key)) {
					const suggestion = closestName(key, knownKeys)
					issues.push({
						path: child(key),
						message: suggestion
							? `is not a known field (did you mean ${JSON.stringify(suggestion)}?)`
							: 'is not a known field',
					})
				}
			}
			for (const [key, deps] of Object.entries(
				schema.dependentRequired ?? {},
			)) {
				if (value[key] === undefined) continue
				for (const dep of deps)
					if (value[dep] === undefined)
						issues.push({ path: child(key), message: `requires ${dep}` })
			}
			return issues
		}
		default:
			return []
	}
}

function withErrorMessage(
	schema: SchemaNode,
	path: string,
	issues: Issue[],
): Issue[] {
	return issues.length > 0 &&
		schema.errorMessage !== undefined &&
		issues.every((issue) => issue.path === path)
		? [{ path, message: schema.errorMessage }]
		: issues
}

function checkNode(
	schema: SchemaNode,
	value: unknown,
	path: string,
	options: ValidateOptions,
	known: readonly string[] = [],
): Issue[] {
	const at = (message: string) => [{ path, message }]
	const finish = (issues: Issue[]) => withErrorMessage(schema, path, issues)
	if (schema.not !== undefined) {
		if (checkNode(schema.not, value, path, {}).length === 0)
			return at(schema.errorMessage ?? 'is not allowed')
	}
	if (schema.const !== undefined) {
		return value === schema.const
			? []
			: finish(at(`must be ${describe(schema.const)}`))
	}
	const shared = [
		...known,
		...declaredNames({ properties: schema.properties, allOf: schema.allOf }),
	]
	if (schema.allOf) {
		const beside = [...known, ...declaredNames(schema)]
		const issues: Issue[] = []
		for (const part of schema.allOf)
			issues.push(...checkNode(part, value, path, options, beside))
		if (issues.length > 0) return finish(issues)
	}
	if (schema.anyOf) {
		const results = schema.anyOf.map((variant) =>
			checkNode(variant, value, path, options, shared),
		)
		if (!results.some((issues) => issues.length === 0))
			return finish(noneFits(results, path))
	}
	if (schema.oneOf) {
		const results = schema.oneOf.map((variant) =>
			checkNode(variant, value, path, options, shared),
		)
		const matching = results.filter((issues) => issues.length === 0).length
		if (matching === 0) return finish(noneFits(results, path))
		if (matching > 1)
			return finish(at('matches more than one of the allowed forms'))
	}
	if (schema.enum)
		return schema.enum.includes(value)
			? []
			: finish(at(`must be one of ${schema.enum.map(describe).join(', ')}`))
	if (Array.isArray(schema.type)) {
		const results = schema.type.map((type) =>
			checkSingleType(type, schema, value, path, options, known),
		)
		return results.some((issues) => issues.length === 0)
			? []
			: finish(at(`must be one of ${schema.type.join(', ')}`))
	}
	if (typeof schema.type === 'string')
		return finish(
			checkSingleType(schema.type, schema, value, path, options, known),
		)
	if (schema.properties && !schema.anyOf && !schema.oneOf)
		return finish(
			checkSingleType('object', schema, value, path, options, known),
		)
	return []
}

/** Validate `value` against a native JSON Schema. Returns an empty array when valid. */
export function validateSchema(
	schema: Record<string, unknown>,
	value: unknown,
	options: ValidateOptions = {},
): Issue[] {
	return checkNode(schema as SchemaNode, value, '', options)
}
