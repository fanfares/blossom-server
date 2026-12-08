import { Hono } from "@hono/hono";
import { HTTPException } from "@hono/hono/http-exception";
import type { Client } from "@libsql/client";
import type { Config } from "../config/schema.ts";
import {
  type BlobRecord,
  countBlobsByPubkey,
  listBlobsByPubkey,
} from "../db/blobs.ts";
import { requireAuth } from "../middleware/auth.ts";
import type { BlossomVariables } from "../middleware/auth.ts";
import { errorResponse } from "../middleware/errors.ts";
import {
  type PaidStorageService,
  PurchasesUnavailableError,
} from "../paid-storage/service.ts";
import { PaymentThrottledError } from "../payments/operation-lock.ts";
import { getBaseUrl, getBlobUrl } from "../utils/url.ts";
import { assertUploadAllowed } from "../auth/upload-allowlist.ts";

/** Mounts Fanfares paid-storage account and Lightning checkout endpoints. */
export function buildPaidStorageRouter(
  db: Client,
  config: Config,
  service: PaidStorageService,
): Hono<{ Variables: BlossomVariables }> {
  const app = new Hono<{ Variables: BlossomVariables }>();

  app.get(
    "/storage/plan",
    // `purchasesEnabled` (inside the plan) is false while sales are paused:
    // the free tier is enforced but nothing can be bought.
    (ctx) => ctx.json({ enabled: service.enabled, ...service.plan }),
  );

  app.get("/storage/account", async (ctx) => {
    const auth = getStorageAuth(ctx);
    if (auth instanceof Response) return auth;

    // The account carries only the newest page of files (none with files=0,
    // which the compose pages use for the quota strip); the rest come from
    // GET /storage/files. It used to send up to 1000 on every load and cut
    // the list there without saying so.
    const pageSize = parsePageSize(
      ctx.req.query("files"),
      ACCOUNT_FILES_DEFAULT,
    );
    await service.processPendingPurchases(100, auth.pubkey);
    const [quota, grants, storagePackage, fileCount, page] = await Promise.all([
      service.getQuota(auth.pubkey),
      service.getActiveGrants(auth.pubkey),
      service.getPackage(auth.pubkey),
      countBlobsByPubkey(db, auth.pubkey),
      pageSize > 0
        ? listFilePage(db, auth.pubkey, pageSize)
        : Promise.resolve(EMPTY_PAGE),
    ]);
    const baseUrl = getBaseUrl(ctx.req.raw, config.publicDomain);
    return ctx.json({
      enabled: service.enabled,
      purchasesEnabled: service.purchasesEnabled,
      // Whether this key passes the upload allowlist, so the app can tell a
      // visitor "early access only" instead of offering a free tier the
      // server will refuse. null when the list cannot be checked right now.
      canUpload: await uploadPermission(config, auth.pubkey),
      pubkey: auth.pubkey,
      plan: service.plan,
      quota,
      grants,
      package: storagePackage,
      fileCount,
      files: page.blobs.map((blob) => toPublicFile(blob, baseUrl)),
      filesCursor: page.nextCursor,
    });
  });

  app.get("/storage/files", async (ctx) => {
    const auth = getStorageAuth(ctx);
    if (auth instanceof Response) return auth;
    const cursor = ctx.req.query("cursor");
    if (cursor !== undefined && !/^[0-9a-f]{64}$/.test(cursor)) {
      return errorResponse(ctx, 400, "cursor must be a lowercase sha256");
    }
    const pageSize = Math.max(
      1,
      parsePageSize(ctx.req.query("limit"), FILES_PAGE_DEFAULT),
    );
    const page = await listFilePage(db, auth.pubkey, pageSize, cursor);
    const baseUrl = getBaseUrl(ctx.req.raw, config.publicDomain);
    return ctx.json({
      files: page.blobs.map((blob) => toPublicFile(blob, baseUrl)),
      nextCursor: page.nextCursor,
    });
  });

  app.get("/storage/purchases", async (ctx) => {
    const auth = getStorageAuth(ctx);
    if (auth instanceof Response) return auth;
    await service.processPendingPurchases(100, auth.pubkey);
    const purchases = await service.listPurchases(auth.pubkey);
    return ctx.json(
      purchases.map((purchase) =>
        toPublicPurchase(purchase, service.plan.durationDays)
      ),
    );
  });

  app.post("/storage/purchases/preview", async (ctx) => {
    const auth = getStorageAuth(ctx);
    if (auth instanceof Response) return auth;
    try {
      const body = await ctx.req.json<{
        purchaseType?: "new" | "extension" | "upgrade";
        storageUnits?: number;
        targetUnits?: number;
        durationYears?: number;
        alignExpiry?: boolean;
      }>();
      if (body.purchaseType === "upgrade") {
        return ctx.json(
          await service.previewUpgrade(auth.pubkey, body.targetUnits ?? 0),
        );
      }
      if (
        body.alignExpiry !== undefined && typeof body.alignExpiry !== "boolean"
      ) {
        return errorResponse(ctx, 400, "alignExpiry must be a boolean");
      }
      const preview = await service.previewPurchase(
        auth.pubkey,
        body.storageUnits ?? 1,
        body.durationYears ?? 1,
        body.alignExpiry ?? false,
      );
      return ctx.json(preview);
    } catch (err) {
      if (err instanceof RangeError) {
        return errorResponse(ctx, 400, err.message);
      }
      if (err instanceof PurchasesUnavailableError) {
        return errorResponse(ctx, 403, err.message);
      }
      return errorResponse(ctx, 400, "Invalid storage purchase preview");
    }
  });

  app.post("/storage/purchases", async (ctx) => {
    const auth = getStorageAuth(ctx);
    if (auth instanceof Response) return auth;

    // Paused or disabled sales refuse before anything else: no relay lookup,
    // no lock, no rate-limit row and never a mint quote.
    try {
      service.assertPurchasesOpen();
    } catch (err) {
      if (err instanceof PurchasesUnavailableError) {
        return errorResponse(ctx, 403, err.message);
      }
      throw err;
    }

    // Storage invoices exist to fund creator uploads, so the same early-access
    // membership gate must run before an external quote or durable row exists.
    try {
      await assertUploadAllowed(config, auth.pubkey);
    } catch (err) {
      if (err instanceof HTTPException) {
        return errorResponse(ctx, err.status as 403 | 503, err.message);
      }
      throw err;
    }

    let purchaseType: "new" | "extension" | "upgrade" = "new";
    let storageUnits = 1;
    let targetUnits = 0;
    let durationYears = 1;
    let alignExpiry = false;
    try {
      const body = await ctx.req.json<{
        purchaseType?: "new" | "extension" | "upgrade";
        storageUnits?: number;
        targetUnits?: number;
        durationYears?: number;
        units?: number;
        alignExpiry?: boolean;
      }>();
      purchaseType = body.purchaseType ?? "new";
      storageUnits = body.storageUnits ?? body.units ?? 1;
      targetUnits = body.targetUnits ?? 0;
      durationYears = body.durationYears ?? 1;
      alignExpiry = body.alignExpiry ?? false;
    } catch {
      return errorResponse(ctx, 400, "Request body must be valid JSON");
    }

    try {
      if (
        purchaseType !== "new" && purchaseType !== "extension" &&
        purchaseType !== "upgrade"
      ) {
        return errorResponse(ctx, 400, "Invalid storage purchase type");
      }
      if (typeof alignExpiry !== "boolean") {
        return errorResponse(ctx, 400, "alignExpiry must be a boolean");
      }
      if (purchaseType !== "new" && alignExpiry) {
        return errorResponse(
          ctx,
          400,
          "Expiry alignment is available only when buying new storage",
        );
      }
      const purchase = purchaseType === "extension"
        ? await service.createExtensionPurchase(auth.pubkey, durationYears)
        : purchaseType === "upgrade"
        ? await service.createUpgradePurchase(auth.pubkey, targetUnits)
        : await service.getOrCreatePurchase(
          auth.pubkey,
          storageUnits,
          durationYears,
          alignExpiry,
        );
      return ctx.json(
        toPublicPurchase(purchase, service.plan.durationDays),
        201,
      );
    } catch (err) {
      if (err instanceof PaymentThrottledError) {
        return errorResponse(ctx, 429, err.message);
      }
      if (err instanceof RangeError) {
        return errorResponse(ctx, 400, err.message);
      }
      if (err instanceof PurchasesUnavailableError) {
        return errorResponse(ctx, 403, err.message);
      }
      console.error("Failed to create paid-storage invoice:", err);
      return errorResponse(ctx, 502, "Lightning invoice provider unavailable");
    }
  });

  app.get("/storage/purchases/:id", async (ctx) => {
    const auth = getStorageAuth(ctx);
    if (auth instanceof Response) return auth;

    try {
      const purchase = await service.refreshPurchase(
        ctx.req.param("id"),
        auth.pubkey,
      );
      if (!purchase) {
        return errorResponse(ctx, 404, "Storage purchase not found");
      }
      return ctx.json(toPublicPurchase(purchase, service.plan.durationDays));
    } catch (err) {
      if (err instanceof PaymentThrottledError) {
        return errorResponse(ctx, 429, err.message);
      }
      console.error("Failed to verify paid-storage invoice:", err);
      return errorResponse(
        ctx,
        502,
        "Lightning invoice verification unavailable",
      );
    }
  });

  return app;
}

/**
 * Whether the upload allowlist lets this key write: true, false, or null when
 * the list cannot be resolved right now (the upload itself would answer 503).
 */
async function uploadPermission(
  config: Config,
  pubkey: string,
): Promise<boolean | null> {
  try {
    await assertUploadAllowed(config, pubkey);
    return true;
  } catch (err) {
    if (err instanceof HTTPException) {
      return err.status === 403 ? false : null;
    }
    throw err;
  }
}

/** Files sent with the account by default, and per /storage/files page. */
const ACCOUNT_FILES_DEFAULT = 50;
const FILES_PAGE_DEFAULT = 50;
const FILES_PAGE_MAX = 200;
const EMPTY_PAGE = {
  blobs: [] as BlobRecord[],
  nextCursor: null as string | null,
};

/** A page size from a query value: an integer from 0 to FILES_PAGE_MAX, else the fallback. */
function parsePageSize(raw: string | undefined, fallback: number): number {
  if (raw === undefined || !/^\d+$/.test(raw)) return fallback;
  return Math.min(Number(raw), FILES_PAGE_MAX);
}

/**
 * One page of a pubkey's files, newest first. Asks for one extra row so the
 * cursor is null exactly when nothing follows.
 */
async function listFilePage(
  db: Client,
  pubkey: string,
  limit: number,
  cursor?: string,
): Promise<{ blobs: BlobRecord[]; nextCursor: string | null }> {
  const rows = await listBlobsByPubkey(db, pubkey, {
    limit: limit + 1,
    cursor,
  });
  const blobs = rows.slice(0, limit);
  return {
    blobs,
    nextCursor: rows.length > limit ? blobs[blobs.length - 1].sha256 : null,
  };
}

/** The public descriptor for one stored file. */
function toPublicFile(blob: BlobRecord, baseUrl: string) {
  return {
    url: getBlobUrl(blob.sha256, blob.type, baseUrl),
    sha256: blob.sha256,
    size: blob.size,
    type: blob.type ?? "application/octet-stream",
    uploaded: blob.uploaded,
  };
}

function getStorageAuth(
  ctx: Parameters<typeof requireAuth>[0],
): ReturnType<typeof requireAuth> | Response {
  try {
    return requireAuth(ctx, "storage");
  } catch (err) {
    if (err instanceof HTTPException) {
      return errorResponse(ctx, err.status as 401 | 403, err.message);
    }
    throw err;
  }
}

function toPublicPurchase(
  purchase: Awaited<ReturnType<PaidStorageService["getOrCreatePurchase"]>>,
  durationDays: number,
) {
  return {
    id: purchase.id,
    purchaseType: purchase.purchaseType,
    units: purchase.units,
    storageUnits: purchase.units,
    // An upgrade runs to the existing expiry rather than for whole years.
    durationYears: purchase.purchaseType === "upgrade" ? 0 : Math.round(
      purchase.durationSeconds / (durationDays * 24 * 60 * 60),
    ),
    targetUnits: purchase.targetUnits ?? null,
    quotaBytes: purchase.quotaBytes,
    amountSats: purchase.amountSats,
    invoice: purchase.invoice,
    state: purchase.state,
    invoiceExpires: purchase.invoiceExpires,
    createdAt: purchase.createdAt,
    paidAt: purchase.paidAt,
    creditedAt: purchase.creditedAt,
    alignExpiry: purchase.alignedExpiresAt !== null,
    alignedExpiresAt: purchase.alignedExpiresAt,
    baseAmountSats: purchase.baseAmountSats,
    alignmentAmountSats: purchase.alignmentAmountSats,
    // Where to watch the invoice over NUT-17. Only for NUT-20 locked quotes:
    // an unlocked quote id would let anyone mint the paid proofs.
    payment: purchase.paymentLocked && purchase.mintUrl
      ? { mintUrl: purchase.mintUrl, quoteId: purchase.providerQuoteId }
      : null,
  };
}
