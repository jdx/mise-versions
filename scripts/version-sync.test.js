import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import "tsx/esm";

test("a partial sync records and prewarms committed releases exactly once across retry", async (t) => {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(`CREATE TABLE tools(id INTEGER, name TEXT);
INSERT INTO tools VALUES(1, 'sample');
CREATE TABLE versions(tool_id INTEGER, version TEXT, created_at TEXT, release_url TEXT, prerelease INTEGER, from_mise INTEGER, sort_order INTEGER, UNIQUE(tool_id,version));
INSERT INTO versions(tool_id,version,from_mise) VALUES(1,'stale',1);`);
  let batches = 0;
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      return {
        bind(...args) {
          return {
            all: () => ({ results: stmt.all(...args) }),
            run: () => ({ success: true, meta: stmt.run(...args) }),
          };
        },
      };
    },
    async batch(statements) {
      if (++batches === 2) throw new Error("simulated failure");
      return statements.map((stmt) => stmt.run());
    },
  };
  const counts = [],
    warmed = [];
  const env = { API_SECRET: "fixture", ANALYTICS_DB: db };
  globalThis.__versionSync = { env, counts, warmed };
  t.after(() => delete globalThis.__versionSync);
  // Stub external effects while exercising the route's real SQL and release selection.
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const stub = (code) => ({
        url:
          "data:text/javascript," +
          encodeURIComponent(
            "const {env,counts,warmed}=globalThis.__versionSync;" + code,
          ),
        shortCircuit: true,
      });
      if (specifier === "cloudflare:workers") return stub("export {env}");
      if (specifier.endsWith("/src/analytics"))
        return stub(
          "export function runAnalyticsMigrations(){} export function setupAnalytics(){return {recordVersionUpdates:(_,n)=>counts.push(n)}}",
        );
      if (specifier.endsWith("/github/release-generation"))
        return stub("export function rotateGitHubLatestReleaseGenerations(){}");
      if (specifier.endsWith("/lib/archive-list-prewarm")) {
        const url = new URL(
          "../web/src/lib/archive-list-prewarm.ts",
          import.meta.url,
        );
        return stub(
          `export {findNewReleases,filterCatalogReleases} from "${url.href}";export function prewarmNewReleases(_,releases){warmed.push(...releases.map(r=>r.version))}`,
        );
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { POST } = await import("../web/src/pages/api/admin/versions/sync.ts");
  const versions = Array.from({ length: 1603 }, (_, i) => ({
    version: String(i),
    ...([0, 1601].includes(i)
      ? {
          created_at: new Date().toISOString(),
          release_url: "https://github.com/example/sample/releases/tag/v" + i,
        }
      : {}),
  }));
  const call = () =>
    POST({
      request: new Request("https://example.invalid/", {
        method: "POST",
        headers: { Authorization: "Bearer fixture" },
        body: JSON.stringify({ tools: [{ tool: "sample", versions }] }),
      }),
    });
  assert.equal((await call()).status, 503);
  assert.deepEqual(counts, [1600]);
  assert.deepEqual(warmed, ["0"]);
  assert.ok(sql.prepare("SELECT 1 FROM versions WHERE version='stale'").get());
  const retry = await call();
  assert.equal(retry.status, 200);
  const result = await retry.json();
  assert.equal(result.versions_upserted, 1603);
  assert.equal(result.versions_changed, 3);
  assert.equal(result.versions_deleted, 1);
  assert.deepEqual(counts, [1600, 2]);
  assert.deepEqual(warmed, ["0", "1601"]);
});
