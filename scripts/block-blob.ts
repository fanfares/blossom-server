#!/usr/bin/env -S deno run --allow-net --allow-read --allow-write --allow-env

/**
 * Takedown from the command line, for servers that run without the admin
 * dashboard (production does). Records a block for the hash and hides the
 * blob; the server's prune loop then removes the stored bytes. Uploads of the
 * same bytes are refused from then on.
 *
 * Usage:
 *   deno run --allow-net --allow-read --allow-write --allow-env \
 *     scripts/block-blob.ts <configPath> <sha256> [reason] [--ext=<ext>]
 *
 * --ext is only needed when the server has no metadata row for the hash
 * (legacy objects): give the extension the file was served with (for
 * example jpg; --ext= for a bare hash) so its stored copy is deleted too.
 *
 * The config's database settings are used, so run it with the same
 * environment the server has (TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, ...).
 * Afterwards purge the printed URLs from the Cloudflare cache (README,
 * "Takedowns").
 */

import { loadConfig } from "../src/config/loader.ts";
import { initDb } from "../src/db/client.ts";
import { blockBlob } from "../src/storage/deletion.ts";
import { mimeToExt } from "../src/utils/mime.ts";

const extArg = Deno.args.find((a) => a.startsWith("--ext="));
const [configPath, rawHash, reason = "cli"] = Deno.args.filter((a) =>
  !a.startsWith("--")
);
const sha256 = (rawHash ?? "").toLowerCase();
const extHint = extArg?.slice("--ext=".length).replace(/^\./, "");
if (!configPath || !/^[0-9a-f]{64}$/.test(sha256)) {
  console.error(
    "Usage: scripts/block-blob.ts <configPath> <sha256> [reason] [--ext=<ext>]",
  );
  Deno.exit(2);
}

const config = await loadConfig(configPath);
const db = await initDb(config.database);
try {
  const typeRow = await db.execute({
    sql: "SELECT type FROM blobs WHERE sha256 = ?",
    args: [sha256],
  });
  const hidden = await blockBlob(db, sha256, reason, extHint);
  if (hidden) {
    console.log(
      `Blocked and hid ${sha256}; the prune loop removes the stored bytes.`,
    );
  } else if (extHint !== undefined) {
    console.log(
      `Blocked ${sha256} (no metadata row); the prune loop removes the stored .${extHint} copy.`,
    );
  } else {
    console.log(
      `Blocked ${sha256}. No metadata row, so the stored copy (if any) is NOT deleted: run again with --ext=<extension>.`,
    );
  }
  const host = config.publicDomain || "<host>";
  const type = typeRow.rows[0]?.[0] as string | null | undefined;
  const exts = new Set(["", extHint ?? ""]);
  if (type) exts.add(mimeToExt(type));
  console.log(
    "Purge these from the Cloudflare cache (and any other extension it was shared with):",
  );
  for (const ext of exts) {
    console.log(`  https://${host}/${sha256}${ext ? `.${ext}` : ""}`);
  }
} finally {
  db.close();
}
