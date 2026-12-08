# Blossom Server

A content-addressed blob storage server implementing the
[Blossom](https://github.com/hzrd149/blossom) protocol. Files are stored and
retrieved by their SHA-256 hash. Built with [Deno 2](https://deno.com),
[Hono](https://hono.dev), and [LibSQL](https://turso.tech/libsql).

## Features

- **BUD-01** — Blob retrieval (`GET`/`HEAD /:sha256`) with range requests,
  ETag/304, and CORS
- **BUD-02** — Upload (`PUT /upload`), delete (`DELETE /:sha256`), and list
  (`GET /list/:pubkey`)
- **BUD-04** — Server-side mirror (`PUT /mirror`) with SSRF protection
- **BUD-05** — Media optimisation (`PUT /media`): image resize/convert via
  sharp, video transcode via ffmpeg
- **BUD-06** — Upload preflight (`HEAD /upload`) to check size, type, and pool
  availability before sending the body
- **BUD-08** — `nip94` field in all blob descriptor responses
- **BUD-09** — Blob reports (`PUT /report`) accepting NIP-56 kind:1984 events
- **BUD-11** — Nostr-signed event authentication (kind 24242)
- Optional paid annual storage accounts with BUD-07 Lightning challenges,
  per-pubkey quota accounting, and Cashu mint invoice verification
- Zero-copy streaming uploads — no body buffering, SHA-256 computed in a
  dedicated worker pool
- Content-addressed deduplication — re-uploading an existing hash skips the
  write
- Configurable storage retention rules with MIME-type glob patterns and
  per-pubkey scoping
- Automatic prune loop — expired blobs are removed on a configurable timer
- Local filesystem, S3-compatible, and Cloudflare R2 storage backends
- Optional server-side rendered admin dashboard at `/admin` (Hono JSX)
- Optional server-rendered landing page at `/`
- Docker-ready with a single-stage Dockerfile and health check

## Requirements

- **Docker + Docker Compose** (recommended)
- **or** [Deno 2.x](https://docs.deno.com/runtime/getting_started/installation/)
  for running from source

## Quick Start — Docker

```sh
# 1. Copy and edit the config
cp config.example.yml config.yml

# 2. Set at minimum: port, publicDomain, and storage backend
#    (see Configuration below)

# 3. Start the server
docker compose up --build
```

The server listens on port `3000` by default. Blob data and the SQLite database
are stored in a named Docker volume (`data`). The config file is mounted
read-only from the host.

## Quick Start — From Source

```sh
# 1. Clone the repo
git clone https://github.com/hzrd149/blossom-server.git
cd blossom-server

# 2. Copy and edit the config
cp config.example.yml config.yml

# 3. Build the landing page client bundle
deno task build

# 4. Start in development mode (file-watching)
deno task dev
```

### Local Fanfares paid-storage stack

The tracked `config.3001.yml` is a development-only configuration for the
sibling `fanfares-next` repository. It uses local disk storage, enables
paid-storage account and quota routes, and listens on port `3001` so Next.js can
use port `3000`.

Start Blossom and build its landing-page bundle with one command:

```sh
deno task dev:local
```

Then start the sibling frontend in a second terminal:

```sh
cd ../fanfares-next
npm install
npm run dev:local
```

Open [http://localhost:3000/storage](http://localhost:3000/storage). Local
SQLite metadata and blob bytes are written under `data/`. The local config keeps
`/media` disabled because that endpoint does not yet consume paid quota.
Checkout uses the configured Cashu mint and can create a real Lightning invoice,
so only pay it intentionally.

`deno task dev:local` uses `data/sqlite.db`. The separate
`config.paid-storage.example.yml` profile uses `data/paid-storage-dev.db` and is
an isolated example environment. Switching profiles, or signing in with a
different Nostr key, shows a different storage account even though the original
grant remains in its original database. Use the same command, database path, and
Nostr identity when testing persistence across local restarts.

For production:

```sh
deno task build
deno task start
```

The committed Cloudflare profile stores purchases and quota grants in remote
Turso rather than the container filesystem. `TURSO_DATABASE_URL` and
`TURSO_AUTH_TOKEN` must be present in the Worker environment; startup fails
instead of silently falling back to ephemeral SQLite when either value is
missing.

Pass a custom config path as the first argument:

```sh
deno task start /etc/blossom/config.yml
```

## Configuration

Configuration is loaded from a YAML file (default: `config.yml` in the working
directory). Environment variables can be substituted anywhere in the file using
`${VAR_NAME}` syntax.

### Key Options

| Key                                     | Default                              | Description                                                                                                                                                                                                                                  |
| --------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `port`                                  | `3000`                               | TCP port to listen on                                                                                                                                                                                                                        |
| `host`                                  | `0.0.0.0`                            | Bind interface (`127.0.0.1` for loopback-only behind a proxy)                                                                                                                                                                                |
| `publicDomain`                          | `""`                                 | Canonical bare hostname used in blob URLs and BUD-11 server-tag validation. When empty, descriptor URLs use the request URL but server-scoped auth tokens are rejected; the Host header is never trusted for auth validation (no `https://`) |
| `database.path`                         | `data/sqlite.db`                     | Local SQLite database path                                                                                                                                                                                                                   |
| `database.url`                          | —                                    | Remote libSQL/Turso URL (`libsql://your-db.turso.io` or `http://localhost:8080`)                                                                                                                                                             |
| `storage.backend`                       | `local`                              | Storage backend: `local`, `s3`, or `r2`                                                                                                                                                                                                      |
| `storage.local.dir`                     | `./data/blobs`                       | Directory for blob files (local backend)                                                                                                                                                                                                     |
| `storage.removeWhenNoOwners`            | `false`                              | Delete blobs with no owners on each prune cycle, regardless of expiry rules                                                                                                                                                                  |
| `upload.enabled`                        | `true`                               | Enable `PUT /upload`                                                                                                                                                                                                                         |
| `upload.requireAuth`                    | `true`                               | Require Nostr auth for uploads                                                                                                                                                                                                               |
| `upload.maxSize`                        | `2147483648`                         | Maximum upload size in bytes (2 GB)                                                                                                                                                                                                          |
| `upload.workers`                        | `0`                                  | Upload worker threads (0 = one per CPU core)                                                                                                                                                                                                 |
| `upload.requirePubkeyInRule`            | `false`                              | Reject uploads unless the uploader's pubkey appears in a storage rule                                                                                                                                                                        |
| `mirror.enabled`                        | `true`                               | Enable `PUT /mirror` (BUD-04)                                                                                                                                                                                                                |
| `mirror.connectTimeout`                 | `30000`                              | Timeout (ms) to connect to the origin; 0 = no limit                                                                                                                                                                                          |
| `mirror.bodyTimeout`                    | `0`                                  | Timeout (ms) for full body transfer from origin; 0 = no limit                                                                                                                                                                                |
| `delete.requireAuth`                    | `true`                               | Require Nostr auth for deletes                                                                                                                                                                                                               |
| `list.enabled`                          | `false`                              | Enable `GET /list/:pubkey` (BUD-02); disabled by default                                                                                                                                                                                     |
| `list.requireAuth`                      | `false`                              | Require Nostr auth for list requests                                                                                                                                                                                                         |
| `list.allowListOthers`                  | `true`                               | Allow listing blobs belonging to a different pubkey                                                                                                                                                                                          |
| `paidStorage.enabled`                   | `false`                              | Enforce the quota (free tier plus paid grants) on `PUT`/`HEAD /upload`. The server refuses to start with this on and `uploadAllowlist.enabled` off                                                                                           |
| `paidStorage.purchasesEnabled`          | `true`                               | Sell storage. `false` keeps the quota but never creates an invoice: purchases answer `403`, over-quota uploads `413` with no `X-Lightning`. Requires `treasury.enabled: false`                                                               |
| `paidStorage.freeQuotaBytes`            | `0`                                  | Free, non-expiring bytes every uploader gets, added to paid grants                                                                                                                                                                           |
| `paidStorage.packageUnits`              | `[]`                                 | Fixed package sizes in GiB (one per buyer, extend or upgrade); empty sells any size                                                                                                                                                          |
| `paidStorage.priceSats`                 | `20`                                 | Temporary Lightning launch price per 1 GiB/year unit                                                                                                                                                                                         |
| `paidStorage.maxDurationYears`          | `5`                                  | Maximum years selectable for a capacity purchase or extension                                                                                                                                                                                |
| `paidStorage.cashu.mintUrl`             | `https://mint.minibits.cash/Bitcoin` | Cashu mint used as the Lightning invoice and settlement-status intermediary                                                                                                                                                                  |
| `paidStorage.cashu.mintUrls`            | —                                    | Ordered mints with fallback, replacing `mintUrl`; keep any mint that may hold unsettled purchases                                                                                                                                            |
| `paidStorage.cashu.legacyMintUrl`       | `https://mint.minibits.cash/Bitcoin` | Mint of purchases created before the mint was stored per purchase                                                                                                                                                                            |
| `paidStorage.treasury.enabled`          | `false`                              | Claim settled Cashu quotes and forward their value, less Lightning routing fees, to the operator wallet                                                                                                                                      |
| `paidStorage.treasury.lightningAddress` | —                                    | Operator Lightning Address that receives paid-storage revenue; required when treasury forwarding is enabled                                                                                                                                  |
| `media.enabled`                         | `false`                              | Enable `PUT /media` (BUD-05); requires ffmpeg for video                                                                                                                                                                                      |
| `report.enabled`                        | `true`                               | Enable `PUT /report` (BUD-09)                                                                                                                                                                                                                |
| `landing.enabled`                       | `true`                               | Enable the landing page at `/`                                                                                                                                                                                                               |
| `landing.title`                         | `Blossom Server`                     | Page title shown in `<title>` and `<h1>`                                                                                                                                                                                                     |
| `dashboard.enabled`                     | `false`                              | Enable the admin dashboard at `/admin`                                                                                                                                                                                                       |

For all options with inline documentation, see
[`config.example.yml`](config.example.yml).

### S3 Storage Backend

```yaml
storage:
  backend: s3
  s3:
    endpoint: https://s3.amazonaws.com
    bucket: my-blossom-bucket
    accessKey: "${S3_ACCESS_KEY}"
    secretKey: "${S3_SECRET_KEY}"
    region: us-east-1
    # Optional: redirect GET requests to this URL prefix instead of proxying
    # publicURL: https://my-bucket.s3.amazonaws.com/
    # Local buffer directory for uploads before committing to S3
    tmpDir: ./data/s3-tmp
```

### Cloudflare R2 Storage Backend

R2 is S3-compatible and is supported as a first-class backend.

```yaml
storage:
  backend: r2
  r2:
    accountId: "${CF_ACCOUNT_ID}"
    bucket: my-blossom-r2-bucket
    accessKey: "${R2_ACCESS_KEY_ID}"
    secretKey: "${R2_SECRET_ACCESS_KEY}"
    # Optional: redirect GET requests to this URL prefix instead of proxying
    # publicURL: https://media.example.com/
    # Local buffer directory for uploads before committing to R2
    tmpDir: ./data/r2-tmp
```

How to get R2 credentials:

1. In Cloudflare Dashboard, create an R2 bucket.
2. Create an R2 API token with Object Read + Write on that bucket.
3. Create access keys from that token.
4. Set `CF_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY` in your
   runtime environment.

## Deploying Behind Cloudflare

This server is a Deno process with ffmpeg/sharp support, so run it as a
container/VM origin and put Cloudflare in front.

1. Deploy this image on your preferred runtime (Docker host, Fly.io, Railway,
   Kubernetes, etc.).
2. Set `storage.backend: r2` and the `storage.r2` credentials in `config.yml`.
3. Set `publicDomain` to your Cloudflare hostname (for example
   `media.example.com`).
4. In Cloudflare DNS, point `media.example.com` to your origin (proxied/orange
   cloud enabled).
5. Optional but recommended: map your R2 bucket to the same hostname and set
   `storage.r2.publicURL` so GETs redirect directly to R2.

If you are running Docker yourself, one practical setup is Cloudflare Tunnel:

1. Run Blossom with Docker Compose on your host.
2. Install `cloudflared` on the host and create a tunnel to
   `http://localhost:3000`.
3. Route your Cloudflare DNS hostname to that tunnel.
4. Keep `publicDomain` set to that hostname.

This gives you Cloudflare TLS, DDoS protection, and caching at the edge while
Blossom remains the origin.

## Cloudflare Containers: Durable Metadata

When running in Cloudflare Containers, do not keep metadata in local SQLite.
Container-local files are ephemeral, so dashboard counters can reset even if
blob bytes still exist in R2.

### Option A: Turso (works with current container runtime)

Use a remote libSQL/Turso database:

1. Set Worker secrets:

```sh
wrangler secret put TURSO_DATABASE_URL --config wrangler.jsonc
wrangler secret put TURSO_AUTH_TOKEN --config wrangler.jsonc
```

2. Configure DB in your cloud config:

```yaml
database:
  url: "${TURSO_DATABASE_URL}"
  authToken: "${TURSO_AUTH_TOKEN}"
```

3. Deploy:

```sh
wrangler deploy --config wrangler.jsonc
```

### Option B: D1 (active Worker-side metadata service)

D1 has been provisioned for this workspace and bound in `wrangler.jsonc` as
`blossom_metadata`.

Initialize schema:

```sh
deno task d1:init
deno task d1:init:remote
```

Verify schema:

```sh
deno task d1:query
deno task d1:query:remote
```

In this deployment mode, the Worker exposes a metadata API backed by D1 at
`/__meta/*` and keeps it in sync while forwarding blob I/O to the existing
container runtime:

- `GET /__meta/stats` (public: blob count, total size, uploads today)
- `GET /__meta/blobs` (admin token)
- `GET /__meta/blobs/count` (admin token)
- `GET /__meta/users` (admin token)
- `GET /__meta/users/count` (admin token)
- `POST /__meta/reindex` (admin token)

Only `GET /__meta/stats` is public; the landing page uses it for its totals.
Every other `/__meta` path (any method, any spelling) needs
`Authorization: Bearer <token>` and answers 401 without it, because the index
lists every uploader pubkey and every blob hash, including blobs that were never
posted. The public landing page shows no blob or pubkey lists.

The token is the Worker secret `BLOSSOM_META_ADMIN_TOKEN`, or
`BLOSSOM_ADMIN_PASSWORD` when that is not set. With neither set, the admin
routes fail closed with 500:

```sh
wrangler secret put BLOSSOM_META_ADMIN_TOKEN --config wrangler.jsonc
```

Blob bytes (`PUT /upload`, `GET /:sha256`, etc.) still use the container + R2
path.

### Recover Dashboard Metadata From Existing R2 Objects

If your R2 bucket already contains blobs but metadata was lost, use the Worker
one-time import endpoint to copy key-derived metadata into D1:

```sh
curl -X POST -H "Authorization: Bearer <token>" \
  "https://<your-domain>/__meta/reindex?owner=recovered-r2&max=1000"
```

Optional query parameters:

- `owner` (default `recovered-r2`)
- `max` R2 objects per call (default and maximum `1000`)
- `cursor` the `nextCursor` from the previous call; repeat until `done` is true

It needs the same admin token as the other `/__meta` admin routes (above). Set
it as a secret, never as a `vars` entry, which would be overwritten on every
deploy. Then authorize every request:

```sh
-H "Authorization: Bearer <token>"
```

Legacy local script (useful outside Worker runtime):

```sh
deno task reindex:metadata config.cloudflare.yml --owner=recovered-r2
```

Useful flags:

- `--dry-run` to preview counts without writing.
- `--since=<unix>` to only recover newer objects.
- `--limit=<n>` to test on a subset first.

```sh
deno task reindex:metadata config.cloudflare.yml --owner=recovered-r2
```

### Storage Retention Rules

Rules serve as both an upload allowlist and a retention policy. The first
matching rule governs a blob's expiry. When the list is non-empty, blobs whose
MIME type matches no rule are rejected with `415 Unsupported Media Type`.

```yaml
storage:
  rules:
    - type: "image/*"
      expiration: 1 month
    - type: "video/*"
      expiration: 1 week
    - type: "*"
      expiration: 1 week
```

Rules can be scoped to specific Nostr pubkeys (hex) to give certain users
different retention:

```yaml
storage:
  rules:
    - type: "image/*"
      expiration: 1 year
      pubkeys:
        - "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d"
    - type: "image/*"
      expiration: 1 month
    - type: "*"
      expiration: 1 week
```

## Operating Paid Storage

- **One writer.** Blob mutation locks live in the server process, so only one
  instance may write to a bucket and database (`max_instances: 1`).
- **Mints.** Never remove a mint from `cashu.mintUrls` while it may hold
  unsettled purchases or payouts.
- **Treasury data is money.** Stored proofs, blinding data and quote lock
  secrets can recover funds; back up the database and keep it private.
- **Rolling back.** Older builds ignore deletion records and payout leases, so
  do not roll back while deletions or payouts are unfinished.
- **Cached responses.** After changing how blobs are served, purge the CDN;
  copies already downloaded cannot be recalled.
- **Public data.** The gallery, the `/__meta` owner graph and `/list` (when
  enabled) are public. Private files need client-side encryption.
- **Free tier, sales paused.** Production and staging run `enabled: true`,
  `purchasesEnabled: false`, `freeQuotaBytes: 524288000` and the treasury off
  (owner ruling 2026-12-08). Opening sales is a config change that needs the
  owner's go: `purchasesEnabled: true` plus the treasury with its address.
- **Allowlist first.** With quotas on, the upload allowlist must be on too;
  otherwise every generated key is another free 500 MB. `main.ts` refuses to
  start without it, and there is no override. With quotas off, uploads with the
  allowlist off need `uploadAllowlist.openUploads: true`, which is for local
  development only. The last good curator list is saved in the database
  (`upload_allowlist_snapshots`), so a wiped or collapsed follow list is held
  back for a day even after the container sleeps; the log shows an
  `[allowlist] ALERT` line when that happens. The curator account's follow list
  is load-bearing: anyone it unfollows loses upload access.

## Takedowns

Reports arrive at `PUT /report` and are stored in the `reports` table. Only
reports about files this server holds are kept (others get 404), and one key may
file 20 reports an hour (no global cap, so throwaway keys cannot lock out a real
request). Every stored report writes a `[report] NEW REPORT` line to the
container log; the dashboard is off in production, so that log line (or a query
of `reports`) is where a report is first seen. The TAKE IT DOWN clock (48 hours)
starts when the report arrives. When a file must go (NCII under the TAKE IT DOWN
Act, abuse, a court order):

1. **Block it.** With the dashboard on, use the report's "delete blob" action or
   `POST /admin/api/blobs/<sha256>/block`. Without it (production), run
   `deno run --allow-net --allow-read --allow-write --allow-env scripts/block-blob.ts config.cloudflare.yml <sha256> "<report id>"`
   with the server's database environment. A block hides the blob at once on
   both read paths, refuses every later upload of the same bytes (an ordinary
   delete would not: the same file uploaded again comes back at the same URL),
   and the prune loop removes the stored bytes within a minute. If the server
   has no metadata row for the hash (a legacy object), the script says so: run
   it again with `--ext=<extension>` (for example `--ext=jpg`) so the stored
   copy is deleted too; without it the file is hidden but its bytes stay.
2. **Purge the edge cache.** Blob responses are cached for a year. The script
   prints the URLs to purge; purge those and any other extension the file was
   shared with (for example `.jpg`, `.mp4`) in Cloudflare (Caching, Purge by
   URL), or through the API's `purge_cache` with `files`.
3. **Record it**: the date, the report, who decided, and when the purge ran.

## Authentication (BUD-11)

All authenticated endpoints expect a Nostr-signed event in the `Authorization`
header:

```
Authorization: Nostr <base64-encoded-JSON-event>
```

The event must be **kind 24242** and include:

| Tag          | Required | Description                                                                                 |
| ------------ | -------- | ------------------------------------------------------------------------------------------- |
| `t`          | Yes      | Verb for this token: `upload`, `delete`, `get`, `list`, or the Fanfares `storage` extension |
| `expiration` | Yes      | Unix timestamp after which the token is invalid                                             |
| `x`          | No       | One or more SHA-256 hashes scoping the token to specific blobs                              |
| `server`     | No       | Hostname(s) this token is valid for                                                         |

Example event (before signing):

```json
{
  "kind": 24242,
  "content": "Authorize upload",
  "tags": [
    ["t", "upload"],
    ["expiration", "1735689600"],
    ["server", "blobs.example.com"]
  ],
  "created_at": 1704067200
}
```

## API Reference

### Blob Endpoints (BUD-01 / BUD-02)

| Method   | Path             | Auth       | Description                                                                                                                                           |
| -------- | ---------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/:sha256[.ext]` | Optional   | Download a blob by its SHA-256 hash. Extension is advisory. Supports `Range`, `If-None-Match`.                                                        |
| `HEAD`   | `/:sha256[.ext]` | Optional   | Same as GET without the body.                                                                                                                         |
| `PUT`    | `/upload`        | Required\* | Upload a blob. `Content-Length` is required. Returns a `BlobDescriptor`.                                                                              |
| `HEAD`   | `/upload`        | Required\* | Preflight check (BUD-06). Send `X-Content-Length`, `X-Content-Type`, `X-SHA-256` to verify the server will accept the upload before sending the body. |
| `DELETE` | `/:sha256`       | Required\* | Delete a blob. The file is removed when the last owner deletes it.                                                                                    |
| `GET`    | `/list/:pubkey`  | Optional\* | List blobs uploaded by a pubkey. Disabled by default (`list.enabled: false`).                                                                         |

### Mirror Endpoint (BUD-04)

| Method | Path      | Auth       | Description                                                                                    |
| ------ | --------- | ---------- | ---------------------------------------------------------------------------------------------- |
| `PUT`  | `/mirror` | Required\* | Fetch a remote blob and store it locally. JSON body: `{ "url": "https://..." }`. SSRF-guarded. |

### Media Endpoint (BUD-05)

| Method | Path     | Auth       | Description                                                                                             |
| ------ | -------- | ---------- | ------------------------------------------------------------------------------------------------------- |
| `PUT`  | `/media` | Required\* | Upload an image or video; the server optimises/transcodes it and returns the optimised blob descriptor. |
| `HEAD` | `/media` | Required\* | Preflight check for the media endpoint.                                                                 |

### Report Endpoint (BUD-09)

| Method | Path      | Auth | Description                                                               |
| ------ | --------- | ---- | ------------------------------------------------------------------------- |
| `PUT`  | `/report` | None | Submit a NIP-56 kind:1984 Nostr event to flag a blob for operator review. |

A report body is at most 64 KB and names at most 20 blobs; its text is stored
cut to 2000 characters.

### Paid Storage Account Extension

These endpoints use BUD-11 kind `24242` authorization with `t=storage`. They add
annual account quotas on top of standard Blossom upload and list behavior:

| Method | Path                     | Description                                                                                                                                                           |
| ------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/storage/plan`          | Public configured price, quota, duration and `purchasesEnabled`                                                                                                       |
| `GET`  | `/storage/account`       | Signed account quota, usage, expiry, file list, `purchasesEnabled` and `canUpload` (whether this key passes the upload allowlist; `null` if it cannot be checked now) |
| `POST` | `/storage/purchases`     | Create a capacity-duration or active-grant extension invoice                                                                                                          |
| `GET`  | `/storage/purchases/:id` | Verify settlement and idempotently credit the annual grant                                                                                                            |

When quota is insufficient, `HEAD /upload` and `PUT /upload` return `402` with
the BUD-07 `X-Lightning` invoice plus `X-Storage-Payment-Id` and
`X-Storage-Purchase-Url`. While sales are paused (`purchasesEnabled: false`)
they return `413` with an `X-Reason` such as "Your free 500 MB on this server is
full" and no invoice, and every `POST /storage/purchases` and
`/storage/purchases/preview` returns `403` "Storage purchases are paused" before
any mint is asked. Upload reservations expire automatically and prevent parallel
uploads from overspending one account. Blob usage is the sum of blobs owned by
the authenticated pubkey; deleting ownership returns that capacity.

New capacity purchases separate storage size from time. For example,
`{ "purchaseType": "new", "storageUnits": 2, "durationYears": 3 }` reserves 2
GiB for three years and charges six GiB-years. To extend every active grant
without adding duplicate capacity, use
`{ "purchaseType": "extension", "durationYears": 2 }`. Extension targets are
snapshotted when the invoice is created and expiry updates are idempotent.

When treasury forwarding is enabled, the server claims each settled Cashu mint
quote and pays the configured Lightning Address. Customer quota is activated
first; payout state is stored in a durable outbox and retried without creating
duplicate payments after temporary failures or restarts. The destination
receives the purchase amount minus the Cashu mint's Lightning routing fee. The
quota grant, payment, and forwarding outbox live in libSQL, so Cloudflare
Container deployments must use persistent Turso rather than container-local
SQLite.

_\* Auth requirement is configurable per-endpoint via `requireAuth` in the
config._

### Response Format

Successful upload, mirror, and media responses return a `BlobDescriptor`:

```json
{
  "sha256": "b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553",
  "size": 184292,
  "type": "image/jpeg",
  "url": "https://blobs.example.com/b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553.jpg",
  "uploaded": 1704067200,
  "nip94": {
    "tags": [
      ["url", "..."],
      ["x", "..."],
      ["size", "..."],
      ["m", "..."]
    ]
  }
}
```

### Error Responses

All error responses use `Content-Type: text/plain`. The reason is included in
both the response body and an `X-Reason` header.

## Admin Dashboard

Enable the server-rendered admin dashboard (Hono JSX, no separate SPA) to manage
blobs, users, rules, and reports:

```yaml
dashboard:
  enabled: true
  username: admin
  password: "" # Auto-generated and logged to stdout on first startup if blank
  # Nostr relays used to look up kind:0 profiles in the user detail view
  lookupRelays:
    - wss://purplepag.es
    - wss://index.hzrd149.com
    - wss://indexer.coracle.social
```

The dashboard is available at `http://localhost:3000/admin` and is protected by
HTTP Basic Auth. It provides pages for:

- **Blobs** — browse, search, and force-delete blobs
- **Users** — list uploaders with Nostr profile metadata lookup
- **Rules** — view active storage retention rules
- **Reports** — review and dismiss BUD-09 blob reports

## Development

```sh
# Build the landing page client bundle (output: public/client.js)
# Required before running `deno task dev` or `deno task start` when the
# landing page is enabled.
deno task build

# Start with file-watching
deno task dev

# Run the test suite
deno task test

# Run a single test file
deno test --env-file=.env --allow-net --allow-read --allow-write --allow-env --allow-ffi --allow-sys tests/unit/auth.test.ts

# Lint
deno lint

# Format
deno fmt
```

## Migrating from the Legacy Node.js Server

If you have an existing database from the original Node.js blossom-server, the
migration script imports all blob metadata atomically:

```sh
deno task migrate-from-legacy
```

The script reads the legacy SQLite database, imports all records into the Deno
server's schema, and performs an atomic file swap. Blob files on disk are left
untouched.

## License

CC-BY-SA
