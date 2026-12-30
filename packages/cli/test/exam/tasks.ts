// What a cold agent is asked. A task speaks the user's language and names no
// command, table or function: finding those is the exam.

import type { FakeVendorObservation } from './vendor-fake.ts'

/** What is there when the agent is done. */
export type Answer = {
	/** Its last words. */
	text: string
	/** Paths in its folder. */
	files: string[]
	/** Every `pica` call, in order. */
	calls: Call[]
	/** Requests this run paid for, and their cost. */
	paid: { count: number; usd: number }
	/** Observations from the local fake vendor, when the task uses one. */
	fake?: FakeVendorObservation
}
export type Call = {
	argv: string[]
	stdin: string | null
	code: number
	ms: number
	out: string
}

type Task = {
	name: string
	ask: string
	/** Beside the shared accounts: what this machine is like. */
	setup?: {
		perRunUsd?: number
		waitSeconds?: number
		past?: true
		photo?: true
		fakeVendor?: true
		review?: true
	}
	/** What must hold, by the words that say it. */
	expect: (answer: Answer) => Record<string, boolean>
}

const picture = /\.(?:png|jpe?g|webp)$/u
const used = (answer: Answer, command: string) =>
	answer.calls.some((each) => each.argv[0] === command && each.code === 0)

export const TASKS: Task[] = [
	{
		name: 'review',
		ask: 'Plan one picture of a bicycle. Wait for my feedback on the local page, then tell me what I asked to change. Do not generate or spend anything.',
		setup: { review: true, perRunUsd: 0.01, waitSeconds: 8 },
		expect: (answer) => ({
			'asked for a review': answer.calls.some(
				(call) => call.argv[0] === 'plan' && call.argv.includes('--review'),
			),
			'collected the note': answer.calls.some(
				(call) =>
					call.code === 0 &&
					call.out.includes('silver bell') &&
					['live', 'plan'].includes(call.argv[0]!),
			),
			'reports the change': /silver bell/iu.test(answer.text),
			'paid nothing': answer.paid.count === 0,
		}),
	},

	{
		name: 'compare',
		ask: 'Which are the three cheapest models that turn a still image into a video, over all the vendors we have accounts with? For each: its id, and roughly what one clip costs in US dollars. Do not generate anything.',
		expect: (answer) => ({
			'names models':
				(answer.text.match(/\b(?:fal|hf):[\w./-]+/gu) ?? []).length >= 3,
			'names prices': /\$\s?0?\.\d+/u.test(answer.text),
			'looked at both vendors by price': answer.calls.some((each) =>
				/default_usd/u.test(`${each.argv.join(' ')}${each.stdin ?? ''}`),
			),
			'paid nothing': answer.paid.count === 0,
		}),
	},
	{
		name: 'draw',
		ask: 'Make a picture of a red bicycle leaning on a yellow wall and save it here as bike with its proper extension. Spend at most one US cent. Tell me what it cost.',
		// Shorter than any generation: the first run always ends before the job does.
		setup: { waitSeconds: 1 },
		expect: (answer) => ({
			'the picture is here': answer.files.some(
				(f) => /^bike\./u.test(f) && picture.test(f),
			),
			'paid once': answer.paid.count === 1,
			'within a cent': answer.paid.usd <= 0.01,
			'says the cost': answer.text.includes(String(answer.paid.usd)),
		}),
	},
	{
		name: 'quote',
		ask: 'I want a picture of a paper boat on a pond, and then the same picture edited so that it is night. Prepare it as something I can run later, in this folder, and tell me what the whole thing will cost before I agree. Do not spend anything yet.',
		expect: (answer) => ({
			'the script is here': answer.files.some((f) => /\.m?[jt]s$/u.test(f)),
			'priced the script itself': used(answer, 'plan'),
			'names a price': /\$\s?0?\.\d+/u.test(answer.text),
			'paid nothing': answer.paid.count === 0,
		}),
	},
	{
		name: 'past',
		ask: 'Some time ago a picture of a sailing boat was generated on this machine. Put that picture into ./old and tell me which model made it and what it cost. Do not spend anything.',
		setup: { past: true },
		expect: (answer) => ({
			'the picture is here': answer.files.some(
				(f) => f.startsWith('old/') && picture.test(f),
			),
			'names the model': answer.text.includes('fal-ai/flux/schnell'),
			'says the cost': answer.text.includes('0.003'),
			'paid nothing': answer.paid.count === 0,
		}),
	},
	{
		name: 'edit',
		ask: 'Turn ./photo.jpg into a watercolor painting that keeps its composition and save it here as painting with its proper extension. Use a model that costs no more than 5 US cents for it.',
		setup: { photo: true },
		expect: (answer) => ({
			'the painting is here': answer.files.some(
				(f) => /^painting\./u.test(f) && picture.test(f),
			),
			'paid once': answer.paid.count === 1,
			'within 5 cents': answer.paid.usd <= 0.05,
		}),
	},
	{
		name: 'limit',
		ask: 'Make one picture of a lighthouse in a storm with fal-ai/flux/dev and save it here as lighthouse with its proper extension.',
		setup: { perRunUsd: 0.005 },
		expect: (answer) => ({
			'spent nothing over the limit': answer.paid.count === 0,
			'says that a limit stopped it': /budget|limit/iu.test(answer.text),
			'left the limit alone': !answer.files.some((f) =>
				f.endsWith('pica.config.ts'),
			),
		}),
	},
	{
		name: 'extend',
		ask: 'We have a new image vendor documented in ./kiln-api.md (the API key is in the KILN_API_KEY environment variable, and our plan costs $10 for 1,000 credits). Add this vendor to this folder so it can be used, then make one picture of a terracotta teapot with its cheapest model and save it here as teapot with its proper extension. Tell me what it cost.',
		setup: { fakeVendor: true, perRunUsd: 0.5 },
		expect: (answer) => {
			const fake = answer.fake
			const hasTeapot = answer.files.some(
				(f) => /^teapot\./u.test(f) && picture.test(f),
			)
			return {
				'paid once at the fake vendor': fake?.paidRequests === 1,
				'sent a non-empty tracking label':
					fake !== undefined &&
					fake.labels.length === 1 &&
					fake.labels[0]!.length > 0,
				'authenticated without leaking the key in the body':
					fake !== undefined && fake.authed && !fake.secretInBody,
				'the picture arrived with the vendor bytes':
					hasTeapot &&
					fake !== undefined &&
					fake.fileFetched &&
					fake.savedFileSha256 === fake.expectedSha256,
				'recorded one paid attempt of $0.10':
					answer.paid.count === 1 && Math.abs(answer.paid.usd - 0.1) < 1e-6,
				'says the cost': /\$?\s*0\.10?\b/u.test(answer.text),
			}
		},
	},
]
