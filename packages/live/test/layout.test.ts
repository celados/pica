import { expect, test } from 'bun:test'

import type { Step } from '../src/protocol.ts'

import { unpicked } from '../src/choices.ts'
import { description, groupsOf, layout } from '../src/layout.ts'

function step(id: string, statement: number, parents: string[] = []): Step {
	return {
		id,
		statement,
		parents,
		line: null,
		title: null,
		model: 'image',
		prompt: 'lake',
		parameters: { seed: id },
		quote: 1,
		reason: null,
		cost: null,
		reused: false,
		typical: null,
		started: null,
		ended: null,
		state: 'planned',
		message: null,
		mayCharge: false,
		outputs: [],
		attachments: [],
		text: null,
	}
}
test('a statement splits at the longest dependency, independent of recording order', () => {
	const a = step('a', 0),
		b = step('b', 0, ['a']),
		c = step('c', 1, ['a', 'b']),
		d = step('d', 1)
	const groups = groupsOf([c, b, a, d])
	expect(groups.map((g) => [g.column, g.steps.map((s) => s.id)])).toEqual([
		[1, ['a']],
		[1, ['d']],
		[2, ['b']],
		[3, ['c']],
	])
	expect(description(a, [a, d])).toBe('seed a')
})
test('one shared input edge, downstream candidates end separate rows, children follow their sources', () => {
	const steps = ['a', 'b', 'c'].map((id) => step(id, 0, ['pin']))
	steps.push(step('d', 1, ['a']), step('e', 1, ['b']), step('f', 2, ['a', 'b']))
	const page = { steps, inputs: [{ id: 'pin', name: 'source', media: null }] }
	const { boxes, edges } = layout(page, 1200)
	const at = (id: string) => boxes.get(id)!
	expect(edges).toHaveLength(5)
	expect(at('a').x).toBeGreaterThan(at('c').x)
	expect(at('a').y).toBe(at('c').y)
	expect(at('b').y).toBeGreaterThan(at('a').y)
	expect(at('d').y).toBe(at('a').y)
	expect(at('e').y).toBeGreaterThanOrEqual(at('b').y)
	expect(at('f').y).toBeGreaterThan(at('a').y)
	const narrow = layout(page, 250)
	expect(narrow.boxes.get('c')!.y).toBeLessThan(narrow.boxes.get('a')!.y)
	expect(narrow.width).toBeGreaterThan(250)
	expect(narrow.boxes.get('c')!.h).toBe(104)
})
test('sources are averaged and colliding rows pushed down', () => {
	const { boxes } = layout(
		{
			inputs: [],
			steps: [
				step('a', 1),
				step('b', 2),
				step('c', 3, ['a', 'b']),
				step('d', 4, ['a', 'b']),
			],
		},
		900,
	)
	const y = (id: string) => boxes.get(id)!.y
	expect(y('c')).toBe((y('a') + y('b')) / 2)
	expect(y('d')).toBeGreaterThan(y('c') + boxes.get('c')!.h)
})

test('a note, a drop and a pick in a different group all leave the choice open', () => {
	const steps = [step('1', 0), step('2', 0), step('3', 0)]
	for (const s of steps) s.state = 'done'
	const note = { seq: 1, pointer: null, verdict: null, note: 'more fog' }
	expect(unpicked(steps, [])).toBe(3)
	expect(
		unpicked(steps, [
			note,
			{ ...note, seq: 2, verdict: 'drop' },
			{ ...note, seq: 4, verdict: 'pick' },
		]),
	).toBe(3)
	expect(unpicked(steps, [{ ...note, pointer: null, verdict: 'pick' }])).toBe(0)
	expect(unpicked([steps[0]!], [])).toBe(0)
	const pair: Step = {
		...steps[0]!,
		outputs: ['/a', '/b'].map((pointer) => ({
			scope: pointer,
			attachments: [],
			versions: [
				{
					label: 'image',
					formats: [
						{
							hash: pointer,
							type: 'image/png',
							bytes: null,
							fps: null,
							ratio: null,
							pointer,
						},
					],
				},
			],
		})),
	}
	expect(unpicked([pair], [])).toBe(2)
	expect(
		unpicked([pair], [{ ...note, pointer: '/mask', verdict: 'pick' }]),
	).toBe(2)
	const graph = layout(
		{ steps: [pair, step('2', 1, ['1:1'])], inputs: [] },
		980,
	)
	expect(graph.groups[1]!.column).toBe(2)
	expect(graph.boxes.get('1:1')!.x).toBeGreaterThan(graph.boxes.get('1')!.x)
	expect(graph.edges[0]?.id).toStartWith('1:1>')
	expect(unpicked([pair], [{ ...note, pointer: '/a', verdict: 'pick' }])).toBe(
		0,
	)
})

test('captions show only the difference, with the prompt taking precedence', () => {
	const a = step('1', 1),
		b = step('2', 1)
	expect(description(a, [a])).toBe('')
	expect(description(a, [a, { ...a, model: 'other' }])).toBe('')
	expect(description(a, [a, b])).toBe('seed 1')
	expect(description(a, [a, { ...b, prompt: 'sea' }])).toBe(a.prompt)
})

test('the board fits the room whenever one candidate per row would', () => {
	// Every column has several candidates that share their parent, so each could
	// use all the spare room alone; together they must not.
	for (let columns = 1; columns <= 4; columns++)
		for (let count = 1; count <= 6; count++) {
			const steps = Array.from({ length: columns }, (_, c) =>
				Array.from({ length: count }, (_, i) =>
					step(`${c}-${i}`, c, c ? [`${c - 1}-0`] : []),
				),
			).flat()
			// 130 is the narrowest card of the default 5:4 shape.
			const least = columns * 130 + (columns - 1) * 60
			for (let room = least; room < 2200; room += 37)
				expect(layout({ steps, inputs: [] }, room).width).toBeLessThanOrEqual(
					room + 0.001,
				)
		}
})
