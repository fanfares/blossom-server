import { extension as extFromMime } from "@std/media-types";
import { parseMimeType } from "./served-type.ts";

export {
  isInlineSafeMime,
  parseMimeType,
  resolveServedType,
} from "./served-type.ts";
export type { ParsedMime, ServedType } from "./served-type.ts";

/**
 * Derive the stored file extension from a MIME type.
 * Returns "bin" for unknown types and application/octet-stream: extensionless
 * storage keys proved unreliable on the R2 deployment (uploads returned 201
 * but the object was never retrievable), so every blob now gets an extension.
 * The read path in routes/blobs.ts still tries the bare-hash key as a legacy
 * fallback for blobs stored before this change.
 * Uses @std/media-types for comprehensive MIME → extension coverage.
 */
export function mimeToExt(mime: string | null): string {
  if (!mime || mime === "application/octet-stream") return "bin";
  return extFromMime(mime) ?? "bin";
}

/**
 * Normalize an incoming Content-Type for storage and storage-rule checks.
 *
 * Returns the lowercase essence of a strictly parsed type. Anything
 * malformed or multi-valued is stored as `application/octet-stream` instead
 * of being rejected, so no client that worked before breaks, and an unsafe
 * value can never reach the database (storage rules then decide whether
 * octet-stream is accepted at all).
 *
 * @param value Raw Content-Type or X-Content-Type header, or null if absent.
 */
export function normalizeIncomingMime(
  value: string | null | undefined,
): string {
  return parseMimeType(value)?.essence ?? "application/octet-stream";
}
