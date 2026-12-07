import type { Context, MiddlewareHandler } from "@hono/hono";
import { HTTPException } from "@hono/hono/http-exception";
import { decodeBase64 } from "@std/encoding/base64";
import { decodeBase64Url } from "@std/encoding/base64url";
import { validateEvent, verifyEvent } from "nostr-tools/pure";
import type { NostrEvent } from "nostr-tools";
import { debug } from "./debug.ts";

export interface AuthState {
  auth?: NostrEvent;
  authType?: string; // value of the "t" tag
  authExpiration?: number;
}

/**
 * Hono typed variable map for auth context variables.
 * Thread through Hono generics as `Hono<{ Variables: BlossomVariables }>` —
 * do NOT use `declare module` augmentation (disallowed by JSR publish rules).
 */
export interface BlossomVariables {
  auth: NostrEvent | undefined;
  authType: string | undefined;
  authExpiration: number | undefined;
}

/**
 * Extract a bare hostname from a value that may be a bare domain name or a
 * full URL. Never throws — returns null if the value is empty/falsy.
 *
 * Examples:
 *   "cdn.example.com"       → "cdn.example.com"
 *   "https://cdn.example.com" → "cdn.example.com"
 *   "http://localhost:3000"  → "localhost"
 *   ""                       → null
 */
export function extractHostname(
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // If the value contains "://" treat it as a URL and extract the hostname.
  if (trimmed.includes("://")) {
    try {
      return new URL(trimmed).hostname.toLowerCase();
    } catch {
      // Malformed URL — fall through and use the raw value as-is.
    }
  }
  // Bare domain (possibly with port): strip port and lowercase.
  return trimmed.split(":")[0].toLowerCase();
}

/**
 * Parse and validate a BUD-11 auth event from an Authorization header.
 * Throws HTTPException on any validation failure.
 *
 * BUD-11 requires Base64url encoding (JWT variant: no padding, - and _ instead
 * of + and /). Uses @std/encoding/base64url which handles both padded and
 * unpadded Base64url correctly.
 */
export function parseAuthEvent(
  raw: string,
  serverDomain: string | null,
): NostrEvent {
  const now = Math.floor(Date.now() / 1000);

  let parsed: unknown;
  try {
    // BUD-11 specifies Base64url; fall back to standard Base64 (atob) for
    // clients that encode with the standard alphabet (e.g. older nak versions).
    let decoded: string;
    try {
      decoded = new TextDecoder().decode(decodeBase64Url(raw));
    } catch {
      decoded = new TextDecoder().decode(decodeBase64(raw));
    }
    parsed = JSON.parse(decoded);
  } catch {
    throw new HTTPException(400, {
      message: "Invalid Authorization header encoding",
    });
  }

  // Reject anything that is not a structurally valid signed Nostr event before
  // reading its fields, so malformed tags or ids surface as a 400, not a 500.
  if (
    !validateEvent(parsed) ||
    typeof (parsed as Partial<NostrEvent>).id !== "string" ||
    typeof (parsed as Partial<NostrEvent>).sig !== "string"
  ) {
    throw new HTTPException(400, { message: "Invalid Authorization event" });
  }
  const auth = parsed as NostrEvent;
  if (
    !auth.tags.every((tag) =>
      Array.isArray(tag) && tag.every((value) => typeof value === "string")
    ) ||
    !Number.isSafeInteger(auth.created_at) || auth.created_at < 0
  ) {
    throw new HTTPException(400, { message: "Invalid auth event fields" });
  }

  // BUD-11 validation
  if (auth.kind !== 24242) {
    throw new HTTPException(400, { message: "Auth event must be kind 24242" });
  }
  const drift = auth.created_at - now;
  if (drift > 60) {
    throw new HTTPException(400, {
      message: `Auth event created_at is ${drift}s in the future`,
    });
  }

  const expirationTags = auth.tags.filter((t) => t[0] === "expiration");
  const expiration = expirationTags[0]?.[1];
  if (!expiration) {
    throw new HTTPException(400, {
      message: "Auth event missing expiration tag",
    });
  }
  // A complete decimal integer only, and exactly one expiration tag:
  // parseInt("99999999999junk") would otherwise read as a far-future expiry.
  if (
    expirationTags.length !== 1 || !/^\d+$/.test(expiration) ||
    !Number.isSafeInteger(Number(expiration))
  ) {
    throw new HTTPException(400, {
      message: "Auth event expiration must be a unix-seconds integer",
    });
  }
  if (Number(expiration) <= now) {
    throw new HTTPException(401, { message: "Auth token expired" });
  }

  const tTags = auth.tags.filter((t) => t[0] === "t");
  const tTag = tTags[0]?.[1];
  if (!tTag || tTags.length !== 1) {
    throw new HTTPException(400, { message: "Auth event missing t tag" });
  }

  // BUD-11: if server tags present, this server's domain must appear in at least one.
  // Normalize each tag value to a bare hostname in case clients send full URLs.
  const serverTags = auth.tags.filter((t) => t[0] === "server");
  if (serverTags.length > 0) {
    if (
      !serverDomain ||
      !serverTags.some((t) => extractHostname(t[1]) === serverDomain)
    ) {
      throw new HTTPException(401, {
        message: "Auth token not valid for this server",
      });
    }
  }

  // Verify signature last (most expensive)
  if (!verifyEvent(auth)) {
    throw new HTTPException(400, { message: "Auth event signature invalid" });
  }

  return auth;
}

/**
 * Global auth middleware — parse-only, never blocks.
 * Populates ctx variables: auth, authType, authExpiration.
 * Call requireAuth() or optionalAuth() in route handlers for enforcement.
 */
export function authMiddleware(
  publicDomain: string,
): MiddlewareHandler<{ Variables: BlossomVariables }> {
  return async (ctx, next) => {
    const authHeader = ctx.req.header("authorization");

    if (authHeader?.startsWith("Nostr ")) {
      debug("[auth]", "Found Nostr auth header");

      const raw = authHeader.slice("Nostr ".length).trim();
      // Never trust the client-controlled Host header for BUD-11 server scoping.
      // An unset publicDomain intentionally rejects server-scoped tokens.
      const domain = extractHostname(publicDomain);

      debug("[auth]", "Extracted domain", domain);

      try {
        const auth = parseAuthEvent(raw, domain);
        debug("[auth]", "Parsed auth event", auth.tags);

        ctx.set("auth", auth);
        ctx.set("authType", auth.tags.find((t) => t[0] === "t")?.[1]);
        ctx.set(
          "authExpiration",
          Number(
            auth.tags.find((t) => t[0] === "expiration")?.[1] ?? "0",
          ),
        );
      } catch (err) {
        debug("[auth]", "Auth parse error", err);

        // Parse failure: leave auth undefined and let route handlers decide.
        // Required routes reject through requireAuth; optional routes continue
        // anonymously, preserving this middleware's parse-only contract.
        if (!(err instanceof HTTPException)) {
          console.warn("Auth parse error:", err);
          throw new HTTPException(500, { message: "Internal server error" });
        }
      }
    }
    await next();
  };
}

/**
 * Enforce authentication in a route handler.
 * Throws 401 if no valid auth is present, or 403 if the t tag doesn't match.
 *
 * @param ctx   Hono context
 * @param verb  Required BUD-11 verb, including the Fanfares "storage" account extension.
 */
export function requireAuth(
  ctx: Context<{ Variables: BlossomVariables }>,
  verb: "get" | "upload" | "list" | "delete" | "media" | "storage",
): NostrEvent {
  const auth = ctx.get("auth");
  if (!auth) {
    throw new HTTPException(401, { message: "Authorization required" });
  }
  const authType = ctx.get("authType");
  if (authType !== verb) {
    throw new HTTPException(403, {
      message:
        `Auth token type "${authType}" does not match required "${verb}"`,
    });
  }
  return auth;
}

/**
 * Get auth if present, without enforcing it.
 * Returns undefined if no auth header or if parsing failed.
 */
export function optionalAuth(
  ctx: Context<{ Variables: BlossomVariables }>,
): NostrEvent | undefined {
  return ctx.get("auth");
}

/**
 * Verify that an auth event carries an x tag for exactly this blob hash.
 *
 * Upload and delete tokens must be scoped to the blob they act on. An unscoped
 * token (no x tags) is rejected: replayed within its expiry window it would
 * otherwise authorize uploading any blob, or deleting every blob the signer
 * owns. Matches upstream blossom-server 6.4.1.
 */
export function requireXTag(auth: NostrEvent, hash: string): void {
  const matches = auth.tags.some((t) => t[0] === "x" && t[1] === hash);
  if (!matches) {
    throw new HTTPException(403, {
      message: `Auth token does not authorize operation on blob ${hash}`,
    });
  }
}
