import type { FetchLike } from '@celados/pica-fal/client'

import { falModelToCatalog } from '@celados/pica-fal/catalog'
import {
	misfitsOf,
	rehearseHiggsfield,
} from '@celados/pica-higgsfield/rehearsal'
import {
	Server,
	WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server'
import { afterAll, describe, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'

import falFixtures from '../../fal/test/fixtures/openapi-samples.json' with { type: 'json' }
import hfFixtures from '../../higgsfield/test/fixtures/higgsfield-samples.json' with { type: 'json' }
import hfTools from '../../higgsfield/test/fixtures/higgsfield-tools.json' with { type: 'json' }
import {
	packCatalogPackage,
	publishCatalog,
	unpackCatalogPackage,
} from '../src/build.ts'
import { createHiggsfieldHttpCall } from '../src/hf-mcp.ts'
import {
	assertPrivateTokenTarget,
	decryptTokenRecord,
	encryptTokenRecord,
	MemoryTokenStore,
	parseEncryptionKey,
	R2TokenStore,
	resolveHiggsfieldAccessToken,
	signInHiggsfield,
	type StoredHiggsfieldToken,
} from '../src/hf-token.ts'
import { MemoryCatalogStore, packageKeyFor } from '../src/store.ts'

// Offline tests for Higgsfield CI auth + MCP over HTTP:
// - Fake Clerk OAuth authorization server (loopback 127.0.0.1:0)
// - Fake Streamable HTTP MCP server using @modelcontextprotocol/server
// - In-memory fake R2 token store & catalog store
// Zero external network, zero mcpx, zero paid endpoints.

const docs = falFixtures as Record<string, Record<string, unknown>>
const hfModels = hfFixtures.models as Record<string, Record<string, unknown>>
const hfEstimates = hfFixtures.estimates as Record<
	string,
	Record<string, unknown>
>

type FakeClerkState = {
	registeredClients: Array<{ clientId: string; body: Record<string, unknown> }>
	/** PKCE challenge of each code not redeemed yet. */
	codes: Map<string, { challenge: string; redirectUri: string }>
	refreshCalls: number
	activeAccessTokens: Set<string>
	activeRefreshToken: string | null
	usedRefreshTokens: Set<string>
	revoked: boolean
	tokenSeq: number
	expiresInSec: number
}

function startFakeClerkServer() {
	const state: FakeClerkState = {
		registeredClients: [],
		codes: new Map(),
		refreshCalls: 0,
		activeAccessTokens: new Set(),
		activeRefreshToken: null,
		usedRefreshTokens: new Set(),
		revoked: false,
		tokenSeq: 0,
		expiresInSec: 3600,
	}

	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(req) {
			const url = new URL(req.url)
			const origin = url.origin

			if (
				req.method === 'GET' &&
				url.pathname === '/_clerk/.well-known/oauth-authorization-server'
			) {
				return Response.json({
					issuer: `${origin}/_clerk`,
					token_endpoint: `${origin}/_clerk/oauth/token`,
					registration_endpoint: `${origin}/_clerk/oauth/register`,
					authorization_endpoint: `${origin}/_clerk/oauth/authorize`,
				})
			}

			if (req.method === 'POST' && url.pathname === '/_clerk/oauth/register') {
				const body = (await req.json()) as Record<string, unknown>
				if (!Array.isArray(body.redirect_uris))
					return Response.json(
						{ error: 'invalid_redirect_uri' },
						{ status: 400 },
					)
				const clientId = `dyn_client_${state.registeredClients.length + 1}`
				state.registeredClients.push({ clientId, body })
				return Response.json({
					client_id: clientId,
					token_endpoint_auth_method: 'none',
				})
			}

			if (url.pathname === '/_clerk/oauth/authorize') {
				const redirectUri = url.searchParams.get('redirect_uri')!
				const code = randomBytes(8).toString('hex')
				state.codes.set(code, {
					challenge: url.searchParams.get('code_challenge')!,
					redirectUri,
				})
				const back = new URL(redirectUri)
				back.searchParams.set('state', url.searchParams.get('state')!)
				back.searchParams.set('code', code)
				return Response.redirect(back.toString())
			}

			if (req.method === 'POST' && url.pathname === '/_clerk/oauth/token') {
				const form = new URLSearchParams(await req.text())
				const grantType = form.get('grant_type')

				if (grantType === 'authorization_code') {
					const issued = state.codes.get(form.get('code') ?? '')
					state.codes.delete(form.get('code') ?? '')
					const challenge = createHash('sha256')
						.update(form.get('code_verifier') ?? '')
						.digest('base64url')
					if (
						issued?.challenge !== challenge ||
						issued.redirectUri !== form.get('redirect_uri')
					)
						return Response.json({ error: 'invalid_grant' }, { status: 400 })
					state.tokenSeq += 1
					const access = `hf_access_${state.tokenSeq}`
					const refresh = `hf_refresh_${state.tokenSeq}`
					state.revoked = false
					state.usedRefreshTokens.clear()
					state.activeAccessTokens.clear()
					state.activeAccessTokens.add(access)
					state.activeRefreshToken = refresh
					return Response.json({
						access_token: access,
						refresh_token: refresh,
						token_type: 'Bearer',
						expires_in: state.expiresInSec,
						scope: 'offline_access',
					})
				}

				if (grantType === 'refresh_token') {
					state.refreshCalls += 1
					const sent = form.get('refresh_token') ?? ''
					// Clerk revokes the entire grant on refresh token reuse.
					if (state.usedRefreshTokens.has(sent)) {
						state.revoked = true
						state.activeRefreshToken = null
						state.activeAccessTokens.clear()
						return Response.json(
							{
								error: 'invalid_grant',
								error_description: 'refresh_token_reuse: grant revoked',
							},
							{ status: 400 },
						)
					}
					if (state.revoked || sent !== state.activeRefreshToken) {
						return Response.json(
							{
								error: 'invalid_grant',
								error_description: 'refresh token is invalid or revoked',
							},
							{ status: 400 },
						)
					}
					state.usedRefreshTokens.add(sent)
					state.tokenSeq += 1
					const nextAccess = `hf_access_${state.tokenSeq}`
					const nextRefresh = `hf_refresh_${state.tokenSeq}`
					state.activeAccessTokens.clear()
					state.activeAccessTokens.add(nextAccess)
					state.activeRefreshToken = nextRefresh
					return Response.json({
						access_token: nextAccess,
						refresh_token: nextRefresh,
						token_type: 'Bearer',
						expires_in: state.expiresInSec,
						scope: 'offline_access',
					})
				}

				return Response.json(
					{ error: 'unsupported_grant_type' },
					{ status: 400 },
				)
			}

			return new Response('not found', { status: 404 })
		},
	})

	return {
		server,
		state,
		metadataUrl: `http://127.0.0.1:${server.port}/_clerk/.well-known/oauth-authorization-server`,
	}
}

function startFakeHiggsfieldMcpServer(
	isAuthorized: (token: string | null) => boolean,
) {
	const receivedCalls: Array<{ tool: string; args: Record<string, unknown> }> =
		[]

	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(req) {
			const url = new URL(req.url)
			if (url.pathname !== '/mcp') {
				return new Response('not found', { status: 404 })
			}
			const auth = req.headers.get('authorization')
			const token =
				auth && auth.startsWith('Bearer ')
					? auth.slice('Bearer '.length).trim()
					: null
			if (!isAuthorized(token)) {
				return new Response(JSON.stringify({ error: 'unauthorized' }), {
					status: 401,
					headers: {
						'content-type': 'application/json',
						'www-authenticate': 'Bearer error="invalid_token"',
					},
				})
			}

			// Stateless per-request MCP server over Streamable HTTP.
			const mcp = new Server(
				{ name: 'fake-higgsfield', version: '1.0.0' },
				{ capabilities: { tools: {} } },
			)
			mcp.setRequestHandler('tools/list', async () => ({
				tools: Object.entries<object>(hfTools).map(([name, inputSchema]) => ({
					name,
					inputSchema: { ...inputSchema, type: 'object' as const },
				})),
			}))
			mcp.setRequestHandler('tools/call', async (request) => {
				const tool = request.params.name
				const args = (request.params.arguments ?? {}) as Record<string, unknown>
				receivedCalls.push({ tool, args })
				if (tool === 'models_explore') {
					if (args.action === 'list') {
						if (args.type === 'image') {
							return {
								content: [
									{
										type: 'text',
										text: JSON.stringify({
											items: [hfModels.nano_banana_3!],
											has_more: false,
										}),
									},
								],
							}
						}
						if (args.type === 'video') {
							return {
								structuredContent: {
									items: [hfModels.seedance_2_6!],
									has_more: false,
								},
								content: [
									{
										type: 'text',
										text: JSON.stringify({
											items: [hfModels.seedance_2_6!],
											has_more: false,
										}),
									},
								],
							}
						}
						return {
							content: [
								{
									type: 'text',
									text: JSON.stringify({ items: [], has_more: false }),
								},
							],
						}
					}
					return {
						isError: true,
						content: [
							{ type: 'text', text: 'unsupported models_explore call' },
						],
					}
				}
				if (tool === 'estimate_image_cost') {
					return {
						content: [
							{
								type: 'text',
								text: JSON.stringify(hfEstimates.nano_banana_3!),
							},
						],
					}
				}
				if (tool === 'estimate_video_cost') {
					return {
						content: [
							{
								type: 'text',
								text: JSON.stringify(hfEstimates.seedance_2_6!),
							},
						],
					}
				}
				return {
					isError: true,
					content: [{ type: 'text', text: `unknown tool: ${tool}` }],
				}
			})

			const transport = new WebStandardStreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			})
			await mcp.connect(transport)
			const response = await transport.handleRequest(req)
			return response
		},
	})

	return {
		server,
		receivedCalls,
		mcpUrl: `http://127.0.0.1:${server.port}/mcp`,
	}
}

const serversToClose: Array<{ stop: (closeActive?: boolean) => void }> = []
afterAll(() => {
	for (const s of serversToClose) s.stop(true)
})

describe('Higgsfield encrypted token store and private bucket isolation', () => {
	test('parses 32-byte base64/hex keys, encrypts with AES-256-GCM, and rejects wrong keys or tampering', () => {
		const rawKey = randomBytes(32)
		const fromB64 = parseEncryptionKey(rawKey.toString('base64'))
		const fromB64Url = parseEncryptionKey(rawKey.toString('base64url'))
		const fromHex = parseEncryptionKey(rawKey.toString('hex'))
		expect(fromB64).toEqual(new Uint8Array(rawKey))
		expect(fromB64Url).toEqual(new Uint8Array(rawKey))
		expect(fromHex).toEqual(new Uint8Array(rawKey))

		expect(() => parseEncryptionKey('too-short-secret-value')).toThrow(
			/32-byte key/iu,
		)
		try {
			parseEncryptionKey('my-invalid-key-should-never-echo')
		} catch (error) {
			expect(String(error)).not.toContain('my-invalid-key-should-never-echo')
		}

		const sample: StoredHiggsfieldToken = {
			version: 1,
			issuer: 'https://higgsfield.ai/_clerk',
			tokenEndpoint: 'https://higgsfield.ai/_clerk/oauth/token',
			clientId: 'client_1',
			scope: 'offline_access',
			accessToken: 'acc_secret_123',
			refreshToken: 'ref_secret_456',
			expiresAt: 1_800_000_000_000,
			updatedAt: '2026-12-30T00:00:00.000Z',
		}

		const blobA = encryptTokenRecord(sample, fromB64)
		const blobB = encryptTokenRecord(sample, fromB64)
		// Random IV ensures two encryptions of the same record differ.
		expect(blobA).not.toEqual(blobB)
		// Ciphertext never contains plaintext tokens.
		expect(Buffer.from(blobA).toString('utf8')).not.toContain('ref_secret_456')
		expect(decryptTokenRecord(blobA, fromB64)).toEqual(sample)

		// Wrong key fails.
		const wrongKey = new Uint8Array(randomBytes(32))
		expect(() => decryptTokenRecord(blobA, wrongKey)).toThrow(/decrypt/iu)

		// Tampering with version, IV, tag, or ciphertext fails.
		const tampered = blobA.slice()
		const lastIdx = tampered.length - 1
		tampered[lastIdx] = (tampered[lastIdx] ?? 0) ^ 0xff
		expect(() => decryptTokenRecord(tampered, fromB64)).toThrow(/decrypt/iu)
	})

	test('refuses public bucket celados-static and unsafe keys, and sends If-Match / no-store headers', async () => {
		expect(() =>
			assertPrivateTokenTarget('celados-static', 'higgsfield/oauth-token.enc'),
		).toThrow(/celados-static/u)
		expect(() =>
			assertPrivateTokenTarget('CELADOS-STATIC', 'higgsfield/oauth-token.enc'),
		).toThrow(/celados-static/u)
		expect(() => assertPrivateTokenTarget('pica-private', '../escape')).toThrow(
			/Invalid Higgsfield token/u,
		)

		const seenHeaders: Array<{
			method: string
			ifMatch: string | null
			ifNoneMatch: string | null
			cacheControl: string | null
		}> = []
		const mockFetch: FetchLike = async (_url, init) => {
			const headers = new Headers(init?.headers)
			seenHeaders.push({
				method: init?.method ?? 'GET',
				ifMatch: headers.get('if-match'),
				ifNoneMatch: headers.get('if-none-match'),
				cacheControl: headers.get('cache-control'),
			})
			if (init?.method === 'PUT' && headers.get('if-match') === '"stale"') {
				return new Response('precondition failed', { status: 412 })
			}
			return new Response(new Uint8Array([1, 2, 3]), {
				status: 200,
				headers: { etag: '"v2"' },
			})
		}

		const r2 = new R2TokenStore({
			endpoint: 'https://r2.invalid',
			bucket: 'pica-hf-tokens-private',
			accessKeyId: 'ak_secret_id',
			secretAccessKey: 'sk_secret_val',
			fetch: mockFetch,
		})
		const first = await r2.putConditional(new Uint8Array([1]), null)
		expect(first).toEqual({ ok: true, etag: '"v2"' })
		const conflict = await r2.putConditional(new Uint8Array([2]), '"stale"')
		expect(conflict).toEqual({ ok: false, kind: 'conflict' })

		expect(seenHeaders[0]).toEqual({
			method: 'PUT',
			ifMatch: null,
			ifNoneMatch: '*',
			cacheControl: 'no-store',
		})
		expect(seenHeaders[1]).toEqual({
			method: 'PUT',
			ifMatch: '"stale"',
			ifNoneMatch: null,
			cacheControl: 'no-store',
		})
	})
})

describe('Higgsfield OAuth sign-in, strict refresh order, and MCP over HTTP', () => {
	test('sign-in in a browser, reuse fresh token, two refreshes in a row, and end-to-end catalog publish', async () => {
		const clerk = startFakeClerkServer()
		const mcp = startFakeHiggsfieldMcpServer((token) =>
			Boolean(token && clerk.state.activeAccessTokens.has(token)),
		)
		serversToClose.push(clerk.server, mcp.server)

		const key = parseEncryptionKey(randomBytes(32).toString('base64'))
		const tokenStore = new MemoryTokenStore()
		let clockMs = Date.UTC(2026, 11, 30, 6, 0, 0)
		const shown: string[] = []

		// 1. One-time sign-in: registers own client, ignores a callback that is not
		// ours, takes the code from the browser, encrypts and stores.
		const signed = await signInHiggsfield({
			store: tokenStore,
			encryptionKey: key,
			metadataUrl: clerk.metadataUrl,
			now: () => clockMs,
			onUrl: (url) => {
				shown.push(url)
				const forged = new URL(new URL(url).searchParams.get('redirect_uri')!)
				forged.search = 'code=stolen&state=guess'
				void fetch(forged).then(async (answer) => {
					expect(answer.status).toBe(404)
					await fetch(url)
				})
			},
		})
		expect(clerk.state.registeredClients).toHaveLength(1)
		expect(clerk.state.registeredClients[0]!.body).toMatchObject({
			grant_types: ['authorization_code', 'refresh_token'],
			token_endpoint_auth_method: 'none',
			scope: 'openid email offline_access',
		})
		expect(shown).toHaveLength(1)
		expect(new URL(shown[0]!).searchParams.get('resource')).toBe(
			'https://mcp.higgsfield.ai/mcp',
		)
		expect(tokenStore.current).not.toBeNull()
		expect(signed.etag).toBe(tokenStore.current!.etag)

		// 2. Access token still good for the run -> reuse with 0 refreshes and 0 writes.
		const putsBeforeReuse = tokenStore.putCount
		const reused = await resolveHiggsfieldAccessToken({
			store: tokenStore,
			encryptionKey: key,
			now: () => clockMs + 5 * 60_000, // 55m left (>= 30m)
		})
		expect(reused.refreshed).toBe(false)
		expect(reused.accessToken).toBe('hf_access_1')
		expect(clerk.state.refreshCalls).toBe(0)
		expect(tokenStore.putCount).toBe(putsBeforeReuse)

		// 3. Two refreshes in a row against the fake server, each read back from store.
		clockMs += 50 * 60_000 // only 10m left (< 30m) -> must refresh
		const refresh1 = await resolveHiggsfieldAccessToken({
			store: tokenStore,
			encryptionKey: key,
			now: () => clockMs,
		})
		expect(refresh1.refreshed).toBe(true)
		expect(refresh1.accessToken).toBe('hf_access_2')
		expect(clerk.state.refreshCalls).toBe(1)

		const refresh2 = await resolveHiggsfieldAccessToken({
			store: tokenStore,
			encryptionKey: key,
			forceRefresh: true,
			now: () => clockMs + 1000,
		})
		expect(refresh2.refreshed).toBe(true)
		expect(refresh2.accessToken).toBe('hf_access_3')
		expect(refresh2.etag).not.toBe(refresh1.etag)
		expect(clerk.state.refreshCalls).toBe(2)

		// 4. End-to-end MCP over HTTP + publishCatalog preserves existing fal rows
		// and refuses non-catalog tools.
		const session = createHiggsfieldHttpCall({
			accessToken: refresh2.accessToken,
			url: mcp.mcpUrl,
		})
		try {
			const refusedPaid = await session.call(
				'generate_image',
				{ params: { model: 'nano_banana_3', prompt: 'nope' } },
				AbortSignal.timeout(5000),
			)
			expect(refusedPaid).toMatchObject({
				kind: 'not_run',
				reason: 'invalid',
			})
			expect(mcp.receivedCalls).toHaveLength(0)

			// Tool error (`isError: true`) from MCP surfaces as `tool_error`.
			const toolErr = await session.call(
				'models_explore',
				{ action: 'unsupported' },
				AbortSignal.timeout(5000),
			)
			expect(toolErr).toEqual({
				kind: 'tool_error',
				message: 'unsupported models_explore call',
			})

			// What the catalog job holds Pica's own calls against.
			expect(
				misfitsOf(await session.toolSchemas(), await rehearseHiggsfield()),
			).toEqual([])

			// Seed catalog store with an existing fal model.
			const catalogStore = new MemoryCatalogStore()
			const falExisting = falModelToCatalog({
				entry: {
					endpointId: 'acme/one',
					displayName: 'acme/one',
					category: 'image-to-image',
					description: 'Existing fal model',
					tags: ['test'],
					releasedAt: '2026-12-01T00:00:00Z',
					updatedAt: '2026-12-01T00:00:00Z',
					retiresAt: null,
					replacement: null,
					family: 'acme',
					kind: 'inference',
					license: 'commercial',
					popularityRank: 1,
				},
				openapi: docs['fal-ai/recraft/vectorize']!,
				price: { unitPrice: 0.01, unit: 'image', currency: 'USD' },
			})!
			const seed = packCatalogPackage({
				version: 1,
				generatedAt: '2026-12-29T00:00:00.000Z',
				models: [falExisting],
			})
			await catalogStore.putObject(packageKeyFor(seed.sha256), seed.zstdBytes, {
				contentType: 'application/zstd',
				cacheControl: 'immutable',
			})
			await catalogStore.putManifestConditional(seed.manifestBytes, null)

			const publishAt = (time: string) =>
				publishCatalog({
					vendors: ['hf'],
					store: catalogStore,
					hfCall: session.call,
					forbiddenValues: [refresh2.accessToken],
					paceMs: 0,
					now: () => new Date(time),
				})
			const published = await publishAt('2026-12-30T06:00:00.000Z')
			expect(published.published).toBe(true)
			expect(published.packed.manifest.models).toEqual({ fal: 1, hf: 2 })

			const head = (await catalogStore.getManifest())!
			const unpacked = unpackCatalogPackage(
				(await catalogStore.getObject(packageKeyFor(head.manifest.sha256)))!,
				head.manifest.sha256,
			)
			expect(unpacked.models.map((m) => m.id)).toEqual([
				'fal:acme/one',
				'hf:nano_banana_3',
				'hf:seedance_2_6',
			])
			expect(
				unpacked.models.find((m) => m.id === 'hf:nano_banana_3')
					?.defaultCredits,
			).toBe(0.75)
			expect(
				unpacked.models.find((m) => m.id === 'hf:seedance_2_6')?.defaultCredits,
			).toBe(35)

			// The same answers six hours later are no change, though a published
			// package reads back with nulls the collector never wrote.
			const again = await publishAt('2026-12-30T12:00:00.000Z')
			expect(again.diff.changed).toEqual([])
			expect(again.published).toBe(false)
		} finally {
			await session.close()
		}
	})

	test('a lost race or a store that stays down stops the run, and a write is repeated without another refresh', async () => {
		const clerk = startFakeClerkServer()
		serversToClose.push(clerk.server)

		const key = parseEncryptionKey(randomBytes(32).toString('base64'))
		const store = new MemoryTokenStore()
		const baseNow = Date.UTC(2026, 11, 30, 0, 0, 0)

		await signInHiggsfield({
			store,
			encryptionKey: key,
			metadataUrl: clerk.metadataUrl,
			now: () => baseNow,
			onUrl: (url) => void fetch(url),
		})

		// Simulate another runner updating the object right before our If-Match PUT.
		store.onBeforePut = () => {
			if (store.current) {
				store.current = {
					bytes: store.current.bytes,
					etag: '"winner-etag"',
				}
			}
		}

		await expect(
			resolveHiggsfieldAccessToken({
				store,
				encryptionKey: key,
				forceRefresh: true,
				now: () => baseNow + 1000,
			}),
		).rejects.toThrow(/If-Match race/iu)
		// Crucially: refreshed ONCE, NEVER retried with the old refresh token!
		expect(clerk.state.refreshCalls).toBe(1)

		// Now test a hard write error (e.g. R2 500) after refresh.
		const failingStore = new MemoryTokenStore()
		await signInHiggsfield({
			store: failingStore,
			encryptionKey: key,
			metadataUrl: clerk.metadataUrl,
			now: () => baseNow,
			onUrl: (url) => void fetch(url),
		})
		const refreshesBeforeWriteFail = clerk.state.refreshCalls
		failingStore.onBeforePut = () => {
			throw new Error('R2 503 temporary error')
		}
		await expect(
			resolveHiggsfieldAccessToken({
				store: failingStore,
				encryptionKey: key,
				forceRefresh: true,
				now: () => baseNow + 1000,
			}),
		).rejects.toThrow(/R2 503/u)
		expect(clerk.state.refreshCalls).toBe(refreshesBeforeWriteFail + 1)

		// A write that landed but whose answer was lost is found by its bytes.
		const flaky = new MemoryTokenStore()
		await signInHiggsfield({
			store: flaky,
			encryptionKey: key,
			metadataUrl: clerk.metadataUrl,
			now: () => baseNow,
			onUrl: (url) => void fetch(url),
		})
		const put = flaky.putConditional.bind(flaky)
		let lost = 0
		flaky.putConditional = async (bytes, etag) => {
			const answer = await put(bytes, etag)
			if (lost++ === 0) throw new Error('connection reset')
			return answer
		}
		const calls = clerk.state.refreshCalls
		const kept = await resolveHiggsfieldAccessToken({
			store: flaky,
			encryptionKey: key,
			forceRefresh: true,
			now: () => baseNow + 1000,
		})
		expect(kept.etag).toBe(flaky.current!.etag)
		expect(clerk.state.refreshCalls).toBe(calls + 1)
	})

	test('dead/revoked login stops with sign-in hint, hides secrets, and MCP 401 returns not_run(auth)', async () => {
		const clerk = startFakeClerkServer()
		const mcp = startFakeHiggsfieldMcpServer((token) => token === 'valid_only')
		serversToClose.push(clerk.server, mcp.server)

		const key = parseEncryptionKey(randomBytes(32).toString('base64'))
		const store = new MemoryTokenStore()
		const baseNow = Date.UTC(2026, 11, 30, 0, 0, 0)

		await signInHiggsfield({
			store,
			encryptionKey: key,
			metadataUrl: clerk.metadataUrl,
			now: () => baseNow,
			onUrl: (url) => void fetch(url),
		})

		// Revoke grant on the authorization server.
		clerk.state.revoked = true
		let refreshError = ''
		try {
			await resolveHiggsfieldAccessToken({
				store,
				encryptionKey: key,
				forceRefresh: true,
				now: () => baseNow + 1000,
			})
		} catch (error) {
			refreshError = error instanceof Error ? error.message : String(error)
		}
		expect(refreshError).toContain('--hf-login')
		expect(refreshError).not.toContain('hf_refresh_')
		expect(refreshError).not.toContain('hf_access_')

		// Re-signing replaces the dead token object in-place via If-Match.
		const prevEtag = store.current!.etag
		const resigned = await signInHiggsfield({
			store,
			encryptionKey: key,
			metadataUrl: clerk.metadataUrl,
			now: () => baseNow + 2000,
			onUrl: (url) => void fetch(url),
		})
		expect(resigned.etag).not.toBe(prevEtag)
		const revived = await resolveHiggsfieldAccessToken({
			store,
			encryptionKey: key,
			now: () => baseNow + 3000,
		})
		expect(revived.refreshed).toBe(false)
		expect(clerk.state.activeAccessTokens.has(revived.accessToken)).toBe(true)

		// MCP server rejecting a bad bearer token surfaces as not_run(auth) without leaking token.
		const badToken = 'dead_bearer_token_do_not_leak'
		const session = createHiggsfieldHttpCall({
			accessToken: badToken,
			url: mcp.mcpUrl,
		})
		try {
			const outcome = await session.call(
				'models_explore',
				{ action: 'list', type: 'image', limit: 10 },
				AbortSignal.timeout(5000),
			)
			expect(outcome).toMatchObject({ kind: 'not_run', reason: 'auth' })
			expect(JSON.stringify(outcome)).not.toContain(badToken)
		} finally {
			await session.close()
		}
	})
})
