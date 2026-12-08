/**
 * Decides whether a request is answered at the edge from R2 or forwarded to
 * the container, and records access the way the container would have.
 *
 * The fast path needs the R2 binding and an HTTP-reachable Turso database.
 * The branch preview has neither (it keeps blobs and SQLite on the container
 * disk), so every preview request still goes to the container unchanged.
 */

import { type R2BucketLike, serveBlobFromR2 } from "./blob-read.ts";
import {
  pipelineUrl,
  tursoBlobLookup,
  type TursoConfig,
  tursoTouchAccess,
} from "./turso.ts";

/** How long the tombstone/metadata lookup may take before the container answers instead. */
export const EDGE_LOOKUP_TIMEOUT_MS = 2500;

export interface EdgeBlobOptions {
  r2: R2BucketLike | undefined;
  turso: TursoConfig | null;
  waitUntil: (promise: Promise<unknown>) => void;
  /** Mirror the access into D1 (the Worker's best-effort metadata copy). */
  touchMirror?: (hash: string, timestamp: number) => Promise<void>;
  fetch?: typeof fetch;
  lookupTimeoutMs?: number;
  now?: () => number;
}

/** Build the Turso config from Worker env, or null when it is not set. */
export function tursoConfigFromEnv(
  env: { TURSO_DATABASE_URL?: string; TURSO_AUTH_TOKEN?: string },
): TursoConfig | null {
  const url = env.TURSO_DATABASE_URL;
  const authToken = env.TURSO_AUTH_TOKEN;
  if (!url || !authToken || !pipelineUrl(url)) return null;
  return { url, authToken };
}

/**
 * Serve a blob read from R2 when it is safe to.
 *
 * @returns The edge response, or null when the container must answer.
 */
export async function tryEdgeBlobRead(
  request: Request,
  options: EdgeBlobOptions,
): Promise<Response | null> {
  const { r2, turso } = options;
  if (!r2 || !turso) return null;
  const timeoutMs = options.lookupTimeoutMs ?? EDGE_LOOKUP_TIMEOUT_MS;
  let hash = "";
  let response: Response | null;
  try {
    response = await serveBlobFromR2(request, {
      r2,
      lookup: async (h) => {
        hash = h;
        try {
          return await tursoBlobLookup(turso, h, {
            fetch: options.fetch,
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (err) {
          console.warn(
            "edge blob lookup failed; using container:",
            err instanceof Error ? err.message : String(err),
          );
          return null;
        }
      },
    });
  } catch (err) {
    console.warn(
      "edge blob read failed; using container:",
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
  if (!response) return null;

  if (response.status !== 404 && hash) {
    const timestamp = Math.floor((options.now?.() ?? Date.now()) / 1000);
    options.waitUntil(
      tursoTouchAccess(turso, hash, timestamp, { fetch: options.fetch }).catch((
        err,
      ) =>
        console.warn(
          "edge touchAccess (Turso) failed:",
          err instanceof Error ? err.message : String(err),
        )
      ),
    );
    if (options.touchMirror) {
      options.waitUntil(options.touchMirror(hash, timestamp).catch(() => {}));
    }
  }
  return response;
}

/** Answer from the edge when possible, otherwise from `forward` (the container). */
export async function edgeOrForward(
  request: Request,
  options: EdgeBlobOptions,
  forward: () => Promise<Response>,
): Promise<Response> {
  return (await tryEdgeBlobRead(request, options)) ?? await forward();
}
