/**
 * Pubkey allowlist for write operations (upload / media / mirror).
 *
 * BUD-11 auth proves that *some* nostr key signed the request; it does not
 * prove the signer is one of our users. Without this gate any generated
 * keypair can store bytes in our bucket and serve them from our domain. The
 * allowlist closes that by checking the signer against a nostr contact list
 * (kind:3) published by a curator pubkey — the same list the Fanfares API uses
 * for early-access gating — so the set of people who may upload is exactly the
 * set who may use the app.
 *
 * Reads are deliberately untouched: buyers must always be able to fetch blobs.
 *
 * Failure policy is fail-closed: if the list cannot be resolved and no
 * usable cached copy remains, writes are refused (503) rather than allowed.
 * A stale cached list is preferred over refusing, up to `staleSeconds`, so a
 * relay hiccup does not stop legitimate uploads.
 */

import { HTTPException } from "@hono/hono/http-exception";
import { RelayPool } from "applesauce-relay";
import { lastValueFrom, take, timeout as rxTimeout, toArray } from "rxjs";
import { verifyEvent } from "nostr-tools/pure";
import type { Config, UploadAllowlistConfig } from "../config/schema.ts";
import { debug } from "../middleware/debug.ts";

/** Resolves the current set of allowed pubkeys, or throws. */
export type AllowlistFetcher = () => Promise<Set<string>>;

/**
 * Durable copy of the last good list. The container sleeps after ten idle
 * minutes, so an in-memory copy alone would let a wiped curator list lock
 * every creator out on the next cold start.
 */
export interface AllowlistSnapshotStore {
  load(): Promise<
    | { pubkeys: Set<string>; fetchedAtMs: number; suspectSinceMs?: number }
    | null
  >;
  save(
    pubkeys: Set<string>,
    fetchedAtMs: number,
    suspectSinceMs?: number,
  ): Promise<void>;
}

export interface UploadAllowlist {
  /**
   * Throws unless the given pubkey may perform write operations.
   *
   * @param pubkey Hex pubkey taken from the verified BUD-11 auth event.
   */
  assertAllowed(pubkey: string): Promise<void>;
}

interface CachedList {
  pubkeys: Set<string>;
  /** When this list was last accepted as good. */
  fetchedAtMs: number;
  /** When the relays were last asked, accepted or not (paces refreshes). */
  checkedAtMs: number;
  /**
   * When a suspect (empty or collapsed) list was first seen while holding
   * this one. The hold lasts staleSeconds from here, so a container that
   * slept for days still holds a wiped list for a full day.
   */
  suspectSinceMs?: number;
}

/**
 * A fresh list this much smaller than the last good one (or empty) is held
 * back as suspect. Wiped contact lists are a common nostr client failure, and
 * accepting one would lock every creator out at once.
 */
const SUSPECT_SHRINK_RATIO = 0.5;
/** Lists smaller than this may shrink freely; only empty ones are suspect. */
const SUSPECT_MIN_PREVIOUS = 10;

/**
 * True when `next` looks like an accidental wipe of `previous`: empty, or
 * less than half its size once the list is big enough for that to mean
 * something.
 */
export function isSuspectShrink(
  previous: Set<string>,
  next: Set<string>,
): boolean {
  if (previous.size === 0) return false;
  if (next.size === 0) return true;
  return previous.size >= SUSPECT_MIN_PREVIOUS &&
    next.size < previous.size * SUSPECT_SHRINK_RATIO;
}

/**
 * Reads a kind:3 contact list from relays and returns the pubkeys it follows.
 *
 * Only `p` tags are counted, per NIP-02. The newest event wins when relays
 * disagree. A valid signed empty list revokes membership; an absent or invalid
 * response fails closed instead of becoming authorization data.
 *
 * @param config Allowlist configuration supplying curator pubkey, relays and timeout.
 * @param pool Relay pool used to issue the request.
 * @returns The set of followed pubkeys.
 */
/** Newest accepted contact-list created_at per curator, for rollback checks. */
const newestSeenAt = new Map<string, number>();

export async function fetchContactListPubkeys(
  config: UploadAllowlistConfig,
  pool: RelayPool,
): Promise<Set<string>> {
  if (!config.listPubkey) {
    throw new Error("uploadAllowlist.listPubkey is not configured");
  }
  if (config.relays.length === 0) {
    throw new Error("uploadAllowlist.relays is empty");
  }

  const events = await lastValueFrom(
    pool
      .request(config.relays, {
        kinds: [3],
        authors: [config.listPubkey],
      })
      .pipe(rxTimeout(config.timeoutMs), take(1001), toArray()),
  );

  if (events.length > 1000) {
    throw new Error("contact-list response exceeded the event limit");
  }
  const now = Math.floor(Date.now() / 1000);

  let newest: { created_at: number; tags: string[][] } | undefined;
  for (const event of events) {
    try {
      if (
        event.kind !== 3 || event.pubkey !== config.listPubkey.toLowerCase() ||
        !Number.isSafeInteger(event.created_at) || event.created_at < 0 ||
        event.created_at > now + 60 ||
        !verifyEvent(event)
      ) continue;
    } catch {
      continue;
    }
    if (!newest || event.created_at > newest.created_at) newest = event;
  }

  if (!newest) {
    throw new Error("no kind:3 contact list found for the configured pubkey");
  }
  // A relay serving an older signed list must not re-admit a key the curator
  // has since unfollowed: never go back past the newest list already seen.
  const listKey = config.listPubkey.toLowerCase();
  const seen = newestSeenAt.get(listKey) ?? 0;
  if (newest.created_at < seen) {
    throw new Error(
      "relays returned an older contact list than one already seen",
    );
  }
  newestSeenAt.set(listKey, newest.created_at);

  const pubkeys = new Set<string>();
  for (const tag of newest.tags) {
    if (tag[0] === "p" && /^[0-9a-f]{64}$/i.test(tag[1] ?? "")) {
      pubkeys.add(tag[1].toLowerCase());
    }
  }

  return pubkeys;
}

/**
 * Builds an allowlist enforcer over the supplied configuration.
 *
 * The fetcher and clock are injectable so the caching, staleness and
 * fail-closed behaviour can be tested without relays or real time.
 *
 * @param config Allowlist settings.
 * @param fetcher Resolves the current allowed set; called at most once per refresh window.
 * @param now Millisecond clock, injectable for tests.
 * @returns An enforcer exposing {@link UploadAllowlist.assertAllowed}.
 */
export function createUploadAllowlist(
  config: UploadAllowlistConfig,
  fetcher: AllowlistFetcher,
  now: () => number = Date.now,
  store?: AllowlistSnapshotStore,
): UploadAllowlist {
  const extra = new Set(config.extraPubkeys.map((key) => key.toLowerCase()));
  let cached: CachedList | undefined;
  let inFlight: Promise<Set<string>> | undefined;
  let snapshotLoaded = false;

  /** On a cold start, seeds the cache from the durable last good list. */
  async function loadSnapshot(): Promise<void> {
    if (snapshotLoaded || cached || !store) return;
    snapshotLoaded = true;
    try {
      const snapshot = await store.load();
      if (snapshot && !cached) {
        // checkedAtMs 0: still refresh now, but compare against this list.
        cached = { ...snapshot, checkedAtMs: 0 };
      }
    } catch (error) {
      console.warn("[allowlist] Could not read the saved list", error);
    }
  }

  /**
   * Returns the allowed set, refreshing it when the cache has aged out.
   *
   * Concurrent callers share a single in-flight refresh. On refresh failure a
   * cached list is reused while it is within the stale window; otherwise the
   * error propagates so the caller can fail closed.
   *
   * @returns The current allowed pubkey set.
   */
  async function resolveList(): Promise<Set<string>> {
    await loadSnapshot();
    const nowMs = now();
    if (cached && nowMs - cached.checkedAtMs < config.refreshSeconds * 1000) {
      return cached.pubkeys;
    }

    if (!inFlight) {
      inFlight = fetcher()
        .then((pubkeys) => {
          const at = now();
          const previous = cached;
          // Keep the last good list for staleSeconds from when the empty or
          // collapsed list was first seen; after that the curator's list
          // wins, so a deliberate cut still takes effect within a day.
          if (previous && isSuspectShrink(previous.pubkeys, pubkeys)) {
            const since = previous.suspectSinceMs ?? at;
            if (at - since < config.staleSeconds * 1000) {
              console.error(
                `[allowlist] ALERT: the curator contact list shrank from ${previous.pubkeys.size} to ${pubkeys.size} pubkeys. ` +
                  "Keeping the last good list for staleSeconds. Check the curator account's follow list.",
              );
              cached = { ...previous, checkedAtMs: at, suspectSinceMs: since };
              if (previous.suspectSinceMs === undefined) {
                store?.save(previous.pubkeys, previous.fetchedAtMs, since)
                  .catch((error) =>
                    console.warn("[allowlist] Could not save the list", error)
                  );
              }
              return previous.pubkeys;
            }
          }
          cached = { pubkeys, fetchedAtMs: at, checkedAtMs: at };
          debug("[allowlist]", `refreshed: ${pubkeys.size} pubkeys`);
          store?.save(pubkeys, at).catch((error) =>
            console.warn("[allowlist] Could not save the list", error)
          );
          return pubkeys;
        })
        .finally(() => {
          inFlight = undefined;
        });
    }

    try {
      return await inFlight;
    } catch (error) {
      const stale = cached;
      if (stale && now() - stale.fetchedAtMs < config.staleSeconds * 1000) {
        console.warn(
          "Upload allowlist refresh failed; serving cached list",
          error,
        );
        return stale.pubkeys;
      }
      throw error;
    }
  }

  return {
    async assertAllowed(pubkey: string): Promise<void> {
      if (!config.enabled) return;

      const normalized = pubkey.toLowerCase();
      if (extra.has(normalized)) return;

      // Enabled with no list source is a misconfiguration. Refuse writes
      // rather than silently reverting to open uploads; reads keep working.
      if (!config.listPubkey) {
        console.warn(
          "uploadAllowlist.enabled is true but no listPubkey is configured; refusing writes",
        );
        throw new HTTPException(503, {
          message: "Upload authorization is unavailable",
        });
      }

      let allowed: Set<string>;
      try {
        allowed = await resolveList();
      } catch (error) {
        console.warn("Upload allowlist unavailable; refusing write", error);
        throw new HTTPException(503, {
          message: "Upload authorization is unavailable",
        });
      }

      if (!allowed.has(normalized)) {
        throw new HTTPException(403, {
          message: "This pubkey is not authorized to upload to this server",
        });
      }
    },
  };
}

let singleton: UploadAllowlist | undefined;
let singletonPool: RelayPool | undefined;
let snapshotStore: AllowlistSnapshotStore | undefined;

/**
 * Gives the shared enforcer a durable store for the last good list. Called
 * once by main.ts after the database is ready.
 *
 * @param store Where the last good list is kept, or undefined for memory only.
 */
export function setUploadAllowlistSnapshotStore(
  store: AllowlistSnapshotStore | undefined,
): void {
  snapshotStore = store;
  singleton = undefined;
}

/**
 * Enforces the allowlist for a write request, lazily building the shared
 * enforcer (and its relay pool) on first use.
 *
 * Route handlers call this immediately after BUD-11 auth succeeds. It is a
 * no-op when the allowlist is disabled, which keeps the upstream default
 * behaviour unchanged for other deployments.
 *
 * @param config Full server config.
 * @param pubkey Hex pubkey from the verified auth event.
 */
export async function assertUploadAllowed(
  config: Config,
  pubkey: string,
): Promise<void> {
  if (!config.uploadAllowlist.enabled) return;

  if (!singleton) {
    singletonPool = new RelayPool({ keepAlive: 10_000, eoseTimeout: 8_000 });
    const allowlistConfig = config.uploadAllowlist;
    singleton = createUploadAllowlist(
      allowlistConfig,
      () => fetchContactListPubkeys(allowlistConfig, singletonPool!),
      Date.now,
      snapshotStore,
    );
  }

  await singleton.assertAllowed(pubkey);
}

/**
 * Replaces the shared enforcer's list source. For tests only: e2e suites use
 * it to exercise a real 403 refusal without relays. Pass nothing to go back
 * to relay fetching on the next write.
 *
 * @param config Full server config whose allowlist settings apply.
 * @param fetcher Resolves the allowed set in place of the relays.
 */
export function setUploadAllowlistFetcherForTests(
  config: Config,
  fetcher?: AllowlistFetcher,
): void {
  singleton = fetcher
    ? createUploadAllowlist(config.uploadAllowlist, fetcher)
    : undefined;
}
