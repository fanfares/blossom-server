/**
 * @module upload-allowlist
 * @covers
 *   - Disabled allowlist is a no-op
 *   - Allowed pubkeys pass; unknown pubkeys are rejected 403
 *   - extraPubkeys bypass the list entirely (break-glass)
 *   - The list is cached and refreshed only after refreshSeconds
 *   - Concurrent callers share one in-flight refresh
 *   - A failed refresh serves the stale list within staleSeconds
 *   - Beyond staleSeconds, and with no cache at all, writes fail closed (503)
 *   - Enabled without a listPubkey fails closed rather than allowing writes
 *   - Contact-list parsing takes p tags from the newest event; a valid empty list revokes members
 *   - An empty or collapsed refresh keeps the last good list until it is staleSeconds old
 *   - The last good list is saved, and a cold start compares against the saved copy
 *   - The hold runs a full staleSeconds from the first suspect list, even after a long sleep
 *   - A relay serving an older contact list than one already seen is refused
 * @dependencies none; fetcher and clock are injected
 * @type unit | deno
 */

import { assertEquals, assertRejects } from "@std/assert";
import { HTTPException } from "@hono/hono/http-exception";
import {
  createUploadAllowlist,
  fetchContactListPubkeys,
  isSuspectShrink,
} from "../../src/auth/upload-allowlist.ts";
import type { UploadAllowlistConfig } from "../../src/config/schema.ts";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);
const OPERATOR = "c".repeat(64);

/**
 * Builds an allowlist config with test-friendly defaults.
 *
 * @param overrides Fields to override on the base config.
 * @returns A complete allowlist config.
 */
function makeConfig(
  overrides: Partial<UploadAllowlistConfig> = {},
): UploadAllowlistConfig {
  return {
    enabled: true,
    listPubkey: "curator",
    relays: ["wss://relay.example"],
    extraPubkeys: [],
    openUploads: false,
    refreshSeconds: 300,
    staleSeconds: 86_400,
    timeoutMs: 5_000,
    ...overrides,
  };
}

/**
 * Asserts that a thrown value is an HTTPException with the given status.
 *
 * @param error Value thrown by the code under test.
 * @param status Expected HTTP status.
 */
function assertStatus(error: unknown, status: number): void {
  assertEquals(error instanceof HTTPException, true);
  assertEquals((error as HTTPException).status, status);
}

Deno.test("disabled allowlist allows any pubkey without fetching", async () => {
  let calls = 0;
  const allowlist = createUploadAllowlist(
    makeConfig({ enabled: false }),
    () => {
      calls += 1;
      return Promise.resolve(new Set<string>());
    },
  );

  await allowlist.assertAllowed(BOB);
  assertEquals(calls, 0);
});

Deno.test("allows a listed pubkey and rejects an unlisted one", async () => {
  const allowlist = createUploadAllowlist(
    makeConfig(),
    () => Promise.resolve(new Set([ALICE])),
  );

  await allowlist.assertAllowed(ALICE);

  const error = await assertRejects(() => allowlist.assertAllowed(BOB));
  assertStatus(error, 403);
});

Deno.test("matches pubkeys case-insensitively", async () => {
  const allowlist = createUploadAllowlist(
    makeConfig(),
    () => Promise.resolve(new Set([ALICE])),
  );

  await allowlist.assertAllowed(ALICE.toUpperCase());
});

Deno.test("extraPubkeys bypass the list without fetching", async () => {
  let calls = 0;
  const allowlist = createUploadAllowlist(
    makeConfig({ extraPubkeys: [OPERATOR] }),
    () => {
      calls += 1;
      return Promise.reject(new Error("relays are down"));
    },
  );

  await allowlist.assertAllowed(OPERATOR);
  assertEquals(calls, 0);
});

Deno.test("caches the list and refreshes only after refreshSeconds", async () => {
  let calls = 0;
  let nowMs = 1_000_000;
  const allowlist = createUploadAllowlist(
    makeConfig({ refreshSeconds: 60 }),
    () => {
      calls += 1;
      return Promise.resolve(new Set([ALICE]));
    },
    () => nowMs,
  );

  await allowlist.assertAllowed(ALICE);
  await allowlist.assertAllowed(ALICE);
  assertEquals(calls, 1);

  nowMs += 61_000;
  await allowlist.assertAllowed(ALICE);
  assertEquals(calls, 2);
});

Deno.test("concurrent callers share a single in-flight refresh", async () => {
  let calls = 0;
  const allowlist = createUploadAllowlist(makeConfig(), () => {
    calls += 1;
    return new Promise((resolve) =>
      setTimeout(() => resolve(new Set([ALICE, BOB])), 5)
    );
  });

  await Promise.all([
    allowlist.assertAllowed(ALICE),
    allowlist.assertAllowed(BOB),
    allowlist.assertAllowed(ALICE),
  ]);

  assertEquals(calls, 1);
});

Deno.test("serves the stale list when a refresh fails inside staleSeconds", async () => {
  let shouldFail = false;
  let nowMs = 1_000_000;
  const allowlist = createUploadAllowlist(
    makeConfig({ refreshSeconds: 60, staleSeconds: 3_600 }),
    () =>
      shouldFail
        ? Promise.reject(new Error("relays are down"))
        : Promise.resolve(new Set([ALICE])),
    () => nowMs,
  );

  await allowlist.assertAllowed(ALICE);

  shouldFail = true;
  nowMs += 61_000; // cache is stale enough to refresh, still inside the stale window

  // The known-good list is still honoured for both verdicts.
  await allowlist.assertAllowed(ALICE);
  const error = await assertRejects(() => allowlist.assertAllowed(BOB));
  assertStatus(error, 403);
});

Deno.test("fails closed once the stale window has passed", async () => {
  let shouldFail = false;
  let nowMs = 1_000_000;
  const allowlist = createUploadAllowlist(
    makeConfig({ refreshSeconds: 60, staleSeconds: 600 }),
    () =>
      shouldFail
        ? Promise.reject(new Error("relays are down"))
        : Promise.resolve(new Set([ALICE])),
    () => nowMs,
  );

  await allowlist.assertAllowed(ALICE);

  shouldFail = true;
  nowMs += 601_000;

  const error = await assertRejects(() => allowlist.assertAllowed(ALICE));
  assertStatus(error, 503);
});

Deno.test("fails closed when the list has never been fetched", async () => {
  const allowlist = createUploadAllowlist(
    makeConfig(),
    () => Promise.reject(new Error("relays are down")),
  );

  const error = await assertRejects(() => allowlist.assertAllowed(ALICE));
  assertStatus(error, 503);
});

Deno.test("fails closed when enabled without a listPubkey", async () => {
  const allowlist = createUploadAllowlist(
    makeConfig({ listPubkey: null }),
    () => Promise.resolve(new Set([ALICE])),
  );

  const error = await assertRejects(() => allowlist.assertAllowed(ALICE));
  assertStatus(error, 503);
});

Deno.test("contact-list parsing requires configuration", async () => {
  await assertRejects(() =>
    fetchContactListPubkeys(
      makeConfig({ listPubkey: null }),
      // deno-lint-ignore no-explicit-any
      {} as any,
    )
  );

  await assertRejects(() =>
    fetchContactListPubkeys(
      makeConfig({ relays: [] }),
      // deno-lint-ignore no-explicit-any
      {} as any,
    )
  );
});

Deno.test("contact lists reject forged signatures, wrong authors, and wrong kinds; signed empty lists revoke", async () => {
  const { finalizeEvent, generateSecretKey } = await import("nostr-tools/pure");
  const { from } = await import("rxjs");
  const secret = generateSecretKey();
  const now = Math.floor(Date.now() / 1000);
  const valid = finalizeEvent({
    kind: 3,
    created_at: now - 1,
    content: "",
    tags: [["p", ALICE]],
  }, secret);
  const forged = JSON.parse(
    JSON.stringify({ ...valid, created_at: now, tags: [["p", BOB]] }),
  );
  const otherAuthor = finalizeEvent({
    kind: 3,
    created_at: now,
    content: "",
    tags: [["p", BOB]],
  }, generateSecretKey());
  const otherKind = finalizeEvent({
    kind: 1,
    created_at: now,
    content: "",
    tags: [["p", BOB]],
  }, secret);
  const empty = finalizeEvent({
    kind: 3,
    created_at: now,
    content: "",
    tags: [],
  }, secret);
  const pool = (events: unknown[]) =>
    ({ request: () => from(events) }) as unknown as Parameters<
      typeof fetchContactListPubkeys
    >[1];
  const config = makeConfig({ listPubkey: valid.pubkey });
  const members = await fetchContactListPubkeys(
    config,
    pool([valid, forged, otherAuthor, otherKind]),
  );
  assertEquals([...members], [ALICE]);
  assertEquals([
    ...(await fetchContactListPubkeys(config, pool([valid, empty]))),
  ], []);
  await assertRejects(() => fetchContactListPubkeys(config, pool([forged])));
});

/** n distinct hex pubkeys starting from `start`. */
function keys(n: number, start = 0): Set<string> {
  return new Set(
    Array.from(
      { length: n },
      (_, i) => (start + i).toString(16).padStart(64, "0"),
    ),
  );
}

Deno.test("isSuspectShrink flags empty and collapsed lists only", () => {
  assertEquals(isSuspectShrink(new Set(), new Set()), false);
  assertEquals(isSuspectShrink(keys(3), new Set()), true);
  // Small lists may shrink freely (one unfollow is not an incident).
  assertEquals(isSuspectShrink(keys(3), keys(1)), false);
  assertEquals(isSuspectShrink(keys(290), keys(150)), false);
  assertEquals(isSuspectShrink(keys(290), keys(144)), true);
  assertEquals(isSuspectShrink(keys(290), keys(400)), false);
});

Deno.test("a wiped curator list keeps the last good list, then gives way after staleSeconds", async () => {
  let clock = 0;
  const good = keys(290);
  const goodKey = [...good][0];
  let next: Set<string> = good;
  let fetches = 0;
  const list = createUploadAllowlist(
    makeConfig({ refreshSeconds: 300, staleSeconds: 86_400 }),
    () => {
      fetches++;
      return Promise.resolve(next);
    },
    () => clock,
  );
  const errors: unknown[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    await list.assertAllowed(goodKey);

    // The account's follow list is wiped by a client bug.
    next = new Set();
    clock += 301_000;
    await list.assertAllowed(goodKey);
    assertEquals(fetches, 2);
    assertEquals(errors.length, 1, "the shrink is logged loudly");

    // Still held back on later refreshes inside the stale window, without
    // asking the relays on every request.
    clock += 1_000;
    await list.assertAllowed(goodKey);
    assertEquals(fetches, 2);
    clock += 300_000;
    await list.assertAllowed(goodKey);
    assertEquals(fetches, 3);

    // Still held just under a day after the wiped list was first seen
    // (at 301 s)...
    clock = 301_000 + 86_400_000 - 1_000;
    await list.assertAllowed(goodKey);
    // ...and a day after it (at the next refresh), the curator's (empty)
    // list wins.
    clock = 301_000 + 86_400_000 + 301_000;
    let thrown: unknown;
    try {
      await list.assertAllowed(goodKey);
    } catch (error) {
      thrown = error;
    }
    assertStatus(thrown, 403);
  } finally {
    console.error = originalError;
  }
});

Deno.test("a normal shrink (a few unfollows) applies at once", async () => {
  let clock = 0;
  const before = keys(20);
  const removed = [...before][0];
  let next: Set<string> = before;
  const list = createUploadAllowlist(
    makeConfig(),
    () => Promise.resolve(next),
    () => clock,
  );
  await list.assertAllowed(removed);
  next = new Set([...before].slice(1));
  clock += 301_000;
  let thrown: unknown;
  try {
    await list.assertAllowed(removed);
  } catch (error) {
    thrown = error;
  }
  assertStatus(thrown, 403);
});

Deno.test("a cold start compares a wiped list against the saved last good list", async () => {
  const good = keys(290);
  const goodKey = [...good][0];
  let saved: { pubkeys: Set<string>; fetchedAtMs: number } | null = null;
  const store = {
    load: () => Promise.resolve(saved),
    save: (pubkeys: Set<string>, fetchedAtMs: number) => {
      saved = { pubkeys, fetchedAtMs };
      return Promise.resolve();
    },
  };
  let clock = 1_000_000;
  // First container: a good fetch is saved.
  const warm = createUploadAllowlist(
    makeConfig(),
    () => Promise.resolve(good),
    () => clock,
    store,
  );
  await warm.assertAllowed(goodKey);
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(saved!.pubkeys.size, 290);

  // The container sleeps; the curator list is wiped; a new one wakes up.
  clock += 600_000;
  const originalError = console.error;
  const errors: unknown[] = [];
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    const cold = createUploadAllowlist(
      makeConfig(),
      () => Promise.resolve(new Set<string>()),
      () => clock,
      store,
    );
    await cold.assertAllowed(goodKey);
    assertEquals(errors.length, 1, "the shrink is logged loudly");
  } finally {
    console.error = originalError;
  }
  assertEquals(saved!.pubkeys.size, 290, "the wiped list is not saved");
});

Deno.test("an older contact list than one already seen is refused", async () => {
  const { finalizeEvent, generateSecretKey } = await import("nostr-tools/pure");
  const { from } = await import("rxjs");
  const secret = generateSecretKey();
  const now = Math.floor(Date.now() / 1000);
  const older = finalizeEvent({
    kind: 3,
    created_at: now - 100,
    content: "",
    tags: [["p", ALICE], ["p", BOB]],
  }, secret);
  const newer = finalizeEvent({
    kind: 3,
    created_at: now,
    content: "",
    tags: [["p", ALICE]],
  }, secret);
  const pool = (events: unknown[]) =>
    ({ request: () => from(events) }) as unknown as Parameters<
      typeof fetchContactListPubkeys
    >[1];
  const config = makeConfig({ listPubkey: older.pubkey });
  assertEquals([...(await fetchContactListPubkeys(config, pool([newer])))], [
    ALICE,
  ]);
  // A relay that only has the old list (BOB still followed) is not believed.
  await assertRejects(() => fetchContactListPubkeys(config, pool([older])));
  assertEquals([...(await fetchContactListPubkeys(config, pool([newer])))], [
    ALICE,
  ]);
});

Deno.test("after a long sleep a wiped list is still held for a day from when it is first seen", async () => {
  const good = keys(290);
  const goodKey = [...good][0];
  const DAY = 86_400_000;
  let saved: {
    pubkeys: Set<string>;
    fetchedAtMs: number;
    suspectSinceMs?: number;
  } | null = { pubkeys: good, fetchedAtMs: 0 };
  const store = {
    load: () => Promise.resolve(saved),
    save: (
      pubkeys: Set<string>,
      fetchedAtMs: number,
      suspectSinceMs?: number,
    ) => {
      saved = { pubkeys, fetchedAtMs, suspectSinceMs };
      return Promise.resolve();
    },
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    // Wakes 25 hours after the last good fetch to a wiped list: held.
    let clock = 25 * 3_600_000;
    const wiped = () => Promise.resolve(new Set<string>());
    const first = createUploadAllowlist(
      makeConfig(),
      wiped,
      () => clock,
      store,
    );
    await first.assertAllowed(goodKey);
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(saved!.pubkeys.size, 290);
    assertEquals(saved!.suspectSinceMs, clock);

    // Another cold start within the day keeps the original start of the hold.
    clock += DAY - 1_000;
    const second = createUploadAllowlist(
      makeConfig(),
      wiped,
      () => clock,
      store,
    );
    await second.assertAllowed(goodKey);
    assertEquals(saved!.suspectSinceMs, 25 * 3_600_000);

    // A day after the wiped list was first seen, the curator's list wins.
    clock += 2_000;
    const third = createUploadAllowlist(
      makeConfig(),
      wiped,
      () => clock,
      store,
    );
    const error = await assertRejects(() => third.assertAllowed(goodKey));
    assertStatus(error, 403);
  } finally {
    console.error = originalError;
  }
});
