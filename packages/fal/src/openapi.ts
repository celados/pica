// Known exceptions to fal's `*_url` / `*_urls` file parameter convention,
// verified against public fal OpenAPI schemas. Shared between runtime file
// handling (base64 inline inputs) and CI catalog schema marking.

type FileFieldOverride = {
	/** Dot-separated field path in the endpoint's input (arrays transparent). */
	path: string
	/** `'base64'` fields receive raw base64 inline rather than an uploaded URL. */
	encoding: 'url' | 'base64'
}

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
