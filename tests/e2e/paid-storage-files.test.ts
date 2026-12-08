/**
 * E2E coverage for the storage file list: the account sends the newest page
 * with the total count, and GET /storage/files pages through the rest.
 */

import { assert, assertEquals } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { join } from "@std/path";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "nostr-tools/pure";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { insertBlob } from "../../src/db/blobs.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";

const secretKey = generateSecretKey();
const pubkey = getPublicKey(secretKey);

function storageAuth(): string {
  const now = Math.floor(Date.now() / 1000);
  const event = finalizeEvent({
    kind: 24242,
    created_at: now,
    tags: [["t", "storage"], ["expiration", String(now + 600)]],
    content: "Authorize storage",
  }, secretKey);
  return `Nostr ${
    encodeBase64Url(new TextEncoder().encode(JSON.stringify(event)))
  }`;
}

/** sha256-shaped hex for test row `i`. */
function hashFor(i: number): string {
  return i.toString(16).padStart(64, "0");
}

async function withFiles(
  count: number,
  run: (app: Awaited<ReturnType<typeof buildApp>>) => Promise<void>,
) {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_files_" });
  const db = await initDb({ path: join(tmpDir, "test.db") });
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  // Three files share one upload second, so the cursor's tie-break is exercised.
  for (let i = 1; i <= count; i++) {
    await insertBlob(db, {
      sha256: hashFor(i),
      size: i,
      type: "text/plain",
      uploaded: 1_700_000_000 + Math.floor(i / 3),
    }, pubkey);
  }
  // Another user's file never shows up.
  await insertBlob(db, {
    sha256: "f".repeat(64),
    size: 1,
    type: null,
    uploaded: 1,
  }, "a".repeat(64));
  const config = ConfigSchema.parse({
    publicDomain: "localhost",
    landing: { enabled: false },
    mirror: { enabled: false },
    paidStorage: {
      enabled: true,
      quotaBytesPerUnit: 1000,
      durationDays: 365,
      priceSats: 25,
    },
  });
  const app = await buildApp(db, storage, config);
  try {
    await run(app);
  } finally {
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
}

async function getJson(
  app: Awaited<ReturnType<typeof buildApp>>,
  path: string,
) {
  const res = await app.fetch(
    new Request(`http://localhost${path}`, {
      headers: { Authorization: storageAuth() },
    }),
  );
  return {
    status: res.status,
    body: res.status === 200 ? await res.json() : await res.text(),
  };
}

Deno.test("account sends the newest page, the total and a cursor; files pages through the rest", async () => {
  await withFiles(7, async (app) => {
    const account = (await getJson(app, "/storage/account?files=3")).body;
    assertEquals(account.fileCount, 7);
    assertEquals(account.files.length, 3);
    assert(account.filesCursor);

    const seen: string[] = account.files.map((f: { sha256: string }) =>
      f.sha256
    );
    let cursor: string | null = account.filesCursor;
    while (cursor) {
      const page =
        (await getJson(app, `/storage/files?limit=3&cursor=${cursor}`)).body;
      seen.push(...page.files.map((f: { sha256: string }) => f.sha256));
      cursor = page.nextCursor;
    }
    // Every file exactly once, newest first.
    assertEquals(seen.length, 7);
    assertEquals(new Set(seen).size, 7);
    assertEquals(seen[0], hashFor(6));
    assert(!seen.includes("f".repeat(64)));
  });
});

Deno.test("files=0 skips the list but keeps the count; a full last page has no cursor", async () => {
  await withFiles(4, async (app) => {
    const account = (await getJson(app, "/storage/account?files=0")).body;
    assertEquals(account.fileCount, 4);
    assertEquals(account.files, []);
    assertEquals(account.filesCursor, null);

    const all = (await getJson(app, "/storage/files?limit=4")).body;
    assertEquals(all.files.length, 4);
    assertEquals(all.nextCursor, null);
  });
});

Deno.test("files rejects a malformed cursor and needs a storage signature", async () => {
  await withFiles(1, async (app) => {
    assertEquals(
      (await getJson(app, "/storage/files?cursor=nope")).status,
      400,
    );
    const unsigned = await app.fetch(
      new Request("http://localhost/storage/files"),
    );
    assertEquals(unsigned.status, 401);
    await unsigned.body?.cancel();
  });
});
