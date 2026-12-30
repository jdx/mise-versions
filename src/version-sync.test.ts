/// <reference types="node" />
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { upsertVersions, type VersionRow } from "./version-sync";

function fixture(failOnBatch = 0) {
  const sql = new DatabaseSync(":memory:");
  sql.exec(
    `CREATE TABLE versions(tool_id INTEGER,version TEXT,created_at TEXT,release_url TEXT,prerelease INTEGER,from_mise INTEGER,sort_order INTEGER, UNIQUE(tool_id,version))`,
  );
  const batches: number[] = [];
  const db = {
    prepare(query: string) {
      return {
        bind(...args: SQLInputValue[]) {
          assert.ok(args.length <= 100);
          return () => ({
            success: true,
            meta: sql.prepare(query).run(...args),
          });
        },
      };
    },
    async batch(statements: (() => unknown)[]) {
      batches.push(statements.length);
      if (batches.length === failOnBatch) throw new Error("transient failure");
      return statements.map((run) => run());
    },
  } as unknown as D1Database;
  return { sql, db, batches };
}

test("preserve missing metadata, update flags, promote tracked versions and skip replays", async () => {
  const { sql, db } = fixture();
  sql.exec("INSERT INTO versions VALUES (1,'a','date','url',1,0,3)");
  const rows: VersionRow[] = [
    { toolId: 1, data: { version: "a", prerelease: true } },
    { toolId: 2, data: { version: "a" } },
  ];
  assert.equal(await upsertVersions(db, rows), 2);
  assert.equal(await upsertVersions(db, rows), 0);
  const get = () => ({
    ...sql.prepare("SELECT * FROM versions WHERE tool_id=1").get(),
  });
  assert.deepEqual(get(), {
    tool_id: 1,
    version: "a",
    created_at: "date",
    release_url: "url",
    prerelease: 1,
    from_mise: 1,
    sort_order: 3,
  });
  rows[0].data = { version: "a", sort_order: 0 };
  rows[1].data = { version: "a", created_at: "new", release_url: "release" };
  assert.equal(await upsertVersions(db, rows), 2);
  assert.equal(get().prerelease, 0);
  assert.equal(get().sort_order, 0);
  assert.equal(await upsertVersions(db, rows), 0);
  sql.close();
});

test("retry after a committed batch only writes the outstanding versions", async () => {
  const { sql, db, batches } = fixture(2);
  const rows = Array.from({ length: 1617 }, (_, i) => ({
    toolId: 1,
    data: { version: String(i) },
  }));
  assert.equal(await upsertVersions(db, []), 0);
  await assert.rejects(upsertVersions(db, rows), /transient failure/);
  assert.equal(await upsertVersions(db, rows), 17);
  assert.equal(await upsertVersions(db, rows), 0);
  assert.deepEqual(batches, [100, 2, 100, 2, 100, 2]);
  assert.equal(
    sql.prepare("SELECT count(*) AS n FROM versions").get()?.n,
    1617,
  );
  sql.close();
});
