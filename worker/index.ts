import { BUILD_REVISION } from "../src/build-info.ts";
import { Container } from "@cloudflare/containers";
import { edgeOrForward, tursoConfigFromEnv } from "./edge-blobs.ts";
import { d1One, handleMetadataApi, upsertDescriptor } from "./meta-api.ts";

const HEX_64_RE = /^[a-f0-9]{64}$/;
const DEPLOY_PROBE = BUILD_REVISION;

type Env = {
  CF_ACCOUNT_ID: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  R2_BUCKET: string;
  /** Absent in the branch preview, which keeps blobs on the container disk. */
  BLOSSOM_R2?: R2Bucket;
  blossom_metadata: D1Database;
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  BLOSSOM_PUBLIC_DOMAIN?: string;
  BLOSSOM_ADMIN_PASSWORD?: string;
  /** How long the container idles before sleeping; previews keep it awake longer. */
  CONTAINER_SLEEP_AFTER?: string;
  /** Bearer token for /__meta admin reads and reindex; see worker/meta-api.ts. */
  BLOSSOM_META_ADMIN_TOKEN?: string;
  BLOSSOM_APP: DurableObjectNamespace<BlossomAppContainer>;
};

function parseBlobPath(
  pathname: string,
): { hash: string; ext: string | null } | null {
  const m = pathname.match(/^\/([a-f0-9]{64})(?:\.([A-Za-z0-9]+))?$/);
  if (!m) return null;
  return { hash: m[1], ext: m[2] ?? null };
}

function parsePubkeyFromAuth(authHeader: string | null): string | null {
  if (!authHeader || !authHeader.startsWith("Nostr ")) return null;
  try {
    const payload = authHeader.slice("Nostr ".length).trim();
    const raw = atob(payload);
    const evt = JSON.parse(raw) as { pubkey?: string };
    const pubkey = evt.pubkey?.toLowerCase();
    return pubkey && HEX_64_RE.test(pubkey) ? pubkey : null;
  } catch {
    return null;
  }
}

async function touchAccess(
  env: Env,
  hash: string,
  timestamp: number,
): Promise<void> {
  await env.blossom_metadata
    .prepare("INSERT OR REPLACE INTO accessed (blob, timestamp) VALUES (?, ?)")
    .bind(hash, timestamp)
    .run();
}

async function removeOwnerOrBlob(
  env: Env,
  hash: string,
  owner: string,
): Promise<void> {
  const db = env.blossom_metadata;
  await db.prepare("DELETE FROM owners WHERE blob = ? AND pubkey = ?").bind(
    hash,
    owner,
  ).run();
  const row = await d1One(
    db,
    "SELECT COUNT(*) AS c FROM owners WHERE blob = ?",
    [hash],
  );
  const count = Number(row?.c ?? 0);
  if (count === 0) {
    await db.prepare("DELETE FROM blobs WHERE sha256 = ?").bind(hash).run();
  }
}

async function syncFromUploadResponse(
  request: Request,
  response: Response,
  env: Env,
): Promise<void> {
  if (!response.ok) return;
  if (request.method !== "PUT") return;

  const path = new URL(request.url).pathname;
  if (path !== "/upload" && path !== "/mirror" && path !== "/media") return;

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) return;

  const parsed = await response.clone().json().catch(() => null) as
    | Record<string, unknown>
    | null;
  if (!parsed) return;

  const sha256 = typeof parsed.sha256 === "string"
    ? parsed.sha256.toLowerCase()
    : "";
  const size = Number(parsed.size ?? 0);
  const uploaded = Number(parsed.uploaded ?? Math.floor(Date.now() / 1000));
  const type = typeof parsed.type === "string" ? parsed.type : null;
  if (!HEX_64_RE.test(sha256) || !Number.isFinite(size) || size < 0) return;

  const owner = parsePubkeyFromAuth(request.headers.get("authorization")) ??
    "anonymous";
  await upsertDescriptor(
    env.blossom_metadata,
    { sha256, size, type, uploaded },
    owner,
  );
}

async function syncAccessFromBlobRead(
  request: Request,
  response: Response,
  env: Env,
): Promise<void> {
  if (!(request.method === "GET" || request.method === "HEAD")) return;
  if (response.status < 200 || response.status >= 400) return;
  const parsed = parseBlobPath(new URL(request.url).pathname);
  if (!parsed) return;
  await touchAccess(env, parsed.hash, Math.floor(Date.now() / 1000));
}

async function syncDelete(
  request: Request,
  response: Response,
  env: Env,
): Promise<void> {
  if (request.method !== "DELETE" || !response.ok) return;
  const parsed = parseBlobPath(new URL(request.url).pathname);
  if (!parsed) return;
  const owner = parsePubkeyFromAuth(request.headers.get("authorization")) ??
    "anonymous";
  await removeOwnerOrBlob(env, parsed.hash, owner);
}

export class BlossomAppContainer extends Container {
  defaultPort = 3000;
  sleepAfter = "10m";

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A branch preview keeps its SQLite and files on the container disk, so
    // it must not sleep (and lose them) after ten idle minutes.
    if (env.CONTAINER_SLEEP_AFTER) this.sleepAfter = env.CONTAINER_SLEEP_AFTER;

    const envVars: Record<string, string> = {
      CF_ACCOUNT_ID: env.CF_ACCOUNT_ID,
      R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
      R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
      R2_BUCKET: env.R2_BUCKET,
      BLOSSOM_PUBLIC_DOMAIN: env.BLOSSOM_PUBLIC_DOMAIN ?? "",
      BLOSSOM_ADMIN_PASSWORD: env.BLOSSOM_ADMIN_PASSWORD ?? "",
      D1_METADATA_ENABLED: "1",
    };

    // Metadata must live in a persistent remote libSQL database in Cloudflare
    // containers. Local SQLite inside the container is ephemeral across restarts.
    if (env.TURSO_DATABASE_URL) {
      envVars.TURSO_DATABASE_URL = env.TURSO_DATABASE_URL;
    }
    if (env.TURSO_AUTH_TOKEN) {
      envVars.TURSO_AUTH_TOKEN = env.TURSO_AUTH_TOKEN;
    }

    this.envVars = envVars;
  }
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    // Every /__meta path is answered here (gated in worker/meta-api.ts) and
    // never forwarded to the container.
    const metaResponse = await handleMetadataApi(request, env, DEPLOY_PROBE);
    if (metaResponse) return metaResponse;

    // Blob reads are served from R2 at the edge when the tombstone/metadata
    // lookup and the R2 object agree; anything else goes to the container.
    return await edgeOrForward(
      request,
      {
        r2: env.BLOSSOM_R2,
        turso: tursoConfigFromEnv(env),
        waitUntil: (promise) => ctx.waitUntil(promise),
        touchMirror: (hash, timestamp) => touchAccess(env, hash, timestamp),
      },
      () => forwardToContainer(request, env, ctx),
    );
  },
};

async function forwardToContainer(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const container = env.BLOSSOM_APP.getByName("primary");
  await container.start();
  const response = await container.fetch(request);

  ctx.waitUntil(
    syncFromUploadResponse(request, response, env).catch(() => {}),
  );
  ctx.waitUntil(
    syncAccessFromBlobRead(request, response, env).catch(() => {}),
  );
  ctx.waitUntil(syncDelete(request, response, env).catch(() => {}));

  return response;
}
