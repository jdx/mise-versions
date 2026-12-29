import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// `cloudflare:workers` resolves to a module whose `env` is globalThis.__env.
const WORKERS_STUB = `data:text/javascript,${encodeURIComponent(
  `export async function resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") {
      return {
        url: "data:text/javascript,export const env = globalThis.__env;",
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  }`,
)}`;
const REGISTER = `data:text/javascript,${encodeURIComponent(
  `import { register } from "node:module"; register(${JSON.stringify(WORKERS_STUB)});`,
)}`;

// Runs `source` against the real route handlers. `events` holds what reached
// Analytics Engine, and any use of D1 throws.
function runRouteTest(source) {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--import", REGISTER, "--input-type=module"],
    {
      cwd: new URL("..", import.meta.url),
      input: `
        import assert from "node:assert/strict";
        const events = [];
        const noD1 = new Proxy({}, {
          get(_, name) { throw new Error("used D1: " + String(name)); },
        });
        globalThis.__env = {
          API_SECRET: "different-admin-key",
          IP_HASH_SECRET: "test-secret",
          ANALYTICS_DB: noD1,
          ANALYTICS_EVENTS: { writeDataPoint: (event) => events.push(event) },
        };
        const track = await import("./web/src/pages/api/track.ts");
        const byPath = await import("./web/src/pages/api/tools/[...tool].ts");
        const request = (body, headers = {}) =>
          new Request("https://mise-versions.jdx.dev/api/track", {
            method: "POST",
            headers: { "CF-Connecting-IP": "192.0.2.1", ...headers },
            body: typeof body === "string" ? body : JSON.stringify(body),
          });
        const post = (body, headers) =>
          track.POST({ request: request(body, headers) });
        const postTool = (tool, body) =>
          byPath.POST({ request: request(body), params: { tool } });
        ${source}
      `,
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`.trim());
}

test("a download report writes one event and leaves D1 alone", () => {
  runRouteTest(`
    const responses = [
      await post({
        tool: " node ",
        version: "24.0.0",
        os: "linux",
        arch: "x64",
        full: "core:node",
      }),
      await postTool("not-in-the-catalog", { version: "1" }),
      await postTool("npm/@scope/pkg", { version: "1" }),
    ];
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Content-Type"), "application/json");
      assert.deepEqual(await response.json(), {
        success: true,
        deduplicated: false,
      });
    }
    assert.equal(events.length, 3);
    const [first, second, third] = events.map((event) => JSON.stringify(event));
    for (const value of ["node", "24.0.0", "linux", "x64", "core:node"]) {
      assert.ok(first.includes(JSON.stringify(value)), value + " in " + first);
    }
    assert.ok(!first.includes("192.0.2.1"));
    assert.ok(first.includes("150b7969bb7c")); // HMAC with IP_HASH_SECRET
    assert.ok(second.includes('"not-in-the-catalog"'));
    assert.ok(third.includes('"npm/@scope/pkg"'));
  `);
});

test("an invalid tool or version is a 400 and writes nothing", () => {
  runRouteTest(`
    const long = "x".repeat(257);
    for (const body of [
      null,
      {},
      { version: "1" },
      { tool: "node" },
      { tool: "", version: "1" },
      { tool: "node", version: "  " },
      { tool: 42, version: "1" },
      { tool: "node", version: ["1"] },
      { tool: long, version: "1" },
      { tool: "node", version: long },
      { tool: "no\\nde", version: "1" },
    ]) {
      const response = await post(body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.deepEqual(await response.json(), {
        error: "Missing or invalid fields: tool, version",
      });
    }
    assert.equal((await postTool(long, { version: "1" })).status, 400);
    assert.equal((await postTool("node", {})).status, 400);
    assert.equal(events.length, 0);
  `);
});

test("an invalid os, arch or full is dropped, not refused", () => {
  runRouteTest(`
    const long = "x".repeat(257);
    const response = await post({
      tool: "node",
      version: "1",
      os: 42,
      arch: "x\\u0000",
      full: long,
    });
    assert.equal(response.status, 200);
    assert.equal((await post({ tool: "node", version: "1" })).status, 200);
    // The same event as a report without them.
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], events[1]);
  `);
});

test("CI reports succeed without an event, and bad JSON is a 500", () => {
  runRouteTest(`
    const ci = await post(
      { tool: "node", version: "1" },
      { "x-mise-ci": "true" },
    );
    assert.equal(ci.status, 200);
    assert.equal((await ci.json()).ci, true);

    console.error = () => {};
    const bad = await post("{");
    assert.equal(bad.status, 500);
    assert.deepEqual(await bad.json(), { error: "Failed to track download" });
    assert.equal(events.length, 0);
  `);
});
