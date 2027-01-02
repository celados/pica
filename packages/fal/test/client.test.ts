import { beforeAll, describe, expect, test } from 'bun:test'

import {
	billingEvents,
	submit,
	uploadToFalStorage,
	verifyWebhook,
} from '../src/client.ts'

const KEY = 'a-very-secret-key'

const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString('hex')

describe('a webhook is believed only when fal signed it', () => {
	const body = new TextEncoder().encode('{"request_id":"r1","status":"OK"}')
	const now = Date.parse('2027-01-03T00:00:00Z')
	let ours: CryptoKeyPair
	let other: CryptoKeyPair

	const pair = async () =>
		(await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
			'sign',
			'verify',
		])) as unknown as CryptoKeyPair
	beforeAll(async () => {
		ours = await pair()
		other = await pair()
	})
	const keysOf = async (...pairs: CryptoKeyPair[]) => ({
		keys: await Promise.all(
			pairs.map(async (each) => ({
				x: Buffer.from(
					await crypto.subtle.exportKey('raw', each.publicKey),
				).toString('base64url'),
			})),
		),
	})
	const delivery = async (
		signer: CryptoKeyPair,
		change: Record<string, string | null> = {},
		at = now / 1000,
	) => {
		const digest = hex(await crypto.subtle.digest('SHA-256', body))
		const message = ['r1', 'u1', String(at), digest].join('\n')
		const signature = hex(
			await crypto.subtle.sign(
				'Ed25519',
				signer.privateKey,
				new TextEncoder().encode(message),
			),
		)
		const headers = new Headers({
			'x-fal-webhook-request-id': 'r1',
			'x-fal-webhook-user-id': 'u1',
			'x-fal-webhook-timestamp': String(at),
			'x-fal-webhook-signature': signature,
		})
		for (const [name, value] of Object.entries(change))
			if (value === null) headers.delete(`x-fal-webhook-${name}`)
			else headers.set(`x-fal-webhook-${name}`, value)
		return { headers }
	}

	test('signed by fal', async () => {
		// One that is not ours comes first: each key must be tried.
		const keys = await keysOf(other, ours)
		let reads = 0
		const get = async () => {
			reads += 1
			return Response.json(keys)
		}
		expect(await verifyWebhook(await delivery(ours), body, now, get)).toBe(true)
		expect(await verifyWebhook(await delivery(ours), body, now, get)).toBe(true)
		expect(reads).toBe(1)
	})

	test('anything else is not', async () => {
		const get = async () => Response.json(await keysOf(ours))
		const stranger = await pair()
		const old = now / 1000 - 3600
		const cases = {
			'another signer': await delivery(stranger),
			'another request': await delivery(ours, { 'request-id': 'r2' }),
			'another user': await delivery(ours, { 'user-id': 'u2' }),
			'another time': await delivery(ours, {
				timestamp: String(now / 1000 + 1),
			}),
			'an old one, sent again': await delivery(ours, {}, old),
			'one from the future': await delivery(ours, {}, now / 1000 + 3600),
			'no request id': await delivery(ours, { 'request-id': null }),
			'no user': await delivery(ours, { 'user-id': null }),
			'no time': await delivery(ours, { timestamp: null }),
			'no signature': await delivery(ours, { signature: null }),
			'no hex': await delivery(ours, { signature: 'zz' }),
		}
		const believed = await Promise.all(
			Object.entries(cases).map(async ([name, each]) =>
				(await verifyWebhook(each, body, now, get)) ? name : null,
			),
		)
		expect(believed.filter(Boolean)).toEqual([])
		const changed = new TextEncoder().encode('{"request_id":"r1"}')
		expect(await verifyWebhook(await delivery(ours), changed, now, get)).toBe(
			false,
		)
	})
})

describe('what fal billed', () => {
	const row = (id: string, more: object) => ({ request_id: id, ...more })
	const read = async (answers: readonly (() => Response)[]) => {
		const asked: URL[] = []
		const result = await billingEvents(KEY, ['a', 'b'], new Date(0), {
			fetch: async (input) => {
				asked.push(new URL(String(input)))
				return (answers[asked.length - 1] ?? answers.at(-1)!)()
			},
		})
		return { asked, result }
	}

	test('every page, in whole nano-dollars, and nothing it cannot read', async () => {
		const { asked, result } = await read([
			() =>
				Response.json({
					billing_events: [
						row('a', {
							cost_estimate_nano_usd: 5,
							unit: 'images',
							quantity: 2,
						}),
						row('b', { cost_total: 0.25 }),
						row('c', { cost_total: -1 }),
						row('d', {}),
						{ cost_total: 1 },
						null,
					],
					has_more: true,
					next_cursor: 'two',
				}),
			() =>
				Response.json({
					billing_events: [row('e', { cost_estimate_nano_usd: 0 })],
				}),
		])
		expect(result).toEqual({
			kind: 'events',
			complete: true,
			events: [
				{ requestId: 'a', nanoUsd: 5, unit: 'images', quantity: 2 },
				{ requestId: 'b', nanoUsd: 250_000_000, unit: null, quantity: null },
				{ requestId: 'e', nanoUsd: 0, unit: null, quantity: null },
			],
		})
		expect(asked.map((url) => url.searchParams.get('cursor'))).toEqual([
			null,
			'two',
		])
		expect(asked[0]!.searchParams.getAll('request_id')).toEqual(['a', 'b'])
	})

	test('a list that was not read to its end is not called whole', async () => {
		const endless = await read([
			() => Response.json({ has_more: true, next_cursor: 'again' }),
		])
		expect(endless.result).toMatchObject({ complete: false })
		expect(endless.asked.length).toBeLessThan(20)
		const lost = await read([() => Response.json({ has_more: true })])
		expect(lost.result).toMatchObject({ complete: false })
		expect(lost.asked).toHaveLength(1)
	})

	test.each([
		[401, 'account'],
		[403, 'account'],
		[400, 'rejected'],
		[429, 'no_answer'],
		[500, 'no_answer'],
	])('HTTP %i is %s', async (status, kind) => {
		const { result } = await read([
			() => Response.json({ detail: `it is ${KEY}` }, { status }),
		])
		expect(result.kind).toBe(kind as never)
		expect(JSON.stringify(result)).not.toContain(KEY)
	})

	test('a read that breaks is no answer', async () => {
		const { result } = await read([
			() => {
				throw new Error(`reset ${KEY}`)
			},
		])
		expect(result).toEqual({
			kind: 'no_answer',
			reason: 'reset [REDACTED]',
		})
	})
})

describe('a file too large for one piece', () => {
	const size = 91 * 1024 * 1024
	const upload = async (answer: (part: number) => Response) => {
		const pieces: Uint8Array[] = []
		let completed: unknown = null
		const result = uploadToFalStorage(
			KEY,
			{
				sha256: 'a'.repeat(64),
				bytes: new Uint8Array(size).fill(7),
				contentType: 'video/mp4',
			},
			{
				fetch: async (input, init) => {
					const url = new URL(String(input))
					if (url.pathname.endsWith('/initiate-multipart'))
						return Response.json({
							upload_url: 'https://v3.fal.media/up/1?sig=s',
							file_url: 'https://v3.fal.media/1.mp4',
						})
					expect(url.searchParams.get('sig')).toBe('s')
					if (url.pathname.endsWith('/complete')) {
						completed = JSON.parse(String(init?.body))
						return new Response('')
					}
					pieces.push(init?.body as Uint8Array)
					return answer(Number(url.pathname.split('/').at(-1)))
				},
			},
		)
		return { result: await result, pieces, completed }
	}

	test('arrives whole, each piece named by what came back for it', async () => {
		const { result, pieces, completed } = await upload((part) =>
			part % 2 === 0
				? Response.json({ etag: `e${part}` })
				: new Response('', { headers: { etag: `e${part}` } }),
		)
		expect(result).toEqual({ ok: true, url: 'https://v3.fal.media/1.mp4' })
		expect(pieces.length).toBeGreaterThan(1)
		expect(pieces.reduce((sum, each) => sum + each.byteLength, 0)).toBe(size)
		expect(completed).toEqual({
			parts: pieces.map((_, index) => ({
				partNumber: index + 1,
				etag: `e${index + 1}`,
			})),
		})
	})

	test('a piece that did not arrive is not passed over', async () => {
		await expect(
			upload(() => new Response('', { status: 500 })),
		).rejects.toThrow()
		await expect(upload(() => new Response(''))).rejects.toThrow('etag')
	})
})

describe('a request sent without the gate', () => {
	test('asks fal to call back, and tells a lost answer from a refusal', async () => {
		let asked = ''
		const taken = await submit(
			KEY,
			'acme/draw',
			{ prompt: 'a' },
			{
				webhookUrl: 'https://example.com/hook?a=1&b=2',
				fetch: async (input) => {
					asked = String(input)
					return Response.json({
						request_id: 'r1',
						status_url: 'https://queue.fal.run/acme/draw/requests/r1/status',
						response_url: 'https://queue.fal.run/acme/draw/requests/r1',
					})
				},
			},
		)
		expect(taken).toMatchObject({ kind: 'accepted', ticket: { id: 'r1' } })
		expect(new URL(asked).searchParams.get('fal_webhook')).toBe(
			'https://example.com/hook?a=1&b=2',
		)
		const lost = await submit(
			KEY,
			'acme/draw',
			{},
			{
				fetch: async () => {
					throw new Error(`reset ${KEY}`)
				},
			},
		)
		expect(lost).toEqual({ kind: 'unknown', reason: 'reset [REDACTED]' })
	})
})
