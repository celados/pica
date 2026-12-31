import { domainError, type RuntimeIO } from '@celados/argc'
import { join } from 'node:path'
import * as v from 'valibot'

import type { Mark } from '../../../live/src/protocol.ts'

import { cards, primary, target } from '../../../live/src/assets.ts'
import { commonTitle, unpicked } from '../../../live/src/choices.ts'
import { groupsOf } from '../../../live/src/layout.ts'
import { BoardStore } from '../boards/store.ts'
import { dataDir } from '../paths.ts'
import { waitMs } from '../wait.ts'
import { resultPath } from './file.ts'
import { enabled, link } from './link.ts'
import { Reader } from './read.ts'

export const reviewFlag = v.optional(
	v.pipe(
		v.boolean(),
		v.description(
			'Wait for a person to review the finished page. Resume with pica live --review rev_…',
		),
	),
)
export function requireLive() {
	if (!enabled())
		throw domainError('LIVE_DISABLED', 'Live pages are disabled.', {
			hint: 'Set PICA_LIVE=1 to enable them.',
		})
}
const resume = (id: string) => 'pica live --review ' + id
type Trace = { traceId: string | null; boardId: string | null }
export function remind(trace: Trace | null, io: RuntimeIO) {
	if (!trace?.boardId || !enabled()) return
	try {
		const store = new BoardStore(join(dataDir(), 'boards.db'), {
			readOnly: true,
		})
		try {
			const pending = store.reviews.pending(trace.boardId)
			if (pending) io.notice('Review ready: ' + resume(pending.id))
		} finally {
			store.close()
		}
	} catch {
		/* Recording is optional outside --review. */
	}
}

function summary(
	reader: Reader,
	receipt: { id: string; traceId: string; boardId: string },
	marks: Mark[],
) {
	const { id, traceId, boardId } = receipt
	const page = reader.page(boardId, traceId)!.snapshot
	const nodes = reader.boards.nodes(traceId)
	const notes = marks.filter((m) => m.note).length
	const counts = marks.length
		? [
				marks.filter((m) => m.verdict === 'pick').length + ' picked',
				marks.filter((m) => m.verdict === 'drop').length + ' dropped',
				notes + ' note' + (notes === 1 ? '' : 's'),
			].join(', ')
		: 'approved'
	const lines = ['Review ' + id + ': ' + counts]
	let unmarked = 0
	for (const group of groupsOf(page.steps)) {
		const missing = unpicked(group.steps, marks)
		if (missing)
			lines.push(
				'No pick among ' +
					missing +
					' candidates: ' +
					(commonTitle(group.steps) ??
						group.steps.map((s) => s.title || s.model).join(' / ')) +
					' (line ' +
					(group.steps[0]!.line ?? '?') +
					')',
			)
		for (const [i, step] of group.steps.entries()) {
			const node = nodes.find((n) => String(n.seq) === step.id)!
			const label =
				node.variable || node.title || step.prompt.slice(0, 48) || step.model
			const entries = marks.filter((m) => m.seq === node.seq)
			if (!entries.some((m) => m.pointer === null))
				unmarked += cards(step).length - entries.length
			for (const m of entries) {
				const media = cards(step).flatMap(({ index, candidate }) => {
					const file = primary(candidate)
					return file &&
						(m.pointer === null || target(step, index).pointer === m.pointer)
						? [file]
						: []
				})
				const verdict =
					m.verdict === 'pick'
						? 'picked'
						: m.verdict === 'drop'
							? 'dropped'
							: 'note'
				lines.push(
					[
						'line ' + (node.line ?? '?'),
						label + ' #' + (i + 1),
						verdict,
						node.jobId,
						m.pointer,
						...media.map((o) => resultPath(dataDir(), o.hash)),
					]
						.filter(Boolean)
						.join('  '),
				)
				if (m.note) lines.push(m.note.replace(/^/gmu, '  '))
			}
		}
	}
	lines.push('Not marked: ' + unmarked)
	if (page.stopped)
		lines.push(
			(marks.length ? 'Reviewed ' : 'Approved ') +
				nodes.length +
				' displayed steps only. Nothing after ' +
				(page.stopped.line ? 'line ' + page.stopped.line : 'the stop') +
				' was shown.',
		)
	lines.push(
		page.command === 'run' && !marks.length
			? 'Next: these results are accepted, there is nothing to run again'
			: 'Next: ' +
					(marks.length ? 'edit the script, then ' : '') +
					'pica run --code - < clip.js (plan first when it adds paid steps)',
	)
	return lines.join('\n') + '\n'
}

// A resumed wait receives only an id. There is no script host on this path.
export async function waitForReview(
	target: string | Trace | null,
	io: RuntimeIO,
	result?: unknown,
) {
	const home = dataDir()
	const unavailable = (id?: string) =>
		domainError('REVIEW_UNAVAILABLE', 'Could not open the review.', {
			result,
			hint: id
				? resume(id)
				: 'Check the data folder. The script finished but its review was not recorded.',
		})
	let reader: Reader
	try {
		reader = new Reader(home)
	} catch {
		throw unavailable(typeof target === 'string' ? target : undefined)
	}
	try {
		const reviews = reader.boards.reviews
		let receipt
		if (typeof target === 'string') {
			receipt = reviews.get(target)
			if (!receipt)
				throw domainError('NO_REVIEW', 'No such review.', {
					hint: 'pica query --sql "SELECT DISTINCT review FROM reviews"',
				})
		} else {
			if (!target?.traceId) throw unavailable()
			try {
				receipt = reviews.ask(target.traceId)
			} catch {
				throw unavailable()
			}
		}
		const { id } = receipt
		if (typeof target !== 'string') {
			const pending = reviews.pending(receipt.boardId)
			if (pending && pending.id !== id)
				io.notice('Review ready: ' + resume(pending.id))
		}
		const deadline = performance.now() + waitMs()
		let nextPing = 0
		let url: string | null = null
		for (;;) {
			if (reviews.get(id)?.handedAt != null) {
				const marks = reviews.take(id, deadline)
				if (marks) return summary(reader, receipt, marks)
			}
			if (io.signal.aborted || performance.now() >= deadline)
				throw domainError(
					'REVIEW_PENDING',
					'No answer on the page yet. The person needs the link above.',
					{
						result,
						live: url,
						hint: resume(id) + ' waits again and never runs the script.',
					},
				)
			if (performance.now() >= nextPing) {
				const current = await link(receipt, () => {})
				if (!current) throw unavailable(id)
				if (current !== url) {
					console.error('Review: ' + current)
					if (
						typeof target !== 'string' &&
						reader.boards.page(receipt.boardId, receipt.traceId)?.command ===
							'plan'
					)
						io.notice('Live: ' + current)
				}
				url = current
				nextPing = performance.now() + 2000
			}
			await Bun.sleep(Math.min(100, Math.max(0, deadline - performance.now())))
		}
	} finally {
		reader.close()
	}
}
