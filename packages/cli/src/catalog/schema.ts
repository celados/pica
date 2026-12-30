import { closestName } from '@celados/pica-core/schema'
import { isValidEndpoint } from '@celados/pica-fal/client'
import { isValidHiggsfieldModel } from '@celados/pica-higgsfield/schema'

/**
 * SQLite schema for the local model catalog cache, SQL inspection for lazy
 * loading and missing-ID detection, and actionable error hints for `pica query`.
 */

/** Bumping this rebuilds local SQLite tables from cached `package.json.zst` without a download. */
export const CATALOG_TABLE_VERSION = 3

const CATALOG_TABLES: ReadonlySet<string> = new Set([
	'models',
	'model_fields',
	'examples',
	'models_fts',
	'catalog_meta',
	'model_schemas',
])

const LEDGER_TABLES: ReadonlySet<string> = new Set([
	'jobs',
	'attempts',
	'files',
	'job_files',
	'spend',
	'jobs_fts',
])

const ACCOUNT_TABLES: ReadonlySet<string> = new Set(['accounts'])

const INTROSPECTION_TABLES: ReadonlySet<string> = new Set([
	'sqlite_master',
	'sqlite_schema',
	'sqlite_temp_master',
	'sqlite_temp_schema',
])

const ALL_QUERY_TABLES: readonly string[] = [
	'models',
	'model_fields',
	'examples',
	'models_fts',
	'jobs',
	'attempts',
	'files',
	'job_files',
	'spend',
	'jobs_fts',
	'accounts',
]

const TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
	models: [
		'id',
		'provider',
		'name',
		'description',
		'task',
		'category',
		'takes',
		'makes',
		'unit_price',
		'unit',
		'default_credits',
		'quotable',
		'popularity_rank',
		'released_at',
		'updated_at',
		'retires_at',
		'replacement',
		'tags',
		'family',
		'kind',
		'license',
	],
	model_fields: [
		'model',
		'dir',
		'path',
		'type',
		'required',
		'is_file',
		'default_value',
		'enum_values',
		'description',
	],
	examples: ['model', 'field', 'prompt', 'value'],
	models_fts: ['id', 'name', 'description', 'tags', 'examples', 'rank'],
	catalog_meta: ['key', 'value'],
	model_schemas: ['model', 'input_schema', 'output_schema'],
	jobs: [
		'id',
		'model',
		'take',
		'prompt',
		'input',
		'state',
		'attempt',
		'result',
		'cost_usd',
		'created_at',
	],
	attempts: [
		'id',
		'job',
		'provider',
		'run',
		'state',
		'failure_kind',
		'failure',
		'trouble',
		'quoted_usd',
		'cost_usd',
		'claimed_at',
		'sent_at',
		'settled_at',
		'dismissed_at',
	],
	files: [
		'sha256',
		'path',
		'content_type',
		'bytes',
		'width',
		'height',
		'duration_seconds',
		'fps',
		'created_at',
	],
	job_files: ['job', 'role', 'pointer', 'sha256'],
	spend: ['day', 'model', 'provider', 'attempts', 'usd'],
	jobs_fts: ['id', 'model', 'prompt', 'rank'],
	accounts: [
		'id',
		'provider',
		'account',
		'priority',
		'plan',
		'balance_usd',
		'credits',
		'usd_per_credit',
		'state',
		'trouble',
	],
}

/** Semantic column aliases agents commonly guess instead of the real names. */
const COLUMN_ALIASES: Readonly<Record<string, readonly string[]>> = {
	balance: ['balance_usd', 'credits'],
	price: ['unit_price', 'default_credits'],
	cost: ['unit_price', 'default_credits', 'cost_usd'],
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
CREATE INDEX idx_models_credits ON models(default_credits);
CREATE INDEX idx_models_released ON models(released_at);
CREATE INDEX idx_models_popularity ON models(popularity_rank);
CREATE INDEX idx_models_quotable ON models(quotable);
CREATE INDEX idx_model_fields_model ON model_fields(model, dir);
CREATE INDEX idx_model_fields_path ON model_fields(path, dir);
CREATE INDEX idx_model_fields_file ON model_fields(is_file, dir);
CREATE INDEX idx_examples_model ON examples(model);
`

/** Human-readable schema printed by `pica query --help`. */
export const CATALOG_VIEWS = `-- Model catalog (cached under $XDG_CACHE_HOME/pica; downloaded on first use, checked hourly in the background; loaded only when named)
-- Function: spec(id) -> TypeScript Params & Response declaration (same as \`pica peek\`; NULL when unknown).
--           Usable in SELECT, WHERE, ORDER BY, joins. Output caps at 10 distinct declarations per query (shows ids + \`pica peek\` hint for the rest).
CREATE TABLE models (
	id TEXT,              -- 'fal:<endpoint>' or 'hf:<model>' (pass directly to spec(id) / pica peek / generate)
	provider TEXT,        -- 'fal' | 'hf'
	name TEXT,            -- display name
	description TEXT,
	task TEXT,            -- text-to-image | image-to-image | text-to-video | image-to-video | video-to-video | audio-to-video | text-to-audio | text-to-speech | audio-to-audio | speech-to-text | image-to-3d | text-to-3d | vision | other
	category TEXT,        -- vendor category/output type before normalization (e.g. 'video-to-audio', 'video')
	takes TEXT,           -- comma-separated input media (for finding only): text,image,video,audio,3d,document,file
	makes TEXT,           -- comma-separated output media (for finding only): text,image,video,audio,3d,file
	unit_price REAL,      -- USD per unit (fal; null when unpublished or credit-priced)
	unit TEXT,            -- billing unit for unit_price: image(s) | megapixel(s) | second(s) | video(s) | request(s) | ...
	default_credits REAL, -- credits for one default non-unlim request (hf; null when USD-priced or unquotable)
	quotable INTEGER,     -- 1: pica can quote before sending without budget.allowUnpriced; 0: needs allowUnpriced
	popularity_rank INTEGER, -- 1 = most popular in provider listing; null when vendor says nothing
	released_at TEXT,     -- ISO 8601 release date (null when unpublished)
	updated_at TEXT,      -- ISO 8601 last update date (null when unpublished)
	retires_at TEXT,      -- ISO 8601 date the vendor turns it off (null: none announced)
	replacement TEXT,     -- model id the vendor names in its place, or null
	tags TEXT,            -- comma-separated lowercase tags
	family TEXT,          -- model family or maker (e.g. 'nano-banana-3', 'Kling', 'Meshy')
	kind TEXT,            -- 'inference' | 'training'
	license TEXT          -- 'commercial' | 'research' | 'private' (null when unpublished)
);
CREATE TABLE model_fields (
	model TEXT,           -- joins models.id
	dir TEXT,             -- 'params' | 'response'
	path TEXT,            -- field path: 'prompt', 'mask_url', 'loras[].path'
	type TEXT,            -- TypeScript-like summary: 'File | string', 'File[]', 'number', ...
	required INTEGER,     -- 1 = required, 0 = optional
	is_file INTEGER,      -- 1 = file field (File | string in params, File in response)
	default_value TEXT,   -- JSON-encoded default, or null
	enum_values TEXT,     -- JSON array of allowed values, or null
	description TEXT
);
CREATE TABLE examples (
	model TEXT,           -- joins models.id
	field TEXT,           -- input field name ('prompt', 'image_urls') or '*' for full input
	prompt TEXT,          -- prompt/text string when this example is one, else null
	value TEXT            -- raw string or JSON input value
);
CREATE VIRTUAL TABLE models_fts USING fts5(id, name, description, tags, examples); -- full-text search; wrap punctuation in double quotes: MATCH '"text-to-image"'`

const MAX_EXTRACTED_MODEL_IDS = 5

type SqlTableUsage = {
	usesCatalog: boolean
	usesLedger: boolean
	usesAccounts: boolean
	usesSpec: boolean
	referencedTables: string[]
	namedModelIds: string[]
	firstKeyword: string
	hasMultipleStatements: boolean
}

function isNamedModelId(literal: string): boolean {
	if (literal.startsWith('fal:')) {
		return isValidEndpoint(literal.slice('fal:'.length))
	}
	if (literal.startsWith('hf:')) {
		return isValidHiggsfieldModel(literal.slice('hf:'.length))
	}
	return false
}

/**
 * Tokenizes a SQL statement outside comments and single-quoted string literals
 * to determine:
 * - which table groups it references (catalog, ledger, accounts)
 * - whether it invokes `spec(...)`
 * - any explicit model-id string literals (`'fal:...'`, `'hf:...'`) outside LIKE/GLOB
 * - whether multiple statements separated by `;` are present
 */
export function inspectSqlTables(sql: string): SqlTableUsage {
	const tokens: string[] = []
	const namedModelIds: string[] = []
	const seenModelIds = new Set<string>()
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
				isNamedModelId(literal) &&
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
				if (sql[j] === '(') usesSpec = true
			}
			continue
		}
		lastWord = ''
		i += 1
	}

	let usesCatalog = usesSpec
	let usesLedger = false
	let usesAccounts = false
	const referenced: string[] = []
	const seen = new Set<string>()

	for (const token of tokens) {
		if (INTROSPECTION_TABLES.has(token)) {
			usesCatalog = true
			usesLedger = true
		}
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
			usesAccounts = true
			if (!seen.has(token)) {
				seen.add(token)
				referenced.push(token)
			}
		}
	}

	return {
		usesCatalog,
		usesLedger,
		usesAccounts,
		usesSpec,
		referencedTables: referenced,
		namedModelIds,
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
): { hint: string; did_you_mean?: string[] } {
	const usage = inspectSqlTables(sql)
	const hasMatch = /\bMATCH\b/iu.test(sql)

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
		const near = closestName(missing, ALL_QUERY_TABLES)
		const list = ALL_QUERY_TABLES.join(', ')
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

		const candidateTables =
			usage.referencedTables.length > 0
				? usage.referencedTables
				: ALL_QUERY_TABLES
		const candidateCols = [
			...new Set(candidateTables.flatMap((t) => TABLE_COLUMNS[t] ?? [])),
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
			usage.referencedTables.length === 1
				? ` Columns of ${usage.referencedTables[0]}: ${(TABLE_COLUMNS[usage.referencedTables[0]!] ?? []).join(', ')}.`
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
