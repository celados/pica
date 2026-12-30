import { isRecord } from '@celados/pica-core/pointer'

const OUTPUT_MARK = Symbol('pica.extension.output')

type OutputMark = {
	readonly [OUTPUT_MARK]: true
	readonly url: string
	readonly contentType?: string
	readonly extra?: Record<string, unknown>
}

/**
 * Marks a file URL inside an extension's `poll()` result `data` so the base
 * downloads, probes and stores it as a `File`.
 */
export function output(
	url: string,
	options?: { contentType?: string; extra?: Record<string, unknown> },
): OutputMark {
	if (typeof url !== 'string' || url.trim().length === 0) {
		throw new Error('output(url) requires a non-empty URL string.')
	}
	let parsed: URL
	try {
		parsed = new URL(url)
	} catch {
		throw new Error(`output(url) requires a valid http(s) URL (got "${url}").`)
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(
			`output(url) requires an http(s) URL (got "${parsed.protocol}").`,
		)
	}
	if (
		options?.contentType !== undefined &&
		typeof options.contentType !== 'string'
	) {
		throw new Error('output(url, { contentType }) requires a string.')
	}
	if (options?.extra !== undefined && !isRecord(options.extra)) {
		throw new Error('output(url, { extra }) requires a plain object.')
	}
	return {
		[OUTPUT_MARK]: true,
		url,
		...(options?.contentType ? { contentType: options.contentType } : {}),
		...(options?.extra ? { extra: options.extra } : {}),
	}
}

export function isOutputMark(value: unknown): value is OutputMark {
	return (
		typeof value === 'object' &&
		value !== null &&
		OUTPUT_MARK in value &&
		(value as Record<PropertyKey, unknown>)[OUTPUT_MARK] === true
	)
}
