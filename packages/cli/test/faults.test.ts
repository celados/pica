// Everything that can go wrong at every call to a vendor, one by one, through
// the built CLI. What is held to is what the person gets: nothing paid twice,
// the vendor's own words, and the same script working once the vendor does.
// The expected answers are written here by hand, never read from the code.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { World, type Said } from './world.ts'

const SAID = '7Q'
/** Other work on the machine is not a fault. */
const PATIENCE = 90_000
const root = mkdtempSync(join(tmpdir(), 'pica-faults-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** What the same script does once the vendor works again. */
type After =
	/** It is made, by one request that counts. */
	| 'made'
	/** The vendor judged this very request: that stays. */
	| 'refused'
	/** It may have been paid for, and the vendor lists no requests. */
	| 'by hand'
	/** It may have been paid for; Pica keeps looking for it in the vendor's list. */
	| 'looked for'

/** Words that are a program's, never a person's. */
const LEAKS =
	/undefined|\[object|NaN|TypeError|at .*\.ts:\d|is not an object|JSON Parse|verbose: true/u

const BRIEFLY = { PICA_WAIT_SECONDS: '2' }
/** The time was over, and nothing had gone wrong yet. */
const TOO_EARLY =
	/message: "?(?:Not finished yet\.|Not sent yet: this run had no time left for it\.)"?$/mu

/**
 * Runs until the fault was met. On a busy machine the first two seconds may end
 * before the call that breaks: going on is what a person would do, and costs nothing.
 */
async function meet(w: World, env: Record<string, string> = {}) {
	for (let seconds = 2; ; seconds *= 2) {
		const said = await w.pica('run', {
			...env,
			PICA_WAIT_SECONDS: String(seconds),
		})
		if (!TOO_EARLY.test(said.text) || seconds > 16) return said
	}
}

async function hold(
	w: World,
	broken: Said,
	expected: {
		after: After
		sent: boolean
		/** False when the vendor said nothing that could be repeated. */
		words?: boolean
	},
) {
	expect(broken.code, broken.text).not.toBe(0)
	if (expected.words !== false) expect(broken.text).toContain(SAID)
	expect(broken.text).toMatch(/message: ["']?\w/u)
	expect(broken.text).not.toMatch(TOO_EARLY)
	expect(broken.text).toMatch(/hint/u)
	expect(broken.text).not.toMatch(LEAKS)
	const before = w.paid
	expect(before, broken.text).toBe(expected.sent ? 1 : 0)
	if (!expected.sent) expect(broken.text).not.toMatch(/already paid/iu)

	w.fal.fault = null
	const healthy = await w.pica(
		'run',
		expected.after === 'looked for' ? BRIEFLY : {},
	)
	switch (expected.after) {
		case 'made':
			expect(healthy.code, healthy.text).toBe(0)
			break
		case 'refused':
			expect(healthy.text).toContain('JOB_FAILED')
			expect(healthy.text).toContain(SAID)
			expect(w.paid).toBe(before)
			break
		case 'by hand':
			expect(healthy.text).toContain('CHECK_BY_HAND')
			expect(w.paid).toBe(before)
			break
		case 'looked for':
			expect(healthy.text).toContain('UNKNOWN_SUBMIT')
			if (expected.words !== false) expect(healthy.text).toContain(SAID)
			expect(w.paid).toBe(before)
			break
		default: {
			const _exhaustive: never = expected.after
			return _exhaustive
		}
	}
}

/** What an HTTP service may answer instead, each with its own words but for one. */
const ANSWERS: Record<string, () => Response | 'cut'> = {
	401: () => Response.json({ detail: `who are you ${SAID}` }, { status: 401 }),
	403: () => Response.json({ detail: `no balance ${SAID}` }, { status: 403 }),
	404: () => Response.json({ detail: `no such ${SAID}` }, { status: 404 }),
	422: () =>
		Response.json(
			{ detail: [{ loc: ['body', 'prompt'], msg: `not this ${SAID}` }] },
			{ status: 422 },
		),
	429: () => Response.json({ detail: `too many ${SAID}` }, { status: 429 }),
	500: () => Response.json({ detail: `broken ${SAID}` }, { status: 500 }),
	'503 page': () =>
		new Response(`<html><body>down ${SAID}</body></html>`, {
			status: 503,
			headers: { 'content-type': 'text/html' },
		}),
	'200 page': () =>
		new Response(`<html><body>sign in ${SAID}</body></html>`, {
			headers: { 'content-type': 'text/html' },
		}),
	'200 odd': () => Response.json({ nothing: SAID }),
	'200 empty': () => new Response(''),
	206: () => new Response(SAID, { status: 206 }),
	cut: () => 'cut',
}
const PIXEL = readFileSync(join(import.meta.dir, 'pixel.png'))
/** For a file: as it starts, and no more of it. */
const ofFile = (how: string, answer: () => Response | 'cut') =>
	how === '206'
		? () => new Response(PIXEL.subarray(0, 40), { status: 206 })
		: answer

describe('Higgsfield', () => {
	const HOWS = [
		'mutters',
		'refuses',
		'down',
		'changed',
		'away',
		'signed-out',
		'cut',
		'dies',
		'babbles',
	] as const
	const BEFORE_THE_GATE = [
		'estimate_image_cost',
		'media_upload',
		'media_confirm',
	]
	/** Once sent, only an answer that says "not taken" is one. */
	const ON_GENERATE: Record<(typeof HOWS)[number], After> = {
		mutters: 'by hand',
		refuses: 'refused',
		down: 'by hand',
		changed: 'made',
		away: 'made',
		'signed-out': 'made',
		cut: 'by hand',
		dies: 'by hand',
		babbles: 'by hand',
	}
	const open = (name: string) =>
		new World(root, `hf-${name}`, {
			config: "providers: [higgsfield({ account: 'one', usdPerCredit: 0.04 })]",
			script: `const job = await generate('hf:trace', { prompt: 'a boat', medias: [{ role: 'image', value: file('./in.png') }] })
await job.pull('./out')
job`,
		})

	for (const tool of BEFORE_THE_GATE)
		for (const how of HOWS)
			test.concurrent(
				`${tool} ${how}`,
				async () => {
					using w = open(`${tool}-${how}`)
					const env = { PICA_TEST_HF_FAULT: `${tool} ${how}` }
					// Its answer carries nothing Pica needs: an odd one is no failure.
					if (tool === 'media_confirm' && how === 'babbles') {
						const fine = await w.pica('run', env)
						expect(fine.code, fine.text).toBe(0)
						return
					}
					if (tool === 'estimate_image_cost') {
						const plan = await w.pica('plan', env)
						expect(plan.text).toContain(SAID)
						expect(plan.text).not.toMatch(LEAKS)
					}
					const broken = await meet(w, env)
					await hold(w, broken, {
						after: 'made',
						sent: false,
						words: how !== 'babbles' || tool === 'estimate_image_cost',
					})
					expect(w.paid).toBe(1)
				},
				PATIENCE,
			)

	for (const how of HOWS)
		test.concurrent(
			`generate_image ${how}`,
			async () => {
				using w = open(`generate-${how}`)
				const env = { PICA_TEST_HF_FAULT: `generate_image ${how}` }
				await hold(w, await meet(w, env), {
					after: ON_GENERATE[how],
					sent: true,
					words: how !== 'babbles',
				})
			},
			PATIENCE,
		)

	for (const how of HOWS)
		test.concurrent(
			`job_status ${how}`,
			async () => {
				using w = open(`status-${how}`)
				const env = { PICA_TEST_HF_FAULT: `job_status ${how}` }
				await hold(w, await meet(w, env), {
					after: 'made',
					sent: true,
					words: how !== 'babbles',
				})
				expect(w.paid).toBe(1)
			},
			PATIENCE,
		)

	// Its files come and go over HTTP, apart from its tools.
	for (const [call, at] of Object.entries({
		put: /^PUT v3\.fal\.media/u,
		download: /^GET v3\.fal\.media/u,
	}))
		for (const [how, answer] of Object.entries(ANSWERS))
			test.concurrent(
				`${call} ${how}`,
				async () => {
					using w = open(`${call}-${how}`)
					w.fal.fault = {
						at,
						answer: call === 'download' ? ofFile(how, answer) : answer,
					}
					// What was put is not read again: any 2xx is as good as another.
					const taken = call === 'put' && /^2/u.test(how)
					const broken = await (taken ? w.pica('run') : meet(w))
					if (taken) {
						expect(broken.code, broken.text).toBe(0)
						expect(w.paid).toBe(1)
						return
					}
					await hold(w, broken, {
						after: 'made',
						sent: call === 'download',
						words: false,
					})
					expect(w.paid).toBe(1)
				},
				PATIENCE,
			)
})

describe('fal', () => {
	type Expected = {
		after: After
		sent: boolean
		/** False when the answer said nothing that could be repeated. */
		words?: boolean
	}
	const fine = 'fine'
	const unsent: Expected = { after: 'made', sent: false }
	const sent: Expected = { after: 'made', sent: true }
	const lookedFor: Expected = { after: 'looked for', sent: true }
	const refused: Expected = { after: 'refused', sent: true }
	const silent = (each: Expected): Expected => ({ ...each, words: false })

	/** Each call, and what a person gets for each answer (`ANSWERS`). */
	const CALLS: Record<
		string,
		{ at: RegExp; gives: Record<string, Expected | typeof fine> }
	> = {
		// Without a live price the catalog's one is used, as an estimate.
		price: {
			at: /^GET api\.fal\.ai\/.*pricing/u,
			gives: {
				401: unsent,
				403: unsent,
				404: unsent,
				422: unsent,
				429: fine,
				500: fine,
				'503 page': fine,
				'200 page': fine,
				'200 odd': fine,
				'200 empty': fine,
				206: fine,
				cut: fine,
			},
		},
		upload: {
			at: /^POST rest\.fal\.ai/u,
			gives: {
				401: unsent,
				403: unsent,
				404: unsent,
				422: unsent,
				429: unsent,
				500: unsent,
				'503 page': unsent,
				'200 page': unsent,
				'200 odd': unsent,
				'200 empty': silent(unsent),
				206: unsent,
				cut: silent(unsent),
			},
		},
		put: {
			at: /^PUT v3\.fal\.media/u,
			gives: {
				401: unsent,
				403: unsent,
				404: unsent,
				422: unsent,
				429: unsent,
				500: unsent,
				'503 page': unsent,
				// It says that it has the bytes; nothing else in it is needed.
				'200 page': fine,
				'200 odd': fine,
				'200 empty': fine,
				206: fine,
				cut: silent(unsent),
			},
		},
		// Only a 4xx says that the request was not taken.
		submit: {
			at: /^POST queue\.fal\.run/u,
			gives: {
				401: sent,
				403: sent,
				404: refused,
				422: refused,
				429: sent,
				500: lookedFor,
				'503 page': lookedFor,
				'200 page': lookedFor,
				'200 odd': lookedFor,
				'200 empty': silent(lookedFor),
				206: lookedFor,
				cut: silent(lookedFor),
			},
		},
		status: {
			at: /^GET queue\.fal\.run\/.*\/status$/u,
			gives: {
				401: sent,
				403: sent,
				404: sent,
				422: sent,
				429: sent,
				500: sent,
				'503 page': sent,
				'200 page': sent,
				'200 odd': sent,
				'200 empty': silent(sent),
				206: sent,
				cut: silent(sent),
			},
		},
		result: {
			at: /^GET queue\.fal\.run\/.*\/req_\d+$/u,
			gives: {
				401: sent,
				403: sent,
				404: sent,
				// This is how fal tells that the job itself failed.
				422: refused,
				429: sent,
				500: sent,
				'503 page': sent,
				'200 page': sent,
				// A result is the model's own; one without files is no fault.
				'200 odd': fine,
				'200 empty': silent(sent),
				206: sent,
				cut: silent(sent),
			},
		},
		download: {
			at: /^GET v3\.fal\.media/u,
			gives: {
				401: silent(sent),
				403: silent(sent),
				404: silent(sent),
				422: silent(sent),
				429: silent(sent),
				500: silent(sent),
				'503 page': silent(sent),
				'200 page': sent,
				'200 odd': sent,
				'200 empty': silent(sent),
				206: silent(sent),
				cut: silent(sent),
			},
		},
	}
	/** Turned away at the door, so the same script sends again and pays once. */
	const AGAIN = new Set(['submit 401', 'submit 403', 'submit 429'])

	for (const [call, { at, gives }] of Object.entries(CALLS))
		for (const [how, answer] of Object.entries(ANSWERS))
			test.concurrent(
				`${call} ${how}`,
				async () => {
					using w = new World(root, `fal-${call}-${how}`, {
						script: `const job = await generate('fal:acme/edit', { prompt: 'a boat', image_url: file('./in.png') })
await job.pull('./out')
job`,
					})
					w.fal.fault = {
						at,
						answer: call === 'download' ? ofFile(how, answer) : answer,
					}
					const expected = gives[how]!
					const broken = await meet(w)
					if (expected === fine) {
						expect(broken.code, broken.text).toBe(0)
						expect(broken.text).not.toMatch(LEAKS)
						expect(w.paid).toBe(1)
						return
					}
					await hold(w, broken, expected)
					expect(w.paid).toBe(AGAIN.has(`${call} ${how}`) ? 2 : 1)
				},
				PATIENCE,
			)

	for (const how of [
		'500',
		'503 page',
		'200 page',
		'200 odd',
		'200 empty',
		'cut',
	])
		test.concurrent(
			`submit ${how}, but it was taken`,
			async () => {
				using w = new World(root, `fal-taken-${how}`, {
					script: "await generate('fal:acme/draw', { prompt: 'a boat' })",
				})
				w.fal.garble = ANSWERS[how]!
				const found = await w.pica('run')
				expect(found.code, found.text).toBe(0)
				expect(w.paid).toBe(1)
			},
			PATIENCE,
		)
})
