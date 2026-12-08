import type { Client } from "@libsql/client";
import type { AllowlistSnapshotStore } from "../auth/upload-allowlist.ts";

/**
 * Keeps the upload allowlist's last good list in the server database, keyed
 * by curator pubkey, so it survives container sleeps and redeploys.
 *
 * @param db Server database (migration 012 applied).
 * @param listPubkey Curator pubkey whose contact list is the allowlist.
 * @returns A store for createUploadAllowlist.
 */
export function createAllowlistSnapshotStore(
  db: Client,
  listPubkey: string,
): AllowlistSnapshotStore {
  const key = listPubkey.toLowerCase();
  return {
    async load() {
      const rs = await db.execute({
        sql:
          "SELECT pubkeys, fetched_at, suspect_since FROM upload_allowlist_snapshots WHERE list_pubkey = ?",
        args: [key],
      });
      const row = rs.rows[0];
      if (!row) return null;
      const parsed = JSON.parse(String(row[0]));
      if (
        !Array.isArray(parsed) ||
        parsed.some((p) => typeof p !== "string" || !/^[0-9a-f]{64}$/.test(p))
      ) {
        return null;
      }
      return {
        pubkeys: new Set(parsed as string[]),
        fetchedAtMs: Number(row[1]),
        ...(row[2] === null || row[2] === undefined
          ? {}
          : { suspectSinceMs: Number(row[2]) }),
      };
    },
    async save(pubkeys, fetchedAtMs, suspectSinceMs) {
      await db.execute({
        sql:
          "INSERT OR REPLACE INTO upload_allowlist_snapshots (list_pubkey, pubkeys, fetched_at, suspect_since) VALUES (?, ?, ?, ?)",
        args: [
          key,
          JSON.stringify([...pubkeys]),
          fetchedAtMs,
          suspectSinceMs ?? null,
        ],
      });
    },
  };
}
