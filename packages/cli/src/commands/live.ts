import { defineBase, domainError } from '@celados/argc'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import * as v from 'valibot'

import {
	BoardStore,
	defaultBoardName,
	resolveBoardRoot,
} from '../boards/store.ts'
import { findProjectConfig } from '../config/load.ts'
import { enabled, link } from '../live/link.ts'
import { dataDir } from '../paths.ts'

export default defineBase({ jsonSchema: toStandardJsonSchema }).command(
	{
		description:
			'Open the latest plan or run for this board in your browser and print its local link. Read only. Never runs a script.',
		input: v.object({
			board: v.optional(
				v.pipe(
					v.string(),
					v.nonEmpty(),
					v.description('Board name. Defaults to the project folder name.'),
				),
			),
		}),
	},
	async (ctx) => {
		if (!enabled())
			throw domainError('LIVE_DISABLED', 'Live pages are disabled.', {
				hint: 'Set PICA_LIVE=1 to enable them.',
			})
		const root = resolveBoardRoot(
			process.cwd(),
			findProjectConfig(process.cwd()),
		)
		const path = join(dataDir(), 'boards.db')
		const store = existsSync(path)
			? new BoardStore(path, { readOnly: true })
			: null
		try {
			const board = store?.board(
				root,
				ctx.input.board?.trim() || defaultBoardName(root),
			)
			const traceId = board && store?.latest(board.id)
			if (!traceId)
				throw domainError('NO_TRACE', 'No plan or run on this board.', {
					hint: 'Start with pica plan --code - < clip.js.',
				})
			const url = await link({ boardId: board.id, traceId }, () => {})
			if (!url)
				throw domainError(
					'LIVE_UNAVAILABLE',
					'Could not start the local page.',
					{ hint: 'Check the data folder and retry pica live.' },
				)
			const browser = spawn(
				process.platform === 'darwin' ? 'open' : 'xdg-open',
				[url],
				{ stdio: 'ignore', detached: true },
			)
			browser.on('error', () => {})
			browser.unref()
			return url
		} finally {
			store?.close()
		}
	},
)
