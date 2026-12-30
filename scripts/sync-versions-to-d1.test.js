import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("version sync reports complete deltas only on first-attempt success", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "version-sync-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "docs"));
  writeFileSync(join(cwd, "docs/sample.toml"), '[versions]\n"1" = {}\n');
  writeFileSync(
    join(cwd, "mock.mjs"),
    `
    let first = true;
    globalThis.fetch = async () => {
      if (process.env.RETRY && first) {
        first = false;
        return new Response("partial commit",{status:503});
      }
      return Response.json({tools_processed:1, versions_upserted:1, versions_changed:1, new_versions:1, errors:0});
    };
  `,
  );
  const run = (retry) =>
    execFileSync(
      process.execPath,
      [
        "--import=./mock.mjs",
        fileURLToPath(new URL("./sync-versions-to-d1.js", import.meta.url)),
      ],
      {
        cwd,
        encoding: "utf8",
        env: {
          RETRY: retry,
          API_SECRET: "fixture",
          SYNC_API_URL: "https://example.invalid",
        },
        stdio: "pipe",
      },
    );
  const normal = run("");
  assert.match(normal, /Versions inserted or updated: 1/);
  assert.match(normal, /New versions: 1/);
  const retry = run("1");
  assert.match(retry, /Versions synced: 1/);
  assert.match(retry, /Change counts unavailable after retry/);
  assert.doesNotMatch(retry, /Versions inserted or updated:|New versions:/);
});
