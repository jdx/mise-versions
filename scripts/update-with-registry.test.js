import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "update-registry-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "scripts"));
  mkdirSync(join(cwd, "docs"));
  const write = (name, contents) =>
    writeFileSync(join(cwd, name), contents, { mode: 0o700 });
  const read = (name) => readFileSync(join(cwd, name), "utf8");
  const run = (script, ...args) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL(script, import.meta.url)), ...args],
      {
        cwd,
        encoding: "utf8",
        timeout: 10000,
        env: {
          PATH: cwd + ":/usr/bin:/bin",
          RUNNER_TEMP: cwd,
          ...(args.length
            ? {
                API_SECRET: "api",
                SYNC_API_URL: "https://mock.invalid",
                NODE_OPTIONS: "--import=./mock.mjs",
              }
            : {
                REGISTRY_TOKEN: "registry",
                SECURITY_STATE: "saved/state.json",
                GITHUB_OUTPUT: join(cwd, "output"),
                NODE_OPTIONS: "--import=./limit.mjs",
                GITHUB_API_TOKEN: "ambient",
                API_SECRET: "ambient",
                TOKEN_MANAGER_SECRET: "admin",
                TOKEN_POOL_SECRET: "pool",
              }),
        },
      },
    );
  write(
    "mock.mjs",
    `
    import { writeFileSync } from "node:fs";
    globalThis.fetch = async (_, options) => {
      writeFileSync("payload", options.body);
      return Response.json({errors: 0, total: 2, upserted: 2, deleted: 0});
    };
  `,
  );
  write(
    "limit.mjs",
    `
    import { writeFileSync } from "node:fs";
    globalThis.fetch = async (url, options) => {
      if (url !== "https://api.github.com/rate_limit") throw new Error(url);
      if (options.headers.Authorization !== "Bearer registry")
        throw new Error("wrong token");
      writeFileSync("looked-up", "");
      return Response.json({resources: {core: {remaining: 1}}});
    };
  `,
  );
  return { cwd, write, read, run };
}

test("registry and fetch overlap with separate credentials, then sync the new TOML", (t) => {
  const { cwd, write, read, run } = fixture(t);
  // Each command must see its peer start before it can finish.
  write(
    "mise",
    `#!/bin/sh
set -e
test "$*" = "registry --json --security"
test "$GITHUB_API_TOKEN" = registry
test "$MISE_JOBS" = 12
test -z "$REGISTRY_TOKEN$TOKEN_MANAGER_SECRET$TOKEN_POOL_SECRET$API_SECRET"
mkdir lookup
for i in $(seq 1 100); do test -d fetching && break; sleep 0.05; done
test -d fetching
echo '[{"short":"original","aliases":["alias"],"backends":["github:a/b"],"security":["checksum"]},{"short":"extra","backends":["github:a/c"]}]'
`,
  );
  write(
    "scripts/update.sh",
    `#!/bin/sh
set -e
test "$TOKEN_MANAGER_SECRET:$TOKEN_POOL_SECRET" = admin:pool
test -z "$REGISTRY_TOKEN$GITHUB_API_TOKEN$API_SECRET"
test -z "$MISE_JOBS"
mkdir fetching
for i in $(seq 1 100); do test -d lookup && break; sleep 0.05; done
test -d lookup
printf '[versions."2.0"]\\n[versions."3.0-rc"]\\nprerelease=true\\n' > docs/alias.toml
`,
  );
  write("docs/alias.toml", '[versions."1.0"]');
  const update = run("./update-with-registry.js");
  assert.equal(update.status, 0, update.stderr);
  const sync = run("./sync-to-d1.js", "registry.json");
  assert.equal(sync.status, 0, sync.stderr);
  const { tools } = JSON.parse(read("payload"));
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["alias", "extra"],
  );
  assert.equal(tools[0].latest_version, "3.0-rc");
  assert.equal(tools[0].latest_stable_version, "2.0");
  assert.deepEqual(tools[0].security, ["checksum"]);
  assert.equal(read("output"), "security-changed=true\n");

  // The next run keeps the details, without a lookup or a change to save.
  write(
    "mise",
    `#!/bin/sh
set -e
test "$*" = "registry --json"
echo '[{"short":"original","aliases":["alias"],"backends":["github:a/b"]},{"short":"extra","backends":["github:a/c"]}]'
`,
  );
  write("scripts/update.sh", "#!/bin/sh\n");
  rmSync(join(cwd, "registry.json"));
  rmSync(join(cwd, "output"));
  const next = run("./update-with-registry.js");
  assert.equal(next.status, 0, next.stderr);
  assert.ok(!existsSync(join(cwd, "output")));
  assert.equal(run("./sync-to-d1.js", "registry.json").status, 0);
  assert.deepEqual(JSON.parse(read("payload")).tools, tools);
});

test("neither failure publishes a snapshot", (t) => {
  const { cwd, write, run } = fixture(t);
  const registry = `echo '[{"short":"a","backends":["github:a/b"]}]'`;
  // Fails only once the lookup is done, so that nothing may be saved early.
  const late =
    "for i in $(seq 1 100); do test -e looked-up && break; sleep 0.05; done\ntest -e looked-up && touch waited\nsleep 0.2\nexit 1";
  for (const [mise, update] of [
    ["exit 1", "exit 0"],
    [registry, late],
  ]) {
    write("mise", "#!/bin/sh\n" + mise);
    write("scripts/update.sh", "#!/bin/sh\n" + update);
    assert.equal(run("./update-with-registry.js").status, 1);
    for (const file of ["registry.json", "saved", "output"])
      assert.ok(!existsSync(join(cwd, file)));
  }
  assert.ok(existsSync(join(cwd, "waited")));
});

test("missing or invalid snapshots cannot trigger a fallback lookup or POST", (t) => {
  const { cwd, write, run } = fixture(t);
  write("mise", "#!/bin/sh\ntouch fallback");
  for (const data of [null, "{", "[]", "[{}]"]) {
    if (data) write("registry.json", data);
    assert.equal(run("./sync-to-d1.js", "registry.json").status, 1);
    for (const file of ["fallback", "payload"])
      assert.ok(!existsSync(join(cwd, file)));
  }
});
