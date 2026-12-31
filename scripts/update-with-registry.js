// Run the two independent reads on the same runner. Only the subsequent
// sync step may read the updated TOMLs or write to D1.
import { execFile, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { once } from "node:events";
import {
  loadRegistry,
  parseState,
  serializeState,
} from "./lib/registry-security.js";

const {
  REGISTRY_TOKEN,
  TOKEN_MANAGER_SECRET,
  TOKEN_POOL_SECRET,
  SECURITY_STATE,
  FULL_SECURITY_LOOKUP,
  ...env
} = process.env;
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
if (!REGISTRY_TOKEN || !env.RUNNER_TEMP || !SECURITY_STATE) {
  throw new Error(
    "Registry token, runner temp directory and security state are required",
  );
}

const controller = new AbortController();
async function miseRegistry(args) {
  const { stdout } = await promisify(execFile)("mise", ["registry", ...args], {
    env: { ...env, GITHUB_API_TOKEN: REGISTRY_TOKEN, MISE_JOBS: "12" },
    maxBuffer: 32 * 1024 * 1024,
    signal: controller.signal,
  });
  return stdout;
}

// mise doesn't say when GitHub refused to answer. Asking for the limit is free.
async function limitLeft() {
  try {
    const response = await fetch("https://api.github.com/rate_limit", {
      headers: { Authorization: `Bearer ${REGISTRY_TOKEN}` },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    });
    return (await response.json()).resources.core.remaining > 0;
  } catch {
    return false;
  }
}

async function registry() {
  console.time("Registry security lookup");
  try {
    return await loadRegistry({
      registry: miseRegistry,
      limitLeft,
      previous: existsSync(SECURITY_STATE)
        ? parseState(readFileSync(SECURITY_STATE, "utf8"))
        : null,
      force: FULL_SECURITY_LOOKUP === "true",
    });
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
    `Registry security lookup failed (${lookup.reason.code ?? lookup.reason.signal ?? lookup.reason.message})`,
  );
const { entries, state } = lookup.value;
writeFileSync(`${env.RUNNER_TEMP}/registry.json`, JSON.stringify(entries), {
  flag: "wx",
});
if (state) {
  mkdirSync(dirname(SECURITY_STATE), { recursive: true });
  writeFileSync(SECURITY_STATE, serializeState(state));
  if (env.GITHUB_OUTPUT)
    appendFileSync(env.GITHUB_OUTPUT, "security-changed=true\n");
}
