export interface VersionData {
  version: string;
  created_at?: string | null;
  release_url?: string | null;
  prerelease?: boolean;
  sort_order?: number | null;
}

export interface VersionRow {
  toolId: number;
  data: VersionData;
}

// Six binds per version, below D1's 100-parameter limit.
const ROWS_PER_STATEMENT = 16;
const STATEMENTS_PER_BATCH = 100;

function statement(db: D1Database, rows: VersionRow[]) {
  const values = rows.map(() => "(?, ?, ?, ?, ?, 1, ?)").join(",");
  // Compare the effective values after COALESCE. Omitted metadata must
  // neither erase known values nor cause writes on a replay.
  return db
    .prepare(`
    INSERT INTO versions (tool_id, version, created_at, release_url, prerelease, from_mise, sort_order)
    VALUES ${values}
    ON CONFLICT(tool_id, version) DO UPDATE SET
      created_at = COALESCE(excluded.created_at, versions.created_at),
      release_url = COALESCE(excluded.release_url, versions.release_url),
      prerelease = excluded.prerelease,
      from_mise = 1,
      sort_order = COALESCE(excluded.sort_order, versions.sort_order)
    WHERE (versions.created_at, versions.release_url, versions.prerelease, versions.from_mise, versions.sort_order)
      IS NOT (COALESCE(excluded.created_at, versions.created_at),
              COALESCE(excluded.release_url, versions.release_url),
              excluded.prerelease, 1, COALESCE(excluded.sort_order, versions.sort_order))
  `)
    .bind(
      ...rows.flatMap(({ toolId, data: v }) => [
        toolId,
        v.version,
        v.created_at || null,
        v.release_url || null,
        v.prerelease === true ? 1 : 0,
        v.sort_order ?? null,
      ]),
    );
}

export async function upsertVersions(db: D1Database, rows: VersionRow[]) {
  let changed = 0;
  const batchSize = STATEMENTS_PER_BATCH * ROWS_PER_STATEMENT;
  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = [];
    for (
      let i = start;
      i < Math.min(start + batchSize, rows.length);
      i += ROWS_PER_STATEMENT
    ) {
      batch.push(statement(db, rows.slice(i, i + ROWS_PER_STATEMENT)));
    }
    const results = await db.batch(batch);
    for (const result of results) {
      if (!result.success) throw new Error("Version upsert failed");
      changed += result.meta.changes;
    }
  }
  return changed;
}
