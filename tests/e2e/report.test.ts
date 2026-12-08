/**
 * E2E coverage for the BUD-09 report endpoint's bounds. Any key can call it
 * and each report is a durable database row, so one request must stay small.
 *
 * Pinned here: a signed report is stored (200); more than 20 x tags is 400;
 * a body over 64 KB is refused before parsing (413, or 400 when no length is
 * declared); content is cut to 2000 characters.
 */

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";

const reporter = generateSecretKey();

function report(hashes: string[], content = "") {
  return finalizeEvent({
    kind: 1984,
    created_at: Math.floor(Date.now() / 1000),
    tags: hashes.map((h) => ["x", h, "illegal"]),
    content,
  }, reporter);
}

async function withApp(
  run: (
    app: Awaited<ReturnType<typeof buildApp>>,
    db: Awaited<ReturnType<typeof initDb>>,
  ) => Promise<void>,
) {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_report_" });
  const db = await initDb({ path: join(tmpDir, "test.db") });
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  const config = ConfigSchema.parse({
    landing: { enabled: false },
    report: { enabled: true },
  });
  try {
    await run(await buildApp(db, storage, config), db);
  } finally {
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
}

function put(
  app: Awaited<ReturnType<typeof buildApp>>,
  body: string,
  declareLength = true,
) {
  const bytes = new TextEncoder().encode(body);
  return app.fetch(
    new Request("http://localhost/report", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        ...(declareLength ? { "Content-Length": String(bytes.length) } : {}),
      },
      body: bytes,
    }),
  );
}

Deno.test({
  name: "report endpoint stores a signed report and bounds every request",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withApp(async (app, db) => {
      const ok = await put(
        app,
        JSON.stringify(report(["a".repeat(64)], "x".repeat(5000))),
      );
      assertEquals(ok.status, 200);
      const stored = await db.execute("SELECT content FROM reports");
      assertEquals(stored.rows.length, 1);
      assertEquals(String(stored.rows[0][0]).length, 2000);

      const many = Array.from(
        { length: 21 },
        (_, i) => i.toString(16).padStart(64, "0"),
      );
      const tooMany = await put(app, JSON.stringify(report(many)));
      assertEquals(tooMany.status, 400);

      const huge = await put(
        app,
        JSON.stringify(report(["b".repeat(64)], "y".repeat(70_000))),
      );
      assertEquals(huge.status, 413);
      const hugeChunked = await put(
        app,
        JSON.stringify(report(["b".repeat(64)], "y".repeat(70_000))),
        false,
      );
      assertEquals(hugeChunked.status, 400);
      assertEquals(
        (await db.execute("SELECT COUNT(*) FROM reports")).rows[0][0],
        1,
      );
    });
  },
});
