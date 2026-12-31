import { test, expect } from 'bun:test'

import { pager } from '../src/pager.ts'

/** Replays deltas one frame apart and adds up the pages turned. */
function play(p: ReturnType<typeof pager>, deltas: number[], from = 0) {
	return deltas.reduce((n, dy, i) => n + (p.turn(0, dy, from + i * 16) ?? 0), 0)
}
/** Fingers speed up, lift, and the system lets the speed run out. */
const swipe = (speed: number) => [
	...[0.1, 0.3, 0.6, 0.9, 1].map((n) => n * speed),
	...Array.from({ length: 70 }, (_, i) => speed * Math.exp(-i / 18)),
]

test('a swipe turns one page, however hard, in the direction it goes', () => {
	for (const speed of [8, 30, 120, 400]) {
		expect(play(pager(), swipe(speed))).toBe(1)
		expect(
			play(
				pager(),
				swipe(speed).map((n) => -n),
			),
		).toBe(-1)
	}
})

test('a second swipe turns again, even while the first is still running out', () => {
	const p = pager()
	expect(play(p, [...swipe(60).slice(0, 45), ...swipe(60)])).toBe(2)
	expect(play(p, swipe(60), 5000)).toBe(1)
})

test('each notch of a mouse wheel turns a page; tiny ones add up', () => {
	const p = pager()
	expect([0, 400, 800].map((t) => p.turn(0, 100, t))).toEqual([1, 1, 1])
	const slow = pager()
	expect([0, 200, 400, 600].map((t) => slow.turn(0, 4, t))).toEqual([
		0, 0, 0, 1,
	])
})

test('a sideways swipe is left to the gallery, and its drift turns nothing', () => {
	const p = pager()
	const turns = Array.from({ length: 30 }, (_, i) =>
		p.turn(i < 15 ? 30 : 0, 6, i * 16),
	)
	expect(turns.every((n) => n === undefined)).toBe(true)
})

test('running out of text to scroll does not turn the page in the same swipe', () => {
	const p = pager()
	const deltas = swipe(60)
	deltas.slice(0, 20).forEach((dy, i) => p.hold(dy, i * 16))
	expect(play(p, deltas.slice(20), 20 * 16)).toBe(0)
	expect(play(p, swipe(60), 5000)).toBe(1)
})

test('a pause while the page is busy drawing does not split a swipe in two', () => {
	for (const at of [6, 10, 20]) {
		const p = pager()
		const deltas = swipe(60)
		const before = play(p, deltas.slice(0, at))
		expect(before + play(p, deltas.slice(at), at * 16 + 250)).toBe(1)
		// The next swipe still turns, however soon it comes.
		expect(play(p, swipe(60), deltas.length * 16 + 450)).toBe(1)
	}
})
