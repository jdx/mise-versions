import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// Runs a route handler: `cloudflare:workers` resolves to a module whose `env`
// is globalThis.__env, and the Cache API is an in-memory map.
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

function runRouteTest(source) {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--import", REGISTER, "--input-type=module"],
    {
      cwd: new URL("..", import.meta.url),
      input: source,
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`.trim());
}

// A fake GitHub holding `repoFiles` ({ path: string | Buffer }) at SHA, with
// real blob IDs. `links` are symlinks.
const ROUTE = `
  import assert from "node:assert/strict";
  import { createHash } from "node:crypto";
  console.error = () => {};
  const SHA = "6de20f6092dcf9bdb1c8efe03db4b70c82b423dd";
  const SKILL_MD = "---\\nname: s\\ndescription: does things\\n---\\n# S\\n";
  let repoFiles = {};
  let links = [];
  let sizes = {};
  let truncated = false;
  let rawAnswer = null;
  let repoId = 1;

  const edge = new Map();
  const cacheUrl = (key) => (typeof key === "string" ? key : key.url);
  globalThis.caches = {
    default: {
      match: async (request) => edge.get(cacheUrl(request))?.clone(),
      put: async (request, response) => edge.set(cacheUrl(request), response),
      delete: async (request) => edge.delete(cacheUrl(request)),
    },
  };
  const blobId = (bytes) =>
    createHash("sha1").update("blob " + bytes.length + "\\0").update(bytes).digest("hex");
  const trees = (treeish, recursive) => {
    const dir = decodeURIComponent(treeish.slice(SHA.length + 1));
    const prefix = dir ? dir + "/" : "";
    const entries = new Map();
    for (const path of [...Object.keys(repoFiles), ...links]) {
      if (!path.startsWith(prefix)) continue;
      const rel = path.slice(prefix.length);
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i++) {
        const name = parts.slice(0, i).join("/");
        if (recursive || i === 1) entries.set(name, { path: name, mode: "040000", type: "tree", sha: "t" });
      }
      if (recursive || parts.length === 1) {
        const bytes = Buffer.from(repoFiles[path] ?? "target");
        entries.set(rel, {
          path: rel,
          mode: links.includes(path) ? "120000" : "100644",
          type: "blob",
          size: sizes[path] ?? bytes.length,
          sha: blobId(bytes),
        });
      }
    }
    if (dir && entries.size === 0) return new Response("{}", { status: 404 });
    return Response.json({ tree: [...entries.values()], truncated: recursive && truncated });
  };
  const requests = [];
  globalThis.fetch = async (url, init) => {
    url = String(url);
    requests.push({ url, headers: new Headers(init?.headers) });
    if (url === "https://api.github.com/repos/owner/repo") {
      return Response.json({
        id: repoId,
        full_name: "owner/repo",
        owner: { id: 7 },
        private: false,
        visibility: "public",
      });
    }
    if (url === "https://api.github.com/repos/owner/secret") {
      return Response.json({ private: true, visibility: "private" });
    }
    const tree = url.match(/\\/git\\/trees\\/([^?]+)(\\?recursive=1)?$/);
    if (tree) {
      // Listed by ID, never by a name that can change hands.
      assert.ok(url.startsWith("https://api.github.com/repositories/" + repoId + "/"), url);
      return trees(tree[1], !!tree[2]);
    }
    const raw = "https://raw.githubusercontent.com/owner/repo/" + SHA + "/";
    if (url.startsWith(raw)) {
      const path = decodeURIComponent(url.slice(raw.length));
      const answer = rawAnswer?.(path);
      if (answer) return answer;
      if (path in repoFiles) return new Response(repoFiles[path]);
    }
    return new Response("not found", { status: 404 });
  };
  const kv = new Map();
  globalThis.__env = {
    DB: {},
    ANALYTICS_DB: {},
    GITHUB_CACHE: {
      get: async (key, type) =>
        kv.has(key) ? (type === "json" ? JSON.parse(kv.get(key)) : kv.get(key)) : null,
      put: async (key, value) => kv.set(key, value),
      delete: async (key) => kv.delete(key),
    },
  };
  const { GET } = await import(
    "./web/src/pages/api/github/repos/[owner]/[repo]/skill/[...path].ts"
  );
  const { MAX_SKILL_BYTES, MAX_SKILL_FILES } = await import(
    "./web/src/lib/github/skill-bundle.ts"
  );
  const pending = [];
  const ORIGIN = "https://mise-versions.jdx.dev/api/github/repos/owner/";
  const call = (path, repo = "repo") =>
    GET({
      params: { owner: "owner", repo, path },
      request: new Request(ORIGIN + repo + "/skill/" + path),
      locals: { cfContext: { waitUntil: (promise) => pending.push(promise) } },
    });
  const raws = () => requests.filter(({ url }) => url.includes("raw.githubusercontent"));
  const apis = () => requests.filter(({ url }) => url.includes("/git/trees/"));
  const refused = async (path, reason) => {
    const response = await call(path);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "No skill bundle: " + reason);
  };
  const unpack = async (response) => {
    const { files } = await response.json();
    return Object.fromEntries(
      files.map(({ path, content }) => [path, Buffer.from(content, "base64")]),
    );
  };
`;

test("a skill is served whole, with exact contents and no way to hotlink a file", () => {
  runRouteTest(`${ROUTE}
    const binary = Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 256));
    repoFiles = {
      "README.md": "not part of it",
      "skills/s/SKILL.md": SKILL_MD,
      "skills/s/refs/a b#.md": "caf\\u00e9",
      "skills/s/assets/deep/logo.png": binary,
      "skills/other/SKILL.md": SKILL_MD,
    };
    links = ["skills/s/link"];
    const response = await call(SHA + "/skills/s");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    const files = await unpack(response);
    assert.deepEqual(Object.keys(files).sort(), ["SKILL.md", "assets/deep/logo.png", "refs/a b#.md"]);
    assert.equal(files["SKILL.md"].toString(), SKILL_MD);
    assert.equal(files["refs/a b#.md"].toString(), "caf\\u00e9");
    assert.ok(files["assets/deep/logo.png"].equals(binary));
    // Two pool requests however many files, and no token on the files.
    assert.equal(apis().length, 2);
    assert.equal(raws().length, 3);
    assert.ok(raws().every(({ headers }) => !headers.has("authorization")));

    // The next client reads the cache, and so does another data center.
    await Promise.all(pending);
    requests.length = 0;
    assert.equal((await call(SHA + "/skills/s")).status, 200);
    edge.clear();
    assert.equal((await call(SHA + "/skills/s")).status, 200);
    assert.deepEqual(requests, []);
  `);
});

test("a repository's root can be a skill, and one without directories costs one listing", () => {
  runRouteTest(`${ROUTE}
    repoFiles = { "SKILL.md": SKILL_MD, "notes.md": "n" };
    const files = await unpack(await call(SHA));
    assert.deepEqual(Object.keys(files).sort(), ["SKILL.md", "notes.md"]);
    assert.equal(apis().length, 1);
  `);
});

test("a directory that is no skill is refused before anything in it is read", () => {
  runRouteTest(`${ROUTE}
    repoFiles = {
      "src/main.rs": "fn main() {}",
      "src/deep/x": "x",
      "linked/README.md": "x",
      "nested/SKILL.md/README.md": "x",
    };
    links = ["linked/SKILL.md"];
    await refused(SHA + "/src", "not-a-skill");
    await refused(SHA + "/linked", "not-a-skill");
    await refused(SHA + "/nested", "not-a-skill");
    await refused(SHA, "not-a-skill");
    await refused(SHA + "/gone", "not-found");
    assert.equal(raws().length, 0);
    assert.ok(apis().every(({ url }) => !url.includes("recursive")));

    // The reason is remembered.
    await Promise.all(pending);
    requests.length = 0;
    await refused(SHA + "/src", "not-a-skill");
    assert.deepEqual(requests, []);
  `);
});

test("a SKILL.md without skill frontmatter does not make its directory a skill", () => {
  runRouteTest(`${ROUTE}
    const bad = {
      empty: "",
      plain: "# Title\\n",
      open: "---\\nname: s\\ndescription: d\\n",
      unnamed: "---\\ndescription: d\\n---\\n",
      undescribed: "---\\nname: s\\n---\\nname: s\\ndescription: d\\n",
      nested: "---\\nmetadata:\\n  name: s\\n  description: d\\n---\\n",
      mismatched: "---\\n\\"name': s\\ndescription: d\\n---\\n",
      binary: Buffer.concat([Buffer.from("---\\nname: s\\ndescription: d\\n---\\n"), Buffer.from([0xff])]),
    };
    for (const [dir, text] of Object.entries(bad)) {
      repoFiles[dir + "/SKILL.md"] = text;
      repoFiles[dir + "/payload.bin"] = "payload";
    }
    for (const dir of Object.keys(bad)) await refused(SHA + "/" + dir, "not-a-skill");
    assert.ok(raws().every(({ url }) => url.endsWith("/SKILL.md")));

    repoFiles["crlf/SKILL.md"] = "\\ufeff" + SKILL_MD.replaceAll("\\n", "\\r\\n");
    assert.equal((await call(SHA + "/crlf")).status, 200);
    repoFiles["quoted/SKILL.md"] = "---\\n\\"name\\": s\\n'description' : Use when: asked\\n---\\n";
    assert.equal((await call(SHA + "/quoted")).status, 200);
  `);
});

test("a skill over the limits is refused without a download", () => {
  runRouteTest(`${ROUTE}
    repoFiles = { "big/SKILL.md": SKILL_MD, "big/a": "a", "bigger/SKILL.md": SKILL_MD, "bigger/d/a": "a" };
    sizes = { "big/a": MAX_SKILL_BYTES, "bigger/d/a": MAX_SKILL_BYTES };
    for (let i = 0; i < MAX_SKILL_FILES; i++) repoFiles["many/d/" + i] = "x";
    repoFiles["many/SKILL.md"] = SKILL_MD;
    await refused(SHA + "/big", "too-large");
    await refused(SHA + "/bigger", "too-large");
    await refused(SHA + "/many", "too-large");
    repoFiles["cut/SKILL.md"] = SKILL_MD;
    repoFiles["cut/d/a"] = "a";
    truncated = true;
    await refused(SHA + "/cut", "too-large");
    assert.equal(raws().length, 0);
  `);
});

test("a file GitHub fails to give, or gives wrong, fails the bundle and is not cached", () => {
  runRouteTest(`${ROUTE}
    repoFiles = { "s/SKILL.md": SKILL_MD, "s/a": "a", "s/b": "b" };
    for (const answer of [
      () => new Response("slow down", { status: 429 }),
      () => new Response("boom", { status: 500 }),
      () => new Response("not found", { status: 404 }),
      () => new Response(null, { status: 302, headers: { location: "https://example.com/" } }),
      () => new Response("x"),
      () => new Response("longer"),
    ]) {
      rawAnswer = (path) => (path === "s/a" ? answer() : null);
      const failed = await call(SHA + "/s");
      assert.equal(failed.status, 502);
      assert.match(failed.headers.get("cache-control"), /no-store/);
    }
    await Promise.all(pending);
    rawAnswer = null;
    assert.equal((await call(SHA + "/s")).status, 200);
  `);
});

test("a listing GitHub refuses is not taken for a lasting answer", () => {
  runRouteTest(`${ROUTE}
    repoFiles = { "s/SKILL.md": SKILL_MD, "src/a": "a" };
    const kept = new Map();
    const { put } = __env.GITHUB_CACHE;
    __env.GITHUB_CACHE.put = (key, value, options) => {
      if (key.includes(":skill:")) kept.set(key.split(":").at(-1), options.expirationTtl);
      return put(key, value);
    };
    const github = globalThis.fetch;
    globalThis.fetch = (url, init) =>
      String(url).includes("/git/trees/" + SHA + ":s")
        && !String(url).includes(":src")
        ? new Response("{}", { status: 422 })
        : github(url, init);
    await refused(SHA + "/s", "not-found");
    await refused(SHA + "/src", "not-a-skill");
    assert.equal(kept.get("s"), 30 * 60);
    assert.equal(kept.get("src"), 30 * 24 * 60 * 60);
  `);
});

test("one failed download ends the others", () => {
  runRouteTest(`${ROUTE}
    repoFiles = { "s/SKILL.md": SKILL_MD, "s/a": "a", "s/b": "b" };
    const github = globalThis.fetch;
    let aborted = false;
    globalThis.fetch = (url, init) => {
      if (!String(url).endsWith("/s/a")) return github(url, init);
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          aborted = true;
          reject(init.signal.reason);
        });
      });
    };
    rawAnswer = (path) => (path === "s/b" ? new Response("boom", { status: 500 }) : null);
    assert.equal((await call(SHA + "/s")).status, 502);
    assert.equal(aborted, true);
  `);
});

test("a repository that takes over a name does not bring back the old one's skills", () => {
  runRouteTest(`${ROUTE}
    repoFiles = { "s/SKILL.md": SKILL_MD };
    const first = await call(SHA + "/s");
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-mise-mirror-entry-tag"), null);
    await Promise.all(pending);
    const hit = await call(SHA + "/s");
    assert.equal(hit.status, 200);
    assert.equal(hit.headers.get("x-mise-mirror-entry-tag"), null);

    // Another repository has the name now, without that commit.
    repoId = 2;
    repoFiles = {};
    const now = Date.now;
    Date.now = () => now() + 25 * 3600_000;
    assert.equal((await call(SHA + "/s")).status, 404);
    await Promise.all(pending);
    edge.clear();
    assert.equal((await call(SHA + "/s")).status, 404);
    // Its own skill, under the same commit and directory, is served.
    const later = Date.now;
    Date.now = () => later() + 24 * 3600_000;
    for (const key of [...kv.keys()]) if (key.includes(":skill:v1:2:")) kv.delete(key);
    repoFiles = { "s/SKILL.md": SKILL_MD, "s/new": "new" };
    const own = await (await call(SHA + "/s")).json();
    assert.deepEqual(own.files.map((file) => file.path).sort(), ["SKILL.md", "new"]);
  `);
});

test("an access answer without the repository's ID serves nothing", () => {
  runRouteTest(`${ROUTE}
    repoFiles = { "s/SKILL.md": SKILL_MD };
    kv.set("github:visibility:owner/repo", JSON.stringify({ cached_at: Date.now(), public: true }));
    assert.equal((await call(SHA + "/s")).status, 404);
    assert.equal(requests.length, 0);
  `);
});

test("an edge copy made by another version of the bundle is not used", () => {
  runRouteTest(`${ROUTE}
    repoFiles = { "s/SKILL.md": SKILL_MD };
    const body = await (await call(SHA + "/s")).text();
    await Promise.all(pending);
    const [key, entry] = [...edge].find(([key]) => key.includes("/skill/"));
    const headers = new Headers(entry.headers);
    assert.equal(headers.get("x-mise-mirror-entry-tag"), "v1:1");
    headers.set("x-mise-mirror-entry-tag", "v0:1");
    edge.set(key, new Response("old", { headers }));
    assert.equal(await (await call(SHA + "/s")).text(), body);
    await Promise.all(pending);
    // and it is replaced
    assert.equal(edge.get(key).headers.get("x-mise-mirror-entry-tag"), "v1:1");
  `);
});

test("private repos, bad paths, the off switch and the limiter never reach a file", () => {
  runRouteTest(`${ROUTE}
    repoFiles = { "s/SKILL.md": SKILL_MD, "t/SKILL.md": SKILL_MD };
    assert.equal((await call(SHA + "/s", "secret")).status, 404);
    for (const path of [
      "", "main/s", SHA.slice(1) + "/s", SHA.toUpperCase() + "/s", SHA + "/", SHA + "//s",
      SHA + "/s/", SHA + "/a/../s", SHA + "/%2e%2e/s", SHA + "/a%2", SHA + "/a%00",
    ]) {
      assert.equal((await call(path)).status, 400, path);
    }

    __env.GITHUB_SKILL_BUNDLES = "off";
    assert.equal((await call(SHA + "/s")).status, 404);
    __env.GITHUB_SKILL_BUNDLES = "on";
    assert.equal(apis().length + raws().length, 0);

    assert.equal((await call(SHA + "/s")).status, 200);
    await Promise.all(pending);
    edge.clear();
    __env.GITHUB_SKILL_LIMITER = { limit: async () => ({ success: false }) };
    // One already built is not counted; building another is.
    assert.equal((await call(SHA + "/s")).status, 200);
    assert.equal((await call(SHA + "/t")).status, 429);
    // The off switch comes before the cached copy.
    __env.GITHUB_SKILL_BUNDLES = "off";
    assert.equal((await call(SHA + "/s")).status, 404);
  `);
});

test("the snippet serves the Worker's bundles and refusals", () => {
  runRouteTest(`${ROUTE}
    const { default: snippet } = await import("./snippets/github-mirror-cache.js");
    const workerFetch = globalThis.fetch;
    const viaSnippet = async (path) => {
      let passed = false;
      globalThis.fetch = async () => {
        passed = true;
        return new Response("from worker");
      };
      const response = await snippet.fetch(new Request(ORIGIN + "repo/skill/" + path));
      globalThis.fetch = workerFetch;
      return { passed, response };
    };
    repoFiles = { "s/SKILL.md": SKILL_MD, "src/x": "x" };
    assert.equal((await viaSnippet(SHA + "/s")).passed, true);
    const first = await call(SHA + "/s");
    const body = await first.text();
    assert.equal(first.headers.get("cache-control"), "public, max-age=0, s-maxage=0");
    await refused(SHA + "/src", "not-a-skill");
    await Promise.all(pending);

    const hit = await viaSnippet(SHA + "/s");
    assert.equal(hit.passed, false);
    assert.equal(hit.response.headers.get("x-mise-mirror"), "snippet");
    assert.equal(hit.response.headers.get("access-control-allow-origin"), null);
    assert.equal(hit.response.headers.get("x-mise-mirror-entry-tag"), null);
    assert.equal(hit.response.headers.get("cache-control"), first.headers.get("cache-control"));
    assert.equal(await hit.response.text(), body);
    const refusal = await viaSnippet(SHA + "/src");
    assert.equal(refusal.passed, false);
    assert.equal(refusal.response.status, 404);
    // Another commit has its own entry.
    assert.equal((await viaSnippet(SHA.replace("6", "7") + "/s")).passed, true);

    // Past the visibility window the Worker checks access again.
    const now = Date.now;
    Date.now = () => now() + 25 * 3600_000;
    assert.equal((await viaSnippet(SHA + "/s")).passed, true);
  `);
});
