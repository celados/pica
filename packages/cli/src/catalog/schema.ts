import { closestName } from '@celados/pica-core/schema'

import type { Vendor } from '../vendors/vendor.ts'

import { tableColumns } from '../tables.ts'
import { BUILTIN_VENDORS } from '../vendors/builtins.ts'
import { vendorOf } from '../vendors/vendor.ts'

/**
 * SQLite schema for the local model catalog cache, SQL inspection for lazy
 * loading and missing-ID detection, and actionable error hints for `pica query`.
 */

/** Bumping this rebuilds local SQLite tables from cached `package.json.zst` without a download. */
export const CATALOG_TABLE_VERSION = 4

const CATALOG_TABLES: ReadonlySet<string> = new Set([
	'models',
	'model_fields',
	'examples',
	'models_fts',
	'catalog_meta',
	'model_schemas',
])

/** Whether the name is a table of the model catalog. */
export const isCatalogTable = (name: string): boolean =>
	CATALOG_TABLES.has(name)

const LEDGER_TABLES: ReadonlySet<string> = new Set([
	'jobs',
	'attempts',
	'files',
	'job_files',
	'spend',
	'jobs_fts',
])

const ACCOUNT_TABLES: ReadonlySet<string> = new Set(['accounts'])

const CONFIG_TABLES: ReadonlySet<string> = new Set(['config'])

const INTROSPECTION_TABLES: ReadonlySet<string> = new Set([
	'sqlite_master',
	'sqlite_schema',
	'sqlite_temp_master',
	'sqlite_temp_schema',
])

/** What agents call a model's signature when they look for a column. */
const SIGNATURE_WORDS: ReadonlySet<string> = new Set([
	'spec',
	'schema',
	'signature',
	'params',
	'parameters',
	'response',
	'input_schema',
	'output_schema',
	'types',
])

/** Semantic column aliases agents commonly guess instead of the real names. */
const COLUMN_ALIASES: Readonly<Record<string, readonly string[]>> = {
	balance: ['balance_usd', 'credits'],
	price: ['default_usd', 'unit_price', 'default_credits'],
	cost: ['default_usd', 'default_credits', 'cost_usd'],
	credits: ['default_credits'],
	credit: ['default_credits'],
	date: ['released_at', 'updated_at'],
	created: ['released_at', 'created_at'],
	popularity: ['popularity_rank'],
	rank: ['popularity_rank'],
	input: ['takes'],
	output: ['makes'],
	inputs: ['takes'],
	outputs: ['makes'],
	media_in: ['takes'],
	media_out: ['makes'],
	field: ['path'],
	field_name: ['path'],
	default: ['default_value'],
	enum: ['enum_values'],
	allowed: ['enum_values'],
	allowed_values: ['enum_values'],
	values: ['enum_values'],
	file: ['is_file'],
	group: ['family'],
	license_type: ['license'],
	model_id: ['id', 'model'],
	endpoint: ['id'],
	endpoint_id: ['id'],
}

/** Internal DDL used to build the local SQLite catalog cache database. */
export const CATALOG_DDL = `
CREATE TABLE catalog_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE TABLE models (
	id TEXT PRIMARY KEY,
	provider TEXT NOT NULL,
	name TEXT NOT NULL,
	description TEXT NOT NULL,
	task TEXT NOT NULL,
	category TEXT,
	takes TEXT NOT NULL,
	makes TEXT NOT NULL,
	unit_price REAL,
	unit TEXT,
	default_usd REAL,
	default_credits REAL,
	quotable INTEGER NOT NULL,
	popularity_rank INTEGER,
	released_at TEXT,
	updated_at TEXT,
	retires_at TEXT,
	replacement TEXT,
	tags TEXT,
	family TEXT,
	kind TEXT,
	license TEXT
);
CREATE TABLE model_schemas (
	model TEXT PRIMARY KEY,
	input_schema TEXT NOT NULL,
	output_schema TEXT
);
CREATE TABLE model_fields (
	model TEXT NOT NULL,
	dir TEXT NOT NULL,
	path TEXT NOT NULL,
	type TEXT NOT NULL,
	required INTEGER NOT NULL,
	is_file INTEGER NOT NULL,
	default_value TEXT,
	enum_values TEXT,
	description TEXT
);
CREATE TABLE examples (
	model TEXT NOT NULL,
	field TEXT NOT NULL,
	prompt TEXT,
	value TEXT NOT NULL
);
CREATE VIRTUAL TABLE models_fts USING fts5(
	id,
	name,
	description,
	tags,
	examples,
	tokenize='porter unicode61'
);
`

export const CATALOG_INDEXES = `
CREATE INDEX idx_models_task ON models(task);
CREATE INDEX idx_models_provider ON models(provider);
CREATE INDEX idx_models_price ON models(unit_price);
CREATE INDEX idx_models_default ON models(default_usd);
CREATE INDEX idx_models_credits ON models(default_credits);
CREATE INDEX idx_models_released ON models(released_at);
CREATE INDEX idx_models_popularity ON models(popularity_rank);
CREATE INDEX idx_models_quotable ON models(quotable);
CREATE INDEX idx_model_fields_model ON model_fields(model, dir);
CREATE INDEX idx_model_fields_path ON model_fields(path, dir);
CREATE INDEX idx_model_fields_file ON model_fields(is_file, dir);
CREATE INDEX idx_examples_model ON examples(model);
`

const MAX_EXTRACTED_MODEL_IDS = 5

type SqlTableUsage = {
	usesCatalog: boolean
	usesLedger: boolean
	usesSpec: boolean
	/** Asks which tables and columns there are (`sqlite_schema`, `PRAGMA`, `pragma_*`). */
	asksStructure: boolean
	referencedTables: string[]
	namedModelIds: string[]
	/** What `spec('…')` was called with as a literal, model id or not. */
	specLiterals: string[]
	firstKeyword: string
	hasMultipleStatements: boolean
}

function isNamedModelId(literal: string, vendors: readonly Vendor[]): boolean {
	const colon = literal.indexOf(':')
	if (colon <= 0) return false
	const vendor = vendorOf(vendors, literal.slice(0, colon))
	return vendor ? vendor.isModelId(literal.slice(colon + 1)) : false
}

/**
 * Tokenizes a SQL statement outside comments and single-quoted string literals
 * to determine:
 * - which table groups it references (catalog, ledger)
 * - whether it invokes `spec(...)`
 * - any explicit model-id string literals (`'<prefix>:...'`) outside LIKE/GLOB
 * - whether multiple statements separated by `;` are present
 */
export function inspectSqlTables(
	sql: string,
	vendors: readonly Vendor[] = BUILTIN_VENDORS,
): SqlTableUsage {
	const tokens: string[] = []
	const namedModelIds: string[] = []
	const seenModelIds = new Set<string>()
	const specLiterals: string[] = []
	let usesSpec = false
	let seenSemicolon = false
	let hasMultipleStatements = false
	let lastWord = ''

	let i = 0
	const len = sql.length

	while (i < len) {
		const ch = sql[i]!
		if (/\s/u.test(ch)) {
			i += 1
			continue
		}
		if (ch === '-' && sql[i + 1] === '-') {
			i += 2
			while (i < len && sql[i] !== '\n') i += 1
			continue
		}
		if (ch === '/' && sql[i + 1] === '*') {
			i += 2
			while (i + 1 < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1
			i = Math.min(i + 2, len)
			continue
		}
		if (ch === ';') {
			if (seenSemicolon) hasMultipleStatements = true
			seenSemicolon = true
			lastWord = ''
			i += 1
			continue
		}
		if (seenSemicolon) hasMultipleStatements = true

		if (ch === "'") {
			i += 1
			let literal = ''
			while (i < len) {
				if (sql[i] === "'") {
					if (sql[i + 1] === "'") {
						literal += "'"
						i += 2
					} else {
						i += 1
						break
					}
				} else {
					literal += sql[i]!
					i += 1
				}
			}
			if (
				lastWord !== 'like' &&
				lastWord !== 'ilike' &&
				lastWord !== 'glob' &&
				lastWord !== 'match' &&
				namedModelIds.length < MAX_EXTRACTED_MODEL_IDS &&
				isNamedModelId(literal, vendors) &&
				!seenModelIds.has(literal)
			) {
				seenModelIds.add(literal)
				namedModelIds.push(literal)
			}
			lastWord = ''
			continue
		}
		if (ch === '"' || ch === '`') {
			const quote = ch
			i += 1
			const start = i
			while (i < len) {
				if (sql[i] === quote) {
					if (sql[i + 1] === quote) i += 2
					else break
				} else {
					i += 1
				}
			}
			const word = sql.slice(start, i).toLowerCase()
			tokens.push(word)
			lastWord = word
			i = Math.min(i + 1, len)
			continue
		}
		if (ch === '[') {
			i += 1
			const start = i
			while (i < len && sql[i] !== ']') i += 1
			const word = sql.slice(start, i).toLowerCase()
			tokens.push(word)
			lastWord = word
			i = Math.min(i + 1, len)
			continue
		}
		if (/[A-Za-z_]/u.test(ch)) {
			const start = i
			while (i < len && /[A-Za-z0-9_]/u.test(sql[i]!)) i += 1
			const word = sql.slice(start, i).toLowerCase()
			tokens.push(word)
			lastWord = word
			if (word === 'spec') {
				let j = i
				while (j < len && /\s/u.test(sql[j]!)) j += 1
				if (sql[j] === '(') {
					usesSpec = true
					const literal = /^\(\s*(?:'([^']*)'|"([^"]*)")\s*\)/u.exec(
						sql.slice(j),
					)
					if (literal) specLiterals.push(literal[1] ?? literal[2]!)
				}
			}
			continue
		}
		lastWord = ''
		i += 1
	}

	let usesCatalog = usesSpec
	let usesLedger = false
	let asksStructure = tokens[0] === 'pragma'
	const referenced: string[] = []
	const seen = new Set<string>()

	for (const token of tokens) {
		if (INTROSPECTION_TABLES.has(token) || token.startsWith('pragma_'))
			asksStructure = true
		if (CATALOG_TABLES.has(token)) {
			usesCatalog = true
			if (!seen.has(token)) {
				seen.add(token)
				referenced.push(token)
			}
		}
		if (LEDGER_TABLES.has(token)) {
			usesLedger = true
			if (!seen.has(token)) {
				seen.add(token)
				referenced.push(token)
			}
		}
		if (ACCOUNT_TABLES.has(token)) {
			if (!seen.has(token)) {
				seen.add(token)
				referenced.push(token)
			}
		}
		if (CONFIG_TABLES.has(token)) {
			if (!seen.has(token)) {
				seen.add(token)
				referenced.push(token)
			}
		}
	}

	return {
		usesCatalog,
		usesLedger,
		usesSpec,
		asksStructure,
		referencedTables: referenced,
		namedModelIds,
		specLiterals,
		firstKeyword: tokens[0] ?? '',
		hasMultipleStatements,
	}
}

const READONLY_KEYWORDS: ReadonlySet<string> = new Set([
	'select',
	'with',
	'explain',
	'values',
	'pragma',
])

export function isReadOnlyStatement(firstKeyword: string): boolean {
	return READONLY_KEYWORDS.has(firstKeyword)
}

/**
 * Produces an actionable hint (and optional `did_you_mean`) for common SQLite
 * and FTS5 mistakes in `pica query`.
 */
export function queryErrorHint(
	sql: string,
	message: string,
	vendors: readonly Vendor[] = BUILTIN_VENDORS,
): { hint: string; did_you_mean?: string[] } {
	const usage = inspectSqlTables(sql, vendors)
	const hasMatch = /\bMATCH\b/iu.test(sql)
	const columns = tableColumns()
	const tables = [...columns.keys()]

	if (
		/fts5:|unterminated string|unable to use function MATCH/iu.test(message)
	) {
		return {
			hint: "FTS5 syntax: use MATCH only on models_fts or jobs_fts, and wrap terms with hyphens, slashes or colons in double quotes inside the SQL string — e.g. WHERE models_fts MATCH '\"text-to-image\"' or MATCH 'transparent AND background'. Full schema: pica query --help",
		}
	}

	const noTable = /no such table:\s*([^\s,)]+)/iu.exec(message)
	if (noTable) {
		const missing = noTable[1]!.replace(/^["`[]|["`\]]$/gu, '')
		const near = closestName(missing, tables)
		const list = tables.join(', ')
		return {
			hint: near
				? `Did you mean "${near}"? Available tables: ${list}. Schema: pica query --help`
				: `Available tables: ${list}. Schema: pica query --help`,
			...(near ? { did_you_mean: [near] } : {}),
		}
	}

	const noCol = /no such column:\s*([^\s,)]+)/iu.exec(message)
	if (noCol) {
		const raw = noCol[1]!.replace(/^["`[]|["`\]]$/gu, '')
		const bare = raw.includes('.') ? raw.split('.').pop()! : raw
		const lowerBare = bare.toLowerCase()

		if (hasMatch && !sql.toLowerCase().includes(`.${lowerBare}`)) {
			const matchQuoted = /MATCH\s+'([^']*)'/iu.exec(sql)?.[1]
			if (matchQuoted && /[-/:.]/u.test(matchQuoted)) {
				return {
					hint: `In FTS5 MATCH, punctuation like "-", "/" or ":" is parsed as an operator or column filter (causing "${message}"). Wrap the term in double quotes: MATCH '"${matchQuoted.replaceAll('"', '')}"'. Valid models_fts columns: id, name, description, tags, examples. Schema: pica query --help`,
				}
			}
		}

		if (
			usage.referencedTables.includes('models') &&
			SIGNATURE_WORDS.has(lowerBare)
		)
			return {
				hint: `A model's parameters and response are a function, not a column: SELECT id, spec(id) FROM models WHERE …`,
				did_you_mean: ['spec(id)'],
			}

		const candidateTables =
			usage.referencedTables.length > 0 ? usage.referencedTables : tables
		const candidateCols = [
			...new Set(candidateTables.flatMap((t) => columns.get(t) ?? [])),
		]
		const suggestions: string[] = []
		const aliased = COLUMN_ALIASES[lowerBare]
		if (aliased) {
			for (const col of aliased) {
				if (candidateCols.includes(col) && !suggestions.includes(col)) {
					suggestions.push(col)
				}
			}
		}
		const near = closestName(bare, candidateCols)
		if (near && !suggestions.includes(near)) suggestions.push(near)

		const tableSummary =
			usage.referencedTables.length === 1 &&
			columns.has(usage.referencedTables[0]!)
				? ` Columns of ${usage.referencedTables[0]}: ${(columns.get(usage.referencedTables[0]!) ?? []).join(', ')}.`
				: ' All tables and columns: pica query --help'
		return {
			hint:
				suggestions.length > 0
					? `Did you mean ${suggestions.map((s) => `"${s}"`).join(' or ')}?${tableSummary}`
					: `Unknown column "${raw}".${tableSummary}`,
			...(suggestions.length > 0 ? { did_you_mean: suggestions } : {}),
		}
	}

	const ambiguous = /ambiguous column name:\s*([^\s,)]+)/iu.exec(message)
	if (ambiguous) {
		const col = ambiguous[1]!
		return {
			hint: `Qualify "${col}" with its table alias (for example m.${col} or f.${col}). Schema: pica query --help`,
		}
	}

	if (/readonly database/iu.test(message)) {
		return {
			hint: '`pica query` is read-only. Pass a SELECT or WITH query; tables and examples: pica query --help',
		}
	}

	return { hint: 'The tables, columns and examples: pica query --help' }
}
