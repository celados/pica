import { domainError } from '@celados/argc'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { Bench } from '../bench.ts'

import { machine } from '../run/machine.ts'

const missing = (from: string, why: string, hint: string) =>
	domainError('FILE_NOT_FOUND', `${from}: ${why}`, { hint })

/** What a script calls a file: a local path, an address, or a hash. */
export class ScriptFiles {
	readonly #bench: Bench
	readonly #known = new Map<string, Promise<string>>()
	/** Paths this run read: `pull` must leave them as they are. */
	readonly read = new Set<string>()

	constructor(bench: Bench) {
		this.#bench = bench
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
		if (from.startsWith('sha256:')) return this.#stored(from)
		if (/^https?:\/\//u.test(from)) return await this.#fetched(from, signal)
		return await this.#local(from, signal)
	}

	#stored(from: string): string {
		const sha256 = from.slice('sha256:'.length)
		if (
			this.#bench.ledger.file(sha256) &&
			this.#bench.files.pathOf(sha256) !== null
		)
			return sha256
		throw missing(
			from,
			'no such file on this machine',
			"Find it: pica query --sql 'SELECT sha256, path FROM files ORDER BY created_at DESC LIMIT 20'",
		)
	}

	async #local(from: string, signal: AbortSignal): Promise<string> {
		const path = resolve(from)
		if (!statSync(path, { throwIfNoEntry: false })?.isFile())
			throw missing(
				from,
				'no such file',
				`Paths start from the folder the command runs in: ${process.cwd()}`,
			)
		this.read.add(path)
		const facts = await this.#bench.files.ingest(
			Bun.file(path).stream(),
			{ url: pathToFileURL(path).href },
			signal,
		)
		this.#bench.ledger.addFile(facts, null, Date.now())
		return facts.sha256
	}

	/** An address that stopped answering still stands for the bytes it last gave. */
	async #fetched(url: string, signal: AbortSignal): Promise<string> {
		const { files, ledger } = this.#bench
		try {
			const answer = await machine.download(url, signal)
			if (!answer) throw new Error('it is gone from the server')
			const { body, contentType } = answer
			const facts = await files.ingest(
				body,
				{ url, ...(contentType ? { contentType } : {}) },
				signal,
			)
			ledger.addFile(facts, url, Date.now())
			return facts.sha256
		} catch (error) {
			const last = ledger.fileFrom(url)
			if (last !== null && files.pathOf(last) !== null) return last
			throw missing(
				url,
				error instanceof Error ? error.message : 'it cannot be fetched',
				'Download it yourself and pass the path.',
			)
		}
	}
}
