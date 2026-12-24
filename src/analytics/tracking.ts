// Tracking functions for downloads
import { writeDownloadEvent } from "./analytics-engine.js";

// Longest tracking field kept, the same limit scripts/lib/logpush.js applies
// to the /t beacon.
const MAX_TRACKING_FIELD_LENGTH = 256;

/**
 * A client-supplied tracking field, trimmed, or null if it is not one: not a
 * string, empty, too long, or with control characters. Mirrors
 * cleanBeaconField in scripts/lib/logpush.js.
 */
export function cleanTrackingField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TRACKING_FIELD_LENGTH) return null;
  // Control characters never appear in tool names, versions, or platforms.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

export function createTrackingFunctions(events?: AnalyticsEngineDataset) {
  return {
    // Track a download. Events go to Analytics Engine only; per-IP/tool/version
    // deduplication happens in the scheduled rollups, so nothing is
    // deduplicated at write time. Without the Analytics Engine binding the
    // event is dropped.
    //
    // Nothing here writes to D1. Anyone can send these requests, and the
    // `tools` table is the catalog: only the authenticated syncs add to it.
    // The rollups resolve names to catalog ids and skip the ones not in it.
    trackDownload(
      tool: string,
      version: string,
      ipHash: string,
      os: string | null,
      arch: string | null,
      full: string | null = null, // Full backend identifier (e.g., "aqua:nektos/act")
    ): { deduplicated: boolean } {
      writeDownloadEvent(events, { tool, version, ipHash, os, arch, full });
      return { deduplicated: false };
    },
  };
}
