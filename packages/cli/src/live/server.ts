import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { isAlive } from '../boards/store.ts'
import { dataDir } from '../paths.ts'
import { applyEdit } from './edit.ts'
import { serveFile } from './file.ts'
import { Reader } from './read.ts'
import {
	find,
	origin,
	proof,
	publish,
	retire,
	type Instance,
} from './registry.ts'

const idle = 30 * 60 * 1000
const missing = () => new Response(null, { status: 404 })

type Client = {
	board: string
	trace: string
	stream: ReadableStreamDefaultController<Uint8Array>
	last: string
	pid: number | null
}
const encoder = new TextEncoder()

function send(client: Client, reader: Reader) {
	const page = reader.page(client.board, client.trace)
	if (!page) return
	const state = page.snapshot
	const next = JSON.stringify(state)
	if (!next || client.last === next) return
	client.stream.enqueue(encoder.encode('data: ' + next + '\n\n'))
	client.last = next
	client.pid = state.status === 'running' ? page.pid : null
}

export async function startServer(
	assets: Record<string, string>,
	home = dataDir(),
) {
	const last = await find(home)
	if (last.state !== 'gone') return
	const reader = new Reader(home)
	const clients = new Set<Client>()
	let touched = Date.now()
	let instance: Instance | null = null
	const listen = (port: number) =>
		Bun.serve({
			hostname: '127.0.0.1',
			port,
			async fetch(request, server) {
				const site = origin(server.port!)
				const source = request.headers.get('origin')
				const host = request.headers.get('host')
				if (
					!instance ||
					host !== new URL(site).host ||
					(source !== null && source !== site) ||
					!['GET', 'HEAD', 'POST'].includes(request.method)
				)
					return new Response(null, { status: 403 })
				const url = new URL(request.url)
				const ping = /^\/ping\/([a-f0-9-]{36})$/u.exec(url.pathname)
				if (ping && request.method === 'GET') {
					touched = Date.now()
					return new Response(proof(instance.key, ping[1]!))
				}
				const match =
					/^\/([a-f0-9]{64})\/(brd_[a-f0-9-]+)\/(trc_[a-f0-9-]+)\/(.*)$/u.exec(
						url.pathname,
					)
				if (!match) return missing()
				const [, key, board = '', trace = '', resource = ''] = match
				if (
					proof(instance.key, board) !== key ||
					!reader.boards.page(board, trace)
				)
					return missing()
				touched = Date.now()
				if (request.method === 'POST') {
					if (resource !== 'review' || source !== site)
						return new Response(null, { status: 403 })
					if (
						request.headers
							.get('content-type')
							?.split(';')[0]
							?.trim()
							.toLowerCase() !== 'application/json'
					)
						return new Response(null, { status: 415 })
					const status = applyEdit(
						reader,
						board,
						trace,
						await request.json().catch(() => null),
					)
					if (status === 204 || status === 409) {
						for (const client of clients) {
							if (client.board !== board) continue
							try {
								send(client, reader)
							} catch {
								// A disconnected tab must not turn a committed edit into a failed response.
								version = ''
							}
						}
					}
					return new Response(null, { status })
				}
				if (resource === 'events') {
					if (request.method === 'HEAD')
						return new Response(null, { status: 405 })
					server.timeout(request, 0)
					let client: Client
					const stream = new ReadableStream<Uint8Array>({
						start(controller) {
							client = {
								board,
								trace,
								stream: controller,
								last: '',
								pid: null,
							}
							send(client, reader)
							clients.add(client)
						},
						cancel() {
							clients.delete(client)
							touched = Date.now()
						},
					})
					return new Response(stream, {
						headers: {
							'Content-Type': 'text/event-stream',
							'Cache-Control': 'no-store',
						},
					})
				}
				if (resource === 'state')
					return Response.json(reader.page(board, trace)?.snapshot, {
						headers: { 'Cache-Control': 'no-store' },
					})
				if (resource.startsWith('file/')) {
					const page = reader.page(board, trace)
					return page
						? await serveFile(
								request,
								home,
								page.files,
								resource.slice(5),
							).catch(missing)
						: missing()
				}
				const name = resource || 'index.html'
				if (!Object.hasOwn(assets, name)) return missing()
				const type = name.endsWith('.js')
					? 'text/javascript'
					: name.endsWith('.css')
						? 'text/css'
						: 'text/html'
				return new Response(Buffer.from(assets[name]!, 'base64'), {
					headers: {
						'Content-Type': type + '; charset=utf-8',
						'Content-Encoding': 'gzip',
						'Cache-Control': 'no-store',
						'Referrer-Policy': 'no-referrer',
						'Content-Security-Policy':
							"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self'; connect-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'",
					},
				})
			},
			error: () => new Response(null, { status: 503 }),
		})
	let server: ReturnType<typeof listen>
	try {
		server = listen(43179)
	} catch {
		server = listen(0)
	}
	// Only election needs exclusion. SQLite releases this short lock even on
	// SIGKILL. No expiry, takeover timer or signal to another process.
	try {
		const election = new Database(join(home, 'boards.db'), { readwrite: true })
		try {
			election.run('PRAGMA busy_timeout = 250')
			const port = server.port!
			instance = election
				.transaction(() => publish(home, port, last.instance))
				.immediate()
		} finally {
			election.close()
		}
	} finally {
		if (!instance) {
			void server.stop(true)
			reader.close()
		}
	}
	if (!instance) return
	let version = ''
	let heartbeat = Date.now()
	const tick = setInterval(() => {
		const now = Date.now()
		if (!clients.size) {
			if (now - touched < idle) return
			if (
				reader.boards.active() ||
				reader.ledger
					?.query(
						"SELECT 1 FROM attempts WHERE dismissed_at IS NULL AND state IN ('sending','accepted','delivering') LIMIT 1",
					)
					.get()
			) {
				touched = now
				return
			}
			shutdown()
			return
		}
		try {
			const next = reader.version()
			for (const client of clients) {
				// SIGKILL does not commit anything to SQLite.
				if (version !== next || (client.pid !== null && !isAlive(client.pid)))
					send(client, reader)
				if (now - heartbeat >= 15000)
					client.stream.enqueue(encoder.encode(': keepalive\n\n'))
			}
			version = next
			if (now - heartbeat >= 15000) heartbeat = now
		} catch {
			/* Retry a transient busy or schema change on the next tick. */
		}
	}, 300)
	function shutdown() {
		clearInterval(tick)
		void server?.stop(true)
		reader.close()
		if (instance) retire(home, instance)
	}
	return shutdown
}
