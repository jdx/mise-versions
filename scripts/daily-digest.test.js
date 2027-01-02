import { test } from "node:test";
import assert from "node:assert/strict";
import { dateStrAgo } from "./lib/rollup-dates.js";
import {
  audienceSeries,
  changesSection,
  trendSeries,
  moversSection,
  projectsSection,
  releaseNote,
  digestFromData,
  buildDigest,
  toolCoverage,
  digestDay,
} from "./daily-digest.js";

const NOW = Date.parse("2026-10-01T06:00:00Z");

const series = (day, values) =>
  values.map((value, i) => ({
    date: dateStrAgo(day, values.length - 1 - i),
    value,
  }));

test("changes compare the day with yesterday and the 7-day average with the week before", () => {
  const day = "2026-09-30";
  // 14 days: the earlier week is flat at 100; the latest ends on a jump to 220.
  const dau = series(day, [...Array(7).fill(100), ...Array(6).fill(110), 220]);
  const rows = changesSection(
    {
      mau: [
        { date: "2026-09-30", value: 1100 },
        { date: "2026-09-29", value: 1000 },
      ],
      dau,
      downloads: [],
      projects: [],
    },
    day,
  );
  // One day of data is enough for the day comparison but not for the averages.
  assert.deepEqual(rows[0], {
    label: "MAU",
    current: 1100,
    previous: 1000,
    avg: null,
    priorAvg: null,
  });
  assert.equal(rows[1].current, 220);
  assert.equal(rows[1].previous, 110);
  assert.equal(rows[1].avg, (6 * 110 + 220) / 7);
  assert.equal(rows[1].priorAvg, 100);
  // A missing day is null, never an invented zero.
  assert.equal(rows[2].current, null);
});

test("weekend dips show in the day but not in the 7-day average", () => {
  const day = "2026-09-26"; // a Saturday
  // Weekdays 200, weekend days 100, repeating; the week is flat.
  const dau = Array.from({ length: 28 }, (_, i) => {
    const date = dateStrAgo(day, 27 - i);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    return { date, value: weekday === 0 || weekday === 6 ? 100 : 200 };
  });
  const [, row] = changesSection(
    { mau: [], dau, downloads: [], projects: [] },
    day,
  );
  assert.ok(row.current < row.previous);
  assert.equal(row.avg, row.priorAvg);
  const digest = digestFromData(fullData({ day, dau }), NOW);
  assert.match(
    digest.text,
    /DAU: 100, 7d avg 171, \+0\.0% vs the 7 days before; day −100 \(−50\.0%\) vs yesterday/,
  );
});

test("release downloads and stars are daily differences of adjacent snapshots", () => {
  const day = "2026-09-30";
  const projects = [
    {
      name: "mise",
      downloads: [
        { date: "2026-09-28", downloads: 100 },
        { date: "2026-09-29", downloads: 150 },
        { date: "2026-09-30", downloads: 230 },
      ],
      history: [
        { date: "2026-09-28", stars: 10 },
        { date: "2026-09-29", stars: 12 },
        { date: "2026-09-30", stars: 17 },
      ],
    },
    {
      name: "other",
      history: [
        { date: "2026-09-28", stars: 4 },
        { date: "2026-09-29", stars: 5 },
        { date: "2026-09-30", stars: 6 },
      ],
    },
  ];
  const [, , , release, stars] = changesSection(
    { mau: [], dau: [], downloads: [], projects },
    day,
  );
  assert.equal(release.current, 80);
  assert.equal(release.previous, 50);
  assert.equal(stars.current, 6);
  assert.equal(stars.previous, 3);
});

test("release downloads and stars average the full 7-day windows", () => {
  const day = "2026-09-30";
  // 16 daily snapshots (15 differences), cumulative: +10/day for the earlier
  // week, +20/day for the latest.
  const dates = Array.from({ length: 16 }, (_, i) => dateStrAgo(day, 15 - i));
  const cumulative = (perDay) => {
    let total = 1000;
    return dates.map((date, i) => {
      if (i > 0) total += perDay(i);
      return { date, total };
    });
  };
  // Differences are indexed 1..15; the latest 7 are 9..15.
  const downloads = cumulative((i) => (i >= 9 ? 20 : 10));
  const stars = cumulative((i) => (i >= 9 ? 2 : 1));
  const projects = [
    {
      name: "mise",
      downloads: downloads.map((d) => ({ date: d.date, downloads: d.total })),
      history: stars.map((d) => ({ date: d.date, stars: d.total })),
    },
  ];
  const run = (projs) =>
    changesSection({ mau: [], dau: [], downloads: [], projects: projs }, day);
  const [, , , release, starRow] = run(projects);
  assert.deepEqual(
    [release.avg, release.priorAvg, starRow.avg, starRow.priorAvg],
    [20, 10, 2, 1],
  );
  // Without the 15 snapshots the older week needs, only the latest week stays.
  const short = projects.map((p) => ({
    ...p,
    downloads: p.downloads.slice(2),
    history: p.history.slice(2),
  }));
  const [, , , shortRelease, shortStars] = run(short);
  assert.equal(shortRelease.avg, 20);
  assert.equal(shortRelease.priorAvg, null);
  assert.equal(shortStars.priorAvg, null);
  // A gap inside the latest week removes both of its dependent windows.
  const gapped = projects.map((p) => ({
    ...p,
    downloads: p.downloads.filter((d) => d.date !== dateStrAgo(day, 3)),
  }));
  const [, , , gapRelease] = run(gapped);
  assert.equal(gapRelease.avg, null);
  assert.equal(gapRelease.current, 20);
});

test("a counter decrease or gap leaves release downloads without a value", () => {
  const project = (downloads) => ({ name: "mise", downloads, history: [] });
  const release = (p) =>
    changesSection(
      { mau: [], dau: [], downloads: [], projects: [p] },
      "2026-09-30",
    )[3];
  assert.equal(
    release(
      project([
        { date: "2026-09-29", downloads: 200 },
        { date: "2026-09-30", downloads: 150 },
      ]),
    ).current,
    null,
  );
  assert.equal(
    release(
      project([
        { date: "2026-09-27", downloads: 10 },
        { date: "2026-09-30", downloads: 50 },
      ]),
    ).current,
    null,
  );
});

test("trend series keeps gaps as null and ends on the digest day", () => {
  const points = trendSeries(
    [
      { date: "2026-09-30", value: 3 },
      { date: "2026-09-28", value: 1 },
    ],
    "2026-09-30",
    4,
  );
  assert.deepEqual(
    points.map((p) => [p.date, p.value]),
    [
      ["2026-09-27", null],
      ["2026-09-28", 1],
      ["2026-09-29", null],
      ["2026-09-30", 3],
    ],
  );
});

test("movers compare 7-day averages, ignore low volume, sort by change", () => {
  const { up, down } = moversSection([
    { name: "big", this_week: 10500, last_week: 3500 },
    { name: "tiny", this_week: 350, last_week: 35 },
    { name: "drop", this_week: 700, last_week: 6300 },
  ]);
  assert.deepEqual(
    up.map((r) => [r.name, r.avg, r.change]),
    [["big", 1500, 1000]],
  );
  assert.deepEqual(
    down.map((r) => [r.name, r.avg, r.change]),
    [["drop", 100, -800]],
  );
});

test("a star milestone crossed on the digest day is reported", () => {
  const history = [
    { date: "2026-09-29", stars: 999 },
    { date: "2026-09-30", stars: 1001 },
  ];
  const section = projectsSection([{ name: "demo", history }], "2026-09-30");
  assert.deepEqual(section.milestones, ["demo reached 1,000 stars"]);
  assert.deepEqual(section.gains, [{ name: "demo", stars: 1001, change: 2 }]);
});

test("old milestones are not repeated", () => {
  const history = [
    { date: "2026-08-01", stars: 999 },
    { date: "2026-08-02", stars: 1001 },
  ];
  assert.deepEqual(
    projectsSection([{ name: "demo", history }], "2026-09-30").milestones,
    [],
  );
});

test("a milestone is reported on exactly one digest day", () => {
  // The snapshot refresh already ran today, so history includes day + 1.
  const history = [
    { date: "2026-09-29", stars: 999 },
    { date: "2026-09-30", stars: 999 },
    { date: "2026-10-01", stars: 1001 },
  ];
  const project = { name: "demo", history };
  assert.deepEqual(projectsSection([project], "2026-09-30").milestones, []);
  assert.deepEqual(projectsSection([project], "2026-10-01").milestones, [
    "demo reached 1,000 stars",
  ]);
  // Next run after a missed refresh: same snapshot, a later digest day.
  assert.deepEqual(projectsSection([project], "2026-10-02").milestones, []);
});

test("a stale snapshot does not repeat a milestone it already announced", () => {
  const history = [
    { date: "2026-09-27", stars: 999 },
    { date: "2026-09-28", stars: 1001 },
  ];
  assert.deepEqual(
    projectsSection([{ name: "demo", history }], "2026-09-30").milestones,
    [],
  );
});

test("star gains list every tracked project, biggest first", () => {
  const project = (name, from, to) => ({
    name,
    history: [
      { date: "2026-09-29", stars: from },
      { date: "2026-09-30", stars: to },
    ],
  });
  const projects = [
    project("quiet", 50, 50),
    project("a", 10, 12),
    ...Array.from({ length: 10 }, (_, i) => project(`p${i}`, 100, 101)),
    project("b", 100, 110),
  ];
  const { gains, missing } = projectsSection(projects, "2026-09-30");
  assert.equal(gains.length, 13);
  assert.equal(gains[0].name, "b");
  assert.equal(gains.at(-1).name, "quiet");
  assert.deepEqual(missing, []);
});

test("projects without yesterday's snapshot are reported, not silently dropped", () => {
  const section = projectsSection(
    [{ name: "demo", history: [{ date: "2026-09-30", stars: 10 }] }],
    "2026-09-30",
  );
  assert.deepEqual(section.gains, []);
  assert.deepEqual(section.missing, ["demo"]);
});

test("a project gap makes the stars total unavailable and warns", () => {
  const withSnapshots = (name) => ({
    name,
    history: [
      { date: "2026-09-29", stars: 10 },
      { date: "2026-09-30", stars: 12 },
    ],
  });
  const gap = { name: "gap", history: [{ date: "2026-09-30", stars: 5 }] };
  const digest = digestFromData(
    fullData({ projects: [withSnapshots("mise"), gap] }),
    NOW,
  );
  assert.match(digest.text, /Star snapshots missing for gap/);
  assert.match(digest.text, /Stars gained: no data/);
});

test("the latest release comes from the release record, not monthly markers", () => {
  const release = {
    tag_name: "v2026.10.1",
    published_at: "2026-09-30T12:00:00Z",
  };
  assert.equal(
    releaseNote(release, NOW),
    "Latest release: mise v2026.10.1 (2026-09-30)",
  );
  assert.equal(
    releaseNote({ ...release, published_at: "2026-09-01T12:00:00Z" }, NOW),
    null,
  );
  assert.equal(releaseNote(null, NOW), null);
});

const fullData = (overrides = {}) => {
  const day = overrides.day ?? "2026-09-30";
  const days = 35;
  return {
    day,
    mau: series(day, Array(days).fill(1000)),
    dau: series(day, Array(days).fill(200)),
    downloads: series(day, Array(days).fill(1000)),
    toolDaily: series(day, Array(14).fill(980)),
    movers: [{ name: "big", this_week: 10500, last_week: 3500 }],
    projects: [
      {
        name: "mise",
        history: [
          { date: "2026-09-29", stars: 100 },
          { date: "2026-09-30", stars: 103 },
        ],
        downloads: [],
      },
    ],
    release: null,
    ...overrides,
  };
};

test("the digest leads with 7-day average changes and keeps the day comparison", () => {
  const data = fullData();
  // The latest week averages 1,100 against 1,000 before, ending on a dip.
  data.downloads = series(data.day, [
    ...Array(28).fill(1000),
    ...Array(5).fill(1200),
    1000,
    700,
  ]);
  data.toolDaily = data.downloads
    .slice(-14)
    .map((r) => ({ ...r, value: r.value * 0.98 }));
  const digest = digestFromData(data, NOW);
  assert.equal(
    digest.subject,
    "mise daily digest 2026-09-30 · downloads +10.0% (7d avg)",
  );
  assert.match(digest.text, /Changes on 2026-09-30/);
  assert.match(
    digest.text,
    /Tool downloads: 700, 7d avg 1,100, \+10\.0% vs the 7 days before; day −300 \(−30\.0%\) vs yesterday/,
  );
  assert.match(digest.text, /Up: big: 1,500\/day \(\+1,000, \+200\.0%\)/);
  assert.match(digest.text, /mise: \+3 \(103 total\)/);
  // Rows without two full weeks say so instead of silently omitting the comparison.
  assert.match(digest.text, /mise release downloads: no data/);
  assert.match(digest.text, /Stars gained: 3, no 7d comparison/);
  // The sparklines line up whatever the label lengths.
  const columns = digest.text
    .split("\n")
    .filter((l) => /^- (MAU|DAU|Tool downloads) +[▁-█]/.test(l))
    .map((l) => l.search(/[▁-█]/));
  assert.equal(columns.length, 3);
  assert.equal(new Set(columns).size, 1);
  assert.doesNotMatch(digest.text, /Data warnings/);
  // One combined chart per topic rather than one chart per metric.
  assert.match(digest.html, /Changes on 2026-09-30/);
  assert.match(digest.html, /7-day average vs the 7 days before/);
  assert.match(digest.html, /Last 14 days/);
  assert.match(digest.html, /Tool download movers/);
  assert.match(digest.html, /Stars gained/);
  assert.equal(digest.html.match(/<h2/g).length, 4);
});

test("stale rollups produce a warning in the email", () => {
  const digest = digestFromData(
    fullData({
      mau: [{ date: "2026-09-28", value: 1 }],
      dau: [],
      downloads: [],
      toolDaily: [{ date: "2026-09-30", value: 100 }],
      projects: [],
    }),
    NOW,
  );
  assert.match(digest.text, /Data warnings/);
  assert.match(digest.text, /MAU rollup is stale \(latest 2026-09-28/);
  assert.match(
    digest.text,
    /Per-tool rollup is incomplete \(2026-09-30 has no daily total/,
  );
  assert.match(digest.text, /Project snapshot is stale/);
  assert.doesNotMatch(digest.text, /Tool download movers/);
});

test("a partial day anywhere in the two weeks omits the movers", () => {
  const toolDaily = series("2026-09-30", Array(14).fill(980)).map((r) =>
    r.date === "2026-09-20" ? { ...r, value: 100 } : r,
  );
  const digest = digestFromData(fullData({ toolDaily }), NOW);
  assert.match(digest.text, /2026-09-20 has a partial set of tool rows/);
  assert.doesNotMatch(digest.text, /Tool download movers/);
});

test("missing data renders without NaN or undefined", () => {
  const digest = digestFromData(
    fullData({ mau: [], dau: [], downloads: [], toolDaily: [], movers: [] }),
    NOW,
  );
  for (const out of [digest.text, digest.html, digest.subject])
    assert.doesNotMatch(out, /NaN|undefined|Infinity/);
  assert.match(digest.text, /MAU: no data/);
});

test("html escapes names coming from data", () => {
  const digest = digestFromData(
    fullData({
      movers: [{ name: "<b>x</b>", this_week: 6300, last_week: 700 }],
    }),
    NOW,
  );
  assert.doesNotMatch(digest.html, /<b>x<\/b>/);
  assert.match(digest.html, /&lt;b&gt;x&lt;\/b&gt;/);
});

const dayRows = (day, count, value) =>
  Array.from({ length: count }, (_, i) => ({
    date: dateStrAgo(day, i),
    value,
  }));

test("tool coverage flags a partly written day", () => {
  const totals = dayRows("2026-09-30", 14, 1000);
  assert.equal(
    toolCoverage(dayRows("2026-09-30", 14, 980), totals, "2026-09-30").complete,
    true,
  );
  const partial = dayRows("2026-09-30", 14, 980).map((r) =>
    r.date === "2026-09-28" ? { ...r, value: 300 } : r,
  );
  const result = toolCoverage(partial, totals, "2026-09-30");
  assert.equal(result.complete, false);
  assert.deepEqual(result.problems, [
    "2026-09-28 has a partial set of tool rows",
  ]);
});

test("tool coverage flags a partial day when most of the window is equally partial", () => {
  const totals = dayRows("2026-09-30", 14, 1000);
  const tools = dayRows("2026-09-30", 14, 1000).map((r, i) =>
    i < 10 ? { ...r, value: 850 } : r,
  );
  const result = toolCoverage(tools, totals, "2026-09-30");
  assert.equal(result.complete, false);
  assert.equal(result.problems.length, 10);
});

test("tool coverage accepts a stable share of unmapped tools", () => {
  const totals = dayRows("2026-09-30", 14, 1000);
  assert.equal(
    toolCoverage(dayRows("2026-09-30", 14, 700), totals, "2026-09-30").complete,
    true,
  );
});

test("tool coverage flags partial days even when most of the window is partial", () => {
  const totals = dayRows("2026-09-30", 14, 1000);
  const tools = dayRows("2026-09-30", 14, 1000).map((r, i) =>
    i < 8 ? { ...r, value: 850 } : r,
  );
  const result = toolCoverage(tools, totals, "2026-09-30");
  assert.equal(result.complete, false);
  assert.equal(result.problems.length, 8);
});

test("a zero-download day has no tool rows and is still complete", () => {
  const totals = dayRows("2026-09-30", 14, 1000).map((r) =>
    r.date === "2026-09-25" ? { ...r, value: 0 } : r,
  );
  const tools = dayRows("2026-09-30", 14, 980).filter(
    (r) => r.date !== "2026-09-25",
  );
  assert.equal(toolCoverage(tools, totals, "2026-09-30").complete, true);
});

test("most days missing tool rows is not treated as typical", () => {
  const totals = dayRows("2026-09-30", 14, 1000);
  const result = toolCoverage(
    dayRows("2026-09-30", 2, 980),
    totals,
    "2026-09-30",
  );
  assert.equal(result.complete, false);
  assert.equal(result.problems.length, 12);
});

test("tool rows left on a zero-download day are flagged as stale", () => {
  const totals = dayRows("2026-09-30", 14, 1000).map((r) =>
    r.date === "2026-09-25" ? { ...r, value: 0 } : r,
  );
  assert.deepEqual(
    toolCoverage(dayRows("2026-09-30", 14, 980), totals, "2026-09-30").problems,
    ["2026-09-25 has stale tool rows"],
  );
});

test("tool rows above the daily total are flagged as stale", () => {
  const totals = dayRows("2026-09-30", 14, 1000);
  const withStale = (value) =>
    dayRows("2026-09-30", 14, 980).map((r) =>
      r.date === "2026-09-28" ? { ...r, value } : r,
    );
  // Above the daily total.
  assert.deepEqual(
    toolCoverage(withStale(1200), totals, "2026-09-30").problems,
    ["2026-09-28 has stale tool rows"],
  );
  // A share that rises while staying under the total is legitimate (a tool
  // added to the catalog), not stale.
  const risen = dayRows("2026-09-30", 14, 700).map((r) =>
    r.date === "2026-09-28" ? { ...r, value: 900 } : r,
  );
  assert.equal(toolCoverage(risen, totals, "2026-09-30").complete, true);
});

test("sampling noise just above the daily total is not stale", () => {
  // Real figures from 2026-11-25: Analytics Engine's per-tool query summed one
  // download more than its daily-total query.
  const totals = dayRows("2026-11-26", 14, 598377);
  const tools = dayRows("2026-11-26", 14, 598378);
  assert.equal(toolCoverage(tools, totals, "2026-11-26").complete, true);
  // A real leftover row still is.
  const leftover = tools.map((r) =>
    r.date === "2026-11-25" ? { ...r, value: 598377 + 5000 } : r,
  );
  assert.deepEqual(toolCoverage(leftover, totals, "2026-11-26").problems, [
    "2026-11-25 has stale tool rows",
  ]);
});

test("a day with downloads but no tool rows is flagged", () => {
  const totals = dayRows("2026-09-30", 14, 1000);
  const tools = dayRows("2026-09-30", 14, 980).filter(
    (r) => r.date !== "2026-09-25",
  );
  assert.deepEqual(toolCoverage(tools, totals, "2026-09-30").problems, [
    "2026-09-25 is missing tool rows",
  ]);
});

test("control characters never reach the subject line", () => {
  const digest = buildDigest({
    day: "2026-09-30",
    changes: [],
    trends: [],
    warnings: [],
    milestones: ["evil\r\nBcc: x@example.com reached 100 stars"],
  });
  assert.doesNotMatch(digest.subject, /[\r\n]/);
});

test("digest DAU/MAU follow Logpush with the site's merge rules", () => {
  const { dau, mau } = audienceSeries(
    {
      dau: [
        { date: "2026-10-01", dau: 7000 },
        { date: "2026-10-02", dau: 6000 }, // version_request events stopped
      ],
      mau: [
        { date: "2026-10-30", mau: 50000 },
        { date: "2026-10-31", mau: 30000 }, // collapsing after the cutover
        { date: "2026-11-01", mau: 29000 },
      ],
    },
    {
      dau: [{ date: "2026-10-02", dau: 30000 }],
      mau: [
        // partial windows only replace a smaller older number on the same day
        { date: "2026-10-30", mau: 40000, days_covered: 29 },
        { date: "2026-10-31", mau: 190000, days_covered: 30 },
        { date: "2026-11-01", mau: 189000, days_covered: 29 },
      ],
    },
    { dau: "2026-10-02", mau: "2026-10-31" },
  );
  assert.deepEqual(dau, [
    { date: "2026-10-01", value: 7000 },
    { date: "2026-10-02", value: 30000 },
  ]);
  assert.deepEqual(mau, [
    { date: "2026-10-30", value: 50000 },
    { date: "2026-10-31", value: 190000 },
    { date: "2026-11-01", value: 189000 },
  ]);
});

test("digest DAU/MAU keep the older rollups before Logpush data exists", () => {
  const { dau, mau } = audienceSeries(
    {
      dau: [{ date: "2026-10-01", dau: 7000 }],
      mau: [{ date: "2026-10-01", mau: 50000 }],
    },
    { dau: [], mau: [] },
    { dau: null, mau: null },
  );
  assert.deepEqual(dau, [{ date: "2026-10-01", value: 7000 }]);
  assert.deepEqual(mau, [{ date: "2026-10-01", value: 50000 }]);
});

test("the digest day follows the rollup run, not a late start", () => {
  const now = Date.parse("2026-12-14T04:30:00Z");
  // The rollups started on Dec 13 and covered Dec 12; the digest they trigger
  // reports Dec 12 even when it starts after midnight UTC.
  assert.equal(digestDay("2026-12-13T15:59:23Z", now), "2026-12-12");
  assert.equal(digestDay(undefined, now), "2026-12-13");
  assert.equal(digestDay("", now), "2026-12-13");
  // A timestamp from the future never moves the day past the clock.
  assert.equal(digestDay("2026-12-20T00:00:00Z", now), "2026-12-13");
  assert.throws(() => digestDay("yesterday", now), /Invalid DIGEST_AS_OF/);
});

test("a day with lost request logs is a gap, not a slump", () => {
  const day = "2027-01-02";
  const rows = (value) =>
    Array.from({ length: 30 }, (_, i) => ({ date: dateStrAgo(day, i), value }))
      .filter((r) => r.date !== "2027-01-01")
      .map((r) => (r.date === day ? { ...r, value: value / 2 } : r));
  const digest = digestFromData(
    fullData({
      day,
      dau: rows(1000),
      downloads: rows(5000),
      toolDaily: rows(5000),
    }),
    Date.parse("2027-01-03T10:00:00Z"),
  );
  assert.match(
    digest.text,
    /Request logs are incomplete for 2026-12-31, 2027-01-01, 2027-01-02/,
  );
  assert.match(digest.text, /DAU: no data/);
  assert.match(digest.text, /Tool downloads: no data/);
  assert.match(digest.text, /tool movers omitted/);
  assert.doesNotMatch(digest.text, /(DAU|Tool downloads) rollup is stale/);
  assert.doesNotMatch(digest.subject, /downloads/);
});

test("the digest of a day without any logs does not call MAU stale", () => {
  const mau = (latest) => series(latest, Array(30).fill(9000));
  const text = (day, latest) =>
    digestFromData(
      fullData({ day, mau: mau(latest) }),
      Date.parse(`${day}T10:00:00Z`) + 86_400_000,
    ).text;
  assert.doesNotMatch(text("2027-01-01", "2026-12-31"), /MAU rollup is stale/);
  // A partial day has a MAU row, so a missing one is reported.
  assert.match(text("2027-01-02", "2026-12-31"), /MAU rollup is stale/);
});

test("the digest says that MAU is low while its 30 days include lost logs", () => {
  const text = (day) =>
    digestFromData(fullData({ day }), Date.parse(`${day}T10:00:00Z`)).text;
  assert.match(text("2027-01-20"), /MAU is slightly low: .*2027-01-01/);
  assert.match(text("2027-02-13"), /MAU is slightly low: .*2027-01-02/);
  assert.doesNotMatch(text("2027-02-14"), /MAU is slightly low/);
});
