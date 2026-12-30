import { isRecord } from '@celados/pica-core/pointer'
import { toJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

import type { FileSchema } from '../docs/extension.d.ts'

import { ConfigError } from '../config/error.ts'

type SchemaContext = {
	readonly prefix: string
	readonly modelId: string
	readonly slot: 'input' | 'output'
}

/**
 * Declares a file input or delivered file output in a Valibot model schema
 * (converts to `{ type: 'string', format: 'file' }`).
 */
export function file(description?: string): FileSchema {
	if (description !== undefined && typeof description !== 'string') {
		throw new ConfigError('file(description?): description must be a string')
	}
	const schema =
		description !== undefined
			? v.pipe(
					v.string(),
					v.metadata({ format: 'file' }),
					v.description(description),
				)
			: v.pipe(v.string(), v.metadata({ format: 'file' }))
	return schema as unknown as FileSchema
}

/** Whether `value` is a Valibot schema (sync or async) rather than a plain JSON Schema object. */
function isValibotSchema(value: unknown): boolean {
	return (
		isRecord(value) &&
		value.kind === 'schema' &&
		typeof value.type === 'string' &&
		typeof value.async === 'boolean' &&
		isRecord(value['~standard']) &&
		value['~standard'].vendor === 'valibot'
	)
}

function whereOf(ctx: SchemaContext, path: string): string {
	const base = `defineProvider(${ctx.prefix}): model "${ctx.modelId}" ${ctx.slot}`
	return path ? `${base} field "${path}"` : base
}

function childSchemas(
	node: Record<string, unknown>,
	path: string,
): { path: string; schema: Record<string, unknown> }[] {
	const out: { path: string; schema: Record<string, unknown> }[] = []
	const push = (childPath: string, candidate: unknown) => {
		if (isValibotSchema(candidate)) {
			out.push({
				path: childPath,
				schema: candidate as Record<string, unknown>,
			})
		}
	}
	if (isRecord(node.entries)) {
		for (const [key, entry] of Object.entries(node.entries)) {
			push(path ? `${path}.${key}` : key, entry)
		}
	}
	push(path, node.wrapped)
	push(path ? `${path}[]` : '[]', node.item)
	if (Array.isArray(node.items)) {
		for (let i = 0; i < node.items.length; i += 1) {
			push(`${path}[${i}]`, node.items[i])
		}
	}
	if (Array.isArray(node.options)) {
		for (const opt of node.options) push(path, opt)
	}
	push(path ? `${path}.*` : '*', node.rest)
	push(path ? `${path}.*` : '*', node.key)
	push(path ? `${path}.*` : '*', node.value)
	return out
}

/**
 * Rejects Valibot constructs that imply runtime execution (`async`,
 * transformations, `fallback`): extension schemas only describe vendor
 * parameters and never run or rewrite requests.
 */
function assertDeclarative(
	node: Record<string, unknown>,
	ctx: SchemaContext,
	path: string,
	seen: WeakSet<object>,
): void {
	if (seen.has(node)) return
	seen.add(node)

	if (node.async === true) {
		throw new ConfigError(
			`${whereOf(ctx, path)}: async Valibot schema ("${String(node.type)}") is not supported; schemas only describe parameters and never run at request time. Use the synchronous schema instead (e.g. v.object, v.pipe).`,
		)
	}
	if ('fallback' in node) {
		throw new ConfigError(
			`${whereOf(ctx, path)}: v.fallback() is not supported; schemas only describe parameters and never rewrite requests. Use v.optional() instead.`,
		)
	}
	if (Array.isArray(node.pipe)) {
		for (const item of node.pipe) {
			if (!isRecord(item) || item === node) continue
			if (item.async === true) {
				throw new ConfigError(
					`${whereOf(ctx, path)}: async Valibot action ("${String(item.type)}") is not supported; schemas only describe parameters and never run at request time. Remove it or use a synchronous JSON Schema validation.`,
				)
			}
			if (item.kind === 'transformation') {
				throw new ConfigError(
					`${whereOf(ctx, path)}: Valibot transformation "${String(item.type)}" is not supported; schemas only describe parameters and never transform requests. Remove it from the schema.`,
				)
			}
			if (isValibotSchema(item)) assertDeclarative(item, ctx, path, seen)
		}
	}
	for (const child of childSchemas(node, path)) {
		assertDeclarative(child.schema, ctx, child.path, seen)
	}
}

/** Finds the deepest field path where `toJsonSchema` fails so the error names the exact field. */
function findFailingField(
	node: Record<string, unknown>,
	path: string,
	seen: WeakSet<object>,
): { path: string; reason: string } | null {
	if (seen.has(node)) return null
	seen.add(node)
	for (const child of childSchemas(node, path)) {
		const deeper = findFailingField(child.schema, child.path, seen)
		if (deeper) return deeper
	}
	try {
		toJsonSchema(node as unknown as v.GenericSchema, { errorMode: 'throw' })
		return null
	} catch (error) {
		return {
			path,
			reason: error instanceof Error ? error.message : String(error),
		}
	}
}

/** Strips `$schema` and empty `required: []` emitted by conversion so the result matches hand-written JSON Schema. */
function cleanJsonSchema(node: unknown): unknown {
	if (Array.isArray(node)) return node.map(cleanJsonSchema)
	if (!isRecord(node)) return node
	const out: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(node)) {
		if (key === '$schema') continue
		if (key === 'required' && Array.isArray(value) && value.length === 0) {
			continue
		}
		out[key] = cleanJsonSchema(value)
	}
	return out
}

/**
 * Converts a model's `input` or `output` schema to plain JSON Schema at load
 * time. Plain JSON Schema objects pass through untouched.
 */
export function resolveModelSchema(
	raw: unknown,
	ctx: SchemaContext,
): Record<string, unknown> {
	if (!isValibotSchema(raw)) {
		if (!isRecord(raw)) {
			throw new ConfigError(
				`${whereOf(ctx, '')} must be a Valibot schema or JSON Schema object`,
			)
		}
		return raw
	}
	const node = raw as Record<string, unknown>
	assertDeclarative(node, ctx, '', new WeakSet())

	let converted: Record<string, unknown>
	try {
		converted = toJsonSchema(node as unknown as v.GenericSchema, {
			errorMode: 'throw',
		}) as unknown as Record<string, unknown>
	} catch (error) {
		const detail = findFailingField(node, '', new WeakSet())
		const failPath = detail?.path ?? ''
		const reason =
			detail?.reason ?? (error instanceof Error ? error.message : String(error))
		throw new ConfigError(
			`${whereOf(ctx, failPath)}: ${reason} Replace it with a declarative Valibot schema/action that maps to JSON Schema (e.g. v.string, v.number, v.picklist, v.minValue, v.maxLength, v.url, file()).`,
		)
	}

	return cleanJsonSchema(converted) as Record<string, unknown>
}
