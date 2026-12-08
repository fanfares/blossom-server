import { Hono } from "@hono/hono";
import { HTTPException } from "@hono/hono/http-exception";
import type { Client } from "@libsql/client";
import type { IBlobStorage } from "../storage/interface.ts";
import { requireAuth } from "../middleware/auth.ts";
import type { BlossomVariables } from "../middleware/auth.ts";
import { errorResponse } from "../middleware/errors.ts";
import type { PaidStorageService } from "../paid-storage/service.ts";
import {
  PreviewResetBlockedError,
  resetAccountStorage,
} from "../paid-storage/preview-reset.ts";

/**
 * POST /storage/reset for test deployments: the signed-in account wipes its
 * own storage (see resetAccountStorage). Signed like the other storage
 * endpoints (kind 24242, t=storage), so a key can only reset itself. Mounted
 * by buildBlossomRouter only when paidStorage.previewReset is on.
 */
export function buildPreviewResetRouter(
  db: Client,
  storage: IBlobStorage,
  service: PaidStorageService,
): Hono<{ Variables: BlossomVariables }> {
  const app = new Hono<{ Variables: BlossomVariables }>();

  app.post("/storage/reset", async (ctx) => {
    let pubkey: string;
    try {
      pubkey = requireAuth(ctx, "storage").pubkey;
    } catch (err) {
      if (err instanceof HTTPException) {
        return errorResponse(ctx, err.status as 401 | 403, err.message);
      }
      throw err;
    }
    // Credit anything already paid first, so its treasury row exists and the
    // in-flight check sees it.
    await service.processPendingPurchases(100, pubkey);
    try {
      const result = await resetAccountStorage(
        db,
        storage,
        pubkey,
        Math.floor(Date.now() / 1000),
      );
      return ctx.json({ reset: true, ...result });
    } catch (err) {
      if (err instanceof PreviewResetBlockedError) {
        return errorResponse(ctx, 409, err.message);
      }
      throw err;
    }
  });

  return app;
}
