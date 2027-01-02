import type { CatalogModel } from '@celados/pica-core/catalog'

import { domainError } from '@celados/argc'
import { parseCatalogSnapshot } from '@celados/pica-core/catalog'
import { createHash } from 'node:crypto'
import {
	existsSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'

import type { Vendor, VendorAccount } from '../vendors/vendor.ts'

import { findProjectConfig, findSharedConfig } from '../config/find.ts'
import {
	atomicWriteFile,
	isCatalogOffline,
	maybeSpawnBackgroundRefresh,
	readCacheState,
	releaseRefreshLock,
	tryAcquireRefreshLock,
	writeCacheState,
} from './cache.ts'

export const fingerprint = (data: string | Uint8Array) =>
	createHash('sha256').update(data).digest('hex')

export type Slice = {
	prefix: string
	digest: string
	generatedAt: string | null
	read: () => readonly CatalogModel[]
	notice?: string
	refreshed?: boolean
	refreshError?: string
}

type Source = Exclude<NonNullable<Vendor['catalog']>, { kind: 'published' }>
type Binding = {
	source: Source
	prefix: string
	accounts: readonly VendorAccount[]
}

function scopeOf(binding: Binding) {
	const { source, prefix, accounts } = binding
	const origin =
		source.kind === 'file'
			? resolve(source.file)
			: source.kind === 'url'
				? source.url
				: [
						source.key,
						findProjectConfig(process.cwd()) ?? findSharedConfig(),
						JSON.stringify(accounts, (_key, value: unknown) =>
							typeof value === 'string' && value.startsWith('env:')
								? [
										fingerprint(value),
										fingerprint(process.env[value.slice(4)] ?? ''),
									]
								: value,
						),
					]
	return fingerprint(
		JSON.stringify([
			prefix,
			source.kind,
			source.baseUrl,
			source.quotable,
			source.label,
			origin,
		]),
	)
}

function cached(dir: string, prefix: string): Slice | null {
	const state = readCacheState(dir)
	const digest = state.sha256
	if (!digest || !/^[a-f0-9]{64}$/u.test(digest)) return null
	const file = join(dir, digest + '.json')
	if (!existsSync(file)) return null
	return {
		prefix,
		digest,
		generatedAt: state.generatedAt,
		notice: state.notice,
		read() {
			const data = readFileSync(file)
			if (fingerprint(data) !== digest)
				throw new Error('Damaged catalog source')
			return parseCatalogSnapshot({
				version: 1,
				generatedAt: state.generatedAt,
				models: JSON.parse(data.toString()),
			}).models
		},
	}
}

/** Accounts of a given prefix share one model namespace. Never merge listings. */
export async function collectCatalog(
	source: Extract<Source, { kind: 'collect' }>,
	accounts: readonly VendorAccount[],
	signal: AbortSignal,
) {
	for (const account of accounts) {
		try {
			return await source.collect(account, signal)
		} catch {
			signal.throwIfAborted()
		}
	}
	throw new Error('No account returned a catalog')
}

async function update(
	binding: Binding,
	dir: string,
	signal: AbortSignal,
	local?: Buffer,
) {
	const { prefix, source, accounts } = binding
	const state = readCacheState(dir)
	try {
		let raw: unknown
		switch (source.kind) {
			case 'file': {
				if (!local) throw new Error('Cannot read catalog file')
				raw = JSON.parse(local.toString())
				break
			}
			case 'url': {
				const response = await fetch(source.url, { signal, redirect: 'error' })
				if (!response.ok) throw new Error('Catalog request failed')
				raw = await response.json()
				break
			}
			case 'collect':
				raw = await collectCatalog(source, accounts, signal)
				break
		}
		const messages: string[] = []
		const models = source.parse(raw, (message) => messages.push(message))
		const notice = messages.join(' ')
		if (
			!models.length ||
			models.some(
				(model) =>
					model.provider !== prefix || !model.id.startsWith(prefix + ':'),
			)
		)
			throw new Error('Invalid catalog namespace')
		const data = JSON.stringify(models)
		const digest = fingerprint(data)
		const now = Date.now()
		const generatedAt = new Date(now).toISOString()
		signal.throwIfAborted()
		atomicWriteFile(join(dir, digest + '.json'), data)
		writeCacheState(dir, {
			...state,
			sha256: digest,
			notice,
			inputDigest: local ? fingerprint(local) : undefined,
			generatedAt,
			checkedAt: now,
			missingCheckedAt: now,
			backoffUntil: null,
			consecutiveFailures: 0,
			lastError: null,
		})

		prune(dir, digest + '.json')
		return {
			prefix,
			digest,
			generatedAt,
			notice,
			refreshed: true,
			read: () => models,
		}
	} catch {
		writeCacheState(dir, {
			...state,
			lastError: 'Refresh failed',
			missingCheckedAt: Date.now(),
			backoffUntil: Date.now() + 60_000,
			consecutiveFailures: state.consecutiveFailures + 1,
		})
		return null
	}
}

export function prune(dir: string, keep: string) {
	for (const name of readdirSync(dir)) {
		if (name === keep || !/^[a-f0-9]{64}\.(?:db|json)$/u.test(name)) continue
		const path = join(dir, name)
		const info = statSync(path, { throwIfNoEntry: false })
		if (info && Date.now() - info.mtimeMs > 7 * 86400_000)
			rmSync(path, { force: true })
	}
}

export async function refreshExtension(
	prefix: string,
	dir: string,
	signal: AbortSignal,
) {
	const { loadConfig } = await import('../config/load.ts')
	const { config, vendors } = await loadConfig(process.cwd())
	const source = vendors.find((v) => v.prefix === prefix)?.catalog
	if (!source || source.kind === 'published' || source.kind === 'file') return
	const binding = {
		source,
		prefix,
		accounts: config.providers.filter((a) => a.kind === prefix),
	}
	if (scopeOf(binding) !== basename(dir)) return
	await update(binding, dir, signal)
}

export function unavailable(prefix: string) {
	return domainError(
		'CATALOG_UNAVAILABLE',
		`No usable catalog for ${prefix}.`,
		{
			hint: 'Check its catalog source and account in pica.config.ts. Run pica config.check and retry.',
		},
	)
}

export async function readSource(options: {
	vendor: Vendor
	accounts?: readonly VendorAccount[]
	root: string
	missing?: boolean
	cooldown?: number
	skipBackgroundRefresh?: boolean
}): Promise<Slice> {
	const { vendor, root } = options
	const { prefix, catalog: source } = vendor
	if (!source || source.kind === 'published') throw unavailable(prefix)
	const binding = {
		source,
		prefix,
		accounts: options.accounts?.filter((a) => a.kind === prefix) ?? [],
	}
	const dir = join(root, 'sources', scopeOf(binding))
	const previous = cached(dir, prefix)
	const state = readCacheState(dir)
	let local: Buffer | undefined
	if (source.kind === 'file') {
		try {
			local = readFileSync(source.file)
			if (
				previous &&
				!state.lastError &&
				state.inputDigest === fingerprint(local)
			)
				return previous
		} catch {
			// A missing file is retried on the next read.
		}
	} else {
		if (isCatalogOffline()) {
			if (previous) return previous
			throw unavailable(prefix)
		}
		if (previous) {
			const due =
				Date.now() - Math.max(state.checkedAt, state.missingCheckedAt) >=
				(options.cooldown ?? 60_000)
			if (!options.missing || !due) {
				if (!options.skipBackgroundRefresh)
					maybeSpawnBackgroundRefresh({
						cacheDir: dir,
						extensionPrefix: prefix,
						checkIntervalMs: source.ttlMs ?? 3600_000,
					})
				return state.lastError
					? {
							...previous,
							notice: `${prefix} refresh failed. Using its last good catalog.`,
						}
					: previous
			}
		}
	}
	const lock = tryAcquireRefreshLock(dir, { phase: 'running' })
	if (lock) {
		try {
			const next = await update(
				binding,
				dir,
				AbortSignal.timeout(30_000),
				local,
			)
			if (next) return next
		} finally {
			releaseRefreshLock(dir, lock)
		}
	} else if (previous) return previous
	else {
		for (let i = 0; i < 300; i++) {
			await Bun.sleep(100)
			const ready = cached(dir, prefix)
			if (ready) return ready
			if (!existsSync(join(dir, 'refresh.lock'))) break
		}
	}
	if (previous)
		return {
			...previous,
			refreshed: true,
			refreshError: `${prefix} could not refresh`,
			notice: `${prefix} could not refresh. Using its last good catalog.`,
		}
	throw unavailable(prefix)
}
