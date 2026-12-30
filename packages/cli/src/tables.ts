import { Database } from 'bun:sqlite'

/**
 * Everything `pica query` can be asked, written once: its help prints this text,
 * `sqlite_schema` answers with it, error hints read the columns from it, and the
 * in-memory tables are created by it. A comment inside the parentheses survives
 * in `sqlite_schema`; one after them does not.
 */

/** The model catalog. The cached database has more constraints and the same columns. */
export const CATALOG_TABLES_SQL = `CREATE TABLE models ( -- every model fal and Higgsfield serve. Its parameters and response as TypeScript: SELECT spec('<id>')
	id TEXT,              -- 'fal:<endpoint>' or 'hf:<model>' as spec(id) and generate() take it
	provider TEXT,        -- 'fal' | 'hf'
	name TEXT,            -- display name
	description TEXT,
	task TEXT,            -- text-to-image | image-to-image | text-to-video | image-to-video | video-to-video | audio-to-video | text-to-audio | text-to-speech | audio-to-audio | speech-to-text | image-to-3d | text-to-3d | vision | other
	category TEXT,        -- vendor category/output type before normalization (e.g. 'video-to-audio', 'video')
	takes TEXT,           -- comma-separated input media (for finding only): text,image,video,audio,3d,document,file
	makes TEXT,           -- comma-separated output media (for finding only): text,image,video,audio,3d,file
	unit_price REAL,      -- USD per unit (fal; null when unpublished or credit-priced)
	unit TEXT,            -- billing unit for unit_price: image(s) | megapixel(s) | second(s) | video(s) | request(s) | ...
	default_usd REAL,     -- USD for one call with the model's default parameters, to compare models by ; hf credits count at usdPerCredit of pica.config.ts. Null with quotable = 1: the parameters decide it, pica plan tells. Null with quotable = 0: no price, so pica does not send it
	default_credits REAL, -- credits for one default non-unlim request (hf; null when USD-priced or unquotable)
	quotable INTEGER,     -- 1: pica can quote before sending without budget.allowUnpriced; 0: needs allowUnpriced
	popularity_rank INTEGER, -- 1 = most popular in provider listing; 1000000 when the vendor says nothing
	released_at TEXT,     -- ISO 8601 release date (null when unpublished)
	updated_at TEXT,      -- ISO 8601 last update date (null when unpublished)
	retires_at TEXT,      -- ISO 8601 date the vendor turns it off (null: none announced)
	replacement TEXT,     -- model id the vendor names in its place, or null
	tags TEXT,            -- comma-separated lowercase tags
	family TEXT,          -- model family or maker (e.g. 'nano-banana-3', 'Kling', 'Meshy')
	kind TEXT,            -- 'inference' | 'training'
	license TEXT          -- 'commercial' | 'research' | 'private' (null when unpublished)
);
CREATE TABLE model_fields ( -- one row per parameter and response field, to find models by what they accept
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
CREATE TABLE examples ( -- prompts and inputs the vendor shows
	model TEXT,           -- joins models.id
	field TEXT,           -- input field name ('prompt', 'image_urls') or '*' for full input
	prompt TEXT,          -- prompt/text string when this example is one, else null
	value TEXT            -- raw string or JSON input value
);
CREATE VIRTUAL TABLE models_fts USING fts5(id, name, description, tags, examples); -- full-text search; wrap punctuation in double quotes: MATCH '"text-to-image"'`

/** Past work, copied from this machine's ledger. */
export const LEDGER_TABLES_SQL = `CREATE TABLE jobs ( -- one row per distinct request made on this machine
	id TEXT, -- job_…: made from model, input, file contents and take, so the same request has the same id
	model TEXT, -- joins models.id
	take INTEGER, -- 0, or which further draw of the same input
	prompt TEXT, -- input.prompt, when there is one
	input TEXT, -- JSON; a file is {"$file": sha256}
	state TEXT, -- claimed | sending | unknown | accepted | delivering | done | failed; null: given up, not asked for again
	attempt TEXT, -- the attempt that speaks for it
	result TEXT, -- JSON as the provider gave it, files as above
	cost_usd REAL, -- all its attempts; the quote where the cost is not known
	created_at TEXT -- ISO 8601, UTC
);
CREATE TABLE attempts ( -- each time a job was sent and may have been paid
	id TEXT, job TEXT, provider TEXT, run TEXT, state TEXT,
	failure_kind TEXT, -- rejected | busy | account | failed; only failed may have been charged
	failure TEXT,
	trouble TEXT, -- why the last read failed, while it still goes on
	quoted_usd REAL, cost_usd REAL,
	claimed_at TEXT, sent_at TEXT, settled_at TEXT, dismissed_at TEXT
);
CREATE TABLE files ( -- inputs and results stored on this machine
	sha256 TEXT, path TEXT, content_type TEXT, bytes INTEGER,
	width INTEGER, height INTEGER, duration_seconds REAL, fps REAL, created_at TEXT
);
CREATE TABLE job_files ( -- which job took or made which file
	job TEXT, role TEXT, -- input | output
	pointer TEXT, -- where in input or result: /images/0
	sha256 TEXT
);
CREATE VIEW spend AS SELECT date(a.claimed_at, 'localtime') AS day, j.model,
	a.provider, count(*) AS attempts, sum(coalesce(a.cost_usd, a.quoted_usd)) AS usd
	FROM attempts a JOIN jobs j ON j.id = a.job GROUP BY 1, 2, 3;
CREATE VIRTUAL TABLE jobs_fts USING fts5(id UNINDEXED, model, prompt, tokenize='porter unicode61'); -- full-text search over past prompts`

export const ACCOUNTS_TABLE_SQL = `CREATE TABLE accounts ( -- the accounts in pica.config.ts, balances read from the vendors now (free)
	id TEXT, -- 'fal:<account>' | 'hf:<account>'; joins attempts.provider and spend.provider
	provider TEXT, -- 'fal' | 'hf'; joins models.provider
	account TEXT, -- its name in pica.config.ts
	priority INTEGER, -- 1 is asked first of its provider, the next one when it certainly cannot take a request
	plan TEXT,
	balance_usd REAL, -- prepaid dollars left (fal), else null
	credits REAL, -- credits left (hf), else null
	usd_per_credit REAL,
	state TEXT, -- ready | refused (a person must act) | no_answer
	trouble TEXT -- why it is not ready
);`

export const CONFIG_TABLE_SQL = `CREATE TABLE config ( -- what applies in this folder: pica.config.ts here or above it, over the shared ~/.pica/pica.config.ts
	key TEXT, -- providers | budget.perRunUsd | budget.perDayUsd | budget.allowUnpriced | outDir | storage
	value TEXT, -- lists as JSON; null: not set
	file TEXT -- the file that says so, links followed; read or edit it (types: pica @doc.peek config.d.ts). null: the default
);`

export const REVIEWS_TABLE_SQL = `CREATE TABLE reviews ( -- one row per mark, or one row with node NULL for a review without marks
  review TEXT, -- resume with pica live --review rev_…
  board TEXT, trace TEXT, command TEXT,
  opened_at TEXT, handed_at TEXT, taken_at TEXT, -- UTC. Handed but not taken can still be withdrawn.
  node INTEGER, line INTEGER, pointer TEXT, -- JSON Pointer within a result, NULL for the whole step
  verdict TEXT, -- pick, drop, or NULL
  note TEXT, job TEXT -- job_… when known
);`

const ALL_TABLES_SQL = [
	CATALOG_TABLES_SQL,
	LEDGER_TABLES_SQL,
	ACCOUNTS_TABLE_SQL,
	CONFIG_TABLE_SQL,
	REVIEWS_TABLE_SQL,
].join('\n')

/** All tables and no rows: what a question about the structure is asked of. */
export function openStructure(): Database {
	const db = new Database(':memory:', { strict: true })
	db.run(ALL_TABLES_SQL)
	db.function('is_internal', (name) => (isIndexInternal(name) ? 1 : 0))
	return db
}

/** The tables SQLite keeps behind a full-text index, which nobody should query. */
export const isIndexInternal = (name: unknown): boolean =>
	typeof name === 'string' &&
	/^\w+_fts_(?:data|idx|content|docsize|config)$/u.test(name)

let columns: ReadonlyMap<string, readonly string[]> | null = null

/** Every table with its columns, in the order the help prints them. */
export function tableColumns(): ReadonlyMap<string, readonly string[]> {
	if (columns) return columns
	const db = openStructure()
	try {
		const names = db
			.query("SELECT name FROM sqlite_schema WHERE type IN ('table', 'view')")
			.all() as { name: string }[]
		columns = new Map(
			names
				.filter(({ name }) => !isIndexInternal(name))
				.map(({ name }) => {
					const cols = db
						.query('SELECT name FROM pragma_table_info(?)')
						.all(name) as { name: string }[]
					return [
						name,
						[
							...cols.map((col) => col.name),
							...(name.endsWith('_fts') ? ['rank'] : []),
						],
					]
				}),
		)
		return columns
	} finally {
		db.close()
	}
}
