import { closestName } from '@celados/pica-core/schema'
import { Database } from 'bun:sqlite'

/**
 * Finds model ids in the local catalog that look like `id`, best first.
 * Zero network calls, zero vendor searches.
 */
export function similarModelsInCatalog(dbPath: string, id: string): string[] {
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
