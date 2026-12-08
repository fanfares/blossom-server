import type { BlobStats } from "./handle.ts";

interface MetaStatsResponse {
  blobCount: number;
  totalSize: number;
  dailyUploads: number;
}

/**
 * Reads the public totals from the Worker's metadata API for the landing page.
 *
 * Deliberately limited to `GET /__meta/stats`. Every other `/__meta` route is
 * admin-only (bearer token, see worker/meta-api.ts), and this handle never
 * holds or sends that token, so the public landing page cannot render the
 * blob or owner index.
 */
export class MetaApiDbHandle {
  constructor(private readonly baseUrl: string) {}

  async getStats(): Promise<BlobStats> {
    const response = await fetch(new URL("/__meta/stats", this.baseUrl), {
      method: "GET",
      headers: { "accept": "application/json" },
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `metadata API request failed (${response.status}): ${body}`,
      );
    }
    const data = await response.json() as MetaStatsResponse;
    return {
      blobCount: data.blobCount,
      totalSize: data.totalSize,
      dailyUploads: data.dailyUploads,
    };
  }
}
