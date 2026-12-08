-- The last good upload allowlist (curator contact list), so a container that
-- wakes from sleep can still hold back a wiped or collapsed list instead of
-- locking every creator out. One row per curator pubkey.
CREATE TABLE IF NOT EXISTS upload_allowlist_snapshots (
  list_pubkey TEXT PRIMARY KEY,
  pubkeys TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  -- When an empty or collapsed list was first seen (the hold runs from here).
  suspect_since INTEGER
);
