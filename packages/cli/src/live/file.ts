import { createHash } from 'node:crypto'
import { readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

import type { FileAccess } from './read.ts'

export async function serveFile(
	request: Request,
	home: string,
	files: Map<string, FileAccess>,
	hash: string,
) {
	const access = files.get(hash)
	if (!access || !/^[a-f0-9]{64}$/u.test(hash))
		return new Response(null, { status: 404 })
	const type = access.media.type.split(';')[0]!.toLowerCase()
	let blob: Blob
	if (access.local) {
		// Return the exact bytes checked, even if the path is replaced mid-request.
		const bytes = await Bun.file(access.local).bytes()
		if (createHash('sha256').update(bytes).digest('hex') !== hash)
			return new Response(null, { status: 404 })
		blob = new Blob([bytes])
	} else {
		const path = resultPath(home, hash)
		if (!path) return new Response(null, { status: 404 })
		blob = Bun.file(path)
	}
	const safe =
		/^(image\/(png|jpeg|avif|gif|webp|bmp)|video\/[\w.+-]+|audio\/[\w.+-]+)$/u.test(
			type,
		)
	const image =
		type === 'image/svg+xml' &&
		request.headers.get('sec-fetch-dest') === 'image'
	const headers = new Headers({
		'Content-Type': type || 'application/octet-stream',
		'Accept-Ranges': 'bytes',
		'Content-Disposition': safe || image ? 'inline' : 'attachment',
		'X-Content-Type-Options': 'nosniff',
		'Content-Security-Policy': "default-src 'none'; sandbox",
		'Cache-Control': access.local
			? 'no-store'
			: 'private, max-age=31536000, immutable',
		'Cross-Origin-Resource-Policy': 'same-origin',
	})
	if (type === 'image/svg+xml') headers.set('Vary', 'Sec-Fetch-Dest')
	const range = request.headers.get('range')
	if (range) {
		const match = /^bytes=(\d*)-(\d*)$/u.exec(range)
		const size = blob.size
		const start = match?.[1]
			? Number(match[1])
			: Math.max(0, size - Number(match?.[2]))
		const end =
			match?.[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
		if (!match || start > end || start >= size)
			return new Response(null, {
				status: 416,
				headers: { 'Content-Range': `bytes */${size}` },
			})
		headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
		blob = blob.slice(start, end + 1)
	}
	headers.set('Content-Length', String(blob.size))
	return new Response(request.method === 'HEAD' ? null : blob, {
		status: range ? 206 : 200,
		headers,
	})
}

export function resultPath(home: string, hash: string) {
	if (!/^[a-f0-9]{64}$/u.test(hash)) return null
	const folder = join(home, 'files', hash.slice(0, 2))
	if (!existsSync(folder)) return null
	const name = readdirSync(folder).find((file) => file.startsWith(hash + '.'))
	return name ? join(folder, name) : null
}
