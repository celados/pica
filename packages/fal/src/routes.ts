import {
	GEMINI_OMNI_DEFAULT_SECONDS,
	parseExternalEndpoint,
	resolveGeminiOmniTask,
	resolveHappyWanTask,
	resolveNanoBananaMode,
	resolveSeedanceMode,
	resolveSeedanceTask,
	SEEDANCE_DEFAULT_SECONDS,
	resolveSeedreamMode,
	seedanceInputVideos,
	SEEDREAM_LAYERIZE_DEFAULT_MAX_IMAGES,
} from '@celados/pica-core/catalog'

import { foldFalFiles, urlOfFile } from './client.ts'

// Where each curated model runs: the provider endpoint and how our input maps
// onto it. Internal only: callers see model ids, never routes.
// A model has one route until a second one's `map` is verified; fallback is
// added per model then. A model's result differs from another's only here:
// `mapOutput` turns the provider's payload into the model's `outputSchema`
// document, and the
// checks, ingest and contract after it are the same for every model.

type Route = {
	provider: 'fal'
	/** The endpoint for this input: generating, editing, and layerize are one model. */
	endpoint: (input: Record<string, unknown>) => string
	/** Our input, its media already resolved to URLs, as the provider takes it. */
	map: (input: Record<string, unknown>) => Record<string, unknown>
	/**
	 * The provider's usage facts in its result (`num_tokens`, `duration`), for
	 * the catalog's `measure`. Absent: the result reports none.
	 */
	extract?: (payload: unknown) => Record<string, number> | undefined
	/**
	 * The provider's payload as the model's result draft: media as the
	 * provider's https URLs, checked against `outputSchemaOf(entry, input)`
	 * before anything is stored. It maps, never repairs: a payload it cannot
	 * place yields a draft the schema refuses (`provider_output_invalid`).
	 */
	mapOutput: (payload: unknown, input: Record<string, unknown>) => unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value)

/** `{ images: [fal file, …] }` → `{ images: [url, …] }`. */
const imagesOutput = (payload: unknown) => {
	const images = isRecord(payload) ? payload.images : undefined
	return { images: Array.isArray(images) ? images.map(urlOfFile) : images }
}

/** Only the box fields the schema names; anything else is left for the check to refuse. */
const boxOf = (raw: unknown) =>
	isRecord(raw) ? { absolute: raw.absolute, normalized: raw.normalized } : raw

/** fal leaves a false or absent style flag out: absent means off. */
const styleOf = (raw: unknown) =>
	isRecord(raw)
		? {
				similar_font_family: raw.similar_font_family ?? 'unknown',
				foreground_color: raw.foreground_color ?? null,
				bold: raw.bold ?? false,
				italic: raw.italic ?? false,
				underline: raw.underline ?? false,
				strikethrough: raw.strikethrough ?? false,
				shadow: raw.shadow ?? false,
				translucent: raw.translucent ?? false,
			}
		: raw

const textRecognitionOf = (raw: unknown) => {
	if (raw === undefined || raw === null) return null
	if (!isRecord(raw) || !Array.isArray(raw.lines)) return raw
	return {
		text: raw.text,
		lines: raw.lines.map((line) =>
			isRecord(line)
				? {
						bounding_box: boxOf(line.bounding_box),
						runs: Array.isArray(line.runs)
							? line.runs.map((run) =>
									isRecord(run)
										? { text: run.text, style: styleOf(run.style) }
										: run,
								)
							: line.runs,
					}
				: line,
		),
	}
}

const zIndexOf = (layer: unknown) =>
	isRecord(layer) && typeof layer.z_index === 'number'
		? layer.z_index
		: Number.POSITIVE_INFINITY

/**
 * Seedream layerize's `layers[]` (`{ image, z_index, bounding_box, name,
 * description, text_recognition }`, the base at z_index 0) as `{ base,
 * layers }`: the one base's image, then every other layer in z-order. No
 * base, or more than one, leaves `base` a list the schema refuses.
 */
function layerizeOutput(payload: unknown) {
	const raw = isRecord(payload) ? payload.layers : undefined
	if (!Array.isArray(raw)) return { layers: raw }
	const bases = raw.filter((layer) => zIndexOf(layer) === 0)
	const above = raw
		.filter((layer) => zIndexOf(layer) !== 0)
		.sort((a, b) => zIndexOf(a) - zIndexOf(b))
	return {
		base:
			bases.length === 1 && isRecord(bases[0])
				? urlOfFile(bases[0].image)
				: bases,
		layers: above.map((layer) =>
			isRecord(layer)
				? {
						image: urlOfFile(layer.image),
						zIndex: layer.z_index,
						boundingBox: boxOf(layer.bounding_box),
						name: layer.name ?? null,
						description: layer.description ?? null,
						textRecognition: textRecognitionOf(layer.text_recognition),
					}
				: layer,
		),
	}
}

/** GPT Image 2.6 on fal: `images` turns text-to-image into edit. */
const gptImage = (tier: 'flare' | 'sunburst'): Route => ({
	provider: 'fal',
	endpoint: (input) =>
		`openai/gpt-image-2.6/${tier}/${input.images === undefined ? 'text-to-image' : 'edit'}`,
	map: ({ images, mask, ...rest }) => ({
		...rest,
		...(images === undefined ? {} : { image_urls: images }),
		...(mask === undefined ? {} : { mask_url: mask }),
		// Results go through the queue, never inline data URIs.
		sync_mode: false,
	}),
	mapOutput: imagesOutput,
})

/**
 * ByteDance Seedream 5.5 on fal: one model covering generate, edit, and layerize.
 * `max_images` is sent explicitly for layerize so fal's default (30) never
 * outruns pica's narrowed default reservation (8).
 */
const seedream55: Route = {
	provider: 'fal',
	endpoint: (input) => {
		const mode = resolveSeedreamMode(input)
		if (mode === 'layerize') return 'bytedance/seedream/v5.5/layerize'
		if (mode === 'edit') return 'bytedance/seedream/v5.5/edit'
		return 'bytedance/seedream/v5.5/text-to-image'
	},
	map: (input) => {
		const mode = resolveSeedreamMode(input)
		const { mode: _mode, images, ...rest } = input
		if (mode === 'layerize') {
			const list = Array.isArray(images) ? images : []
			return {
				...rest,
				image_url: list[0],
				max_images:
					typeof input.max_images === 'number'
						? input.max_images
						: SEEDREAM_LAYERIZE_DEFAULT_MAX_IMAGES,
				sync_mode: false,
				enable_safety_checker: true,
			}
		}
		if (mode === 'edit') {
			return {
				...rest,
				image_urls: images,
				sync_mode: false,
				enable_safety_checker: true,
			}
		}
		return {
			...rest,
			sync_mode: false,
			enable_safety_checker: true,
		}
	},
	mapOutput: (payload, input) =>
		resolveSeedreamMode(input) === 'layerize'
			? layerizeOutput(payload)
			: imagesOutput(payload),
}

/**
 * Gemini 3.8 Flash (Lite) TTS on fal: one endpoint per tier, our input as
 * fal's; the result's WAV `audio` file as its URL.
 */
const geminiTts = (tier: 'flash' | 'flash-lite'): Route => ({
	provider: 'fal',
	endpoint: () => `google/gemini-3.8-${tier}-tts`,
	map: (input) => input,
	mapOutput: (payload) => ({
		audio: urlOfFile(isRecord(payload) ? payload.audio : undefined),
	}),
})

/** Our HappyWan media fields → fal's; the rest (prompt, resolution, …) pass as they are. */
const HAPPY_WAN_FIELDS: Record<string, string> = {
	video: 'video_url',
	first_frame: 'start_image_url',
	last_frame: 'end_image_url',
	images: 'reference_image_urls',
	videos: 'reference_video_urls',
	audios: 'reference_audio_urls',
}

/** Alibaba HappyWan on fal: one model over five endpoints, by `resolveHappyWanTask`. */
const happyWan: Route = {
	provider: 'fal',
	endpoint: (input) => `alibaba/happy-wan/${resolveHappyWanTask(input)}`,
	map: (input) => ({
		...Object.fromEntries(
			Object.entries(input)
				.filter(([key]) => key !== 'mode')
				.map(([key, value]) => [HAPPY_WAN_FIELDS[key] ?? key, value]),
		),
		enable_safety_checker: true,
	}),
	// fal bills the requested seconds; `duration` is what it delivered, for a
	// length the model chose.
	extract: (payload) =>
		isRecord(payload) && typeof payload.duration === 'number'
			? { duration: payload.duration }
			: undefined,
	mapOutput: (payload) => ({
		video: isRecord(payload) ? urlOfFile(payload.video) : undefined,
	}),
}

/** fal's `task` on reference-to-video for each of our modes. */
const SEEDANCE_TASKS = {
	generate: 'reference',
	extend: 'extension',
	edit: 'editing',
} as const satisfies Record<ReturnType<typeof resolveSeedanceMode>, string>

/**
 * ByteDance Seedance 2.5 on fal: one model per tier (`us`, the US-hosted
 * standard tier, or `flash`) over three endpoints, by `resolveSeedanceTask`.
 * fal takes `duration` as a string (`'auto'` when the model picks) and coerces
 * an edit's duration itself, so an edit sends none.
 */
const seedance = (tier: 'us' | 'flash'): Route => ({
	provider: 'fal',
	endpoint: (input) =>
		`bytedance/seedance-2.5/${tier}/${resolveSeedanceTask(input)}`,
	map: (input) => {
		const task = resolveSeedanceTask(input)
		const mode = resolveSeedanceMode(input)
		const videos = seedanceInputVideos(input)
		return {
			...(input.prompt === undefined ? {} : { prompt: input.prompt }),
			...(task === 'image-to-video'
				? {
						image_url: input.first_frame,
						...(input.last_frame === undefined
							? {}
							: { end_image_url: input.last_frame }),
					}
				: {}),
			...(task === 'reference-to-video'
				? {
						task: SEEDANCE_TASKS[mode],
						...(input.images === undefined ? {} : { image_urls: input.images }),
						...(videos.length === 0 ? {} : { video_urls: videos }),
						...(input.audios === undefined ? {} : { audio_urls: input.audios }),
					}
				: {}),
			...(input.resolution === undefined
				? {}
				: { resolution: input.resolution }),
			...(input.aspect_ratio === undefined
				? {}
				: { aspect_ratio: input.aspect_ratio }),
			...(mode === 'edit'
				? {}
				: {
						duration:
							input.duration === null
								? 'auto'
								: String(input.duration ?? SEEDANCE_DEFAULT_SECONDS),
					}),
			...(input.audio === undefined ? {} : { generate_audio: input.audio }),
		}
	},
	mapOutput: (payload) => ({
		video: isRecord(payload) ? urlOfFile(payload.video) : undefined,
	}),
})

/**
 * Google Gemini Omni Flash 1.2 on fal: one model over three endpoints, by
 * `resolveGeminiOmniTask`. `duration` is always sent, so pica's default and
 * reservation never depend on fal's.
 */
const geminiOmniFlash: Route = {
	provider: 'fal',
	endpoint: (input) =>
		`google/gemini-omni-flash/v1.2/${resolveGeminiOmniTask(input)}`,
	map: (input) => {
		const task = resolveGeminiOmniTask(input)
		return {
			prompt: input.prompt,
			...(task === 'image-to-video'
				? {
						image_url: input.first_frame,
						...(input.last_frame === undefined
							? {}
							: { end_image_url: input.last_frame }),
					}
				: {}),
			...(input.images === undefined ? {} : { image_urls: input.images }),
			...(input.videos === undefined
				? {}
				: { reference_video_urls: input.videos }),
			...(input.resolution === undefined
				? {}
				: { resolution: input.resolution }),
			...(input.aspect_ratio === undefined
				? {}
				: { aspect_ratio: input.aspect_ratio }),
			duration: input.duration ?? GEMINI_OMNI_DEFAULT_SECONDS,
		}
	},
	mapOutput: (payload) => ({
		video: isRecord(payload) ? urlOfFile(payload.video) : undefined,
	}),
}

/**
 * Google Nano Banana 2.1 on fal: text-to-image at the bare endpoint, `images`
 * makes it an edit. `limit_generations` is sent (fal's default) so a change of
 * default never delivers more images than were metered; the result's
 * `description` (empty under that limit) is dropped.
 */
const nanoBanana: Route = {
	provider: 'fal',
	endpoint: (input) =>
		resolveNanoBananaMode(input) === 'edit'
			? 'google/nano-banana-2.1/edit'
			: 'google/nano-banana-2.1',
	map: (input) => {
		const { images, ...rest } = input
		return {
			...rest,
			...(images === undefined ? {} : { image_urls: images }),
			limit_generations: true,
			sync_mode: false,
		}
	},
	mapOutput: imagesOutput,
}

const ROUTES: Record<string, Route> = {
	'pica/openai/gpt-image-2.6-flare': gptImage('flare'),
	'pica/openai/gpt-image-2.6-sunburst': gptImage('sunburst'),
	'pica/bytedance/seedream-5.5': seedream55,
	'pica/google/gemini-3.8-flash-tts': geminiTts('flash'),
	'pica/google/gemini-3.8-flash-lite-tts': geminiTts('flash-lite'),
	'pica/alibaba/happy-wan': happyWan,
	'pica/bytedance/seedance-2.5': seedance('us'),
	'pica/bytedance/seedance-2.5-flash': seedance('flash'),
	'pica/google/gemini-omni-flash-1.2': geminiOmniFlash,
	'pica/google/nano-banana-2.1': nanoBanana,
}

export const routeOf = (model: string): Route | undefined => {
	const curated = ROUTES[model]
	if (curated) return curated
	const endpoint = parseExternalEndpoint(model)
	if (!endpoint) return undefined
	return {
		provider: 'fal',
		endpoint: () => endpoint,
		// Defense in depth: never forward `sync_mode: true` (inline data URIs).
		map: (input) =>
			input.sync_mode === true ? { ...input, sync_mode: false } : input,
		mapOutput: (payload) => foldFalFiles(payload).draft,
	}
}
