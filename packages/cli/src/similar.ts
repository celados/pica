import { domainError } from '@celados/argc'
import { closestName } from '@celados/pica-core/schema'
import { Database } from 'bun:sqlite'

import type { Vendor } from './vendors/vendor.ts'

import { formatCatalogAge } from './catalog/cache.ts'
import { BUILTIN_VENDORS } from './vendors/builtins.ts'

/** The command that prints a model's parameters and response. */
export const specCommand = (id: string) =>
	`pica query --sql "SELECT spec('${id}')"`

/** The id somebody meant who left out the provider or wrote it as a path. */
function withProvider(
	db: Database,
	id: string,
	vendors: readonly Vendor[],
): string | null {
	const known = db.query('SELECT 1 FROM models WHERE id = ?')
	const prefixes = vendors.map((each) => each.prefix)
	const candidates = [
		...prefixes
			.filter((prefix) => id.startsWith(`${prefix}/`))
			.map((prefix) => `${prefix}:${id.slice(prefix.length + 1)}`),
		...prefixes.map((prefix) => `${prefix}:${id}`),
	]
	return (
		candidates.find((each) => each !== id && known.get(each) !== null) ?? null
	)
}

/** Said wherever a model is asked for by an id the catalog does not have. */
export function modelNotFound(
	catalog: { dbPath: string; generatedAt: string | null },
	id: string,
	options: {
		now?: number
		checkFailed?: string
		vendors?: readonly Vendor[]
	} = {},
) {
	const now = options.now ?? Date.now()
	const checkFailed = options.checkFailed
	const vendors = options.vendors ?? BUILTIN_VENDORS
	const near = similarModelsInCatalog(catalog.dbPath, id, vendors)
	const age = `Catalog snapshot: ${catalog.generatedAt ?? 'unknown'} (${formatCatalogAge(catalog.generatedAt, now)}).${checkFailed ? ` Looking for a newer one failed (${checkFailed}), so a model added since is not known here.` : ''}`
	return domainError('MODEL_NOT_FOUND', `There is no model ${id}.`, {
		hint: near.length
			? `Did you mean ${near.join(', ')}? ${age}`
			: `Find models with \`pica query --help\`. ${age}`,
		...(near.length ? { did_you_mean: near } : {}),
	})
}

/**
 * Finds model ids in the local catalog that look like `id`, best first.
 * Zero network calls, zero vendor searches.
 */
function similarModelsInCatalog(
	dbPath: string,
	id: string,
	vendors: readonly Vendor[],
): string[] {
	const colon = id.indexOf(':')
	const prefix = colon > 0 ? id.slice(0, colon) : ''
	const bare = colon > 0 ? id.slice(colon + 1) : id
	const out: string[] = []
	const add = (candidate: string) => {
		if (!out.includes(candidate) && out.length < 5) out.push(candidate)
	}

	let db: Database | null = null
	try {
		db = new Database(dbPath, { readonly: true, strict: true })

		const meant = withProvider(db, id, vendors)
		if (meant) return [meant]

		// 1. Levenshtein match on models of the same provider (or all models).
		const rows = (
			prefix
				? db.query('SELECT id FROM models WHERE provider = ?').all(prefix)
				: db.query('SELECT id FROM models').all()
		) as { id: string }[]

		const candidates = rows.map((r) =>
			prefix && r.id.startsWith(`${prefix}:`)
				? r.id.slice(prefix.length + 1)
				: r.id,
		)
		const near = closestName(bare, candidates)
		if (near) add(prefix ? `${prefix}:${near}` : near)

		// 2. Token FTS5 search on segments of the requested id (e.g. `flux`, `schnell`).
		const tokens = bare
			.split(/[/_\-.]+/u)
			.map((t) => t.trim())
			.filter((t) => t.length >= 2 && /^[A-Za-z0-9]+$/u.test(t))
		if (tokens.length > 0 && out.length < 5) {
			const matchQuery = tokens.slice(-3).join(' OR ')
			const ftsRows = (
				prefix
					? db
							.query(
								`SELECT m.id FROM models_fts f
								 JOIN models m ON m.id = f.id
								 WHERE models_fts MATCH ? AND m.provider = ?
								 ORDER BY f.rank LIMIT 5`,
							)
							.all(matchQuery, prefix)
					: db
							.query(
								`SELECT m.id FROM models_fts f
								 JOIN models m ON m.id = f.id
								 WHERE models_fts MATCH ?
								 ORDER BY f.rank LIMIT 5`,
							)
							.all(matchQuery)
			) as { id: string }[]
			for (const row of ftsRows) add(row.id)
		}
	} catch {
		return out
	} finally {
		try {
			db?.close()
		} catch {
			// ignore
		}
	}
	return out
}
