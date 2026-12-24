import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanTrackingField, createTrackingFunctions } from "./tracking";

test("tracking fields must be short strings without control characters", () => {
  assert.equal(cleanTrackingField(" aqua:nektos/act "), "aqua:nektos/act");
  assert.equal(cleanTrackingField("a".repeat(256)), "a".repeat(256));
  for (const bad of [
    undefined,
    null,
    42,
    {},
    "",
    "  ",
    "a\nb",
    "a".repeat(257),
  ]) {
    assert.equal(cleanTrackingField(bad), null);
  }
});

test("a download is recorded as one Analytics Engine event", () => {
  const points: unknown[] = [];
  const events = {
    writeDataPoint: (point: unknown) => points.push(point),
  } as unknown as AnalyticsEngineDataset;
  createTrackingFunctions(events).trackDownload(
    "act",
    "0.2.60",
    "hash",
    "linux",
    null,
    "aqua:nektos/act",
  );
  assert.deepEqual(points, [
    {
      blobs: [
        "download",
        "act",
        "0.2.60",
        "linux",
        "",
        "aqua:nektos/act",
        "aqua",
      ],
      doubles: [1],
      indexes: ["hash"],
    },
  ]);
});
