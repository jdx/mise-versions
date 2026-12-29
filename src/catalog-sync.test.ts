/// <reference types="node" />

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  planCatalogRemovals,
  upsertCatalogTools,
  type ExistingTool,
  type ToolMetadata,
} from "./catalog-sync";

function tools(
  prefix: string,
  count: number,
  synced: boolean,
  has_versions = 0,
): ExistingTool[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `${prefix}${i}`,
    metadata_updated_at: synced ? "2026-12-24T00:00:00.000Z" : null,
    has_versions,
  }));
}
const names = (list: ExistingTool[]) => new Set(list.map((tool) => tool.name));

test("rows no sync wrote are removed and never block a complete sync", () => {
  const catalog = tools("tool", 100, true);
  const other = tools("other", 1000, false);
  const plan = planCatalogRemovals([...catalog, ...other], catalog);
  assert.equal(plan.catalogSize, 100);
  assert.equal(plan.safe, true);
  assert.deepEqual(new Set(plan.remove), names(other));
});

test("a payload with less than 80% of the catalog removes nothing", () => {
  const catalog = tools("tool", 100, true);
  assert.equal(planCatalogRemovals(catalog, catalog.slice(0, 79)).safe, false);
  const plan = planCatalogRemovals(catalog, catalog.slice(0, 80));
  assert.equal(plan.safe, true);
  assert.equal(plan.remove.length, 20);
});

test("tools only the versions sync added count toward the 80%", () => {
  const listed = tools("tool", 10, true);
  const versioned = tools("versioned", 100, false, 1);
  const plan = planCatalogRemovals([...listed, ...versioned], listed);
  assert.equal(plan.catalogSize, 110);
  assert.equal(plan.safe, false);
});

test("unnamed entries suppress deletion without bypassing the size check", () => {
  const existing = tools("tool", 100, true);
  for (const count of [10, 80]) {
    const plan = planCatalogRemovals(existing, [
      null,
      ...existing.slice(0, count),
      existing[0],
      { name: "" },
    ]);
    assert.equal(plan.incomingCount, count);
    assert.equal(plan.safe, count === 80);
    assert.deepEqual(plan.remove, []);
  }
});

// Exercise the production SQL, including rollback on a constraint violation.
function catalogDb(loseResponse = false, failReplay = 0) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE tools (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
      latest_version TEXT, latest_stable_version TEXT,
      version_count INTEGER CHECK(version_count >= 0), last_updated TEXT,
      description TEXT, github TEXT, homepage TEXT, repo_url TEXT, license TEXT,
      backends TEXT, authors TEXT, security TEXT, package_urls TEXT,
      aqua_link TEXT, metadata_updated_at TEXT
    )
  `);
  const batches: number[] = [];
  const singles: string[] = [];
  const db = {
    prepare(query: string) {
      return {
        bind(...args: SQLInputValue[]) {
          const execute = () => sqlite.prepare(query).run(...args);
          return {
            execute,
            async run() {
              singles.push(String(args[0]));
              if (singles.length === failReplay)
                throw new Error("Replay failed");
              execute();
            },
          };
        },
      };
    },
    async batch(statements: Array<{ execute(): void }>) {
      batches.push(statements.length);
      sqlite.exec("BEGIN");
      try {
        for (const statement of statements) statement.execute();
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      if (loseResponse) throw new Error("Response lost after commit");
      return statements.map(() => ({ success: true }));
    },
  } as unknown as D1Database;
  return { db, sqlite, batches, singles };
}

const now = "2026-12-29T21:00:00.000Z";

test("a full catalog takes 23 ordered batches and preserves existing tool IDs", async (t) => {
  const { db, sqlite, batches, singles } = catalogDb();
  t.after(() => sqlite.close());
  sqlite.exec(
    "INSERT INTO tools(id, name, license) VALUES (42, 'tool0', 'old')",
  );
  const catalog: ToolMetadata[] = Array.from({ length: 1106 }, (_, i) => ({
    name: "tool" + i,
  }));
  catalog[0] = {
    name: "tool0",
    latest_version: "2-rc",
    latest_stable_version: "1",
    version_count: 2,
    last_updated: "yesterday",
    description: "tool's description",
    github: "org/tool",
    homepage: "home",
    repo_url: "repo",
    backends: ["github:org/tool"],
    authors: [],
    security: ["checksum"],
    package_urls: { npm: "package" },
    aqua_link: "aqua",
  };
  assert.deepEqual(await upsertCatalogTools(db, catalog, now), {
    upserted: 1106,
    failedTools: [],
  });
  assert.deepEqual(batches, [...Array(22).fill(50), 6]);
  assert.deepEqual(singles, []);
  assert.equal(
    sqlite.prepare("SELECT count(*) AS n FROM tools").get()?.n,
    1106,
  );
  assert.deepEqual(
    { ...sqlite.prepare("SELECT * FROM tools WHERE id = 42").get() },
    {
      id: 42,
      name: "tool0",
      latest_version: "2-rc",
      latest_stable_version: "1",
      version_count: 2,
      last_updated: "yesterday",
      description: "tool's description",
      github: "org/tool",
      homepage: "home",
      repo_url: "repo",
      license: null,
      backends: '["github:org/tool"]',
      authors: "[]",
      security: '["checksum"]',
      package_urls: '{"npm":"package"}',
      aqua_link: "aqua",
      metadata_updated_at: now,
    },
  );
});

test("only the failed batch is retried and only bad tools are counted as errors", async (t) => {
  const { db, sqlite, batches, singles } = catalogDb();
  t.after(() => sqlite.close());
  const catalog = Array.from({ length: 101 }, (_, i) => ({
    name: i === 0 ? "" : "tool" + i,
    version_count: i === 73 ? -1 : 1,
  }));
  const { upserted, failedTools } = await upsertCatalogTools(db, catalog, now);
  assert.equal(upserted, 99);
  assert.deepEqual(
    failedTools.map((t) => t.name),
    ["(unnamed)", "tool73"],
  );
  assert.match(failedTools[1].error, /CHECK constraint/);
  assert.deepEqual(batches, [49, 50, 1]);
  assert.deepEqual(
    singles,
    catalog.slice(50, 100).map((t) => t.name),
  );
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM tools").get()?.n, 99);
});

test("replaying a committed batch keeps IDs and the last value for a duplicate name", async (t) => {
  const { db, sqlite, singles } = catalogDb(true);
  t.after(() => sqlite.close());
  const catalog = [
    { name: "tool", latest_version: "1" },
    { name: "tool", latest_version: "2" },
  ];
  assert.deepEqual(await upsertCatalogTools(db, catalog, now), {
    upserted: 2,
    failedTools: [],
  });
  assert.deepEqual(singles, ["tool", "tool"]);
  assert.deepEqual(
    sqlite
      .prepare("SELECT id, latest_version, metadata_updated_at FROM tools")
      .all()
      .map((row) => ({ ...row })),
    [{ id: 1, latest_version: "2", metadata_updated_at: now }],
  );
});

test("a failed replay cannot restore a superseded value", async (t) => {
  const { db, sqlite, batches } = catalogDb(true, 2);
  t.after(() => sqlite.close());
  const result = await upsertCatalogTools(
    db,
    [
      { name: "tool", latest_version: "1" },
      { name: "tool", latest_version: "2" },
    ],
    now,
  );
  assert.deepEqual(batches, [1, 1]);
  assert.deepEqual(result, {
    upserted: 1,
    failedTools: [{ name: "tool", error: "Replay failed" }],
  });
  assert.equal(
    sqlite.prepare("SELECT latest_version FROM tools").get()?.latest_version,
    "2",
  );
});

test("a null entry reports a missing name without dropping its neighbors", async (t) => {
  const { db, sqlite, batches } = catalogDb();
  t.after(() => sqlite.close());
  assert.deepEqual(
    await upsertCatalogTools(db, [{ name: "a" }, null, { name: "b" }], now),
    {
      upserted: 2,
      failedTools: [{ name: "(unnamed)", error: "Missing name" }],
    },
  );
  assert.deepEqual(batches, [2]);
});
