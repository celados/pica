import type {
	InputFile,
	Polled,
	Provider,
	ProviderRequest,
	Submitted,
	SubmitTurn,
	Ticket,
	Wire,
} from '@celados/pica-core/provider'

import { describe, expect, test } from 'bun:test'

/** What the vendor does with the next paid request. */
type Answer =
	| 'accepts'
	| 'rejects'
	| 'is busy'
	| 'refuses the account'
	/** It takes the request, and the connection breaks. */
	| 'is cut off'
	/** Its own server fails, before or after it took the request. */
	| 'breaks'
	/** A good status around something nobody can read. */
	| 'mumbles'

/** What a read finds: of a request, or of the account. */
type Read = 'waiting' | 'done' | 'failed' | 'unreadable' | 'broken'

/** One vendor, played by a test, behind the provider that is to be checked. */
export type Stage = {
	provider: Provider
	/** A request that names the file, and an equal one with another prompt. */
	request: ProviderRequest
	other: ProviderRequest
	/** What the next paid request meets. */
	answer(next: Answer): void
	/** What the vendor says of everything it took, from now on. */
	read(state: Read): void
	account(state: 'fine' | 'refused' | 'broken'): void
	/** True when lookup matches by unique attempt label (so failed jobs may be claimed). */
	claimsFailed?: boolean
}

export type StageHooks = {
	/** To be called for every paid request, the moment it leaves. */
	onPaid(): void
	/** To be called for every upload. */
	onUpload(): void
	/** The credential of the account; it must never be told to anyone. */
	secret: string
	/** The one file the request names, as `{ $file: sha256 }`. */
	sha256: string
}

const SECRET = 'the-secret-of-this-account'
const BYTES = new TextEncoder().encode('the very bytes of the input file')
const SHA256 = 'c'.repeat(64)

type Log = { paid: number; uploads: number; wires: Wire[]; order: string[] }

function open(create: (hooks: StageHooks) => Stage) {
	const log: Log = { paid: 0, uploads: 0, wires: [], order: [] }
	const stage = create({
		secret: SECRET,
		sha256: SHA256,
		onPaid: () => {
			log.paid += 1
			log.order.push('paid')
		},
		onUpload: () => {
			log.uploads += 1
		},
	})
	const file: InputFile = {
		sha256: SHA256,
		contentType: 'image/png',
		size: BYTES.byteLength,
		open: async () => new Blob([BYTES]).stream(),
	}
	const turn = (about: Partial<SubmitTurn> = {}): SubmitTurn => ({
		attemptId: 'att_1',
		files: { [SHA256]: file },
		signal: new AbortController().signal,
		send: (wire) => {
			log.wires.push(wire)
			log.order.push('gate')
			// Runs as soon as anything is awaited.
			queueMicrotask(() => log.order.push('later'))
		},
		...about,
	})
	const { provider } = stage
	const { signal } = new AbortController()
	const prepare = async (request = stage.request) =>
		stored((await provider.prepare(request, signal)).request)
	return {
		...stage,
		log,
		turn,
		signal,
		prepare,
		submit: async (next: Answer, about?: Partial<SubmitTurn>) => {
			stage.answer(next)
			return await provider.submit(await prepare(), turn(about))
		},
		poll: async (ticket: Ticket) =>
			await provider.poll(stored(log.wires[0]!), stored(ticket), signal),
	}
}

/** As the ledger gives it back, which keeps JSON only. */
const stored = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function expectPlain(value: unknown) {
	expect(stored(value)).toEqual(value as never)
	const text = JSON.stringify(value)
	expect(text).not.toContain(SECRET)
	expect(text).not.toContain('the very bytes')
	expect(text).not.toContain(btoa(new TextDecoder().decode(BYTES)))
}

function ticketOf(submitted: Submitted): Ticket {
	if (submitted.kind !== 'accepted')
		throw new Error(`It was not accepted: ${JSON.stringify(submitted)}`)
	return submitted.ticket
}

function outputsOf(value: unknown): number[] {
	if (Array.isArray(value)) return value.flatMap(outputsOf)
	if (typeof value !== 'object' || value === null) return []
	if ('$output' in value) return [value.$output as number]
	return Object.values(value).flatMap(outputsOf)
}

/**
 * What the executor counts on from every provider, whichever vendor it is for.
 * A new provider passes this before anything is paid through it.
 */
export function providerContract(
	name: string,
	create: (hooks: StageHooks) => Stage,
) {
	describe(`provider contract: ${name}`, () => {
		test('its id is an account of its prefix', () => {
			const { provider } = open(create)
			expect(provider.id).toStartWith(`${provider.prefix}:`)
			expect(provider.id.length).toBeGreaterThan(provider.prefix.length + 1)
			expect(provider.id).not.toContain(SECRET)
		})

		test('prepare is free, uploads nothing, and says the same again', async () => {
			const { provider, request, signal, log } = open(create)
			const first = await provider.prepare(request, signal)
			expectPlain(first)
			expect(await provider.prepare(request, signal)).toEqual(first)
			expect(log).toMatchObject({ paid: 0, uploads: 0 })
			if (!first.price) return
			const { quote } = first.price
			expect(Number.isSafeInteger(quote.nanoUsd)).toBe(true)
			expect(quote.nanoUsd).toBeGreaterThanOrEqual(0)
		})

		test('the gate is passed once, with nothing awaited before the paid request', async () => {
			const { submit, log } = open(create)
			expect((await submit('accepts')).kind).toBe('accepted')
			expect(log.order.slice(0, 2)).toEqual(['gate', 'paid'])
			expect(log).toMatchObject({ paid: 1, uploads: 1 })
			expect(log.wires).toHaveLength(1)
			expectPlain(log.wires[0])
		})

		test('a closed gate sends nothing', async () => {
			const { submit, log } = open(create)
			const closed = new Error('closed')
			const sending = submit('accepts', {
				send: () => {
					throw closed
				},
			})
			await expect(sending).rejects.toBe(closed)
			expect(log.paid).toBe(0)
		})

		test('a file that cannot be read sends nothing', async () => {
			const { submit, log, turn } = open(create)
			const [file] = Object.values(turn().files)
			const files = {
				[SHA256]: {
					...file!,
					open: () => Promise.reject(new Error('the disk is gone')),
				},
			}
			await expect(submit('accepts', { files })).rejects.toThrow('the disk')
			expect(log).toMatchObject({ paid: 0, wires: [] })
		})

		test('an ended turn stops it before the gate, and not after', async () => {
			const early = open(create)
			await expect(
				early.submit('accepts', { signal: AbortSignal.abort() }),
			).rejects.toThrow()
			expect(early.log).toMatchObject({ paid: 0, wires: [] })

			const late = open(create)
			const ending = new AbortController()
			const { send } = late.turn()
			const submitted = await late.submit('accepts', {
				signal: ending.signal,
				send: (wire) => {
					send(wire)
					ending.abort()
				},
			})
			expect(submitted.kind).toBe('accepted')
		})

		test.each<[Answer, Submitted['kind']]>([
			['accepts', 'accepted'],
			['rejects', 'rejected'],
			['is busy', 'busy'],
			['refuses the account', 'account'],
			['is cut off', 'unknown'],
			['breaks', 'unknown'],
			['mumbles', 'unknown'],
		])(
			'a vendor that %s is told as %s, and is sent to once',
			async (next, kind) => {
				const { submit, log } = open(create)
				const submitted = await submit(next)
				expect(submitted.kind).toBe(kind)
				expect(log.paid).toBe(1)
				expectPlain(submitted)
			},
		)

		test.each<[Read, Polled['kind']]>([
			['waiting', 'waiting'],
			['failed', 'failed'],
			['unreadable', 'no_answer'],
			['broken', 'no_answer'],
			['done', 'done'],
		])('a request that reads %s is told as %s', async (state, kind) => {
			const { submit, poll, read, log } = open(create)
			const ticket = ticketOf(await submit('accepts'))
			expectPlain(ticket)
			read(state)
			const polled = await poll(ticket)
			expect(polled.kind).toBe(kind)
			expect(log.paid).toBe(1)
			expect(JSON.stringify(polled)).not.toContain(SECRET)
		})

		test('a read that was cut short says nothing of the request', async () => {
			const { provider, submit, log } = open(create)
			const ticket = ticketOf(await submit('accepts'))
			const polled = await provider.poll(
				log.wires[0]!,
				ticket,
				AbortSignal.abort(),
			)
			expect(polled.kind).toBe('no_answer')
		})

		test('a delivery names each of its files, and its cost can be told', async () => {
			const { provider, request, signal, submit, poll, read } = open(create)
			const ticket = ticketOf(await submit('accepts'))
			read('done')
			const polled = await poll(ticket)
			if (polled.kind !== 'done') throw new Error(polled.kind)
			const { data, files, costNanoUsd, providerUsage } = polled
			expect(files.length).toBeGreaterThan(0)
			const named = [...new Set(outputsOf(data))].sort((a, b) => a - b)
			expect(named).toEqual(files.map((_, at) => at))
			const { price } = await provider.prepare(request, signal)
			const cost =
				costNanoUsd ??
				(price &&
					provider.measure(price, request, {
						files: files.map(() => ({})),
						result: data,
						...(providerUsage ? { providerUsage } : {}),
					}))
			expect(Number.isSafeInteger(cost)).toBe(true)
			expect(cost).toBeGreaterThanOrEqual(0)
		})

		test('a lost answer is settled the way it says', async () => {
			const stage = open(create)
			const { provider, log, signal, read } = stage
			const lost = await stage.submit('is cut off')
			expect(lost.kind).toBe('unknown')
			const wire = stored(log.wires[0]!)
			switch (provider.recover.kind) {
				case 'none':
					return
				case 'resubmit': {
					stage.answer('accepts')
					const again = await provider.submit(
						await stage.prepare(),
						stage.turn(),
					)
					const third = await provider.submit(
						await stage.prepare(),
						stage.turn(),
					)
					expect(third).toEqual(again)
					return
				}
				case 'lookup': {
					const { lookup } = provider.recover
					const sentAt = new Date()
					const found = await lookup(wire, sentAt, signal)
					expect(found).toHaveLength(1)
					expectPlain(found)
					read('done')
					expect((await stage.poll(found[0]!)).kind).toBe('done')
					// Another request is not this one; failed requests are claimed only when matched by unique label.
					stage.answer('accepts')
					await provider.submit(
						await stage.prepare(stage.other),
						stage.turn({ attemptId: 'att_2' }),
					)
					expect(await lookup(wire, sentAt, signal)).toEqual(found)
					read('failed')
					if (stage.claimsFailed) {
						const failedFound = await lookup(wire, sentAt, signal)
						expect(failedFound).toEqual(found)
						expect((await stage.poll(failedFound[0]!)).kind).toBe('failed')
					} else {
						expect(await lookup(wire, sentAt, signal)).toEqual([])
					}
					read('broken')
					await expect(lookup(wire, sentAt, signal)).rejects.toThrow()
					return
				}
				default: {
					const _exhaustive: never = provider.recover
					throw new Error(String(_exhaustive))
				}
			}
		})

		test('the balance is a free read that never throws', async () => {
			const { provider, account, signal, log } = open(create)
			expect((await provider.balance(signal)).kind).toBe('ok')
			account('refused')
			const refused = await provider.balance(signal)
			expect(refused.kind).toBe('account')
			expect(JSON.stringify(refused)).not.toContain(SECRET)
			account('broken')
			expect((await provider.balance(signal)).kind).toBe('no_answer')
			expect((await provider.balance(AbortSignal.abort())).kind).toBe(
				'no_answer',
			)
			expect(log.paid).toBe(0)
		})
	})
}
