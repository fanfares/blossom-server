/**
 * BUD-01 blob reads served by the Worker straight from R2.
 *
 * Mirrors `src/routes/blobs.ts` so a download no longer has to wake the single
 * container. The Worker asks Turso, the database the container itself uses,
 * whether the blob is tombstoned and what its metadata is, then streams the
 * object from the R2 binding. Whenever an answer is missing or doubtful (no
 * metadata row, Turso unreachable, no R2 object under any candidate key, an
 * R2 size that disagrees with the metadata) this returns null and the caller
 * forwards the request to the container, which stays the authority.
 *
 * Kept free of Cloudflare and Deno-only imports so Deno unit tests can drive
 * it with fake R2 and lookup implementations.
 */

import { parseRange } from "../src/utils/range.ts";
import { resolveServedType } from "../src/utils/served-type.ts";

/** Metadata the container stores for a blob (`blobs` table). */
export interface BlobMeta {
  size: number;
  type: string | null;
  uploaded: number;
}

/** What the container's database says about a hash. */
export type BlobLookup =
  | { deleted: true }
  | { deleted: false; blob: BlobMeta | null };

/** The subset of an R2 object the read path needs. */
export interface R2ObjectLike {
  /** Size of the whole object, also when a range was requested. */
  size: number;
}

/** An R2 object with its (possibly ranged) body. */
export interface R2ObjectBodyLike extends R2ObjectLike {
  body: ReadableStream<Uint8Array>;
}

/** The subset of the R2 binding the read path needs. */
export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<R2ObjectBodyLike | null>;
}

export interface BlobReadDeps {
  r2: R2BucketLike;
  /** Resolve tombstone and metadata; throw or return null when unsure. */
  lookup: (hash: string) => Promise<BlobLookup | null>;
}

/** BUD-01 CORS headers, matching `src/middleware/cors.ts` for simple requests. */
export const BLOB_CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers":
    "X-Reason,Content-Range,X-Lightning,X-Storage-Payment-Id,X-Storage-Purchase-Url",
};

/** Marks responses served by the Worker, so deploys can confirm the fast path. */
export const BLOB_SOURCE_HEADER = "X-Blossom-Source";

const BLOB_PATH_RE = /^\/([0-9a-f]{64})(?:\.([A-Za-z0-9]+))?$/;

/**
 * Stored extension for common types, exactly as `mimeToExt()` derives it from
 * @std/media-types (which the Worker bundle cannot import). A unit test pins
 * every entry to the real function. A type missing here only costs the fast
 * path: the requested and bare keys are still tried, then the container.
 */
export const STORED_EXT_BY_MIME: Readonly<Record<string, string>> = {
  "application/octet-stream": "bin",
  "application/json": "json",
  "application/pdf": "pdf",
  "audio/aac": "adts",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/mpeg": "mpga",
  "audio/ogg": "oga",
  "audio/wav": "wav",
  "audio/wave": "wav",
  "audio/webm": "weba",
  "audio/x-flac": "flac",
  "audio/x-m4a": "m4a",
  "audio/x-wav": "wav",
  "image/avif": "avif",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/svg+xml": "svg",
  "image/webp": "webp",
  "text/html": "html",
  "text/plain": "txt",
  "video/mp4": "mp4",
  "video/quicktime": "qt",
  "video/webm": "webm",
};

/** Parse `/<sha256>[.ext]`; anything else (uppercase hash, odd suffix) is left to the container. */
export function parseBlobReadPath(
  pathname: string,
): { hash: string; ext: string } | null {
  const m = pathname.match(BLOB_PATH_RE);
  if (!m) return null;
  return { hash: m[1], ext: (m[2] ?? "").toLowerCase() };
}

/** The stored extension for a type, or null when this table does not know it. */
export function storedExtForMime(type: string | null): string | null {
  if (!type) return "bin";
  return STORED_EXT_BY_MIME[type] ?? null;
}

/** R2 key layout written by `S3Storage.objectKey()`: bare hash when the extension is empty. */
export function r2ObjectKey(hash: string, ext: string): string {
  return ext ? `${hash}.${ext}` : hash;
}

/** Candidate extensions in the same order the container tries them. */
export function candidateExts(meta: BlobMeta, requestedExt: string): string[] {
  const stored = storedExtForMime(meta.type);
  const list = stored === null
    ? [requestedExt, ""]
    : [stored, requestedExt, ""];
  return [...new Set(list)];
}

function withCors(headers: Record<string, string>): Record<string, string> {
  return { ...headers, ...BLOB_CORS_HEADERS, [BLOB_SOURCE_HEADER]: "r2" };
}

function notFound(): Response {
  const reason = "Blob not found";
  return new Response(reason, {
    status: 404,
    headers: withCors({ "X-Reason": reason, "Content-Type": "text/plain" }),
  });
}

function matchesIfNoneMatch(header: string | null, hash: string): boolean {
  if (!header) return false;
  const tags = header.split(",").map((t) => t.trim().replace(/^"(.*)"$/, "$1"));
  return tags.includes(hash) || tags.includes("*");
}

/**
 * Serve `GET`/`HEAD /:sha256[.ext]` from R2.
 *
 * @returns The response, or null when the container must answer instead.
 */
export async function serveBlobFromR2(
  request: Request,
  deps: BlobReadDeps,
): Promise<Response | null> {
  const method = request.method;
  if (method !== "GET" && method !== "HEAD") return null;
  const parsed = parseBlobReadPath(new URL(request.url).pathname);
  if (!parsed) return null;
  const { hash, ext: requestedExt } = parsed;

  const lookup = await deps.lookup(hash);
  if (!lookup) return null;
  // Tombstones win over everything, exactly like isBlobDeleted() in the container.
  if (lookup.deleted) return notFound();
  const meta = lookup.blob;
  // No metadata row: recovery, an upload in flight, or a legacy object. Let the container decide.
  if (!meta || !Number.isSafeInteger(meta.size) || meta.size < 0) return null;

  const notModified = matchesIfNoneMatch(
    request.headers.get("if-none-match"),
    hash,
  );
  const rangeHeader = method === "GET" && !notModified
    ? request.headers.get("range")
    : null;
  const range = rangeHeader ? parseRange(rangeHeader, meta.size) : null;
  const wantsBody = method === "GET" && !notModified &&
    (!rangeHeader || range !== null);

  let found: { ext: string; object: R2ObjectLike | R2ObjectBodyLike } | null =
    null;
  for (const ext of candidateExts(meta, requestedExt)) {
    const key = r2ObjectKey(hash, ext);
    const object = wantsBody
      ? await deps.r2.get(
        key,
        range
          ? {
            range: { offset: range.start, length: range.end - range.start + 1 },
          }
          : {},
      )
      : await deps.r2.head(key);
    if (object) {
      found = { ext, object };
      break;
    }
  }
  if (!found) return null;

  const body = "body" in found.object ? found.object.body : null;
  if (found.object.size !== meta.size) {
    // Metadata and storage disagree; do not guess which one is right.
    await body?.cancel().catch(() => {});
    return null;
  }

  const served = resolveServedType(meta.type || "application/octet-stream");
  const headers: Record<string, string> = {
    "Content-Type": served.contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=31536000, immutable",
    ETag: `"${hash}"`,
    "Last-Modified": new Date(meta.uploaded * 1000).toUTCString(),
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(meta.size),
  };
  if (served.download) {
    const safeExt = /^[a-z0-9]{1,10}$/.test(found.ext) ? `.${found.ext}` : "";
    headers["Content-Disposition"] = `attachment; filename="${hash}${safeExt}"`;
    headers["Content-Security-Policy"] = "sandbox";
  }

  if (notModified) {
    const h: Record<string, string> = {
      ETag: headers.ETag,
      "Cache-Control": headers["Cache-Control"],
      "Last-Modified": headers["Last-Modified"],
      "X-Content-Type-Options": headers["X-Content-Type-Options"],
    };
    for (const name of ["Content-Disposition", "Content-Security-Policy"]) {
      if (headers[name]) h[name] = headers[name];
    }
    return new Response(null, { status: 304, headers: withCors(h) });
  }

  if (method === "HEAD") {
    return new Response(null, { status: 200, headers: withCors(headers) });
  }

  if (rangeHeader) {
    if (!range) {
      return new Response(null, {
        status: 416,
        headers: withCors({ "Content-Range": `bytes */${meta.size}` }),
      });
    }
    if (!body) return null;
    return new Response(body, {
      status: 206,
      headers: withCors({
        ...headers,
        "Content-Range": `bytes ${range.start}-${range.end}/${meta.size}`,
        "Content-Length": String(range.end - range.start + 1),
      }),
    });
  }

  if (!body) return null;
  return new Response(body, { status: 200, headers: withCors(headers) });
}
