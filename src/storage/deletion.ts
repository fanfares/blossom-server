import type { Client } from "@libsql/client";
import type { IBlobStorage } from "./interface.ts";
import { withBlobMutationLock } from "../utils/blob-mutation-lock.ts";
import { mimeToExt } from "../utils/mime.ts";

/**
 * Tombstones distinguish intentional deletion from metadata missing during
 * recovery. A takedown block hides the hash the same way.
 */
export async function isBlobDeleted(
  db: Client,
  sha256: string,
): Promise<boolean> {
  const result = await db.execute({
    sql: "SELECT 1 FROM blob_deletions WHERE sha256 = ? " +
      "UNION ALL SELECT 1 FROM blob_blocks WHERE sha256 = ? LIMIT 1",
    args: [sha256, sha256],
  });
  return result.rows.length > 0;
}

/** Refusal text for an upload of a taken-down file. */
export const BLOCKED_UPLOAD_MESSAGE =
  "This file was removed from this server and cannot be uploaded again";

/** True when an operator took this hash down; uploads of it are refused. */
export async function isBlobBlocked(
  db: Client,
  sha256: string,
): Promise<boolean> {
  const result = await db.execute({
    sql: "SELECT 1 FROM blob_blocks WHERE sha256 = ?",
    args: [sha256],
  });
  return result.rows.length > 0;
}

/**
 * Takes a blob down for good: records the block, then hides the blob with a
 * tombstone whose physical cleanup the prune loop retries until R2 or the
 * disk no longer holds it. Works for a hash this server never stored too, so
 * a known-bad file can be blocked before anyone uploads it.
 *
 * Edge caches still hold copies (blob responses are immutable for a year):
 * purge them at Cloudflare as the README takedown runbook says.
 *
 * Without a metadata row (legacy objects, or bytes whose row was lost) the
 * stored extension is unknown; pass `extHint` (the extension the file was
 * served with, "" for a bare hash) so the stored copy is deleted too.
 * Without it the block still hides the file, but the bytes stay.
 *
 * @param db Server database.
 * @param sha256 Lowercase hex hash.
 * @param reason Short operator note, e.g. a report id. Never personal data.
 * @param extHint Stored extension to delete when there is no metadata row.
 * @returns Whether a stored blob row was hidden by this call.
 */
export async function blockBlob(
  db: Client,
  sha256: string,
  reason: string,
  extHint?: string,
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const existing = await db.execute({
    sql: "SELECT type FROM blobs WHERE sha256 = ?",
    args: [sha256],
  });
  const statements = [{
    sql:
      "INSERT OR IGNORE INTO blob_blocks (sha256, reason, blocked_at) VALUES (?, ?, ?)",
    args: [sha256, reason, now],
  }];
  const ext = existing.rows.length > 0
    ? mimeToExt(existing.rows[0][0] as string | null)
    : extHint;
  if (ext !== undefined) {
    statements.push({
      sql:
        "INSERT OR REPLACE INTO blob_deletions (sha256, extension, deleted_at, cleanup_done) VALUES (?, ?, ?, 0)",
      args: [sha256, ext, now],
    });
  }
  if (existing.rows.length > 0) {
    statements.push({
      sql: "DELETE FROM blobs WHERE sha256 = ?",
      args: [sha256],
    });
  }
  await db.batch(statements, "write");
  return existing.rows.length > 0;
}

/** Caller must hold the hash lock. Hide the blob durably before attempting physical removal. */
export async function deleteStoredBlob(
  db: Client,
  storage: IBlobStorage,
  sha256: string,
  ext: string,
): Promise<void> {
  await db.batch([
    {
      sql:
        "INSERT OR REPLACE INTO blob_deletions (sha256, extension, deleted_at) VALUES (?, ?, ?)",
      args: [sha256, ext, Math.floor(Date.now() / 1000)],
    },
    { sql: "DELETE FROM blobs WHERE sha256 = ?", args: [sha256] },
  ], "write");
  if (!(await storage.remove(sha256, ext))) {
    throw new Error(
      "Blob hidden, but physical deletion failed; cleanup will retry",
    );
  }
  await db.execute({
    sql: "UPDATE blob_deletions SET cleanup_done = 1 WHERE sha256 = ?",
    args: [sha256],
  });
}

/** Retry physical deletion; retain tombstones so leftover extension aliases stay hidden. */
export async function retryBlobDeletions(
  db: Client,
  storage: IBlobStorage,
): Promise<void> {
  const rows = await db.execute(
    "SELECT sha256 FROM blob_deletions WHERE cleanup_done = 0 ORDER BY deleted_at LIMIT 100",
  );
  for (const row of rows.rows) {
    const hash = String(row[0]);
    try {
      await withBlobMutationLock(hash, async () => {
        const current = await db.execute({
          sql:
            "SELECT extension FROM blob_deletions WHERE sha256 = ? AND cleanup_done = 0",
          args: [hash],
        });
        if (!current.rows.length) return;
        const ext = String(current.rows[0][0]);
        if (
          !(await storage.remove(hash, ext)) && await storage.has(hash, ext)
        ) {
          throw new Error("Physical deletion still pending");
        }
        await db.execute({
          sql: "UPDATE blob_deletions SET cleanup_done = 1 WHERE sha256 = ?",
          args: [hash],
        });
      });
    } catch (error) {
      console.warn(
        `[storage] Physical deletion still pending for ${hash}`,
        error,
      );
    }
  }
}
