// Decide from metadata before fetching a whole recording into memory.
export function canDrawWave(seconds: number, bytes: number | null) {
	return (
		seconds > 0 && seconds <= 1800 && bytes !== null && bytes <= 100_000_000
	)
}
type Clip = EventTarget & {
	currentTime: number
	duration: number
	ended: boolean
	play(): Promise<void>
	pause(): void
}
/** A shared clock for clips of unequal length. Short clips hold their last frame. */
export function synchronize(
	clips: Clip[],
	update: (playing: boolean, position: number, duration: number) => void,
	autoPlay: boolean,
	loop: () => boolean = () => true,
) {
	let clock: Clip | undefined
	let playing = false
	let disposed = false
	let generation = 0
	function report() {
		if (!disposed && clock) update(playing, clock.currentTime, clock.duration)
	}
	function pause() {
		generation++
		playing = false
		for (const clip of clips) clip.pause()
		report()
	}
	function position(time: number) {
		for (const clip of clips) clip.currentTime = Math.min(time, clip.duration)
	}
	function play() {
		if (!clock || disposed) return
		if (clock.ended || clock.currentTime >= clock.duration - 0.02) position(0)
		playing = true
		const turn = ++generation
		for (const clip of clips) {
			if (clip.currentTime >= clip.duration) continue
			void clip.play().catch(() => {
				if (turn === generation) pause()
			})
		}
		report()
	}
	function tick() {
		if (!clock || !playing) return
		for (const clip of clips) {
			if (clip === clock) continue
			const time = Math.min(clock.currentTime, clip.duration)
			if (Math.abs(clip.currentTime - time) > 0.08) clip.currentTime = time
		}
		report()
	}
	function end() {
		if (loop()) play()
		else pause()
	}
	function ready() {
		if (
			clock ||
			clips.some((c) => !Number.isFinite(c.duration) || c.duration <= 0)
		)
			return
		clock = clips.reduce((a, b) => (a.duration >= b.duration ? a : b))
		clock.addEventListener('timeupdate', tick)
		clock.addEventListener('ended', end)
		position(0)
		if (autoPlay) play()
		else report()
	}
	for (const clip of clips) clip.addEventListener('loadedmetadata', ready)
	if (clips.length) ready()
	return {
		toggle() {
			if (playing) pause()
			else play()
		},
		seek(time: number, resume = false) {
			if (clock) {
				pause()
				position(time)
				if (resume) play()
				report()
			}
		},
		dispose() {
			disposed = true
			pause()
			clock?.removeEventListener('timeupdate', tick)
			clock?.removeEventListener('ended', end)
			for (const clip of clips)
				clip.removeEventListener('loadedmetadata', ready)
		},
	}
}
