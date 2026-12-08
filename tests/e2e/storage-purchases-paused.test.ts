/**
 * E2E coverage for "free tier on, sales paused" (owner ruling 2026-12-08),
 * the config the production and staging servers run.
 *
 * Real Hono routes, BUD-11 signatures, libSQL, LocalStorage and upload
 * workers; only the Cashu mint is a fake that counts every call, and the
 * upload allowlist reads an injected list instead of relays.
 *
 * Pinned here:
 *   - /storage/plan and /storage/account say purchasesEnabled false
 *   - new, extension and upgrade purchases and both previews answer 403
 *     "Storage purchases are paused" with zero mint calls and no lock or
 *     rate-limit row
 *   - an upload under the free quota is 201; over it, PUT and the BUD-06
 *     HEAD preflight answer 413 with an X-Reason and never an X-Lightning
 *   - a key outside the allowlist is refused (403) on upload and preflight,
 *     and /storage/account reports canUpload false for it
 *   - with paid storage off entirely, purchases are refused with no mint call
 *   - a taken-down hash cannot be uploaded again and is not served
 *   - a legacy object with no metadata row is hidden by a block alone, and
 *     its bytes are queued for deletion when the extension is given
 *   - an upload that races a block cannot clear the block's tombstone
 */

import { assert, assertEquals } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "nostr-tools/pure";
import type { NostrEvent } from "nostr-tools";
import { setUploadAllowlistFetcherForTests } from "../../src/auth/upload-allowlist.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import type { LightningQuoteProvider } from "../../src/payments/cashu.ts";
import { buildApp } from "../../src/server.ts";
import { blockBlob } from "../../src/storage/deletion.ts";
import { insertBlob } from "../../src/db/blobs.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import { initPool } from "../../src/workers/pool.ts";

const member = generateSecretKey();
const stranger = generateSecretKey();

/** A mint that records every call; any quote at all fails the test. */
class CountingMint implements LightningQuoteProvider {
  createCalls = 0;
  checkCalls = 0;

  createQuote(amountSats: number) {
    this.createCalls++;
    return Promise.resolve({
      providerQuoteId: `paused-${this.createCalls}`,
      invoice: `lnbc-${amountSats}`,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      amountSats,
      unit: "sat",
    });
  }

  checkQuote() {
    this.checkCalls++;
    return Promise.resolve({
      state: "pending" as const,
      amountSats: 0,
      unit: "sat",
    });
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return encodeHex(
    await crypto.subtle.digest("SHA-256", bytes as BufferSource),
  );
}

function authorization(
  secretKey: Uint8Array,
  verb: "upload" | "storage",
  hash?: string,
): string {
  const now = Math.floor(Date.now() / 1000);
  const tags = [["t", verb], ["expiration", String(now + 600)]];
  if (hash) tags.push(["x", hash]);
  const event: NostrEvent = finalizeEvent(
    { kind: 24242, created_at: now, tags, content: `Authorize ${verb}` },
    secretKey,
  );
  return `Nostr ${
    encodeBase64Url(new TextEncoder().encode(JSON.stringify(event)))
  }`;
}

type App = Awaited<ReturnType<typeof buildApp>>;
type Db = Awaited<ReturnType<typeof initDb>>;

async function withApp(
  paidStorage: Record<string, unknown>,
  run: (
    ctx: { app: App; db: Db; mint: CountingMint; storage: LocalStorage },
  ) => Promise<void>,
) {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_paused_" });
  const dbConfig = { path: join(tmpDir, "test.db") };
  const db = await initDb(dbConfig);
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  const pool = initPool(1, 4, 500, db, dbConfig);
  const mint = new CountingMint();
  const config = ConfigSchema.parse({
    publicDomain: "localhost",
    landing: { enabled: false },
    mirror: { enabled: false },
    storage: { rules: [{ type: "*", expiration: "100 years" }] },
    upload: { enabled: true, requireAuth: true },
    uploadAllowlist: {
      enabled: true,
      listPubkey: "f".repeat(64),
      relays: ["wss://relay.invalid"],
    },
    paidStorage: {
      enabled: true,
      purchasesEnabled: false,
      packageUnits: [5, 10],
      quotaBytesPerUnit: 1000,
      priceSats: 20,
      ...paidStorage,
    },
  });
  // The curator follows `member` only.
  setUploadAllowlistFetcherForTests(
    config,
    () => Promise.resolve(new Set([getPublicKey(member)])),
  );
  const app = await buildApp(db, storage, config, { paymentProvider: mint });
  try {
    await run({ app, db, mint, storage });
  } finally {
    setUploadAllowlistFetcherForTests(config);
    pool.shutdown();
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
}

async function put(app: App, key: Uint8Array, text: string) {
  const body = new TextEncoder().encode(text);
  const hash = await sha256Hex(body);
  return await app.fetch(
    new Request("http://localhost/upload", {
      method: "PUT",
      headers: {
        Authorization: authorization(key, "upload", hash),
        "Content-Length": String(body.byteLength),
        "Content-Type": "text/plain",
        "X-SHA-256": hash,
      },
      body,
    }),
  );
}

async function preflight(app: App, key: Uint8Array, size: number) {
  return await app.fetch(
    new Request("http://localhost/upload", {
      method: "HEAD",
      headers: {
        Authorization: authorization(key, "upload"),
        "X-Content-Length": String(size),
        "X-Content-Type": "text/plain",
      },
    }),
  );
}

async function storage(
  app: App,
  path: string,
  init: { method?: string; body?: unknown; key?: Uint8Array } = {},
) {
  return await app.fetch(
    new Request(`http://localhost${path}`, {
      method: init.method ?? "GET",
      headers: {
        Authorization: authorization(init.key ?? member, "storage"),
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
    }),
  );
}

async function countRows(db: Db, table: string): Promise<number> {
  const rs = await db.execute(`SELECT COUNT(*) FROM ${table}`);
  return Number(rs.rows[0][0]);
}

const e2e = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  ...e2e,
  name: "paused sales: plan and account say purchasesEnabled false",
  async fn() {
    await withApp({ freeQuotaBytes: 12 }, async ({ app, mint }) => {
      const plan = await (await app.fetch(
        new Request("http://localhost/storage/plan"),
      )).json();
      assertEquals(plan.enabled, true);
      assertEquals(plan.purchasesEnabled, false);
      assertEquals(plan.freeQuotaBytes, 12);

      const account = await (await storage(app, "/storage/account")).json();
      assertEquals(account.enabled, true);
      assertEquals(account.purchasesEnabled, false);
      assertEquals(account.plan.purchasesEnabled, false);
      assertEquals(account.canUpload, true);

      const outsider = await (await storage(app, "/storage/account", {
        key: stranger,
      })).json();
      assertEquals(outsider.canUpload, false);
      assertEquals(mint.createCalls, 0);
    });
  },
});

Deno.test({
  ...e2e,
  name:
    "paused sales: every purchase and preview is refused before any quote, lock or rate-limit row",
  async fn() {
    await withApp({ freeQuotaBytes: 12 }, async ({ app, db, mint }) => {
      const requests: Array<[string, unknown]> = [
        ["/storage/purchases", { purchaseType: "new", storageUnits: 5 }],
        ["/storage/purchases", { purchaseType: "extension", durationYears: 1 }],
        ["/storage/purchases", { purchaseType: "upgrade", targetUnits: 10 }],
        ["/storage/purchases/preview", {
          purchaseType: "new",
          storageUnits: 5,
        }],
        ["/storage/purchases/preview", {
          purchaseType: "upgrade",
          targetUnits: 10,
        }],
      ];
      for (const key of [member, stranger]) {
        for (const [path, body] of requests) {
          const res = await storage(app, path, { method: "POST", body, key });
          assertEquals(res.status, 403, `${path} ${JSON.stringify(body)}`);
          assertEquals(
            res.headers.get("X-Reason"),
            "Storage purchases are paused",
          );
        }
      }
      assertEquals(mint.createCalls, 0);
      assertEquals(mint.checkCalls, 0);
      assertEquals(await countRows(db, "storage_purchases"), 0);
      assertEquals(await countRows(db, "payment_rate_limits"), 0);
      assertEquals(await countRows(db, "payment_operation_locks"), 0);
    });
  },
});

Deno.test({
  ...e2e,
  name:
    "paused sales: uploads fit the free quota, then PUT and HEAD answer 413 with no invoice",
  async fn() {
    await withApp({ freeQuotaBytes: 12 }, async ({ app, mint }) => {
      assertEquals((await put(app, member, "hello")).status, 201); // 5 of 12

      const tooBig = await put(app, member, "12345678"); // 8 > 7 left
      assertEquals(tooBig.status, 413);
      assertEquals(tooBig.headers.get("X-Lightning"), null);
      assertEquals(
        tooBig.headers.get("X-Reason"),
        "This file does not fit in what is left of your free 12 bytes on this server",
      );

      assertEquals((await put(app, member, "1234567")).status, 201); // 12 of 12

      const full = await put(app, member, "x");
      assertEquals(full.status, 413);
      assertEquals(full.headers.get("X-Lightning"), null);
      assertEquals(full.headers.get("X-Storage-Payment-Id"), null);
      assertEquals(
        full.headers.get("X-Reason"),
        "Your free 12 bytes on this server is full",
      );

      const head = await preflight(app, member, 100);
      assertEquals(head.status, 413);
      assertEquals(head.headers.get("X-Lightning"), null);
      assertEquals(
        head.headers.get("X-Reason"),
        "Your free 12 bytes on this server is full",
      );

      // Re-uploading a file the key already owns costs nothing and still works.
      assertEquals((await put(app, member, "hello")).status, 200);

      assertEquals(mint.createCalls, 0);
      const account = await (await storage(app, "/storage/account")).json();
      assertEquals(account.quota.usedBytes, 12);
    });
  },
});

Deno.test({
  ...e2e,
  name: "paused sales: the HEAD preflight under quota is 200",
  async fn() {
    await withApp({ freeQuotaBytes: 12 }, async ({ app, mint }) => {
      const head = await preflight(app, member, 12);
      assertEquals(head.status, 200);
      assertEquals(mint.createCalls, 0);
    });
  },
});

Deno.test({
  ...e2e,
  name: "allowlist: a key the curator does not follow cannot upload",
  async fn() {
    await withApp({ freeQuotaBytes: 1_000_000 }, async ({ app, mint }) => {
      const res = await put(app, stranger, "hello");
      assertEquals(res.status, 403);
      assertEquals(
        res.headers.get("X-Reason"),
        "This pubkey is not authorized to upload to this server",
      );
      assertEquals((await preflight(app, stranger, 5)).status, 403);
      assertEquals((await put(app, member, "hello")).status, 201);
      assertEquals(mint.createCalls, 0);
    });
  },
});

Deno.test({
  ...e2e,
  name: "paid storage off: purchases are refused with no mint call",
  async fn() {
    await withApp(
      { enabled: false, purchasesEnabled: true, freeQuotaBytes: 12 },
      async ({ app, mint }) => {
        for (
          const body of [
            { purchaseType: "new", storageUnits: 5 },
            { purchaseType: "extension", durationYears: 1 },
            { purchaseType: "upgrade", targetUnits: 10 },
          ]
        ) {
          const res = await storage(app, "/storage/purchases", {
            method: "POST",
            body,
          });
          assertEquals(res.status, 403);
          assertEquals(res.headers.get("X-Reason"), "Paid storage is disabled");
        }
        const preview = await storage(app, "/storage/purchases/preview", {
          method: "POST",
          body: { purchaseType: "upgrade", targetUnits: 10 },
        });
        assertEquals(preview.status, 403);
        assertEquals(mint.createCalls, 0);
      },
    );
  },
});

Deno.test({
  ...e2e,
  name: "takedown: a blocked hash cannot be uploaded again and is not served",
  async fn() {
    await withApp({ freeQuotaBytes: 1_000_000 }, async ({ app, db }) => {
      const body = new TextEncoder().encode("taken down");
      const hash = await sha256Hex(body);
      assertEquals((await put(app, member, "taken down")).status, 201);
      assertEquals(
        (await app.fetch(new Request(`http://localhost/${hash}`))).status,
        200,
      );

      assert(await blockBlob(db, hash, "test"));
      assertEquals(
        (await app.fetch(new Request(`http://localhost/${hash}`))).status,
        404,
      );

      const again = await put(app, member, "taken down");
      assertEquals(again.status, 403);
      assertEquals(
        again.headers.get("X-Reason"),
        "This file was removed from this server and cannot be uploaded again",
      );

      // Without X-SHA-256 the hash is only known after hashing: still refused.
      const unannounced = await app.fetch(
        new Request("http://localhost/upload", {
          method: "PUT",
          headers: {
            Authorization: authorization(member, "upload", hash),
            "Content-Length": String(body.byteLength),
            "Content-Type": "text/plain",
          },
          body,
        }),
      );
      assertEquals(unannounced.status, 403);

      const head = await app.fetch(
        new Request("http://localhost/upload", {
          method: "HEAD",
          headers: {
            Authorization: authorization(member, "upload"),
            "X-Content-Length": String(body.byteLength),
            "X-Content-Type": "text/plain",
            "X-SHA-256": hash,
          },
        }),
      );
      assertEquals(head.status, 403);
      assertEquals(
        (await app.fetch(new Request(`http://localhost/${hash}`))).status,
        404,
      );
    });
  },
});

Deno.test({
  ...e2e,
  name:
    "takedown: a legacy object with no metadata row is hidden, and its bytes queued for deletion",
  async fn() {
    await withApp({}, async ({ app, db, storage }) => {
      const body = new TextEncoder().encode("legacy bytes");
      const hash = await sha256Hex(body);
      const src = await Deno.makeTempFile();
      await Deno.writeFile(src, body);
      await storage.commitFile(src, hash, "txt");
      const url = `http://localhost/${hash}.txt`;
      // Served from storage alone: there is no blobs row.
      assertEquals((await app.fetch(new Request(url))).status, 200);
      assertEquals(await countRows(db, "blobs"), 0);

      // The block alone hides it (no tombstone exists yet).
      assertEquals(await blockBlob(db, hash, "test"), false);
      assertEquals(await countRows(db, "blob_deletions"), 0);
      assertEquals((await app.fetch(new Request(url))).status, 404);

      // With the extension, the prune loop gets a tombstone to delete.
      await blockBlob(db, hash, "test", "txt");
      const tomb = await db.execute({
        sql:
          "SELECT extension, cleanup_done FROM blob_deletions WHERE sha256 = ?",
        args: [hash],
      });
      assertEquals(tomb.rows.map((r) => [r[0], Number(r[1])]), [["txt", 0]]);
    });
  },
});

Deno.test({
  ...e2e,
  name: "takedown: an upload racing a block cannot clear its tombstone",
  async fn() {
    await withApp({}, async ({ db }) => {
      const hash = "e".repeat(64);
      await insertBlob(db, {
        sha256: hash,
        size: 3,
        type: "text/plain",
        uploaded: 1,
      }, getPublicKey(member));
      assert(await blockBlob(db, hash, "test"));
      // The container's insert lands after the block (CLI race).
      await insertBlob(db, {
        sha256: hash,
        size: 3,
        type: "text/plain",
        uploaded: 2,
      }, getPublicKey(member));
      assertEquals(await countRows(db, "blob_deletions"), 1);
    });
  },
});
