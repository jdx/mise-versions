import {
  type PrewarmEnv,
  type PrewarmRelease,
  type PrewarmResult,
  type SyncedVersion,
  prewarmReleases,
  recentReleases,
} from "../../../src/archive-list/prewarm";
import { fetchGitHubRelease, withPoolToken } from "./github/mirror";
import { checkGitHubMirrorAccessVerified } from "./github/visibility";

// The catalog sync's part in pre-warming archive lists (see
// src/archive-list/prewarm.ts): which of the synced versions are new
// releases, and their assets from GitHub.

/** Pairs checked per D1 query: two bound parameters each, under D1's 100. */
const PAIRS_PER_QUERY = 40;
/**
 * Recent versions checked per sync request, newest first: a safety bound
 * only. A request carries the whole history of 100 tools, but only versions
 * from the last few days are candidates, already-known ones included, so
 * this is far more than one ever has.
 */
const MAX_CANDIDATES = 2000;

/**
 * The recent GitHub releases among `tools`' versions that the catalog does
 * not have yet. Call before the sync writes them.
 */
export async function findNewReleases(
  d1: D1Database,
  toolIds: Map<string, number>,
  tools: { tool: string; versions: SyncedVersion[] }[],
  now = Date.now(),
): Promise<PrewarmRelease[]> {
  const candidates = recentReleases(tools, now)
    .filter((release) => toolIds.has(release.tool))
    .slice(0, MAX_CANDIDATES);
  return filterCatalogReleases(d1, toolIds, candidates, "missing");
}

export async function filterCatalogReleases(
  d1: D1Database,
  toolIds: Map<string, number>,
  candidates: PrewarmRelease[],
  presence: "known" | "missing",
): Promise<PrewarmRelease[]> {
  const known = new Set<string>();
  for (let i = 0; i < candidates.length; i += PAIRS_PER_QUERY) {
    const chunk = candidates.slice(i, i + PAIRS_PER_QUERY);
    const rows = await d1
      .prepare(
        `SELECT tool_id, version FROM versions WHERE ${chunk
          .map(() => "(tool_id = ? AND version = ?)")
          .join(" OR ")}`,
      )
      .bind(...chunk.flatMap((c) => [toolIds.get(c.tool)!, c.version]))
      .all<{ tool_id: number; version: string }>();
    for (const row of rows.results) known.add(`${row.tool_id}\0${row.version}`);
  }
  return candidates.filter(
    (c) =>
      (presence === "known") ===
      known.has(`${toolIds.get(c.tool)!}\0${c.version}`),
  );
}

/** Queues the listable artifacts of `releases`; never throws. */
export async function prewarmNewReleases(
  env: PrewarmEnv &
    Parameters<typeof checkGitHubMirrorAccessVerified>[0] &
    Parameters<typeof withPoolToken>[0],
  releases: PrewarmRelease[],
): Promise<PrewarmResult | { error: string }> {
  try {
    return await prewarmReleases(
      env,
      releases,
      async ({ owner, repo, tag }) => {
        // Only repos the mirror itself would serve (public, and within
        // GITHUB_MIRROR_ACCESS), as its own routes check first.
        const access = await checkGitHubMirrorAccessVerified(env, owner, repo);
        if (access.denied) {
          throw new Error(`mirror access denied (${access.denied.status})`);
        }
        // Read past the mirror's release cache and never written to it: that
        // cache is served publicly, and only a client's request may fill it.
        const release = await withPoolToken(env, (token) =>
          fetchGitHubRelease(owner, repo, tag, token),
        );
        return release.assets;
      },
      () => Date.now(),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("archive_list_prewarm_failed", { error: message });
    return { error: message };
  }
}
