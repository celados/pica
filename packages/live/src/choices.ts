import type { Step, Mark } from './protocol.ts'

export function candidateCount(group: Step[]) {
	return group.reduce(
		(n, s) => (s.state === 'done' ? n + Math.max(1, s.outputs.length) : n),
		0,
	)
}

/** Notes, drops, opening a preview and picks on other versions are not choices. */
export function unpicked(group: Step[], marks: Mark[]) {
	const count = candidateCount(group)
	if (count < 2) return 0
	return group.some(
		(s) =>
			s.state === 'done' &&
			marks.some((m) => m.seq === Number(s.id) && m.verdict === 'pick'),
	)
		? 0
		: count
}
export function commonTitle(group: Step[]) {
	const title = group[0]?.title
	return title && group.every((s) => s.title === title) ? title : null
}
