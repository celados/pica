import { action, createOptimistic, createSignal, flush, until } from 'solid-js'

import type { Edit, Mark, Snapshot } from './protocol.ts'

import { t } from './words.ts'

export type Target = Pick<Mark, 'seq' | 'pointer'>
export type Desk = ReturnType<typeof createDesk>
export const at = (a: Target, b: Target) =>
	a.seq === b.seq && a.pointer === b.pointer
/** How long a saved edit may wait for the page that shows it. */
const ECHO = 10_000

/**
 * Sends edits one at a time. A note blur and the following click are one
 * sequence: it keeps the revision seen at its first edit and never rebases a
 * waiting one onto another tab, and a refusal refuses everything behind it.
 * Resolves to the revision the edit made.
 */
function createPost(revision: () => number) {
	let sequence: { last: Promise<number>; waiting: number } | undefined
	// An answer can overtake the page that shows it.
	let reached = 0
	const post = async (edit: Edit, at: number) => {
		const response = await fetch('review', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ ...edit, revision: at }),
		}).catch(() => {
			throw new Error(
				t('未保存，请检查连接', 'Not saved. Check your connection.'),
			)
		})
		if (response.ok) return (reached = at + 1)
		throw new Error(
			response.status === 409
				? t('页面已更新，请核对后重试', 'Page changed. Check and retry.')
				: t('未保存，请重试', 'Not saved. Try again.'),
		)
	}
	return async (edit: Edit) => {
		const mine = (sequence ??= {
			last: Promise.resolve(Math.max(revision(), reached)),
			waiting: 0,
		})
		mine.waiting++
		mine.last = mine.last.then((at) => post(edit, at))
		try {
			return await mine.last
		} finally {
			if (--mine.waiting === 0 && sequence === mine) sequence = undefined
		}
	}
}

export function createDesk(page: () => Snapshot) {
	const [refusal, setRefusal] = createSignal('')
	const [sending, setSending] = createOptimistic(false)
	// Marks on their way to the server. They go when their action ends: the page
	// has them by then, or they were refused.
	const [sent, setSent] = createOptimistic<readonly Mark[]>([])
	const post = createPost(() => page().review?.revision ?? 0)
	const error = () => (sending() ? '' : refusal())
	const marks = () => page().review?.marks ?? []
	const find = (target: Target) =>
		sent().findLast((m) => at(m, target)) ?? marks().find((m) => at(m, target))
	const editable = () =>
		!page().reviewOn &&
		!page().review?.handedAt &&
		['running', 'done'].includes(page().status)
	const send = action(function* (edit: Edit) {
		setSending(true)
		if (edit.kind === 'mark') setSent((marks) => [...marks, edit])
		try {
			const made: number = yield post(edit)
			setRefusal('')
			// The page comes over its own connection, and may be lost with it.
			yield until(() => (page().review?.revision ?? 0) >= made, {
				timeout: ECHO,
			}).catch(() => {})
		} catch (reason) {
			setRefusal(reason instanceof Error ? reason.message : String(reason))
		}
	})
	function change(
		target: Target,
		patch: Partial<Pick<Mark, 'verdict' | 'note'>>,
	) {
		if (!editable()) return
		const old = find(target)
		void send({
			kind: 'mark',
			...target,
			verdict: old?.verdict ?? null,
			note: old?.note ?? null,
			...patch,
		})
		// The next edit in this tick starts from this one, and what the caller
		// writes next (a note box closing) does not wait for the server with it.
		flush()
	}
	function toggle(target: Target, value: 'pick' | 'drop') {
		change(target, { verdict: find(target)?.verdict === value ? null : value })
	}
	return { page, editable, marks, find, send, error, toggle, change }
}
