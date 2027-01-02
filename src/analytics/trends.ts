// Trend and growth analysis functions
import type { drizzle } from "drizzle-orm/d1";
import { sql, eq, and } from "drizzle-orm";
import {
  tools,
  dailyToolStats,
  dailyToolVersionStats,
  dailyCombinedStats,
  dailyMauStats,
  logpushDailyDau,
  logpushDailyMau,
  logpushDailyMarkedMau,
} from "./schema.js";
import {
  LOGPUSH_MAU_WINDOW_DAYS,
  mergeAudienceRows,
  trimPendingRollups,
} from "./daily-series.js";
import { isLogpushDayIncomplete, logpushMauWindow } from "./logpush-gaps.js";
import { completeDaysSum, periodGrowth } from "./period-growth.js";
import type { AnalyticsEngineSqlConfig } from "./analytics-engine.js";

interface TrendsOptions {
  analyticsEngine?: AnalyticsEngineSqlConfig;
}

export function createTrendsFunctions(
  db: ReturnType<typeof drizzle>,
  _options: TrendsOptions = {},
) {
  return {
    // Get DAU and rolling MAU history for the last N days
    async getDAUMAUHistory(days: number = 30) {
      const now = Math.floor(Date.now() / 1000);
      const today = new Date(now * 1000).toISOString().split("T")[0];
      const startDate = new Date((now - days * 86400) * 1000)
        .toISOString()
        .split("T")[0];

      const dauResults = await db
        .select({
          date: dailyCombinedStats.date,
          dau: dailyCombinedStats.unique_users,
        })
        .from(dailyCombinedStats)
        .where(
          and(
            sql`${dailyCombinedStats.date} >= ${startDate}`,
            sql`${dailyCombinedStats.date} < ${today}`,
          ),
        )
        .orderBy(dailyCombinedStats.date)
        .all();

      const mauResults = await db
        .select({
          date: dailyMauStats.date,
          mau: dailyMauStats.mau,
        })
        .from(dailyMauStats)
        .where(
          and(
            sql`${dailyMauStats.date} >= ${startDate}`,
            sql`${dailyMauStats.date} < ${today}`,
          ),
        )
        .orderBy(dailyMauStats.date)
        .all();

      const logpushDauResults = await db
        .select({
          date: logpushDailyDau.date,
          dau: logpushDailyDau.unique_users,
        })
        .from(logpushDailyDau)
        .where(
          and(
            sql`${logpushDailyDau.date} >= ${startDate}`,
            sql`${logpushDailyDau.date} < ${today}`,
          ),
        )
        .all();

      const logpushMauResults = await db
        .select({
          date: logpushDailyMau.date,
          mau: logpushDailyMau.mau,
          days_covered: logpushDailyMau.days_covered,
        })
        .from(logpushDailyMau)
        .where(
          and(
            sql`${logpushDailyMau.date} >= ${startDate}`,
            sql`${logpushDailyMau.date} < ${today}`,
          ),
        )
        .all();

      // MAU of mise releases that mark CI in their user agent (2026.10.11 and
      // later), without their CI machines. Older releases count CI machines as
      // users, so this is far closer to the people count; it still holds some CI
      // that the marker misses (see MauHistory.astro).
      // Only full windows: a partial one counts too few days to compare. Days
      // whose logs are known to be lost don't count against a window, as for
      // the MAU above; mau_incomplete marks those.
      const markedMauResults = await db
        .select({
          date: logpushDailyMarkedMau.date,
          mau: logpushDailyMarkedMau.mau,
          days_covered: logpushDailyMarkedMau.days_covered,
        })
        .from(logpushDailyMarkedMau)
        .where(
          and(
            sql`${logpushDailyMarkedMau.date} >= ${startDate}`,
            sql`${logpushDailyMarkedMau.date} < ${today}`,
          ),
        )
        .all();
      const markedMauMap = new Map(
        markedMauResults
          .filter(
            (r) =>
              r.days_covered + logpushMauWindow(r.date).missingDays >=
              LOGPUSH_MAU_WINDOW_DAYS,
          )
          .map((r) => [r.date, r.mau]),
      );

      // Where Logpush took over, so older Analytics Engine rows only fill in
      // the dates before it (see mergeAudienceRows).
      const [dauStart, mauStart] = await Promise.all([
        db
          .select({ date: sql<string | null>`min(${logpushDailyDau.date})` })
          .from(logpushDailyDau)
          .get(),
        db
          .select({ date: sql<string | null>`min(${logpushDailyMau.date})` })
          .from(logpushDailyMau)
          .where(
            sql`${logpushDailyMau.days_covered} >= ${LOGPUSH_MAU_WINDOW_DAYS}`,
          )
          .get(),
      ]);

      const { dau: dauMap, mau: mauMap } = mergeAudienceRows(
        { dau: dauResults, mau: mauResults },
        { dau: logpushDauResults, mau: logpushMauResults },
        { dau: dauStart?.date ?? null, mau: mauStart?.date ?? null },
      );

      const dailyData: Array<{
        date: string;
        dau: number;
        mau: number;
        marked_mau: number | null;
        // False when the day has no DAU, or only one counted from part of
        // the day's logs, which is too low to chart.
        dau_available: boolean;
        // Logs are missing for part of the 30 days, so MAU is a bit too low.
        mau_incomplete: boolean;
      }> = [];
      for (let i = days - 1; i >= 1; i--) {
        const dayTimestamp = now - i * 86400;
        const date = new Date(dayTimestamp * 1000).toISOString().split("T")[0];
        dailyData.push({
          date,
          dau: dauMap.get(date) ?? 0,
          dau_available: dauMap.has(date) && !isLogpushDayIncomplete(date),
          mau: mauMap.get(date) ?? 0,
          mau_incomplete: logpushMauWindow(date).incomplete,
          marked_mau: markedMauMap.get(date) ?? null,
        });
      }

      const rolledUp = trimPendingRollups(
        dailyData,
        (date) => dauMap.has(date) && mauMap.has(date),
      );

      // No writer produces a row for the current UTC day any more, and a row
      // left over from before that rule would hold a partial count, so the
      // newest complete day is the snapshot.
      const currentMAU =
        [...rolledUp].reverse().find((d) => d.mau > 0)?.mau ?? 0;

      return {
        daily: rolledUp,
        current_mau: currentMAU,
      };
    },

    // Get version trends for a specific tool
    async getVersionTrends(toolName: string, days: number = 30) {
      const toolRecord = await db
        .select({ id: tools.id })
        .from(tools)
        .where(eq(tools.name, toolName))
        .get();

      if (!toolRecord) {
        return { versions: [], timeline: [] };
      }

      const now = Math.floor(Date.now() / 1000);
      const startDate = new Date((now - days * 86400) * 1000)
        .toISOString()
        .split("T")[0];

      const versionData = await db
        .select({
          version: dailyToolVersionStats.version,
          count: sql<number>`sum(${dailyToolVersionStats.downloads})`,
        })
        .from(dailyToolVersionStats)
        .where(
          and(
            eq(dailyToolVersionStats.tool_id, toolRecord.id),
            sql`${dailyToolVersionStats.date} >= ${startDate}`,
          ),
        )
        .groupBy(dailyToolVersionStats.version)
        .orderBy(sql`sum(${dailyToolVersionStats.downloads}) DESC`)
        .all();

      const totalDownloads = versionData.reduce((sum, v) => sum + v.count, 0);

      const versions = versionData.slice(0, 20).map((v) => {
        const share = totalDownloads > 0 ? (v.count / totalDownloads) * 100 : 0;
        return {
          version: v.version,
          downloads: v.count,
          share,
          trend: "stable" as "growing" | "declining" | "stable",
        };
      });

      const dailyData = await db
        .select({
          date: dailyToolVersionStats.date,
          version: dailyToolVersionStats.version,
          count: dailyToolVersionStats.downloads,
        })
        .from(dailyToolVersionStats)
        .where(
          and(
            eq(dailyToolVersionStats.tool_id, toolRecord.id),
            sql`${dailyToolVersionStats.date} >= ${startDate}`,
          ),
        )
        .orderBy(dailyToolVersionStats.date)
        .all();

      const topVersions = versions.slice(0, 10).map((v) => v.version);
      const timeline: Array<{
        date: string;
        [version: string]: number | string | null;
      }> = [];
      const versionCounts = new Map<string, Map<string, number>>();

      for (const d of dailyData) {
        if (!versionCounts.has(d.date)) {
          versionCounts.set(d.date, new Map());
        }
        versionCounts.get(d.date)!.set(d.version, d.count);
      }

      for (let i = days - 1; i >= 1; i--) {
        const date = new Date((now - i * 86400) * 1000)
          .toISOString()
          .split("T")[0];
        const dayCounts = versionCounts.get(date) || new Map();

        const dayData: {
          date: string;
          [version: string]: number | string | null;
        } = { date };
        // null rather than a count for a day whose logs are incomplete.
        const incomplete = isLogpushDayIncomplete(date);
        for (const version of topVersions) {
          dayData[version] = incomplete ? null : dayCounts.get(version) || 0;
        }
        timeline.push(dayData);
      }

      const firstWeekEnd = 7;
      const lastWeekStart = Math.max(days - 7, firstWeekEnd);

      // Weeks with lost days can't be compared; the trend then stays "stable".
      const weeksComplete = timeline.every(
        (day, i) =>
          (i >= firstWeekEnd && i < lastWeekStart) ||
          !isLogpushDayIncomplete(day.date),
      );

      for (const v of versions) {
        if (!weeksComplete) break;
        let firstWeekTotal = 0;
        let lastWeekTotal = 0;

        for (let i = 0; i < timeline.length; i++) {
          const count = (timeline[i][v.version] as number) || 0;
          if (i < firstWeekEnd) {
            firstWeekTotal += count;
          }
          if (i >= lastWeekStart) {
            lastWeekTotal += count;
          }
        }

        if (firstWeekTotal > 0 && lastWeekTotal > firstWeekTotal * 1.1) {
          v.trend = "growing";
        } else if (firstWeekTotal > 0 && lastWeekTotal < firstWeekTotal * 0.9) {
          v.trend = "declining";
        }
      }

      return { versions, timeline };
    },

    // Get growth for a specific tool
    async getToolGrowth(toolName: string) {
      const toolRecord = await db
        .select({ id: tools.id })
        .from(tools)
        .where(eq(tools.name, toolName))
        .get();

      if (!toolRecord) {
        return { wow: null, mom: null, sparkline: [] };
      }

      const now = Math.floor(Date.now() / 1000);
      const sevenDaysAgo = now - 7 * 86400;
      const fourteenDaysAgo = now - 14 * 86400;
      const thirtyDaysAgo = now - 30 * 86400;
      const sixtyDaysAgo = now - 60 * 86400;

      const thisWeekStart = new Date(sevenDaysAgo * 1000)
        .toISOString()
        .split("T")[0];
      const lastWeekStart = new Date(fourteenDaysAgo * 1000)
        .toISOString()
        .split("T")[0];
      const thisMonthStart = new Date(thirtyDaysAgo * 1000)
        .toISOString()
        .split("T")[0];
      const lastMonthStart = new Date(sixtyDaysAgo * 1000)
        .toISOString()
        .split("T")[0];

      const currentDay = new Date(now * 1000).toISOString().split("T")[0];
      const thisWeekPeriod = { start: thisWeekStart, end: currentDay };
      const lastWeekPeriod = { start: lastWeekStart, end: thisWeekStart };
      const thisMonthPeriod = { start: thisMonthStart, end: currentDay };
      const lastMonthPeriod = { start: lastMonthStart, end: thisMonthStart };

      const periods = await Promise.all([
        db
          .select({
            total: sql<number>`coalesce(sum(${dailyToolStats.downloads}), 0)`,
            complete: completeDaysSum(
              dailyToolStats.downloads,
              dailyToolStats.date,
              thisWeekPeriod,
            ),
          })
          .from(dailyToolStats)
          .where(
            and(
              eq(dailyToolStats.tool_id, toolRecord.id),
              sql`${dailyToolStats.date} >= ${thisWeekStart}`,
              sql`${dailyToolStats.date} < ${currentDay}`,
            ),
          )
          .get(),
        db
          .select({
            total: sql<number>`coalesce(sum(${dailyToolStats.downloads}), 0)`,
            complete: completeDaysSum(
              dailyToolStats.downloads,
              dailyToolStats.date,
              lastWeekPeriod,
            ),
          })
          .from(dailyToolStats)
          .where(
            and(
              eq(dailyToolStats.tool_id, toolRecord.id),
              sql`${dailyToolStats.date} >= ${lastWeekStart}`,
              sql`${dailyToolStats.date} < ${thisWeekStart}`,
            ),
          )
          .get(),
        db
          .select({
            total: sql<number>`coalesce(sum(${dailyToolStats.downloads}), 0)`,
            complete: completeDaysSum(
              dailyToolStats.downloads,
              dailyToolStats.date,
              thisMonthPeriod,
            ),
          })
          .from(dailyToolStats)
          .where(
            and(
              eq(dailyToolStats.tool_id, toolRecord.id),
              sql`${dailyToolStats.date} >= ${thisMonthStart}`,
              sql`${dailyToolStats.date} < ${currentDay}`,
            ),
          )
          .get(),
        db
          .select({
            total: sql<number>`coalesce(sum(${dailyToolStats.downloads}), 0)`,
            complete: completeDaysSum(
              dailyToolStats.downloads,
              dailyToolStats.date,
              lastMonthPeriod,
            ),
          })
          .from(dailyToolStats)
          .where(
            and(
              eq(dailyToolStats.tool_id, toolRecord.id),
              sql`${dailyToolStats.date} >= ${lastMonthStart}`,
              sql`${dailyToolStats.date} < ${thisMonthStart}`,
            ),
          )
          .get(),
      ]);

      const [thisWeek, lastWeek, thisMonth, lastMonth] = periods.map(
        (p) => p?.total ?? 0,
      );

      const [completeWeek, completeLastWeek, completeMonth, completeLastMonth] =
        periods.map((p) => p?.complete ?? 0);
      const wow = periodGrowth(
        thisWeekPeriod,
        completeWeek,
        lastWeekPeriod,
        completeLastWeek,
      );
      const mom = periodGrowth(
        thisMonthPeriod,
        completeMonth,
        lastMonthPeriod,
        completeLastMonth,
      );

      const sparklineStart = new Date((now - 14 * 86400) * 1000)
        .toISOString()
        .split("T")[0];
      const today = new Date(now * 1000).toISOString().split("T")[0];
      const sparklineData = await db
        .select({
          date: dailyToolStats.date,
          downloads: dailyToolStats.downloads,
        })
        .from(dailyToolStats)
        .where(
          and(
            eq(dailyToolStats.tool_id, toolRecord.id),
            sql`${dailyToolStats.date} >= ${sparklineStart}`,
            sql`${dailyToolStats.date} < ${today}`,
          ),
        )
        .orderBy(dailyToolStats.date)
        .all();

      const sparkline: Array<number | null> = [];
      const sparklineMap = new Map(
        sparklineData.map((d) => [d.date, d.downloads]),
      );
      for (let i = 13; i >= 1; i--) {
        const date = new Date((now - i * 86400) * 1000)
          .toISOString()
          .split("T")[0];
        sparkline.push(
          isLogpushDayIncomplete(date) ? null : (sparklineMap.get(date) ?? 0),
        );
      }

      return {
        wow,
        mom,
        sparkline,
        thisWeek,
        lastWeek,
        thisMonth,
        lastMonth,
      };
    },

    // Get sparklines for multiple tools at once
    async getBatchSparklines(
      toolNames: string[],
    ): Promise<Record<string, Array<number | null>>> {
      if (toolNames.length === 0) return {};

      const now = Math.floor(Date.now() / 1000);
      const sparklineStart = new Date((now - 14 * 86400) * 1000)
        .toISOString()
        .split("T")[0];
      const today = new Date(now * 1000).toISOString().split("T")[0];

      const toolRecords = await db
        .select({ id: tools.id, name: tools.name })
        .from(tools)
        .where(
          sql`${tools.name} IN (${sql.join(
            toolNames.map((n) => sql`${n}`),
            sql`, `,
          )})`,
        )
        .all();

      if (toolRecords.length === 0) return {};

      const toolIdMap = new Map(toolRecords.map((t) => [t.id, t.name]));
      const toolIds = toolRecords.map((t) => t.id);

      const sparklineData = await db
        .select({
          tool_id: dailyToolStats.tool_id,
          date: dailyToolStats.date,
          downloads: dailyToolStats.downloads,
        })
        .from(dailyToolStats)
        .where(
          and(
            sql`${dailyToolStats.tool_id} IN (${sql.join(
              toolIds.map((id) => sql`${id}`),
              sql`, `,
            )})`,
            sql`${dailyToolStats.date} >= ${sparklineStart}`,
            sql`${dailyToolStats.date} < ${today}`,
          ),
        )
        .orderBy(dailyToolStats.date)
        .all();

      const dataByTool = new Map<number, Map<string, number>>();
      for (const d of sparklineData) {
        if (!dataByTool.has(d.tool_id)) {
          dataByTool.set(d.tool_id, new Map());
        }
        dataByTool.get(d.tool_id)!.set(d.date, d.downloads);
      }

      const result: Record<string, Array<number | null>> = {};
      for (const [toolId, toolName] of toolIdMap) {
        const dateMap = dataByTool.get(toolId) || new Map();
        const sparkline: Array<number | null> = [];
        for (let i = 13; i >= 1; i--) {
          const date = new Date((now - i * 86400) * 1000)
            .toISOString()
            .split("T")[0];
          sparkline.push(
            isLogpushDayIncomplete(date) ? null : (dateMap.get(date) ?? 0),
          );
        }
        result[toolName] = sparkline;
      }

      return result;
    },

    // Get trending tools combining monthly popularity + daily momentum
    async getTrendingTools(limit: number = 6): Promise<
      Array<{
        name: string;
        downloads_30d: number;
        trendingScore: number;
        dailyBoost: number;
        // null for a day whose logs are incomplete
        sparkline: Array<number | null>;
        description?: string;
        backends?: string[];
        security?: Array<{ type: string; algorithm?: string }>;
        version_count: number;
      }>
    > {
      const summaryRows = await db.all<{
        name: string;
        downloads_30d: number;
        trending_score: number;
        daily_boost: number;
        sparkline: string;
        description: string | null;
        backends: string | null;
        security: string | null;
        version_count: number | null;
      }>(sql`
        SELECT
          t.name,
          s.downloads_30d,
          s.trending_score,
          s.daily_boost,
          s.sparkline,
          t.description,
          t.backends,
          t.security,
          t.version_count
        FROM trending_tool_summaries s
        INNER JOIN tools t ON s.tool_id = t.id
        WHERE t.latest_version IS NOT NULL
        ORDER BY s.trending_score DESC
        LIMIT ${limit}
      `);

      return summaryRows.map((row) => ({
        name: row.name,
        downloads_30d: row.downloads_30d,
        trendingScore: row.trending_score,
        dailyBoost: row.daily_boost,
        sparkline: JSON.parse(row.sparkline),
        description: row.description || undefined,
        backends: row.backends ? JSON.parse(row.backends) : undefined,
        security: row.security ? JSON.parse(row.security) : undefined,
        version_count: row.version_count || 0,
      }));
    },
  };
}
