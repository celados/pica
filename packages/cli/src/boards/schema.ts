/**
 * Schema for `boards.db`, stored beside `ledger.db` in the data folder.
 * Holds live-canvas boards, traces (`plan` / `run`) and their nodes.
 * Edges are derived from file provenance inside `node.params` and never stored
 * twice; job state, cost and results are read from `ledger.db` by `attempt_id`.
 */
export const BOARD_SCHEMA_VERSION = 2

export const BOARD_SCHEMA = `
CREATE TABLE board (
	id TEXT PRIMARY KEY,
	root TEXT NOT NULL,
	name TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	UNIQUE (root, name)
) STRICT;

CREATE TABLE trace (
	id TEXT PRIMARY KEY,
	board_id TEXT NOT NULL REFERENCES board(id),
	command TEXT NOT NULL CHECK (command IN ('plan', 'run')),
	code TEXT NOT NULL,
	code_sha256 TEXT NOT NULL,
	cwd TEXT NOT NULL,
	per_run_nano_usd INTEGER NOT NULL,
	run_id TEXT,
	pid INTEGER NOT NULL,
	fingerprint TEXT,
	stopped_at TEXT,
	started_at INTEGER NOT NULL,
	ended_at INTEGER,
	end_reason TEXT CHECK (end_reason IS NULL OR end_reason IN ('done', 'error', 'budget', 'interrupted')),
	end_code TEXT
) STRICT;

CREATE INDEX trace_by_board ON trace (board_id, started_at DESC);

CREATE TABLE node (
	trace_id TEXT NOT NULL REFERENCES trace(id),
	seq INTEGER NOT NULL,
	model TEXT NOT NULL,
	take INTEGER NOT NULL DEFAULT 0,
	params TEXT NOT NULL,
	statement INTEGER,
	line INTEGER,
	variable TEXT,
	title TEXT,
	plan_kind TEXT CHECK (plan_kind IS NULL OR plan_kind IN ('hit', 'running', 'known', 'estimated', 'failed')),
	quote_nano_usd INTEGER,
	quote_bound TEXT CHECK (quote_bound IS NULL OR quote_bound IN ('exact', 'upper', 'estimate')),
	unpriced_reason TEXT,
	allowed_unpriced INTEGER NOT NULL DEFAULT 0 CHECK (allowed_unpriced IN (0, 1)),
	depends_on_upstream INTEGER NOT NULL DEFAULT 0 CHECK (depends_on_upstream IN (0, 1)),
	job_id TEXT,
	attempt_id TEXT,
	PRIMARY KEY (trace_id, seq)
) STRICT;

CREATE INDEX node_by_job ON node (job_id) WHERE job_id IS NOT NULL;
`

// Keep the released v1 schema above as the starting point for both paths.
export const REVIEWS_V2 = `
CREATE TABLE review (
 id TEXT PRIMARY KEY,
 trace_id TEXT NOT NULL UNIQUE REFERENCES trace(id),
 opened_at INTEGER NOT NULL,
 handed_at INTEGER,
 taken_at INTEGER,
 revision INTEGER NOT NULL DEFAULT 0,
 CHECK(taken_at IS NULL OR handed_at IS NOT NULL)
) STRICT;
CREATE TABLE mark (
 review_id TEXT NOT NULL REFERENCES review(id),
 seq INTEGER NOT NULL,
 pointer TEXT,
 verdict TEXT CHECK(verdict IN ('pick','drop')),
 note TEXT,
 CHECK(verdict IS NOT NULL OR note IS NOT NULL)
) STRICT;
-- NULL is a whole step. The empty string is a valid JSON Pointer (root).
CREATE UNIQUE INDEX one_mark ON mark(review_id,seq,ifnull(pointer,'-'));
CREATE INDEX trace_by_content ON trace(board_id,fingerprint) WHERE fingerprint IS NOT NULL;
`
