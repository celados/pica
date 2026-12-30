/** The entire public view. The browser never receives a filesystem path to open. */
export type Media = {
	hash: string
	type: string
	bytes: number | null
	ratio: number | null
}

export type Input = { id: string; name: string; media: Media | null }

export type Step = {
	id: string
	parents: string[]
	statement: number | null
	line: number | null
	title: string | null
	model: string
	prompt: string
	parameters: Record<string, string>
	quote: number | null
	reason: string | null
	cost: number | null
	reused: boolean
	started: number | null
	ended: number | null
	state:
		| 'planned'
		| 'waiting'
		| 'running'
		| 'done'
		| 'failed'
		| 'unknown'
		| 'trouble'
	message: string | null
	mayCharge: boolean
	outputs: Media[]
	text: string | null
}

export type Snapshot = {
	name: string
	command: 'plan' | 'run'
	code: string
	latest: string | null
	status: 'running' | 'killed' | 'done' | 'error' | 'budget' | 'interrupted'
	stopped: { line: number | null; step: number } | null
	budget: number
	inputs: Input[]
	steps: Step[]
}
