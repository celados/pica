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

const TASK_SET: ReadonlySet<string> = new Set(TASKS)

/** Maps a provider task/category string into pica's `TASKS` union, with `'other'` fallback. */
export const normalizeTask = (category: unknown): Task =>
	typeof category === 'string' && TASK_SET.has(category)
		? (category as Task)
		: 'other'

/** Enough to choose a model, not to call it. */
export type ModelSummary = {
	/** `fal:<endpoint>` or `pica:<id>`. */
	id: string
	description: string
	task: Task
	status: 'active' | 'deprecated'
	tier: 'curated' | 'external'
}

/** The summary plus the schemas a caller writes its input against. */
export type Model = ModelSummary & {
	/** Native JSON Schema of the input; file fields are `format: file`. */
	inputSchema: Record<string, unknown>
	/** Native JSON Schema of the result; file fields are `format: file`. */
	outputSchema?: Record<string, unknown>
}

/** One problem with a value, by its path. */
export type Issue = { path: string; message: string }
