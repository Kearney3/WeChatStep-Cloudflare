CREATE TABLE settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    default_schedule TEXT NOT NULL DEFAULT '22:30'
);

INSERT INTO settings (id) VALUES (1);

CREATE TABLE accounts (
    user TEXT PRIMARY KEY,
    credential TEXT NOT NULL,
    device_id TEXT NOT NULL,
    min_steps INTEGER NOT NULL,
    max_steps INTEGER NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('immediate', 'gradual')),
    schedule TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    last_run_date TEXT NOT NULL DEFAULT '',
    last_slot TEXT NOT NULL DEFAULT '',
    CHECK (min_steps BETWEEN 1 AND max_steps AND max_steps <= 100000)
);

CREATE TABLE jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_user TEXT REFERENCES accounts(user) ON DELETE SET NULL,
    display_user TEXT NOT NULL,
    slot TEXT,
    mode_label TEXT NOT NULL,
    min_steps INTEGER NOT NULL,
    max_steps INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'success', 'failed', 'unknown', 'cancelled')),
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    message TEXT
);

CREATE UNIQUE INDEX jobs_slot ON jobs (account_user, slot) WHERE slot IS NOT NULL;
CREATE UNIQUE INDEX jobs_running ON jobs (account_user) WHERE status = 'running';
CREATE UNIQUE INDEX jobs_manual_pending ON jobs (account_user) WHERE status = 'pending' AND slot IS NULL;
CREATE INDEX jobs_pending ON jobs (id) WHERE status = 'pending';
CREATE INDEX jobs_finished ON jobs (finished_at DESC) WHERE finished_at IS NOT NULL;
CREATE INDEX jobs_recent ON jobs (COALESCE(finished_at, created_at) DESC, id DESC);
