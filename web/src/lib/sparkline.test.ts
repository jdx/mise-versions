import assert from "node:assert/strict";
import { test } from "node:test";
import { sparklinePath } from "./sparkline";
import { recentCount } from "./badge";

test("a null value breaks the line", () => {
  assert.equal(
    sparklinePath([0, 10, null, 10, 0], 44, 24),
    "M 2 22 L 12 2 M 32 2 L 42 22",
  );
  assert.equal(sparklinePath([], 44, 24), "");
});

test("badges show that a count is too low", () => {
  const noon = (date: string) => Date.parse(`${date}T12:00:00Z`);
  assert.equal(recentCount(1200, 7, noon("2027-01-09")), "1.2k+");
  assert.equal(recentCount(1200, 7, noon("2027-01-10")), "1.2k");
  assert.equal(recentCount(1200, 30, noon("2027-01-10")), "1.2k+");
});
