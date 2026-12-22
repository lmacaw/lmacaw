-- Visitor reports and the moderation log (spec 2026-12-09). 0006 (AI), 0007 (search) and 0008 (media) belong to other branches.

-- Set when a moderator hides an item; only a moderator can share it again.
ALTER TABLE items ADD COLUMN hidden_at INTEGER;

-- One row per item and reason, and nothing about the visitor who reported it.
CREATE TABLE reports (
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    reason TEXT NOT NULL CHECK (reason IN ('copyright', 'offensive', 'personal_info', 'spam', 'other')),
    count INTEGER NOT NULL DEFAULT 1,
    first_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    resolved_at INTEGER,
    resolved_by TEXT REFERENCES users(id),
    resolution TEXT CHECK (resolution IN ('dismissed', 'hidden')),
    PRIMARY KEY (item_id, reason)
);
CREATE INDEX reports_open_idx ON reports (resolved_at, last_at);

-- item_id has no foreign key, so entries outlive the items they describe.
CREATE TABLE audit_log (
    id TEXT PRIMARY KEY NOT NULL,
    actor_id TEXT NOT NULL REFERENCES users(id),
    action TEXT NOT NULL,
    item_id TEXT,
    target_user_id TEXT,
    detail TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX audit_log_created_idx ON audit_log (created_at DESC, id DESC);
