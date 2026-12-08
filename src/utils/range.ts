/**
 * Dependency-free single-range parsing (RFC 9110), shared by the container's
 * blob route and the Cloudflare Worker's R2 read path.
 */

/** Parse a Range: bytes=start-end header. Returns null for unsatisfiable ranges. */
export function parseRange(
  header: string,
  totalSize: number,
): { start: number; end: number } | null {
  const match = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;

  let start = match[1] ? parseInt(match[1], 10) : NaN;
  let end = match[2] ? parseInt(match[2], 10) : NaN;

  if (isNaN(start) && isNaN(end)) return null;

  if (isNaN(start)) {
    // Suffix range: bytes=-500 → last 500 bytes
    start = totalSize - end;
    end = totalSize - 1;
  } else if (isNaN(end)) {
    // Open range: bytes=500- → from byte 500 to end
    end = totalSize - 1;
  }

  if (start < 0 || end >= totalSize || start > end) return null;
  return { start, end };
}
