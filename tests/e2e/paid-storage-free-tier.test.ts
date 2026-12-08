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
  /** When set, quotes come back NUT-20 locked from this mint. */
  lockedAt: string | null = null;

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
      ...(this.lockedAt ? { mintUrl: this.lockedAt, locked: true } : {}),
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

function storageRequest(
  path: string,
  body?: Record<string, unknown>,
): Request {
  return new Request(`http://localhost${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: authorization(secretKey, "storage"),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

const PACKAGES = { packageUnits: [5, 10, 20], maxUnitsPerPurchase: 100 };

Deno.test({
  name: "packages: buy one, refuse a second, upgrade prorated, extend",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withApp(PACKAGES, async ({ app, payments }) => {
      const plan = await (await app.fetch(
        new Request("http://localhost/storage/plan"),
      )).json();
      assertEquals(
        plan.packages.map((p: { units: number }) => p.units),
        [5, 10, 20],
      );
      assertEquals(plan.packages[0].priceSatsPerYear, 125);

      // Only offered sizes can be bought.
      const odd = await app.fetch(
        storageRequest("/storage/purchases", {
          storageUnits: 7,
          durationYears: 1,
        }),
      );
      assertEquals(odd.status, 400);

      const bought = await (await app.fetch(
        storageRequest("/storage/purchases", {
          storageUnits: 5,
          durationYears: 1,
        }),
      )).json();
      assertEquals(bought.amountSats, 125);
      payments.paidQuotes.add("free-tier-quote-1");
      await app.fetch(storageRequest(`/storage/purchases/${bought.id}`));

      const account = await (await app.fetch(
        storageRequest("/storage/account"),
      )).json();
      assertEquals(account.package.units, 5);
      assertEquals(account.package.aligned, true);

      // A second package would stack; the buyer must extend or upgrade.
      const second = await app.fetch(
        storageRequest("/storage/purchases", {
          storageUnits: 10,
          durationYears: 1,
        }),
      );
      assertEquals(second.status, 400);

      // Smaller or equal is not an upgrade.
      const sideways = await app.fetch(
        storageRequest("/storage/purchases/preview", {
          purchaseType: "upgrade",
          targetUnits: 5,
        }),
      );
      assertEquals(sideways.status, 400);

      // Upgrading 5 -> 10 with (almost) a full year left costs 5 more units
      // for that year: 125 sats.
      const preview = await (await app.fetch(
        storageRequest("/storage/purchases/preview", {
          purchaseType: "upgrade",
          targetUnits: 10,
        }),
      )).json();
      assertEquals(preview.currentUnits, 5);
      assertEquals(preview.amountSats, 125);
      assertEquals(preview.targetExpiresAt, account.package.expiresAt);

      const upgrade = await (await app.fetch(
        storageRequest("/storage/purchases", {
          purchaseType: "upgrade",
          targetUnits: 10,
        }),
      )).json();
      assertEquals(upgrade.purchaseType, "upgrade");
      assertEquals(upgrade.targetUnits, 10);
      assertEquals(upgrade.durationYears, 0);
      assertEquals(upgrade.amountSats, 125);

      // Retrying reuses the open upgrade invoice.
      const again = await (await app.fetch(
        storageRequest("/storage/purchases", {
          purchaseType: "upgrade",
          targetUnits: 10,
        }),
      )).json();
      assertEquals(again.id, upgrade.id);

      payments.paidQuotes.add("free-tier-quote-2");
      await app.fetch(storageRequest(`/storage/purchases/${upgrade.id}`));
      const upgraded = await (await app.fetch(
        storageRequest("/storage/account"),
      )).json();
      assertEquals(upgraded.package.units, 10);
      assertEquals(upgraded.package.expiresAt, account.package.expiresAt);
      assertEquals(upgraded.package.aligned, true);

      // Extending the 10 GB package by 2 years: 10 * 2 * 25 sats.
      const extension = await (await app.fetch(
        storageRequest("/storage/purchases", {
          purchaseType: "extension",
          durationYears: 2,
        }),
      )).json();
      assertEquals(extension.amountSats, 500);
      payments.paidQuotes.add("free-tier-quote-3");
      await app.fetch(storageRequest(`/storage/purchases/${extension.id}`));
      const extended = await (await app.fetch(
        storageRequest("/storage/account"),
      )).json();
      assertEquals(extended.package.units, 10);
      assertEquals(
        extended.package.expiresAt,
        account.package.expiresAt + 2 * 365 * 24 * 60 * 60,
      );
    });
  },
});

Deno.test({
  name:
    "packages: a too-big upload is offered the smallest package, then an upgrade",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withApp(PACKAGES, async ({ app, db, payments }) => {
      // Units are 1000 bytes here; 3000 bytes already stored, no package.
      await insertBlob(db, {
        sha256: "c".repeat(64),
        size: 3000,
        type: "text/plain",
        uploaded: Math.floor(Date.now() / 1000),
      }, getPublicKey(secretKey));
      const first = await put(app, secretKey, "hello");
      assertEquals(first.status, 402);
      // 3005 bytes needed: the 5-unit package (5 * 25 sats).
      assertEquals(first.headers.get("X-Lightning"), "lnbc-125-1");

      payments.paidQuotes.add("free-tier-quote-1");
      assertEquals((await put(app, secretKey, "hello")).status, 201);

      // Now 3005 of 5000 used; 2500 more bytes needs the 10-unit package.
      await insertBlob(db, {
        sha256: "d".repeat(64),
        size: 2500,
        type: "text/plain",
        uploaded: Math.floor(Date.now() / 1000),
      }, getPublicKey(secretKey));
      const second = await put(app, secretKey, "12345678");
      assertEquals(second.status, 402);
      assertEquals(
        second.headers.get("X-Reason"),
        "Storage payment required: upgrade to the 10 GB package",
      );
      assertEquals(second.headers.get("X-Lightning"), "lnbc-125-2");
    });
  },
});

Deno.test({
  name:
    "purchases share their mint quote for NUT-17 push only when it is locked",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withApp({}, async ({ app, payments }) => {
      const open = await (await app.fetch(
        storageRequest("/storage/purchases", {
          storageUnits: 1,
          durationYears: 1,
        }),
      )).json();
      assertEquals(open.payment, null);

      payments.lockedAt = "https://mint.minibits.cash/Bitcoin";
      const locked = await (await app.fetch(
        storageRequest("/storage/purchases", {
          storageUnits: 2,
          durationYears: 1,
        }),
      )).json();
      assertEquals(locked.payment, {
        mintUrl: "https://mint.minibits.cash/Bitcoin",
        quoteId: "free-tier-quote-2",
      });
      // The stored purchase keeps it on later reads too.
      const reread = await (await app.fetch(
        storageRequest(`/storage/purchases/${locked.id}`),
      )).json();
      assertEquals(reread.payment?.quoteId, "free-tier-quote-2");
    });
  },
});

Deno.test({
  name: "a refusal that will not clear by itself is 409, never 429",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withApp(PACKAGES, async ({ app, db, payments }) => {
      const bought = await (await app.fetch(
        storageRequest("/storage/purchases", {
          storageUnits: 5,
          durationYears: 1,
        }),
      )).json();
      payments.paidQuotes.add("free-tier-quote-1");
      await app.fetch(storageRequest(`/storage/purchases/${bought.id}`));
      // An hour left on the package, and an upload that needs an upgrade.
      await db.execute({
        sql: "UPDATE storage_grants SET expires_at = ?",
        args: [Math.floor(Date.now() / 1000) + 3600],
      });
      await insertBlob(db, {
        sha256: "e".repeat(64),
        size: 5000,
        type: "text/plain",
        uploaded: Math.floor(Date.now() / 1000),
      }, getPublicKey(secretKey));
      const refused = await put(app, secretKey, "hello");
      assertEquals(refused.status, 409);
      assertEquals(
        refused.headers.get("X-Reason"),
        "Your package ends within a day; extend it first, then upgrade",
      );
    });
  },
});

Deno.test({
  name: "throttled checkouts and payment checks answer 429",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withApp({}, async ({ app, db }) => {
      const buy = (storageUnits: number) =>
        app.fetch(
          storageRequest("/storage/purchases", {
            storageUnits,
            durationYears: 1,
          }),
        );
      let purchaseId = "";
      for (let units = 1; units <= 10; units++) {
        purchaseId = (await (await buy(units)).json()).id;
      }
      const eleventh = await buy(11);
      assertEquals(eleventh.status, 429);
      await eleventh.body?.cancel();

      // Hold the clock so the one-minute window cannot roll over mid-test.
      const realNow = Date.now;
      const fixed = realNow();
      Date.now = () => fixed;
      try {
        await db.execute({
          sql: `INSERT OR REPLACE INTO payment_rate_limits
                  (resource, window_start, attempts) VALUES (?, ?, 60)`,
          args: [
            `verify:${getPublicKey(secretKey)}`,
            Math.floor(fixed / 60_000),
          ],
        });
        const check = await app.fetch(
          storageRequest(`/storage/purchases/${purchaseId}`),
        );
        assertEquals(check.status, 429);
        await check.body?.cancel();
      } finally {
        Date.now = realNow;
      }
    });
  },
});
