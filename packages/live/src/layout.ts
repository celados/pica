import type { Snapshot, Step } from './protocol.ts'

import { cards, primary, type CardItem } from './assets.ts'
import { commonTitle } from './choices.ts'

type Group = { id: string; column: number; steps: Step[] }
type Box = { x: number; y: number; w: number; h: number }
const head = 26
const gap = 16
const columnGap = 60
const pin = 72
const min = 104
const max = 148

/** A statement can make several generations along the same path. */
export function groupsOf(steps: Step[]) {
	const byId = new Map(steps.flatMap(cards).map((item) => [item.id, item.step]))
	const depths = new Map<string, number>()
	function depth(id: string): number {
		const step = byId.get(id)
		if (!step) return 0
		const known = depths.get(id)
		if (known !== undefined) return known
		depths.set(id, 0)
		const n = 1 + Math.max(0, ...step.parents.map(depth))
		depths.set(id, n)
		return n
	}
	const groups = new Map<string, Group>()
	for (const step of steps) {
		const column = depth(step.id)
		const id = (step.statement ?? 'single-' + step.id) + '/' + column
		const group = groups.get(id) ?? { id, column, steps: [] }
		group.steps.push(step)
		groups.set(id, group)
	}
	return [...groups.values()].sort((a, b) => a.column - b.column)
}

function ratio(item: CardItem) {
	const step = item.step
	if (step.state === 'failed' || step.state === 'unknown') return 1.25
	const ar = primary(item.candidate)?.ratio
	if (ar) return Math.max(0.75, Math.min(ar, 2))
	const [w, h] = (step.parameters.aspect_ratio ?? '').split(':').map(Number)
	return w && h ? Math.max(0.75, Math.min(w / h, 2)) : 1.25
}

const units = (lane: CardItem[]) => lane.reduce((sum, s) => sum + ratio(s), 0)
const width = (lane: CardItem[], height: number) =>
	units(lane) * height + gap * (lane.length - 1)
export function cardLabel(step: Step, group: Step[]) {
	return (
		description(step, group) ||
		(group.length > 1 && !commonTitle(group) ? step.title : '')
	)
}
function lanesOf(group: Group, parents: Set<string>, room: number) {
	const { column } = group
	const steps = group.steps.flatMap(cards)
	if (
		column > 1 &&
		new Set(steps.map((item) => item.step.parents[0])).size === steps.length
	)
		return steps.map((step) => [step])
	const ends = steps.filter((s) => parents.has(s.id))
	const rest = steps.filter((s) => !parents.has(s.id))
	const rows: CardItem[][] = []
	let row: CardItem[] = []
	for (const step of [...rest, ...ends]) {
		if (row.length && width([...row, step], min) > room) {
			rows.push(row)
			row = []
		}
		row.push(step)
		if (parents.has(step.id)) {
			rows.push(row)
			row = []
		}
	}
	if (row.length) rows.push(row)
	return rows
}

export function layout(page: Pick<Snapshot, 'steps' | 'inputs'>, room: number) {
	const groups = groupsOf(page.steps)
	const count = groups.at(-1)?.column ?? 0
	const parents = new Set(page.steps.flatMap((s) => s.parents))
	const left = page.inputs.length ? pin + columnGap : 0
	const available = room - left - columnGap * (count - 1)
	const columns = Array.from({ length: count }, (_, i) =>
		groups.filter((g) => g.column === i + 1),
	)
	// Reserve one candidate in each other column before allowing a row to grow.
	const minima = columns.map(
		(col) =>
			min * Math.max(...col.flatMap((g) => g.steps.flatMap(cards).map(ratio))),
	)
	const extra = Math.max(0, available - minima.reduce((sum, n) => sum + n, 0))
	const lanesIn = (col: Group[], room: number) =>
		col.flatMap((group) =>
			lanesOf(group, parents, room).map((row) => ({ group, row })),
		)
	const lanes = columns.map((col, i) => lanesIn(col, minima[i]! + extra))
	// Any column may take the spare room, but not all of them: while they do not
	// fit side by side, the widest one that still can breaks its rows.
	const rowsWidth = (col: (typeof lanes)[number]) =>
		Math.max(...col.map((l) => width(l.row, min)))
	while (lanes.reduce((sum, col) => sum + rowsWidth(col), 0) > available) {
		const wide = lanes
			.map((col, i) => ({ i, w: rowsWidth(col) }))
			.filter(({ i, w }) =>
				lanes[i]!.some((l) => l.row.length > 1 && width(l.row, min) === w),
			)
			.sort((a, b) => b.w - a.w)[0]
		if (!wide) break
		lanes[wide.i] = lanesIn(columns[wide.i]!, wide.w - 1)
	}
	const widths = (height: number) =>
		lanes.map((col) => Math.max(...col.map((l) => width(l.row, height))))
	let h = max
	while (h > min && widths(h).reduce((sum, n) => sum + n, 0) > available) h--
	const sizes = widths(h)
	const boxes = new Map<string, Box>()
	const headings = new Map<string, Box>()
	let x = left,
		bottom = 0
	lanes.forEach((col, i) => {
		const rows = col
			.map((lane) => {
				const ys = lane.row.flatMap((s) =>
					s.step.parents.flatMap((id) => boxes.get(id)?.y ?? []),
				)
				return {
					...lane,
					want: ys.reduce((sum, y) => sum + y, 0) / (ys.length || 1),
				}
			})
			.sort((a, b) => a.want - b.want)
		let y = head
		for (const { group, row, want } of rows) {
			y = Math.max(y, want)
			if (!headings.has(group.id))
				headings.set(group.id, { x, y: y - head, w: sizes[i]!, h: head })
			let cx = x
			for (const s of row) {
				const w = ratio(s) * h
				boxes.set(s.id, { x: cx, y, w, h })
				cx += w + gap
			}
			y +=
				h + 79 + (group.steps.some((s) => cardLabel(s, group.steps)) ? 24 : 0)
			bottom = Math.max(bottom, y - head)
		}
		x += sizes[i]! + columnGap
	})
	let floor = 0
	for (const input of page.inputs) {
		const ys = groups
			.filter((g) => g.steps.some((s) => s.parents.includes(input.id)))
			.map((g) => headings.get(g.id)!.y + head)
		const y = Math.max(floor, (Math.max(...ys) + Math.min(...ys) + h - pin) / 2)
		boxes.set(input.id, { x: 0, y, w: pin, h: pin })
		floor = y + 112
		bottom = Math.max(bottom, floor)
	}
	const edges = []
	for (const group of groups) {
		const shared = new Set(
			group.steps[0]!.parents.filter((id) =>
				group.steps.every((s) => s.parents.includes(id)),
			),
		)
		const first = group.steps
			.flatMap(cards)
			.map((s) => boxes.get(s.id)!)
			.sort((a, b) => a.y - b.y || a.x - b.x)[0]!
		for (const step of group.steps) {
			for (const parent of step.parents) {
				const common = shared.has(parent)
				if (common && step !== group.steps[0]) continue
				const src = boxes.get(parent)
				if (!src) continue
				const dest = common ? first : boxes.get(step.id)!
				const ax = src.x + src.w + 8,
					ay = src.y + src.h / 2,
					bx = dest.x - 8,
					by = dest.y + dest.h / 2
				const m = Math.min(columnGap * 0.55, (bx - ax) / 2)
				const d = `M${ax} ${ay} L${bx - 2 * m} ${ay} C${bx - m} ${ay} ${bx - m} ${by} ${bx} ${by}`
				const live = (common ? group.steps : [step]).some(
					(s) => s.state === 'running' || s.state === 'trouble',
				)
				edges.push({
					statement: step.statement,
					id: parent + '>' + (common ? group.id : step.id),
					d,
					live,
				})
			}
		}
	}
	return {
		groups,
		boxes,
		headings,
		edges,
		height: bottom,
		width: Math.max(0, x - columnGap),
	}
}

/** Only what distinguishes this candidate. Full prompts belong in details. */
export function description(step: Step, steps: Step[]) {
	if (steps.length < 2) return ''
	if (steps.some((s) => s.prompt !== step.prompt)) return step.prompt.trim()
	const different = Object.entries(step.parameters).filter(([key, value]) =>
		steps.some((s) => s.parameters[key] !== value),
	)
	return different.map(([key, value]) => key + ' ' + value).join(' · ')
}
