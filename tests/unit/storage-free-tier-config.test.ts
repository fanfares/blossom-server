/**
 * @module storage-free-tier-config
 * @covers
 *   - Production, staging and the branch preview run "free tier on, sales
 *     paused": quotas on, 500 MB free, purchasesEnabled false, treasury off
 *   - All three keep the upload allowlist on, the BUD-09 report endpoint on and /list off
 *   - The startup guard passes all three and refuses quotas without the allowlist
 *   - Config validation refuses treasury forwarding while sales are paused
 *   - The over-quota refusal names the free tier in plain words
 * @dependencies config loader and the committed Cloudflare deployment configs
 * @type unit | deno
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import { loadConfig } from "../../src/config/loader.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import {
  assertDeploymentSafe,
  deploymentProblems,
} from "../../src/config/deployment-guard.ts";
import { quotaFullReason } from "../../src/routes/upload.ts";

const TEST_ENV = {
  TURSO_DATABASE_URL: "libsql://test-database.turso.io",
  TURSO_AUTH_TOKEN: "test-database-token",
  CF_ACCOUNT_ID: "test-cloudflare-account",
  R2_BUCKET: "test-r2-bucket",
  R2_ACCESS_KEY_ID: "test-r2-access-key",
  R2_SECRET_ACCESS_KEY: "test-r2-secret-key",
  BLOSSOM_PUBLIC_DOMAIN: "test.blossom.fanfares.live",
};

/** Loads a committed config with test values, restoring the environment after. */
async function load(path: string) {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(TEST_ENV)) {
    previous.set(name, Deno.env.get(name));
    Deno.env.set(name, value);
  }
  try {
    return await loadConfig(path);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
}

const DEPLOYMENTS = [
  "config.cloudflare.yml",
  "config.cloudflare.staging.yml",
  "config.cloudflare.preview.yml",
];

Deno.test("every deployment runs the free tier with sales paused, the allowlist on and reports on", async () => {
  for (const path of DEPLOYMENTS) {
    const config = await load(path);
    assertEquals(config.paidStorage.enabled, true, path);
    assertEquals(config.paidStorage.purchasesEnabled, false, path);
    assertEquals(config.paidStorage.freeQuotaBytes, 524_288_000, path);
    assertEquals(config.paidStorage.treasury.enabled, false, path);
    assertEquals(config.uploadAllowlist.enabled, true, path);
    assertEquals(
      config.uploadAllowlist.listPubkey,
      "d7d8109ee43657ce6056ada4653006bbb641f31e50e85243681c2724507811ec",
      path,
    );
    assert(config.uploadAllowlist.extraPubkeys.length > 0, path);
    assertEquals(config.report.enabled, true, path);
    assertEquals(config.list.enabled, false, path);
    assertEquals(config.upload.requireAuth, true, path);
    assertEquals(config.mirror.enabled, false, path);
    assertEquals(config.media.enabled, false, path);
    assertEquals(deploymentProblems(config), [], path);
  }
});

Deno.test("production revenue never goes to a hard-coded wallet", async () => {
  for (const path of DEPLOYMENTS) {
    const config = await load(path);
    if (path === "config.cloudflare.staging.yml") continue; // test wallet, off
    assertEquals(config.paidStorage.treasury.lightningAddress, undefined, path);
  }
});

/** A minimal valid config with quotas on, for the guard tests. */
function quotaConfig(overrides: Record<string, unknown> = {}) {
  return ConfigSchema.parse({
    mirror: { enabled: false },
    paidStorage: { enabled: true, freeQuotaBytes: 524_288_000 },
    uploadAllowlist: {
      enabled: true,
      listPubkey: "d".repeat(64),
      relays: ["wss://relay.example"],
    },
    ...overrides,
  });
}

Deno.test("the startup guard refuses quotas without the upload allowlist", () => {
  assertEquals(deploymentProblems(quotaConfig()), []);

  const open = quotaConfig({ uploadAllowlist: { enabled: false } });
  assertEquals(deploymentProblems(open).length, 1);
  assertThrows(
    () => assertDeploymentSafe(open),
    Error,
    "uploadAllowlist.enabled is false",
  );

  const nobody = quotaConfig({ uploadAllowlist: { enabled: true } });
  assertThrows(
    () => assertDeploymentSafe(nobody),
    Error,
    "neither a listPubkey nor any extraPubkeys",
  );

  // Quotas off and the allowlist off is unlimited storage for any key:
  // refused unless openUploads is set (local development) or writes are off.
  const unlimited = ConfigSchema.parse({ paidStorage: { enabled: false } });
  assertThrows(
    () => assertDeploymentSafe(unlimited),
    Error,
    "any generated key could store unlimited files",
  );
  assertEquals(
    deploymentProblems(ConfigSchema.parse({
      paidStorage: { enabled: false },
      uploadAllowlist: { openUploads: true },
    })),
    [],
  );
  assertEquals(
    deploymentProblems(ConfigSchema.parse({
      paidStorage: { enabled: false },
      upload: { enabled: false },
      mirror: { enabled: false },
      media: { enabled: false },
    })),
    [],
  );
});

Deno.test("the local development configs pass the startup guard", async () => {
  // The paid-storage dev server uses the allowlist like any deployment.
  const dev = await load("config.3001.yml");
  assertEquals(dev.uploadAllowlist.enabled, true);
  assertEquals(deploymentProblems(dev), []);
  // The plain self-host template opts in to open uploads, visibly.
  const example = await load("config.example.yml");
  assertEquals(example.uploadAllowlist.openUploads, true);
  assertEquals(deploymentProblems(example), []);
});

Deno.test("config validation refuses treasury forwarding while sales are paused", () => {
  const paused = ConfigSchema.safeParse({
    mirror: { enabled: false },
    paidStorage: {
      enabled: true,
      purchasesEnabled: false,
      treasury: { enabled: true, lightningAddress: "ops@example.com" },
    },
  });
  assertEquals(paused.success, false);
  assert(
    !paused.success &&
      paused.error.issues.some((issue) =>
        issue.path.join(".") === "paidStorage.treasury.enabled"
      ),
  );

  const open = ConfigSchema.safeParse({
    mirror: { enabled: false },
    paidStorage: {
      enabled: true,
      treasury: { enabled: true, lightningAddress: "ops@example.com" },
    },
  });
  assertEquals(open.success, true);
  assertEquals(open.success && open.data.paidStorage.purchasesEnabled, true);
});

Deno.test("the over-quota refusal names the free tier in plain words", () => {
  const free = { freeBytes: 524_288_000, paidBytes: 0 };
  assertEquals(
    quotaFullReason(free, 0),
    "Your free 500 MB on this server is full",
  );
  assertEquals(
    quotaFullReason(free, 1024),
    "This file does not fit in what is left of your free 500 MB on this server",
  );
  assertEquals(
    quotaFullReason({ freeBytes: 524_288_000, paidBytes: 5_000 }, 0),
    "Your storage on this server is full",
  );
});
