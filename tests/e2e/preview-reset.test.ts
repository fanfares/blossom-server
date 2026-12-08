/**
 * E2E coverage for POST /storage/reset, the test-deployment reset: it exists
 * only with paidStorage.previewReset, wipes only the signer's own storage,
 * keeps open first-purchase invoices, and refuses while money is in flight.
 */

import { assert, assertEquals } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { join } from "@std/path";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "nostr-tools/pure";
import type { Client } from "@libsql/client";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { countOwners, getBlob, insertBlob } from "../../src/db/blobs.ts";
import type { LightningQuoteProvider } from "../../src/payments/cashu.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";

const secretKey = generateSecretKey();
const pubkey = getPublicKey(secretKey);
const other = "a".repeat(64);
const NOW = Math.floor(Date.now() / 1000);

/** Every quote stays unpaid, so pending purchases stay pending. */
const unpaid: LightningQuoteProvider = {
  createQuote: () => Promise.reject(new Error("not used")),
  checkQuote: () =>
    Promise.resolve({ state: "pending", amountSats: 25, unit: "sat" }),
} as unknown as LightningQuoteProvider;

function storageAuth(): string {
  const event = finalizeEvent({
    kind: 24242,
    created_at: NOW,
    tags: [["t", "storage"], ["expiration", String(NOW + 600)]],
    content: "Authorize storage",
  }, secretKey);
  return `Nostr ${
    encodeBase64Url(new TextEncoder().encode(JSON.stringify(event)))
  }`;
}

async function addPurchase(
  db: Client,
  id: string,
  fields: {
    state: string;
    expires?: number;
    credited?: boolean;
    owner?: string;
  },
) {
  await db.execute({
    sql:
      `INSERT INTO storage_purchases (id, pubkey, units, quota_bytes, duration_seconds, amount_sats,
            invoice, provider_quote_id, state, invoice_expires, created_at, paid_at, credited_at)
          VALUES (?, ?, 5, 5000, 31536000, 25, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      fields.owner ?? pubkey,
      `lnbc-${id}`,
      `quote-${id}`,
      fields.state,
      fields.expires ?? NOW + 600,
      NOW - 100,
      fields.state === "paid" ? NOW - 50 : null,
      fields.credited ? NOW - 50 : null,
    ],
  });
  if (fields.credited) {
    await db.execute({
      sql:
        "INSERT INTO storage_grants (purchase_id, pubkey, quota_bytes, starts_at, expires_at) VALUES (?, ?, 5000, ?, ?)",
      args: [id, fields.owner ?? pubkey, NOW - 50, NOW + 31536000],
    });
  }
}

async function withApp(
  previewReset: boolean,
  run: (
    ctx: { app: Awaited<ReturnType<typeof buildApp>>; db: Client },
  ) => Promise<void>,
) {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_reset_" });
  const db = await initDb({ path: join(tmpDir, "test.db") });
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  const config = ConfigSchema.parse({
    publicDomain: "localhost",
    landing: { enabled: false },
    mirror: { enabled: false },
    paidStorage: {
      enabled: true,
      quotaBytesPerUnit: 1000,
      priceSats: 5,
      freeQuotaBytes: 100,
      previewReset,
    },
  });
  const app = await buildApp(db, storage, config, { paymentProvider: unpaid });
  try {
    await run({ app, db });
  } finally {
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
}

function reset(app: Awaited<ReturnType<typeof buildApp>>, signed = true) {
  return app.fetch(
    new Request("http://localhost/storage/reset", {
      method: "POST",
      headers: signed ? { Authorization: storageAuth() } : {},
    }),
  );
}

Deno.test("POST /storage/reset does not exist unless previewReset is on", async () => {
  await withApp(false, async ({ app }) => {
    const res = await reset(app);
    await res.body?.cancel();
    assert(res.status !== 200, `expected no reset route, got ${res.status}`);
    const plan =
      await (await app.fetch(new Request("http://localhost/storage/plan")))
        .json();
    assertEquals(plan.previewReset, undefined);
  });
});

Deno.test("the plan advertises the reset when it is on, and the reset needs a signature", async () => {
  await withApp(true, async ({ app }) => {
    const plan =
      await (await app.fetch(new Request("http://localhost/storage/plan")))
        .json();
    assertEquals(plan.previewReset, true);
    const res = await reset(app, false);
    await res.body?.cancel();
    assertEquals(res.status, 401);
  });
});

Deno.test("reset wipes only the signer's files, grants and settled purchases, and keeps open invoices", async () => {
  await withApp(true, async ({ app, db }) => {
    const mine = "1".repeat(64);
    const shared = "2".repeat(64);
    await insertBlob(db, {
      sha256: mine,
      size: 10,
      type: "text/plain",
      uploaded: NOW,
    }, pubkey);
    await insertBlob(db, {
      sha256: shared,
      size: 10,
      type: "text/plain",
      uploaded: NOW,
    }, pubkey);
    await insertBlob(db, {
      sha256: shared,
      size: 10,
      type: "text/plain",
      uploaded: NOW,
    }, other);
    await addPurchase(db, "credited", { state: "paid", credited: true });
    await addPurchase(db, "expired", { state: "pending", expires: NOW - 10 });
    await addPurchase(db, "open", { state: "pending" });
    await addPurchase(db, "others", {
      state: "paid",
      credited: true,
      owner: other,
    });
    await db.execute({
      sql:
        `INSERT INTO storage_treasury_transfers (purchase_id, destination, gross_amount_sats, state, created_at, updated_at)
            VALUES ('credited', 'test@example.com', 25, 'paid', ?, ?)`,
      args: [NOW, NOW],
    });

    const res = await reset(app);
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(body.deletedFiles, 2);
    assertEquals(body.deletedPurchases, 2);
    assertEquals(body.keptPurchaseIds, ["open"]);

    assertEquals(await getBlob(db, mine), null);
    assert(await getBlob(db, shared), "a blob another key owns stays");
    assertEquals(await countOwners(db, shared), 1);
    const left = await db.execute(
      "SELECT id FROM storage_purchases ORDER BY id",
    );
    assertEquals(left.rows.map((r) => r.id), ["open", "others"]);
    const grants = await db.execute("SELECT pubkey FROM storage_grants");
    assertEquals(grants.rows.map((r) => r.pubkey), [other]);

    const account = await app.fetch(
      new Request("http://localhost/storage/account", {
        headers: { Authorization: storageAuth() },
      }),
    );
    const quota = (await account.json()).quota;
    assertEquals(quota.quotaBytes, 100);
    assertEquals(quota.usedBytes, 0);
  });
});

Deno.test("reset refuses while a payment has not reached the treasury yet", async () => {
  await withApp(true, async ({ app, db }) => {
    await addPurchase(db, "credited", { state: "paid", credited: true });
    await db.execute({
      sql:
        `INSERT INTO storage_treasury_transfers (purchase_id, destination, gross_amount_sats, state, created_at, updated_at)
            VALUES ('credited', 'test@example.com', 25, 'pending', ?, ?)`,
      args: [NOW, NOW],
    });
    const res = await reset(app);
    assertEquals(res.status, 409);
    assert((res.headers.get("X-Reason") ?? "").includes("still being settled"));
    await res.body?.cancel();
    const left = await db.execute("SELECT count(*) AS n FROM storage_grants");
    assertEquals(left.rows[0].n, 1);
  });
});

Deno.test("reset refuses while an open upgrade invoice depends on the package", async () => {
  await withApp(true, async ({ app, db }) => {
    await addPurchase(db, "credited", { state: "paid", credited: true });
    await db.execute({
      sql:
        `INSERT INTO storage_treasury_transfers (purchase_id, destination, gross_amount_sats, state, created_at, updated_at)
            VALUES ('credited', 'test@example.com', 25, 'paid', ?, ?)`,
      args: [NOW, NOW],
    });
    await addPurchase(db, "upgrade", { state: "pending" });
    const cols = await db.execute(
      "PRAGMA table_info(storage_purchase_upgrades)",
    );
    const names = cols.rows.map((r) => String(r.name));
    const values = names.map((
      n,
    ) => (n === "purchase_id"
      ? "'upgrade'"
      : n.includes("units")
      ? "10"
      : "0")
    );
    await db.execute(
      `INSERT INTO storage_purchase_upgrades (${names.join(",")}) VALUES (${
        values.join(",")
      })`,
    );
    const res = await reset(app);
    assertEquals(res.status, 409);
    await res.body?.cancel();
  });
});
