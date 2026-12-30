import type { Database } from 'bun:sqlite'

import { randomUUID } from 'node:crypto'

import type { Edit, Mark, Review } from '../../../live/src/protocol.ts'

type Receipt = Omit<Review, 'marks'> & { traceId: string; boardId: string }
const fields = `SELECT r.id,r.trace_id AS traceId,t.board_id AS boardId,r.revision,
 r.handed_at AS handedAt,r.taken_at AS takenAt
 FROM review r JOIN trace t ON t.id=r.trace_id`

export class ReviewConflict extends Error {}

/** Every decision that can race a page or CLI is made under BEGIN IMMEDIATE. */
export class Reviews {
	private readonly db: Database
	constructor(db: Database) {
		this.db = db
	}
	get(id: string) {
		return this.db.query<Receipt, [string]>(fields + ' WHERE r.id=?').get(id)
	}
	pending(board: string) {
		return this.db
			.query<Receipt, [string]>(
				fields +
					' WHERE t.board_id=? AND r.handed_at IS NOT NULL AND r.taken_at IS NULL ORDER BY r.handed_at LIMIT 1',
			)
			.get(board)
	}
	private own(trace: string) {
		return this.db.query<Receipt, [string]>(fields + ' WHERE t.id=?').get(trace)
	}
	private matching(trace: string) {
		return this.db
			.query<Receipt, [string]>(
				fields +
					`
 JOIN trace wanted ON wanted.id=? AND t.board_id=wanted.board_id
 WHERE t.fingerprint = wanted.fingerprint AND r.taken_at IS NULL
 ORDER BY r.handed_at DESC,r.opened_at DESC LIMIT 1`,
			)
			.get(trace)
	}
	private open(trace: string) {
		const id = 'rev_' + randomUUID()
		this.db.run('INSERT INTO review(id,trace_id,opened_at) VALUES(?,?,?)', [
			id,
			trace,
			Date.now(),
		])
		return this.get(id)!
	}
	ask(trace: string) {
		return this.db
			.transaction(() => {
				const row = this.db
					.query<{ reason: string }, [string]>(
						'SELECT end_reason AS reason FROM trace WHERE id=?',
					)
					.get(trace)
				if (row?.reason !== 'done') throw new ReviewConflict()
				const review = this.own(trace) ?? this.matching(trace)
				if (review) return review
				// Keep the link already shared by a plain plan usable when the next
				// invocation starts waiting before the person has made their first mark.
				const previous = this.db
					.query<
						{ id: string; reviewed: string | null },
						[string]
					>(`SELECT p.id,r.id AS reviewed FROM trace wanted
 JOIN trace p ON p.board_id=wanted.board_id AND p.rowid<wanted.rowid
 LEFT JOIN review r ON r.trace_id=p.id
 WHERE wanted.id=? AND wanted.command='plan' AND p.fingerprint=wanted.fingerprint
 ORDER BY p.rowid DESC LIMIT 1`)
					.get(trace)
				return this.open(previous && !previous.reviewed ? previous.id : trace)
			})
			.immediate()
	}
	marks(id: string) {
		return this.db
			.query<Mark, [string]>(
				'SELECT seq,pointer,verdict,note FROM mark WHERE review_id=? ORDER BY seq,pointer',
			)
			.all(id)
	}
	view(trace: string) {
		return this.db.transaction(() => {
			const own = this.own(trace)
			const review: Review | null = own
				? {
						id: own.id,
						revision: own.revision,
						handedAt: own.handedAt,
						takenAt: own.takenAt,
						marks: this.marks(own.id),
					}
				: null
			const reviewOn = own ? null : (this.matching(trace)?.traceId ?? null)
			const earlier = this.db
				.query<Mark, [string]>(`WITH previous AS (
 SELECT n.seq,m.pointer,m.verdict,m.note,row_number() OVER(PARTITION BY n.seq,m.pointer ORDER BY old.rowid DESC) AS rank
 FROM trace now JOIN node n ON n.trace_id=now.id
 JOIN node p ON n.job_id=p.job_id JOIN trace old ON old.id=p.trace_id
 JOIN review r ON r.trace_id=old.id JOIN mark m ON m.review_id=r.id AND m.seq=p.seq
 WHERE now.id=? AND old.board_id=now.board_id AND old.rowid<now.rowid)
 SELECT seq,pointer,verdict,note FROM previous WHERE rank=1`)
				.all(trace)
			return { review, reviewOn, earlier }
		})()
	}
	edit(trace: string, revision: number, edit: Edit) {
		this.db
			.transaction(() => {
				const own = this.own(trace)
				if (!own && this.matching(trace)) throw new ReviewConflict()
				const r = own ?? this.open(trace)
				if (r.revision !== revision || r.takenAt !== null)
					throw new ReviewConflict()
				if (edit.kind === 'withdraw') {
					if (r.handedAt === null) throw new ReviewConflict()
					this.db.run(
						'UPDATE review SET handed_at=NULL,revision=revision+1 WHERE id=?',
						[r.id],
					)
					return
				}
				if (r.handedAt !== null) throw new ReviewConflict()
				if (edit.kind === 'hand') {
					const updated = this.db.run(
						`UPDATE review SET handed_at=?,revision=revision+1 WHERE id=? AND trace_id IN (SELECT id FROM trace WHERE end_reason='done')`,
						[Date.now(), r.id],
					)
					if (!updated.changes) throw new ReviewConflict()
					return
				}
				const { seq, pointer, verdict, note } = edit
				this.db.run(
					'DELETE FROM mark WHERE review_id=? AND seq=? AND pointer IS ?',
					[r.id, seq, pointer],
				)
				if (verdict || note)
					this.db.run(
						'INSERT INTO mark(review_id,seq,pointer,verdict,note) VALUES(?,?,?,?,?)',
						[r.id, seq, pointer, verdict, note],
					)
				this.db.run('UPDATE review SET revision=revision+1 WHERE id=?', [r.id])
			})
			.immediate()
	}
	take(id: string, deadline = Infinity) {
		return this.db
			.transaction(() => {
				const r = this.get(id)
				if (!r || r.handedAt === null) return null
				if (r.takenAt === null && performance.now() >= deadline) return null
				if (r.takenAt === null)
					this.db.run(
						'UPDATE review SET taken_at=?,revision=revision+1 WHERE id=?',
						[Date.now(), id],
					)
				return this.marks(id)
			})
			.immediate()
	}
}
