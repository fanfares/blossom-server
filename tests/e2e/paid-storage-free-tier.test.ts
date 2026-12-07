/**
 * E2E coverage for the free storage tier, the BUD-07 pay-and-retry flow, and
 * payment challenges for users already over quota.
 *
 * Real Hono routes, BUD-11 signatures, libSQL, LocalStorage, and upload
 * workers; only the external Cashu mint is replaced by a deterministic fake.
 */

import { assertEquals } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "nostr-tools/pure";
import type { NostrEvent } from "nostr-tools";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { insertBlob } from "../../src/db/blobs.ts";
import type {
  LightningQuoteProvider,
  LightningQuoteState,
} from "../../src/payments/cashu.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import { initPool } from "../../src/workers/pool.ts";

// One key for every test: the upload allowlist enforcer is cached per process.
const secretKey = generateSecretKey();

class FakePayments implements LightningQuoteProvider {
  state: LightningQuoteState = "pending";
  createCalls = 0;
  amounts = new Map<string, number>();

  createQuote(amountSats: number) {
    this.createCalls++;
    const providerQuoteId = `free-tier-quote-${this.createCalls}`;
    this.amounts.set(providerQuoteId, amountSats);
    return Promise.resolve({
      providerQuoteId,
      invoice: `lnbc-${amountSats}-${this.createCalls}`,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      amountSats,
      unit: "sat",
    });
  }

  /** Quotes marked paid individually; `state` applies to all others. */
  paidQuotes = new Set<string>();

  checkQuote(providerQuoteId: string) {
    return Promise.resolve({
      state: this.paidQuotes.has(providerQuoteId) ? "paid" : this.state,
      amountSats: this.amounts.get(providerQuoteId) ?? 0,
      unit: "sat",
    });
  }
}

/** sha256("hello") */
const HELLO =
  "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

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

async function withApp(
  paidStorage: Record<string, unknown>,
  run: (ctx: {
    app: Awaited<ReturnType<typeof buildApp>>;
    db: Awaited<ReturnType<typeof initDb>>;
    payments: FakePayments;
    secretKey: Uint8Array;
  }) => Promise<void>,
) {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_free_tier_" });
  const dbConfig = { path: join(tmpDir, "test.db") };
  const db = await initDb(dbConfig);
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  const pool = initPool(1, 4, 500, db, dbConfig);
  const payments = new FakePayments();
  const config = ConfigSchema.parse({
    publicDomain: "localhost",
    landing: { enabled: false },
    mirror: { enabled: false },
    storage: { rules: [{ type: "*", expiration: "1 year" }] },
    upload: { enabled: true, requireAuth: true },
    uploadAllowlist: {
      enabled: true,
      extraPubkeys: [getPublicKey(secretKey)],
    },
    paidStorage: {
      enabled: true,
      quotaBytesPerUnit: 1000,
      durationDays: 365,
      priceSats: 25,
      ...paidStorage,
    },
  });
  const app = await buildApp(db, storage, config, {
    paymentProvider: payments,
  });
  try {
    await run({ app, db, payments, secretKey });
  } finally {
    pool.shutdown();
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
}

async function put(
  app: Awaited<ReturnType<typeof buildApp>>,
  secretKey: Uint8Array,
  text: string,
): Promise<Response> {
  const body = new TextEncoder().encode(text);
  const hash = await sha256Hex(body);
  return await app.fetch(
    new Request("http://localhost/upload", {
      method: "PUT",
      headers: {
        Authorization: authorization(secretKey, "upload", hash),
        "Content-Length": String(body.byteLength),
        "Content-Type": "text/plain",
        "X-SHA-256": hash,
      },
      body,
    }),
  );
}

Deno.test({
  name:
    "free tier lets a new uploader store files without paying, then paywalls",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withApp(
      { freeQuotaBytes: 12 },
      async ({ app, payments, secretKey }) => {
        const plan = await (await app.fetch(
          new Request("http://localhost/storage/plan"),
        )).json();
        assertEquals(plan.freeQuotaBytes, 12);

        const first = await put(app, secretKey, "hello");
        assertEquals(first.status, 201);
        assertEquals(payments.createCalls, 0);

        const account = await (await app.fetch(
          new Request("http://localhost/storage/account", {
            headers: { Authorization: authorization(secretKey, "storage") },
          }),
        )).json();
        assertEquals(account.quota.quotaBytes, 12);
        assertEquals(account.quota.freeBytes, 12);
        assertEquals(account.quota.paidBytes, 0);
        assertEquals(account.quota.usedBytes, 5);
        assertEquals(account.quota.availableBytes, 7);
        assertEquals(account.quota.expiresAt, null);
        assertEquals(account.grants.length, 0);

        // 8 more bytes exceeds the remaining 7 free bytes.
        const over = await put(app, secretKey, "12345678");
        assertEquals(over.status, 402);
        assertEquals(over.headers.get("X-Lightning"), "lnbc-25-1");
      },
    );
  },
});

Deno.test({
  name: "BUD-07: retrying the same upload after paying the invoice succeeds",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withApp({}, async ({ app, payments, secretKey }) => {
      const challenged = await put(app, secretKey, "hello");
      assertEquals(challenged.status, 402);
      assertEquals(challenged.headers.get("X-Lightning"), "lnbc-25-1");

      // The client pays the BOLT11 invoice and retries; it never calls the
      // Fanfares-specific purchase endpoint.
      payments.state = "paid";
      const retried = await put(app, secretKey, "hello");
      assertEquals(retried.status, 201);
      assertEquals(payments.createCalls, 1);
    });
  },
});

Deno.test({
  name: "an over-quota user is charged for the full gap, not just the new file",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withApp({}, async ({ app, db, payments, secretKey }) => {
      // 3000 bytes stored before paid storage existed, with no grant.
      await insertBlob(db, {
        sha256: "a".repeat(64),
        size: 3000,
        type: "text/plain",
        uploaded: Math.floor(Date.now() / 1000),
      }, getPublicKey(secretKey));

      const challenged = await put(app, secretKey, "hello");
      assertEquals(challenged.status, 402);
      // 3005 bytes needed at 1000 bytes/unit: 4 units, not 1.
      assertEquals(challenged.headers.get("X-Lightning"), "lnbc-100-1");

      payments.state = "paid";
      const retried = await put(app, secretKey, "hello");
      assertEquals(retried.status, 201);
    });
  },
});

Deno.test({
  name: "a paid-but-still-short invoice is never re-sent as the challenge",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withApp({}, async ({ app, db, payments, secretKey }) => {
      const challenged = await put(app, secretKey, "hello");
      assertEquals(challenged.headers.get("X-Lightning"), "lnbc-25-1");

      // Before the buyer retries, more data lands on the account, so the
      // paid unit is no longer enough for this upload.
      await insertBlob(db, {
        sha256: "b".repeat(64),
        size: 1500,
        type: "text/plain",
        uploaded: Math.floor(Date.now() / 1000),
      }, getPublicKey(secretKey));
      payments.paidQuotes.add("free-tier-quote-1");
      const preflight = await app.fetch(
        new Request("http://localhost/upload", {
          method: "HEAD",
          headers: {
            Authorization: authorization(secretKey, "upload", HELLO),
            "X-Content-Length": "5",
            "X-Content-Type": "text/plain",
          },
        }),
      );
      assertEquals(preflight.status, 402);
      // A fresh invoice for the remaining 505 bytes (1 unit), not the paid one.
      assertEquals(preflight.headers.get("X-Lightning"), "lnbc-25-2");
    });
  },
});
