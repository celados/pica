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
	globalThis.fetch = Object.assign(
		() =>
			new Promise<Response>((resolve) =>
				answers.push((status) => resolve(new Response(null, { status }))),
			),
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
			push(next: Snapshot) {
				push(next)
				flush()
			},
			async answer(status: number) {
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
	await answer(204)
	await answer(409)
	expect(desk.error()).not.toBe('')
	expect(shown()).toMatchObject({ verdict: 'pick', note: null })
})
