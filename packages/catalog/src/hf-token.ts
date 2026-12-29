import type { FetchLike } from '@celados/pica-fal/client'

import { isRecord } from '@celados/pica-core/pointer'
import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from 'node:crypto'

// Encrypted OAuth token storage and lifecycle for CI's dedicated Higgsfield
// catalog account. Tokens live in a private R2 bucket (never `celados-static`)
// encrypted with AES-256-GCM. Refresh strictly follows:
//   read (with ETag) -> still good? use it -> else refresh once ->
//   write back with If-Match -> only after write succeeds, return token.
// A lost race or write failure stops immediately; an old refresh token is
// never reused because Clerk revokes the whole grant on reuse.

const DEFAULT_HF_OAUTH_METADATA_URL =
	'https://higgsfield.ai/_clerk/.well-known/oauth-authorization-server'
const DEFAULT_HF_OAUTH_SCOPE = 'offline_access'
const DEFAULT_HF_TOKEN_KEY = 'higgsfield/oauth-token.enc'
const DEFAULT_MIN_REMAINING_MS = 30 * 60_000

const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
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

export type DevicePromptInfo = {
	verificationUri: string
	verificationUriComplete?: string
	userCode: string
	expiresIn: number
	interval: number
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
		const etag = response.headers.get('etag')?.trim() ?? ''
		if (!etag) {
			throw new Error(`Token R2 GET ${this.#key}: missing ETag header`)
		}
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
	deviceAuthorizationEndpoint: string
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
		deviceAuthorizationEndpoint: needStringField(
			body,
			'device_authorization_endpoint',
			'OAuth metadata',
		),
	}
}

function basicAuthHeader(clientId: string, clientSecret: string): string {
	return `Basic ${Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64')}`
}

async function registerDynamicClient(options: {
	registrationEndpoint: string
	clientName: string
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
			client_name: options.clientName,
			grant_types: [DEVICE_CODE_GRANT, 'refresh_token'],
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

async function sleepWithSignal(
	ms: number,
	signal?: AbortSignal,
): Promise<void> {
	if (ms <= 0) return
	signal?.throwIfAborted()
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort)
			resolve()
		}, ms)
		const onAbort = () => {
			clearTimeout(timer)
			reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
		}
		signal?.addEventListener('abort', onAbort, { once: true })
	})
}

type SignInHiggsfieldOptions = {
	store: TokenStore
	encryptionKey: Uint8Array
	metadataUrl?: string
	scope?: string
	clientName?: string
	fetch?: FetchLike
	now?: () => number
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
	signal?: AbortSignal
	onPrompt: (info: DevicePromptInfo) => void
}

/**
 * Interactive one-time sign-in for CI's dedicated Higgsfield account:
 * discovers Clerk's OAuth endpoints, registers a dedicated public client,
 * runs RFC 8628 device authorization, encrypts the grant with AES-256-GCM,
 * and stores it in the private R2 bucket with conditional PUT.
 */
export async function signInHiggsfield(
	options: SignInHiggsfieldOptions,
): Promise<{
	etag: string
	expiresAt: number
	clientId: string
	scope: string
}> {
	const fetchImpl = options.fetch ?? fetch
	const now = options.now ?? (() => Date.now())
	const sleep = options.sleep ?? sleepWithSignal
	const metadataUrl = options.metadataUrl ?? DEFAULT_HF_OAUTH_METADATA_URL
	const scope = options.scope ?? DEFAULT_HF_OAUTH_SCOPE
	const clientName = options.clientName ?? 'pica-catalog-ci'

	const meta = await discoverAuthServer(metadataUrl, fetchImpl, options.signal)
	const client = await registerDynamicClient({
		registrationEndpoint: meta.registrationEndpoint,
		clientName,
		scope,
		fetchImpl,
		signal: options.signal,
	})

	const deviceForm = new URLSearchParams({
		client_id: client.clientId,
		scope,
	})
	const deviceHeaders: Record<string, string> = {
		'content-type': 'application/x-www-form-urlencoded',
		accept: 'application/json',
		...(client.clientSecret
			? { authorization: basicAuthHeader(client.clientId, client.clientSecret) }
			: {}),
	}
	const deviceResp = await fetchImpl(meta.deviceAuthorizationEndpoint, {
		method: 'POST',
		headers: deviceHeaders,
		body: deviceForm.toString(),
		signal: combineSignal(options.signal, REQUEST_TIMEOUT_MS),
		redirect: 'error',
	})
	if (!deviceResp.ok) {
		const errBody = await readJsonSafe(deviceResp)
		const err = oauthErrorInfo(errBody)
		throw new Error(
			sanitizeSecrets(
				`Device authorization request failed (${deviceResp.status}): ${err.code ?? 'error'}${err.description ? ` - ${err.description}` : ''}`,
				[client.clientSecret],
			),
		)
	}
	const deviceBody: unknown = await deviceResp.json()
	if (!isRecord(deviceBody)) {
		throw new Error('Device authorization endpoint returned non-object JSON.')
	}
	const deviceCode = needStringField(
		deviceBody,
		'device_code',
		'Device authorization',
	)
	const userCode = needStringField(
		deviceBody,
		'user_code',
		'Device authorization',
	)
	const verificationUri = needStringField(
		deviceBody,
		'verification_uri',
		'Device authorization',
	)
	const verificationUriComplete =
		typeof deviceBody.verification_uri_complete === 'string' &&
		deviceBody.verification_uri_complete.trim().length > 0
			? deviceBody.verification_uri_complete.trim()
			: undefined
	const expiresIn =
		typeof deviceBody.expires_in === 'number' &&
		Number.isFinite(deviceBody.expires_in) &&
		deviceBody.expires_in > 0
			? deviceBody.expires_in
			: 600
	let intervalSec =
		typeof deviceBody.interval === 'number' &&
		Number.isFinite(deviceBody.interval) &&
		deviceBody.interval > 0
			? deviceBody.interval
			: 5

	options.onPrompt({
		verificationUri,
		...(verificationUriComplete ? { verificationUriComplete } : {}),
		userCode,
		expiresIn,
		interval: intervalSec,
	})

	const deadline = now() + expiresIn * 1000
	let tokenResult: OAuthTokenResponse | null = null

	while (now() < deadline) {
		await sleep(intervalSec * 1000, options.signal)
		const pollForm = new URLSearchParams({
			grant_type: DEVICE_CODE_GRANT,
			device_code: deviceCode,
			client_id: client.clientId,
		})
		const pollHeaders: Record<string, string> = {
			'content-type': 'application/x-www-form-urlencoded',
			accept: 'application/json',
			...(client.clientSecret
				? {
						authorization: basicAuthHeader(
							client.clientId,
							client.clientSecret,
						),
					}
				: {}),
		}
		const pollResp = await fetchImpl(meta.tokenEndpoint, {
			method: 'POST',
			headers: pollHeaders,
			body: pollForm.toString(),
			signal: combineSignal(options.signal, REQUEST_TIMEOUT_MS),
			redirect: 'error',
		})
		const pollBody = await readJsonSafe(pollResp)
		if (pollResp.ok) {
			tokenResult = parseTokenResponse(pollBody, 'Device token exchange')
			break
		}
		const err = oauthErrorInfo(pollBody)
		if (err.code === 'authorization_pending') {
			continue
		}
		if (err.code === 'slow_down') {
			intervalSec += 5
			continue
		}
		if (err.code === 'access_denied') {
			throw new Error('Device authorization was denied by the user.')
		}
		if (err.code === 'expired_token') {
			throw new Error(
				'Device code expired before sign-in completed; run the sign-in command again.',
			)
		}
		throw new Error(
			sanitizeSecrets(
				`Device token exchange failed (${pollResp.status}): ${err.code ?? 'error'}${err.description ? ` - ${err.description}` : ''}`,
				[deviceCode, client.clientSecret],
			),
		)
	}

	if (!tokenResult) {
		throw new Error(
			'Device code expired before sign-in completed; run the sign-in command again.',
		)
	}
	if (!tokenResult.refreshToken) {
		throw new Error(
			'Authorization server did not return a refresh_token; ensure offline_access scope is granted.',
		)
	}

	const issuedAt = now()
	const record: StoredHiggsfieldToken = {
		version: 1,
		issuer: meta.issuer,
		tokenEndpoint: meta.tokenEndpoint,
		clientId: client.clientId,
		...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
		scope: tokenResult.scope ?? scope,
		accessToken: tokenResult.accessToken,
		refreshToken: tokenResult.refreshToken,
		expiresAt: issuedAt + tokenResult.expiresInSec * 1000,
		updatedAt: new Date(issuedAt).toISOString(),
	}
	const encrypted = encryptTokenRecord(record, options.encryptionKey)
	const existing = await options.store.get(options.signal)
	const put = await options.store.putConditional(
		encrypted,
		existing?.etag ?? null,
		options.signal,
	)
	if (!put.ok) {
		throw new Error(
			'Higgsfield token object changed concurrently while saving sign-in; re-run sign-in.',
		)
	}

	return {
		etag: put.etag,
		expiresAt: record.expiresAt,
		clientId: record.clientId,
		scope: record.scope,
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
 *    Any conflict or write failure throws immediately without another refresh.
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
	const headers: Record<string, string> = {
		'content-type': 'application/x-www-form-urlencoded',
		accept: 'application/json',
		...(current.clientSecret
			? {
					authorization: basicAuthHeader(
						current.clientId,
						current.clientSecret,
					),
				}
			: {}),
	}

	const response = await fetchImpl(current.tokenEndpoint, {
		method: 'POST',
		headers,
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

	const encrypted = encryptTokenRecord(nextRecord, options.encryptionKey)
	const put = await options.store.putConditional(
		encrypted,
		stored.etag,
		options.signal,
	)
	if (!put.ok) {
		throw new Error(
			'Higgsfield token ETag changed during refresh (lost If-Match race); stopping without retrying refresh or collecting.',
		)
	}

	return {
		accessToken: nextRecord.accessToken,
		refreshed: true,
		expiresAt: nextRecord.expiresAt,
		etag: put.etag,
	}
}
