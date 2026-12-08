/**
 * Minimal Turso (libSQL) client for the Worker, over the Hrana-over-HTTP
 * `/v2/pipeline` endpoint, so the Worker reads the same database the
 * container does without bundling @libsql/client.
 */

export type TursoValue = string | number | null;

/** Connection details for the container's Turso database. */
export interface TursoConfig {
  /** `libsql://`, `https://` or `http://` database URL. */
  url: string;
  authToken: string;
}

type HranaValue =
  | { type: "null" }
  | { type: "integer"; value: string }
  | { type: "float"; value: number }
  | { type: "text"; value: string }
  | { type: "blob"; base64: string };

interface HranaPipelineResponse {
  results: Array<
    | {
      type: "ok";
      response: {
        type: string;
        result?: { cols: Array<{ name: string | null }>; rows: HranaValue[][] };
      };
    }
    | { type: "error"; error: { message: string } }
  >;
}

/**
 * Return the HTTPS pipeline endpoint for a Turso URL, or null when the URL
 * cannot be reached over HTTP (empty, `file:` or `:memory:` databases).
 */
export function pipelineUrl(url: string | undefined): string | null {
  if (!url) return null;
  // The URL protocol setter cannot turn a non-special scheme (libsql:) into
  // a special one (https:), so swap the scheme in the string first.
  const scheme = url.slice(0, url.indexOf(":") + 1).toLowerCase();
  const mapped: Record<string, string> = {
    "libsql:": "https:",
    "wss:": "https:",
    "https:": "https:",
    "ws:": "http:",
    "http:": "http:",
  };
  if (!mapped[scheme]) return null;
  let parsed: URL;
  try {
    parsed = new URL(mapped[scheme] + url.slice(scheme.length));
  } catch {
    return null;
  }
  parsed.pathname = parsed.pathname.replace(/\/$/, "") + "/v2/pipeline";
  parsed.search = "";
  return parsed.toString();
}

function toHrana(value: TursoValue): HranaValue {
  if (value === null) return { type: "null" };
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { type: "integer", value: String(value) }
      : { type: "float", value };
  }
  return { type: "text", value };
}

function fromHrana(value: HranaValue): TursoValue {
  switch (value.type) {
    case "null":
      return null;
    case "integer":
      return Number(value.value);
    case "float":
      return value.value;
    case "text":
      return value.value;
    case "blob":
      return null;
    default: {
      const _exhaustive: never = value;
      return null;
    }
  }
}

/**
 * Run one statement and return its rows as objects keyed by column name.
 *
 * @throws When the database is unreachable, rejects the request or the
 *   statement fails, so callers can treat any doubt as "ask the container".
 */
export async function tursoExecute(
  config: TursoConfig,
  sql: string,
  args: TursoValue[],
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<Record<string, TursoValue>[]> {
  const endpoint = pipelineUrl(config.url);
  if (!endpoint) throw new Error("Turso URL is not reachable over HTTP");
  const doFetch = options.fetch ?? fetch;
  const res = await doFetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.authToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      requests: [
        { type: "execute", stmt: { sql, args: args.map(toHrana) } },
        { type: "close" },
      ],
    }),
    signal: options.signal,
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Turso responded ${res.status}`);
  }
  const body = await res.json() as HranaPipelineResponse;
  const first = body.results?.[0];
  if (!first) throw new Error("Turso returned no result");
  if (first.type !== "ok") {
    throw new Error(`Turso error: ${first.error?.message ?? "unknown"}`);
  }
  const result = first.response.result;
  if (!result) throw new Error("Turso returned no rows");
  return result.rows.map((row) => {
    const out: Record<string, TursoValue> = {};
    result.cols.forEach((col, i) => {
      out[col.name ?? String(i)] = fromHrana(row[i]);
    });
    return out;
  });
}

// A takedown block (blob_blocks) hides a hash exactly like a tombstone. If the
// table is missing (container not yet migrated) the query fails and the
// container answers, which checks both.
export const BLOB_LOOKUP_SQL =
  `SELECT (EXISTS(SELECT 1 FROM blob_deletions WHERE sha256 = ?)
          OR EXISTS(SELECT 1 FROM blob_blocks WHERE sha256 = ?)) AS deleted,
       b.size AS size, b.type AS type, b.uploaded AS uploaded
  FROM (SELECT 1) AS one
  LEFT JOIN blobs b ON b.sha256 = ?`;

/** Tombstone and metadata for a hash, read in one round trip. */
export async function tursoBlobLookup(
  config: TursoConfig,
  hash: string,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<
  | { deleted: true }
  | {
    deleted: false;
    blob: { size: number; type: string | null; uploaded: number } | null;
  }
> {
  const rows = await tursoExecute(
    config,
    BLOB_LOOKUP_SQL,
    [hash, hash, hash],
    options,
  );
  const row = rows[0];
  if (!row) throw new Error("Blob lookup returned no row");
  if (Number(row.deleted) !== 0) return { deleted: true };
  if (row.size === null || row.size === undefined) {
    return { deleted: false, blob: null };
  }
  return {
    deleted: false,
    blob: {
      size: Number(row.size),
      type: typeof row.type === "string" ? row.type : null,
      uploaded: Number(row.uploaded ?? 0),
    },
  };
}

/** Same write as the container's touchBlob(), so the prune loop sees Worker-served reads. */
export async function tursoTouchAccess(
  config: TursoConfig,
  hash: string,
  timestamp: number,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<void> {
  await tursoExecute(
    config,
    "INSERT OR REPLACE INTO accessed (blob, timestamp) VALUES (?, ?)",
    [hash, timestamp],
    options,
  );
}
