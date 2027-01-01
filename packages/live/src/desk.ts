import { createSignal } from 'solid-js'

import type { Edit, Mark, Snapshot } from './protocol.ts'

import { t } from './words.ts'

export type Target = Pick<Mark, 'seq' | 'pointer'>
export type Desk = ReturnType<typeof createDesk>
export const at = (a: Target, b: Target) =>
	a.seq === b.seq && a.pointer === b.pointer
export function createDesk(page: () => Snapshot) {
	const [error, fail] = createSignal('')
	const pending: Edit[] = []
	const revision = () => page().review?.revision ?? 0
	const marks = () => page().review?.marks ?? []
	const find = (target: Target) => {
		// A queued edit answers first, but nothing tells when it leaves the queue.
		// Follow what comes after it: the page that has it, or a refusal.
		const saved = marks().find((m) => at(m, target))
		error()
		return (
			pending.findLast(
				(e): e is Edit & Mark => e.kind === 'mark' && at(e, target),
			) ?? saved
		)
	}
	const editable = () =>
		!page().reviewOn &&
		!page().review?.handedAt &&
		['running', 'done'].includes(page().status)
	// A note blur and the following click are one sequence. Keep the revision
	// seen at the first edit, never rebase a queued change onto another tab.
	async function send(edit: Edit) {
		const sending = pending.length > 0
		pending.push(edit)
		if (sending) return
		let version = revision()
		fail('')
		try {
			while (pending.length) {
				const response = await fetch('review', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ ...pending[0], revision: version }),
				})
				if (!response.ok) {
					fail(
						response.status === 409
							? t('页面已更新，请核对后重试', 'Page changed. Check and retry.')
							: t('未保存，请重试', 'Not saved. Try again.'),
					)
					break
				}
				version++
				pending.shift()
			}
		} catch {
			fail(t('未保存，请检查连接', 'Not saved. Check your connection.'))
		} finally {
			pending.length = 0
		}
	}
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
	}
	function toggle(target: Target, value: 'pick' | 'drop') {
		change(target, { verdict: find(target)?.verdict === value ? null : value })
	}
	return { page, editable, marks, find, send, error, toggle, change }
}
