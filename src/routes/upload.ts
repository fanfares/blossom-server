/**
 * BUD-02: PUT /upload — Upload a blob
 * BUD-06: HEAD /upload — Preflight check
 *
 * Upload pipeline (main thread responsibilities):
 *   1. BUD-11 auth check
 *   2. Content-Length required → 411 if absent
 *   3. Content-Length > maxSize → 413 (body never read)
 *   4. MIME type allowlist check → 415
 *   5. X-SHA-256 format + auth x-tag validation
 *   6. Dedup check (hasBlob) → fast return if already stored
 *   7. Pool worker available? → 503 if pool full (body never read)
 *   8. Generate tmpPath, dispatch stream to worker (zero-copy transfer)
 *   9. Await { hash, size } from worker
 *  10. Verify computed hash === X-SHA-256 header (if provided) — worker also checks,
 *      but we re-verify here before committing
 *  11. Deno.rename(tmpPath → <storageDir>/<hash>.<ext>) — atomic commit, main thread
 *  12. db.insertBlob() — metadata write, main thread
 *  13. Return BlobDescriptor JSON
 *
 * Worker responsibilities (upload-worker.ts):
 *   - Open tmpPath for writing
 *   - Accumulate chunks for SHA-256
 *   - Post { hash, size } or { error } back
 */

import { Hono } from "@hono/hono";
import { HTTPException } from "@hono/hono/http-exception";
import type { Client } from "@libsql/client";
import { ulid } from "@std/ulid";
import { assertUploadAllowed } from "../auth/upload-allowlist.ts";
import { getBlob, hasBlob, insertBlob, isOwner } from "../db/blobs.ts";
import { requireAuth, requireXTag } from "../middleware/auth.ts";
import type { BlossomVariables } from "../middleware/auth.ts";
import { debug } from "../middleware/debug.ts";
import { errorResponse } from "../middleware/errors.ts";
import type { IBlobStorage } from "../storage/interface.ts";
import { getPool, WorkerJobError } from "../workers/pool.ts";
import type { Config } from "../config/schema.ts";
import { mimeToExt, normalizeIncomingMime } from "../utils/mime.ts";
import { getBaseUrl, getBlobUrl } from "../utils/url.ts";
import { getFileRule } from "../prune/rules.ts";
import {
  releaseStorageReservation,
  reserveStorageQuota,
} from "../db/paid-storage.ts";
import type { PaidStorageService } from "../paid-storage/service.ts";
import { PaymentThrottledError } from "../payments/operation-lock.ts";
import {
  startStorageReservationLease,
  type StorageReservationLease,
} from "../paid-storage/reservation.ts";
import { withBlobMutationLock } from "../utils/blob-mutation-lock.ts";
import { BLOCKED_UPLOAD_MESSAGE, isBlobBlocked } from "../storage/deletion.ts";

/** BUD-02 Blob Descriptor */
interface BlobDescriptor {
  url: string;
  sha256: string;
  size: number;
  type: string;
  uploaded: number;
}

export function buildUploadRouter(
  db: Client,
  storage: IBlobStorage,
  config: Config,
  paidStorage: PaidStorageService,
): Hono<{ Variables: BlossomVariables }> {
  const app = new Hono<{ Variables: BlossomVariables }>();

  // ---------------------------------------------------------------------------
  // HEAD /upload — BUD-06 preflight
  // ---------------------------------------------------------------------------

  // Hono routes HEAD requests through GET handlers (app.on("HEAD",...) is not
  // supported). We register this as GET /upload and check the method inside.
  // PUT /upload (actual upload) is registered separately below.
  app.get("/upload", async (ctx) => {
    if (!config.upload.enabled) {
      return errorResponse(ctx, 403, "Uploads are disabled on this server");
    }

    let preflightAuth = ctx.get("auth");
    if (config.upload.requireAuth || paidStorage.enabled) {
      try {
        preflightAuth = requireAuth(ctx, "upload");
        // Reject unauthorized pubkeys during the BUD-06 preflight too, so the
        // client learns before streaming any bytes.
        await assertUploadAllowed(config, preflightAuth.pubkey);
      } catch (err) {
        if (err instanceof HTTPException) {
          return errorResponse(ctx, err.status as 401 | 403 | 503, err.message);
        }
        throw err;
      }
    }

    const xSha256 = ctx.req.header("x-sha-256");
    // Same normalization as PUT /upload, so preflight and upload agree.
    const xContentType = normalizeIncomingMime(
      ctx.req.header("x-content-type"),
    );
    const xContentLength = ctx.req.header("x-content-length");

    if (!xContentLength) {
      return errorResponse(ctx, 411, "Missing X-Content-Length header");
    }

    const size = parseInt(xContentLength, 10);
    if (isNaN(size) || size < 0) {
      return errorResponse(ctx, 400, "Invalid X-Content-Length header");
    }

    if (size > config.upload.maxSize) {
      return errorResponse(
        ctx,
        413,
        `File too large. Maximum allowed size is ${config.upload.maxSize} bytes`,
      );
    }

    // --- Storage rule check (preflight) ---
    // storage.rules is the upload gate. auth may not be populated for HEAD
    // (auth is optional in preflight), so pass pubkey only when available.
    const preflightPubkey = preflightAuth?.pubkey;
    const rule = getFileRule(
      { mimeType: xContentType, pubkey: preflightPubkey },
      config.storage.rules,
      config.upload.requirePubkeyInRule,
    );
    if (!rule) {
      if (config.upload.requirePubkeyInRule) {
        return errorResponse(
          ctx,
          401,
          "Pubkey not authorized by any storage rule",
        );
      }
      return errorResponse(
        ctx,
        415,
        `Server does not accept ${xContentType} blobs`,
      );
    }

    // A taken-down file stays down: refuse before any quota or invoice work.
    if (xSha256 && (await isBlobBlocked(db, xSha256.toLowerCase()))) {
      return errorResponse(ctx, 403, BLOCKED_UPLOAD_MESSAGE);
    }

    if (paidStorage.enabled && preflightPubkey) {
      let requiredBytes = size;
      if (xSha256 && (await hasBlob(db, xSha256))) {
        const existing = await getBlob(db, xSha256);
        requiredBytes =
          existing && !(await isOwner(db, xSha256, preflightPubkey))
            ? existing.size
            : 0;
      }
      const paymentResponse = await getQuotaPaymentResponse(
        ctx,
        paidStorage,
        preflightPubkey,
        requiredBytes,
        config,
      );
      if (paymentResponse) return paymentResponse;
    }

    // Check pool availability
    if (getPool().available === 0) {
      return errorResponse(ctx, 503, "Server busy, try again later");
    }

    // If hash provided and blob already exists, signal upload can be skipped
    if (xSha256 && (await hasBlob(db, xSha256))) {
      return ctx.body(null, 200, { "X-Reason": "Blob already exists (dedup)" });
    }

    return ctx.body(null, 200);
  });

  // ---------------------------------------------------------------------------
  // PUT /upload — BUD-02 upload
  // ---------------------------------------------------------------------------

  app.put("/upload", async (ctx) => {
    const reqId = ulid();
    const debugPrefix = `[upload:${reqId}]`;

    if (!config.upload.enabled) {
      debug(debugPrefix, "rejected: uploads disabled");
      return errorResponse(ctx, 403, "Uploads are disabled on this server");
    }

    // --- 1. Auth ---
    let auth: ReturnType<typeof requireAuth> | undefined;
    if (config.upload.requireAuth || paidStorage.enabled) {
      try {
        auth = requireAuth(ctx, "upload");
        await assertUploadAllowed(config, auth.pubkey);
      } catch (err) {
        const msg = err instanceof HTTPException ? err.message : String(err);
        debug(debugPrefix, `rejected: auth failed — ${msg}`);
        if (err instanceof HTTPException) {
          return errorResponse(ctx, err.status as 401 | 403 | 503, err.message);
        }
        throw err;
      }
    }

    debug(
      debugPrefix,
      `PUT /upload — pubkey=${auth?.pubkey?.slice(0, 8) ?? "anon"}`,
    );

    // --- 2. Content-Length required (411 if absent) ---
    const contentLengthHeader = ctx.req.header("content-length");
    if (!contentLengthHeader) {
      await ctx.req.raw.body?.cancel();
      debug(debugPrefix, "rejected: missing Content-Length");
      return errorResponse(ctx, 411, "Content-Length header required");
    }

    const contentLength = parseInt(contentLengthHeader, 10);
    if (isNaN(contentLength) || contentLength < 0) {
      await ctx.req.raw.body?.cancel();
      debug(
        debugPrefix,
        `rejected: invalid Content-Length "${contentLengthHeader}"`,
      );
      return errorResponse(ctx, 400, "Invalid Content-Length header");
    }

    // --- 3. Size check (413 before reading body) ---
    if (contentLength > config.upload.maxSize) {
      await ctx.req.raw.body?.cancel();
      debug(
        debugPrefix,
        `rejected: file too large — ${contentLength} > ${config.upload.maxSize} bytes`,
      );
      return errorResponse(
        ctx,
        413,
        `File too large. Maximum allowed size is ${config.upload.maxSize} bytes`,
      );
    }

    // --- 4. MIME type check / storage rule gate ---
    // Strictly parsed and lowercased. A malformed or multi-valued type (for
    // example "image/png, text/html", or a duplicated header) is stored as
    // application/octet-stream, never verbatim.
    const mimeType = normalizeIncomingMime(ctx.req.header("content-type"));

    const mimeRule = getFileRule(
      { mimeType, pubkey: auth?.pubkey },
      config.storage.rules,
      config.upload.requirePubkeyInRule,
    );
    if (!mimeRule) {
      await ctx.req.raw.body?.cancel();
      debug(
        debugPrefix,
        `rejected: no storage rule matches — mime=${mimeType}`,
      );
      if (config.upload.requirePubkeyInRule) {
        return errorResponse(
          ctx,
          401,
          "Pubkey not authorized by any storage rule",
        );
      }
      return errorResponse(
        ctx,
        415,
        `Server does not accept ${mimeType} blobs`,
      );
    }

    // --- 5. X-SHA-256 validation + auth x-tag check ---
    const xSha256 = ctx.req.header("x-sha-256")?.toLowerCase() ?? null;
    if (xSha256 && !/^[0-9a-f]{64}$/.test(xSha256)) {
      await ctx.req.raw.body?.cancel();
      debug(debugPrefix, `rejected: invalid X-SHA-256 format — "${xSha256}"`);
      return errorResponse(ctx, 400, "Invalid X-SHA-256 header format");
    }

    // BUD-11: the token must carry an x tag for this blob. With X-SHA-256 we
    // validate upfront; without it, defer the check until the worker resolves
    // the actual hash (step 9b).
    if (auth && xSha256) {
      try {
        requireXTag(auth, xSha256);
      } catch (err) {
        await ctx.req.raw.body?.cancel();
        const msg = err instanceof HTTPException ? err.message : String(err);
        debug(debugPrefix, `rejected: x-tag check failed — ${msg}`);
        if (err instanceof HTTPException) {
          return errorResponse(ctx, err.status as 403, err.message);
        }
        throw err;
      }
    }

    // A taken-down file stays down (checked again after hashing when the
    // client did not announce the hash).
    if (xSha256 && (await isBlobBlocked(db, xSha256))) {
      await ctx.req.raw.body?.cancel();
      debug(debugPrefix, `rejected: blocked hash ${xSha256.slice(0, 8)}`);
      return errorResponse(ctx, 403, BLOCKED_UPLOAD_MESSAGE);
    }

    // Derive file extension from MIME type — used for on-disk filename and URL
    const ext = mimeToExt(mimeType);

    let reservationId: string | null = null;
    let reservationLease: StorageReservationLease | null = null;
    const releaseReservation = async () => {
      reservationLease?.stop();
      reservationLease = null;
      if (reservationId) {
        await releaseStorageReservation(db, reservationId);
        reservationId = null;
      }
    };
    if (paidStorage.enabled && auth) {
      let requiredBytes = contentLength;
      if (xSha256 && (await hasBlob(db, xSha256))) {
        const existing = await getBlob(db, xSha256);
        requiredBytes = existing && !(await isOwner(db, xSha256, auth.pubkey))
          ? existing.size
          : 0;
      }

      if (requiredBytes > 0) {
        const pubkey = auth.pubkey;
        const reserve = () => {
          const now = Math.floor(Date.now() / 1000);
          return reserveStorageQuota(db, {
            id: reqId,
            pubkey,
            sizeBytes: requiredBytes,
            now,
            expiresAt: now + config.paidStorage.reservationTtlSeconds,
            freeBytes: config.paidStorage.freeQuotaBytes,
          });
        };
        let reserved = await reserve();
        if (!reserved) {
          // BUD-07: a client that paid the X-Lightning invoice retries the
          // same request. The mint is the authority on payment, so settle any
          // of this buyer's pending invoices first and try once more, rather
          // than refusing an upload the buyer has already paid for.
          await settlePendingPurchases(paidStorage, pubkey);
          reserved = await reserve();
        }
        if (!reserved) {
          await ctx.req.raw.body?.cancel();
          const paymentResponse = await getQuotaPaymentResponse(
            ctx,
            paidStorage,
            auth.pubkey,
            requiredBytes,
            config,
            { alreadySettled: true },
          );
          if (paymentResponse) return paymentResponse;
          return errorResponse(
            ctx,
            409,
            "Storage quota changed; retry the upload",
          );
        }
        reservationId = reqId;
        reservationLease = startStorageReservationLease(db, {
          id: reqId,
          pubkey: auth.pubkey,
          sizeBytes: requiredBytes,
          ttlSeconds: config.paidStorage.reservationTtlSeconds,
          freeBytes: config.paidStorage.freeQuotaBytes,
        });
      }
    }

    // --- 6. Dedup: if blob already exists, skip the whole write ---
    if (xSha256) {
      const dedupResponse = await withBlobMutationLock(xSha256, async () => {
        // Checked again under the hash lock: a block may have landed since.
        if (await isBlobBlocked(db, xSha256)) {
          await ctx.req.raw.body?.cancel();
          await releaseReservation();
          return errorResponse(ctx, 403, BLOCKED_UPLOAD_MESSAGE);
        }
        if (!(await hasBlob(db, xSha256))) return null;
        await ctx.req.raw.body?.cancel();
        const existing = await getBlob(db, xSha256);
        if (!existing) return null;
        debug(
          debugPrefix,
          `dedup hit — returning existing blob ${xSha256.slice(0, 8)}`,
        );
        // Register this pubkey as an owner if they aren't already
        try {
          if (auth && !(await isOwner(db, xSha256, auth.pubkey))) {
            await insertBlob(db, existing, auth.pubkey);
          }
        } finally {
          await releaseReservation();
        }
        const baseUrl = getBaseUrl(ctx.req.raw, config.publicDomain);
        return ctx.json(
          {
            url: getBlobUrl(existing.sha256, existing.type, baseUrl),
            sha256: existing.sha256,
            size: existing.size,
            type: existing.type ?? "application/octet-stream",
            uploaded: existing.uploaded,
          } satisfies BlobDescriptor,
        );
      });
      if (dedupResponse) return dedupResponse;
    }

    // --- 7. Acquire worker (503 if pool full — no queue) ---
    const body = ctx.req.raw.body;
    if (!body) {
      await releaseReservation();
      debug(debugPrefix, "rejected: empty request body");
      return errorResponse(ctx, 400, "Request body is empty");
    }

    const pool = getPool();
    if (pool.available === 0) {
      await body.cancel();
      await releaseReservation();
      debug(debugPrefix, "rejected: all upload workers busy");
      return errorResponse(
        ctx,
        503,
        "Server busy. All upload workers are occupied. Try again shortly.",
      );
    }

    // --- 8. Begin write session + dispatch to worker ---
    // beginWrite() allocates a local tmp file on disk. For local storage this
    // is inside the blobs dir (.tmp/). For S3 storage this is in the configured
    // s3.tmpDir. The worker writes directly to session.tmpPath — zero bytes
    // reach S3 until commitWrite() is called after hash verification.
    let session: Awaited<ReturnType<IBlobStorage["beginWrite"]>>;
    try {
      session = await storage.beginWrite(contentLength);
    } catch (err) {
      await releaseReservation();
      throw err;
    }

    debug(
      debugPrefix,
      `dispatching to worker — size=${contentLength} mime=${mimeType} sha256=${
        xSha256?.slice(0, 8) ?? "unknown"
      }`,
    );

    const jobPromise = pool.dispatch(
      body,
      session.tmpPath,
      contentLength,
      xSha256,
      config.upload.maxSize,
    );
    if (!jobPromise) {
      // Race condition: another request claimed the last worker between
      // pool.available check and dispatch(). Rare but safe to handle.
      await body.cancel().catch(() => {});
      await storage.abortWrite(session).catch(() => {});
      await releaseReservation();
      debug(
        debugPrefix,
        "rejected: worker race — all workers claimed before dispatch",
      );
      return errorResponse(
        ctx,
        503,
        "Server busy. All upload workers are occupied. Try again shortly.",
      );
    }

    // --- 9. Await worker result ---
    let hash: string;
    let size: number;
    try {
      debug(
        debugPrefix,
        `awaiting worker result hash=${xSha256?.slice(0, 8) ?? "pending"}`,
      );
      ({ hash, size } = await jobPromise);
      debug(
        debugPrefix,
        `worker complete — hash=${hash.slice(0, 8)} size=${size}`,
      );
    } catch (err) {
      // Worker already deleted session.tmpPath on failure — abortWrite is a no-op.
      await storage.abortWrite(session).catch(() => {});
      await releaseReservation();
      const msg = err instanceof Error ? err.message : "Upload failed";
      debug(debugPrefix, `worker error — ${msg}`);
      if (err instanceof WorkerJobError && err.errorType === "HASH_MISMATCH") {
        return errorResponse(ctx, 409, msg);
      }
      return errorResponse(ctx, 400, msg);
    }

    // --- 9b. Deferred x-tag check (when X-SHA-256 was not sent upfront) ---
    // Now that we have the real hash, validate the scoped token can authorize it.
    if (auth && !xSha256) {
      try {
        requireXTag(auth, hash);
      } catch (err) {
        await storage.abortWrite(session).catch(() => {});
        await releaseReservation();
        const msg = err instanceof HTTPException ? err.message : String(err);
        debug(debugPrefix, `rejected: deferred x-tag check failed — ${msg}`);
        if (err instanceof HTTPException) {
          return errorResponse(ctx, err.status as 403, err.message);
        }
        throw err;
      }
    }

    const now = Math.floor(Date.now() / 1000);
    const blobRecord = {
      sha256: hash,
      size,
      type: mimeType !== "application/octet-stream" ? mimeType : null,
      uploaded: now,
    };
    const persistenceError = await withBlobMutationLock(hash, async () => {
      // Under the hash lock, so a block landing mid-upload still wins.
      if (await isBlobBlocked(db, hash)) {
        await storage.abortWrite(session).catch(() => {});
        await releaseReservation();
        return errorResponse(ctx, 403, BLOCKED_UPLOAD_MESSAGE);
      }
      // Re-check the authoritative quota after waiting for any same-hash prune.
      if (reservationLease && !(await reservationLease.verify(size))) {
        await storage.abortWrite(session).catch(() => {});
        await releaseReservation();
        return errorResponse(
          ctx,
          409,
          "Storage reservation expired or quota changed; retry the upload",
        );
      }

      // --- 10. Commit: move verified tmp file to final storage location ---
      // For local storage: atomic Deno.rename() to <hash>.<ext>.
      // For S3 storage: stream the verified local tmp file to S3, then delete it.
      // commitWrite() handles dedup internally (no-op if blob already exists).
      debug(debugPrefix, `commitWrite start hash=${hash} ext=${ext}`);
      const t0 = Date.now();
      try {
        await storage.commitWrite(session, hash, ext);
        const t1 = Date.now();
        debug(debugPrefix, `commitWrite complete elapsed=${t1 - t0}ms`);
      } catch (err) {
        await storage.abortWrite(session).catch(() => {});
        await releaseReservation();
        throw err;
      }

      // --- 10b. Verify the committed blob is actually retrievable ---
      // A successful upload response is a promise that the blob can be fetched.
      // If storage cannot see the object we just committed, fail the upload
      // loudly instead of returning a descriptor URL that will 404 (the failure
      // mode that silently discarded application/octet-stream uploads on R2).
      if (!(await storage.has(hash, ext))) {
        await releaseReservation();
        debug(
          debugPrefix,
          `post-commit verification FAILED — blob not visible in storage hash=${hash} ext=${ext}`,
        );
        return errorResponse(
          ctx,
          500,
          "Upload failed: blob did not persist to storage",
        );
      }

      // --- 11. Insert metadata before releasing the same-hash lock. ---
      debug(debugPrefix, `insertBlob start hash=${hash}`);
      const t2 = Date.now();
      try {
        await insertBlob(db, blobRecord, auth?.pubkey ?? "anonymous");
      } finally {
        await releaseReservation();
      }
      const t3 = Date.now();
      debug(debugPrefix, `insertBlob complete elapsed=${t3 - t2}ms`);
      return null;
    });
    if (persistenceError) return persistenceError;

    // --- 12. Return BlobDescriptor ---
    debug(
      debugPrefix,
      `upload complete — ${hash} (${size} bytes, ${
        blobRecord.type ?? "application/octet-stream"
      })`,
    );
    const baseUrl = getBaseUrl(ctx.req.raw, config.publicDomain);
    return ctx.json(
      {
        url: getBlobUrl(hash, blobRecord.type, baseUrl),
        sha256: hash,
        size,
        type: blobRecord.type ?? "application/octet-stream",
        uploaded: now,
      } satisfies BlobDescriptor,
      201,
    );
  });

  return app;
}

async function getQuotaPaymentResponse(
  ctx: Parameters<typeof errorResponse>[0],
  paidStorage: PaidStorageService,
  pubkey: string,
  requiredBytes: number,
  config: Config,
  options: { alreadySettled?: boolean } = {},
): Promise<Response | null> {
  if (requiredBytes <= 0) return null;
  // Credit invoices the buyer already paid before sizing a new one, so a paid
  // purchase is never answered with a second invoice for the same bytes.
  if (!options.alreadySettled) {
    await settlePendingPurchases(paidStorage, pubkey);
  }

  // Sales paused: enforce the quota with a plain refusal. Never size, create
  // or return an invoice (no X-Lightning), so nothing can be paid.
  if (!paidStorage.purchasesEnabled) {
    const quota = await paidStorage.getQuota(pubkey);
    const free = quota.quotaBytes - quota.usedBytes - quota.reservedBytes;
    if (requiredBytes <= free) return null;
    const reason = quotaFullReason(quota, free);
    return ctx.body(reason, 413, {
      "Content-Type": "text/plain",
      "X-Reason": reason,
    });
  }

  try {
    // Two passes at most: the first may find (and credit) an invoice that was
    // already paid or expire one that lapsed. Either way the next challenge
    // must be a fresh, payable invoice sized from the updated quota, never the
    // spent or dead one.
    for (let attempt = 0; attempt < 2; attempt++) {
      const quota = await paidStorage.getQuota(pubkey);
      // availableBytes is clamped at zero, so it hides how far a user is
      // already over quota (for example legacy files stored before paid
      // storage). Charge for the real gap, or a paid invoice would still leave
      // the upload refused.
      const shortfall = requiredBytes -
        (quota.quotaBytes - quota.usedBytes - quota.reservedBytes);
      if (shortfall <= 0) return null;

      const checkout = await paidStorage.purchaseForShortfall(
        pubkey,
        shortfall,
      );
      if (!checkout) {
        return errorResponse(
          ctx,
          507,
          "Upload exceeds the maximum purchasable storage quota",
        );
      }

      const purchase =
        await paidStorage.refreshPurchase(checkout.purchase.id, pubkey) ??
          checkout.purchase;
      if (purchase.state !== "pending") continue;

      const reason = purchase.purchaseType === "upgrade"
        ? `Storage payment required: upgrade to the ${checkout.units} GB package`
        : paidStorage.plan.packages.length > 0
        ? `Storage payment required: ${checkout.units} GB package`
        : `Storage payment required: ${checkout.units} unit${
          checkout.units === 1 ? "" : "s"
        }`;
      const baseUrl = getBaseUrl(ctx.req.raw, config.publicDomain);
      return ctx.body(reason, 402, {
        "Content-Type": "text/plain",
        "X-Reason": reason,
        "X-Lightning": purchase.invoice,
        "X-Storage-Payment-Id": purchase.id,
        "X-Storage-Purchase-Url": `${baseUrl}/storage/purchases/${purchase.id}`,
      });
    }
    const quota = await paidStorage.getQuota(pubkey);
    if (
      quota.quotaBytes - quota.usedBytes - quota.reservedBytes >= requiredBytes
    ) {
      return null;
    }
    return errorResponse(
      ctx,
      503,
      "Storage checkout is settling; retry shortly",
    );
  } catch (err) {
    // 429 is only for refusals that clear by themselves: clients retry it.
    if (err instanceof PaymentThrottledError) {
      return errorResponse(ctx, 429, err.message);
    }
    if (err instanceof RangeError) {
      return errorResponse(ctx, 409, err.message);
    }
    console.error("Failed to create storage payment challenge:", err);
    return errorResponse(ctx, 502, "Lightning invoice provider unavailable");
  }
}

/** "500 MB" for whole mebibytes (the size the app calls 500 MB), else bytes. */
function formatQuotaSize(bytes: number): string {
  const mib = 1024 * 1024;
  if (bytes >= mib && bytes % mib === 0) return `${bytes / mib} MB`;
  return `${bytes} bytes`;
}

/**
 * Plain words for an over-quota refusal while storage sales are paused.
 * "Full" when nothing is left; otherwise the file is simply too big for what
 * remains.
 */
export function quotaFullReason(
  quota: { freeBytes: number; paidBytes: number },
  remainingBytes: number,
): string {
  const where = quota.paidBytes > 0
    ? "Your storage on this server"
    : `Your free ${formatQuotaSize(quota.freeBytes)} on this server`;
  return remainingBytes <= 0
    ? `${where} is full`
    : `This file does not fit in what is left of ${
      where.charAt(0).toLowerCase() + where.slice(1)
    }`;
}

/**
 * Settles this buyer's open invoices against the mint (bounded batch). The mint
 * is the payment authority, so a client that paid the X-Lightning invoice and
 * retried (BUD-07) is credited here even if it never polled the purchase.
 */
async function settlePendingPurchases(
  paidStorage: PaidStorageService,
  pubkey: string,
): Promise<void> {
  await paidStorage.processPendingPurchases(10, pubkey).catch((err) =>
    console.error("[paid-storage] Upload-time settlement failed:", err)
  );
}
