import { afterEach, expect, mock, test } from 'bun:test'

import type { Mark, Snapshot } from '../src/protocol.ts'

// Bun resolves Solid to its server build, where nothing is reactive.
const browser = import.meta.resolve('../node_modules/solid-js/dist/solid.js')
const solid = (await import(browser)) as typeof import('solid-js')
void mock.module('solid-js', () => solid)
const { createMemo, createRoot, createSignal, flush } = solid
// The words pick their language on import, and Bun has none.
Object.defineProperty(navigator, 'language', { value: 'en' })
const { createDesk } = await import('../src/desk.ts')

const target = { seq: 1, pointer: null }
const page = (revision: number, mark?: Partial<Mark>): Snapshot => ({
	name: 'test',
	command: 'run',
	code: '',
	source: [],
	latest: null,
	status: 'done',
	stopped: null,
	budget: 0,
	inputs: [],
	steps: [],
	earlier: [],
	reviewOn: null,
	review: {
		id: 'review',
		revision,
		handedAt: null,
		takenAt: null,
		marks: mark ? [{ ...target, verdict: null, note: null, ...mark }] : [],
	},
})

const fetching = globalThis.fetch
let stop = () => {}
afterEach(() => {
	stop()
	globalThis.fetch = fetching
})

/** A desk whose page and whose answers to edits arrive when the test says so. */
function open() {
	const answers: ((status: number) => void)[] = []
	const edits: unknown[] = []
	globalThis.fetch = Object.assign(
		(_: unknown, init?: RequestInit) =>
			new Promise<Response>((resolve) => {
				edits.push(JSON.parse(init?.body as string))
				answers.push((status) => resolve(new Response(null, { status })))
			}),
		{ preconnect: fetching.preconnect },
	)
	const [current, push] = createSignal(page(0))
	return createRoot((dispose) => {
		stop = dispose
		const desk = createDesk(current)
		const shown = createMemo(() => desk.find(target))
		return {
			desk,
			shown,
			edits,
			push(next: Snapshot) {
				push(next)
				flush()
			},
			async answer(status: number) {
				await Bun.sleep(0)
				answers.shift()!(status)
				await Bun.sleep(0)
				flush()
			},
		}
	})
}

test('a mark drawn while its edit is being saved follows the next page', async () => {
	const { desk, shown, push, answer } = open()
	desk.toggle(target, 'pick')
	// The server sends the page before it answers the edit.
	push(page(1, { verdict: 'pick' }))
	await answer(204)
	push(page(2, { verdict: 'pick', note: 'brighter' }))
	expect(shown()?.note).toBe('brighter')
})

test('a refused edit does not stay on the page', async () => {
	const { desk, shown, push, answer } = open()
	desk.toggle(target, 'pick')
	desk.change(target, { note: 'brighter' })
	push(page(1, { verdict: 'pick' }))
	expect(shown()?.note).toBe('brighter')
	// The page keeps moving under the edits on their way.
	expect(desk.marks()).toHaveLength(1)
	await answer(204)
	await answer(409)
	expect(desk.error()).not.toBe('')
	expect(shown()).toMatchObject({ verdict: 'pick', note: null })
})

test('an edit shows at once and stays until the page has it', async () => {
	const { desk, shown, push, answer } = open()
	desk.toggle(target, 'pick')
	expect(shown()?.verdict).toBe('pick')
	// The answer may overtake the page: they use separate connections.
	await answer(204)
	expect(shown()?.verdict).toBe('pick')
	push(page(1, { verdict: 'pick' }))
	await Bun.sleep(0)
	push(page(2, { verdict: 'drop' }))
	expect(shown()?.verdict).toBe('drop')
})

test('a refusal takes back what was drawn, and the next edit clears it', async () => {
	const { desk, shown, push, answer } = open()
	desk.toggle(target, 'pick')
	await answer(500)
	expect(shown()).toBeUndefined()
	expect(desk.error()).toBe('Not saved. Try again.')
	desk.toggle(target, 'drop')
	expect(desk.error()).toBe('')
	push(page(1, { verdict: 'drop' }))
	await answer(204)
	expect(desk.error()).toBe('')
	expect(shown()?.verdict).toBe('drop')
})

test('edits in one tick build on each other and count revisions up', async () => {
	const { desk, edits, answer } = open()
	desk.change(target, { note: 'brighter' })
	desk.toggle(target, 'pick')
	await Bun.sleep(0)
	expect(edits).toHaveLength(1)
	await answer(204)
	expect(edits).toEqual([
		{ kind: 'mark', ...target, verdict: null, note: 'brighter', revision: 0 },
		{ kind: 'mark', ...target, verdict: 'pick', note: 'brighter', revision: 1 },
	])
	await answer(409)
})

test('a refusal refuses what waits behind it', async () => {
	const { desk, edits, shown, answer } = open()
	desk.toggle(target, 'pick')
	desk.change(target, { note: 'brighter' })
	await answer(409)
	expect(edits).toHaveLength(1)
	expect(shown()).toBeUndefined()
	expect(desk.error()).toBe('Page changed. Check and retry.')
})

test('an edit made before the page shows the last one is not refused for it', async () => {
	const { desk, edits, answer } = open()
	desk.toggle(target, 'pick')
	await answer(204)
	desk.change(target, { note: 'brighter' })
	await Bun.sleep(0)
	expect(edits[1]).toMatchObject({
		verdict: 'pick',
		note: 'brighter',
		revision: 1,
	})
	await answer(204)
})

test('an edit made while others are on their way waits its turn', async () => {
	const { desk, edits, answer } = open()
	desk.toggle(target, 'pick')
	desk.change(target, { note: 'brighter' })
	await answer(204)
	desk.toggle(target, 'drop')
	await Bun.sleep(0)
	expect(edits).toHaveLength(2)
	await answer(204)
	expect(edits[2]).toMatchObject({ verdict: 'drop', revision: 2 })
	await answer(204)
})

test('what closes beside an edit does not wait for the server', async () => {
	const { desk, answer } = open()
	const [box, setBox] = createSignal(true)
	desk.change(target, { note: 'brighter' })
	setBox(false)
	await Bun.sleep(0)
	expect(box()).toBe(false)
	await answer(409)
})
