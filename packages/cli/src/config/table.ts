import type { Database } from 'bun:sqlite'

import { resolve } from 'node:path'

import type { ConfigLayer } from './define.ts'
import type { LoadedConfig } from './load.ts'

import { CONFIG_TABLE_SQL } from '../tables.ts'

/** The config of this folder as rows: what applies, and the file that says so. */
export function insertConfig(db: Database, loaded: LoadedConfig): void {
	const { config, layers, root } = loaded
	const fileOf = (says: (layer: ConfigLayer) => unknown) =>
		layers.find(({ layer }) => says(layer) !== undefined)?.path ?? null
	const { storage, budget } = config
	db.run(CONFIG_TABLE_SQL)
	const insert = db.query('INSERT INTO config VALUES (?, ?, ?)')
	insert.run(
		'providers',
		JSON.stringify(
			config.providers.map((each) => `${each.kind}:${each.account}`),
		),
		fileOf((layer) => layer.providers),
	)
	for (const name of ['perRunUsd', 'perDayUsd', 'allowUnpriced'] as const)
		insert.run(
			`budget.${name}`,
			JSON.stringify(budget[name]),
			fileOf((layer) => layer.budget?.[name]),
		)
	insert.run(
		'outDir',
		resolve(root, config.outDir),
		fileOf((layer) => layer.outDir),
	)
	insert.run(
		'storage',
		storage
			? `${storage.kind}:${storage.accountId}/${storage.bucket}${storage.prefix ? `/${storage.prefix}` : ''}`
			: null,
		fileOf((layer) => layer.storage),
	)
}
