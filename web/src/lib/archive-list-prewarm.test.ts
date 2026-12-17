import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findNewReleases } from "./archive-list-prewarm";

/** A D1 database that answers the existence query from `rows`. */
function fakeD1(rows: { tool_id: number; version: string }[]) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const d1 = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          queries.push({ sql, params });
          return {
            async all() {
              const results = rows.filter((row) =>
                params.some(
                  (value, i) =>
                    i % 2 === 0 &&
                    value === row.tool_id &&
                    params[i + 1] === row.version,
                ),
              );
              return { results };
            },
          };
        },
      };
    },
  };
  return { d1: d1 as unknown as D1Database, queries };
}

describe("findNewReleases", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");
  const recent = new Date(now - 60_000).toISOString();
  const tag = (repo: string, version: string) =>
    `https://github.com/jdx/${repo}/releases/tag/v${version}`;

  it("keeps only the recent releases the catalog does not have", async () => {
    const { d1, queries } = fakeD1([{ tool_id: 1, version: "2.16.0" }]);
    const releases = await findNewReleases(
      d1,
      new Map([
        ["hk", 1],
        ["pitchfork", 2],
      ]),
      [
        {
          tool: "hk",
          versions: [
            {
              version: "2.16.0",
              created_at: recent,
              release_url: tag("hk", "2.16.0"),
            },
            {
              version: "2.17.0",
              created_at: recent,
              release_url: tag("hk", "2.17.0"),
            },
            {
              version: "1.0.0",
              created_at: "2020-01-01T00:00:00Z",
              release_url: tag("hk", "1.0.0"),
            },
          ],
        },
        {
          tool: "pitchfork",
          versions: [
            {
              version: "1.0.0",
              created_at: recent,
              release_url: tag("pitchfork", "1.0.0"),
            },
          ],
        },
        {
          tool: "unknown",
          versions: [
            {
              version: "1.0.0",
              created_at: recent,
              release_url: tag("unknown", "1.0.0"),
            },
          ],
        },
      ],
      now,
    );
    assert.deepEqual(releases.map((r) => `${r.tool}@${r.version}`).sort(), [
      "hk@2.17.0",
      "pitchfork@1.0.0",
    ]);
    // Only the recent candidates are looked up, in one query.
    assert.equal(queries.length, 1);
    assert.equal(queries[0]!.params.length, 6);
  });

  it("keeps each query under D1's 100 bound parameters", async () => {
    const { d1, queries } = fakeD1([]);
    const versions = Array.from({ length: 90 }, (_, i) => ({
      version: `1.${i}.0`,
      created_at: recent,
      release_url: tag("hk", `1.${i}.0`),
    }));
    const releases = await findNewReleases(
      d1,
      new Map([["hk", 1]]),
      [{ tool: "hk", versions }],
      now,
    );
    assert.equal(releases.length, 90);
    assert.equal(queries.length, 3);
    assert.ok(queries.every((q) => q.params.length <= 100));
  });

  it("asks D1 nothing when no release is recent", async () => {
    const { d1, queries } = fakeD1([]);
    const releases = await findNewReleases(
      d1,
      new Map([["hk", 1]]),
      [{ tool: "hk", versions: [{ version: "1.0.0", created_at: null }] }],
      now,
    );
    assert.deepEqual(releases, []);
    assert.equal(queries.length, 0);
  });
});
