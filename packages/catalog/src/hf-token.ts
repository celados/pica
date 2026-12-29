import type { FetchLike } from '@celados/pica-fal/client'

import { isRecord } from '@celados/pica-core/pointer'
import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from 'node:crypto'

import { EXACT_READ_HEADERS, strongEtag } from './store.ts'

// Encrypted OAuth token storage and lifecycle for CI's dedicated Higgsfield
// catalog account. Tokens live in a private R2 bucket (never `celados-static`)
// encrypted with AES-256-GCM. Refresh strictly follows:
//   read (with ETag) -> still good? use it -> else refresh once ->
//   write back with If-Match -> only after write succeeds, return token.
// A lost race or write failure stops immediately; an old refresh token is
// never reused because Clerk revokes the whole grant on reuse.

const DEFAULT_HF_OAUTH_METADATA_URL =
	'https://higgsfield.ai/_clerk/.well-known/oauth-authorization-server'
// What the MCP server asks for in its `www-authenticate` header.
const DEFAULT_HF_OAUTH_SCOPE = 'openid email offline_access'
const DEFAULT_HF_TOKEN_KEY = 'higgsfield/oauth-token.enc'
const DEFAULT_MIN_REMAINING_MS = 30 * 60_000

const HF_RESOURCE = 'https://mcp.higgsfield.ai/mcp'
const SIGN_IN_TIMEOUT_MS = 10 * 60_000
const PUBLIC_STATIC_BUCKET = 'celados-static'
const BLOB_VERSION = 1
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32
const AAD = Buffer.from('pica-hf-token-v1', 'utf8')
const PRESIGN_TTL_SECONDS = 300
const REQUEST_TIMEOUT_MS = 30_000

export type StoredHiggsfieldToken = {
	version: 1
	issuer: string
	tokenEndpoint: string
	clientId: string
	clientSecret?: string
	scope: string
	accessToken: string
	refreshToken: string
	expiresAt: number
	updatedAt: string
}

type StoredTokenObject = {
	bytes: Uint8Array
	etag: string
}

type TokenConditionalPutResult =
	| { ok: true; etag: string }
	| { ok: false; kind: 'conflict' }

type TokenStore = {
	get(signal?: AbortSignal): Promise<StoredTokenObject | null>
	putConditional(
		bytes: Uint8Array,
		expectedEtag: string | null,
		signal?: AbortSignal,
	): Promise<TokenConditionalPutResult>
}

type ResolvedHiggsfieldToken = {
	accessToken: string
	refreshed: boolean
	expiresAt: number
	etag: string
}

function combineSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs)
	return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function sanitizeSecrets(
	text: string,
	secrets: readonly (string | undefined)[],
): string {
	let out = text
	for (const secret of secrets) {
		if (secret && secret.length >= 4) {
			out = out.replaceAll(secret, '[secret]')
		}
	}
	return out
}

/** Rejects the public static bucket and unsafe keys in one place. */
export function assertPrivateTokenTarget(
	bucket: string,
	key: string,
): {
	bucket: string
	key: string
} {
	const cleanBucket = bucket.trim()
	if (!cleanBucket) {
		throw new Error('HF_TOKEN_R2_BUCKET must not be empty.')
	}
	if (cleanBucket.toLowerCase() === PUBLIC_STATIC_BUCKET) {
		throw new Error(
			`Refusing to store Higgsfield OAuth token in public bucket "${PUBLIC_STATIC_BUCKET}"; use a dedicated private R2 bucket.`,
		)
	}
	const cleanKey = key.trim()
	if (
		!cleanKey ||
		cleanKey.startsWith('/') ||
		cleanKey.includes('..') ||
		cleanKey.includes('\\') ||
		cleanKey.includes('//')
	) {
		throw new Error(`Invalid Higgsfield token object key: ${key}`)
	}
	return { bucket: cleanBucket, key: cleanKey }
}

/** Parses a 32-byte AES-256-GCM key from 64-char hex or base64/base64url. */
export function parseEncryptionKey(raw: string): Uint8Array {
	const trimmed = raw.trim()
	if (!trimmed) {
		throw new Error(
			'HF_TOKEN_KEY is required (32-byte key as base64 or 64-char hex; e.g. openssl rand -base64 32).',
		)
	}
	if (/^[0-9a-f]{64}$/iu.test(trimmed)) {
		return new Uint8Array(Buffer.from(trimmed, 'hex'))
	}
	const normalized = trimmed.replace(/-/gu, '+').replace(/_/gu, '/')
	const padded =
		normalized.length % 4 === 0
			? normalized
			: normalized + '='.repeat(4 - (normalized.length % 4))
	if (/^[A-Za-z0-9+/]+=*$/u.test(padded)) {
		const decoded = Buffer.from(padded, 'base64')
		if (decoded.byteLength === KEY_BYTES) {
			return new Uint8Array(decoded)
		}
	}
	throw new Error(
		'HF_TOKEN_KEY must be a 32-byte key encoded as base64 or 64-char hex (e.g. openssl rand -base64 32).',
	)
}

function parseStoredToken(value: unknown): StoredHiggsfieldToken {
	if (!isRecord(value)) {
		throw new Error('Decrypted Higgsfield token payload is not an object.')
	}
	if (value.version !== 1) {
		throw new Error(
			`Unsupported Higgsfield token version: ${String(value.version)}`,
		)
	}
	const issuer = typeof value.issuer === 'string' ? value.issuer.trim() : ''
	const tokenEndpoint =
		typeof value.tokenEndpoint === 'string' ? value.tokenEndpoint.trim() : ''
	const clientId =
		typeof value.clientId === 'string' ? value.clientId.trim() : ''
	const scope = typeof value.scope === 'string' ? value.scope.trim() : ''
	const accessToken =
		typeof value.accessToken === 'string' ? value.accessToken.trim() : ''
	const refreshToken =
		typeof value.refreshToken === 'string' ? value.refreshToken.trim() : ''
	const updatedAt =
		typeof value.updatedAt === 'string' ? value.updatedAt.trim() : ''
	const expiresAt = value.expiresAt
	const clientSecret =
		typeof value.clientSecret === 'string' && value.clientSecret.length > 0
			? value.clientSecret
			: undefined

	if (
		!issuer ||
		!tokenEndpoint ||
		!clientId ||
		!accessToken ||
		!refreshToken ||
		!updatedAt ||
		typeof expiresAt !== 'number' ||
		!Number.isFinite(expiresAt) ||
		expiresAt <= 0
	) {
		throw new Error(
			'Decrypted Higgsfield token payload is missing required fields.',
		)
	}

	return {
		version: 1,
		issuer,
		tokenEndpoint,
		clientId,
		...(clientSecret ? { clientSecret } : {}),
		scope,
		accessToken,
		refreshToken,
		expiresAt,
		updatedAt,
	}
}

/** Encrypts a token record with AES-256-GCM: `[version(1) | iv(12) | tag(16) | ciphertext]`. */
export function encryptTokenRecord(
	record: StoredHiggsfieldToken,
	key: Uint8Array,
): Uint8Array {
	if (key.byteLength !== KEY_BYTES) {
		throw new Error(`AES-256-GCM key must be ${KEY_BYTES} bytes.`)
	}
	const iv = randomBytes(IV_BYTES)
	const cipher = createCipheriv('aes-256-gcm', key, iv)
	cipher.setAAD(AAD)
	const plaintext = Buffer.from(JSON.stringify(record), 'utf8')
	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
	const tag = cipher.getAuthTag()
	const out = new Uint8Array(1 + IV_BYTES + TAG_BYTES + ciphertext.byteLength)
	out[0] = BLOB_VERSION
	out.set(iv, 1)
	out.set(tag, 1 + IV_BYTES)
	out.set(ciphertext, 1 + IV_BYTES + TAG_BYTES)
	return out
}

/** Decrypts and validates an AES-256-GCM token blob. */
export function decryptTokenRecord(
	bytes: Uint8Array,
	key: Uint8Array,
): StoredHiggsfieldToken {
	if (key.byteLength !== KEY_BYTES) {
		throw new Error(`AES-256-GCM key must be ${KEY_BYTES} bytes.`)
	}
	if (bytes.byteLength < 1 + IV_BYTES + TAG_BYTES + 2) {
		throw new Error('Encrypted Higgsfield token blob is truncated.')
	}
	if (bytes[0] !== BLOB_VERSION) {
		throw new Error(`Unsupported encrypted token blob version: ${bytes[0]}`)
	}
	const iv = bytes.subarray(1, 1 + IV_BYTES)
	const tag = bytes.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES)
	const ciphertext = bytes.subarray(1 + IV_BYTES + TAG_BYTES)
	let plaintext: string
	try {
		const decipher = createDecipheriv('aes-256-gcm', key, iv)
		decipher.setAAD(AAD)
		decipher.setAuthTag(tag)
		const buf = Buffer.concat([decipher.update(ciphertext), decipher.final()])
		plaintext = buf.toString('utf8')
	} catch {
		throw new Error(
			'Failed to decrypt Higgsfield token blob (wrong HF_TOKEN_KEY or tampered object).',
		)
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(plaintext)
	} catch {
		throw new Error('Decrypted Higgsfield token blob is not valid JSON.')
	}
	return parseStoredToken(parsed)
}

type R2TokenStoreOptions = {
	endpoint: string
	bucket: string
	key?: string
	accessKeyId: string
	secretAccessKey: string
	fetch?: FetchLike
}

/** Private R2 single-object store with ETag conditional writes (`If-Match`). */
export class R2TokenStore implements TokenStore {
	readonly #client: Bun.S3Client
	readonly #fetch: FetchLike
	readonly #key: string
	readonly #creds: readonly string[]

	constructor(options: R2TokenStoreOptions) {
		const target = assertPrivateTokenTarget(
			options.bucket,
			options.key ?? DEFAULT_HF_TOKEN_KEY,
		)
		this.#key = target.key
		this.#creds = [options.accessKeyId, options.secretAccessKey]
		this.#fetch = options.fetch ?? fetch
		this.#client = new Bun.S3Client({
			endpoint: options.endpoint,
			bucket: target.bucket,
			region: 'auto',
			accessKeyId: options.accessKeyId,
			secretAccessKey: options.secretAccessKey,
		})
	}

	async get(signal?: AbortSignal): Promise<StoredTokenObject | null> {
		const url = this.#client.presign(this.#key, {
			method: 'GET',
			expiresIn: PRESIGN_TTL_SECONDS,
		})
		const response = await this.#fetch(url, {
			method: 'GET',
			headers: EXACT_READ_HEADERS,
			signal: combineSignal(signal, REQUEST_TIMEOUT_MS),
			redirect: 'error',
		})
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {})
			return null
		}
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			throw new Error(
				sanitizeSecrets(
					`Token R2 GET ${this.#key}: HTTP ${response.status} ${text.slice(0, 200)}`,
					this.#creds,
				),
			)
		}
		const etag = strongEtag(response, `Token R2 GET ${this.#key}`)
		return {
			bytes: new Uint8Array(await response.arrayBuffer()),
			etag,
		}
	}

	async putConditional(
		bytes: Uint8Array,
		expectedEtag: string | null,
		signal?: AbortSignal,
	): Promise<TokenConditionalPutResult> {
		const url = this.#client.presign(this.#key, {
			method: 'PUT',
			expiresIn: PRESIGN_TTL_SECONDS,
		})
		const headers: Record<string, string> = {
			'Content-Type': 'application/octet-stream',
			'Cache-Control': 'no-store',
			...(expectedEtag !== null
				? { 'If-Match': expectedEtag }
				: { 'If-None-Match': '*' }),
		}
		const copy = new Uint8Array(bytes.byteLength)
		copy.set(bytes)
		const response = await this.#fetch(url, {
			method: 'PUT',
			headers,
			body: copy,
			signal: combineSignal(signal, REQUEST_TIMEOUT_MS),
			redirect: 'error',
		})
		if (response.status === 412 || response.status === 409) {
			await response.body?.cancel().catch(() => {})
			return { ok: false, kind: 'conflict' }
		}
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			throw new Error(
				sanitizeSecrets(
					`Token R2 conditional PUT ${this.#key}: HTTP ${response.status} ${text.slice(0, 200)}`,
					this.#creds,
				),
			)
		}
		const etag = response.headers.get('etag')?.trim() ?? '"ok"'
		return { ok: true, etag }
	}
}

/** In-memory fake `TokenStore` with exact `If-Match` / `If-None-Match` ETag semantics. */
export class MemoryTokenStore implements TokenStore {
	current: StoredTokenObject | null = null
	putCount = 0
	/** Hook invoked immediately before conditional PUT (for race and failure tests). */
	onBeforePut?: () => void

	#etagOf(bytes: Uint8Array): string {
		return `"${createHash('md5').update(bytes).digest('hex')}"`
	}

	async get(): Promise<StoredTokenObject | null> {
		if (!this.current) return null
		return { bytes: this.current.bytes.slice(), etag: this.current.etag }
	}

	async putConditional(
		bytes: Uint8Array,
		expectedEtag: string | null,
	): Promise<TokenConditionalPutResult> {
		this.putCount += 1
		this.onBeforePut?.()
		if (expectedEtag === null) {
			if (this.current !== null) return { ok: false, kind: 'conflict' }
		} else {
			if (this.current === null || this.current.etag !== expectedEtag) {
				return { ok: false, kind: 'conflict' }
			}
		}
		const copy = bytes.slice()
		const etag = this.#etagOf(copy)
		this.current = { bytes: copy, etag }
		return { ok: true, etag }
	}
}

type OAuthServerMetadata = {
	issuer: string
	tokenEndpoint: string
	registrationEndpoint: string
	authorizationEndpoint: string
}

function needStringField(
	record: Record<string, unknown>,
	field: string,
	context: string,
): string {
	const value = record[field]
	if (typeof value !== 'string' || !value.trim()) {
		throw new Error(`${context}: missing "${field}"`)
	}
	return value.trim()
}

async function discoverAuthServer(
	metadataUrl: string,
	fetchImpl: FetchLike,
	signal?: AbortSignal,
): Promise<OAuthServerMetadata> {
	const response = await fetchImpl(metadataUrl, {
		method: 'GET',
		headers: { accept: 'application/json' },
		signal: combineSignal(signal, REQUEST_TIMEOUT_MS),
		redirect: 'error',
	})
	if (!response.ok) {
		const text = await response.text().catch(() => '')
		throw new Error(
			`OAuth metadata discovery failed (${response.status}): ${text.slice(0, 200)}`,
		)
	}
	const body: unknown = await response.json()
	if (!isRecord(body)) {
		throw new Error('OAuth metadata discovery returned non-object JSON.')
	}
	return {
		issuer: needStringField(body, 'issuer', 'OAuth metadata'),
		tokenEndpoint: needStringField(body, 'token_endpoint', 'OAuth metadata'),
		registrationEndpoint: needStringField(
			body,
			'registration_endpoint',
			'OAuth metadata',
		),
		authorizationEndpoint: needStringField(
			body,
			'authorization_endpoint',
			'OAuth metadata',
		),
	}
}

/** Clerk may answer a public registration with a secret; it is then expected. */
const tokenHeaders = (client: {
	clientId: string
	clientSecret?: string
}): Record<string, string> => ({
	'content-type': 'application/x-www-form-urlencoded',
	accept: 'application/json',
	...(client.clientSecret
		? { authorization: basicAuthHeader(client.clientId, client.clientSecret) }
		: {}),
})

function basicAuthHeader(clientId: string, clientSecret: string): string {
	return `Basic ${Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64')}`
}

async function registerDynamicClient(options: {
	registrationEndpoint: string
	redirectUri: string
	scope: string
	fetchImpl: FetchLike
	signal?: AbortSignal
}): Promise<{ clientId: string; clientSecret?: string }> {
	const response = await options.fetchImpl(options.registrationEndpoint, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			accept: 'application/json',
		},
		body: JSON.stringify({
			client_name: 'pica-catalog-ci',
			redirect_uris: [options.redirectUri],
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
			token_endpoint_auth_method: 'none',
			scope: options.scope,
		}),
		signal: combineSignal(options.signal, REQUEST_TIMEOUT_MS),
		redirect: 'error',
	})
	if (!response.ok) {
		const text = await response.text().catch(() => '')
		throw new Error(
			`OAuth dynamic client registration failed (${response.status}): ${text.slice(0, 200)}`,
		)
	}
	const body: unknown = await response.json()
	if (!isRecord(body)) {
		throw new Error('OAuth client registration returned non-object JSON.')
	}
	const clientId = needStringField(
		body,
		'client_id',
		'OAuth client registration',
	)
	const clientSecret =
		typeof body.client_secret === 'string' && body.client_secret.length > 0
			? body.client_secret
			: undefined
	return { clientId, ...(clientSecret ? { clientSecret } : {}) }
}

type OAuthTokenResponse = {
	accessToken: string
	refreshToken?: string
	expiresInSec: number
	scope?: string
}

function parseTokenResponse(
	body: unknown,
	context: string,
): OAuthTokenResponse {
	if (!isRecord(body)) {
		throw new Error(`${context}: response is not a JSON object.`)
	}
	const accessToken = needStringField(body, 'access_token', context)
	const refreshToken =
		typeof body.refresh_token === 'string' &&
		body.refresh_token.trim().length > 0
			? body.refresh_token.trim()
			: undefined
	const rawExpires = body.expires_in
	if (
		typeof rawExpires !== 'number' ||
		!Number.isFinite(rawExpires) ||
		rawExpires <= 0
	) {
		throw new Error(`${context}: missing or invalid positive "expires_in".`)
	}
	const scope =
		typeof body.scope === 'string' && body.scope.trim().length > 0
			? body.scope.trim()
			: undefined
	return {
		accessToken,
		...(refreshToken ? { refreshToken } : {}),
		expiresInSec: rawExpires,
		...(scope ? { scope } : {}),
	}
}

async function readJsonSafe(response: Response): Promise<unknown> {
	const text = await response.text().catch(() => '')
	try {
		return JSON.parse(text)
	} catch {
		return { _raw: text.slice(0, 200) }
	}
}

function oauthErrorInfo(body: unknown): {
	code?: string
	description?: string
} {
	if (!isRecord(body)) return {}
	const code = typeof body.error === 'string' ? body.error : undefined
	const description =
		typeof body.error_description === 'string'
			? body.error_description
			: typeof body._raw === 'string'
				? body._raw
				: undefined
	return {
		...(code ? { code } : {}),
		...(description ? { description } : {}),
	}
}

type SignInHiggsfieldOptions = {
	store: TokenStore
	encryptionKey: Uint8Array
	metadataUrl?: string
	scope?: string
	fetch?: FetchLike
	now?: () => number
	/** Shows a person the page to approve on, in a browser on this machine. */
	onUrl: (url: string) => void
}

/** Waits on loopback for the browser to come back with a code. */
function listenForCode(state: string): {
	redirectUri: string
	code: Promise<string>
	stop: () => void
} {
	const { promise, resolve, reject } = Promise.withResolvers<string>()
	const timer = setTimeout(
		() =>
			reject(new Error('Nobody approved the sign-in in time; run it again.')),
		SIGN_IN_TIMEOUT_MS,
	)
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			const { pathname, searchParams } = new URL(request.url)
			if (pathname !== '/callback' || searchParams.get('state') !== state)
				return new Response('Not found', { status: 404 })
			const code = searchParams.get('code')
			if (code) {
				resolve(code)
				return new Response('Signed in. You can close this page.')
			}
			reject(
				new Error(
					`Sign-in was refused: ${searchParams.get('error') ?? 'no code came back'}`,
				),
			)
			return new Response('Sign-in was refused.', { status: 400 })
		},
	})
	return {
		redirectUri: `http://127.0.0.1:${server.port}/callback`,
		code: promise,
		stop: () => {
			clearTimeout(timer)
			void server.stop()
		},
	}
}

/**
 * One-time sign-in of the account made for CI: registers a client of its own,
 * takes a person through the browser (authorization code with PKCE; Higgsfield
 * gives self-registered clients no device code), and stores the encrypted grant.
 */
export async function signInHiggsfield(
	options: SignInHiggsfieldOptions,
): Promise<{ etag: string; expiresAt: number; scope: string }> {
	const fetchImpl = options.fetch ?? fetch
	const now = options.now ?? (() => Date.now())
	const scope = options.scope ?? DEFAULT_HF_OAUTH_SCOPE
	const meta = await discoverAuthServer(
		options.metadataUrl ?? DEFAULT_HF_OAUTH_METADATA_URL,
		fetchImpl,
	)

	const state = randomBytes(16).toString('base64url')
	const verifier = randomBytes(32).toString('base64url')
	const listener = listenForCode(state)
	const { redirectUri } = listener
	// A refusal can arrive before anyone awaits it.
	listener.code.catch(() => {})
	let client: { clientId: string; clientSecret?: string }
	let code: string
	try {
		client = await registerDynamicClient({
			registrationEndpoint: meta.registrationEndpoint,
			redirectUri,
			scope,
			fetchImpl,
		})
		const url = new URL(meta.authorizationEndpoint)
		url.search = new URLSearchParams({
			response_type: 'code',
			client_id: client.clientId,
			redirect_uri: redirectUri,
			scope,
			state,
			code_challenge: createHash('sha256').update(verifier).digest('base64url'),
			code_challenge_method: 'S256',
			resource: HF_RESOURCE,
			prompt: 'consent',
		}).toString()
		options.onUrl(url.toString())
		code = await listener.code
	} finally {
		listener.stop()
	}

	const response = await fetchImpl(meta.tokenEndpoint, {
		method: 'POST',
		headers: tokenHeaders(client),
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			code,
			redirect_uri: redirectUri,
			client_id: client.clientId,
			code_verifier: verifier,
			resource: HF_RESOURCE,
		}).toString(),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		redirect: 'error',
	})
	const body = await readJsonSafe(response)
	if (!response.ok) {
		const err = oauthErrorInfo(body)
		throw new Error(
			sanitizeSecrets(
				`Sign-in token exchange failed (${response.status}): ${err.code ?? 'error'}${err.description ? ` - ${err.description}` : ''}`,
				[code, verifier, client.clientSecret],
			),
		)
	}
	const tokens = parseTokenResponse(body, 'Sign-in token exchange')
	if (!tokens.refreshToken) {
		throw new Error(
			'Authorization server did not return a refresh_token; ensure offline_access scope is granted.',
		)
	}

	const issuedAt = now()
	const record: StoredHiggsfieldToken = {
		version: 1,
		issuer: meta.issuer,
		tokenEndpoint: meta.tokenEndpoint,
		...client,
		scope: tokens.scope ?? scope,
		accessToken: tokens.accessToken,
		refreshToken: tokens.refreshToken,
		expiresAt: issuedAt + tokens.expiresInSec * 1000,
		updatedAt: new Date(issuedAt).toISOString(),
	}
	const existing = await options.store.get()
	const etag = await writeBack(
		options.store,
		encryptTokenRecord(record, options.encryptionKey),
		existing?.etag ?? null,
	)
	return { etag, expiresAt: record.expiresAt, scope: record.scope }
}

/**
 * The grant is single-use, so losing this write means a person signs in again:
 * the same bytes are sent up to three times. A write that landed without an
 * answer shows as a conflict with our own bytes.
 */
async function writeBack(
	store: TokenStore,
	bytes: Uint8Array,
	expectedEtag: string | null,
): Promise<string> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			const put = await store.putConditional(bytes, expectedEtag)
			if (put.ok) return put.etag
			const there = attempt > 1 ? await store.get() : null
			if (there && Buffer.from(there.bytes).equals(Buffer.from(bytes)))
				return there.etag
		} catch (error) {
			if (attempt === 3) throw error
			await Bun.sleep(attempt * 500)
			continue
		}
		throw new Error(
			'Higgsfield token object changed since it was read (lost If-Match race); stopping without another refresh.',
		)
	}
}

type ResolveHiggsfieldTokenOptions = {
	store: TokenStore
	encryptionKey: Uint8Array
	/** Minimum remaining lifetime required to reuse the cached access token. */
	minRemainingMs?: number
	/** Force a single refresh (used by the pre-enable two-refresh check). */
	forceRefresh?: boolean
	fetch?: FetchLike
	now?: () => number
	signal?: AbortSignal
}

/**
 * Resolves a usable Higgsfield access token in strict order:
 * 1. Read encrypted token object (with ETag) from private R2.
 * 2. If the access token has enough lifetime left (and `forceRefresh` is false),
 *    return it without refreshing or writing.
 * 3. Else refresh ONCE against `tokenEndpoint` (never retrying).
 * 4. Encrypt and write back immediately with `If-Match: <etag>`.
 * 5. Only after that write succeeds, return the new access token.
 *    A conflict or a write that keeps failing throws, without another refresh.
 */
export async function resolveHiggsfieldAccessToken(
	options: ResolveHiggsfieldTokenOptions,
): Promise<ResolvedHiggsfieldToken> {
	const fetchImpl = options.fetch ?? fetch
	const now = options.now ?? (() => Date.now())
	const minRemainingMs = options.minRemainingMs ?? DEFAULT_MIN_REMAINING_MS

	const stored = await options.store.get(options.signal)
	if (!stored) {
		throw new Error(
			'No Higgsfield token found in private R2 store; sign in first with: bun run packages/catalog/src/main.ts --hf-login',
		)
	}

	const current = decryptTokenRecord(stored.bytes, options.encryptionKey)
	const nowMs = now()
	if (!options.forceRefresh && current.expiresAt - nowMs >= minRemainingMs) {
		return {
			accessToken: current.accessToken,
			refreshed: false,
			expiresAt: current.expiresAt,
			etag: stored.etag,
		}
	}

	// Refresh ONCE. Never retry with the same refresh token: Clerk rotates
	// refresh tokens on use and revokes the whole grant on reuse.
	const form = new URLSearchParams({
		grant_type: 'refresh_token',
		refresh_token: current.refreshToken,
		client_id: current.clientId,
	})
	const response = await fetchImpl(current.tokenEndpoint, {
		method: 'POST',
		headers: tokenHeaders(current),
		body: form.toString(),
		signal: combineSignal(options.signal, REQUEST_TIMEOUT_MS),
		redirect: 'error',
	})
	const body = await readJsonSafe(response)
	if (!response.ok) {
		const err = oauthErrorInfo(body)
		throw new Error(
			sanitizeSecrets(
				`Higgsfield OAuth refresh failed (${response.status}): ${err.code ?? 'error'}${err.description ? ` - ${err.description}` : ''}. Sign in again with: bun run packages/catalog/src/main.ts --hf-login`,
				[current.accessToken, current.refreshToken, current.clientSecret],
			),
		)
	}

	const refreshed = parseTokenResponse(body, 'Higgsfield OAuth refresh')
	const refreshedAt = now()
	const nextRecord: StoredHiggsfieldToken = {
		...current,
		accessToken: refreshed.accessToken,
		refreshToken: refreshed.refreshToken ?? current.refreshToken,
		scope: refreshed.scope ?? current.scope,
		expiresAt: refreshedAt + refreshed.expiresInSec * 1000,
		updatedAt: new Date(refreshedAt).toISOString(),
	}

	const etag = await writeBack(
		options.store,
		encryptTokenRecord(nextRecord, options.encryptionKey),
		stored.etag,
	)

	return {
		accessToken: nextRecord.accessToken,
		refreshed: true,
		expiresAt: nextRecord.expiresAt,
		etag,
	}
}
