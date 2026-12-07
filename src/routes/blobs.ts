/**
 * BUD-01: GET /:sha256[.ext] and HEAD /:sha256[.ext]
 *
 * Zero-copy streaming download:
 *   storage.read(hash, ext) → ReadableStream → Response body
 *   Hono passes stream to Deno.serve() unchanged
 *   Deno.serve() pipes to TCP socket via OS async I/O
 *
 * Range requests: prefer storage.readRange() (native seek/S3 Range header),
 * fall back to stream-slicing when the adapter does not implement readRange().
 */

import { Hono } from "@hono/hono";
import type { Client } from "@libsql/client";
import { contentType } from "@std/media-types";
import type { IBlobStorage } from "../storage/interface.ts";
import { getBlob, touchBlob } from "../db/blobs.ts";
import { optionalAuth } from "../middleware/auth.ts";
import type { BlossomVariables } from "../middleware/auth.ts";
import { errorResponse } from "../middleware/errors.ts";
import type { Config } from "../config/schema.ts";
import { mimeToExt, resolveServedType } from "../utils/mime.ts";
import { isBlobDeleted } from "../storage/deletion.ts";

const SHA256_RE = /^[0-9a-f]{64}$/;

function parseRequestedExt(filename: string, hash: string): string {
  const suffix = filename.slice(hash.length);
  if (!suffix.startsWith(".")) return "";
  const ext = suffix.slice(1).trim().toLowerCase();
  return /^[a-z0-9]+$/.test(ext) ? ext : "";
}

async function resolveStorageExt(
  storage: IBlobStorage,
  hash: string,
  candidates: string[],
): Promise<string | null> {
  for (const ext of candidates) {
    if (await storage.has(hash, ext)) return ext;
  }
  return null;
}

export function buildBlobsRouter(
  db: Client,
  storage: IBlobStorage,
  _config: Config,
): Hono<{ Variables: BlossomVariables }> {
  const app = new Hono<{ Variables: BlossomVariables }>();

  // GET /:sha256 and GET /:sha256.ext
  // HEAD /:sha256 and HEAD /:sha256.ext
  // Match the full segment including optional extension (e.g. abc123...def.jpg)
  app.on(["GET", "HEAD"], "/:filename", async (ctx, next) => {
    const filename = ctx.req.param("filename") ?? "";
    // Extract 64-char hex hash — the last 64-char hex run in the segment
    const match = filename.match(/([0-9a-f]{64})/);
    const hash = match?.[1] ?? "";
    const requestedExt = parseRequestedExt(filename, hash);

    if (!SHA256_RE.test(hash)) {
      return next();
    }
    if (await isBlobDeleted(db, hash)) {
      return errorResponse(ctx, 404, "Blob not found");
    }

    // Optional auth enforcement for private blobs (config-gated, not implemented in v1)
    // BUD-11: servers MAY require auth for GET — we make it configurable
    // For now: if requireAuth is set on upload, GET is public (common case)
    // Future: add config.get.requireAuth
    const _auth = optionalAuth(ctx);

    // Lookup metadata — DB is the preferred index.
    const blob = await getBlob(db, hash);

    const candidateExts = blob
      ? [mimeToExt(blob.type), requestedExt, ""]
      : [requestedExt, ""];
    const dedupedExts = [
      ...new Set(candidateExts.filter((e) => e !== undefined)),
    ];
    const ext = await resolveStorageExt(storage, hash, dedupedExts);
    // An empty extension is a valid storage key for application/octet-stream.
    if (ext === null) {
      return errorResponse(ctx, 404, "Blob not found in storage");
    }

    // Update last-access timestamp in the container DB when a row exists.
    const now = Math.floor(Date.now() / 1000);
    if (blob) {
      touchBlob(db, hash, now).catch((err) =>
        console.warn("touchBlob failed:", err)
      );
    }

    const resolvedSize = blob?.size ?? await storage.size(hash, ext);
    const mimeType = blob?.type ?? (ext ? contentType(ext) : undefined) ??
      "application/octet-stream";
    // Strict parse + allowlist: only a single, well-formed media type that is
    // safe to render (raster image, audio, video, plain text, octet-stream)
    // stays inline. Malformed or multi-valued stored types are never echoed.
    // An empty stored type means "unknown", same as no type at all.
    const served = resolveServedType(mimeType || "application/octet-stream");

    const headers: Record<string, string> = {
      "Content-Type": served.contentType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "public, max-age=31536000, immutable",
      ETag: `"${hash}"`,
      "Last-Modified": new Date((blob?.uploaded ?? now) * 1000).toUTCString(),
      // Never let a browser second-guess the stored type (e.g. render bytes
      // uploaded as text/plain or image/avif as HTML or SVG).
      "X-Content-Type-Options": "nosniff",
    };
    if (resolvedSize !== null) {
      headers["Content-Length"] = String(resolvedSize);
    }
    // Everything outside the inline allowlist (HTML, XML, XSL, SVG, scripts,
    // unknown or malformed types) is a download inside a CSP sandbox, so an
    // uploaded file can never run script as this origin. <img src> embedding
    // of SVG and fetch() of encrypted blobs are unaffected by either header.
    if (served.download) {
      const safeExt = /^[a-z0-9]{1,10}$/.test(ext) ? `.${ext}` : "";
      headers["Content-Disposition"] =
        `attachment; filename="${hash}${safeExt}"`;
      headers["Content-Security-Policy"] = "sandbox";
    }

    // Conditional request: If-None-Match (RFC 9110 §13.1.2)
    // The SHA-256 hash is a perfect ETag — content-addressed, immutable, already computed.
    // Short-circuit before storage I/O: only the DB lookup has occurred at this point.
    const ifNoneMatch = ctx.req.header("if-none-match");
    if (ifNoneMatch) {
      const tags = ifNoneMatch.split(",").map((t) =>
        t.trim().replace(/^"(.*)"$/, "$1")
      );
      if (tags.includes(hash) || tags.includes("*")) {
        const notModified: Record<string, string> = {
          ETag: headers["ETag"],
          "Cache-Control": headers["Cache-Control"],
          "Last-Modified": headers["Last-Modified"],
          "X-Content-Type-Options": headers["X-Content-Type-Options"],
        };
        for (const name of ["Content-Disposition", "Content-Security-Policy"]) {
          if (headers[name]) notModified[name] = headers[name];
        }
        return ctx.body(null, 304, notModified);
      }
    }

    if (ctx.req.method === "HEAD") {
      return ctx.body(null, 200, headers);
    }

    // Range request support (BUD-01)
    const rangeHeader = ctx.req.header("range");
    if (rangeHeader) {
      if (resolvedSize === null) {
        return errorResponse(ctx, 416, "Range not satisfiable");
      }
      const rangeResult = parseRange(rangeHeader, resolvedSize);
      if (!rangeResult) {
        return ctx.body(null, 416, {
          "Content-Range": `bytes */${resolvedSize}`,
        });
      }

      const { start, end } = rangeResult;
      const stream = await readRange(storage, hash, ext, start, end);
      if (!stream) return errorResponse(ctx, 404, "Blob not found in storage");

      return new Response(stream, {
        status: 206,
        headers: {
          ...headers,
          "Content-Range": `bytes ${start}-${end}/${resolvedSize}`,
          "Content-Length": String(end - start + 1),
        },
      });
    }

    // Full blob stream — zero-copy
    const stream = await storage.read(hash, ext);
    if (!stream) return errorResponse(ctx, 404, "Blob not found in storage");

    return new Response(stream, { status: 200, headers });
  });

  return app;
}

/** Parse a Range: bytes=start-end header. Returns null for unsatisfiable ranges. */
export function parseRange(
  header: string,
  totalSize: number,
): { start: number; end: number } | null {
  const match = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;

  let start = match[1] ? parseInt(match[1], 10) : NaN;
  let end = match[2] ? parseInt(match[2], 10) : NaN;

  if (isNaN(start) && isNaN(end)) return null;

  if (isNaN(start)) {
    // Suffix range: bytes=-500 → last 500 bytes
    start = totalSize - end;
    end = totalSize - 1;
  } else if (isNaN(end)) {
    // Open range: bytes=500- → from byte 500 to end
    end = totalSize - 1;
  }

  if (start < 0 || end >= totalSize || start > end) return null;
  return { start, end };
}

/**
 * Read a byte range from storage.
 *
 * Prefers the storage adapter's native readRange() when available:
 *   - LocalStorage: Deno.open + file.seek(start) — zero bytes wasted before start
 *   - S3Storage: getPartialObject issues a Range header directly to S3
 *
 * Falls back to stream-slicing over the full read() stream when readRange()
 * is not implemented (e.g. a custom IBlobStorage that only provides the base interface).
 */
async function readRange(
  storage: IBlobStorage,
  hash: string,
  ext: string,
  start: number,
  end: number,
): Promise<ReadableStream<Uint8Array> | null> {
  // Prefer native range support when available
  if (storage.readRange) {
    return storage.readRange(hash, ext, start, end);
  }

  // Fallback: stream-slice the full blob
  const fullStream = await storage.read(hash, ext);
  if (!fullStream) return null;

  let bytesSkipped = 0;
  let bytesRead = 0;
  const length = end - start + 1;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = fullStream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;

          // Skip bytes before start
          if (bytesSkipped < start) {
            const remaining = start - bytesSkipped;
            if (value.byteLength <= remaining) {
              bytesSkipped += value.byteLength;
              continue;
            }
            // Partial skip
            const slice = value.subarray(remaining);
            bytesSkipped = start;
            const toRead = Math.min(slice.byteLength, length - bytesRead);
            controller.enqueue(slice.subarray(0, toRead));
            bytesRead += toRead;
          } else {
            const toRead = Math.min(value.byteLength, length - bytesRead);
            controller.enqueue(value.subarray(0, toRead));
            bytesRead += toRead;
          }

          if (bytesRead >= length) break;
        }
      } finally {
        reader.cancel().catch(() => {});
        controller.close();
      }
    },
  });
}
