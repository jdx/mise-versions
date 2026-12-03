// Analytics database migrations
import type { drizzle } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";

type AnalyticsDb = ReturnType<typeof drizzle>;

interface AnalyticsMigration {
  id: number;
  name: string;
  up: (db: AnalyticsDb) => Promise<void>;
}

const analyticsMigrations: AnalyticsMigration[] = [
  {
    id: 1,
    name: "backfill_prerelease_flags",
    async up(db) {
      await db.run(sql`
        UPDATE versions
        SET prerelease = 1
        WHERE prerelease = 0
          AND (
            version GLOB '*-M[0-9]*'
            OR version GLOB '*-RC[0-9]*'
            OR lower(version) GLOB '*-m[0-9]*'
            OR lower(version) GLOB '*-rc[0-9]*'
            OR lower(version) LIKE '%-alpha%'
            OR lower(version) LIKE '%-beta%'
            OR lower(version) LIKE '%-dev%'
            OR lower(version) LIKE '%-milestone%'
            OR lower(version) LIKE '%-nightly%'
            OR lower(version) LIKE '%-pre%'
            OR lower(version) LIKE '%-preview%'
            OR lower(version) LIKE '%-snapshot%'
            OR lower(version) LIKE '%-canary%'
          )
      `);
    },
  },
  // Migrations 2, 4, and 5 read or reshaped the retired raw `downloads`,
  // `downloads_daily`, and `version_requests` tables. They stay as no-ops so
  // their ids remain reserved: existing databases already recorded them in
  // analytics_migrations, and new databases record them without touching
  // tables that no longer exist. Summaries are rebuilt from the daily rollups
  // by the scheduled maintenance scripts.
  {
    id: 2,
    name: "populate_download_summaries",
    async up() {},
  },
  {
    id: 3,
    name: "populate_hot_ui_summaries",
    async up(db) {
      const LOOKBACK_DAYS = 30;
      const SPARKLINE_DAYS = 13;
      const MIN_DOWNLOADS = 500;
      const now = Math.floor(Date.now() / 1000);
      const thirtyDaysAgo = new Date((now - LOOKBACK_DAYS * 86400) * 1000)
        .toISOString()
        .split("T")[0];
      const today = new Date(now * 1000).toISOString().split("T")[0];
      const updatedAt = new Date().toISOString();
      const lookupDates = Array.from(
        { length: LOOKBACK_DAYS },
        (_, index) =>
          new Date((now - (index + 1) * 86400) * 1000)
            .toISOString()
            .split("T")[0],
      );
      const sparklineDates = lookupDates.slice(0, SPARKLINE_DAYS).reverse();

      await db.run(sql`
        INSERT OR REPLACE INTO backend_tool_summaries (
          backend_type,
          tool_count,
          updated_at
        )
        SELECT
          SUBSTR(value, 1, INSTR(value || ':', ':') - 1) AS backend_type,
          COUNT(DISTINCT tools.id) AS tool_count,
          ${updatedAt}
        FROM tools, json_each(backends)
        WHERE latest_version IS NOT NULL
          AND backends IS NOT NULL
        GROUP BY backend_type
      `);

      const backendRows = await db.get<{ count: number }>(sql`
        SELECT COUNT(*) AS count
        FROM backend_tool_summaries
        WHERE updated_at = ${updatedAt}
      `);
      if ((backendRows?.count ?? 0) > 0) {
        await db.run(sql`
          DELETE FROM backend_tool_summaries
          WHERE updated_at != ${updatedAt}
        `);
      }

      const dailyData = await db.all<{
        tool_id: number;
        downloads_30d: number;
        date: string;
        downloads: number;
      }>(sql`
        WITH candidates AS (
          SELECT
            daily_tool_stats.tool_id,
            SUM(daily_tool_stats.downloads) AS downloads_30d
          FROM daily_tool_stats
            INNER JOIN tools ON daily_tool_stats.tool_id = tools.id
          WHERE
            daily_tool_stats.date >= ${thirtyDaysAgo}
            AND daily_tool_stats.date < ${today}
            AND tools.latest_version IS NOT NULL
          GROUP BY daily_tool_stats.tool_id
          HAVING SUM(daily_tool_stats.downloads) >= ${MIN_DOWNLOADS}
        )
        SELECT
          daily_tool_stats.tool_id,
          candidates.downloads_30d,
          daily_tool_stats.date,
          daily_tool_stats.downloads
        FROM daily_tool_stats
          INNER JOIN candidates ON daily_tool_stats.tool_id = candidates.tool_id
        WHERE
          daily_tool_stats.date >= ${thirtyDaysAgo}
          AND daily_tool_stats.date < ${today}
        ORDER BY daily_tool_stats.date
      `);

      const toolData = new Map<
        number,
        { total: number; daily: Map<string, number> }
      >();
      for (const row of dailyData) {
        if (!toolData.has(row.tool_id)) {
          toolData.set(row.tool_id, {
            total: row.downloads_30d,
            daily: new Map(),
          });
        }
        toolData.get(row.tool_id)!.daily.set(row.date, row.downloads);
      }

      let trendingRows = 0;
      for (const [toolId, data] of toolData) {
        const dailyValues = lookupDates.map(
          (date) => data.daily.get(date) ?? 0,
        );
        const mean =
          dailyValues.reduce((sum, value) => sum + value, 0) /
          dailyValues.length;
        const variance =
          dailyValues.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
          dailyValues.length;
        const stddev = Math.sqrt(variance);
        if (stddev === 0) continue;

        const recentAvg =
          (dailyValues[0] + dailyValues[1] + dailyValues[2]) / 3;
        const dailyBoost = (recentAvg - mean) / stddev;
        const sparkline = sparklineDates.map(
          (date) => data.daily.get(date) ?? 0,
        );

        await db.run(sql`
          INSERT OR REPLACE INTO trending_tool_summaries (
            tool_id,
            downloads_30d,
            daily_boost,
            trending_score,
            sparkline,
            updated_at
          )
          VALUES (
            ${toolId},
            ${data.total},
            ${dailyBoost},
            ${dailyBoost},
            ${JSON.stringify(sparkline)},
            ${updatedAt}
          )
        `);
        trendingRows++;
      }

      if (trendingRows > 0) {
        await db.run(sql`
          DELETE FROM trending_tool_summaries
          WHERE updated_at != ${updatedAt}
        `);
      }
    },
  },
  {
    id: 4,
    name: "version_requests_day_unique_index",
    async up() {},
  },
  {
    id: 5,
    name: "downloads_day_unique_index",
    async up() {},
  },
];

async function runAnalyticsDataMigrations(db: AnalyticsDb): Promise<void> {
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS analytics_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);

  const appliedMigrations = await db.all(sql`
    SELECT id FROM analytics_migrations ORDER BY id
  `);
  const appliedIds = new Set(appliedMigrations.map((m: any) => m.id));

  for (const migration of analyticsMigrations) {
    if (appliedIds.has(migration.id)) {
      continue;
    }

    console.log(
      `Applying analytics migration ${migration.id}: ${migration.name}`,
    );
    await migration.up(db);
    await db.run(sql`
      INSERT INTO analytics_migrations (id, name, applied_at)
      VALUES (${migration.id}, ${migration.name}, ${new Date().toISOString()})
    `);
  }
}

// Rollups computed from Cloudflare Logpush http_requests logs by
// scripts/refresh-logpush-analytics-direct.js. They mirror daily_combined_stats,
// daily_mau_stats, and the daily_* download rollups. The site reads the DAU/MAU
// tables, and scripts/refresh-download-rollups-direct.js adds the download
// tables into daily_* from LOGPUSH_CUTOVER_DATE on.
async function createLogpushShadowTables(db: AnalyticsDb): Promise<void> {
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_dau (
      date TEXT PRIMARY KEY,
      unique_users INTEGER NOT NULL,
      mise_requests INTEGER NOT NULL,
      ci_requests INTEGER NOT NULL,
      log_lines INTEGER NOT NULL,
      first_event_at TEXT,
      last_event_at TEXT,
      updated_at TEXT NOT NULL
    )
  `);
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_mau (
      date TEXT PRIMARY KEY,
      mau INTEGER NOT NULL,
      days_covered INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  // DAU and MAU counting only mise releases that mark CI in their user agent
  // (2026.10.11 and later), whose CI machines are left out. Older releases
  // cannot be told apart from CI, so they are not counted here at all.
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_marked_dau (
      date TEXT PRIMARY KEY,
      unique_users INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_marked_mau (
      date TEXT PRIMARY KEY,
      mau INTEGER NOT NULL,
      days_covered INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_stats (
      date TEXT PRIMARY KEY,
      total_downloads INTEGER NOT NULL,
      unique_users INTEGER NOT NULL
    )
  `);
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_tool_stats (
      date TEXT NOT NULL,
      tool_id INTEGER NOT NULL,
      downloads INTEGER NOT NULL,
      unique_users INTEGER NOT NULL,
      PRIMARY KEY (date, tool_id)
    )
  `);
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_backend_stats (
      date TEXT NOT NULL,
      backend_type TEXT NOT NULL,
      downloads INTEGER NOT NULL,
      unique_users INTEGER NOT NULL,
      PRIMARY KEY (date, backend_type)
    )
  `);
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_tool_backend_stats (
      date TEXT NOT NULL,
      tool_id INTEGER NOT NULL,
      backend_type TEXT NOT NULL,
      downloads INTEGER NOT NULL,
      PRIMARY KEY (date, tool_id, backend_type)
    )
  `);
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_tool_version_stats (
      date TEXT NOT NULL,
      tool_id INTEGER NOT NULL,
      version TEXT NOT NULL,
      downloads INTEGER NOT NULL,
      PRIMARY KEY (date, tool_id, version)
    )
  `);
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_tool_platform_stats (
      date TEXT NOT NULL,
      tool_id INTEGER NOT NULL,
      platform_id INTEGER NOT NULL,
      downloads INTEGER NOT NULL,
      PRIMARY KEY (date, tool_id, platform_id)
    )
  `); // Tool lookups (scripts/lib/tool-lookups.js): distinct non-CI machines per
  // tool that fetched its version list, GitHub mirror data or (java)
  // mise-java metadata. beacon_client_users counts only mise releases that
  // also send the install beacon, for comparing with logpush_daily_tool_stats.
  // A row in logpush_daily_lookup_stats marks a day as complete.
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_tool_lookups (
      date TEXT NOT NULL,
      tool_id INTEGER NOT NULL,
      unique_users INTEGER NOT NULL,
      beacon_client_users INTEGER NOT NULL,
      requests INTEGER NOT NULL,
      PRIMARY KEY (date, tool_id)
    )
  `);
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_tool_lookup_platforms (
      date TEXT NOT NULL,
      tool_id INTEGER NOT NULL,
      platform_id INTEGER NOT NULL,
      unique_users INTEGER NOT NULL,
      PRIMARY KEY (date, tool_id, platform_id)
    )
  `);
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS logpush_daily_lookup_stats (
      date TEXT PRIMARY KEY,
      unique_users INTEGER NOT NULL,
      requests INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
}

// Requests for mise's own release files on mise.jdx.dev / mise.en.dev, per
// UTC day and release folder, from the same Logpush rollup
// (scripts/lib/mise-release-downloads.js). jdx/mise reads them through
// GET /api/mise-releases/downloads to prune release folders nobody downloads.
// A row in mise_release_download_days marks a day as fully covered; daily rows
// for a day without one (partial logs, or a rewrite in progress) are ignored.
async function createMiseReleaseDownloadTables(db: AnalyticsDb): Promise<void> {
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS mise_release_download_days (
      date TEXT PRIMARY KEY,
      binary_requests INTEGER NOT NULL,
      other_requests INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS mise_release_daily_downloads (
      date TEXT NOT NULL,
      version TEXT NOT NULL,
      binary_requests INTEGER NOT NULL,
      other_requests INTEGER NOT NULL,
      PRIMARY KEY (date, version)
    )
  `);
}

export async function runAnalyticsMigrations(db: AnalyticsDb): Promise<void> {
  console.log("Running analytics database migrations...");

  // Dimension tables. Raw download and version-request events live in
  // Analytics Engine; scheduled rollups resolve names back to these ids.
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS tools (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    )
  `);

  await db.run(sql`
    CREATE TABLE IF NOT EXISTS backends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full TEXT NOT NULL UNIQUE
    )
  `);

  await db.run(sql`
    CREATE TABLE IF NOT EXISTS platforms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      os TEXT,
      arch TEXT,
      UNIQUE(os, arch)
    )
  `);

  // Create rollup tables for fast queries
  // Check if daily_tool_stats needs to be recreated (missing PRIMARY KEY)
  const toolStatsInfo = await db.all(sql`PRAGMA table_info(daily_tool_stats)`);
  const needsRecreate =
    toolStatsInfo.length === 0 || !toolStatsInfo.some((col: any) => col.pk > 0);

  if (needsRecreate) {
    console.log(
      "Creating/recreating rollup tables with correct PRIMARY KEY constraints...",
    );

    await db.run(sql`DROP TABLE IF EXISTS daily_stats`);
    await db.run(sql`
      CREATE TABLE daily_stats (
        date TEXT PRIMARY KEY,
        total_downloads INTEGER NOT NULL,
        unique_users INTEGER NOT NULL
      )
    `);

    await db.run(sql`DROP TABLE IF EXISTS daily_tool_stats`);
    await db.run(sql`
      CREATE TABLE daily_tool_stats (
        date TEXT NOT NULL,
        tool_id INTEGER NOT NULL,
        downloads INTEGER NOT NULL,
        unique_users INTEGER NOT NULL,
        PRIMARY KEY (date, tool_id)
      )
    `);

    await db.run(sql`DROP TABLE IF EXISTS daily_backend_stats`);
    await db.run(sql`
      CREATE TABLE daily_backend_stats (
        date TEXT NOT NULL,
        backend_type TEXT NOT NULL,
        downloads INTEGER NOT NULL,
        unique_users INTEGER NOT NULL,
        PRIMARY KEY (date, backend_type)
      )
    `);
  }

  // Create indices for rollup tables
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_daily_tool_stats_tool ON daily_tool_stats(tool_id)`,
  );
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_daily_tool_stats_date ON daily_tool_stats(date)`,
  );
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_daily_tool_stats_date_tool_downloads ON daily_tool_stats(date, tool_id, downloads)`,
  );
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_daily_tool_stats_tool_date ON daily_tool_stats(tool_id, date)`,
  );
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_daily_backend_stats_type ON daily_backend_stats(backend_type)`,
  );
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_daily_backend_stats_date ON daily_backend_stats(date)`,
  );

  // Create daily_version_stats rollup table
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS daily_version_stats (
      date TEXT PRIMARY KEY,
      total_requests INTEGER NOT NULL,
      unique_users INTEGER NOT NULL
    )
  `);

  // Add metadata columns to tools table if they don't exist
  const toolsColumns = await db.all(sql`PRAGMA table_info(tools)`);
  const existingToolsCols = new Set(
    (toolsColumns as any[]).map((col: any) => col.name),
  );

  const toolsMetadataCols = [
    { name: "latest_version", type: "TEXT" },
    { name: "latest_stable_version", type: "TEXT" },
    { name: "version_count", type: "INTEGER DEFAULT 0" },
    { name: "last_updated", type: "TEXT" },
    { name: "description", type: "TEXT" },
    { name: "github", type: "TEXT" },
    { name: "homepage", type: "TEXT" },
    { name: "repo_url", type: "TEXT" },
    { name: "license", type: "TEXT" },
    { name: "backends", type: "TEXT" }, // JSON array
    { name: "authors", type: "TEXT" }, // JSON array
    { name: "security", type: "TEXT" }, // JSON array
    { name: "package_urls", type: "TEXT" }, // JSON object
    { name: "aqua_link", type: "TEXT" },
    { name: "metadata_updated_at", type: "TEXT" },
  ];

  for (const col of toolsMetadataCols) {
    if (!existingToolsCols.has(col.name)) {
      console.log(`Adding ${col.name} column to tools table...`);
      await db.run(
        sql.raw(`ALTER TABLE tools ADD COLUMN ${col.name} ${col.type}`),
      );
    }
  }

  // Ensure backends column has no NULLs (use empty JSON array as default)
  await db.run(sql`UPDATE tools SET backends = '[]' WHERE backends IS NULL`);

  // Create versions table for storing tool version data
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool_id INTEGER NOT NULL,
      version TEXT NOT NULL,
      created_at TEXT,
      release_url TEXT,
      FOREIGN KEY (tool_id) REFERENCES tools(id),
      UNIQUE(tool_id, version)
    )
  `);

  // Create indices for versions table
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_versions_tool_id ON versions(tool_id)`,
  );

  // Add from_mise column to versions table (1 = from mise ls-remote, 0 = from user tracking)
  const versionsColumns = await db.all(sql`PRAGMA table_info(versions)`);
  const hasFromMise = versionsColumns.some(
    (col: any) => col.name === "from_mise",
  );
  if (!hasFromMise) {
    console.log("Adding from_mise column to versions table...");
    await db.run(
      sql`ALTER TABLE versions ADD COLUMN from_mise INTEGER DEFAULT 1`,
    );
    // Set existing versions as from_mise since they came from the sync script
    await db.run(
      sql`UPDATE versions SET from_mise = 1 WHERE from_mise IS NULL`,
    );
  }

  // Add sort_order column to versions table for preserving TOML file order
  const hasSortOrder = versionsColumns.some(
    (col: any) => col.name === "sort_order",
  );
  if (!hasSortOrder) {
    console.log("Adding sort_order column to versions table...");
    await db.run(sql`ALTER TABLE versions ADD COLUMN sort_order INTEGER`);
    // Initialize sort_order based on existing id order
    await db.run(sql`
      UPDATE versions SET sort_order = (
        SELECT COUNT(*) FROM versions v2
        WHERE v2.tool_id = versions.tool_id AND v2.id <= versions.id
      ) - 1
    `);
  }
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_versions_tool_mise_order ON versions(tool_id, from_mise, sort_order, id)`,
  );

  // Add prerelease column to versions table (1 = upstream marked prerelease,
  // 0 = stable / unknown). Stored as INTEGER to match the rest of the schema's
  // boolean-as-int convention. Defaults to 0 for existing rows; the sync
  // script will refresh values on the next run for tools that emit the flag.
  const hasPrerelease = versionsColumns.some(
    (col: any) => col.name === "prerelease",
  );
  if (!hasPrerelease) {
    console.log("Adding prerelease column to versions table...");
    await db.run(
      sql`ALTER TABLE versions ADD COLUMN prerelease INTEGER NOT NULL DEFAULT 0`,
    );
  }
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_versions_tool_mise_prerelease_order ON versions(tool_id, from_mise, prerelease, sort_order, id)`,
  );

  // Create version_updates table for tracking when new versions are discovered
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS version_updates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      tool_id INTEGER NOT NULL,
      versions_added INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (tool_id) REFERENCES tools(id),
      UNIQUE(date, tool_id)
    )
  `);
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_version_updates_date ON version_updates(date)`,
  );
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_version_updates_tool_id ON version_updates(tool_id)`,
  );

  // Create daily_combined_stats table for combined DAU (downloads + version requests)
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS daily_combined_stats (
      date TEXT PRIMARY KEY,
      unique_users INTEGER NOT NULL
    )
  `);

  // Create daily_mau_stats table for trailing 30-day MAU per date
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS daily_mau_stats (
      date TEXT PRIMARY KEY,
      mau INTEGER NOT NULL
    )
  `);

  // Create daily_tool_backend_stats table for top tools by backend queries
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS daily_tool_backend_stats (
      date TEXT NOT NULL,
      tool_id INTEGER NOT NULL,
      backend_type TEXT NOT NULL,
      downloads INTEGER NOT NULL,
      PRIMARY KEY (date, tool_id, backend_type)
    )
  `);
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_daily_tool_backend_stats_date ON daily_tool_backend_stats(date)`,
  );
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_daily_tool_backend_stats_backend ON daily_tool_backend_stats(backend_type)`,
  );

  await db.run(sql`
    CREATE TABLE IF NOT EXISTS daily_tool_version_stats (
      date TEXT NOT NULL,
      tool_id INTEGER NOT NULL,
      version TEXT NOT NULL,
      downloads INTEGER NOT NULL,
      PRIMARY KEY (date, tool_id, version)
    )
  `);
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_daily_tool_version_stats_tool ON daily_tool_version_stats(tool_id)`,
  );

  await db.run(sql`
    CREATE TABLE IF NOT EXISTS daily_tool_platform_stats (
      date TEXT NOT NULL,
      tool_id INTEGER NOT NULL,
      platform_id INTEGER NOT NULL,
      downloads INTEGER NOT NULL,
      PRIMARY KEY (date, tool_id, platform_id)
    )
  `);
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_daily_tool_platform_stats_tool ON daily_tool_platform_stats(tool_id)`,
  );

  // Summary tables for hot read paths. These are maintained by scheduled
  // rollups and let UI requests avoid scanning the daily rollup tables.
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS tool_download_summaries (
      tool_id INTEGER PRIMARY KEY,
      downloads_30d INTEGER NOT NULL DEFAULT 0,
      downloads_all_time INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (tool_id) REFERENCES tools(id)
    )
  `);
  await db.run(sql`
    CREATE INDEX IF NOT EXISTS idx_tool_download_summaries_30d
    ON tool_download_summaries(downloads_30d DESC, tool_id)
  `);

  await db.run(sql`
    CREATE TABLE IF NOT EXISTS tool_platform_download_summaries (
      tool_id INTEGER NOT NULL,
      platform_id INTEGER NOT NULL,
      downloads_all_time INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (tool_id, platform_id),
      FOREIGN KEY (tool_id) REFERENCES tools(id)
    )
  `);
  await db.run(sql`
    CREATE INDEX IF NOT EXISTS idx_tool_platform_download_summaries_platform
    ON tool_platform_download_summaries(platform_id)
  `);

  await db.run(sql`
    CREATE TABLE IF NOT EXISTS tool_version_download_summaries (
      tool_id INTEGER NOT NULL,
      version TEXT NOT NULL,
      downloads_all_time INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (tool_id, version),
      FOREIGN KEY (tool_id) REFERENCES tools(id)
    )
  `);
  await db.run(sql`
    CREATE INDEX IF NOT EXISTS idx_tool_version_download_summaries_tool_downloads
    ON tool_version_download_summaries(tool_id, downloads_all_time DESC)
  `);

  await db.run(sql`
    CREATE TABLE IF NOT EXISTS backend_tool_summaries (
      backend_type TEXT PRIMARY KEY,
      tool_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `);
  await db.run(sql`
    CREATE INDEX IF NOT EXISTS idx_backend_tool_summaries_count
    ON backend_tool_summaries(tool_count DESC, backend_type)
  `);

  await db.run(sql`
    CREATE TABLE IF NOT EXISTS trending_tool_summaries (
      tool_id INTEGER PRIMARY KEY,
      downloads_30d INTEGER NOT NULL DEFAULT 0,
      daily_boost REAL NOT NULL DEFAULT 0,
      trending_score REAL NOT NULL DEFAULT 0,
      sparkline TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (tool_id) REFERENCES tools(id)
    )
  `);
  await db.run(sql`
    CREATE INDEX IF NOT EXISTS idx_trending_tool_summaries_score
    ON trending_tool_summaries(trending_score DESC, tool_id)
  `);

  await createLogpushShadowTables(db);
  await createMiseReleaseDownloadTables(db);

  await runAnalyticsDataMigrations(db);

  console.log("Analytics migrations completed");
}
