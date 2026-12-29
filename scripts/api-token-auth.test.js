import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import "tsx/esm";

// Exercise the actual routes without a Worker, database or GitHub connection.
const env = {
  API_SECRET: "admin",
  TOKEN_POOL_SECRET: "checkout",
  get DB() {
    throw new Error("reached pool database");
  },
};
globalThis.__tokenTestEnv = env;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") {
      return {
        url: "data:text/javascript,export const env = globalThis.__tokenTestEnv;",
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});

const { GET: checkout } = await import("../web/src/pages/api/token/index.ts");
const { POST: sync } =
  await import("../web/src/pages/api/admin/versions/sync.ts");
const { POST: report } =
  await import("../web/src/pages/api/token/rate-limit.ts");
const { GET: stats } = await import("../web/src/pages/api/stats/index.ts");

function call(handler, key) {
  return handler({
    request: new Request("https://example.invalid/", {
      method: handler === checkout || handler === stats ? "GET" : "POST",
      headers: key ? { Authorization: "Bearer " + key } : {},
    }),
  });
}

test("only the checkout key can reach the pool database", async () => {
  for (const key of [undefined, "wrong", "admin"]) {
    assert.equal((await call(checkout, key)).status, 401);
  }
  await assert.rejects(call(checkout, "checkout"), /reached pool database/);
});

test("checkout cannot sync, report limits or read admin stats", async () => {
  for (const handler of [sync, report, stats]) {
    assert.equal((await call(handler, "checkout")).status, 401);
  }
  // Accepted admin credentials reach body validation.
  assert.equal((await call(sync, "admin")).status, 400);
});

test("missing or reused checkout key disables checkout", async (t) => {
  t.after(() => {
    env.TOKEN_POOL_SECRET = "checkout";
  });
  for (const key of [undefined, "", "admin"]) {
    env.TOKEN_POOL_SECRET = key;
    assert.equal((await call(checkout, "admin")).status, 503);
  }
});
