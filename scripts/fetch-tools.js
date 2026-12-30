// Keep the HTTP connection pool alive across tools, never the token.
// Each run_fetch still has its own shell, timeout, status file and retries.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { CheckoutError, checkoutToken } from "./github-token.js";

const parallel = Number(process.argv[2]);
if (!Number.isSafeInteger(parallel) || parallel < 1)
  throw new Error("Invalid fetch concurrency");
const { TOKEN_POOL_SECRET, ...env } = process.env;
const tools = readFileSync(0, "utf8").split("\n").filter(Boolean);
const pending = tools.values();

async function run(tool) {
  const child = spawn("bash", ["-c", 'run_fetch "$1"', "--", tool], {
    env,
    stdio: ["ignore", "inherit", "inherit", "pipe"],
  });
  const channel = child.stdio[3];
  const abort = new AbortController();
  // A timed-out worker may disappear while its checkout is in flight.
  channel.on("error", () => abort.abort());
  const requests = createInterface({ input: channel });
  requests.on("error", () => abort.abort());
  // The shell blocks on its read before sending another request.
  requests.on("line", async (request) => {
    if (request !== "checkout") {
      channel.destroy();
      return;
    }
    let reply = "";
    try {
      reply = await checkoutToken(
        env.TOKEN_MANAGER_URL,
        TOKEN_POOL_SECRET,
        abort.signal,
      );
    } catch (error) {
      if (abort.signal.aborted) return;
      // Never log raw network errors, credentials or response bodies.
      console.error(
        error instanceof CheckoutError
          ? error.message
          : "Token checkout transport failed",
      );
    }
    if (!abort.signal.aborted) channel.write(reply + "\n");
  });
  try {
    // run_fetch records listing failures in the per-tool status file.
    // A failed wrapper itself means we cannot trust this run.
    const [code] = await once(child, "exit");
    if (code !== 0) process.exitCode = 1;
  } finally {
    abort.abort();
    requests.close();
    channel.destroy();
  }
}

async function worker() {
  for (const tool of pending) await run(tool);
}
await Promise.all(
  Array.from({ length: Math.min(parallel, tools.length) }, worker),
);
