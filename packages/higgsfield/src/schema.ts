import type { Model, Task } from '@celados/pica-core/types'

import { isRecord } from '@celados/pica-core/pointer'
import { TASKS } from '@celados/pica-core/types'

// Translates Higgsfield's `models_explore` metadata into core's `Model`
// (native JSON Schema with `format: 'file'` markers and refused account/session
// fields) plus the normalized `job_status` response schema per output type.
// Web APIs only.

export type HiggsfieldOutputType = 'image' | 'video' | 'audio' | '3d'

export type DescribedHiggsfieldModel = {
	model: Model
	outputType: HiggsfieldOutputType
	supportsUnlim: boolean
}

const VALID_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const TASK_SET: ReadonlySet<string> = new Set(TASKS)

const OUTPUT_TYPES: ReadonlySet<string> = new Set([
	'image',
	'video',
	'audio',
	'3d',
])

const IMAGE_USE_CASES = [
	'edit',
	'ugc',
	'ads_social',
	'info_ui',
	'product',
	'characters',
	'illustration',
	'portrait_fashion',
	'people_lifestyle',
	'film_story',
	'places',
	'nature_animals',
	'other',
] as const

const VIDEO_USE_CASES = ['ugc'] as const

const THREE_D_USE_CASES = [
	'text',
	'fast',
	'image',
	'high_poly',
	'low_poly',
	'multiview',
	'retexture',
	'remesh',
	'rigging',
	'segmentation',
] as const

/**
 * URL parameters in Higgsfield's catalog that carry media/model files (rather
 * than webpage URLs like `brand_url` or `product_url`).
 */
const MEDIA_URL_PARAM_NAMES: ReadonlySet<string> = new Set([
	'texture_image_url',
	'image_style_url',
	'model_url',
	'multiview_image_urls',
])

const MEDIA_URL_SUFFIX = /(?:^|_)(?:image|video|audio|model)_(?:url|urls)$/iu

const COUNT_ERROR =
	'must be 1; use generate(model, params, { take }) for multiple draws'

/** Account, billing, routing and session fields that callers must not set in params. */
const REFUSED_FIELD_MESSAGES: Readonly<Record<string, string>> = {
	model:
		'is passed as the first argument to generate("hf:<model>", params), not inside params',
	folder_id:
		'is a Higgsfield workspace/session destination and cannot be set in model params',
	workspace_id:
		'is an account/workspace setting and cannot be set in model params',
	run_id: 'is managed by Pica and cannot be set in model params',
	preset_session_id:
		'is a Higgsfield session field and cannot be set in model params',
	drama_ads_id:
		'is a Higgsfield session field and cannot be set in model params',
	use_unlim: 'is a payment/account option and cannot be set in model params',
	use_free_gens:
		'is a payment/account option and cannot be set in model params',
	use_credits: 'is a payment/account option and cannot be set in model params',
	continue_usage_limit:
		'is a payment/account option and cannot be set in model params',
	use_free_upscale:
		'is a payment/account option and cannot be set in model params',
}

/** Whether `model` is a valid explicit Higgsfield model id (never `auto`). */
export function isValidHiggsfieldModel(model: string): boolean {
	if (model.length === 0) return false
	if (model.toLowerCase() === 'auto') return false
	return VALID_MODEL_ID.test(model)
}

export function isHiggsfieldOutputType(
	value: unknown,
): value is HiggsfieldOutputType {
	return typeof value === 'string' && OUTPUT_TYPES.has(value)
}

type CatalogParam = {
	name: string
	required?: unknown
	type?: unknown
	description?: unknown
	options?: unknown
	default?: unknown
	nullable?: unknown
	min?: unknown
	max?: unknown
}

type CatalogMedia = {
	name?: unknown
	type?: unknown
	roles?: unknown
	description?: unknown
	max?: unknown
	required?: unknown
}

function isMediaUrlParam(name: string): boolean {
	return MEDIA_URL_PARAM_NAMES.has(name) || MEDIA_URL_SUFFIX.test(name)
}

function paramSchemaOf(param: CatalogParam): Record<string, unknown> {
	const description =
		typeof param.description === 'string' && param.description.trim().length > 0
			? param.description.trim()
			: undefined
	const options =
		Array.isArray(param.options) && param.options.length > 0
			? param.options
			: undefined
	const min = typeof param.min === 'number' ? param.min : undefined
	const max = typeof param.max === 'number' ? param.max : undefined
	const isWhole =
		description !== undefined && /\bwhole number\b/iu.test(description)

	let base: Record<string, unknown>
	switch (param.type) {
		case 'string':
			base = {
				type: 'string',
				...(isMediaUrlParam(param.name) && !options ? { format: 'file' } : {}),
				...(options ? { enum: options } : {}),
			}
			break
		case 'number':
			base = {
				type: isWhole ? 'integer' : 'number',
				...(options ? { enum: options } : {}),
				...(min !== undefined ? { minimum: min } : {}),
				...(max !== undefined ? { maximum: max } : {}),
			}
			break
		case 'bool':
		case 'boolean':
			base = { type: 'boolean' }
			break
		case 'string_array':
			base = {
				type: 'array',
				items: isMediaUrlParam(param.name)
					? { type: 'string', format: 'file' }
					: { type: 'string' },
				...(max !== undefined ? { maxItems: max } : {}),
			}
			break
		case 'object':
			base = { type: 'object', additionalProperties: true }
			break
		case 'object_array':
			base = {
				type: 'array',
				items: { type: 'object', additionalProperties: true },
				...(max !== undefined ? { maxItems: max } : {}),
			}
			break
		default:
			base = options ? { enum: options } : {}
			break
	}

	const node: Record<string, unknown> =
		param.nullable === true ? { anyOf: [base, { type: 'null' }] } : base

	if (description) node.description = description
	if (param.default !== undefined && param.default !== null)
		node.default = param.default
	return node
}

function mediasSchemaOf(
	medias: readonly CatalogMedia[],
): { schema: Record<string, unknown>; required: boolean } | null {
	const entries = medias.filter(
		(entry) => entry.name === undefined || entry.name === 'medias',
	)
	if (entries.length === 0) return null

	const roles: string[] = []
	const descriptions: string[] = []
	let required = false
	let maxItems: number | undefined

	for (const entry of entries) {
		if (entry.required === true) required = true
		if (typeof entry.max === 'number' && Number.isInteger(entry.max)) {
			maxItems =
				maxItems === undefined ? entry.max : Math.max(maxItems, entry.max)
		}
		if (Array.isArray(entry.roles)) {
			for (const role of entry.roles) {
				if (typeof role === 'string' && !roles.includes(role)) roles.push(role)
			}
		}
		if (
			typeof entry.description === 'string' &&
			entry.description.trim().length > 0
		) {
			descriptions.push(entry.description.trim())
		}
	}

	const schema: Record<string, unknown> = {
		type: 'array',
		...(required ? { minItems: 1 } : {}),
		...(maxItems !== undefined ? { maxItems } : {}),
		...(descriptions.length > 0 ? { description: descriptions.join(' ') } : {}),
		items: {
			type: 'object',
			required: ['value', 'role'],
			additionalProperties: false,
			properties: {
				value: {
					type: 'string',
					format: 'file',
					description:
						'Reference media File (uploaded before submit) or existing Higgsfield media/job ID.',
				},
				role:
					roles.length > 0
						? {
								type: 'string',
								enum: roles,
								description: 'Media role for this model.',
							}
						: {
								type: 'string',
								description: 'Media role for this model.',
							},
			},
		},
	}
	return { schema, required }
}

function taskOf(
	outputType: HiggsfieldOutputType,
	tags: readonly unknown[],
	hasRequiredMedia: boolean,
): Task {
	for (const tag of tags) {
		if (typeof tag === 'string' && TASK_SET.has(tag)) return tag as Task
	}
	switch (outputType) {
		case 'image':
			return hasRequiredMedia ? 'image-to-image' : 'text-to-image'
		case 'video':
			return hasRequiredMedia ? 'image-to-video' : 'text-to-video'
		case 'audio':
			return 'text-to-audio'
		case '3d':
			return hasRequiredMedia ? 'image-to-3d' : 'text-to-3d'
		default: {
			const _exhaustive: never = outputType
			return _exhaustive
		}
	}
}

/**
 * Normalized `job_status` response schema per output type, grounded in real
 * Higgsfield `job_status` responses (unwrapped from `{ generation }`).
 */
function outputSchemaFor(
	outputType: HiggsfieldOutputType,
): Record<string, unknown> {
	const resultsProperties: Record<string, Record<string, unknown>> = {
		rawUrl: {
			type: 'string',
			format: 'file',
			description:
				outputType === 'image'
					? 'Full-resolution generated image.'
					: outputType === 'video'
						? 'Generated video file.'
						: outputType === 'audio'
							? 'Generated audio file.'
							: 'Generated 3D asset (e.g. GLB mesh).',
		},
	}
	if (outputType === 'audio') {
		resultsProperties.waveformUrl = {
			anyOf: [{ type: 'string' }, { type: 'null' }],
			description: 'Address of the waveform peaks (JSON), not downloaded.',
		}
		resultsProperties.durationSec = {
			anyOf: [{ type: 'number' }, { type: 'null' }],
			description: 'Audio duration in seconds.',
		}
	} else {
		resultsProperties.minUrl = {
			anyOf: [{ type: 'string' }, { type: 'null' }],
			description: 'Address of a small preview, not downloaded.',
		}
	}

	return {
		type: 'object',
		required: ['id', 'type', 'model', 'results', 'createdAt'],
		properties: {
			id: { type: 'string', description: 'Higgsfield generation job UUID.' },
			short_id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
			file_name: { anyOf: [{ type: 'string' }, { type: 'null' }] },
			type: { const: outputType },
			model: { type: 'string' },
			results: {
				type: 'object',
				required: ['rawUrl'],
				properties: resultsProperties,
			},
			createdAt: {
				type: 'number',
				description: 'Creation timestamp in UNIX seconds.',
			},
			liked: { type: 'boolean' },
			payment: {
				anyOf: [
					{
						type: 'object',
						properties: {
							source: { type: 'string' },
							credits: { anyOf: [{ type: 'number' }, { type: 'null' }] },
						},
					},
					{ type: 'null' },
				],
			},
			params: { type: 'object', additionalProperties: true },
		},
	}
}

/**
 * Parses a `models_explore({ action: 'get', model_id })` payload into a
 * core `Model` + output type. Returns `null` when the payload is unusable or
 * refers to `auto`.
 */
export function parseHiggsfieldModel(
	requestedModel: string,
	raw: unknown,
): DescribedHiggsfieldModel | null {
	if (!isValidHiggsfieldModel(requestedModel)) return null
	if (!isRecord(raw)) return null
	if (!isHiggsfieldOutputType(raw.output_type)) return null

	const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : null
	if (!id || id.toLowerCase() === 'auto') return null

	const outputType = raw.output_type
	const properties: Record<string, Record<string, unknown>> = {}
	const required: string[] = []

	// Prompt is a wrapper-level field on every generate_* tool (required on audio).
	properties.prompt = {
		type: 'string',
		description: 'Text prompt describing what to generate.',
	}
	if (outputType === 'audio') required.push('prompt')

	// Aspect ratios when published by the model.
	const aspectRatios = Array.isArray(raw.aspect_ratios)
		? raw.aspect_ratios.filter(
				(item): item is string => typeof item === 'string' && item.length > 0,
			)
		: []
	if (aspectRatios.length > 0) {
		properties.aspect_ratio = {
			type: 'string',
			enum: aspectRatios,
			description: 'Output aspect ratio.',
		}
	}

	// Reference medias with model-specific roles.
	const rawMedias = Array.isArray(raw.medias) ? raw.medias.filter(isRecord) : []
	const parsedMedias = mediasSchemaOf(rawMedias)
	if (parsedMedias) {
		properties.medias = parsedMedias.schema
		if (parsedMedias.required) required.push('medias')
	}

	// Non-`medias` entries in `raw.medias` (e.g. `avatars` on marketing_studio_video).
	for (const entry of rawMedias) {
		if (typeof entry.name === 'string' && entry.name !== 'medias') {
			if (!Object.hasOwn(properties, entry.name)) {
				properties[entry.name] = {
					type: 'array',
					items: { type: 'object', additionalProperties: true },
					...(typeof entry.description === 'string'
						? { description: entry.description }
						: {}),
				}
			}
		}
	}

	// Model-specific parameters from `models_explore`.
	const rawParams = Array.isArray(raw.parameters)
		? raw.parameters.filter(isRecord)
		: []
	let hasBatchSize = false
	for (const entry of rawParams) {
		if (typeof entry.name !== 'string' || entry.name.length === 0) continue
		const name = entry.name
		if (name === 'batch_size') {
			hasBatchSize = true
			continue
		}
		if (name === 'count' || Object.hasOwn(REFUSED_FIELD_MESSAGES, name)) {
			continue
		}
		properties[name] = paramSchemaOf(entry as CatalogParam)
		if (entry.required === 'required' && !required.includes(name)) {
			required.push(name)
		}
	}

	// Model-level durations / duration_range when not already in `parameters`.
	const durations = Array.isArray(raw.durations)
		? raw.durations.filter(
				(item): item is number =>
					typeof item === 'number' && Number.isFinite(item),
			)
		: []
	const durationRange = isRecord(raw.duration_range) ? raw.duration_range : null
	if (!Object.hasOwn(properties, 'duration')) {
		if (durations.length > 0) {
			properties.duration = {
				type: 'number',
				enum: durations,
				description: 'Duration in seconds.',
			}
		} else if (
			durationRange &&
			(typeof durationRange.min === 'number' ||
				typeof durationRange.max === 'number')
		) {
			properties.duration = {
				type: 'number',
				...(typeof durationRange.min === 'number'
					? { minimum: durationRange.min }
					: {}),
				...(typeof durationRange.max === 'number'
					? { maximum: durationRange.max }
					: {}),
				description: 'Duration in seconds.',
			}
		}
	}

	// Wrapper-level `use_case` when supported by the output type.
	if (!Object.hasOwn(properties, 'use_case')) {
		if (outputType === 'image') {
			properties.use_case = {
				type: 'string',
				enum: [...IMAGE_USE_CASES],
				description: 'Optional image category hint.',
			}
		} else if (outputType === 'video') {
			properties.use_case = {
				type: 'string',
				enum: [...VIDEO_USE_CASES],
				description: 'Optional video category hint.',
			}
		} else if (outputType === '3d') {
			properties.use_case = {
				type: 'string',
				enum: [...THREE_D_USE_CASES],
				description: 'Optional 3D operation hint.',
			}
		}
	}

	// Single-draw enforcement: allow 1, refuse > 1 with a clear `take` message.
	properties.count = {
		const: 1,
		description:
			'Single draw only; use generate(model, params, { take }) for multiple draws.',
		errorMessage: COUNT_ERROR,
	}
	properties.batch_size = hasBatchSize
		? {
				const: 1,
				description:
					'Single draw only; use generate(model, params, { take }) for multiple draws.',
				errorMessage: COUNT_ERROR,
			}
		: {
				not: {},
				errorMessage: `is not supported on this model; use generate(model, params, { take }) for multiple draws`,
			}

	// Account, billing, routing and session fields refused through the schema.
	for (const entry of Object.entries(REFUSED_FIELD_MESSAGES)) {
		const field = entry[0]
		const message = entry[1]
		properties[field] = { not: {}, errorMessage: message }
	}

	const inputSchema: Record<string, unknown> = {
		type: 'object',
		...(required.length > 0 ? { required } : {}),
		properties,
		additionalProperties: false,
	}

	const description =
		typeof raw.description === 'string' && raw.description.trim().length > 0
			? raw.description.trim()
			: typeof raw.name === 'string' && raw.name.trim().length > 0
				? raw.name.trim()
				: id

	const tags = Array.isArray(raw.tags) ? raw.tags : []

	return {
		model: {
			id: `hf:${id}`,
			description,
			task: taskOf(outputType, tags, parsedMedias?.required === true),
			status: 'active',
			inputSchema,
			outputSchema: outputSchemaFor(outputType),
		},
		outputType,
		supportsUnlim: raw.supports_unlim === true,
	}
}
