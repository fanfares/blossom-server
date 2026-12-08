/**
 * The Worker's D1 metadata API at `/__meta/*`.
 *
 * The Worker answers these paths itself, before any request reaches the Deno
 * app in the container, so the container's config switches (`list.*`,
 * `dashboard.*`) never apply here. This module is the only gate.
 *
 * Every `/__meta` path is admin-only (bearer token), except `GET /__meta/stats`,
 * which returns three totals (blob count, total size, uploads in the last day)
 * for the public landing page and reveals no pubkeys or hashes. The index
 * itself (`/__meta/blobs`, `/__meta/users`, their counts, `reindex`, and any
 * path added later) lists every uploader and every blob hash, including blobs
 * that were never posted, so it must never be public.
 *
 * Kept free of Cloudflare runtime globals (D1Database, R2Bucket) so Deno tests
 * can drive it with fakes.
 */

const HEX_64_RE = /^[a-f0-9]{64}$/;

/** The part of a D1 prepared statement this module uses. */
export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

/** The part of the D1 binding this module uses. */
export interface D1Like {
  prepare(sql: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<unknown>;
}

/** The part of the R2 binding `POST /__meta/reindex` uses. */
export interface R2ListLike {
  list(options: { cursor?: string; limit?: number }): Promise<{
    objects: Array<{ key: string; size: number; uploaded: Date }>;
    truncated: boolean;
    cursor?: string;
  }>;
}

/** Bindings and secrets the metadata API reads. */
export interface MetaEnv {
  blossom_metadata: D1Like;
  /** Absent in PR #28's branch preview, which keeps blobs on the container disk. */
  BLOSSOM_R2?: R2ListLike;
  /** Bearer token for `/__meta` (the name PR #20 introduces). Preferred. */
  BLOSSOM_META_ADMIN_TOKEN?: string;
  /** Older name for the same bearer token; used only when the one above is unset. */
  BLOSSOM_ADMIN_PASSWORD?: string;
}

export interface BlobDescriptor {
  sha256: string;
  size: number;
  type: string | null;
  uploaded: number;
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=UTF-8",
      "cache-control": "no-store",
    },
  });
}

function extToMime(ext: string | null): string | null {
  if (!ext) return null;
  const map: Record<string, string> = {
    txt: "text/plain",
    json: "application/json",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    mp4: "video/mp4",
    webm: "video/webm",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    pdf: "application/pdf",
  };
  return map[ext.toLowerCase()] ?? null;
}

export async function d1One(
  db: D1Like,
  sql: string,
  args: Array<string | number> = [],
): Promise<Record<string, unknown> | null> {
  const result = await db.prepare(sql).bind(...args).all<
    Record<string, unknown>
  >();
  return result.results[0] ?? null;
}

async function d1All(
  db: D1Like,
  sql: string,
  args: Array<string | number> = [],
): Promise<Record<string, unknown>[]> {
  const result = await db.prepare(sql).bind(...args).all<
    Record<string, unknown>
  >();
  return result.results;
}

function parseIntParam(
  value: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!value) return fallback;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export async function upsertDescriptor(
  db: D1Like,
  descriptor: BlobDescriptor,
  owner: string,
): Promise<void> {
  await db.batch([
    db.prepare(
      "INSERT OR IGNORE INTO blobs (sha256, size, type, uploaded) VALUES (?, ?, ?, ?)",
    ).bind(
      descriptor.sha256,
      descriptor.size,
      descriptor.type,
      descriptor.uploaded,
    ),
    db.prepare("INSERT OR IGNORE INTO owners (blob, pubkey) VALUES (?, ?)")
      .bind(
        descriptor.sha256,
        owner,
      ),
    db.prepare(
      "INSERT OR REPLACE INTO accessed (blob, timestamp) VALUES (?, ?)",
    ).bind(
      descriptor.sha256,
      descriptor.uploaded,
    ),
  ]);
}

/**
 * Compares two secrets without leaking their contents or length through timing.
 * Both sides are hashed first so the comparison runs over fixed-length digests.
 */
export async function constantTimeEqual(
  a: string,
  b: string,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * True for any path the metadata API owns: `/__meta` and everything under it,
 * in any letter case, with repeated leading slashes, and percent-encoded.
 * Matching broadly is deliberate: such a path is answered (or refused) here
 * and never forwarded to the container.
 */
export function isMetaPath(pathname: string): boolean {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Malformed escapes: judge the raw path only.
  }
  return [pathname, decoded].some((p) => /^\/+__meta/i.test(p));
}

/** The one public metadata request: `GET /__meta/stats`, exact path. */
export function isPublicMetaRequest(request: Request): boolean {
  return request.method === "GET" &&
    new URL(request.url).pathname === "/__meta/stats";
}

/**
 * Gates a `/__meta` admin request on the configured bearer token
 * (`Authorization: Bearer <token>`).
 *
 * The token is `BLOSSOM_META_ADMIN_TOKEN`, or `BLOSSOM_ADMIN_PASSWORD` when
 * that is unset, so deployments that only have the older secret keep working
 * and PR #20's separate token takes over once it is set.
 *
 * Fails closed with 500 when neither secret is set: the earlier
 * `if (adminPassword.length > 0)` form skipped the check entirely when the
 * secret was unset.
 *
 * @returns A Response to return immediately, or null when the caller is authorized.
 */
export async function requireMetaAdmin(
  request: Request,
  env: Pick<MetaEnv, "BLOSSOM_META_ADMIN_TOKEN" | "BLOSSOM_ADMIN_PASSWORD">,
): Promise<Response | null> {
  const token = [env.BLOSSOM_META_ADMIN_TOKEN, env.BLOSSOM_ADMIN_PASSWORD]
    .find((v) => typeof v === "string" && v.length > 0);
  if (token === undefined) {
    console.error(
      "Refusing /__meta admin request: neither BLOSSOM_META_ADMIN_TOKEN nor BLOSSOM_ADMIN_PASSWORD is configured",
    );
    return json({ error: "server configuration error" }, 500);
  }

  const auth = request.headers.get("authorization") ?? "";
  if (!(await constantTimeEqual(auth, `Bearer ${token}`))) {
    const response = json({ error: "unauthorized" }, 401);
    response.headers.set("www-authenticate", 'Bearer realm="blossom-meta"');
    return response;
  }

  return null;
}

/**
 * Answers every `/__meta` request; returns null for any other path so the
 * caller forwards it to the container.
 */
export async function handleMetadataApi(
  request: Request,
  env: MetaEnv,
  deployProbe: string,
): Promise<Response | null> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  if (!isMetaPath(pathname)) return null;

  // Gate first, before any route matching, so a route added below is
  // admin-only unless it is deliberately made public in isPublicMetaRequest.
  if (!isPublicMetaRequest(request)) {
    const unauthorized = await requireMetaAdmin(request, env);
    if (unauthorized) return unauthorized;
  }

  const db = env.blossom_metadata;

  if (pathname === "/__meta/stats" && request.method === "GET") {
    const row = await d1One(
      db,
      `SELECT
         COUNT(*) AS blobCount,
         COALESCE(SUM(size), 0) AS totalSize,
         COUNT(CASE WHEN uploaded > unixepoch() - 86400 THEN 1 END) AS dailyUploads
       FROM blobs`,
    );
    return json({
      blobCount: Number(row?.blobCount ?? 0),
      totalSize: Number(row?.totalSize ?? 0),
      dailyUploads: Number(row?.dailyUploads ?? 0),
      deployProbe,
    });
  }

  if (pathname === "/__meta/blobs" && request.method === "GET") {
    const limit = parseIntParam(url.searchParams.get("limit"), 24, 1, 200);
    const offset = parseIntParam(
      url.searchParams.get("offset"),
      0,
      0,
      1_000_000,
    );
    const q = url.searchParams.get("q")?.trim() ?? "";
    const sort = (url.searchParams.get("sort") ?? "uploaded").toLowerCase();
    const dir = (url.searchParams.get("dir") ?? "DESC").toUpperCase() === "ASC"
      ? "ASC"
      : "DESC";

    const sortCol = ["sha256", "type", "size", "uploaded"].includes(sort)
      ? sort
      : "uploaded";

    const types = (url.searchParams.get("type") ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0);

    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (q) {
      if (HEX_64_RE.test(q)) {
        conditions.push("b.sha256 = ?");
        args.push(q);
      } else {
        conditions.push("(b.sha256 LIKE ? OR b.type LIKE ?)");
        args.push(`%${q}%`, `%${q}%`);
      }
    }
    if (types.length === 1) {
      conditions.push("b.type = ?");
      args.push(types[0]);
    } else if (types.length > 1) {
      conditions.push(`b.type IN (${types.map(() => "?").join(",")})`);
      args.push(...types);
    }

    const where = conditions.length > 0
      ? `WHERE ${conditions.join(" AND ")}`
      : "";
    const rows = await d1All(
      db,
      `SELECT b.sha256, b.size, b.type, b.uploaded,
              COALESCE(GROUP_CONCAT(o.pubkey, ','), '') AS owners
       FROM blobs b
       LEFT JOIN owners o ON o.blob = b.sha256
       ${where}
       GROUP BY b.sha256
       ORDER BY b.${sortCol} ${dir}
       LIMIT ? OFFSET ?`,
      [...args, limit, offset],
    );

    return json({
      items: rows.map((r) => ({
        sha256: String(r.sha256 ?? ""),
        size: Number(r.size ?? 0),
        type: r.type ? String(r.type) : null,
        uploaded: Number(r.uploaded ?? 0),
        owners: r.owners
          ? String(r.owners).split(",").filter((v) => v.length > 0)
          : [],
      })),
    });
  }

  if (pathname === "/__meta/blobs/count" && request.method === "GET") {
    const q = url.searchParams.get("q")?.trim() ?? "";
    const types = (url.searchParams.get("type") ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0);

    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (q) {
      if (HEX_64_RE.test(q)) {
        conditions.push("sha256 = ?");
        args.push(q);
      } else {
        conditions.push("(sha256 LIKE ? OR type LIKE ?)");
        args.push(`%${q}%`, `%${q}%`);
      }
    }
    if (types.length === 1) {
      conditions.push("type = ?");
      args.push(types[0]);
    } else if (types.length > 1) {
      conditions.push(`type IN (${types.map(() => "?").join(",")})`);
      args.push(...types);
    }

    const where = conditions.length > 0
      ? `WHERE ${conditions.join(" AND ")}`
      : "";
    const row = await d1One(
      db,
      `SELECT COUNT(*) AS count FROM blobs ${where}`,
      args,
    );
    return json({ count: Number(row?.count ?? 0) });
  }

  if (pathname === "/__meta/users" && request.method === "GET") {
    const limit = parseIntParam(url.searchParams.get("limit"), 24, 1, 200);
    const offset = parseIntParam(
      url.searchParams.get("offset"),
      0,
      0,
      1_000_000,
    );
    const q = url.searchParams.get("q")?.trim() ?? "";
    const pubkey = url.searchParams.get("pubkey")?.trim() ?? "";
    const dir = (url.searchParams.get("dir") ?? "ASC").toUpperCase() === "DESC"
      ? "DESC"
      : "ASC";

    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (q) {
      conditions.push("o.pubkey LIKE ?");
      args.push(`%${q}%`);
    }
    if (pubkey) {
      conditions.push("o.pubkey = ?");
      args.push(pubkey);
    }

    const where = conditions.length > 0
      ? `WHERE ${conditions.join(" AND ")}`
      : "";
    const rows = await d1All(
      db,
      `SELECT o.pubkey, COALESCE(GROUP_CONCAT(o.blob, ','), '') AS blobs
       FROM owners o
       ${where}
       GROUP BY o.pubkey
       ORDER BY o.pubkey ${dir}
       LIMIT ? OFFSET ?`,
      [...args, limit, offset],
    );

    return json({
      items: rows.map((r) => ({
        pubkey: String(r.pubkey ?? ""),
        blobs: r.blobs
          ? String(r.blobs).split(",").filter((v) => v.length > 0)
          : [],
      })),
    });
  }

  if (pathname === "/__meta/users/count" && request.method === "GET") {
    const q = url.searchParams.get("q")?.trim() ?? "";
    const pubkey = url.searchParams.get("pubkey")?.trim() ?? "";

    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (q) {
      conditions.push("pubkey LIKE ?");
      args.push(`%${q}%`);
    }
    if (pubkey) {
      conditions.push("pubkey = ?");
      args.push(pubkey);
    }

    const where = conditions.length > 0
      ? `WHERE ${conditions.join(" AND ")}`
      : "";
    const row = await d1One(
      db,
      `SELECT COUNT(DISTINCT pubkey) AS count FROM owners ${where}`,
      args,
    );
    return json({ count: Number(row?.count ?? 0) });
  }

  if (pathname === "/__meta/reindex" && request.method === "POST") {
    const owner = url.searchParams.get("owner")?.trim() || "recovered-r2";
    const max = parseIntParam(url.searchParams.get("max"), 1000, 1, 1000);
    const cursor = url.searchParams.get("cursor") ?? undefined;

    if (!env.BLOSSOM_R2) {
      return json({ error: "no R2 binding in this deployment" }, 501);
    }
    const page = await env.BLOSSOM_R2.list({ cursor, limit: max });
    let scanned = 0;
    let imported = 0;
    let skipped = 0;

    for (const obj of page.objects) {
      scanned += 1;
      const base = obj.key.split("/").pop() ?? obj.key;
      const m = base.match(/^([a-f0-9]{64})(?:\.([A-Za-z0-9]+))?$/);
      if (!m) {
        skipped += 1;
        continue;
      }
      const hash = m[1];
      const ext = m[2] ?? null;
      const uploaded = Math.floor(obj.uploaded.getTime() / 1000);
      const descriptor: BlobDescriptor = {
        sha256: hash,
        size: obj.size,
        type: extToMime(ext),
        uploaded,
      };
      await upsertDescriptor(db, descriptor, owner);
      imported += 1;
    }

    return json({
      scanned,
      imported,
      skipped,
      nextCursor: page.truncated ? page.cursor : null,
      done: !page.truncated,
    });
  }

  // An unknown /__meta path or method (only reachable with the token).
  return json({ error: "not found" }, 404);
}
