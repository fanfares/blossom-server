-- Takedown blocks. A tombstone alone is cleared when the same bytes are
-- uploaded again (that is how an owner re-adds a file they deleted), so a
-- removed file (NCII, abuse) could come straight back at the same URL. A
-- block is never cleared by an upload: uploads of a blocked hash are refused
-- and both read paths answer 404 while it exists. Only an operator removes it.
CREATE TABLE IF NOT EXISTS blob_blocks (
  sha256 TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  blocked_at INTEGER NOT NULL
);
