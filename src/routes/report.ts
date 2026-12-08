/**
 * BUD-09: PUT /report — Submit a blob report
 *
 * The request body MUST be a signed NIP-56 kind:1984 Nostr event containing
 * one or more x tags with the SHA-256 hashes of the blobs being reported.
 *
 * One database row is written per (event_id, blob) pair, so a single report
 * event covering multiple blobs produces multiple rows.
 *
 * No BUD-11 authentication is required — the report itself is a signed Nostr
 * event (kind:1984), so the submitter's identity is already cryptographically
 * established by the event signature.
 */

import { Hono } from "@hono/hono";
import type { Client } from "@libsql/client";
import type { NostrEvent } from "nostr-tools";
import { verifyEvent } from "nostr-tools/pure";
import type { BlossomVariables } from "../middleware/auth.ts";
import { errorResponse } from "../middleware/errors.ts";
import { insertReport, REPORT_TYPES } from "../db/reports.ts";
import { readBoundedJson } from "../utils/http-body.ts";
import type { ReportType } from "../db/reports.ts";

/** 64 lowercase hex chars — matches a valid SHA-256 digest. */
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Bounds for an endpoint any key can call: reports are durable rows in the
 * server database, so one request must not be able to write without limit.
 */
const MAX_REPORT_BODY_BYTES = 64 * 1024;
const MAX_REPORT_X_TAGS = 20;
const MAX_REPORT_CONTENT_CHARS = 2000;

export function buildReportRouter(
  db: Client,
): Hono<{ Variables: BlossomVariables }> {
  const app = new Hono<{ Variables: BlossomVariables }>();

  // ── PUT /report ─────────────────────────────────────────────────────────────
  app.put("/report", async (ctx) => {
    // ── 1. Parse body as JSON ─────────────────────────────────────────────────
    const declared = Number(ctx.req.header("content-length") ?? "0");
    if (declared > MAX_REPORT_BODY_BYTES) {
      await ctx.req.raw.body?.cancel();
      return errorResponse(ctx, 413, "Report body is larger than 64 KB");
    }
    let body: unknown;
    try {
      // Bounded even without a Content-Length (chunked bodies).
      body = await readBoundedJson(
        new Response(ctx.req.raw.body),
        MAX_REPORT_BODY_BYTES,
      );
    } catch {
      return errorResponse(ctx, 400, "Request body must be valid JSON");
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse(ctx, 400, "Request body must be a JSON object");
    }

    const event = body as Record<string, unknown>;

    // ── 3. Validate kind ──────────────────────────────────────────────────────
    if (event.kind !== 1984) {
      return errorResponse(ctx, 400, "Report event must be kind 1984");
    }

    // ── 4. Validate required NIP-01 fields are present ────────────────────────
    if (
      typeof event.id !== "string" ||
      typeof event.pubkey !== "string" ||
      typeof event.created_at !== "number" ||
      typeof event.sig !== "string" ||
      !Array.isArray(event.tags)
    ) {
      return errorResponse(ctx, 400, "Report event is missing required fields");
    }

    // ── 5. Verify signature ───────────────────────────────────────────────────
    let verified = false;
    try {
      verified = verifyEvent(event as unknown as NostrEvent);
    } catch {
      verified = false;
    }
    if (!verified) {
      return errorResponse(ctx, 400, "Report event signature is invalid");
    }

    // ── 6. Extract x tags ────────────────────────────────────────────────────
    const tags = event.tags as unknown[][];
    const xTags = tags.filter((t) =>
      Array.isArray(t) && t[0] === "x" && typeof t[1] === "string"
    ) as [
      string,
      string,
      string?,
    ][];

    if (xTags.length === 0) {
      return errorResponse(
        ctx,
        400,
        "Report event must contain at least one x tag",
      );
    }
    if (xTags.length > MAX_REPORT_X_TAGS) {
      return errorResponse(
        ctx,
        400,
        `Report event may name at most ${MAX_REPORT_X_TAGS} blobs`,
      );
    }

    // ── 7. Validate each hash and insert rows ─────────────────────────────────
    const eventId = event.id as string;
    const reporter = event.pubkey as string;
    const content = typeof event.content === "string"
      ? event.content.slice(0, MAX_REPORT_CONTENT_CHARS)
      : "";
    const created = event.created_at as number;

    const invalidHashes = xTags.filter((t) => !SHA256_RE.test(t[1]));
    if (invalidHashes.length > 0) {
      return errorResponse(
        ctx,
        400,
        `Invalid blob hash in x tag: ${invalidHashes[0][1]}`,
      );
    }

    // Only files this server holds (or has taken down) can be acted on, so
    // reports about any other hash are not stored.
    const known: typeof xTags = [];
    for (const tag of xTags) {
      if (await isKnownBlob(db, tag[1])) known.push(tag);
    }
    if (known.length === 0) {
      return errorResponse(
        ctx,
        404,
        "No reported blob is stored on this server",
      );
    }

    // Any key can report, and each report is durable: cap how often.
    if (!(await consumeReportAllowance(db, reporter))) {
      return errorResponse(
        ctx,
        429,
        "Too many reports from this key; try again in an hour",
      );
    }

    // Insert one row per x tag. INSERT OR IGNORE makes this idempotent.
    for (const [, blobHash, reportType] of known) {
      const type =
        reportType && (REPORT_TYPES as readonly string[]).includes(reportType)
          ? (reportType as ReportType)
          : null;

      await insertReport(db, {
        event_id: eventId,
        reporter,
        blob: blobHash,
        type,
        content,
        created,
      });
    }

    // The dashboard is off in production, so the log is where a report is
    // first seen. The TAKE IT DOWN clock (48 hours) starts now.
    console.error(
      `[report] NEW REPORT ${eventId} from ${reporter} for ${
        known.map((t) => `${t[1]}${t[2] ? ` (${t[2]})` : ""}`).join(", ")
      }: act within 48 hours (README, "Takedowns")`,
    );

    return ctx.json({ success: true }, 200);
  });

  return app;
}

/**
 * Reports one key may file per hour. There is deliberately no global cap:
 * a few throwaway keys could fill one and lock out a real takedown request.
 * Growth stays bounded because only stored hashes are accepted.
 */
const REPORTS_PER_KEY_PER_HOUR = 20;

/** True when the hash is stored here, or was taken down here. */
async function isKnownBlob(db: Client, sha256: string): Promise<boolean> {
  const rs = await db.execute({
    sql: "SELECT 1 FROM blobs WHERE sha256 = ? " +
      "UNION ALL SELECT 1 FROM blob_blocks WHERE sha256 = ? LIMIT 1",
    args: [sha256, sha256],
  });
  return rs.rows.length > 0;
}

/**
 * Counts one report against the key's hourly window (the durable rate-limit
 * table the payment routes use). False when it is spent.
 */
async function consumeReportAllowance(
  db: Client,
  reporter: string,
): Promise<boolean> {
  const window = Math.floor(Date.now() / 3_600_000);
  const tx = await db.transaction("write");
  try {
    for (
      const [resource, limit] of [
        [`report:${reporter}`, REPORTS_PER_KEY_PER_HOUR],
      ] as const
    ) {
      const result = await tx.execute({
        sql:
          `INSERT INTO payment_rate_limits (resource, window_start, attempts) VALUES (?, ?, 1)
              ON CONFLICT(resource) DO UPDATE SET window_start = excluded.window_start,
                attempts = CASE WHEN window_start = excluded.window_start THEN attempts + 1 ELSE 1 END
              WHERE window_start != excluded.window_start OR attempts < ?`,
        args: [resource, window, limit],
      });
      if (result.rowsAffected !== 1) {
        await tx.rollback();
        return false;
      }
    }
    await tx.commit();
    return true;
  } catch (error) {
    await tx.rollback();
    throw error;
  } finally {
    tx.close();
  }
}
