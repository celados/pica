/** Silence after which the next event starts a new gesture. */
const GAP = 150
/** How far a gesture travels before it turns a page. */
const TRAVEL = 16
/** How long a swipe may keep speeding up after it turned a page. */
const SETTLE = 300

/**
 * Turns a stream of wheel events into single page turns. A trackpad swipe keeps
 * sending events for a second after the fingers lift: that tail must not turn a
 * second page, while a new swipe during it must.
 */
export function pager() {
	let last = -Infinity,
		x = 0,
		y = 0,
		axis: 'x' | 'y' | undefined,
		spent: number | undefined,
		peak = 0,
		low = 0

	/** The gesture has done its work; the rest of it turns nothing. */
	function hold(dy: number, time: number) {
		last = spent = time
		x = y = 0
		peak = low = Math.abs(dy)
		axis = 'y'
	}
	/** `undefined` is a sideways gesture, which scrolls the gallery by itself. */
	function turn(dx: number, dy: number, time: number): -1 | 0 | 1 | undefined {
		const gap = time - last
		last = time
		const size = Math.abs(dy)
		if (gap > GAP) {
			// A page that is slow to draw can hold events back mid-swipe: what
			// arrives slower than before the pause is still that swipe running out.
			if (gap > 3 * GAP || size >= low) axis = spent = undefined
			// A slow mouse wheel sends a few pixels per notch: let them add up.
			if (gap > 3 * GAP) x = y = 0
		}
		if (spent !== undefined) {
			if (time - spent < SETTLE) {
				peak = Math.max(peak, size)
				low = size
				return 0
			}
			const steady = size >= low && size >= Math.max(peak * 0.9, 4)
			const again = steady || size > low * 2 + 4
			low = Math.min(low, size)
			if (!again) return 0
			spent = undefined
		}
		if (y * dy < 0) y = 0
		x += dx
		y += dy
		// The first pixel or two of a swipe can point anywhere.
		if (!axis && Math.max(Math.abs(x), Math.abs(y)) >= 4)
			axis = Math.abs(x) > Math.abs(y) ? 'x' : 'y'
		if (axis === 'x') return undefined
		if (Math.abs(y) < TRAVEL) return 0
		const step = y > 0 ? 1 : -1
		hold(dy, time)
		return step
	}
	return { turn, hold }
}
