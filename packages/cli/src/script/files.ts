import type { RangeReader } from '@celados/pica-core/probe'
import type { FileFacts } from '@celados/pica-core/provider'
import type { Storage } from '@celados/pica-core/storage'

import { domainError } from '@celados/argc'
import { normalizeMediaType, typeOfUrl } from '@celados/pica-core/media-type'
import { probeMedia } from '@celados/pica-core/probe'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { Bench } from '../bench.ts'

import { machine } from '../run/machine.ts'

const OCTET_STREAM = 'application/octet-stream'

const typeOf = (hint: { contentType?: string; url?: string }): string => {
	const declared = normalizeMediaType(hint.contentType ?? '')
	if (declared && declared !== OCTET_STREAM) return declared
	return (hint.url && typeOfUrl(hint.url)) || declared || OCTET_STREAM
}

const missing = (from: string, why: string, hint: string) =>
	domainError('FILE_NOT_FOUND', `${from}: ${why}`, { hint })

export type FileStoreView = {
	ledger: {
		file(sha256: string): FileFacts | null
		fileFrom(url: string): string | null
		addFile?(file: FileFacts, sourceUrl: string | null, now: number): void
		addCopy?(sha256: string, storage: string, now: number): void
	}
	files: {
		pathOf(sha256: string): string | null
		put?: Bench['files']['put']
		ingest?: Bench['files']['ingest']
	}
	storage?: Storage | null
}

/** What a script calls a file: a local path, an address, or a hash. */
export class ScriptFiles {
	readonly #store: FileStoreView
	readonly #readOnly: boolean
	readonly #known = new Map<string, Promise<string>>()
	readonly #facts = new Map<string, FileFacts>()
	/** Paths this run read: `pull` must leave them as they are. */
	readonly read = new Set<string>()

	constructor(store: FileStoreView, options: { readOnly?: boolean } = {}) {
		this.#store = store
		this.#readOnly = options.readOnly === true
	}

	/** Facts gathered during this run (for read-only `plan` pricing) or stored in the ledger. */
	factsOf(sha256: string): FileFacts | null {
		return this.#facts.get(sha256) ?? this.#store.ledger.file(sha256)
	}

	/** Its content hash. Each one is read once in a run. */
	async hashOf(from: string, signal: AbortSignal): Promise<string> {
		const known = this.#known.get(from)
		if (known) return await known
		const hash = this.#ingest(from, signal)
		this.#known.set(from, hash)
		return await hash
	}

	async #ingest(from: string, signal: AbortSignal): Promise<string> {
		if (from.startsWith('sha256:')) return await this.#stored(from, signal)
		if (/^https?:\/\//u.test(from)) return await this.#fetched(from, signal)
		return await this.#local(from, signal)
	}

	async #stored(from: string, signal: AbortSignal): Promise<string> {
		const sha256 = from.slice('sha256:'.length)
		const facts = this.#store.ledger.file(sha256)
		if (facts && this.#store.files.pathOf(sha256) !== null) {
			this.#facts.set(sha256, facts)
			return sha256
		}
		const { storage } = this.#store
		if (facts && storage) {
			try {
				if (this.#readOnly || !this.#store.files.put) {
					if (await storage.has(sha256)) {
						this.#facts.set(sha256, facts)
						return sha256
					}
				} else {
					const body = await storage.get(sha256, signal)
					if (body !== null) {
						await this.#store.files.put(
							sha256,
							body,
							{ contentType: facts.contentType, size: facts.size },
							signal,
						)
						this.#store.ledger.addCopy?.(sha256, storage.id, Date.now())
						this.#facts.set(sha256, facts)
						return sha256
					}
				}
			} catch {
				// Fall through to missing error below.
			}
		}
		throw missing(
			from,
			'no such file on this machine',
			"Find it: pica query --sql 'SELECT sha256, path FROM files ORDER BY created_at DESC LIMIT 20'",
		)
	}

	async #local(from: string, signal: AbortSignal): Promise<string> {
		const path = resolve(from)
		const stat = statSync(path, { throwIfNoEntry: false })
		if (!stat?.isFile())
			throw missing(
				from,
				'no such file',
				`Paths start from the folder the command runs in: ${process.cwd()}`,
			)
		this.read.add(path)
		const url = pathToFileURL(path).href
		if (this.#readOnly || !this.#store.files.ingest) {
			const hash = createHash('sha256')
			let size = 0
			for await (const chunk of Bun.file(path).stream()) {
				signal.throwIfAborted()
				hash.update(chunk)
				size += chunk.byteLength
			}
			const contentType = typeOf({ url })
			const reader: RangeReader = {
				size,
				read: async (start, end) =>
					await Bun.file(path).slice(start, end).bytes(),
			}
			const probed = await probeMedia(contentType, reader)
			const facts: FileFacts = {
				sha256: hash.digest('hex'),
				contentType,
				size,
				...probed,
			}
			this.#facts.set(facts.sha256, facts)
			return facts.sha256
		}
		const facts = await this.#store.files.ingest(
			Bun.file(path).stream(),
			{ url },
			signal,
		)
		this.#store.ledger.addFile?.(facts, null, Date.now())
		this.#facts.set(facts.sha256, facts)
		return facts.sha256
	}

	/** An address that stopped answering still stands for the bytes it last gave. */
	async #fetched(url: string, signal: AbortSignal): Promise<string> {
		const { files, ledger } = this.#store
		try {
			const answer = await machine.download(url, signal)
			if (answer.kind !== 'ok')
				throw new Error(
					answer.kind === 'gone'
						? 'it is gone from the server'
						: answer.message,
				)
			const { body, contentType } = answer
			if (this.#readOnly || !files.ingest) {
				const hash = createHash('sha256')
				const chunks: Uint8Array[] = []
				let size = 0
				for await (const chunk of body) {
					signal.throwIfAborted()
					hash.update(chunk)
					chunks.push(chunk)
					size += chunk.byteLength
				}
				const bytes = Buffer.concat(chunks, size)
				const resolvedType = typeOf({
					url,
					...(contentType ? { contentType } : {}),
				})
				const reader: RangeReader = {
					size,
					read: (start, end) => Promise.resolve(bytes.subarray(start, end)),
				}
				const probed = await probeMedia(resolvedType, reader)
				const facts: FileFacts = {
					sha256: hash.digest('hex'),
					contentType: resolvedType,
					size,
					...probed,
				}
				this.#facts.set(facts.sha256, facts)
				return facts.sha256
			}
			const facts = await files.ingest(
				body,
				{ url, ...(contentType ? { contentType } : {}) },
				signal,
			)
			ledger.addFile?.(facts, url, Date.now())
			this.#facts.set(facts.sha256, facts)
			return facts.sha256
		} catch (error) {
			const last = ledger.fileFrom(url)
			if (last !== null && files.pathOf(last) !== null) {
				const facts = ledger.file(last)
				if (facts) this.#facts.set(last, facts)
				return last
			}
			throw missing(
				url,
				error instanceof Error ? error.message : 'it cannot be fetched',
				'Download it yourself and pass the path.',
			)
		}
	}
}
