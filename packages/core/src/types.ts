/** What a model does, as input → output. `other` is the catch-all. */
export const TASKS = [
	'text-to-image',
	'image-to-image',
	'text-to-video',
	'image-to-video',
	'video-to-video',
	'audio-to-video',
	'text-to-audio',
	'text-to-speech',
	'audio-to-audio',
	'speech-to-text',
	'image-to-3d',
	'text-to-3d',
	'vision',
	'other',
] as const

export type Task = (typeof TASKS)[number]

/** Enough to choose a model, not to call it. */
export type ModelSummary = {
	/** `pica/openai/gpt-image-2.6-flare` (curated) or `fal/<endpoint>` (external). */
	id: string
	description: string
	task: Task
	status: 'active' | 'deprecated'
	tier: 'curated' | 'external'
}

/** The summary plus the schemas a caller writes its input against. */
export type Model = ModelSummary & {
	/** JSON Schema of the input. */
	inputSchema: Record<string, unknown>
	/** JSON Schema of the result; media fields are `format: media-ref`. */
	outputSchema?: Record<string, unknown>
}

/** One problem with a value, by its path. */
export type Issue = { path: string; message: string }
