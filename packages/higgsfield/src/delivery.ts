import type { Delivered, OutputFile, Polled } from '@celados/pica-core/provider'

import { isRecord } from '@celados/pica-core/pointer'
import { isSafePublicHttpsUrl } from '@celados/pica-core/public-url'

// Parses Higgsfield `job_status` responses into core's `Polled` / `Delivered`.
// Only output URLs under `generation.results` are extracted as files — input
// media and voice URLs inside `generation.params` are never treated as outputs.
// Web APIs only.

const WAITING_STATUSES: ReadonlySet<string> = new Set([
	'queued',
	'pending',
	'in_queue',
	'in_progress',
	'processing',
	'running',
	'starting',
	'submitted',
])

const FAILED_STATUSES: ReadonlySet<string> = new Set([
	'failed',
	'error',
	'canceled',
	'cancelled',
	'nsfw',
	'ip_detected',
	'rejected',
	'expired',
])

const COMPLETED_STATUSES: ReadonlySet<string> = new Set([
	'completed',
	'succeeded',
	'done',
])

const URL_KEY = /(?:^|_)url$|Url$/u
const MAX_WALK_DEPTH = 8

/** Made for their web page from the result itself: kept as addresses, not delivered. */
const PREVIEW_KEYS: ReadonlySet<string> = new Set(['minUrl', 'waveformUrl'])

function extractResultsNode(
	node: unknown,
	files: OutputFile[],
	key: string,
	depth: number,
): unknown {
	if (depth > MAX_WALK_DEPTH) return node
	if (typeof node === 'string') {
		if (
			URL_KEY.test(key) &&
			!PREVIEW_KEYS.has(key) &&
			isSafePublicHttpsUrl(node)
		) {
			const index = files.length
			files.push({ url: node })
			return { $output: index }
		}
		return node
	}
	if (Array.isArray(node)) {
		return node.map((item) => extractResultsNode(item, files, key, depth + 1))
	}
	if (!isRecord(node)) return node

	if (typeof node.url === 'string' && isSafePublicHttpsUrl(node.url)) {
		const contentType =
			typeof node.content_type === 'string' && node.content_type.trim()
				? node.content_type.trim()
				: undefined
		const extraEntries = Object.entries(node).filter(
			(entry) => entry[0] !== 'url' && entry[0] !== 'content_type',
		)
		const extra =
			extraEntries.length > 0 ? Object.fromEntries(extraEntries) : undefined
		const index = files.length
		files.push({
			url: node.url,
			...(contentType ? { contentType } : {}),
			...(extra ? { extra } : {}),
		})
		return { $output: index }
	}

	// Ensure `rawUrl` is always extracted first so `assets[0]` is the primary file.
	const entries = Object.entries(node)
	entries.sort((a, b) => {
		if (a[0] === 'rawUrl') return -1
		if (b[0] === 'rawUrl') return 1
		return 0
	})

	const out: Record<string, unknown> = {}
	for (const entry of entries) {
		const childKey = entry[0]
		const childValue = entry[1]
		out[childKey] = extractResultsNode(childValue, files, childKey, depth + 1)
	}
	return out
}

function creditsOf(generation: Record<string, unknown>): number | null {
	const payment = isRecord(generation.payment) ? generation.payment : null
	if (payment && typeof payment.credits === 'number') {
		if (Number.isFinite(payment.credits) && payment.credits >= 0) {
			return payment.credits
		}
	}
	return null
}

/**
 * Extracts a `Delivered` payload from a completed Higgsfield `generation`
 * object, converting credit cost to integer nano-USD when reported.
 */
export function extractHiggsfieldDelivery(
	generation: Record<string, unknown>,
	usdPerCredit: number,
): Delivered {
	const files: OutputFile[] = []
	const data: Record<string, unknown> = {}

	for (const entry of Object.entries(generation)) {
		const key = entry[0]
		const value = entry[1]
		if (key === 'results') {
			data.results = extractResultsNode(value, files, 'results', 0)
		} else {
			data[key] = value
		}
	}

	const credits = creditsOf(generation)
	const results = isRecord(generation.results) ? generation.results : null
	const durationSec =
		results &&
		typeof results.durationSec === 'number' &&
		Number.isFinite(results.durationSec)
			? results.durationSec
			: null

	const providerUsage: Record<string, number> = {}
	if (credits !== null) providerUsage.credits = credits
	if (durationSec !== null) providerUsage.duration = durationSec

	return {
		data,
		files,
		...(Object.keys(providerUsage).length > 0 ? { providerUsage } : {}),
		...(credits !== null
			? { costNanoUsd: Math.round(credits * usdPerCredit * 1e9) }
			: {}),
	}
}

function failureMessageOf(generation: Record<string, unknown>, status: string) {
	for (const key of ['fail_reason', 'error', 'message']) {
		const candidate = generation[key]
		if (typeof candidate === 'string' && candidate.trim().length > 0) {
			return candidate.trim()
		}
	}
	return `Higgsfield job ended with status "${status}"`
}

/** Maps a `job_status` tool result value to core's `Polled` union. */
export function parseJobStatus(value: unknown, usdPerCredit: number): Polled {
	if (!isRecord(value)) {
		return {
			kind: 'no_answer',
			reason: 'job_status returned a non-object response',
		}
	}
	const generation = isRecord(value.generation) ? value.generation : value
	if (typeof generation.status !== 'string' || !generation.status.trim()) {
		return {
			kind: 'no_answer',
			reason: 'job_status response is missing generation status',
		}
	}

	const status = generation.status.trim().toLowerCase()
	if (WAITING_STATUSES.has(status)) return { kind: 'waiting' }
	if (FAILED_STATUSES.has(status)) {
		return { kind: 'failed', message: failureMessageOf(generation, status) }
	}
	if (COMPLETED_STATUSES.has(status)) {
		const delivered = extractHiggsfieldDelivery(generation, usdPerCredit)
		const hasText =
			typeof generation.text === 'string' && generation.text.trim().length > 0
		if (delivered.files.length === 0 && !hasText) {
			return {
				kind: 'no_answer',
				reason: 'completed job has no downloadable results yet',
			}
		}
		return { kind: 'done', ...delivered }
	}
	return {
		kind: 'no_answer',
		reason: `Unrecognized Higgsfield job status: ${generation.status}`,
	}
}
