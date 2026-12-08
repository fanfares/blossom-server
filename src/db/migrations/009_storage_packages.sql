-- Package upgrades: a bigger package bought mid-term. The purchase is stored as
-- an aligned purchase (new grant ending at the current package expiry, with
-- any earlier-ending grants raised to it). This marks it as an upgrade and
-- records the package size the buyer moves to.
CREATE TABLE IF NOT EXISTS storage_purchase_upgrades (
  purchase_id  TEXT PRIMARY KEY,
  target_units INTEGER NOT NULL CHECK (target_units > 0),
  FOREIGN KEY (purchase_id) REFERENCES storage_purchases(id) ON DELETE CASCADE
);
