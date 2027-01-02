import { extractFields } from '@celados/pica-core/catalog'
import { isRecord } from '@celados/pica-core/pointer'
import { messageOf } from '@celados/pica-core/words'

import type {
	ExtensionFileFacts,
	ExtensionPrice,
	PriceBound,
} from '../docs/extension.d.ts'
import type { ExtensionModelDef } from './shared.ts'

import { isNonNegativeFinite } from './shared.ts'

export const VALID_BOUNDS: readonly PriceBound[] = [
	'exact',
	'upper',
	'estimate',
]
const VALID_BOUND_SET: ReadonlySet<string> = new Set(VALID_BOUNDS)

/** Validates a raw return value of `model.price()`, returning an actionable error when invalid. */
export function validatePriceResult(
	raw: unknown,
): { ok: true; price: ExtensionPrice } | { ok: false; reason: string } {
	if (raw === null || raw === undefined) {
		return { ok: false, reason: `returned ${String(raw)}` }
	}
	if (!isRecord(raw)) {
		return {
			ok: false,
			reason: `returned ${typeof raw} instead of { credits, bound } or { usd, bound }`,
		}
	}
	const hasCredits = 'credits' in raw && raw.credits !== undefined
	const hasUsd = 'usd' in raw && raw.usd !== undefined
	if (hasCredits && hasUsd) {
		return {
			ok: false,
			reason:
				'returned both "credits" and "usd"; return only one unit ({ credits, bound } or { usd, bound })',
		}
	}
	if (!hasCredits && !hasUsd) {
		const keys = Object.keys(raw)
		return {
			ok: false,
			reason: `returned invalid unit (keys: ${keys.join(', ') || 'none'}). Return { credits: <non-negative number>, bound } or { usd: <non-negative number>, bound }`,
		}
	}
	if (typeof raw.bound !== 'string' || !VALID_BOUND_SET.has(raw.bound)) {
		return {
			ok: false,
			reason: `bound was ${JSON.stringify(raw.bound)}; expected 'exact' | 'upper' | 'estimate'`,
		}
	}
	const bound = raw.bound as PriceBound
	const unit = hasCredits ? 'credits' : 'usd'
	const amount = raw[unit]
	if (!isNonNegativeFinite(amount)) {
		return {
			ok: false,
			reason: `${unit} must be a non-negative finite number (got ${JSON.stringify(amount)})`,
		}
	}
	return {
		ok: true,
		price: hasCredits ? { credits: amount, bound } : { usd: amount, bound },
	}
}

export function setAtPath(
	target: Record<string, unknown>,
	path: string,
	value: unknown,
): void {
	const parts = path.split('.')
	let cursor: Record<string, unknown> = target
	for (let i = 0; i < parts.length - 1; i += 1) {
		const rawSeg = parts[i]!
		const isArray = rawSeg.endsWith('[]')
		const key = isArray ? rawSeg.slice(0, -2) : rawSeg
		if (isArray) {
			const existing = Array.isArray(cursor[key]) ? cursor[key] : [{}]
			if (!isRecord(existing[0])) existing[0] = {}
			cursor[key] = existing
			cursor = existing[0] as Record<string, unknown>
		} else {
			if (!isRecord(cursor[key])) cursor[key] = {}
			cursor = cursor[key] as Record<string, unknown>
		}
	}
	const last = parts[parts.length - 1]!
	if (last.endsWith('[]')) cursor[last.slice(0, -2)] = [value]
	else cursor[last] = value
}

function syntheticFileInputsForModel(
	model: ExtensionModelDef,
	baseInput: Record<string, unknown>,
): {
	input: Record<string, unknown>
	files: Record<string, ExtensionFileFacts>
} {
	const fileFields = extractFields(model.input, 'params').filter(
		(f) => f.isFile,
	)
	const cloned = structuredClone(baseInput)
	const files: Record<string, ExtensionFileFacts> = {}
	for (let i = 0; i < fileFields.length; i += 1) {
		const field = fileFields[i]!
		const sha256 = String(i + 1).padStart(64, 'a')
		setAtPath(cloned, field.path, { $file: sha256 })
		files[sha256] = {
			sha256,
			mediaType: field.path.toLowerCase().includes('video')
				? 'video/mp4'
				: field.path.toLowerCase().includes('audio')
					? 'audio/mpeg'
					: 'image/png',
			bytes: 16_384,
			width: 1024,
			height: 1024,
			durationSec: 5,
		}
	}
	return { input: cloned, files }
}

/**
 * Evaluates `model.price()` on `input`. When the model declares file inputs and
 * `price()` throws or returns null only because `files` is empty, retries once
 * with synthetic `FileFacts` so `quotable` stays `1` while default USD stays null.
 */
export function evalModelPriceWithFileFallback(
	model: ExtensionModelDef,
	input: Record<string, unknown>,
):
	| { kind: 'ok'; price: ExtensionPrice }
	| { kind: 'needs_file'; price: ExtensionPrice }
	| { kind: 'unpriced'; reason: string }
	| { kind: 'none' } {
	if (!model.price) return { kind: 'none' }
	const hasFiles = extractFields(model.input, 'params').some((f) => f.isFile)
	const retryWithFiles = () => {
		if (!hasFiles) return null
		try {
			const checked = validatePriceResult(
				model.price!(syntheticFileInputsForModel(model, input)),
			)
			return checked.ok
				? { kind: 'needs_file' as const, price: checked.price }
				: null
		} catch {
			return null
		}
	}
	try {
		const raw = model.price({ input, files: {} })
		const checked = validatePriceResult(raw)
		if (checked.ok) return { kind: 'ok', price: checked.price }
		if (raw === null || raw === undefined) {
			const fallback = retryWithFiles()
			if (fallback) return fallback
		}
		return { kind: 'unpriced', reason: checked.reason }
	} catch (error) {
		const fallback = retryWithFiles()
		if (fallback) return fallback
		return { kind: 'unpriced', reason: `threw: ${messageOf(error)}` }
	}
}
