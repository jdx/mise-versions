import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import "tsx/esm";

test("legacy version routes bypass all caches for ambiguous registry names", async (t) => {
  const accesses = [];
  const reject = (name) => {
    accesses.push(name);
    throw new Error("Unexpected access: " + name);
  };
  globalThis.__legacyVersionEnv = new Proxy(
    {},
    {
      get(_, name) {
        return reject(String(name));
      },
    },
  );
  const oldCaches = globalThis.caches;
  let edgeHits = 0;
  globalThis.caches = {
    default: {
      async match() {
        edgeHits++;
        return new Response("cached version list");
      },
      put() {
        reject("edge write");
      },
    },
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "cloudflare:workers") {
        return {
          url: "data:text/javascript,export const env = globalThis.__legacyVersionEnv;",
          shortCircuit: true,
        };
      }
      return next(specifier, context);
    },
  });
  t.after(() => {
    hooks.deregister();
    delete globalThis.__legacyVersionEnv;
    if (oldCaches === undefined) delete globalThis.caches;
    else globalThis.caches = oldCaches;
  });
  const { GET: root } = await import("../web/src/pages/[...tool].ts");
  const { GET: tools } = await import("../web/src/pages/tools/[...tool].ts");
  const { legacyTomlResponse } = await import("../web/src/lib/legacy-toml.ts");
  const waitUntil = () => reject("waitUntil");
  const routes = [
    [
      "/",
      (request, tool) =>
        root({
          request,
          params: { tool },
          locals: { cfContext: { waitUntil } },
        }),
    ],
    [
      "/tools/",
      (request, tool) =>
        tools({
          request,
          params: { tool },
          locals: { cfContext: { waitUntil } },
        }),
    ],
    [
      "/",
      (request, tool) =>
        legacyTomlResponse({ request, tool, route: "legacy", waitUntil }),
    ],
    [
      "/tools/",
      (request, tool) =>
        legacyTomlResponse({ request, tool, route: "legacy", waitUntil }),
    ],
  ];
  for (const [prefix, handler] of routes) {
    const request = new Request(
      "https://example.invalid" + prefix + "ecspresso",
    );
    const response = await handler(request, "ecspresso");
    assert.equal(response.status, 404);
    assert.equal(edgeHits, 0);
    assert.deepEqual(accesses, []);
  }
  for (const [prefix, handler] of routes) {
    const response = await handler(
      new Request("https://example.invalid" + prefix + "node"),
      "node",
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "cached version list");
  }
  assert.equal(edgeHits, 4);
  assert.deepEqual(accesses, []);
});
