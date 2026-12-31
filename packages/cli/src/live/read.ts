import { typeOfUrl } from '@celados/pica-core/media-type'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import type {
	Input,
	Media,
	Snapshot,
	Step,
} from '../../../live/src/protocol.ts'
import type { Attempt } from '../ledger/ledger.ts'

import { assets, cardId } from '../../../live/src/assets.ts'
import { extractEdges } from '../boards/provenance.ts'
import { BoardStore, traceStatus } from '../boards/store.ts'
import { sourceMapOf, typicalTime } from './history.ts'

type PublicAttempt = {
	state: Attempt['state']
	run_id: string
	result: string | null
	failure_kind: string | null
	failure: string | null
	trouble: string | null
	cost: number | null
	claimed_at: number
	settled_at: number | null
}

// Do not construct a Ledger here. Even on an empty machine the viewer must
// never create, migrate, checkpoint or otherwise write the payment database.
function openReader(path: string) {
	return new Database(path, { readonly: true, strict: true })
}

function attempt(db: Database | null, id: string | null) {
	if (!db || !id) return null
	return db
		.query<PublicAttempt, [string]>(`SELECT state, run_id, result,
                json_extract(failure,'$.kind') AS failure_kind,
                json_extract(failure,'$.message') AS failure,
                json_extract(trouble,'$.message') AS trouble,
                cost_nano_usd AS cost, claimed_at, settled_at
             FROM attempts WHERE id = ?`)
		.get(id)
}

function stored(db: Database | null, hash: string): Media | null {
	return (
		db
			?.query<Media, [string]>(
				`SELECT sha256 AS hash, content_type AS type, bytes, fps, 1.0 * width / height AS ratio
                 FROM files WHERE sha256 = ?`,
			)
			.get(hash) ?? null
	)
}

export type FileAccess = { media: Media; local: string | null }

export class Reader {
	readonly boards: BoardStore
	readonly #path: string
	#ledger: Database | null = null
	constructor(home: string) {
		this.boards = new BoardStore(join(home, 'boards.db'))
		this.#path = join(home, 'ledger.db')
	}
	close() {
		this.boards.close()
		this.#ledger?.close()
	}

	// A plan can precede the very first run. Keep both connections alive once
	// opened; data_version only compares reads on the same connection.
	get ledger() {
		if (!this.#ledger && existsSync(this.#path))
			this.#ledger = openReader(this.#path)
		return this.#ledger
	}
	version() {
		const ledger = this.ledger
			?.query<{ data_version: number }, []>('PRAGMA data_version')
			.get()
		return this.boards.dataVersion() + '/' + (ledger?.data_version ?? '-')
	}

	page(board: string, id: string) {
		const trace = this.boards.page(board, id)
		if (!trace) return null
		const inputs = new Map<string, Input>()
		const files = new Map<string, FileAccess>()
		const db = this.ledger
		const latest = this.boards.latest(board)
		const status = traceStatus(trace)
		const durations = new Map<string, number | null>()
		const origins = new Map<string, string>()
		const steps = this.boards.nodes(id).map((node): Step => {
			const parents = new Set<string>()
			for (const { from, fromSha256: hash } of extractEdges(
				node.seq,
				node.params,
			)) {
				if (from.kind === 'step') {
					const source = String(from.step)
					parents.add(
						origins.get(source + from.pointer) ??
							origins.get(source + ':' + hash) ??
							source,
					)
					continue
				}
				const name = from.kind === 'job' ? from.jobId : basename(from.from)
				const key = createHash('sha256')
					.update(JSON.stringify([from, hash]))
					.digest('hex')
				parents.add(key)
				if (inputs.has(key)) continue
				const local =
					trace.command === 'plan' &&
					from.kind === 'file' &&
					!/^(https?:\/\/|sha256:)/u.test(from.from)
						? resolve(trace.cwd, from.from)
						: null
				const media =
					hash && local
						? {
								hash,
								type: typeOfUrl(pathToFileURL(local).href),
								bytes: Bun.file(local).size,
								fps: null,
								ratio: null,
							}
						: hash
							? stored(db, hash)
							: null
				if (media) files.set(media.hash, { media, local })
				inputs.set(key, { id: key, name, media })
			}
			const a = attempt(db, node.attemptId)
			const reused = a !== null && a.run_id !== trace.runId
			const result: unknown = a?.result ? JSON.parse(a.result) : null
			const classified = assets(result, (hash) => {
				const media = stored(db, hash)
				if (media) files.set(hash, { media, local: null })
				return media
			})
			for (const [index, candidate] of classified.outputs.entries()) {
				const source = String(node.seq)
				for (const file of [
					...candidate.attachments,
					...candidate.versions.flatMap((v) => v.formats),
				]) {
					origins.set(source + file.pointer, cardId(source, index))
					origins.set(source + ':' + file.hash, cardId(source, index))
				}
			}
			const state = !a
				? trace.command === 'plan'
					? 'planned'
					: 'waiting'
				: a.state === 'done' || a.state === 'failed' || a.state === 'unknown'
					? a.state
					: a.trouble
						? 'trouble'
						: a.state === 'claimed'
							? 'waiting'
							: 'running'
			if (
				db &&
				(state === 'running' || state === 'trouble') &&
				!durations.has(node.model)
			)
				durations.set(node.model, typicalTime(db, node.model))
			const parameters = Object.fromEntries(
				Object.entries({
					...node.params,
					...(node.take ? { take: node.take } : {}),
				}).flatMap(([key, value]) =>
					key !== 'prompt' &&
					(typeof value === 'string' ||
						typeof value === 'number' ||
						typeof value === 'boolean')
						? [[key, String(value)]]
						: [],
				),
			)
			return {
				id: String(node.seq),
				parents: [...parents],
				statement: node.statement,
				line: node.line,
				title: node.title,
				model: node.model,
				prompt:
					typeof node.params.prompt === 'string' ? node.params.prompt : '',
				parameters,
				quote: node.quoteNanoUsd,
				reason: node.unpricedReason,
				cost: reused ? null : (a?.cost ?? null),
				reused,
				typical: durations.get(node.model) ?? null,
				started: a?.claimed_at ?? null,
				ended: a?.settled_at ?? null,
				state,
				message: a?.failure ?? a?.trouble ?? null,
				mayCharge: a?.failure_kind === 'failed' || state === 'unknown',
				...classified,
				text: state === 'done' ? classified.text : null,
			}
		})
		const snapshot: Snapshot = {
			...this.boards.reviews.view(id),
			name: trace.name,
			command: trace.command,
			code: trace.code,
			source: sourceMapOf(trace.code, this.boards.previousCode(id)),
			status,
			latest: latest === id ? null : latest,
			budget: trace.perRunNanoUsd,
			stopped: trace.stoppedAt
				? { line: trace.stoppedAt.line, step: trace.stoppedAt.step }
				: null,
			steps,
			inputs: [...inputs.values()],
		}
		return { snapshot, files, pid: trace.pid }
	}
}
