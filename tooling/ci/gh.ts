/** What the GitHub API said, or why it could not be asked. */
export async function gh(path: string): Promise<string> {
	const child = Bun.spawn(['gh', 'api', '--allow-escape-sequences', path], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const [out, error, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	])
	if (code !== 0)
		throw new Error(error.trim().split('\n')[0] || `gh exited ${code}`)
	return out
}

export const read = async <T>(path: string) => JSON.parse(await gh(path)) as T

type Wake = 'event' | 'quiet' | 'lost'

/**
 * `gh event listen` on one pull request. Events only say that something moved,
 * never what, so each one is just a reason to read again; attaching counts as
 * one, because nothing that happened before it is replayed.
 */
export function listen(url: string) {
	let live = true
	let why = ''
	let waiting: ((wake: Wake) => void) | undefined
	let queued = false
	const child = Bun.spawn(
		[
			'gh',
			'event',
			'listen',
			'--follow',
			'--resource',
			url,
			'--event',
			[
				'check_suite.status.changed',
				'state.changed',
				'head.changed',
				'merge_conflict',
			]
				.map((name) => `com.github.pull_request.${name}.v1`)
				.join(','),
		],
		{ stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
	)
	const wake = () => {
		if (waiting) waiting('event')
		else queued = true
	}
	async function lines(
		stream: ReadableStream<Uint8Array>,
		each: (line: string) => void,
	) {
		const decoder = new TextDecoder()
		let rest = ''
		for await (const chunk of stream) {
			const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n')
			rest = parts.pop() ?? ''
			for (const line of parts) if (line.trim()) each(line.trim())
		}
	}
	void lines(child.stdout, wake)
	const said = lines(child.stderr, (line) => {
		if (line.includes('Listening for events')) wake()
		else why ||= line
	})
	void child.exited.then(async (code) => {
		await said
		live = false
		why ||= `gh event listen exited ${code}`
		waiting?.('lost')
	})
	return {
		live: () => live,
		why: () => why,
		/** Until the next event, the stream's end, or `ms`. */
		next(ms: number): Promise<Wake> {
			if (queued) {
				queued = false
				return Promise.resolve('event')
			}
			return new Promise((resolve) => {
				const done = (wake: Wake) => {
					clearTimeout(timer)
					waiting = undefined
					resolve(wake)
				}
				const timer = setTimeout(() => done('quiet'), ms)
				waiting = done
			})
		},
		stop: () => child.kill(),
	}
}
