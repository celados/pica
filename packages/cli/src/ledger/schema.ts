/**
 * The ledger's tables. `one_attempt` is what keeps a request from being paid
 * for twice: an attempt holds its job's only place until it is dismissed,
 * whether it is running, done or failed.
 */
export const SCHEMA_VERSION = 2

export const MIGRATION_V2 = `
CREATE TABLE IF NOT EXISTS file_copies (
	sha256 TEXT NOT NULL REFERENCES files(sha256),
	storage TEXT NOT NULL,
	copied_at INTEGER NOT NULL,
	PRIMARY KEY (sha256, storage)
) STRICT;
`

export const SCHEMA = `
CREATE TABLE jobs (
	id TEXT PRIMARY KEY,
	identity TEXT NOT NULL UNIQUE,
	model TEXT NOT NULL,
	input TEXT NOT NULL,
	take INTEGER NOT NULL,
	created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE attempts (
	id TEXT PRIMARY KEY,
	job_id TEXT NOT NULL REFERENCES jobs(id),
	provider TEXT NOT NULL,
	run_id TEXT NOT NULL,
	owner INTEGER NOT NULL,
	state TEXT NOT NULL CHECK (state IN
		('claimed', 'sending', 'unknown', 'accepted', 'delivering', 'done', 'failed')),
	wire TEXT,
	request_id TEXT,
	ticket TEXT,
	draft TEXT,
	result TEXT,
	failure TEXT,
	trouble TEXT,
	rate_card TEXT,
	quote TEXT,
	quoted_nano_usd INTEGER NOT NULL,
	cost_nano_usd INTEGER,
	claimed_at INTEGER NOT NULL,
	sent_at INTEGER,
	settled_at INTEGER,
	dismissed_at INTEGER,
	UNIQUE (provider, request_id),
	CHECK (state <> 'claimed' OR wire IS NULL),
	CHECK (state IN ('claimed', 'failed') OR wire IS NOT NULL),
	CHECK (state <> 'accepted' OR ticket IS NOT NULL),
	CHECK (state <> 'delivering' OR draft IS NOT NULL),
	CHECK (state <> 'done' OR result IS NOT NULL),
	CHECK ((state = 'failed') = (failure IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX one_attempt ON attempts (job_id) WHERE dismissed_at IS NULL;
CREATE INDEX attempts_by_claim ON attempts (claimed_at);
CREATE TABLE files (
	sha256 TEXT PRIMARY KEY,
	content_type TEXT NOT NULL,
	bytes INTEGER NOT NULL,
	width INTEGER,
	height INTEGER,
	duration_seconds REAL,
	fps REAL,
	source_url TEXT,
	created_at INTEGER NOT NULL
) STRICT;
${MIGRATION_V2}
`
