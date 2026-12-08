#!/usr/bin/env -S deno run --allow-net --allow-read --allow-write --allow-env

/**
 * Takedown from the command line, for servers that run without the admin
 * dashboard (production does). Records a block for the hash and hides the
 * blob; the server's prune loop then removes the stored bytes. Uploads of the
 * same bytes are refused from then on.
 *
 * Usage:
 *   deno run --allow-net --allow-read --allow-write --allow-env \
 *     scripts/block-blob.ts <configPath> <sha256> [reason]
 *
 * The config's database settings are used, so run it with the same
 * environment the server has (TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, ...).
 * Afterwards purge the Cloudflare cache for the blob URLs (see README,
 * "Takedowns").
 */

import { loadConfig } from "../src/config/loader.ts";
import { initDb } from "../src/db/client.ts";
import { blockBlob } from "../src/storage/deletion.ts";

const [configPath, rawHash, reason = "cli"] = Deno.args;
const sha256 = (rawHash ?? "").toLowerCase();
if (!configPath || !/^[0-9a-f]{64}$/.test(sha256)) {
  console.error(
    "Usage: scripts/block-blob.ts <configPath> <sha256> [reason]",
  );
  Deno.exit(2);
}

const config = await loadConfig(configPath);
const db = await initDb(config.database);
try {
  const hidden = await blockBlob(db, sha256, reason);
  console.log(
    hidden
      ? `Blocked and hid ${sha256}; the prune loop removes the stored bytes.`
      : `Blocked ${sha256} (no stored blob had that hash).`,
  );
} finally {
  db.close();
}
