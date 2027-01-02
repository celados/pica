// Higgsfield model-id and output-type guards. Web APIs only.

export type HiggsfieldOutputType = 'image' | 'video' | 'audio' | '3d'

const VALID_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u

export const HIGGSFIELD_OUTPUT_TYPES: readonly HiggsfieldOutputType[] = [
	'image',
	'video',
	'audio',
	'3d',
]

/** Whether `model` is a valid explicit Higgsfield model id (never `auto`). */
export function isValidHiggsfieldModel(model: string): boolean {
	if (model.length === 0) return false
	if (model.toLowerCase() === 'auto') return false
	return VALID_MODEL_ID.test(model)
}

export function isHiggsfieldOutputType(
	value: unknown,
): value is HiggsfieldOutputType {
	return HIGGSFIELD_OUTPUT_TYPES.some((type) => type === value)
}
