import { test, expect } from 'bun:test'

import { synchronize } from '../src/playback.ts'

function clip(duration: number) {
	return Object.assign(new EventTarget(), {
		duration,
		currentTime: 0,
		paused: true,
		ended: false,
		play() {
			this.paused = false
			return Promise.resolve()
		},
		pause() {
			this.paused = true
		},
	})
}

test('compare waits for metadata, matches the longest clock, seeks together and stops on teardown', () => {
	const a = clip(2),
		b = clip(NaN)
	const controls = synchronize([a, b], () => {}, true)
	expect(a.paused).toBe(true)
	b.duration = 5
	b.dispatchEvent(new Event('loadedmetadata'))
	expect([a.paused, b.paused]).toEqual([false, false])
	b.currentTime = 1.3
	b.dispatchEvent(new Event('timeupdate'))
	expect(a.currentTime).toBe(1.3)
	controls.seek(4)
	expect([a.currentTime, b.currentTime, a.paused, b.paused]).toEqual([
		2,
		4,
		true,
		true,
	])
	controls.toggle()
	expect([a.paused, b.paused]).toEqual([true, false])
	b.ended = true
	b.dispatchEvent(new Event('ended'))
	expect([a.currentTime, b.currentTime, a.paused, b.paused]).toEqual([
		0,
		0,
		false,
		false,
	])
	controls.dispose()
	b.dispatchEvent(new Event('ended'))
	expect([a.paused, b.paused]).toEqual([true, true])
})
