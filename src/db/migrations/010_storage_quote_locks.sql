-- NUT-20 lock keys for storage mint quotes. A locked quote can only be minted
-- with a signature from its lock key, so its quote id is safe to share with the
-- buyer for NUT-17 payment push. Purchases without a row here are unlocked
-- (older purchases, or a mint without NUT-20).
CREATE TABLE IF NOT EXISTS storage_purchase_locks (
  purchase_id TEXT PRIMARY KEY,
  lock_secret TEXT NOT NULL,
  FOREIGN KEY (purchase_id) REFERENCES storage_purchases(id) ON DELETE CASCADE
);
