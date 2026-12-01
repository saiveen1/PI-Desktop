-- Diagnostic data is never part of a session's messages, kv or export.
CREATE TABLE IF NOT EXISTS call_trace_store (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    settings TEXT,
    body_bytes INTEGER NOT NULL DEFAULT 0 CHECK (body_bytes >= 0)
);
INSERT OR IGNORE INTO call_trace_store(singleton) VALUES(1);
CREATE TABLE IF NOT EXISTS call_trace_turns (
    turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL, raw_events INTEGER NOT NULL,
    max_entry_kib INTEGER NOT NULL, quota_mib INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS call_trace_entries (
    seq INTEGER PRIMARY KEY,
    turn_id TEXT NOT NULL REFERENCES call_trace_turns(turn_id) ON DELETE CASCADE,
    id TEXT NOT NULL, kind TEXT NOT NULL, attempt INTEGER NOT NULL, at INTEGER NOT NULL,
    format TEXT NOT NULL, state TEXT NOT NULL, UNIQUE(turn_id, id)
);
CREATE INDEX IF NOT EXISTS idx_call_trace_order ON call_trace_entries(turn_id, seq);
CREATE TABLE IF NOT EXISTS call_trace_chunks (
    hash BLOB PRIMARY KEY, body BLOB NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS call_trace_parts (
    seq INTEGER NOT NULL REFERENCES call_trace_entries(seq) ON DELETE CASCADE,
    pos INTEGER NOT NULL, hash BLOB NOT NULL REFERENCES call_trace_chunks(hash),
    PRIMARY KEY(seq, pos)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_call_trace_chunk_refs ON call_trace_parts(hash);
CREATE TRIGGER IF NOT EXISTS call_trace_chunk_added AFTER INSERT ON call_trace_chunks BEGIN
    UPDATE call_trace_store SET body_bytes = body_bytes + length(NEW.body) WHERE singleton = 1;
END;
CREATE TRIGGER IF NOT EXISTS call_trace_chunk_removed AFTER DELETE ON call_trace_chunks BEGIN
    UPDATE call_trace_store SET body_bytes = body_bytes - length(OLD.body) WHERE singleton = 1;
END;
CREATE TRIGGER IF NOT EXISTS call_trace_part_removed AFTER DELETE ON call_trace_parts BEGIN
    DELETE FROM call_trace_chunks WHERE hash = OLD.hash AND NOT EXISTS
        (SELECT 1 FROM call_trace_parts WHERE hash = OLD.hash);
END;
