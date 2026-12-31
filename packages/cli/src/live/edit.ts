import * as v from 'valibot'

import type { Edit } from '../../../live/src/protocol.ts'
import type { Reader } from './read.ts'

import { target } from '../../../live/src/assets.ts'
import { ReviewConflict } from '../boards/reviews.ts'

const revision = v.pipe(v.number(), v.integer(), v.minValue(0))
const schema = v.variant('kind', [
	v.strictObject({
		kind: v.literal('mark'),
		revision,
		seq: v.pipe(v.number(), v.integer(), v.minValue(1)),
		pointer: v.nullable(v.string()),
		verdict: v.nullable(v.picklist(['pick', 'drop'])),
		note: v.nullable(
			v.pipe(
				v.string(),
				v.transform((text) => text.replace(/\r\n?/gu, '\n')),
				v.trim(),
				v.maxLength(2000),
			),
		),
	}),
	v.strictObject({ kind: v.literal('hand'), revision }),
	v.strictObject({ kind: v.literal('withdraw'), revision }),
])

export function applyEdit(
	reader: Reader,
	board: string,
	trace: string,
	body: unknown,
) {
	const parsed = v.safeParse(schema, body)
	if (!parsed.success) return 400
	const edit: Edit = parsed.output
	const page = reader.page(board, trace)?.snapshot
	if (!page) return 404
	if (page.status !== 'running' && page.status !== 'done') return 409
	if (edit.kind === 'mark') {
		const step = page.steps.find((s) => s.id === String(edit.seq))
		if (!step || !['planned', 'done', 'failed'].includes(step.state)) return 409
		if (
			step.outputs.length > 1
				? !step.outputs.some((_, i) => target(step, i).pointer === edit.pointer)
				: edit.pointer !== null
		)
			return 400
		if (
			(edit.verdict === 'pick' && step.state !== 'done') ||
			(edit.verdict === 'drop' && step.state === 'failed')
		)
			return 400
		edit.note = edit.note || null
	}
	try {
		reader.boards.reviews.edit(trace, parsed.output.revision, edit)
		return 204
	} catch (error) {
		if (error instanceof ReviewConflict) return 409
		throw error
	}
}
