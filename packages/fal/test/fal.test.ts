import { CATALOG } from '@celados/pica-core/catalog'
import { describe, expect, test } from 'bun:test'

import { foldFalFiles } from '../src/client.ts'
import { routeOf } from '../src/routes.ts'

test('every curated model has a route', () => {
	for (const entry of CATALOG) expect(routeOf(entry.id), entry.id).toBeDefined()
})

describe('foldFalFiles', () => {
	test('folds media to URLs, drops request metadata, never folds an unsafe URL', () => {
		const { draft, files } = foldFalFiles({
			video: {
				url: 'https://v3b.fal.media/files/clip.mp4',
				content_type: 'video/mp4',
			},
			audio_files: [{ url: 'https://v3b.fal.media/files/stem' }],
			timings: { inference: 1 },
			status_page: { url: 'https://fal.ai/jobs/123' },
			unsafe: { url: 'http://127.0.0.1/secret.mp4', content_type: 'video/mp4' },
		})
		expect(draft).toEqual({
			video: 'https://v3b.fal.media/files/clip.mp4',
			audio_files: ['https://v3b.fal.media/files/stem'],
			status_page: { url: 'https://fal.ai/jobs/123' },
			unsafe: { url: 'http://127.0.0.1/secret.mp4', content_type: 'video/mp4' },
		})
		expect([...files.keys()]).toEqual([
			'https://v3b.fal.media/files/clip.mp4',
			'https://v3b.fal.media/files/stem',
		])
	})
})
