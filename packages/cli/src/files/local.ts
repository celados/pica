import type { RangeReader } from '@celados/pica-core/probe'
import type { FileFacts } from '@celados/pica-core/provider'
import type { Storage } from '@celados/pica-core/storage'

import {
	extensionOf,
	mediaTypeOf,
	normalizeMediaType,
	typeOfUrl,
} from '@celados/pica-core/media-type'
import { probeMedia } from '@celados/pica-core/probe'
import { createHash, randomUUID } from 'node:crypto'
import {
	existsSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
} from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

/** What the executor needs of the bytes on this machine. */
export type FileStore = Pick<Storage, 'has' | 'get' | 'put'> & {
	/** Stores bytes whose hash is not known yet, and says what they are. */
	ingest(
		body: ReadableStream<Uint8Array>,
		hint: { contentType?: string; url?: string },
		signal: AbortSignal,
	): Promise<FileFacts>
}

const ABANDONED_MS = 24 * 60 * 60_000

const OCTET_STREAM = 'application/octet-stream'

/** The declared type, unless it says nothing; then what the URL's extension says. */
function typeOf(hint: { contentType?: string; url?: string }): string {
	const declared = normalizeMediaType(hint.contentType ?? '')
	if (declared && declared !== OCTET_STREAM) return declared
	return (hint.url && typeOfUrl(hint.url)) || declared || OCTET_STREAM
}

/**
 * Bytes on this machine by content hash, as `<ab>/<sha256>.<ext>` so a file
 * opens in any program. This copy always exists; a remote storage is a second
 * one. Files are paid for, so nothing here deletes a finished one.
 */
export class LocalFiles implements FileStore, Storage {
	readonly id: string
	readonly url = {
		kind: 'none',
		reason: 'a provider cannot read this disk',
	} as const
	readonly #root: string

	constructor(root: string) {
		mkdirSync(join(root, 'tmp'), { recursive: true })
		this.#root = realpathSync(root)
		this.id = `fs:${this.#root}`
		this.#sweep()
	}

	/** What a killed process was still writing, once nobody can be. */
	#sweep() {
		const folder = join(this.#root, 'tmp')
		for (const name of readdirSync(folder)) {
			const path = join(folder, name)
			const stat = statSync(path, { throwIfNoEntry: false })
			if (stat && Date.now() - stat.mtimeMs > ABANDONED_MS)
				rmSync(path, { force: true })
		}
	}

	/** Where a hash is on disk; null when it is not. */
	pathOf(sha256: string): string | null {
		const folder = join(this.#root, sha256.slice(0, 2))
		if (!existsSync(folder)) return null
		const name = readdirSync(folder).find((file) =>
			file.startsWith(`${sha256}.`),
		)
		return name === undefined ? null : join(folder, name)
	}

	has(sha256: string) {
		return Promise.resolve(this.pathOf(sha256) !== null)
	}

	get(sha256: string) {
		const path = this.pathOf(sha256)
		return Promise.resolve(path === null ? null : Bun.file(path).stream())
	}

	async put(
		sha256: string,
		body: ReadableStream<Uint8Array>,
		meta: { contentType: string; size: number },
		signal: AbortSignal,
	) {
		signal.throwIfAborted()
		if (this.pathOf(sha256) !== null) {
			await body.cancel().catch(() => {})
			return
		}
		await this.#write(body, signal, async (temp, written) => {
			if (written.sha256 !== sha256 || written.size !== meta.size)
				throw new Error(`These bytes are not ${sha256}.`)
			await this.#publish(temp, sha256, meta.contentType)
		})
	}

	async ingest(
		body: ReadableStream<Uint8Array>,
		hint: { contentType?: string; url?: string },
		signal: AbortSignal,
	): Promise<FileFacts> {
		const contentType = typeOf(hint)
		return await this.#write(body, signal, async (temp, written) => {
			const probed = await probeMedia(contentType, readerOf(temp, written.size))
			await this.#publish(temp, written.sha256, contentType)
			return { ...written, contentType, ...probed }
		})
	}

	/** Bytes go to a temporary file first; only a whole one gets its name. */
	async #write<T>(
		body: ReadableStream<Uint8Array>,
		signal: AbortSignal,
		use: (
			temp: string,
			written: { sha256: string; size: number },
		) => Promise<T>,
	): Promise<T> {
		signal.throwIfAborted()
		const temp = join(this.#root, 'tmp', randomUUID())
		const reader = body.getReader()
		const onAbort = () => {
			void reader.cancel(signal.reason).catch(() => {})
		}
		signal.addEventListener('abort', onAbort, { once: true })
		try {
			const hash = createHash('sha256')
			let size = 0
			const handle = await open(temp, 'wx')
			try {
				for (;;) {
					signal.throwIfAborted()
					const next = await reader.read()
					if (next.done) break
					signal.throwIfAborted()
					hash.update(next.value)
					size += next.value.byteLength
					await handle.writeFile(next.value)
				}
				signal.throwIfAborted()
				await handle.sync()
			} finally {
				await handle.close()
			}
			return await use(temp, { sha256: hash.digest('hex'), size })
		} finally {
			signal.removeEventListener('abort', onAbort)
			reader.releaseLock()
			await rm(temp, { force: true })
		}
	}

	async #publish(temp: string, sha256: string, contentType: string) {
		if (this.pathOf(sha256) !== null) return
		const folder = join(this.#root, sha256.slice(0, 2))
		mkdirSync(folder, { recursive: true })
		const extension = extensionOf(mediaTypeOf(contentType)) ?? '.bin'
		await rename(temp, join(folder, `${sha256}${extension}`))
	}
}

const readerOf = (path: string, size: number): RangeReader => ({
	size,
	read: async (start, end) => await Bun.file(path).slice(start, end).bytes(),
})
