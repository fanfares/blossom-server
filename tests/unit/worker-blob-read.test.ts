/**
 * @module worker.edge-blob-reads
 * @covers
 *   - A blob with metadata and an R2 object is served by the Worker (GET 200, HEAD, 304, 206, 416)
 *   - Tombstoned blobs answer 404 without touching R2, even when an R2 object is left behind
 *   - R2 misses, missing metadata, size disagreements and Turso failures fall through to the container
 *   - R2 keys follow S3Storage.objectKey(), including the bare-hash key for an empty extension
 *   - Edge reads record access in Turso (prune loop) and the D1 mirror
 *   - The Worker's stored-extension table agrees with mimeToExt()
 *   - The Worker's Turso lookup SQL treats a takedown block as deleted
 * @dependencies worker/blob-read.ts, worker/edge-blobs.ts, worker/turso.ts with fake R2 and Turso
 * @type unit | deno
 */

import { assert, assertEquals } from "@std/assert";
import {
  BLOB_SOURCE_HEADER,
  type BlobLookup,
  type R2BucketLike,
  r2ObjectKey,
  serveBlobFromR2,
  STORED_EXT_BY_MIME,
} from "../../worker/blob-read.ts";
import {
  type EdgeBlobOptions,
  edgeOrForward,
  tursoConfigFromEnv,
} from "../../worker/edge-blobs.ts";
import { pipelineUrl } from "../../worker/turso.ts";
import { mimeToExt } from "../../src/utils/mime.ts";

const HASH = "a".repeat(64);
const BYTES: Uint8Array<ArrayBuffer> = new TextEncoder().encode("0123456789");
const UPLOADED = 1_700_000_000;

class FakeR2 implements R2BucketLike {
  objects = new Map<string, Uint8Array<ArrayBuffer>>();
  calls: string[] = [];

  head(key: string) {
    this.calls.push(`head ${key}`);
    const data = this.objects.get(key);
    return Promise.resolve(data ? { size: data.byteLength } : null);
  }

  get(key: string, options?: { range?: { offset: number; length: number } }) {
    this.calls.push(`get ${key}`);
    const data = this.objects.get(key);
    if (!data) return Promise.resolve(null);
    const slice = options?.range
      ? data.subarray(
        options.range.offset,
        options.range.offset + options.range.length,
      )
      : data;
    return Promise.resolve({
      size: data.byteLength,
      body: new Blob([slice.slice()]).stream(),
    });
  }
}

function meta(type: string | null, size = BYTES.byteLength): BlobLookup {
  return { deleted: false, blob: { size, type, uploaded: UPLOADED } };
}

function req(path: string, init: RequestInit = {}): Request {
  return new Request(`https://blossom.example${path}`, init);
}

/** A fake Turso HTTP endpoint answering the lookup query, recording every statement. */
function fakeTurso(
  answer: BlobLookup | "error",
): {
  fetch: typeof fetch;
  statements: Array<{ sql: string; args: unknown[] }>;
} {
  const statements: Array<{ sql: string; args: unknown[] }> = [];
  const respond = (init?: RequestInit): Response => {
    const body = JSON.parse(String(init?.body));
    const stmt = body.requests[0].stmt;
    statements.push({ sql: stmt.sql, args: stmt.args });
    if (answer === "error") return new Response("unavailable", { status: 503 });
    if (stmt.sql.startsWith("INSERT")) {
      return Response.json({
        results: [{
          type: "ok",
          response: { type: "execute", result: { cols: [], rows: [] } },
        }, {
          type: "ok",
          response: { type: "close" },
        }],
      });
    }
    const blob = answer.deleted ? null : answer.blob;
    const int = (n: number) => ({ type: "integer", value: String(n) });
    const row = [
      int(answer.deleted ? 1 : 0),
      blob ? int(blob.size) : { type: "null" },
      blob?.type ? { type: "text", value: blob.type } : { type: "null" },
      blob ? int(blob.uploaded) : { type: "null" },
    ];
    return Response.json({
      results: [
        {
          type: "ok",
          response: {
            type: "execute",
            result: {
              cols: [{ name: "deleted" }, { name: "size" }, { name: "type" }, {
                name: "uploaded",
              }],
              rows: [row],
            },
          },
        },
        { type: "ok", response: { type: "close" } },
      ],
    });
  };
  const fakeFetch =
    ((_input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(respond(init))) as typeof fetch;
  return { fetch: fakeFetch, statements };
}

function edgeOptions(
  r2: FakeR2,
  turso: ReturnType<typeof fakeTurso>,
  pending: Promise<unknown>[] = [],
) {
  const touched: Array<[string, number]> = [];
  const options: EdgeBlobOptions = {
    r2,
    turso: { url: "libsql://db.example.turso.io", authToken: "token" },
    waitUntil: (p) => pending.push(p),
    touchMirror: (hash, ts) => {
      touched.push([hash, ts]);
      return Promise.resolve();
    },
    fetch: turso.fetch,
    now: () => 1_800_000_000_000,
  };
  return { options, touched };
}

const CONTAINER = () =>
  Promise.resolve(
    new Response("from container", {
      status: 200,
      headers: { "x-from": "container" },
    }),
  );

Deno.test("edge hit: GET serves the R2 object with blob headers, CORS and the stored type", async () => {
  const r2 = new FakeR2();
  r2.objects.set(r2ObjectKey(HASH, "mpga"), BYTES);
  const res = await serveBlobFromR2(req(`/${HASH}.mp3`), {
    r2,
    lookup: () => Promise.resolve(meta("audio/mpeg")),
  });
  assert(res);
  assertEquals(res.status, 200);
  assertEquals(await res.text(), "0123456789");
  assertEquals(res.headers.get("content-type"), "audio/mpeg");
  assertEquals(res.headers.get("etag"), `"${HASH}"`);
  assertEquals(
    res.headers.get("cache-control"),
    "public, max-age=31536000, immutable",
  );
  assertEquals(res.headers.get("accept-ranges"), "bytes");
  assertEquals(res.headers.get("content-length"), "10");
  assertEquals(res.headers.get("x-content-type-options"), "nosniff");
  assertEquals(
    res.headers.get("last-modified"),
    new Date(UPLOADED * 1000).toUTCString(),
  );
  assertEquals(res.headers.get("access-control-allow-origin"), "*");
  assert(
    res.headers.get("access-control-expose-headers")?.includes("Content-Range"),
  );
  assertEquals(res.headers.get(BLOB_SOURCE_HEADER), "r2");
  assertEquals(res.headers.get("content-disposition"), null);
  // The stored key (from the metadata type) is tried first.
  assertEquals(r2.calls, [`get ${HASH}.mpga`]);
});

Deno.test("edge hit: empty extension reads the bare-hash key", async () => {
  const r2 = new FakeR2();
  r2.objects.set(HASH, BYTES);
  assertEquals(r2ObjectKey(HASH, ""), HASH);
  const res = await serveBlobFromR2(req(`/${HASH}`), {
    r2,
    lookup: () => Promise.resolve(meta("application/octet-stream")),
  });
  assert(res);
  assertEquals(res.status, 200);
  assertEquals(await res.text(), "0123456789");
  assertEquals(r2.calls, [`get ${HASH}.bin`, `get ${HASH}`]);
});

Deno.test("edge hit: types outside the inline allowlist become sandboxed downloads", async () => {
  const r2 = new FakeR2();
  r2.objects.set(`${HASH}.html`, BYTES);
  const res = await serveBlobFromR2(req(`/${HASH}`), {
    r2,
    lookup: () => Promise.resolve(meta("text/html")),
  });
  assert(res);
  assertEquals(res.headers.get("content-type"), "text/html");
  assertEquals(
    res.headers.get("content-disposition"),
    `attachment; filename="${HASH}.html"`,
  );
  assertEquals(res.headers.get("content-security-policy"), "sandbox");
  await res.body?.cancel();
});

Deno.test("edge HEAD: headers only, via R2 head, no body", async () => {
  const r2 = new FakeR2();
  r2.objects.set(`${HASH}.png`, BYTES);
  const res = await serveBlobFromR2(req(`/${HASH}.png`, { method: "HEAD" }), {
    r2,
    lookup: () => Promise.resolve(meta("image/png")),
  });
  assert(res);
  assertEquals(res.status, 200);
  assertEquals(res.body, null);
  assertEquals(res.headers.get("content-length"), "10");
  assertEquals(res.headers.get("content-type"), "image/png");
  assertEquals(r2.calls, [`head ${HASH}.png`]);
});

Deno.test("edge range: 206 with Content-Range for explicit and suffix ranges", async () => {
  const r2 = new FakeR2();
  r2.objects.set(`${HASH}.mpga`, BYTES);
  const deps = { r2, lookup: () => Promise.resolve(meta("audio/mpeg")) };

  const res = await serveBlobFromR2(
    req(`/${HASH}.mp3`, { headers: { range: "bytes=2-5" } }),
    deps,
  );
  assert(res);
  assertEquals(res.status, 206);
  assertEquals(await res.text(), "2345");
  assertEquals(res.headers.get("content-range"), "bytes 2-5/10");
  assertEquals(res.headers.get("content-length"), "4");
  assertEquals(res.headers.get("accept-ranges"), "bytes");

  const suffix = await serveBlobFromR2(
    req(`/${HASH}.mp3`, { headers: { range: "bytes=-3" } }),
    deps,
  );
  assert(suffix);
  assertEquals(suffix.status, 206);
  assertEquals(await suffix.text(), "789");
  assertEquals(suffix.headers.get("content-range"), "bytes 7-9/10");
});

Deno.test("edge range: unsatisfiable range answers 416 with bytes */size", async () => {
  const r2 = new FakeR2();
  r2.objects.set(`${HASH}.mpga`, BYTES);
  const res = await serveBlobFromR2(
    req(`/${HASH}.mp3`, { headers: { range: "bytes=20-30" } }),
    {
      r2,
      lookup: () => Promise.resolve(meta("audio/mpeg")),
    },
  );
  assert(res);
  assertEquals(res.status, 416);
  assertEquals(res.headers.get("content-range"), "bytes */10");
  assertEquals(res.headers.get("access-control-allow-origin"), "*");
  assertEquals(r2.calls, [`head ${HASH}.mpga`]);
});

Deno.test("edge conditional: matching If-None-Match answers 304", async () => {
  const r2 = new FakeR2();
  r2.objects.set(`${HASH}.jpeg`, BYTES);
  const res = await serveBlobFromR2(
    req(`/${HASH}.jpg`, { headers: { "if-none-match": `"${HASH}"` } }),
    {
      r2,
      lookup: () => Promise.resolve(meta("image/jpeg")),
    },
  );
  assert(res);
  assertEquals(res.status, 304);
  assertEquals(res.headers.get("etag"), `"${HASH}"`);
  assertEquals(r2.calls, [`head ${HASH}.jpeg`]);
});

Deno.test("edge tombstone: deleted blob is 404 even when an R2 object or alias remains", async () => {
  const r2 = new FakeR2();
  r2.objects.set(`${HASH}.mpga`, BYTES);
  r2.objects.set(`${HASH}.mp3`, BYTES);
  for (const method of ["GET", "HEAD"]) {
    const res = await serveBlobFromR2(req(`/${HASH}.mp3`, { method }), {
      r2,
      lookup: () => Promise.resolve({ deleted: true }),
    });
    assert(res);
    assertEquals(res.status, 404);
    assertEquals(res.headers.get("x-reason"), "Blob not found");
    assertEquals(res.headers.get("access-control-allow-origin"), "*");
    await res.body?.cancel();
  }
  assertEquals(r2.calls, []);
});

Deno.test("edge tombstone: Turso tombstone reaches the client as 404 without the container", async () => {
  const r2 = new FakeR2();
  r2.objects.set(`${HASH}.mpga`, BYTES);
  const turso = fakeTurso({ deleted: true });
  const pending: Promise<unknown>[] = [];
  const { options, touched } = edgeOptions(r2, turso, pending);
  let forwarded = false;
  const res = await edgeOrForward(req(`/${HASH}.mp3`), options, () => {
    forwarded = true;
    return CONTAINER();
  });
  assertEquals(res.status, 404);
  assertEquals(forwarded, false);
  assertEquals(turso.statements.length, 1);
  assert(turso.statements[0].sql.includes("blob_deletions"));
  assertEquals(pending.length, 0);
  assertEquals(touched, []);
  await res.body?.cancel();
});

Deno.test("edge miss: no R2 object under any candidate key falls through to the container", async () => {
  const r2 = new FakeR2();
  const turso = fakeTurso(meta("audio/mpeg"));
  const { options } = edgeOptions(r2, turso);
  const res = await edgeOrForward(req(`/${HASH}.mp3`), options, CONTAINER);
  assertEquals(res.headers.get("x-from"), "container");
  assertEquals(r2.calls, [
    `get ${HASH}.mpga`,
    `get ${HASH}.mp3`,
    `get ${HASH}`,
  ]);
  await res.body?.cancel();
});

Deno.test("edge doubt: missing metadata, size mismatch and Turso errors fall through", async () => {
  const r2 = new FakeR2();
  r2.objects.set(`${HASH}.mpga`, BYTES);

  for (
    const turso of [
      fakeTurso({ deleted: false, blob: null }),
      fakeTurso(meta("audio/mpeg", 999)),
      fakeTurso("error"),
    ]
  ) {
    const { options } = edgeOptions(r2, turso);
    const res = await edgeOrForward(req(`/${HASH}.mp3`), options, CONTAINER);
    assertEquals(res.headers.get("x-from"), "container");
    await res.body?.cancel();
  }
});

Deno.test("edge skipped: no R2 binding or Turso config (branch preview) goes straight to the container", async () => {
  const turso = fakeTurso(meta("audio/mpeg"));
  for (
    const options of [
      { r2: undefined, turso: { url: "libsql://x.turso.io", authToken: "t" } },
      { r2: new FakeR2(), turso: tursoConfigFromEnv({}) },
      {
        r2: new FakeR2(),
        turso: tursoConfigFromEnv({
          TURSO_DATABASE_URL: "file:./data.db",
          TURSO_AUTH_TOKEN: "t",
        }),
      },
    ]
  ) {
    const res = await edgeOrForward(req(`/${HASH}`), {
      ...options,
      waitUntil: () => {},
      fetch: turso.fetch,
    }, CONTAINER);
    assertEquals(res.headers.get("x-from"), "container");
    await res.body?.cancel();
  }
  assertEquals(turso.statements, []);
});

Deno.test("edge skipped: uploads, deletes and non-blob paths never query Turso", async () => {
  const r2 = new FakeR2();
  const turso = fakeTurso(meta("audio/mpeg"));
  const { options } = edgeOptions(r2, turso);
  for (
    const request of [
      req("/upload", { method: "PUT", body: "x" }),
      req(`/${HASH}`, { method: "DELETE" }),
      req("/list/" + HASH),
      req(`/${HASH.toUpperCase()}`),
      req("/"),
    ]
  ) {
    const res = await edgeOrForward(request, options, CONTAINER);
    assertEquals(res.headers.get("x-from"), "container");
    await res.body?.cancel();
  }
  assertEquals(turso.statements, []);
});

Deno.test("edge hit records access in Turso and the D1 mirror", async () => {
  const r2 = new FakeR2();
  r2.objects.set(`${HASH}.mpga`, BYTES);
  const turso = fakeTurso(meta("audio/mpeg"));
  const pending: Promise<unknown>[] = [];
  const { options, touched } = edgeOptions(r2, turso, pending);
  const res = await edgeOrForward(req(`/${HASH}.mp3`), options, CONTAINER);
  assertEquals(res.status, 200);
  await res.body?.cancel();
  await Promise.all(pending);
  assertEquals(touched, [[HASH, 1_800_000_000]]);
  const insert = turso.statements.find((s) =>
    s.sql.startsWith("INSERT OR REPLACE INTO accessed")
  );
  assert(insert);
  assertEquals(insert.args, [{ type: "text", value: HASH }, {
    type: "integer",
    value: "1800000000",
  }]);
});

Deno.test("pipelineUrl maps libsql URLs to the HTTP pipeline endpoint", () => {
  assertEquals(
    pipelineUrl("libsql://db-org.turso.io"),
    "https://db-org.turso.io/v2/pipeline",
  );
  assertEquals(
    pipelineUrl("https://db-org.turso.io/"),
    "https://db-org.turso.io/v2/pipeline",
  );
  assertEquals(
    pipelineUrl("http://127.0.0.1:8080"),
    "http://127.0.0.1:8080/v2/pipeline",
  );
  assertEquals(pipelineUrl("file:./data/blossom.db"), null);
  assertEquals(pipelineUrl(""), null);
  assertEquals(pipelineUrl(undefined), null);
});

Deno.test("Worker stored-extension table agrees with mimeToExt()", () => {
  for (const [mime, ext] of Object.entries(STORED_EXT_BY_MIME)) {
    assertEquals(ext, mimeToExt(mime), mime);
  }
});

Deno.test("the Worker's Turso lookup treats a takedown block as deleted, with or without a tombstone", async () => {
  const { BLOB_LOOKUP_SQL } = await import("../../worker/turso.ts");
  const { initDb } = await import("../../src/db/client.ts");
  const dir = await Deno.makeTempDir({ prefix: "blossom_lookup_" });
  const db = await initDb({ path: `${dir}/test.db` });
  try {
    const lookup = async (hash: string) =>
      (await db.execute({ sql: BLOB_LOOKUP_SQL, args: [hash, hash, hash] }))
        .rows[0];
    await db.execute({
      sql:
        "INSERT INTO blobs (sha256, size, type, uploaded) VALUES (?, 10, 'text/plain', 1)",
      args: [HASH],
    });
    assertEquals(Number((await lookup(HASH)).deleted), 0);
    assertEquals(Number((await lookup(HASH)).size), 10);

    // Blocked, with the metadata row still present and no tombstone.
    await db.execute({
      sql:
        "INSERT INTO blob_blocks (sha256, reason, blocked_at) VALUES (?, 't', 1)",
      args: [HASH],
    });
    assertEquals(Number((await lookup(HASH)).deleted), 1);

    // Blocked with no metadata row at all (legacy object).
    const legacy = "b".repeat(64);
    await db.execute({
      sql:
        "INSERT INTO blob_blocks (sha256, reason, blocked_at) VALUES (?, 't', 1)",
      args: [legacy],
    });
    assertEquals(Number((await lookup(legacy)).deleted), 1);
    assertEquals(Number((await lookup("c".repeat(64))).deleted), 0);
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
