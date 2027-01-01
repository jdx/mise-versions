import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { updateVersionHostFallbacks } from "./update-version-host-fallbacks.js";

test("lower-range migrations and aliases need upstream listings across registry revisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-fallbacks-"));
  try {
    writeFileSync(
      join(dir, "ecspresso.toml"),
      `
backends = [
  { full = "packslip:github.com/kayac/ecspresso", min_version = "3.0.0" },
  "aqua:kayac/ecspresso",
]
aliases = ["ecs"]
`,
    );
    writeFileSync(
      join(dir, "ghorg.toml"),
      `
[[backends]]
full = "packslip:github.com/gabrie30/ghorg"
min_version = "1.11.17"

[[backends]]
full = "aqua:gabrie30/ghorg"
`,
    );
    writeFileSync(
      join(dir, "max-only.toml"),
      `
[[backends]]
full = "github:example/renamed"
max_version = "3.0.0"
`,
    );
    writeFileSync(
      join(dir, "unbounded.toml"),
      `
backends = [
  { full = "packslip:github.com/example/project", attestations_since = "2.0.0" },
  "aqua:example/project",
]
aliases = ["unbounded-alias"]
`,
    );
    writeFileSync(
      join(dir, "same-min.toml"),
      `
backends = [
  { full = "packslip:github.com/example/project", min_version = "3.0.0" },
  { full = "github:example/project", min_version = "3.0.0" },
]
`,
    );
    const before = ["previously-bounded", "ecs", "max-only"];
    const expanded = updateVersionHostFallbacks(dir, before);
    assert.deepEqual(expanded, [
      "ecs",
      "ecspresso",
      "ghorg",
      "previously-bounded",
    ]);
    writeFileSync(
      join(dir, "ecspresso.toml"),
      'backends = ["aqua:kayac/ecspresso"]\n',
    );
    assert.deepEqual(updateVersionHostFallbacks(dir, expanded), expanded);
    // Removing bounds later must not restore a misleading shared list.
    assert.deepEqual(updateVersionHostFallbacks(dir, ["ecspresso", "ecs"]), [
      "ecs",
      "ecspresso",
      "ghorg",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
