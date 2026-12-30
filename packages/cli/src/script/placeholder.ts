// Builds the placeholder result tree for an unrun job from its native output
// schema. Only file slots become placeholders (with array counts taken from
// params or input defaults); every other field or unknown array length becomes
// a trap node that stops `pica plan` cleanly when read by the script.
import type { Model } from '@celados/pica-core/types'

import { isRecord, pointerOf } from '@celados/pica-core/pointer'

export type PlanNode =
	| {
			kind: 'file'
			id: string
			path: string
			pointer: string
			extraFields: string[]
	  }
	| { kind: 'trap'; path: string }
	| { kind: 'object'; path: string; props: Record<string, PlanNode> }
	| { kind: 'array'; path: string; items: PlanNode[] }
	| { kind: 'unknown-array'; path: string; guaranteed: PlanNode[] }

const MAX_DEPTH = 16

/** Generic count params when a model has a single output file array. */
const GENERIC_COUNT_PARAMS = [
	'num_samples',
	'num_outputs',
	'batch_size',
	'n',
] as const

const isNullSchema = (node: Record<string, unknown>): boolean =>
	node.type === 'null'

function unwrapNullable(
	node: Record<string, unknown>,
): Record<string, unknown> | null {
	if (node.format === 'file') return node
	const variants = Array.isArray(node.anyOf)
		? node.anyOf
		: Array.isArray(node.oneOf)
			? node.oneOf
			: null
	if (variants) {
		const nonNull = variants.filter(
			(item): item is Record<string, unknown> =>
				isRecord(item) && !isNullSchema(item),
		)
		if (nonNull.length === 1) return unwrapNullable(nonNull[0]!)
		if (nonNull.length > 1 && nonNull.every((item) => item.format === 'file'))
			return nonNull[0]!
		return null
	}
	if (Array.isArray(node.allOf)) {
		const parts = node.allOf.filter(isRecord)
		const filePart = parts.find((part) => part.format === 'file')
		if (filePart) return filePart
		const properties: Record<string, unknown> = {}
		for (const part of parts) {
			if (isRecord(part.properties)) Object.assign(properties, part.properties)
		}
		if (Object.keys(properties).length > 0)
			return { ...node, type: 'object', properties }
	}
	if (Array.isArray(node.type)) {
		const nonNullTypes = node.type.filter((t) => t !== 'null')
		if (nonNullTypes.length === 1) return { ...node, type: nonNullTypes[0] }
		return null
	}
	return node
}

function hasFileDescendant(node: unknown, depth = 0): boolean {
	if (depth > MAX_DEPTH || !isRecord(node)) return false
	const unwrapped = unwrapNullable(node)
	if (!unwrapped) return false
	if (unwrapped.format === 'file') return true
	if (unwrapped.type === 'array' && isRecord(unwrapped.items))
		return hasFileDescendant(unwrapped.items, depth + 1)
	if (isRecord(unwrapped.properties))
		return Object.values(unwrapped.properties).some((child) =>
			hasFileDescendant(child, depth + 1),
		)
	return false
}

const nonNegativeInt = (value: unknown): number | null =>
	typeof value === 'number' && Number.isInteger(value) && value >= 0
		? value
		: null

const positiveInt = (value: unknown): number | null =>
	typeof value === 'number' && Number.isInteger(value) && value > 0
		? value
		: null

function inputDefaults(
	inputSchema: Record<string, unknown>,
): Record<string, unknown> {
	const props = isRecord(inputSchema.properties) ? inputSchema.properties : {}
	const out: Record<string, unknown> = {}
	for (const [key, field] of Object.entries(props)) {
		if (
			isRecord(field) &&
			field.default !== undefined &&
			field.default !== null
		)
			out[key] = field.default
	}
	return out
}

type ArrayCount =
	| { kind: 'known'; count: number }
	| { kind: 'unknown'; guaranteed: number }

function resolveArrayCount(
	fieldName: string,
	arraySchema: Record<string, unknown>,
	input: Record<string, unknown>,
	inputSchema: Record<string, unknown>,
	singleFileArray: boolean,
): ArrayCount {
	const minItems = nonNegativeInt(arraySchema.minItems)
	const maxItems = nonNegativeInt(arraySchema.maxItems)
	if (minItems !== null && maxItems !== null && minItems === maxItems)
		return { kind: 'known', count: minItems }

	const inputProps = isRecord(inputSchema.properties)
		? inputSchema.properties
		: {}
	const defaults = inputDefaults(inputSchema)

	const candidates = [
		...(fieldName ? [`num_${fieldName}`] : []),
		...(fieldName === 'images' || singleFileArray ? GENERIC_COUNT_PARAMS : []),
	]
	for (const param of candidates) {
		if (!Object.hasOwn(inputProps, param) && !Object.hasOwn(input, param))
			continue
		const fromInput = positiveInt(input[param])
		if (fromInput !== null) return { kind: 'known', count: fromInput }
		const fromDefault = positiveInt(defaults[param])
		if (fromDefault !== null) return { kind: 'known', count: fromDefault }
	}

	// Length is not fixed by params or defaults (including `max_images` models).
	// When `minItems` is explicitly 0, even index 0 is not guaranteed; otherwise
	// index 0 is provided so single-file conventions like `result.images[0]` work
	// while `.length` and iteration stop cleanly.
	const guaranteed = minItems !== null ? minItems : 1
	return { kind: 'unknown', guaranteed }
}

function fileExtraFields(schema: Record<string, unknown>): string[] {
	return isRecord(schema.properties) ? Object.keys(schema.properties) : []
}

function countTopLevelFileArrays(
	outputSchema: Record<string, unknown>,
): number {
	const props = isRecord(outputSchema.properties) ? outputSchema.properties : {}
	let count = 0
	for (const child of Object.values(props)) {
		if (!isRecord(child)) continue
		const unwrapped = unwrapNullable(child)
		if (
			unwrapped?.type === 'array' &&
			isRecord(unwrapped.items) &&
			hasFileDescendant(unwrapped.items)
		)
			count += 1
	}
	return count
}

type BuiltPlaceholders = {
	result: PlanNode
	assets: PlanNode
	placeholderIds: string[]
}

/**
 * Builds placeholder `result` and `assets` nodes for a job that has not run
 * yet. Never invents strings, numbers or unknown array lengths.
 */
export function buildPlaceholders(
	model: Model,
	input: Record<string, unknown>,
	nextId: () => string,
): BuiltPlaceholders {
	const outputSchema = model.outputSchema
	if (!isRecord(outputSchema)) {
		return {
			result: { kind: 'trap', path: 'result' },
			assets: { kind: 'trap', path: 'assets' },
			placeholderIds: [],
		}
	}
	const root = unwrapNullable(outputSchema)
	if (
		!root ||
		(root.type !== 'array' &&
			root.format !== 'file' &&
			(!isRecord(root.properties) || Object.keys(root.properties).length === 0))
	) {
		return {
			result: { kind: 'trap', path: 'result' },
			assets: { kind: 'trap', path: 'assets' },
			placeholderIds: [],
		}
	}

	const singleFileArray = countTopLevelFileArrays(root) === 1
	const assetNodes: PlanNode[] = []
	const placeholderIds: string[] = []
	let hasUnknownAssetCount = false

	function makeFile(
		schema: Record<string, unknown>,
		path: string,
		segments: readonly (string | number)[],
	): PlanNode {
		const id = nextId()
		placeholderIds.push(id)
		const node: PlanNode = {
			kind: 'file',
			id,
			path,
			pointer: pointerOf(segments),
			extraFields: fileExtraFields(schema),
		}
		assetNodes.push(node)
		return node
	}

	function build(
		raw: unknown,
		path: string,
		fieldName: string,
		depth: number,
		segments: readonly (string | number)[],
	): PlanNode {
		if (depth > MAX_DEPTH || !isRecord(raw)) return { kind: 'trap', path }
		const node = unwrapNullable(raw)
		if (!node) return { kind: 'trap', path }
		if (node.format === 'file') return makeFile(node, path, segments)
		if (node.type === 'array') {
			if (!isRecord(node.items) || !hasFileDescendant(node.items, depth + 1))
				return { kind: 'trap', path }
			const count = resolveArrayCount(
				fieldName,
				node,
				input,
				model.inputSchema,
				singleFileArray,
			)
			if (count.kind === 'known') {
				const items: PlanNode[] = []
				for (let i = 0; i < count.count; i += 1) {
					items.push(
						build(node.items, `${path}[${i}]`, '', depth + 1, [...segments, i]),
					)
				}
				return { kind: 'array', path, items }
			}
			hasUnknownAssetCount = true
			const guaranteed: PlanNode[] = []
			for (let i = 0; i < count.guaranteed; i += 1) {
				guaranteed.push(
					build(node.items, `${path}[${i}]`, '', depth + 1, [...segments, i]),
				)
			}
			return { kind: 'unknown-array', path, guaranteed }
		}
		if (isRecord(node.properties)) {
			const keys = Object.keys(node.properties)
			if (keys.length === 0) return { kind: 'trap', path }
			// At the top-level `result` object, always materialize declared fields so
			// reading `result.text` stops at `result.text` rather than `result`.
			// Nested objects without any file descendant trap at the object field.
			if (depth > 0 && !hasFileDescendant(node, depth))
				return { kind: 'trap', path }
			const props: Record<string, PlanNode> = {}
			for (const [key, child] of Object.entries(node.properties)) {
				props[key] = build(child, `${path}.${key}`, key, depth + 1, [
					...segments,
					key,
				])
			}
			return { kind: 'object', path, props }
		}
		return { kind: 'trap', path }
	}

	const result = build(root, 'result', '', 0, [])
	const assets: PlanNode = hasUnknownAssetCount
		? { kind: 'unknown-array', path: 'assets', guaranteed: assetNodes }
		: { kind: 'array', path: 'assets', items: assetNodes }

	return { result, assets, placeholderIds }
}
