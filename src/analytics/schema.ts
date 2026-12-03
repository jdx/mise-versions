// Analytics schema - normalized tables for download tracking
import {
  sqliteTable,
  text,
  integer,
  real,
  primaryKey,
} from "drizzle-orm/sqlite-core";

// Tools lookup table
export const tools = sqliteTable("tools", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
});

// Backends lookup table (full backend identifiers like "aqua:nektos/act")
export const backends = sqliteTable("backends", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  full: text("full").notNull().unique(), // e.g., "aqua:nektos/act", "core:node"
});

// Platforms lookup table (os + arch combinations)
export const platforms = sqliteTable("platforms", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  os: text("os"),
  arch: text("arch"),
});

// Rollup tables for fast queries

// Global daily stats (for MAU/DAU)
export const dailyStats = sqliteTable("daily_stats", {
  date: text("date").primaryKey(), // YYYY-MM-DD
  total_downloads: integer("total_downloads").notNull(),
  unique_users: integer("unique_users").notNull(), // DAU
});

// Per-tool daily stats (for 30-day download counts)
export const dailyToolStats = sqliteTable("daily_tool_stats", {
  date: text("date").notNull(),
  tool_id: integer("tool_id").notNull(),
  downloads: integer("downloads").notNull(),
  unique_users: integer("unique_users").notNull(),
});

// Per-backend daily stats (for backend charts)
export const dailyBackendStats = sqliteTable("daily_backend_stats", {
  date: text("date").notNull(),
  backend_type: text("backend_type").notNull(), // "aqua", "core", etc.
  downloads: integer("downloads").notNull(),
  unique_users: integer("unique_users").notNull(),
});

// Daily stats for version requests (for mise DAU/MAU)
export const dailyVersionStats = sqliteTable("daily_version_stats", {
  date: text("date").primaryKey(), // YYYY-MM-DD
  total_requests: integer("total_requests").notNull(),
  unique_users: integer("unique_users").notNull(), // DAU
});

// Version updates tracking (when new tool versions are discovered)
export const versionUpdates = sqliteTable("version_updates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  date: text("date").notNull(), // YYYY-MM-DD
  tool_id: integer("tool_id").notNull(),
  versions_added: integer("versions_added").notNull().default(1),
});

// Daily combined stats - unique users across downloads + version requests (deduplicated)
export const dailyCombinedStats = sqliteTable("daily_combined_stats", {
  date: text("date").primaryKey(), // YYYY-MM-DD
  unique_users: integer("unique_users").notNull(), // Combined DAU
});

// Daily MAU stats - stores trailing 30-day MAU for each date
// This allows showing historical MAU trends on charts
export const dailyMauStats = sqliteTable("daily_mau_stats", {
  date: text("date").primaryKey(), // YYYY-MM-DD
  mau: integer("mau").notNull(), // 30-day trailing unique users as of this date
});

// Logpush shadow audience rollups, written by
// scripts/refresh-logpush-analytics-direct.js from Cloudflare Logpush logs.
// They count every non-CI mise client, including ones that only fetch static
// assets, and replace daily_combined_stats/daily_mau_stats where present.
export const logpushDailyDau = sqliteTable("logpush_daily_dau", {
  date: text("date").primaryKey(), // YYYY-MM-DD
  unique_users: integer("unique_users").notNull(),
  mise_requests: integer("mise_requests").notNull(),
  ci_requests: integer("ci_requests").notNull(),
  log_lines: integer("log_lines").notNull(),
  first_event_at: text("first_event_at"),
  last_event_at: text("last_event_at"),
  updated_at: text("updated_at").notNull(),
});

export const logpushDailyMau = sqliteTable("logpush_daily_mau", {
  date: text("date").primaryKey(), // YYYY-MM-DD
  mau: integer("mau").notNull(),
  days_covered: integer("days_covered").notNull(), // of the 30-day window
  updated_at: text("updated_at").notNull(),
});

// DAU and MAU of mise releases that mark CI (2026.10.11 and later) only.
export const logpushDailyMarkedDau = sqliteTable("logpush_daily_marked_dau", {
  date: text("date").primaryKey(), // YYYY-MM-DD
  unique_users: integer("unique_users").notNull(),
  updated_at: text("updated_at").notNull(),
});

export const logpushDailyMarkedMau = sqliteTable("logpush_daily_marked_mau", {
  date: text("date").primaryKey(), // YYYY-MM-DD
  mau: integer("mau").notNull(),
  days_covered: integer("days_covered").notNull(), // of the 30-day window
  updated_at: text("updated_at").notNull(),
});

// Per-tool per-backend daily stats (for top tools by backend queries)
export const dailyToolBackendStats = sqliteTable(
  "daily_tool_backend_stats",
  {
    date: text("date").notNull(),
    tool_id: integer("tool_id").notNull(),
    backend_type: text("backend_type").notNull(), // "aqua", "core", etc.
    downloads: integer("downloads").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.date, table.tool_id, table.backend_type],
    }),
  ],
);

export const dailyToolVersionStats = sqliteTable(
  "daily_tool_version_stats",
  {
    date: text("date").notNull(),
    tool_id: integer("tool_id").notNull(),
    version: text("version").notNull(),
    downloads: integer("downloads").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.date, table.tool_id, table.version],
    }),
  ],
);

export const dailyToolPlatformStats = sqliteTable(
  "daily_tool_platform_stats",
  {
    date: text("date").notNull(),
    tool_id: integer("tool_id").notNull(),
    platform_id: integer("platform_id").notNull(), // 0 represents unknown
    downloads: integer("downloads").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.date, table.tool_id, table.platform_id],
    }),
  ],
);

// Per-tool summary stats for hot UI queries. These are refreshed by scheduled
// rollups so request paths do not need to scan the daily rollup tables.
export const toolDownloadSummaries = sqliteTable("tool_download_summaries", {
  tool_id: integer("tool_id").primaryKey(),
  downloads_30d: integer("downloads_30d").notNull(),
  downloads_all_time: integer("downloads_all_time").notNull(),
  updated_at: text("updated_at").notNull(),
});

export const toolPlatformDownloadSummaries = sqliteTable(
  "tool_platform_download_summaries",
  {
    tool_id: integer("tool_id").notNull(),
    platform_id: integer("platform_id").notNull(), // 0 represents unknown
    downloads_all_time: integer("downloads_all_time").notNull(),
  },
);

export const toolVersionDownloadSummaries = sqliteTable(
  "tool_version_download_summaries",
  {
    tool_id: integer("tool_id").notNull(),
    version: text("version").notNull(),
    downloads_all_time: integer("downloads_all_time").notNull(),
  },
);

export const backendToolSummaries = sqliteTable("backend_tool_summaries", {
  backend_type: text("backend_type").primaryKey(),
  tool_count: integer("tool_count").notNull(),
  updated_at: text("updated_at").notNull(),
});

export const trendingToolSummaries = sqliteTable("trending_tool_summaries", {
  tool_id: integer("tool_id")
    .primaryKey()
    .references(() => tools.id),
  downloads_30d: integer("downloads_30d").notNull(),
  daily_boost: real("daily_boost").notNull(),
  trending_score: real("trending_score").notNull(),
  sparkline: text("sparkline").notNull(),
  updated_at: text("updated_at").notNull(),
});
