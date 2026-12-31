/** The entire public view. The browser never receives a filesystem path to open. */
export type Media = {
	hash: string
	type: string
	bytes: number | null
	ratio: number | null
	fps: number | null
}

export type Output = Media & { pointer: string }
export type Version = { label: string; formats: [Output, ...Output[]] }
export type Candidate = {
	scope: string
	versions: Version[]
	attachments: Output[]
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
	typical: number | null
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
	outputs: Candidate[]
	attachments: Output[]
	text: string | null
}

export type Snapshot = {
	name: string
	command: 'plan' | 'run'
	code: string
	source: {
		index: number
		start: number
		end: number
		line: number
		title: string | null
		fresh: boolean
	}[]
	latest: string | null
	status: 'running' | 'killed' | 'done' | 'error' | 'budget' | 'interrupted'
	stopped: { line: number | null; step: number } | null
	budget: number
	inputs: Input[]
	steps: Step[]
	review: Review | null
	earlier: Mark[]
	reviewOn: string | null
}

export type Mark = {
	seq: number
	pointer: string | null
	verdict: 'pick' | 'drop' | null
	note: string | null
}
export type Review = {
	id: string
	revision: number
	handedAt: number | null
	takenAt: number | null
	marks: Mark[]
}
export type Edit =
	| ({ kind: 'mark' } & Mark)
	| { kind: 'hand' }
	| { kind: 'withdraw' }
