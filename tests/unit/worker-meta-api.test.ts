/**
 * @module worker.meta-api
 * @covers
 *   - Every admin /__meta route answers 401 without the bearer token or with a wrong one, and 200 with it
 *   - GET /__meta/stats stays public and returns only totals (no pubkeys or hashes)
 *   - Path, method and query variants (trailing slash, case, repeated slashes, percent-encoding, HEAD, OPTIONS) never bypass the gate and never reach the container
 *   - The gate fails closed with 500 when no token is configured
 *   - BLOSSOM_META_ADMIN_TOKEN wins over BLOSSOM_ADMIN_PASSWORD; the older secret is the fallback
 *   - Non-/__meta paths are left for the container
 * @dependencies worker/meta-api.ts with fake D1 and R2
 * @type unit | deno
 */

import { assert, assertEquals } from "@std/assert";
import {
  type D1Like,
  type D1StatementLike,
  handleMetadataApi,
  isMetaPath,
  type MetaEnv,
  type R2ListLike,
} from "../../worker/meta-api.ts";

const TOKEN = "test-meta-admin-token";
const OLD_PASSWORD = "test-old-admin-password";
const HASH = "b".repeat(64);
const PUBKEY = "c".repeat(64);
const HEX_64_ANYWHERE = /[a-f0-9]{64}/;

/** Answers each query with rows shaped like the real tables, and records every SQL string. */
class FakeD1 implements D1Like {
  queries: string[] = [];

  prepare(sql: string): D1StatementLike {
    this.queries.push(sql);
    const statement: D1StatementLike = {
      bind: () => statement,
      all: <T>() => {
        let row: Record<string, unknown>;
        if (sql.includes("blobCount")) {
          row = { blobCount: 3, totalSize: 300, dailyUploads: 1 };
        } else if (sql.includes("COUNT")) {
          row = { count: 1 };
        } else if (sql.includes("FROM blobs b")) {
          row = {
            sha256: HASH,
            size: 100,
            type: "image/png",
            uploaded: 1_700_000_000,
            owners: PUBKEY,
          };
        } else {
          row = { pubkey: PUBKEY, blobs: HASH };
        }
        return Promise.resolve({ results: [row as T] });
      },
      run: () => Promise.resolve({}),
    };
    return statement;
  }

  batch(): Promise<unknown> {
    return Promise.resolve([]);
  }
}

const fakeR2: R2ListLike = {
  list: () =>
    Promise.resolve({
      objects: [{ key: `${HASH}.png`, size: 100, uploaded: new Date(0) }],
      truncated: false,
    }),
};

function makeEnv(secrets: Partial<MetaEnv> = {}): MetaEnv & { db: FakeD1 } {
  const db = new FakeD1();
  return {
    db,
    blossom_metadata: db,
    BLOSSOM_R2: fakeR2,
    BLOSSOM_META_ADMIN_TOKEN: TOKEN,
    ...secrets,
  };
}

function req(
  path: string,
  opts: { method?: string; auth?: string } = {},
): Request {
  const headers = new Headers();
  if (opts.auth !== undefined) headers.set("authorization", opts.auth);
  return new Request(`https://blossom.example${path}`, {
    method: opts.method ?? "GET",
    headers,
  });
}

/** Every admin route the Worker serves, with the method it answers. */
const ADMIN_ROUTES: Array<{ method: string; path: string }> = [
  { method: "GET", path: "/__meta/blobs" },
  { method: "GET", path: "/__meta/blobs?limit=200&offset=0&q=image&type=a,b" },
  { method: "GET", path: "/__meta/blobs/count" },
  { method: "GET", path: "/__meta/users" },
  { method: "GET", path: `/__meta/users?pubkey=${PUBKEY}` },
  { method: "GET", path: "/__meta/users/count" },
  { method: "POST", path: "/__meta/reindex" },
];

Deno.test("Every admin /__meta route answers 401 without the token and runs no query", async () => {
  for (const { method, path } of ADMIN_ROUTES) {
    const env = makeEnv();
    const res = await handleMetadataApi(req(path, { method }), env, "probe");
    assert(res, `${method} ${path} must be answered by the Worker`);
    assertEquals(res.status, 401, `${method} ${path}`);
    assertEquals(
      res.headers.get("www-authenticate"),
      'Bearer realm="blossom-meta"',
    );
    const body = await res.text();
    assert(!HEX_64_ANYWHERE.test(body), `${method} ${path} leaked a hash`);
    assertEquals(env.db.queries.length, 0, `${method} ${path} queried D1`);
  }
});

Deno.test("Every admin /__meta route answers 401 with a wrong token or a non-bearer scheme", async () => {
  const wrong = [
    `Bearer ${TOKEN}x`,
    `Bearer ${TOKEN.slice(0, -1)}`,
    `bearer ${TOKEN}`,
    TOKEN,
    `Basic ${btoa(`admin:${TOKEN}`)}`,
    "Bearer ",
    "",
  ];
  for (const { method, path } of ADMIN_ROUTES) {
    for (const auth of wrong) {
      const res = await handleMetadataApi(
        req(path, { method, auth }),
        makeEnv(),
        "probe",
      );
      assertEquals(res?.status, 401, `${method} ${path} with "${auth}"`);
      await res?.body?.cancel();
    }
  }
});

Deno.test("Every admin /__meta route answers 200 with the token", async () => {
  for (const { method, path } of ADMIN_ROUTES) {
    const res = await handleMetadataApi(
      req(path, { method, auth: `Bearer ${TOKEN}` }),
      makeEnv(),
      "probe",
    );
    assertEquals(res?.status, 200, `${method} ${path}`);
    assertEquals(res?.headers.get("cache-control"), "no-store");
    await res?.json();
  }
});

Deno.test("Admin list routes return the index only to the token holder", async () => {
  const blobs = await handleMetadataApi(
    req("/__meta/blobs", { auth: `Bearer ${TOKEN}` }),
    makeEnv(),
    "probe",
  );
  const body = await blobs!.json();
  assertEquals(body.items[0].sha256, HASH);
  assertEquals(body.items[0].owners, [PUBKEY]);
});

Deno.test("GET /__meta/stats stays public and returns only totals", async () => {
  for (const auth of [undefined, "Bearer wrong", `Bearer ${TOKEN}`]) {
    const res = await handleMetadataApi(
      req("/__meta/stats", { auth }),
      makeEnv(),
      "probe",
    );
    assertEquals(res?.status, 200);
    const body = await res!.json();
    assertEquals(Object.keys(body).sort(), [
      "blobCount",
      "dailyUploads",
      "deployProbe",
      "totalSize",
    ]);
    assert(!HEX_64_ANYWHERE.test(JSON.stringify(body)));
  }
});

Deno.test("Stats stays public even when no token is configured; admin routes fail closed with 500", async () => {
  const env = makeEnv({
    BLOSSOM_META_ADMIN_TOKEN: undefined,
    BLOSSOM_ADMIN_PASSWORD: "",
  });
  const stats = await handleMetadataApi(req("/__meta/stats"), env, "probe");
  assertEquals(stats?.status, 200);
  await stats?.body?.cancel();

  for (const { method, path } of ADMIN_ROUTES) {
    for (const auth of [undefined, "Bearer ", "Bearer undefined"]) {
      const res = await handleMetadataApi(
        req(path, { method, auth }),
        env,
        "probe",
      );
      assertEquals(res?.status, 500, `${method} ${path} with "${auth}"`);
      await res?.body?.cancel();
    }
  }
});

Deno.test("Path, method and query variants of /__meta never bypass the gate", async () => {
  const variants: Array<{ method: string; path: string }> = [
    { method: "HEAD", path: "/__meta/users" },
    { method: "HEAD", path: "/__meta/stats" },
    { method: "OPTIONS", path: "/__meta/users" },
    { method: "OPTIONS", path: "/__meta/stats" },
    { method: "POST", path: "/__meta/stats" },
    { method: "DELETE", path: "/__meta/blobs" },
    { method: "PUT", path: "/__meta/users" },
    { method: "GET", path: "/__meta/users/" },
    { method: "GET", path: "/__meta/stats/" },
    { method: "GET", path: "/__meta/stats/../users" },
    { method: "GET", path: "/__META/users" },
    { method: "GET", path: "/__Meta/Stats" },
    { method: "GET", path: "//__meta/users" },
    { method: "GET", path: "/%5F%5Fmeta/users" },
    { method: "GET", path: "/%5f%5fmeta/stats" },
    { method: "GET", path: "/__meta%2Fusers" },
    { method: "GET", path: "/__meta/users%2F" },
    { method: "GET", path: "/__meta/users;stats" },
    { method: "GET", path: "/__meta/users?path=/__meta/stats" },
    { method: "GET", path: "/__meta/users#/__meta/stats" },
    { method: "GET", path: "/__meta" },
    { method: "GET", path: "/__meta/" },
    { method: "GET", path: "/__meta/new-route-added-later" },
    { method: "GET", path: "/__metadata" },
    { method: "GET", path: "/__meta/%" },
  ];
  for (const { method, path } of variants) {
    const env = makeEnv();
    const res = await handleMetadataApi(req(path, { method }), env, "probe");
    assert(res, `${method} ${path} must not fall through to the container`);
    assertEquals(res.status, 401, `${method} ${path}`);
    assertEquals(env.db.queries.length, 0, `${method} ${path} queried D1`);
    await res.body?.cancel();
  }
});

Deno.test("An unknown /__meta path or method answers 404 even with the token, never the container", async () => {
  for (
    const { method, path } of [
      { method: "GET", path: "/__meta/users/" },
      { method: "HEAD", path: "/__meta/users" },
      { method: "GET", path: "/__meta/reindex" },
      { method: "GET", path: "/__meta/nope" },
    ]
  ) {
    const res = await handleMetadataApi(
      req(path, { method, auth: `Bearer ${TOKEN}` }),
      makeEnv(),
      "probe",
    );
    assertEquals(res?.status, 404, `${method} ${path}`);
    await res?.body?.cancel();
  }
});

Deno.test("BLOSSOM_META_ADMIN_TOKEN wins; BLOSSOM_ADMIN_PASSWORD is the fallback", async () => {
  const both = makeEnv({ BLOSSOM_ADMIN_PASSWORD: OLD_PASSWORD });
  const viaOld = await handleMetadataApi(
    req("/__meta/users", { auth: `Bearer ${OLD_PASSWORD}` }),
    both,
    "probe",
  );
  assertEquals(viaOld?.status, 401);
  await viaOld?.body?.cancel();
  const viaNew = await handleMetadataApi(
    req("/__meta/users", { auth: `Bearer ${TOKEN}` }),
    both,
    "probe",
  );
  assertEquals(viaNew?.status, 200);
  await viaNew?.body?.cancel();

  const oldOnly = makeEnv({
    BLOSSOM_META_ADMIN_TOKEN: "",
    BLOSSOM_ADMIN_PASSWORD: OLD_PASSWORD,
  });
  const fallback = await handleMetadataApi(
    req("/__meta/users", { auth: `Bearer ${OLD_PASSWORD}` }),
    oldOnly,
    "probe",
  );
  assertEquals(fallback?.status, 200);
  await fallback?.body?.cancel();
});

Deno.test("Reindex without an R2 binding answers 501 for the token holder and 401 for anyone else", async () => {
  const env = makeEnv({ BLOSSOM_R2: undefined });
  const anon = await handleMetadataApi(
    req("/__meta/reindex", { method: "POST" }),
    env,
    "probe",
  );
  assertEquals(anon?.status, 401);
  await anon?.body?.cancel();
  const admin = await handleMetadataApi(
    req("/__meta/reindex", { method: "POST", auth: `Bearer ${TOKEN}` }),
    env,
    "probe",
  );
  assertEquals(admin?.status, 501);
  await admin?.body?.cancel();
});

Deno.test("Paths outside /__meta are left for the container", async () => {
  for (
    const path of [
      "/",
      "/?tab=files",
      `/${HASH}`,
      `/${HASH}.png`,
      "/upload",
      `/list/${PUBKEY}`,
      "/admin",
      "/x/__meta/users",
    ]
  ) {
    assertEquals(isMetaPath(new URL(`https://h${path}`).pathname), false);
    assertEquals(
      await handleMetadataApi(req(path), makeEnv(), "probe"),
      null,
      path,
    );
  }
});
