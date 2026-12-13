ALTER TABLE jobs ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX jobs_pending_account ON jobs (account_user, id) WHERE status = 'pending';
