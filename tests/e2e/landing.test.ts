/**
 * @module landing.no-public-index
 * @covers
 *   - The public landing page renders (overview and upload tabs) and shows totals
 *   - No landing URL (overview, old ?tab=files / ?tab=publishers links, searches) shows a blob hash or uploader pubkey
 *   - In Worker metadata mode the landing page fetches only GET /__meta/stats and never sends an Authorization header
 *   - GET /list/:pubkey answers 404 when list.enabled is false (the deployed setting)
 * @dependencies buildApp with a real LibSQL DB, LocalStorage and upload worker pool
 * @type e2e | deno
 */

import type { Hono } from "@hono/hono";
import { assert, assertEquals } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "nostr-tools/pure";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import type { BlossomVariables } from "../../src/middleware/auth.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import { initPool } from "../../src/workers/pool.ts";

const sk = generateSecretKey();
const pk = getPublicKey(sk);
const HEX_64_ANYWHERE = /[a-f0-9]{64}/;

let app: Hono<{ Variables: BlossomVariables }>;
let db: Awaited<ReturnType<typeof initDb>>;
let storage: LocalStorage;
let hash = "";
let cleanup: () => Promise<void>;

const testOpts = { sanitizeOps: false, sanitizeResources: false } as const;

const LANDING_URLS = () => [
  "/",
  "/?tab=overview",
  "/?tab=upload",
  "/?tab=files",
  "/?tab=publishers",
  `/?tab=files&q=${hash}`,
  `/?tab=publishers&q=${pk}`,
  `/?tab=files&q=${hash.slice(0, 8)}&page=1`,
  "/?tab=publishers&page=2",
];

Deno.test({
  name: "landing e2e setup: upload a blob so the index is not empty",
  async fn() {
    const tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_landing_" });
    const dbConfig = { path: join(tmpDir, "test.db") };
    db = await initDb(dbConfig);
    storage = new LocalStorage(join(tmpDir, "blobs"));
    await storage.setup();
    const pool = initPool(1, 4, 500, db, dbConfig);

    const config = ConfigSchema.parse({
      publicDomain: "localhost",
      upload: { requireAuth: true, enabled: true },
      landing: { enabled: true },
      list: { enabled: false, requireAuth: false },
    });
    app = await buildApp(db, storage, config);

    const body = new TextEncoder().encode("landing e2e test blob");
    hash = encodeHex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", body)),
    );
    const now = Math.floor(Date.now() / 1000);
    const auth = finalizeEvent({
      kind: 24242,
      created_at: now,
      tags: [["t", "upload"], ["expiration", String(now + 600)], ["x", hash]],
      content: "Upload blob",
    }, sk);
    const res = await app.fetch(
      new Request("http://localhost/upload", {
        method: "PUT",
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "text/plain",
          Authorization: `Nostr ${
            encodeBase64Url(new TextEncoder().encode(JSON.stringify(auth)))
          }`,
        },
        body,
      }),
    );
    assertEquals(res.status, 201, "Setup: upload should succeed");
    await res.body?.cancel();

    cleanup = async () => {
      pool.shutdown();
      db.close();
      await Deno.remove(tmpDir, { recursive: true });
    };
  },
  ...testOpts,
});

Deno.test({
  name: "Landing page renders and shows no blob hash or pubkey on any tab",
  async fn() {
    for (const path of LANDING_URLS()) {
      const res = await app.fetch(new Request(`http://localhost${path}`));
      assertEquals(res.status, 200, path);
      const html = await res.text();
      assert(html.includes("<h1"), `${path} did not render the page`);
      if (path === "/?tab=upload") {
        assert(html.includes('id="upload-root"'), "upload form missing");
      }
      assert(!html.includes(hash), `${path} shows the blob hash`);
      assert(!html.includes(pk), `${path} shows the uploader pubkey`);
      assert(!HEX_64_ANYWHERE.test(html), `${path} shows a 64-hex string`);
      assert(!html.includes("?tab=files"), `${path} links the Files tab`);
      assert(
        !html.includes("?tab=publishers"),
        `${path} links the Publishers tab`,
      );
    }
  },
  ...testOpts,
});

Deno.test({
  name: "Landing overview still shows the totals",
  async fn() {
    const res = await app.fetch(new Request("http://localhost/"));
    const html = await res.text();
    assert(html.includes("Server Stats"));
  },
  ...testOpts,
});

Deno.test({
  name: "GET /list/:pubkey answers 404 when listing is disabled",
  async fn() {
    for (const auth of [undefined, "Nostr e30"]) {
      const headers = new Headers();
      if (auth) headers.set("Authorization", auth);
      const res = await app.fetch(
        new Request(`http://localhost/list/${pk}`, { headers }),
      );
      assertEquals(res.status, 404);
      const text = await res.text();
      assert(!text.includes(hash));
    }
  },
  ...testOpts,
});

Deno.test({
  name:
    "Worker metadata mode: the landing page fetches only /__meta/stats and sends no credentials",
  async fn() {
    const envNames = [
      "D1_METADATA_ENABLED",
      "BLOSSOM_ADMIN_PASSWORD",
      "BLOSSOM_META_ADMIN_TOKEN",
    ];
    const previousEnv = new Map(envNames.map((n) => [n, Deno.env.get(n)]));
    Deno.env.set("D1_METADATA_ENABLED", "1");
    // Present in the container env: must never be forwarded by the page.
    Deno.env.set("BLOSSOM_ADMIN_PASSWORD", "container-admin-password");
    Deno.env.set("BLOSSOM_META_ADMIN_TOKEN", "container-meta-token");

    const seen: Array<{ url: string; auth: string | null }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      seen.push({
        url: url.pathname,
        auth: request.headers.get("authorization"),
      });
      if (url.pathname === "/__meta/stats") {
        return Promise.resolve(
          Response.json({ blobCount: 7, totalSize: 700, dailyUploads: 1 }),
        );
      }
      return Promise.resolve(
        Response.json({ items: [{ sha256: hash, owners: [pk] }] }),
      );
    };

    // Reuses the setup's database: closing a second libSQL client while the
    // app's background tasks still hold it crashes the test process.
    try {
      const metaApp = await buildApp(
        db,
        storage,
        ConfigSchema.parse({
          publicDomain: "localhost",
          landing: { enabled: true },
        }),
      );
      for (const path of LANDING_URLS()) {
        const res = await metaApp.fetch(new Request(`http://localhost${path}`));
        assertEquals(res.status, 200, path);
        const html = await res.text();
        assert(!HEX_64_ANYWHERE.test(html), `${path} shows a 64-hex string`);
      }
      assert(seen.length > 0, "the landing page should read the totals");
      for (const call of seen) {
        assertEquals(call.url, "/__meta/stats");
        assertEquals(call.auth, null);
      }
    } finally {
      globalThis.fetch = realFetch;
      for (const [name, value] of previousEnv) {
        if (value === undefined) Deno.env.delete(name);
        else Deno.env.set(name, value);
      }
    }
  },
  ...testOpts,
});

Deno.test({
  name: "landing e2e teardown",
  async fn() {
    await cleanup();
  },
  ...testOpts,
});
