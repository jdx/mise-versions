// What the site's queries answer around the lost logs of 2026-12-31 to
// 2027-01-02, run against SQLite with made-up numbers.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it, mock } from "node:test";
import { drizzle } from "drizzle-orm/d1";
import { createGrowthFunctions } from "./growth.js";
import { createStatsFunctions } from "./stats.js";
import { createTrendsFunctions } from "./trends.js";
import { getEcosystemInsights } from "./ecosystem.js";

const DAY_MS = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function fakeD1(db: DatabaseSync) {
  const statement = (sql: string, args: any[] = []) => ({
    bind: (...bound: any[]) => statement(sql, bound),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    raw: async () => {
      const query = db.prepare(sql);
      query.setReturnArrays(true);
      return query.all(...args);
    },
    first: async () => db.prepare(sql).get(...args) ?? null,
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: (statements: any[]) => Promise.all(statements.map((s) => s.all())),
  } as unknown as D1Database;
}

// 100 downloads on every complete day; 2026-12-31 and 2027-01-02 hold a part
// of theirs, 2027-01-01 has no row.
function seed(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE tools(id INTEGER, name TEXT);
    INSERT INTO tools VALUES (1, 'node');
    CREATE TABLE platforms(id INTEGER, os TEXT, arch TEXT);
    CREATE TABLE daily_stats(date TEXT, total_downloads INTEGER, unique_users INTEGER);
    CREATE TABLE daily_tool_stats(date TEXT, tool_id INTEGER, downloads INTEGER, unique_users INTEGER);
    CREATE TABLE daily_tool_platform_stats(date TEXT, tool_id INTEGER, platform_id INTEGER, downloads INTEGER);
    CREATE TABLE daily_tool_version_stats(date TEXT, tool_id INTEGER, version TEXT, downloads INTEGER);
    CREATE TABLE tool_download_summaries(tool_id INTEGER, downloads_30d INTEGER, downloads_all_time INTEGER, updated_at TEXT);
    CREATE TABLE daily_combined_stats(date TEXT, unique_users INTEGER);
    CREATE TABLE daily_mau_stats(date TEXT, mau INTEGER);
    CREATE TABLE logpush_daily_dau(date TEXT, unique_users INTEGER);
    CREATE TABLE logpush_daily_mau(date TEXT, mau INTEGER, days_covered INTEGER);
    CREATE TABLE logpush_daily_marked_mau(date TEXT, mau INTEGER, days_covered INTEGER);
  `);
  for (
    let ms = Date.parse("2026-11-01");
    ms < Date.parse("2027-02-20");
    ms += DAY_MS
  ) {
    const date = day(ms);
    if (date === "2027-01-01") continue;
    const count = date === "2026-12-31" ? 70 : date === "2027-01-02" ? 50 : 100;
    const covered = date > "2027-01-01" && date <= "2027-01-30" ? 29 : 30;
    const insert = (sql: string, ...args: any[]) =>
      db.prepare(sql).run(...args);
    insert("INSERT INTO daily_stats VALUES (?, ?, 9)", date, count);
    insert("INSERT INTO daily_tool_stats VALUES (?, 1, ?, 9)", date, count);
    insert(
      "INSERT INTO daily_tool_platform_stats VALUES (?, 1, 0, ?)",
      date,
      count,
    );
    insert(
      "INSERT INTO daily_tool_version_stats VALUES (?, 1, '1.0', ?)",
      date,
      count,
    );
    insert("INSERT INTO logpush_daily_dau VALUES (?, ?)", date, count);
    insert("INSERT INTO logpush_daily_mau VALUES (?, 900, ?)", date, covered);
    insert(
      "INSERT INTO logpush_daily_marked_mau VALUES (?, 300, ?)",
      date,
      covered,
    );
  }
}

describe("readers around lost logs", () => {
  const sqlite = new DatabaseSync(":memory:");
  const d1 = fakeD1(sqlite);
  const db = drizzle(d1);
  before(() => {
    seed(sqlite);
    mock.timers.enable({ apis: ["Date"] });
  });
  after(() => {
    mock.timers.reset();
    sqlite.close();
  });
  const at = (date: string) =>
    mock.timers.setTime(Date.parse(`${date}T12:00:00Z`));

  it("leaves DAU of the lost days out and keeps MAU, marked", async () => {
    at("2027-01-05");
    const { daily } = await createTrendsFunctions(db).getDAUMAUHistory(10);
    const row = (date: string) => daily.find((r) => r.date === date)!;
    assert.deepEqual(
      daily.filter((r) => !r.dau_available).map((r) => r.date),
      ["2026-12-31", "2027-01-01", "2027-01-02"],
    );
    assert.equal(row("2026-12-30").mau_incomplete, false);
    assert.equal(row("2027-01-04").mau_incomplete, true);
    assert.equal(row("2027-01-04").mau, 900);
    // 29 of 30 days, and the missing one is known.
    assert.equal(row("2027-01-04").marked_mau, 300);
  });

  it("does not report lost days as a fall in downloads", async () => {
    at("2027-01-05");
    const { global } = await createGrowthFunctions(db).getGrowthMetrics();
    assert.equal(global.wow, null);
    assert.equal(global.mom, 0);
    assert.deepEqual(global.incompleteDays, [
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
    ]);

    const tool = await createTrendsFunctions(db).getToolGrowth("node");
    assert.equal(tool.wow, null);
    assert.equal(tool.mom, 0);
    assert.deepEqual(tool.sparkline.slice(-6), [
      100,
      null,
      null,
      null,
      100,
      100,
    ]);
  });

  it("compares weeks again once the lost days are out of both", async () => {
    at("2027-01-16");
    assert.equal(
      (await createGrowthFunctions(db).getGrowthMetrics()).global.wow,
      null,
    );
    assert.equal((await getEcosystemInsights(d1)).momentumCoverage.days, 13);
    at("2027-01-17");
    assert.equal(
      (await createGrowthFunctions(db).getGrowthMetrics()).global.wow,
      0,
    );
    assert.equal((await getEcosystemInsights(d1)).momentumCoverage.days, 14);
  });

  it("marks partial days of a tool and blanks them in version trends", async () => {
    at("2027-01-05");
    const { daily } = await createStatsFunctions(db).getDownloadSummary("node");
    assert.deepEqual(
      daily.filter((r) => "incomplete" in r).map((r) => r.date),
      ["2026-12-31", "2027-01-02"],
    );
    const { timeline, versions } = await createTrendsFunctions(
      db,
    ).getVersionTrends("node", 30);
    assert.deepEqual(
      timeline.filter((r) => r["1.0"] === null).map((r) => r.date),
      ["2026-12-31", "2027-01-01", "2027-01-02"],
    );
    assert.equal(versions[0].trend, "stable");
  });
});
