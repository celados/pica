import { test, expect } from 'bun:test'

import { synchronize, canDrawWave } from '../src/playback.ts'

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

test('a non-looping clock holds the end and never publishes after disposal', () => {
	const track = clip(9)
	const reports: boolean[] = []
	const player = synchronize(
		[track],
		(playing) => reports.push(playing),
		true,
		() => false,
	)
	track.currentTime = track.duration
	track.ended = true
	track.dispatchEvent(new Event('ended'))
	expect([track.currentTime, track.paused, reports]).toEqual([
		9,
		true,
		[true, false],
	])
	player.dispose()
	track.dispatchEvent(new Event('timeupdate'))
	track.dispatchEvent(new Event('ended'))
	expect(reports).toEqual([true, false])
})

test('waveform decoding needs a known size and duration within both budgets', () => {
	expect(canDrawWave(1800, 100_000_000)).toBeTrue()
	for (const seconds of [0, 1801, Infinity, NaN])
		expect(canDrawWave(seconds, 1)).toBeFalse()
	expect(canDrawWave(1, 100_000_001)).toBeFalse()
	expect(canDrawWave(1, null)).toBeFalse()
})
