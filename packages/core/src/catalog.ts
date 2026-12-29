import { isRecord } from './pointer.ts'
import { externalRateCard } from './pricing.ts'
import { normalizeTask, type Task } from './types.ts'

/**
 * Provider-neutral model catalog contract, boundary parsers, and pure schema
 * extraction helpers. Web APIs only (runs in Bun, Workers and Convex).
 */

export const CATALOG_FORMAT = 1 as const
export const CATALOG_DEFAULT_BASE_URL =
	'https://static.celados.com/pica/catalog/v1/'

export type CatalogManifest = {
	format: typeof CATALOG_FORMAT
	sha256: string
	size: number
	generatedAt: string
	url: string
	models: Record<string, number>
}

export const CATALOG_MEDIA = [
	'text',
	'image',
	'video',
	'audio',
	'3d',
	'document',
	'file',
] as const

export type CatalogMedia = (typeof CATALOG_MEDIA)[number]

const MEDIA_ORDER: ReadonlyMap<CatalogMedia, number> = new Map(
	CATALOG_MEDIA.map((media, index) => [media, index]),
)

export type CatalogField = {
	dir: 'params' | 'response'
	path: string
	type: string
	required: boolean
	isFile: boolean
	defaultValue: string | null
	enumValues: string | null
	description: string | null
}

export type CatalogExample = {
	/** Input field name (e.g. `prompt`, `image_urls`), or `*` for a full-input example. */
	field: string
	/** Plain text when the example is a prompt/text string, else null. */
	prompt: string | null
	/** Raw string for text examples, or JSON-encoded value for structured inputs. */
	value: string
}

export type CatalogModel = {
	/** Provider-prefixed model id, e.g. `fal:<endpoint>` or `hf:<id>`. */
	id: string
	provider: string
	name: string
	description: string
	task: Task
	/** Vendor category before normalization to `task`, e.g. `video-to-audio`. */
	category: string | null
	/** Input media kinds derived from task/category and fields, for finding only. */
	takes: readonly CatalogMedia[]
	/** Output media kinds derived from task/category and fields, for finding only. */
	makes: readonly CatalogMedia[]
	unitPrice: number | null
	unit: string | null
	/** Credits for one default non-unlim request (credit-priced vendors), or null. */
	defaultCredits: number | null
	/** Whether pica can quote a request before sending without `budget.allowUnpriced`. */
	quotable: boolean
	/** 1-based popularity rank in the provider's listing, or null if unknown. */
	popularityRank: number | null
	releasedAt: string | null
	updatedAt: string | null
	/** When the vendor turns the model off, if it has said so. */
	retiresAt?: string | null
	/** Full id of the model the vendor names in its place. */
	replacement?: string | null
	tags: readonly string[]
	family: string | null
	kind: string | null
	license: string | null
	fields: readonly CatalogField[]
	examples: readonly CatalogExample[]
	/** Native JSON Schema of the input (`format: 'file'` marked), for `spec()`. */
	inputSchema?: Record<string, unknown> | null
	/** Native JSON Schema of the output (`format: 'file'` marked), for `spec()`. */
	outputSchema?: Record<string, unknown> | null
}

export type CatalogSnapshot = {
	version: 1
	generatedAt: string
	models: readonly CatalogModel[]
}

type SchemaNode = {
	type?: string | readonly string[]
	format?: string
	const?: unknown
	description?: string
	default?: unknown
	enum?: readonly unknown[]
	example?: unknown
	examples?: readonly unknown[]
	items?: SchemaNode
	anyOf?: readonly SchemaNode[]
	oneOf?: readonly SchemaNode[]
	allOf?: readonly SchemaNode[]
	not?: SchemaNode
	properties?: Record<string, SchemaNode>
	additionalProperties?: boolean | SchemaNode
	required?: readonly string[]
	'x-fal-order-properties'?: readonly string[]
}

const MAX_FIELD_DEPTH = 4
const MAX_TYPE_LENGTH = 120
const MAX_EXAMPLES_PER_FIELD = 5
const MAX_EXAMPLE_LENGTH = 2000

const PROMPT_FIELD_NAMES: ReadonlySet<string> = new Set([
	'prompt',
	'text',
	'script',
	'lyrics',
	'caption',
	'system_prompt',
	'negative_prompt',
	'input_text',
	'message',
])

const TEXT_INPUT_FIELDS: ReadonlySet<string> = new Set([
	'prompt',
	'text',
	'script',
	'lyrics',
	'caption',
	'system_prompt',
	'messages',
	'query',
	'instruction',
])

const TEXT_OUTPUT_FIELDS: ReadonlySet<string> = new Set([
	'text',
	'output',
	'transcription',
	'transcript',
	'caption',
	'description',
	'response',
	'answer',
	'markdown',
	'content',
])

const CHARACTER_METER_FIELDS: ReadonlySet<string> = new Set([
	'text',
	'prompt',
	'input',
	'script',
])

const singleLine = (text: string): string => text.replace(/\s+/gu, ' ').trim()

const asciiCompare = (a: string, b: string): number =>
	a < b ? -1 : a > b ? 1 : 0

function schemaContainsFile(node: SchemaNode | undefined, depth = 0): boolean {
	if (!node || depth > 6) return false
	if (node.format === 'file') return true
	if (node.items && schemaContainsFile(node.items, depth + 1)) return true
	if (node.anyOf?.some((v) => schemaContainsFile(v, depth + 1))) return true
	if (node.oneOf?.some((v) => schemaContainsFile(v, depth + 1))) return true
	if (node.allOf?.some((v) => schemaContainsFile(v, depth + 1))) return true
	return false
}

function collectEnumValues(node: SchemaNode | undefined, depth = 0): unknown[] {
	if (!node || depth > 4) return []
	if (node.const !== undefined) return [node.const]
	if (Array.isArray(node.enum)) return [...node.enum]
	const collected: unknown[] = []
	const add = (values: readonly unknown[]) => {
		for (const val of values) {
			if (!collected.some((existing) => Object.is(existing, val))) {
				collected.push(val)
			}
		}
	}
	if (node.anyOf) {
		for (const variant of node.anyOf) {
			if (variant.type !== 'null') add(collectEnumValues(variant, depth + 1))
		}
	}
	if (node.oneOf) {
		for (const variant of node.oneOf) {
			if (variant.type !== 'null') add(collectEnumValues(variant, depth + 1))
		}
	}
	if (node.items) add(collectEnumValues(node.items, depth + 1))
	return collected
}

function summarizeType(
	node: SchemaNode,
	dir: 'params' | 'response',
	depth = 0,
): string {
	const fileLabel = dir === 'response' ? 'File' : 'File | string'
	if (node.format === 'file') return fileLabel
	if (depth > 4) return 'unknown'
	if (node.const !== undefined) return JSON.stringify(node.const)
	if (node.anyOf) {
		const keepNull = dir === 'response'
		const parts: string[] = []
		for (const variant of node.anyOf) {
			if (!keepNull && variant.type === 'null') continue
			const rendered = summarizeType(variant, dir, depth + 1)
			if (rendered !== 'unknown' && !parts.includes(rendered)) {
				parts.push(rendered)
			}
		}
		return clampType(parts.length > 0 ? parts.join(' | ') : 'unknown')
	}
	if (node.oneOf) {
		const parts: string[] = []
		for (const variant of node.oneOf) {
			const rendered = summarizeType(variant, dir, depth + 1)
			if (!parts.includes(rendered)) parts.push(rendered)
		}
		return clampType(parts.length > 0 ? parts.join(' | ') : 'unknown')
	}
	if (Array.isArray(node.enum) && node.enum.length > 0) {
		const joined = node.enum.map((v) => JSON.stringify(v)).join(' | ')
		return joined.length <= MAX_TYPE_LENGTH
			? joined
			: `${typeof node.enum[0] === 'number' ? 'number' : 'string'} (enum:${node.enum.length})`
	}
	if (Array.isArray(node.type)) {
		const keepNull = dir === 'response'
		const list = node.type.filter((t) => keepNull || t !== 'null')
		const effective = list.length > 0 ? list : node.type
		const parts: string[] = []
		for (const t of effective) {
			const rendered = summarizePrimitive(t, node, dir, depth)
			if (!parts.includes(rendered)) parts.push(rendered)
		}
		return clampType(parts.length > 0 ? parts.join(' | ') : 'unknown')
	}
	if (typeof node.type === 'string') {
		return clampType(summarizePrimitive(node.type, node, dir, depth))
	}
	if (node.properties) return 'object'
	return 'unknown'
}

function summarizePrimitive(
	type: string,
	node: SchemaNode,
	dir: 'params' | 'response',
	depth: number,
): string {
	switch (type) {
		case 'null':
			return 'null'
		case 'string':
			return node.format === 'file'
				? dir === 'response'
					? 'File'
					: 'File | string'
				: 'string'
		case 'integer':
		case 'number':
			return 'number'
		case 'boolean':
			return 'boolean'
		case 'array': {
			if (!node.items) return 'unknown[]'
			const item = summarizeType(node.items, dir, depth + 1)
			return item.includes(' | ') ? `(${item})[]` : `${item}[]`
		}
		case 'object':
			return node.format === 'file'
				? dir === 'response'
					? 'File'
					: 'File | string'
				: 'object'
		default:
			return 'unknown'
	}
}

function clampType(rendered: string): string {
	return rendered.length <= MAX_TYPE_LENGTH
		? rendered
		: `${rendered.slice(0, MAX_TYPE_LENGTH - 1)}…`
}

function objectFieldsOf(schema: SchemaNode): {
	properties: Record<string, SchemaNode>
	required: ReadonlySet<string>
	order?: readonly string[]
} {
	if (schema.properties) {
		return {
			properties: schema.properties,
			required: new Set(schema.required ?? []),
			...(schema['x-fal-order-properties']
				? { order: schema['x-fal-order-properties'] }
				: {}),
		}
	}
	const variants = (schema.anyOf ?? []).filter((variant) => variant.properties)
	if (variants.length === 0) return { properties: {}, required: new Set() }
	const properties: Record<string, SchemaNode> = {}
	for (const variant of variants) Object.assign(properties, variant.properties)
	const required = variants
		.map((variant) => new Set(variant.required ?? []))
		.reduce((common, own) => new Set([...common].filter((f) => own.has(f))))
	return { properties, required }
}

const isNeverSchema = (node: SchemaNode): boolean =>
	node.not !== undefined && Object.keys(node.not).length === 0

function orderedPropertyEntries(
	properties: Record<string, SchemaNode>,
	required: ReadonlySet<string>,
	vendorOrder?: readonly string[],
): [string, SchemaNode][] {
	const keys = Object.keys(properties)
	const baseKeys = vendorOrder
		? [
				...vendorOrder.filter((key) => Object.hasOwn(properties, key)),
				...keys.filter((key) => !vendorOrder.includes(key)),
			]
		: keys
	const req: [string, SchemaNode][] = []
	const opt: [string, SchemaNode][] = []
	for (const key of baseKeys) {
		const prop = properties[key]!
		if (isNeverSchema(prop)) continue
		if (required.has(key)) req.push([key, prop])
		else opt.push([key, prop])
	}
	return [...req, ...opt]
}

function unwrapObjectNode(node: SchemaNode): SchemaNode | null {
	if (node.format === 'file') return null
	if (node.properties) return node
	const variants = [...(node.anyOf ?? []), ...(node.oneOf ?? [])]
	const objects = variants.filter((v) => v.properties && v.format !== 'file')
	if (objects.length === 1) return objects[0]!
	return null
}

/**
 * Extracts flat + nested field descriptors from a JSON Schema without renaming
 * or merging vendor fields. Stops recursion at `format: 'file'` nodes so file
 * wrappers stay single `File` / `File[]` entries.
 */
export function extractFields(
	schema: Record<string, unknown>,
	dir: 'params' | 'response',
): CatalogField[] {
	const out: CatalogField[] = []
	const seen = new Set<string>()

	const walkObject = (
		node: SchemaNode,
		prefix: string,
		depth: number,
	): void => {
		if (depth > MAX_FIELD_DEPTH) return
		const { properties, required, order } = objectFieldsOf(node)
		for (const [key, prop] of orderedPropertyEntries(
			properties,
			required,
			order,
		)) {
			const path = prefix ? `${prefix}.${key}` : key
			if (seen.has(path)) continue
			seen.add(path)

			const enums = collectEnumValues(prop)
			const description =
				typeof prop.description === 'string' && prop.description.trim()
					? singleLine(prop.description)
					: null

			out.push({
				dir,
				path,
				type: summarizeType(prop, dir),
				required: required.has(key),
				isFile: schemaContainsFile(prop),
				defaultValue:
					prop.default !== undefined ? JSON.stringify(prop.default) : null,
				enumValues: enums.length > 0 ? JSON.stringify(enums) : null,
				description,
			})

			if (depth < MAX_FIELD_DEPTH && prop.format !== 'file') {
				const nestedObj = unwrapObjectNode(prop)
				if (nestedObj) {
					walkObject(nestedObj, path, depth + 1)
				} else if (prop.items && prop.items.format !== 'file') {
					const itemObj = unwrapObjectNode(prop.items)
					if (itemObj) {
						walkObject(itemObj, `${path}[]`, depth + 1)
					}
				}
			}
		}
	}

	walkObject(schema as SchemaNode, '', 0)
	return out
}

function formatExampleValue(value: unknown): string | null {
	if (value === undefined || value === null) return null
	const raw = typeof value === 'string' ? value.trim() : JSON.stringify(value)
	if (!raw) return null
	return raw.length > MAX_EXAMPLE_LENGTH
		? `${raw.slice(0, MAX_EXAMPLE_LENGTH - 1)}…`
		: raw
}

/**
 * Extracts vendor example prompts and inputs from an input JSON Schema and any
 * request-body examples published in the OpenAPI document.
 */
export function extractExamples(
	inputSchema: Record<string, unknown>,
	requestBodyExamples: readonly unknown[] = [],
): CatalogExample[] {
	const out: CatalogExample[] = []
	const seen = new Set<string>()

	const push = (field: string, value: unknown, forcePrompt = false): void => {
		const formatted = formatExampleValue(value)
		if (!formatted) return
		const dedupeKey = `${field}\0${formatted}`
		if (seen.has(dedupeKey)) return
		seen.add(dedupeKey)
		const isPrompt =
			forcePrompt ||
			(typeof value === 'string' && PROMPT_FIELD_NAMES.has(field.toLowerCase()))
		out.push({
			field,
			prompt: isPrompt ? formatted : null,
			value: formatted,
		})
	}

	for (const bodyExample of requestBodyExamples) {
		if (!isRecord(bodyExample)) continue
		const promptText =
			typeof bodyExample.prompt === 'string'
				? bodyExample.prompt.trim()
				: typeof bodyExample.text === 'string'
					? bodyExample.text.trim()
					: null
		const formatted = formatExampleValue(bodyExample)
		if (!formatted) continue
		const dedupeKey = `*\0${formatted}`
		if (seen.has(dedupeKey)) continue
		seen.add(dedupeKey)
		out.push({
			field: '*',
			prompt: promptText || null,
			value: formatted,
		})
	}

	const { properties } = objectFieldsOf(inputSchema as SchemaNode)
	for (const [key, prop] of Object.entries(properties)) {
		const rawList: unknown[] = []
		if (Array.isArray(prop.examples)) rawList.push(...prop.examples)
		if (prop.example !== undefined) rawList.push(prop.example)
		if (rawList.length === 0) continue

		const limit = MAX_EXAMPLES_PER_FIELD
		let added = 0
		for (const item of rawList) {
			if (added >= limit) break
			const before = out.length
			push(key, item)
			if (out.length > before) added += 1
		}
	}

	out.sort(
		(a, b) => asciiCompare(a.field, b.field) || asciiCompare(a.value, b.value),
	)
	return out
}

const IMAGE_SIGNAL =
	/(?:^|[_\W])(?:image|images|img|photo|mask|masks|frame|frames|depth|pose|canny|control|garment|face|portrait|logo|texture|avatar|icon|canvas|inpaint|sprite|thumbnail|layers|background|foreground)(?:$|[_\W])/iu
const VIDEO_SIGNAL =
	/(?:^|[_\W])(?:video|videos|clip|clips|motion|footage)(?:$|[_\W])/iu
const AUDIO_SIGNAL =
	/(?:^|[_\W])(?:audio|audios|voice|voices|speech|sound|sounds|music|song|vocal|vocals|track|narration|melody)(?:$|[_\W])/iu
const THREE_D_SIGNAL =
	/(?:^|[_\W])(?:mesh|meshes|3d|glb|gltf|obj|ply|splat|gaussian|geometry|point_cloud)(?:$|[_\W])/iu
const DOC_SIGNAL =
	/(?:^|[_\W])(?:pdf|pdfs|doc|docs|document|documents)(?:$|[_\W])/iu

function inferFileMedia(field: CatalogField): CatalogMedia {
	const name = field.path.toLowerCase()
	const desc = (field.description ?? '').toLowerCase()
	const check = (pattern: RegExp) => pattern.test(name) || pattern.test(desc)

	if (THREE_D_SIGNAL.test(name)) return '3d'
	if (VIDEO_SIGNAL.test(name)) return 'video'
	if (AUDIO_SIGNAL.test(name)) return 'audio'
	if (DOC_SIGNAL.test(name)) return 'document'
	if (IMAGE_SIGNAL.test(name)) return 'image'

	if (check(THREE_D_SIGNAL)) return '3d'
	if (check(VIDEO_SIGNAL)) return 'video'
	if (check(AUDIO_SIGNAL)) return 'audio'
	if (check(DOC_SIGNAL)) return 'document'
	if (check(IMAGE_SIGNAL)) return 'image'
	return 'file'
}

function addMediaFromCategory(
	raw: string | null,
	takes: Set<CatalogMedia>,
	makes: Set<CatalogMedia>,
): void {
	if (!raw) return
	const cat = raw.trim().toLowerCase()
	const addPart = (part: string, target: Set<CatalogMedia>) => {
		if (part === 'text' || part === 'json' || part === 'llm') target.add('text')
		else if (part === 'image') target.add('image')
		else if (part === 'video') target.add('video')
		else if (part === 'audio' || part === 'speech') target.add('audio')
		else if (part === '3d') target.add('3d')
	}
	const split = /^([a-z0-9]+)-to-([a-z0-9]+)$/u.exec(cat)
	if (split) {
		addPart(split[1]!, takes)
		addPart(split[2]!, makes)
		return
	}
	if (cat === 'vision') {
		takes.add('image')
		makes.add('text')
	} else if (cat === 'llm' || cat === 'json') {
		takes.add('text')
		makes.add('text')
	} else if (cat === 'worlds') {
		makes.add('3d')
	}
}

export function sortMedia(media: Iterable<CatalogMedia>): CatalogMedia[] {
	const unique = [...new Set(media)]
	unique.sort((a, b) => (MEDIA_ORDER.get(a) ?? 99) - (MEDIA_ORDER.get(b) ?? 99))
	return unique
}

/**
 * Derives input (`takes`) and output (`makes`) media kinds from task/category
 * and schema fields, purely for finding models.
 */
export function deriveMedia(args: {
	task: Task
	category: string | null
	fields: readonly CatalogField[]
}): { takes: CatalogMedia[]; makes: CatalogMedia[] } {
	const takes = new Set<CatalogMedia>()
	const makes = new Set<CatalogMedia>()

	addMediaFromCategory(args.category, takes, makes)
	if (args.task !== 'other') {
		addMediaFromCategory(args.task, takes, makes)
	}

	let hasResponseText = false
	for (const field of args.fields) {
		const leaf = field.path.split('.').pop()?.replace(/\[\]$/u, '') ?? ''
		if (field.dir === 'params') {
			if (field.isFile) {
				takes.add(inferFileMedia(field))
			} else if (
				!field.path.includes('.') &&
				TEXT_INPUT_FIELDS.has(leaf.toLowerCase())
			) {
				takes.add('text')
			}
		} else {
			if (field.isFile) {
				makes.add(inferFileMedia(field))
			} else if (
				!field.path.includes('.') &&
				TEXT_OUTPUT_FIELDS.has(leaf.toLowerCase())
			) {
				hasResponseText = true
			}
		}
	}

	if (makes.size === 0 && hasResponseText) {
		makes.add('text')
	}

	return { takes: sortMedia(takes), makes: sortMedia(makes) }
}

/**
 * Whether a live external unit price can produce a pre-submit quote in
 * `@celados/pica-core/pricing` given the model's input fields.
 */
export function isExternalPriceQuotable(args: {
	endpoint: string
	unitPrice: number | null
	unit: string | null
	fields: readonly CatalogField[]
}): boolean {
	if (args.unitPrice === null || args.unit === null) return false
	const card = externalRateCard({
		endpoint: args.endpoint,
		price: { unitPrice: args.unitPrice, unit: args.unit },
		now: new Date(0),
	})
	if (!card) return false
	const meter = card.rates[0]?.meter
	if (!meter) return false
	if (meter === 'request' || meter === 'image') return true

	const topParams = new Set(
		args.fields
			.filter((f) => f.dir === 'params' && !f.path.includes('.'))
			.map((f) => f.path),
	)
	if (meter === 'second') {
		return topParams.has('duration') || topParams.has('seconds')
	}
	if (meter === 'megapixel') {
		return (
			topParams.has('image_size') ||
			(topParams.has('width') && topParams.has('height'))
		)
	}
	if (meter === 'character') {
		for (const name of CHARACTER_METER_FIELDS) {
			if (topParams.has(name)) return true
		}
		return false
	}
	return false
}

/** Produces a deterministically ordered copy of a catalog snapshot. */
export function sortSnapshot(snapshot: CatalogSnapshot): CatalogSnapshot {
	const models = [...snapshot.models]
		.map((model) => ({
			...model,
			defaultCredits: model.defaultCredits ?? null,
			takes: sortMedia(model.takes),
			makes: sortMedia(model.makes),
			tags: [
				...new Set(
					model.tags.map((t) => t.trim().toLowerCase()).filter(Boolean),
				),
			].sort(asciiCompare),
			examples: [...model.examples].sort(
				(a, b) =>
					asciiCompare(a.field, b.field) || asciiCompare(a.value, b.value),
			),
			...(model.inputSchema !== undefined
				? { inputSchema: model.inputSchema }
				: {}),
			...(model.outputSchema !== undefined
				? { outputSchema: model.outputSchema }
				: {}),
		}))
		.sort((a, b) => asciiCompare(a.id, b.id))

	return {
		version: snapshot.version,
		generatedAt: snapshot.generatedAt,
		models,
	}
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u

function assertIsoDate(value: unknown, label: string): string {
	if (typeof value !== 'string' || value.length === 0) {
		throw new Error(`Invalid catalog ${label}: expected ISO date string`)
	}
	if (Number.isNaN(Date.parse(value))) {
		throw new Error(`Invalid catalog ${label}: unparseable date "${value}"`)
	}
	return value
}

function optionalString(value: unknown, label: string): string | null {
	if (value === undefined || value === null) return null
	if (typeof value !== 'string') {
		throw new Error(`Invalid catalog ${label}: expected string or null`)
	}
	return value
}

function optionalNonNegativeNumber(
	value: unknown,
	label: string,
): number | null {
	if (value === undefined || value === null) return null
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		throw new Error(
			`Invalid catalog ${label}: expected non-negative number or null`,
		)
	}
	return value
}

function optionalInt(value: unknown, label: string): number | null {
	if (value === undefined || value === null) return null
	if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
		throw new Error(`Invalid catalog ${label}: expected integer or null`)
	}
	return value
}

function optionalSchemaObject(
	value: unknown,
	label: string,
): Record<string, unknown> | null {
	if (value === undefined || value === null) return null
	if (!isRecord(value)) {
		throw new Error(`Invalid catalog ${label}: expected JSON Schema object`)
	}
	return value
}

function parseMediaArray(value: unknown, label: string): CatalogMedia[] {
	if (!Array.isArray(value)) {
		throw new Error(`Invalid catalog ${label}: expected array`)
	}
	const out: CatalogMedia[] = []
	for (const item of value) {
		if (typeof item !== 'string') {
			throw new Error(`Invalid catalog ${label}: expected string entries`)
		}
		if (MEDIA_ORDER.has(item as CatalogMedia)) {
			out.push(item as CatalogMedia)
		}
	}
	return sortMedia(out)
}

function parseField(raw: unknown, label: string): CatalogField {
	if (!isRecord(raw)) {
		throw new Error(`Invalid catalog ${label}: expected object`)
	}
	if (raw.dir !== 'params' && raw.dir !== 'response') {
		throw new Error(
			`Invalid catalog ${label}.dir: expected "params" or "response"`,
		)
	}
	if (typeof raw.path !== 'string' || raw.path.length === 0) {
		throw new Error(`Invalid catalog ${label}.path: expected non-empty string`)
	}
	if (typeof raw.type !== 'string') {
		throw new Error(`Invalid catalog ${label}.type: expected string`)
	}
	if (typeof raw.required !== 'boolean') {
		throw new Error(`Invalid catalog ${label}.required: expected boolean`)
	}
	if (typeof raw.isFile !== 'boolean') {
		throw new Error(`Invalid catalog ${label}.isFile: expected boolean`)
	}
	return {
		dir: raw.dir,
		path: raw.path,
		type: raw.type,
		required: raw.required,
		isFile: raw.isFile,
		defaultValue: optionalString(raw.defaultValue, `${label}.defaultValue`),
		enumValues: optionalString(raw.enumValues, `${label}.enumValues`),
		description: optionalString(raw.description, `${label}.description`),
	}
}

function parseExample(raw: unknown, label: string): CatalogExample {
	if (!isRecord(raw)) {
		throw new Error(`Invalid catalog ${label}: expected object`)
	}
	if (typeof raw.field !== 'string' || raw.field.length === 0) {
		throw new Error(`Invalid catalog ${label}.field: expected non-empty string`)
	}
	if (typeof raw.value !== 'string') {
		throw new Error(`Invalid catalog ${label}.value: expected string`)
	}
	return {
		field: raw.field,
		prompt: optionalString(raw.prompt, `${label}.prompt`),
		value: raw.value,
	}
}

/**
 * Parses and validates `latest.json` at the boundary. Unknown extra fields are
 * ignored so v1 can add optional metadata without breaking older CLIs.
 */
export function parseCatalogManifest(raw: unknown): CatalogManifest {
	if (!isRecord(raw)) {
		throw new Error('Invalid catalog manifest: expected JSON object')
	}
	if (raw.format !== CATALOG_FORMAT) {
		throw new Error(
			`Unsupported catalog manifest format: expected ${CATALOG_FORMAT}, got ${String(raw.format)}`,
		)
	}
	if (typeof raw.sha256 !== 'string' || !SHA256_HEX_RE.test(raw.sha256)) {
		throw new Error('Invalid catalog manifest sha256: expected 64 hex chars')
	}
	if (
		typeof raw.size !== 'number' ||
		!Number.isSafeInteger(raw.size) ||
		raw.size <= 0
	) {
		throw new Error('Invalid catalog manifest size: expected positive integer')
	}
	const generatedAt = assertIsoDate(raw.generatedAt, 'manifest.generatedAt')
	if (typeof raw.url !== 'string' || raw.url.trim().length === 0) {
		throw new Error('Invalid catalog manifest url: expected non-empty string')
	}
	if (!isRecord(raw.models)) {
		throw new Error('Invalid catalog manifest models: expected object')
	}
	const models: Record<string, number> = {}
	for (const [vendor, count] of Object.entries(raw.models)) {
		if (
			typeof count !== 'number' ||
			!Number.isSafeInteger(count) ||
			count < 0
		) {
			throw new Error(
				`Invalid catalog manifest models.${vendor}: expected non-negative integer`,
			)
		}
		models[vendor] = count
	}
	return {
		format: CATALOG_FORMAT,
		sha256: raw.sha256,
		size: raw.size,
		generatedAt,
		url: raw.url.trim(),
		models,
	}
}

/**
 * Parses and validates a catalog package JSON payload at the boundary. Unknown
 * extra fields are ignored so v1 stays forward-compatible.
 */
export function parseCatalogSnapshot(raw: unknown): CatalogSnapshot {
	if (!isRecord(raw)) {
		throw new Error('Invalid catalog package: expected JSON object')
	}
	if (raw.version !== 1) {
		throw new Error(
			`Unsupported catalog package version: expected 1, got ${String(raw.version)}`,
		)
	}
	const generatedAt = assertIsoDate(raw.generatedAt, 'package.generatedAt')
	if (!Array.isArray(raw.models)) {
		throw new Error('Invalid catalog package models: expected array')
	}
	const models: CatalogModel[] = []
	for (let i = 0; i < raw.models.length; i += 1) {
		const m = raw.models[i]
		const label = `models[${i}]`
		if (!isRecord(m)) {
			throw new Error(`Invalid catalog ${label}: expected object`)
		}
		if (typeof m.id !== 'string' || m.id.length === 0) {
			throw new Error(`Invalid catalog ${label}.id: expected non-empty string`)
		}
		if (typeof m.provider !== 'string' || m.provider.length === 0) {
			throw new Error(
				`Invalid catalog ${label}.provider: expected non-empty string`,
			)
		}
		if (typeof m.name !== 'string') {
			throw new Error(`Invalid catalog ${label}.name: expected string`)
		}
		if (typeof m.description !== 'string') {
			throw new Error(`Invalid catalog ${label}.description: expected string`)
		}
		if (typeof m.task !== 'string') {
			throw new Error(`Invalid catalog ${label}.task: expected string`)
		}
		if (typeof m.quotable !== 'boolean') {
			throw new Error(`Invalid catalog ${label}.quotable: expected boolean`)
		}
		if (!Array.isArray(m.tags) || m.tags.some((t) => typeof t !== 'string')) {
			throw new Error(`Invalid catalog ${label}.tags: expected string array`)
		}
		if (!Array.isArray(m.fields)) {
			throw new Error(`Invalid catalog ${label}.fields: expected array`)
		}
		if (!Array.isArray(m.examples)) {
			throw new Error(`Invalid catalog ${label}.examples: expected array`)
		}
		const inputSchema = optionalSchemaObject(
			m.inputSchema,
			`${label}.inputSchema`,
		)
		const outputSchema = optionalSchemaObject(
			m.outputSchema,
			`${label}.outputSchema`,
		)
		models.push({
			id: m.id,
			provider: m.provider,
			name: m.name,
			description: m.description,
			task: normalizeTask(m.task),
			category: optionalString(m.category, `${label}.category`),
			takes: parseMediaArray(m.takes, `${label}.takes`),
			makes: parseMediaArray(m.makes, `${label}.makes`),
			unitPrice: optionalNonNegativeNumber(m.unitPrice, `${label}.unitPrice`),
			unit: optionalString(m.unit, `${label}.unit`),
			defaultCredits: optionalNonNegativeNumber(
				m.defaultCredits,
				`${label}.defaultCredits`,
			),
			quotable: m.quotable,
			popularityRank: optionalInt(m.popularityRank, `${label}.popularityRank`),
			releasedAt: optionalString(m.releasedAt, `${label}.releasedAt`),
			updatedAt: optionalString(m.updatedAt, `${label}.updatedAt`),
			retiresAt: optionalString(m.retiresAt, `${label}.retiresAt`),
			replacement: optionalString(m.replacement, `${label}.replacement`),
			tags: m.tags as string[],
			family: optionalString(m.family, `${label}.family`),
			kind: optionalString(m.kind, `${label}.kind`),
			license: optionalString(m.license, `${label}.license`),
			fields: m.fields.map((f, j) => parseField(f, `${label}.fields[${j}]`)),
			examples: m.examples.map((e, j) =>
				parseExample(e, `${label}.examples[${j}]`),
			),
			...(inputSchema !== null ? { inputSchema } : {}),
			...(outputSchema !== null ? { outputSchema } : {}),
		})
	}
	return {
		version: 1,
		generatedAt,
		models,
	}
}
