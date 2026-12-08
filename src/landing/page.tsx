import type { FC } from "@hono/hono/jsx";
import type { Config } from "../config/schema.ts";
import type { BlobStats } from "../db/handle.ts";
import { Layout } from "./layout.tsx";
import { StatsBar } from "./stats-bar.tsx";
import { ServerInfo } from "./server-info.tsx";
import { UploadIsland } from "./upload-island.tsx";

// The public landing page shows only server info, totals and the upload form.
// It never lists blobs or uploader pubkeys: the blob and owner index is
// admin-only (worker/meta-api.ts). Old ?tab=files and ?tab=publishers links
// fall back to the overview.
type LandingTab = "overview" | "upload";

function normalizeTab(tab: string | undefined): LandingTab {
  return tab === "upload" ? "upload" : "overview";
}

function buildUrl(tab: LandingTab): string {
  return tab === "overview" ? "/" : `/?tab=${tab}`;
}

function chipClass(active = false): string {
  return active
    ? "rounded-full border border-cyan-400/30 bg-cyan-400/15 px-4 py-2 text-sm font-semibold text-cyan-100 shadow-[0_0_0_1px_rgba(34,211,238,0.18)]"
    : "rounded-full border border-white/10 bg-white/[0.03] px-4 py-2 text-sm font-semibold text-gray-300 hover:border-cyan-400/30 hover:bg-cyan-400/10 hover:text-cyan-100 transition-colors";
}

function panelClass(extra = ""): string {
  return `rounded-3xl border border-white/10 bg-white/[0.04] shadow-[0_0_0_1px_rgba(255,255,255,0.02),0_28px_90px_rgba(0,0,0,0.45)] backdrop-blur-sm ${extra}`;
}

interface LandingPageProps {
  /** Only totals are read here; see the note at the top of this file. */
  db: { getStats(): Promise<BlobStats> };
  config: Config;
  tab: string;
}

export const LandingPage: FC<LandingPageProps> = async (
  { db, config, tab },
) => {
  const activeTab = normalizeTab(tab);
  const stats = await db.getStats();

  return (
    <Layout title={`${config.landing.title} Dashboard`}>
      <div class="relative space-y-8">
        <section class="grid gap-6 xl:grid-cols-[1.6fr_0.9fr]">
          <div class={panelClass("overflow-hidden relative")}>
            <div class="absolute inset-0 bg-[radial-gradient(circle_at_top_left,_rgba(34,211,238,0.12),_transparent_30%),radial-gradient(circle_at_top_right,_rgba(168,85,247,0.12),_transparent_24%),linear-gradient(180deg,rgba(255,255,255,0.04),transparent_35%)]" />
            <div class="relative p-6 sm:p-8">
              <div class="flex flex-wrap items-center gap-2 text-[11px] uppercase tracking-[0.35em] text-cyan-200/60">
                <span>{config.storage.backend.toUpperCase()} storage</span>
                <span class="text-white/20">•</span>
                <span>
                  {config.upload.enabled ? "Uploads enabled" : "Read only"}
                </span>
                <span class="text-white/20">•</span>
                <span>
                  {config.media.enabled
                    ? "Media processing enabled"
                    : "Media processing disabled"}
                </span>
              </div>
              <h1 class="mt-4 max-w-3xl text-4xl font-semibold tracking-tight text-white sm:text-5xl">
                {config.landing.title}
              </h1>
              <p class="mt-4 max-w-3xl text-sm leading-6 text-gray-300 sm:text-base">
                Fanfares Blossom Server connects the Fanfares client to Blossom
                storage.
              </p>

              <div class="mt-6 flex flex-wrap gap-3">
                <a
                  href={buildUrl("overview")}
                  class={chipClass(activeTab === "overview")}
                >
                  Overview
                </a>
                <a
                  href={buildUrl("upload")}
                  class={chipClass(activeTab === "upload")}
                >
                  Upload
                </a>
              </div>
            </div>
          </div>

          <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-1">
            <div class={panelClass("p-5")}>
              <div class="text-[11px] uppercase tracking-[0.35em] text-cyan-200/55">
                Endpoint
              </div>
              <div class="mt-3 break-all font-mono text-sm text-white">
                {config.publicDomain
                  ? `https://${config.publicDomain.replace(/\/$/, "")}`
                  : "Local host / proxy origin"}
              </div>
            </div>
          </div>
        </section>

        {activeTab === "overview" && (
          <section class="space-y-6">
            <StatsBar stats={stats} />
            <div class={panelClass("p-6")}>
              <div class="text-[11px] uppercase tracking-[0.35em] text-cyan-200/55">
                Storage notes
              </div>
              <p class="mt-3 text-sm leading-6 text-gray-300">
                Blossom stores blob metadata plus ownership, access, and upload
                event ids. The actual file bytes live in{" "}
                {config.storage.backend} storage.
              </p>
            </div>
          </section>
        )}

        {activeTab === "upload" && (
          <section class="grid gap-6 xl:grid-cols-[1.2fr_0.8fr]">
            <div class={panelClass("overflow-hidden")}>
              <div class="border-b border-white/10 px-6 py-5">
                <div class="text-[11px] uppercase tracking-[0.35em] text-cyan-200/55">
                  Upload
                </div>
                <h2 class="mt-2 text-lg font-semibold text-white">
                  Send new blobs to Blossom
                </h2>
                <p class="mt-2 text-sm text-gray-400">
                  Files are hashed, deduplicated, and then committed to storage
                  after the upload is verified.
                </p>
              </div>
              <UploadIsland
                requireAuth={config.upload.requireAuth}
                uploadEnabled={config.upload.enabled}
                mediaEnabled={config.media.enabled}
                mediaRequireAuth={config.media.requireAuth}
                mirrorEnabled={config.mirror.enabled}
                mirrorRequireAuth={config.mirror.requireAuth}
              />
            </div>

            <div class="space-y-6">
              <ServerInfo config={config} />
              <div class={panelClass("p-6")}>
                <div class="text-[11px] uppercase tracking-[0.35em] text-cyan-200/55">
                  What gets tracked
                </div>
                <ul class="mt-4 space-y-2 text-sm leading-6 text-gray-300">
                  <li>• Blob hash, MIME type, and byte size</li>
                  <li>• Owner pubkeys that uploaded or re-uploaded the file</li>
                  <li>• Last access timestamp used for pruning</li>
                </ul>
              </div>
            </div>
          </section>
        )}
      </div>
    </Layout>
  );
};
