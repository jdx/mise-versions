// Tool metadata and removals for a catalog sync (web/src/pages/api/admin/tools/sync.ts).

/** A sync must list at least this share of the catalog to remove anything. */
const MIN_CATALOG_SHARE = 0.8;

export interface ExistingTool {
  name: string;
  /** Set by every catalog sync, so null means none ever listed the tool. */
  metadata_updated_at: string | null;
  /** 1 if the tool has versions, which only the versions sync adds. */
  has_versions: number;
}

export interface CatalogRemovals {
  incomingCount: number;
  /** Only a complete catalog above the size threshold may remove tools. */
  remove: string[];
  /** How many tools the catalog and versions syncs put there. */
  catalogSize: number;
  /** The fewest tools the sync may list for `remove` to be trusted. */
  minExpected: number;
  /** Whether the payload passed the size check. */
  safe: boolean;
}

/**
 * Compares a sync's tools with the `tools` table. The size check stops a
 * broken payload from wiping the catalog. It counts only tools a sync put
 * there: rows from anywhere else must not make a complete payload look short,
 * which would fail every sync from then on.
 */
export function planCatalogRemovals(
  existing: ExistingTool[],
  tools: readonly (ToolMetadata | null)[],
): CatalogRemovals {
  // An unnamed row could represent any existing tool. Suppress deletions,
  // but count every valid name so truncated payloads still fail the sync.
  const incoming = new Set<string>();
  let complete = true;
  for (const tool of tools) {
    if (hasToolName(tool)) incoming.add(tool.name);
    else complete = false;
  }
  const catalogSize = existing.filter(
    (tool) => tool.metadata_updated_at !== null || tool.has_versions !== 0,
  ).length;
  const minExpected = Math.floor(catalogSize * MIN_CATALOG_SHARE);
  const safe = incoming.size >= minExpected;
  return {
    incomingCount: incoming.size,
    remove:
      complete && safe
        ? existing
            .map((tool) => tool.name)
            .filter((name) => !incoming.has(name))
        : [],
    catalogSize,
    minExpected,
    safe,
  };
}

export interface ToolMetadata {
  name: string;
  latest_version?: string;
  latest_stable_version?: string;
  version_count?: number;
  last_updated?: string;
  description?: string;
  github?: string;
  homepage?: string;
  repo_url?: string;
  license?: string;
  backends?: string[];
  authors?: string[];
  security?: string[];
  package_urls?: Record<string, string>;
  aqua_link?: string;
}

function hasToolName(tool: ToolMetadata | null): tool is ToolMetadata {
  return typeof tool?.name === "string" && tool.name.length > 0;
}

const UPSERT_BATCH_SIZE = 50;

const UPSERT_TOOL = `
  INSERT INTO tools (
    name, latest_version, latest_stable_version, version_count,
    last_updated, description, github, homepage, repo_url, license,
    backends, authors, security, package_urls, aqua_link, metadata_updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(name) DO UPDATE SET
    latest_version = excluded.latest_version,
    latest_stable_version = excluded.latest_stable_version,
    version_count = excluded.version_count,
    last_updated = excluded.last_updated,
    description = excluded.description,
    github = excluded.github,
    homepage = excluded.homepage,
    repo_url = excluded.repo_url,
    license = excluded.license,
    backends = excluded.backends,
    authors = excluded.authors,
    security = excluded.security,
    package_urls = excluded.package_urls,
    aqua_link = excluded.aqua_link,
    metadata_updated_at = excluded.metadata_updated_at
`;

function toolStatement(db: D1Database, tool: ToolMetadata, now: string) {
  return db
    .prepare(UPSERT_TOOL)
    .bind(
      tool.name,
      tool.latest_version || null,
      tool.latest_stable_version || null,
      tool.version_count || 0,
      tool.last_updated || null,
      tool.description || null,
      tool.github || null,
      tool.homepage || null,
      tool.repo_url || null,
      tool.license || null,
      tool.backends ? JSON.stringify(tool.backends) : null,
      tool.authors ? JSON.stringify(tool.authors) : null,
      tool.security ? JSON.stringify(tool.security) : null,
      tool.package_urls ? JSON.stringify(tool.package_urls) : null,
      tool.aqua_link || null,
      now,
    );
}

export async function upsertCatalogTools(
  db: D1Database,
  tools: (ToolMetadata | null)[],
  now: string,
) {
  const failedTools: Array<{ name: string; error: string }> = [];
  let upserted = 0;

  for (let start = 0; start < tools.length;) {
    const batch: ToolMetadata[] = [];
    const names = new Set<string>();
    let end = start;
    for (; end < tools.length && end - start < UPSERT_BATCH_SIZE; end++) {
      const tool = tools[end];
      if (!hasToolName(tool)) {
        failedTools.push({ name: "(unnamed)", error: "Missing name" });
        continue;
      }
      // Finish all retries of an earlier value before sending a later
      // value for the same name, even when a batch response is lost.
      if (names.has(tool.name)) break;
      names.add(tool.name);
      batch.push(tool);
    }
    start = end;
    if (!batch.length) continue;

    try {
      await db.batch(batch.map((tool) => toolStatement(db, tool, now)));
      upserted += batch.length;
    } catch {
      // D1 rolls back the batch on a statement error. Replay only this
      // batch in order to isolate bad rows. The same name-based upserts
      // and timestamp also make replay safe if the response was lost.
      console.warn(
        `Retrying ${batch.length} catalog upserts one tool at a time`,
      );
      for (const tool of batch) {
        try {
          await toolStatement(db, tool, now).run();
          upserted++;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          console.error(`Failed to sync tool ${tool.name}:`, message);
          failedTools.push({ name: tool.name, error: message });
        }
      }
    }
  }
  return { upserted, failedTools };
}
