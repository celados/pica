import { canonical } from '@celados/pica-core/canonical'
import { isRecord } from '@celados/pica-core/pointer'
import { createHash } from 'node:crypto'

import { isRecordedFile } from './provenance.ts'

export type EndReason = 'done' | 'error' | 'budget' | 'interrupted'

export type StoppedAt = {
	step: number
	model: string
	jobId: string | null
	field: string
	statement: number | null
	line: number | null
}

export type RunNodeOutcome =
	| { state: 'done'; result: unknown }
	| { state: 'failed'; kind: string; message: string }
	| { state: 'pending'; attemptState: string | null }

export type FingerprintNode = {
	seq: number
	statement: number | null
	model: string
	take: number
	params: unknown
	planKind: 'hit' | 'running' | 'known' | 'estimated' | 'failed' | null
	quoteNanoUsd: number | null
	quoteBound: 'exact' | 'upper' | 'estimate' | null
	unpricedReason: string | null
	dependsOnUpstream: boolean
	/** Present for `run` traces: the ledger attempt's outcome (by `attempt_id`). */
	outcome: RunNodeOutcome | null
}

export type FingerprintInput = {
	command: 'plan' | 'run'
	codeSha256: string
	endReason: EndReason | null
	endCode: string | null
	stoppedAt: StoppedAt | null
	nodes: readonly FingerprintNode[]
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * Computes the content fingerprint of a trace (live-review §3 "内容相同"):
 * command, script hash, each step's model/take/params (files by content hash
 * and canonical upstream step), quote, where it stopped, and (for `run`) each
 * step's result.
 *
 * Invariant to timestamps, pids, generated ids (`board_id`, `trace_id`,
 * `run_id`, `attempt_id`, `seq`), and parallel finishing order that changes
 * no input. Sensitive to any finishing order that changes a downstream input.
 */
export function traceFingerprint(input: FingerprintInput): string {
	const bySeq = new Map<number, FingerprintNode>()
	for (const node of input.nodes) bySeq.set(node.seq, node)

	const memo = new Map<number, string>()
	const visiting = new Set<number>()

	const canonicalizeParams = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(canonicalizeParams)
		if (!isRecord(value)) return value
		if (isRecordedFile(value)) {
			const source = value.$source
			switch (source.kind) {
				case 'step':
					return {
						$step: keyOf(source.step),
						pointer: source.pointer,
						...(value.sha256 ? { $file: value.sha256 } : {}),
					}
				case 'file':
					return {
						$file: value.sha256 ?? source.from,
					}
				case 'job':
					return {
						$job: source.jobId,
						pointer: source.pointer,
						...(value.sha256 ? { $file: value.sha256 } : {}),
					}
				default: {
					const _exhaustive: never = source
					return _exhaustive
				}
			}
		}
		const out: Record<string, unknown> = {}
		for (const key of Object.keys(value).sort()) {
			out[key] = canonicalizeParams(value[key])
		}
		return out
	}

	const keyOf = (seq: number): string => {
		const cached = memo.get(seq)
		if (cached !== undefined) return cached
		const node = bySeq.get(seq)
		if (!node || visiting.has(seq)) return `missing:${seq}`
		visiting.add(seq)
		const payload: Record<string, unknown> = {
			statement: node.statement,
			model: node.model,
			take: node.take,
			params: canonicalizeParams(node.params),
			quote:
				node.quoteNanoUsd === null
					? null
					: { nanoUsd: node.quoteNanoUsd, bound: node.quoteBound },
			unpricedReason: node.unpricedReason,
			dependsOnUpstream: node.dependsOnUpstream,
		}
		if (input.command === 'plan') {
			payload.planKind = node.planKind
		} else {
			payload.outcome = node.outcome
		}
		const digest = sha256(canonical(payload))
		visiting.delete(seq)
		memo.set(seq, digest)
		return digest
	}

	const nodeKeys = input.nodes.map((node) => keyOf(node.seq)).sort()

	const stoppedAt =
		input.stoppedAt === null
			? null
			: {
					node: input.stoppedAt.step > 0 ? keyOf(input.stoppedAt.step) : null,
					model: input.stoppedAt.model,
					jobId: input.stoppedAt.step === 0 ? input.stoppedAt.jobId : null,
					field: input.stoppedAt.field,
					statement: input.stoppedAt.statement,
				}

	return sha256(
		canonical({
			v: 1,
			command: input.command,
			codeSha256: input.codeSha256,
			endReason: input.endReason,
			endCode: input.endCode,
			stoppedAt,
			nodes: nodeKeys,
		}),
	)
}
