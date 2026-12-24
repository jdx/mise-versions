// Which tools a catalog sync removes (web/src/pages/api/admin/tools/sync.ts).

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
  /** Tools the sync does not list. */
  remove: string[];
  /** How many tools the catalog and versions syncs put there. */
  catalogSize: number;
  /** The fewest tools the sync may list for `remove` to be trusted. */
  minExpected: number;
  /** Whether the sync lists enough of the catalog to remove `remove`. */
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
  incoming: ReadonlySet<string>,
): CatalogRemovals {
  const catalogSize = existing.filter(
    (tool) => tool.metadata_updated_at !== null || tool.has_versions !== 0,
  ).length;
  const minExpected = Math.floor(catalogSize * MIN_CATALOG_SHARE);
  return {
    remove: existing
      .map((tool) => tool.name)
      .filter((name) => !incoming.has(name)),
    catalogSize,
    minExpected,
    safe: incoming.size >= minExpected,
  };
}
