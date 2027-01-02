#!/usr/bin/env node
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { afterEach, describe, it } from "node:test";
import {
  forEachLine,
  laterMauDates,
  parseArgs,
  recomputeLaterMau,
  refreshDate,
  runRollup,
  trailingMau,
} from "./refresh-logpush-analytics-direct.js";
import { decodeUserHashes, encodeUserHashes } from "./lib/user-hash-set.js";
import { hashIp } from "./lib/logpush.js";
import { decodeD1Body } from "./lib/d1-test-helpers.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const UA = "mise/2026.10.10 linux-x64 (2026-10-11) bash";
const SECRET = "secret";

function line(overrides) {
  return JSON.stringify({
    EdgeStartTimestamp: "2026-10-13T12:00:00Z",
    ClientIP: "198.51.100.1",
    ClientRequestHost: "mise-versions.jdx.dev",
    ClientRequestMethod: "GET",
    ClientRequestURI: "/data/node.toml",
    ClientRequestUserAgent: UA,
    ClientRequestSource: "eyeball",
    EdgeResponseStatus: 200,
    WorkerSubrequest: false,
    ...overrides,
  });
}

function fakeR2(objects) {
  const store = new Map(Object.entries(objects));
  return {
    store,
    async listObjects(prefix) {
      return [...store.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => ({ key, size: store.get(key).length }));
    },
    async getObject(key) {
      return store.get(key) ?? null;
    },
    async putObject(key, body) {
      store.set(key, body);
    },
  };
}

function fakeD1({ mauRows = {} } = {}) {
  const writes = [];
  const tools = [
    { id: 1, name: "node" },
    { id: 2, name: "jq" },
  ];
  globalThis.fetch = async (url, options) => {
    assert.match(String(url), /\/d1\/database\/db\/query$/);
    const { sql, params } = decodeD1Body(options.body);
    writes.push({ sql, params });
    let results = [];
    if (sql.startsWith("SELECT id, name FROM tools")) {
      results = tools;
    } else if (sql.startsWith("SELECT id, os, arch FROM platforms")) {
      results = [{ id: 7, os: "linux", arch: "x64" }];
    } else if (sql.startsWith("SELECT days_covered FROM logpush_daily_mau")) {
      results = mauRows[params[0]] ? [mauRows[params[0]]] : [];
    }
    return new Response(
      JSON.stringify({ success: true, result: [{ success: true, results }] }),
    );
  };
  return writes;
}

function config(r2) {
  return {
    cloudflareAccountId: "acct",
    cloudflareApiToken: "token",
    analyticsDbId: "db",
    ipHashSecret: SECRET,
    prefix: "http_requests",
    zones: ["jdx.dev"],
    hosts: null,
    beaconHosts: ["mise-versions.jdx.dev"],
    statePrefix: "rollups/mise-users/v1",
    markedStatePrefix: "rollups/mise-ci-marked-users/v1",
    repoTools: new Map(),
    dryRun: false,
    r2,
  };
}

describe("refresh-logpush-analytics-direct", () => {
  it("validates arguments", () => {
    assert.deepEqual(
      parseArgs(["--date=2026-10-13", "--days=3", "--dry-run"]),
      {
        date: "2026-10-13",
        days: 3,
        dryRun: true,
      },
    );
    assert.throws(() => parseArgs(["--days=0"]), /integer from 1 to 31/);
    assert.throws(() => parseArgs(["--nope"]), /Unknown argument/);
  });

  it("splits gzip'd and plain NDJSON into lines", async () => {
    const seen = [];
    assert.equal(
      await forEachLine(gzipSync("a\nb\n\nc"), (l) => seen.push(l)),
      6,
    );
    assert.equal(
      await forEachLine(Buffer.from("d\ne\n"), (l) => seen.push(l)),
      4,
    );
    assert.deepEqual(seen, ["a", "b", "", "c", "d", "e"]);
  });

  it("keeps multi-byte characters split across chunks intact", async () => {
    const seen = [];
    const text = `${"x".repeat(70000)}\u00e9\nz`;
    const bytes = await forEachLine(gzipSync(text), (l) => seen.push(l));
    assert.equal(bytes, Buffer.byteLength(text));
    assert.deepEqual(seen, [`${"x".repeat(70000)}\u00e9`, "z"]);
  });

  it("totals bytes and lines exactly across concurrent objects", async () => {
    const day = "http_requests/jdx.dev/20261013";
    const objects = {};
    let expectedBytes = 0;
    let expectedCompressed = 0;
    let expectedLines = 0;
    // More objects than download workers, of very different sizes, so the
    // workers' reads interleave.
    for (let i = 0; i < 20; i++) {
      const count = 1 + ((i * 37) % 23) * 400;
      const text = Array.from({ length: count }, (_, n) =>
        line({ ClientIP: `198.51.100.${(i + n) % 250}` }),
      ).join("\n");
      const gz = gzipSync(text);
      objects[
        `${day}/20261013T${String(i).padStart(2, "0")}0000Z_20261013T${String(i).padStart(2, "0")}3000Z_${i}.log.gz`
      ] = gz;
      expectedBytes += Buffer.byteLength(text);
      expectedCompressed += gz.length;
      expectedLines += count;
    }
    fakeD1();
    const result = await refreshDate(
      { ...config(fakeR2(objects)), dryRun: true },
      "2026-10-13",
      new Map(),
    );
    assert.equal(result.capacity.objects, 20);
    assert.equal(result.capacity.lines, expectedLines);
    assert.equal(result.capacity.compressedBytes, expectedCompressed);
    assert.equal(result.capacity.uncompressedBytes, expectedBytes);
  });

  it("unions the trailing 30 days and reports coverage", async () => {
    const sets = {
      "2026-10-13": Float64Array.from([1, 2]),
      "2026-09-14": Float64Array.from([2, 3]),
      "2026-09-13": Float64Array.from([4]), // outside the window
    };
    assert.deepEqual(
      await trailingMau("2026-10-13", async (d) => sets[d] ?? null),
      { mau: 3, daysCovered: 2 },
    );
  });

  it("rolls a day of logs into the shadow tables and stores the user set", async () => {
    const day = "http_requests/jdx.dev/20261013";
    const r2 = fakeR2({
      [`${day}/20261013T000000Z_20261013T235959Z_a.log.gz`]: gzipSync(
        [
          line({}),
          line({
            ClientIP: "198.51.100.2",
            ClientRequestUserAgent: `${UA} ci`,
          }),
          line({ ClientRequestUserAgent: "Mozilla/5.0" }),
          line({
            ClientIP: "198.51.100.3",
            ClientRequestURI:
              "/t?tool=node&full=core%3Anode&version=22.1.0&os=linux&arch=x64",
          }),
          line({
            ClientIP: "198.51.100.3",
            EdgeStartTimestamp: "2026-10-13T13:00:00Z",
            ClientRequestURI:
              "/t?tool=node&full=core%3Anode&version=22.1.0&os=linux&arch=x64",
          }),
          line({
            ClientIP: "198.51.100.3",
            ClientRequestURI: "/t?tool=unknown-tool&version=1",
          }),
          // No os or arch.
          line({
            ClientIP: "198.51.100.3",
            ClientRequestURI: "/t?tool=jq&version=1",
          }),
        ].join("\n"),
      ),
      // Previous day's folder: the batch crosses midnight into the 13th.
      "http_requests/jdx.dev/20261012/20261012T235500Z_20261013T000500Z_b.log.gz":
        gzipSync(
          [
            line({
              ClientIP: "198.51.100.9",
              EdgeStartTimestamp: "2026-10-12T23:59:00Z",
            }),
            line({
              ClientIP: "198.51.100.4",
              EdgeStartTimestamp: "2026-10-13T00:01:00Z",
              // No platform in the user agent.
              ClientRequestUserAgent: "mise/2026.1.0",
            }),
          ].join("\n"),
        ),
      "rollups/mise-users/v1/2026-10-12.bin.gz": encodeUserHashes(
        Float64Array.from(
          [
            parseInt(hashIp("198.51.100.9", SECRET), 16),
            parseInt(hashIp("198.51.100.1", SECRET), 16),
          ].sort((a, b) => a - b),
        ),
      ),
    });
    const writes = fakeD1();

    const result = await refreshDate(config(r2), "2026-10-13", new Map());
    assert.equal(result.dau, 3);
    assert.equal(result.mau, 4);
    assert.equal(result.mauDaysCovered, 2);
    assert.equal(result.ciRequests, 1);
    assert.equal(result.downloads, 3);
    assert.equal(result.capacity.date, "2026-10-13");
    assert.equal(result.capacity.objects, 2);
    assert.ok(result.capacity.lines > 0);
    assert.ok(
      result.capacity.uncompressedBytes >= result.capacity.compressedBytes,
    );
    assert.ok(result.capacity.readMs >= 0);

    const stored = decodeUserHashes(
      r2.store.get("rollups/mise-users/v1/2026-10-13.bin.gz"),
    );
    assert.equal(stored.length, 3);

    const insert = (table) =>
      writes.find(({ sql }) =>
        sql.startsWith(`INSERT OR REPLACE INTO ${table} `),
      );
    assert.deepEqual(insert("logpush_daily_dau").params.slice(0, 4), [
      "2026-10-13",
      3,
      6,
      1,
    ]);
    assert.deepEqual(insert("logpush_daily_mau").params.slice(0, 3), [
      "2026-10-13",
      4,
      2,
    ]);
    assert.deepEqual(insert("logpush_daily_stats").params, [
      "2026-10-13",
      3,
      1,
    ]);
    // The stats row marks the download tables complete: cleared first,
    // written after every dimension table.
    const statsClear = writes.findIndex(({ sql }) =>
      sql.startsWith("DELETE FROM logpush_daily_stats"),
    );
    const statsWrite = writes.findIndex(({ sql }) =>
      sql.startsWith("INSERT OR REPLACE INTO logpush_daily_stats "),
    );
    const dimensionWrites = writes
      .map(({ sql }, index) =>
        /logpush_daily_tool_(?!lookup)/.test(sql) ? index : -1,
      )
      .filter((index) => index >= 0);
    assert.ok(statsClear >= 0 && statsClear < Math.min(...dimensionWrites));
    assert.ok(statsWrite > Math.max(...dimensionWrites));
    // Beacons are client supplied: unknown-tool is skipped, not added to the
    // catalog.
    assert.ok(!writes.some(({ sql }) => /INTO tools\b/.test(sql)));
    assert.deepEqual(insert("logpush_daily_tool_stats").params, [
      "2026-10-13",
      1,
      1,
      1,
      "2026-10-13",
      2,
      1,
      1,
    ]);
    assert.deepEqual(insert("logpush_daily_tool_platform_stats").params, [
      "2026-10-13",
      1,
      7,
      1,
      "2026-10-13",
      2,
      0, // no os/arch: unknown platform
      1,
    ]);
    assert.ok(
      writes.some(({ sql }) =>
        sql.startsWith(
          "DELETE FROM logpush_daily_tool_version_stats WHERE date = ?",
        ),
      ),
    );
    // Tool lookups: the two non-CI machines that fetched node's list.
    assert.deepEqual(insert("logpush_daily_tool_lookups").params, [
      "2026-10-13",
      1,
      2,
      0, // mise 2026.10.10 sends no beacon
      2,
    ]);
    // These two rows come from different log objects, which are read
    // concurrently, so their order varies: compare them by platform id.
    const { params } = insert("logpush_daily_tool_lookup_platforms");
    assert.deepEqual(
      [params.slice(0, 4), params.slice(4)].sort((a, b) => a[2] - b[2]),
      [
        ["2026-10-13", 1, 0, 1], // no os/arch: unknown platform
        ["2026-10-13", 1, 7, 1],
      ],
    );
    assert.deepEqual(insert("logpush_daily_lookup_stats").params.slice(0, 3), [
      "2026-10-13",
      2,
      2,
    ]);
    // Its marker is cleared first and written last.
    const lookupWrites = writes
      .map(({ sql }, index) =>
        /logpush_daily_tool_lookup/.test(sql) ? index : -1,
      )
      .filter((index) => index >= 0);
    const markerClear = writes.findIndex(({ sql }) =>
      sql.startsWith("DELETE FROM logpush_daily_lookup_stats"),
    );
    const markerWrite = writes.findIndex(({ sql }) =>
      sql.startsWith("INSERT OR REPLACE INTO logpush_daily_lookup_stats "),
    );
    assert.ok(markerClear >= 0 && markerClear < Math.min(...lookupWrites));
    assert.ok(markerWrite > Math.max(...lookupWrites));
    assert.ok(!writes.some(({ sql }) => /INTO daily_/.test(sql)));
  });

  it("leaves lookups unwritten when the registry could not be read", async () => {
    const r2 = fakeR2({
      "http_requests/jdx.dev/20261013/20261013T000000Z_20261014T000000Z_a.log.gz":
        gzipSync(line({})),
    });
    const writes = fakeD1();
    const result = await refreshDate(
      { ...config(r2), repoTools: null },
      "2026-10-13",
      new Map(),
    );
    assert.equal(result.dau, 1);
    assert.ok(
      writes.some(({ sql }) =>
        sql.startsWith("INSERT OR REPLACE INTO logpush_daily_stats "),
      ),
    );
    assert.ok(!writes.some(({ sql }) => /lookup/.test(sql)));
  });

  it("skips a day without Logpush objects", async () => {
    fakeD1();
    assert.deepEqual(
      await refreshDate(config(fakeR2({})), "2026-10-13", new Map()),
      { date: "2026-10-13", skipped: true },
    );
  });

  it("gets past a day whose logs are known to be missing", async () => {
    const r2 = fakeR2({
      "http_requests/jdx.dev/20270102/20270102T094800Z_20270102T235900Z_a.log.gz":
        gzipSync(line({ EdgeStartTimestamp: "2027-01-02T12:00:00Z" })),
    });
    const writes = fakeD1();
    const results = [];
    await runRollup(
      config(r2),
      ["2027-01-01", "2027-01-02"],
      new Map(),
      results,
    );
    assert.deepEqual(results[0], {
      date: "2027-01-01",
      skipped: true,
      knownMissing: true,
    });
    assert.equal(results[1].dau, 1);
    assert.ok(!r2.store.has("rollups/mise-users/v1/2027-01-01.bin.gz"));
    assert.ok(
      !writes.some(
        ({ sql, params }) =>
          !sql.startsWith("SELECT") && params.flat().includes("2027-01-01"),
      ),
    );
  });

  it("stores what is left of a day listed as partial", async () => {
    const r2 = fakeR2({
      "http_requests/jdx.dev/20261231/20261231T000000Z_20261231T184300Z_a.log.gz":
        gzipSync(line({ EdgeStartTimestamp: "2026-12-31T12:00:00Z" })),
    });
    fakeD1();
    const results = [];
    await runRollup(config(r2), ["2026-12-31"], new Map(), results);
    assert.equal(results[0].dau, 1);
    assert.equal(results[0].miseReleases.complete, false);
  });

  it("refuses an unexpected partial day but finishes the others", async () => {
    const r2 = fakeR2({
      "http_requests/jdx.dev/20261013/20261013T000000Z_20261013T184300Z_a.log.gz":
        gzipSync(line({})),
      "http_requests/jdx.dev/20261014/20261014T000000Z_20261014T235959Z_b.log.gz":
        gzipSync(line({ EdgeStartTimestamp: "2026-10-14T12:00:00Z" })),
    });
    const writes = fakeD1();
    const results = [];
    await assert.rejects(
      runRollup(config(r2), ["2026-10-13", "2026-10-14"], new Map(), results),
      /No complete Logpush logs .* for 2026-10-13;/,
    );
    assert.equal(results[0].usageSkipped, true);
    assert.equal(results[1].dau, 1);
    assert.ok(!r2.store.has("rollups/mise-users/v1/2026-10-13.bin.gz"));
    assert.ok(
      !writes.some(
        ({ sql, params }) =>
          /INTO logpush_/.test(sql) && params.flat().includes("2026-10-13"),
      ),
    );
  });

  it("does not fail a run that only asks for known missing days", async () => {
    fakeD1();
    await runRollup(config(fakeR2({})), ["2027-01-01"], new Map(), []);
  });

  it("still fails when an unexpected day has no logs", async () => {
    fakeD1();
    await assert.rejects(
      runRollup(
        config(fakeR2({})),
        ["2027-01-01", "2026-10-13"],
        new Map(),
        [],
      ),
      /No complete Logpush logs .* for 2026-10-13;/,
    );
  });

  it("lists the later days whose MAU a refresh changes", () => {
    assert.deepEqual(
      laterMauDates(["2026-10-12", "2026-10-13"], "2026-10-13"),
      [],
    );
    assert.deepEqual(laterMauDates(["2026-10-10"], "2026-10-13"), [
      "2026-10-11",
      "2026-10-12",
      "2026-10-13",
    ]);
    const later = laterMauDates(["2026-09-01"], "2026-12-31");
    assert.equal(later.length, 29);
    assert.equal(later.at(-1), "2026-09-30");
  });

  it("counts releases that mark CI on their own", async () => {
    const user = (ip) => parseInt(hashIp(ip, SECRET), 16);
    const r2 = fakeR2({
      "http_requests/jdx.dev/20261013/20261013T000000Z_20261013T235959Z_a.log.gz":
        gzipSync(
          [
            line({
              ClientIP: "198.51.100.1",
              ClientRequestUserAgent:
                "mise/2026.11.14 linux-x64 (2026-11-24) bash",
            }),
            // CI on a release that marks it: in neither group.
            line({
              ClientIP: "198.51.100.2",
              ClientRequestUserAgent:
                "mise/2026.11.14 linux-x64 (2026-11-24) ci",
            }),
            // A release before the marker: maybe CI, so only in "all".
            line({ ClientIP: "198.51.100.3" }),
          ].join("\n"),
        ),
      "rollups/mise-ci-marked-users/v1/2026-10-12.bin.gz": encodeUserHashes(
        Float64Array.from([user("198.51.100.9")]),
      ),
    });
    const writes = fakeD1();

    const result = await refreshDate(config(r2), "2026-10-13", new Map());
    assert.equal(result.dau, 2);
    assert.equal(result.markedDau, 1);
    assert.equal(result.markedMau, 2);
    assert.equal(result.markedMauDaysCovered, 2);
    assert.deepEqual(
      [
        ...decodeUserHashes(
          r2.store.get("rollups/mise-ci-marked-users/v1/2026-10-13.bin.gz"),
        ),
      ],
      [user("198.51.100.1")],
    );
    const insert = (table) =>
      writes.find(({ sql }) =>
        sql.startsWith(`INSERT OR REPLACE INTO ${table} `),
      ).params;
    assert.deepEqual(insert("logpush_daily_marked_dau").slice(0, 2), [
      "2026-10-13",
      1,
    ]);
    assert.deepEqual(insert("logpush_daily_marked_mau").slice(0, 3), [
      "2026-10-13",
      2,
      2,
    ]);
    assert.deepEqual(insert("logpush_daily_mau").slice(0, 3), [
      "2026-10-13",
      2,
      1,
    ]);
  });

  it("recomputes later MAU of releases that mark CI", async () => {
    const set = (values) => encodeUserHashes(Float64Array.from(values));
    const r2 = fakeR2({
      "rollups/mise-ci-marked-users/v1/2026-10-10.bin.gz": set([1]),
      "rollups/mise-ci-marked-users/v1/2026-10-11.bin.gz": set([2]),
    });
    const writes = fakeD1();
    const results = await recomputeLaterMau(
      config(r2),
      ["2026-10-10"],
      new Map(),
      "2026-10-11",
    );
    assert.deepEqual(results, [
      { date: "2026-10-11", group: "marked", mau: 2, mauDaysCovered: 2 },
    ]);
    assert.deepEqual(
      writes
        .filter(({ sql }) => sql.startsWith("INSERT"))
        .map(({ sql, params }) => [sql.split(" ")[4], ...params.slice(0, 3)]),
      [["logpush_daily_marked_mau", "2026-10-11", 2, 2]],
    );
  });

  it("recomputes later MAU from stored user sets after a backfill", async () => {
    const set = (values) => encodeUserHashes(Float64Array.from(values));
    const r2 = fakeR2({
      "rollups/mise-users/v1/2026-10-10.bin.gz": set([1, 2]),
      // 2026-10-11 has no Logpush data, so it gets no MAU row
      "rollups/mise-users/v1/2026-10-12.bin.gz": set([2, 3]),
      "rollups/mise-users/v1/2026-10-13.bin.gz": set([4]),
    });
    const writes = fakeD1();
    const results = await recomputeLaterMau(
      config(r2),
      ["2026-10-10"],
      new Map(),
      "2026-10-13",
    );
    assert.deepEqual(results, [
      { date: "2026-10-12", mau: 3, mauDaysCovered: 2 },
      { date: "2026-10-13", mau: 4, mauDaysCovered: 3 },
    ]);
    assert.deepEqual(
      writes
        .filter(({ sql }) => sql.startsWith("INSERT"))
        .map(({ params }) => params.slice(0, 3)),
      [
        ["2026-10-12", 3, 2],
        ["2026-10-13", 4, 3],
      ],
    );
  });

  it("keeps a stored MAU row when user sets in its window have gone missing", async () => {
    const set = (values) => encodeUserHashes(Float64Array.from(values));
    const r2 = fakeR2({
      "rollups/mise-users/v1/2026-10-10.bin.gz": set([1, 2]),
      "rollups/mise-users/v1/2026-10-12.bin.gz": set([2, 3]),
      "rollups/mise-users/v1/2026-10-13.bin.gz": set([4]),
    });
    // 2026-10-13 was computed when 5 days of sets existed.
    const writes = fakeD1({
      mauRows: {
        "2026-10-12": { days_covered: 2 },
        "2026-10-13": { days_covered: 5 },
      },
    });
    const results = await recomputeLaterMau(
      config(r2),
      ["2026-10-10"],
      new Map(),
      "2026-10-13",
    );
    assert.deepEqual(results, [
      { date: "2026-10-12", mau: 3, mauDaysCovered: 2 },
    ]);
    assert.deepEqual(
      writes
        .filter(({ sql }) => sql.startsWith("INSERT"))
        .map(({ params }) => params[0]),
      ["2026-10-12"],
    );
  });

  it("recomputes later MAU in a dry run without touching D1", async () => {
    const set = (values) => encodeUserHashes(Float64Array.from(values));
    const r2 = fakeR2({
      "rollups/mise-users/v1/2026-10-10.bin.gz": set([1, 2]),
      "rollups/mise-users/v1/2026-10-11.bin.gz": set([3]),
    });
    globalThis.fetch = async () => {
      throw new Error("D1 must not be called in a dry run");
    };
    const results = await recomputeLaterMau(
      { ...config(r2), cloudflareApiToken: undefined, dryRun: true },
      ["2026-10-10"],
      new Map(),
      "2026-10-11",
    );
    assert.deepEqual(results, [
      { date: "2026-10-11", mau: 3, mauDaysCovered: 2 },
    ]);
  });

  it("keeps a day's stored MAU when refreshing it with fewer user sets", async () => {
    const r2 = fakeR2({
      "http_requests/jdx.dev/20261013/20261013T000000Z_20261013T235959Z_a.log.gz":
        gzipSync(line({})),
    });
    const writes = fakeD1({ mauRows: { "2026-10-13": { days_covered: 5 } } });
    const result = await refreshDate(config(r2), "2026-10-13", new Map());
    assert.equal(result.mauDaysCovered, 1);
    const inserts = writes
      .filter(({ sql }) => sql.startsWith("INSERT OR REPLACE INTO"))
      .map(({ sql }) => sql.split(" ")[4]);
    assert.ok(inserts.includes("logpush_daily_dau"));
    assert.ok(!inserts.includes("logpush_daily_mau"));
  });

  it("counts mise release downloads from every release zone", async () => {
    const release = (overrides) =>
      line({
        EdgeStartTimestamp: "2026-10-15T12:00:00Z",
        ClientRequestHost: "mise.jdx.dev",
        ClientRequestURI: "/v2026.10.8/mise-v2026.10.8-linux-x64.tar.gz",
        ClientRequestUserAgent: "curl/8.7.1",
        ...overrides,
      });
    const r2 = fakeR2({
      "http_requests/jdx.dev/20261015/20261015T000000Z_20261015T120000Z_a.log.gz":
        gzipSync(
          [
            line({ EdgeStartTimestamp: "2026-10-15T01:00:00Z" }),
            release({}),
            release({ ClientRequestURI: "/v2026.10.8/SHASUMS256.txt" }),
          ].join("\n"),
        ),
      "http_requests/jdx.dev/20261015/20261015T120000Z_20261015T235959Z_b.log.gz":
        gzipSync(release({ EdgeStartTimestamp: "2026-10-15T23:00:00Z" })),
      // en.dev only feeds the release counts, not the mise usage numbers.
      "http_requests/en.dev/20261015/20261015T000000Z_20261015T235959Z_c.log.gz":
        gzipSync(
          [
            release({ ClientRequestHost: "mise.en.dev" }),
            release({
              ClientRequestHost: "mise.en.dev",
              ClientRequestURI: "/v2026.9.0/mise-v2026.9.0-macos-arm64",
              ClientRequestUserAgent: UA,
              ClientIP: "198.51.100.77",
            }),
          ].join("\n"),
        ),
    });
    const writes = fakeD1();
    const result = await refreshDate(
      { ...config(r2), releaseZones: ["jdx.dev", "en.dev"] },
      "2026-10-15",
      new Map(),
    );
    assert.equal(result.dau, 1); // the en.dev mise client is not a user here
    assert.deepEqual(result.miseReleases, {
      complete: true,
      requests: 5,
      binaryRequests: 4,
      otherRequests: 1,
      versions: 2,
    });
    const insert = (table) =>
      writes.find(({ sql }) =>
        sql.startsWith(`INSERT OR REPLACE INTO ${table} `),
      );
    assert.deepEqual(insert("mise_release_daily_downloads").params, [
      "2026-10-15",
      "2026.10.8",
      3,
      1,
      "2026-10-15",
      "2026.9.0",
      1,
      0,
    ]);
    assert.deepEqual(insert("mise_release_download_days").params.slice(0, 3), [
      "2026-10-15",
      4,
      1,
    ]);
  });

  it("does not mark release downloads covered when a zone is missing", async () => {
    const r2 = fakeR2({
      "http_requests/jdx.dev/20261015/20261015T000000Z_20261015T235959Z_a.log.gz":
        gzipSync(line({ EdgeStartTimestamp: "2026-10-15T01:00:00Z" })),
    });
    const writes = fakeD1();
    const result = await refreshDate(
      { ...config(r2), releaseZones: ["jdx.dev", "en.dev"] },
      "2026-10-15",
      new Map(),
    );
    assert.equal(result.miseReleases.complete, false);
    assert.ok(
      writes.some(({ sql }) =>
        sql.startsWith("DELETE FROM mise_release_download_days"),
      ),
    );
    assert.ok(
      !writes.some(({ sql }) =>
        sql.startsWith("INSERT OR REPLACE INTO mise_release_download_days"),
      ),
    );
  });

  it("counts release downloads but stores no usage numbers for a day with only release-zone logs", async () => {
    const r2 = fakeR2({
      "http_requests/en.dev/20261015/20261015T000000Z_20261015T235959Z_c.log.gz":
        gzipSync(
          line({
            EdgeStartTimestamp: "2026-10-15T12:00:00Z",
            ClientRequestHost: "mise.en.dev",
            ClientRequestURI: "/v2026.10.8/mise-v2026.10.8-linux-x64",
          }),
        ),
    });
    const writes = fakeD1();
    const userSets = new Map();
    const result = await refreshDate(
      { ...config(r2), releaseZones: ["jdx.dev", "en.dev"] },
      "2026-10-15",
      userSets,
    );
    assert.equal(result.usageSkipped, true);
    assert.equal(result.dau, undefined);
    assert.equal(result.miseReleases.binaryRequests, 1);
    // jdx.dev has no logs that day, so the release counts are not covered.
    assert.equal(result.miseReleases.complete, false);
    // No user set, MAU, DAU, or install rows for the missing usage logs.
    assert.equal(userSets.size, 0);
    assert.ok(![...r2.store.keys()].some((key) => key.startsWith("rollups/")));
    assert.ok(!writes.some(({ sql }) => /logpush_/.test(sql)));
    assert.deepEqual(
      writes.find(({ sql }) =>
        sql.startsWith("INSERT OR REPLACE INTO mise_release_daily_downloads"),
      ).params,
      ["2026-10-15", "2026.10.8", 1, 0],
    );
  });
});
