import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  LOGPUSH_GAPS,
  incompleteLogpushDays,
  isLogpushDayIncomplete,
  isLogpushDayMissing,
  logpushMauWindow,
} from "./logpush-gaps.js";

describe("isLogpushDayMissing", () => {
  it("is true only for days wholly inside a gap", () => {
    const gaps = [
      { start: "2026-03-01T18:00:00Z", end: "2026-03-04T00:00:00Z" },
    ];
    const missing = [
      "2026-02-28",
      "2026-03-01",
      "2026-03-02",
      "2026-03-03",
      "2026-03-04",
    ].filter((date) => isLogpushDayMissing(date, gaps));
    assert.deepEqual(missing, ["2026-03-02", "2026-03-03"]);
  });

  it("lists valid gaps, in order", () => {
    let previous = 0;
    for (const { start, end } of LOGPUSH_GAPS) {
      assert.ok(Date.parse(start) > previous);
      assert.ok(Date.parse(end) > Date.parse(start));
      previous = Date.parse(end);
    }
    assert.equal(isLogpushDayMissing("2026-12-31"), false);
    assert.equal(isLogpushDayMissing("2027-01-01"), true);
    assert.equal(isLogpushDayMissing("2027-01-02"), false);
  });
});

describe("incomplete days", () => {
  const gaps = [
    { start: "2026-03-01T18:00:00Z", end: "2026-03-04T00:00:00Z" },
    { start: "2026-03-04T05:00:00Z", end: "2026-03-04T06:00:00Z" },
    { start: "2026-03-04T09:00:00Z", end: "2026-03-04T10:00:00Z" },
  ];

  it("include partial days, each once", () => {
    assert.deepEqual(incompleteLogpushDays("2026-02-01", "2026-04-01", gaps), [
      "2026-03-01",
      "2026-03-02",
      "2026-03-03",
      "2026-03-04",
    ]);
    assert.deepEqual(incompleteLogpushDays("2026-03-02", "2026-03-03", gaps), [
      "2026-03-02",
      "2026-03-03",
    ]);
    assert.equal(isLogpushDayIncomplete("2026-03-04", gaps.slice(0, 1)), false);
    assert.equal(isLogpushDayIncomplete("2026-03-04", gaps), true);
  });

  it("are counted over the MAU window", () => {
    assert.deepEqual(logpushMauWindow("2026-02-28", 30, gaps), {
      incomplete: false,
      missingDays: 0,
    });
    assert.deepEqual(logpushMauWindow("2026-03-31", 30, gaps), {
      incomplete: true,
      missingDays: 2,
    });
    assert.deepEqual(logpushMauWindow("2026-04-02", 30, gaps), {
      incomplete: true,
      missingDays: 0,
    });
    assert.equal(logpushMauWindow("2026-04-03", 30, gaps).incomplete, false);
  });
});
