import assert from "node:assert/strict";
import { test } from "node:test";
import { sparklinePath } from "./sparkline";
import { recentDownloads } from "./badge";

test("a null value breaks the line", () => {
  assert.equal(
    sparklinePath([0, 10, null, 10, 0], 44, 24),
    "M 2 22 L 12 2 M 32 2 L 42 22",
  );
  assert.equal(
    sparklinePath([10, null, 5], 44, 24),
    "M 2 2 h 1 M 42 12 h 1",
    "a day on its own stays visible",
  );
  assert.equal(sparklinePath([], 44, 24), "");
});

test("badges show that a count is too low", () => {
  const noon = (date: string) => Date.parse(`${date}T12:00:00Z`);
  const text = (count: number, days: number, date: string) =>
    recentDownloads(count, days, noon(date));
  assert.equal(text(1200, 7, "2027-01-09"), "1.2k+ downloads");
  assert.equal(text(1200, 7, "2027-01-10"), "1.2k downloads");
  assert.equal(text(1200, 30, "2027-01-10"), "1.2k+ downloads");
  assert.equal(text(0, 7, "2027-01-09"), "0+ downloads");
  assert.equal(text(0, 7, "2027-01-10"), "no downloads");
});
