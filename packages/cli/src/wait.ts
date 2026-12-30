/** How long one command waits for results, below the two minutes agents allow. */
const WAIT_MS = 85_000

export const waitMs = () => {
	const seconds = Number(process.env.PICA_WAIT_SECONDS)
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : WAIT_MS
}
