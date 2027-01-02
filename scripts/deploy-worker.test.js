import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const upload = {
  type: "version-upload",
  worker_name: "mise-versions",
  version_id: "11111111-2222-4333-8444-555555555555",
};

function deploy(t, records, worker = "mise-versions") {
  const dir = mkdtempSync(join(tmpdir(), "deploy-worker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "aube"),
    `#!/bin/bash
set -eu
case "$*" in
  "$UPLOAD_CMD")
    printf '%s\\n' "$RECORDS" >> "$WRANGLER_OUTPUT_FILE_PATH" ;;
  "--dir web exec cf workers deployments create --worker $WORKER --strategy percentage --versions "*)
    printf '%s' "\${!#}" > "$RESULT" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "sleep"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  const result = join(dir, "result");
  const { status, stderr } = spawnSync(
    "bash",
    ["scripts/deploy-worker.sh", worker],
    {
      encoding: "utf8",
      env: {
        PATH: dir + ":" + process.env.PATH,
        CLOUDFLARE_ACCOUNT_ID: "test",
        CLOUDFLARE_API_TOKEN: "test",
        RECORDS: records.map((r) => JSON.stringify(r)).join("\n"),
        RESULT: result,
        WORKER: worker,
        UPLOAD_CMD:
          worker === "mise-archive-list"
            ? "--dir archive-list exec cf workers versions create --prebuilt --mode version"
            : "--dir web exec cf workers versions create --prebuilt",
      },
    },
  );
  return {
    status,
    stderr,
    versions: existsSync(result)
      ? JSON.parse(readFileSync(result, "utf8"))
      : null,
  };
}

test("deploy exactly the version from this upload", (t) => {
  const result = deploy(t, [upload]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.versions, [
    { version_id: upload.version_id, percentage: 100 },
  ]);
});

test("do not deploy a missing, ambiguous or unrelated version", (t) => {
  for (const records of [
    [],
    [upload, upload],
    [{ ...upload, worker_name: "other" }],
    [{ ...upload, version_id: null }],
  ]) {
    const result = deploy(t, records);
    assert.notEqual(result.status, 0);
    assert.equal(result.versions, null);
  }
});

test("archive deploy selects only the archive upload", (t) => {
  const worker = "mise-archive-list";
  const result = deploy(
    t,
    [
      upload,
      {
        ...upload,
        worker_name: worker,
        version_id: "22222222-2222-4333-8444-555555555555",
      },
    ],
    worker,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.versions, [
    { version_id: "22222222-2222-4333-8444-555555555555", percentage: 100 },
  ]);
  const missing = deploy(t, [upload], worker);
  assert.notEqual(missing.status, 0);
  assert.equal(missing.versions, null);
});
