// Run the two independent reads on the same runner. Only the subsequent
// sync step may read the updated TOMLs or write to D1.
import { execFile, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { once } from "node:events";

const { REGISTRY_TOKEN, TOKEN_MANAGER_SECRET, TOKEN_POOL_SECRET, ...env } =
  process.env;
// Do not let ambient credentials override the registry token or flow
// into the host-side fetch helpers.
for (const key of [
  "API_SECRET",
  "GITHUB_API_TOKEN",
  "GITHUB_TOKEN",
  "MISE_GITHUB_TOKEN",
  "GH_TOKEN",
]) {
  delete env[key];
}
if (!REGISTRY_TOKEN || !env.RUNNER_TEMP) {
  throw new Error("Registry token and runner temp directory are required");
}

const controller = new AbortController();
async function registry() {
  console.time("Registry security lookup");
  try {
    const { stdout } = await promisify(execFile)(
      "mise",
      ["registry", "--json", "--security"],
      {
        env: { ...env, GITHUB_API_TOKEN: REGISTRY_TOKEN, MISE_JOBS: "12" },
        maxBuffer: 32 * 1024 * 1024,
        signal: controller.signal,
      },
    );
    return stdout;
  } finally {
    console.timeEnd("Registry security lookup");
  }
}

async function update() {
  console.time("Version fetch");
  try {
    const child = spawn("./scripts/update.sh", [], {
      env: { ...env, TOKEN_MANAGER_SECRET, TOKEN_POOL_SECRET },
      stdio: "inherit",
    });
    const [code, signal] = await once(child, "close");
    if (code !== 0) throw new Error(`update.sh failed (${signal || code})`);
  } catch (error) {
    controller.abort();
    throw error;
  } finally {
    console.timeEnd("Version fetch");
  }
}

// Let update.sh clean up its workers on a registry error. Never publish a
// snapshot or repeat the expensive lookup if either operation failed.
const [fetchResult, lookup] = await Promise.allSettled([update(), registry()]);
if (fetchResult.status === "rejected") throw fetchResult.reason;
if (lookup.status === "rejected")
  throw new Error(
    `Registry security lookup failed (${lookup.reason.code ?? lookup.reason.signal ?? "unknown"})`,
  );
writeFileSync(`${env.RUNNER_TEMP}/registry.json`, lookup.value, { flag: "wx" });
