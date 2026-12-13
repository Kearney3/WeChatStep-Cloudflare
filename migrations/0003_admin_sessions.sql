CREATE TABLE admin_sessions (
    verifier TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
);

CREATE INDEX admin_sessions_expiry ON admin_sessions (expires_at);
