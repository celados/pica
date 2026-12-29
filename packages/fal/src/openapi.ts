import type { Model } from '@celados/pica-core/types'

import { isRecord } from '@celados/pica-core/pointer'
import { normalizeTask } from '@celados/pica-core/types'

import { hasFileExtension, URL_FIELD_NAME } from './delivery.ts'

// A model's schemas from the OpenAPI document fal publishes, with its file
// fields marked.

const MAX_SCHEMA_REF_DEPTH = 16

type FileFieldOverride = {
	/** Dot-separated field path in the endpoint's input (arrays transparent). */
	path: string
	/** `'base64'` fields receive raw base64 inline rather than an uploaded URL. */
	encoding: 'url' | 'base64'
}

/**
 * Known exceptions to fal's `*_url` / `*_urls` file parameter convention,
 * verified against 360 public fal OpenAPI schemas.
 */
export const INPUT_FILE_OVERRIDES: Readonly<
	Record<string, readonly FileFieldOverride[]>
> = {
	'fal-ai/fashn/tryon/v1.6': [
		{ path: 'garment_image', encoding: 'url' },
		{ path: 'model_image', encoding: 'url' },
	],
	'fal-ai/chatterbox/text-to-speech/multilingual': [
		{ path: 'voice', encoding: 'url' },
	],
	'fal-ai/sync-lipsync/v3': [
		{ path: 'options.active_speaker_detection.face_image', encoding: 'base64' },
	],
}

export function isBase64InputField(endpoint: string, path: string): boolean {
	const overrides = INPUT_FILE_OVERRIDES[endpoint]
	if (!overrides) return false
	return overrides.some(
		(entry) => entry.path === path && entry.encoding === 'base64',
	)
}

function isOverrideInputFile(endpoint: string, path: string): boolean {
	const overrides = INPUT_FILE_OVERRIDES[endpoint]
	if (!overrides) return false
	return overrides.some((entry) => entry.path === path)
}

const OUTPUT_MEDIA_URL_NAME =
	/(?:^|_)(?:image|images|video|videos|audio|audios|file|files|mask|masks|pdf|pdfs|frame|frames|media|thumbnail|thumbnails|mesh|texture|audio_file|voice)_(?:url|urls)$/iu
const OUTPUT_MEDIA_DESC =
	/\b(?:image|video|audio|pdf|document|file|media|thumbnail|data uri)\b/iu

function resolveJsonPointer(
	root: Record<string, unknown>,
	ref: string,
): unknown {
	if (!ref.startsWith('#/')) return undefined
	const parts = ref
		.slice(2)
		.split('/')
		.map((part) => part.replace(/~1/gu, '/').replace(/~0/gu, '~'))
	let current: unknown = root
	for (const part of parts) {
		if (!current || typeof current !== 'object' || Array.isArray(current))
			return undefined
		current = (current as Record<string, unknown>)[part]
	}
	return current
}

/**
 * Resolves local `#/...` `$ref` pointers inside a fal OpenAPI schema into a
 * self-contained JSON Schema object. Also flattens single-entry `allOf`
 * wrappers that Pydantic emits for enum fields with defaults.
 */
function resolveSchemaRefs(
	node: unknown,
	root: Record<string, unknown>,
	seen: ReadonlySet<string> = new Set(),
	depth = 0,
): unknown {
	if (depth > MAX_SCHEMA_REF_DEPTH || !node || typeof node !== 'object')
		return node
	if (Array.isArray(node))
		return node.map((item) => resolveSchemaRefs(item, root, seen, depth + 1))

	const record = node as Record<string, unknown>
	if (typeof record.$ref === 'string') {
		const ref = record.$ref
		const { $ref: _ignored, ...siblings } = record
		const resolvedSiblings = Object.fromEntries(
			Object.entries(siblings).map(([k, val]) => [
				k,
				resolveSchemaRefs(val, root, seen, depth + 1),
			]),
		)
		if (seen.has(ref)) return { type: 'object', ...resolvedSiblings }
		const target = resolveJsonPointer(root, ref)
		if (!target || typeof target !== 'object')
			return { type: 'object', ...resolvedSiblings }
		const nextSeen = new Set(seen)
		nextSeen.add(ref)
		const resolvedTarget = resolveSchemaRefs(target, root, nextSeen, depth + 1)
		if (isRecord(resolvedTarget)) {
			return { ...resolvedTarget, ...resolvedSiblings }
		}
		return resolvedTarget
	}

	const out: Record<string, unknown> = {}
	for (const [k, val] of Object.entries(record)) {
		out[k] = resolveSchemaRefs(val, root, seen, depth + 1)
	}
	if (
		Array.isArray(out.allOf) &&
		out.allOf.length === 1 &&
		isRecord(out.allOf[0])
	) {
		const { allOf, ...rest } = out
		return { ...allOf[0], ...rest }
	}
	return out
}

function markInputFileSchema(
	node: unknown,
	endpoint: string,
	name: string,
	path: string,
	depth = 0,
): unknown {
	if (depth > MAX_SCHEMA_REF_DEPTH || !isRecord(node)) return node
	const isFileName =
		URL_FIELD_NAME.test(name) || isOverrideInputFile(endpoint, path)
	if (
		isFileName &&
		node.type === 'string' &&
		node.enum === undefined &&
		node.const === undefined
	) {
		return { ...node, format: 'file' }
	}
	const out: Record<string, unknown> = { ...node }
	if (Array.isArray(out.anyOf))
		out.anyOf = out.anyOf.map((v) =>
			markInputFileSchema(v, endpoint, name, path, depth + 1),
		)
	if (Array.isArray(out.oneOf))
		out.oneOf = out.oneOf.map((v) =>
			markInputFileSchema(v, endpoint, name, path, depth + 1),
		)
	if (Array.isArray(out.allOf))
		out.allOf = out.allOf.map((v) =>
			markInputFileSchema(v, endpoint, name, path, depth + 1),
		)
	if (isRecord(out.items))
		out.items = markInputFileSchema(out.items, endpoint, name, path, depth + 1)
	if (isRecord(out.properties)) {
		out.properties = Object.fromEntries(
			Object.entries(out.properties).map(([key, child]) => [
				key,
				markInputFileSchema(
					child,
					endpoint,
					key,
					path ? `${path}.${key}` : key,
					depth + 1,
				),
			]),
		)
	}
	return out
}

function isOutputFileObjectSchema(node: Record<string, unknown>): boolean {
	if (!isRecord(node.properties)) return false
	const urlProp = node.properties.url
	if (!isRecord(urlProp)) return false
	if (urlProp.type === 'string') return true
	if (
		Array.isArray(urlProp.anyOf) &&
		urlProp.anyOf.some((v) => isRecord(v) && v.type === 'string')
	)
		return true
	return false
}

function hasOutputUrlMediaEvidence(
	node: Record<string, unknown>,
	name: string,
): boolean {
	if (!URL_FIELD_NAME.test(name)) return false
	if (OUTPUT_MEDIA_URL_NAME.test(name)) return true
	if (
		typeof node.description === 'string' &&
		OUTPUT_MEDIA_DESC.test(node.description)
	)
		return true
	if (
		Array.isArray(node.examples) &&
		node.examples.some(
			(ex) =>
				typeof ex === 'string' &&
				(ex.startsWith('data:') || hasFileExtension(ex)),
		)
	)
		return true
	return false
}

function markOutputFileSchema(node: unknown, name: string, depth = 0): unknown {
	if (depth > MAX_SCHEMA_REF_DEPTH || !isRecord(node)) return node
	if (isOutputFileObjectSchema(node)) {
		return { ...node, format: 'file' }
	}
	if (
		node.type === 'string' &&
		node.enum === undefined &&
		node.const === undefined &&
		hasOutputUrlMediaEvidence(node, name)
	) {
		return { ...node, format: 'file' }
	}
	const out: Record<string, unknown> = { ...node }
	if (Array.isArray(out.anyOf))
		out.anyOf = out.anyOf.map((v) => markOutputFileSchema(v, name, depth + 1))
	if (Array.isArray(out.oneOf))
		out.oneOf = out.oneOf.map((v) => markOutputFileSchema(v, name, depth + 1))
	if (Array.isArray(out.allOf))
		out.allOf = out.allOf.map((v) => markOutputFileSchema(v, name, depth + 1))
	if (isRecord(out.items))
		out.items = markOutputFileSchema(out.items, name, depth + 1)
	if (isRecord(out.properties)) {
		out.properties = Object.fromEntries(
			Object.entries(out.properties).map(([key, child]) => [
				key,
				markOutputFileSchema(child, key, depth + 1),
			]),
		)
	}
	return out
}

/**
 * Extracts a `Model` with native schemas (and `format: 'file'` markers) from a
 * fal OpenAPI document. Pure function; testable offline against schema fixtures.
 */
export function parseOpenApiSpec(
	endpoint: string,
	doc: Record<string, unknown>,
): Model | null {
	const paths = isRecord(doc.paths) ? doc.paths : {}

	const extractPostSchema = (pathItem: unknown): unknown => {
		const post = isRecord(pathItem) ? pathItem.post : undefined
		const body = isRecord(post) ? post.requestBody : undefined
		const content = isRecord(body) ? body.content : undefined
		const appJson = isRecord(content) ? content['application/json'] : undefined
		return isRecord(appJson) ? appJson.schema : undefined
	}

	let rawInput = extractPostSchema(paths[`/${endpoint}`])
	if (!rawInput) {
		for (const pathItem of Object.values(paths)) {
			const candidate = extractPostSchema(pathItem)
			if (candidate) {
				rawInput = candidate
				break
			}
		}
	}
	if (!isRecord(rawInput)) return null

	const resolvedInput = resolveSchemaRefs(rawInput, doc)
	if (!isRecord(resolvedInput)) return null
	const inputSchema = markInputFileSchema(
		resolvedInput,
		endpoint,
		'',
		'',
	) as Record<string, unknown>

	const extractResultSchema = (pathItem: unknown): unknown => {
		const get = isRecord(pathItem) ? pathItem.get : undefined
		const responses = isRecord(get) ? get.responses : undefined
		const ok = isRecord(responses) ? responses['200'] : undefined
		const content = isRecord(ok) ? ok.content : undefined
		const appJson = isRecord(content) ? content['application/json'] : undefined
		return isRecord(appJson) ? appJson.schema : undefined
	}

	const resultPath =
		paths[`/${endpoint}/requests/{request_id}`] ??
		Object.entries(paths).find(
			([path, item]) =>
				path.endsWith('/requests/{request_id}') && extractResultSchema(item),
		)?.[1]
	const rawResult = extractResultSchema(resultPath)
	const resolvedResult = isRecord(rawResult)
		? resolveSchemaRefs(rawResult, doc)
		: null
	const outputSchema = isRecord(resolvedResult)
		? (markOutputFileSchema(resolvedResult, '') as Record<string, unknown>)
		: undefined

	const info = isRecord(doc.info) ? doc.info : {}
	const meta = isRecord(info['x-fal-metadata']) ? info['x-fal-metadata'] : {}
	const description =
		typeof meta.about === 'string' && meta.about.trim()
			? meta.about.trim()
			: typeof info.description === 'string' && info.description.trim()
				? info.description.trim()
				: endpoint

	return {
		id: `fal:${endpoint}`,
		description,
		task: normalizeTask(meta.category),
		status: 'active',
		inputSchema,
		...(outputSchema ? { outputSchema } : {}),
	}
}
