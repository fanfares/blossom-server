import type { Client } from "@libsql/client";
import type { IBlobStorage } from "../storage/interface.ts";
import {
  countOwners,
  getBlob,
  listBlobsByPubkeyAdmin,
  removeOwner,
} from "../db/blobs.ts";
import { deleteStoredBlob } from "../storage/deletion.ts";
import { withBlobMutationLock } from "../utils/blob-mutation-lock.ts";
import { mimeToExt } from "../utils/mime.ts";

/** Why a reset cannot run yet; the route answers 409 with the message. */
export class PreviewResetBlockedError extends Error {}

/** What a reset removed and what it kept. */
export interface PreviewResetResult {
  deletedFiles: number;
  deletedPurchases: number;
  /** Open first-purchase invoices, kept so a late payment still credits. */
  keptPurchaseIds: string[];
}

// An open invoice still owns its NUT-20 lock secret, so deleting it would
// strand a late payment. These are its rows, by purchase id.
const OPEN_INVOICE =
  `state = 'pending' AND (invoice_expires IS NULL OR invoice_expires > ?)`;

/**
 * Wipe one account's storage on a test deployment: its files (blobs others
 * also own only lose this owner), upload reservations, grants and purchases.
 * Money is never lost: it refuses while a payment for the account is paid
 * but not yet credited or not yet forwarded to the treasury, and while an
 * open invoice depends on the package (extend, upgrade, alignment). Open
 * first-purchase invoices are kept with their lock secret.
 *
 * Invoked by the POST /storage/reset route, which exists only when
 * paidStorage.previewReset is on. The caller settles pending purchases first.
 *
 * @param db The metadata database.
 * @param storage The blob store.
 * @param pubkey The signed-in account.
 * @param now Unix seconds.
 * @returns What was removed and kept.
 * @throws PreviewResetBlockedError when a payment is in flight.
 */
export async function resetAccountStorage(
  db: Client,
  storage: IBlobStorage,
  pubkey: string,
  now: number,
): Promise<PreviewResetResult> {
  const inFlight = await db.execute({
    sql: `SELECT 1 FROM storage_purchases p
          LEFT JOIN storage_treasury_transfers t ON t.purchase_id = p.id
          WHERE p.pubkey = ?
            AND ((p.state = 'paid' AND p.credited_at IS NULL)
              OR (t.purchase_id IS NOT NULL AND t.state != 'paid'))
          LIMIT 1`,
    args: [pubkey],
  });
  if (inFlight.rows.length > 0) {
    throw new PreviewResetBlockedError(
      "A payment for this account is still being settled. Try again in a minute.",
    );
  }
  const dependent = await db.execute({
    sql: `SELECT 1 FROM storage_purchases p
          WHERE p.pubkey = ? AND p.${OPEN_INVOICE}
            AND (EXISTS (SELECT 1 FROM storage_purchase_extensions e WHERE e.purchase_id = p.id)
              OR EXISTS (SELECT 1 FROM storage_purchase_upgrades u WHERE u.purchase_id = p.id)
              OR EXISTS (SELECT 1 FROM storage_purchase_alignments a WHERE a.purchase_id = p.id))
          LIMIT 1`,
    args: [pubkey, now],
  });
  if (dependent.rows.length > 0) {
    throw new PreviewResetBlockedError(
      "An open extend or upgrade invoice depends on this package. Let it expire, or pay it, then reset.",
    );
  }

  let deletedFiles = 0;
  for (;;) {
    const blobs = await listBlobsByPubkeyAdmin(db, pubkey, { limit: 500 });
    if (blobs.length === 0) break;
    for (const blob of blobs) {
      await withBlobMutationLock(blob.sha256, async () => {
        await removeOwner(db, blob.sha256, pubkey);
        if ((await countOwners(db, blob.sha256)) > 0) return;
        const current = await getBlob(db, blob.sha256);
        if (!current) return;
        try {
          await deleteStoredBlob(
            db,
            storage,
            blob.sha256,
            mimeToExt(current.type),
          );
        } catch (err) {
          // Hidden already; the deletion sweep finishes the physical removal.
          console.warn("[preview-reset] Physical deletion pending:", err);
        }
      });
      deletedFiles++;
    }
  }

  const kept = await db.execute({
    sql:
      `SELECT id FROM storage_purchases WHERE pubkey = ? AND ${OPEN_INVOICE}`,
    args: [pubkey, now],
  });
  const results = await db.batch([
    { sql: "DELETE FROM upload_reservations WHERE pubkey = ?", args: [pubkey] },
    { sql: "DELETE FROM storage_grants WHERE pubkey = ?", args: [pubkey] },
    {
      sql:
        `DELETE FROM storage_purchases WHERE pubkey = ? AND NOT (${OPEN_INVOICE})`,
      args: [pubkey, now],
    },
  ], "write");

  console.log(`[preview-reset] Reset storage for ${pubkey}`);
  return {
    deletedFiles,
    deletedPurchases: results[2].rowsAffected,
    keptPurchaseIds: kept.rows.map((row) => String(row.id)),
  };
}
