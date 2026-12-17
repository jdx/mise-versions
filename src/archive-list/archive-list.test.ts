import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { AQUA_HOSTS } from "./aqua-hosts.js";
import { type ConsumerDeps, MAX_ATTEMPTS, processJob } from "./consumer.js";
import { handleArchiveListRequest } from "./endpoint.js";
import {
  MAX_ARTIFACT_BYTES,
  MAX_ZIP_BYTES,
  PENDING_TTL_MS,
  allowedUrl,
  artifactFailureKey,
  listKey,
  parseJob,
  pendingKey,
  urlFailureKey,
} from "./shared.js";
import { ArchiveReader } from "./wasm.js";

// Built by archive-list/build.sh; the tests that run mise's reader skip
// without it (the test workflow does not build it; archive-list.yml does).
const WASM_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "mise_archive_list.wasm",
);
// The Workers types declare no way to compile a module (Workers only load
// bundled ones); Node can.
const compile = WebAssembly.Module as unknown as new (
  bytes: Uint8Array,
) => WebAssembly.Module;
const wasm = existsSync(WASM_PATH)
  ? new compile(readFileSync(WASM_PATH))
  : null;
const needsWasm = { skip: wasm ? false : "mise_archive_list.wasm not built" };

const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

/** An in-memory R2 bucket with the calls the Workers use. */
class FakeBucket {
  readonly objects = new Map<
    string,
    {
      bytes: Uint8Array;
      customMetadata?: Record<string, string>;
      etag?: string;
    }
  >();

  async get(key: string) {
    const object = this.objects.get(key);
    if (!object) return null;
    return {
      body: new Blob([object.bytes]).stream(),
      text: async () => new TextDecoder().decode(object.bytes),
      customMetadata: object.customMetadata,
    } as unknown as R2ObjectBody;
  }

  async head(key: string) {
    const object = this.objects.get(key);
    if (!object) return null;
    return {
      customMetadata: object.customMetadata,
      etag: object.etag,
    } as unknown as R2Object;
  }

  /** Stores `value`, or returns null when `onlyIf` fails, as R2 does. */
  async put(
    key: string,
    value: string | ArrayBuffer,
    options?: {
      customMetadata?: Record<string, string>;
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    },
  ) {
    await Promise.resolve();
    const current = this.objects.get(key);
    const onlyIf = options?.onlyIf;
    if (onlyIf?.etagMatches !== undefined) {
      if (current?.etag !== onlyIf.etagMatches) return null;
    }
    if (onlyIf?.etagDoesNotMatch === "*" && current) return null;
    const bytes =
      typeof value === "string"
        ? new TextEncoder().encode(value)
        : new Uint8Array(value);
    // R2's ETag is of the contents, so equal bodies get equal ETags.
    const etag = createHash("md5").update(bytes).digest("hex");
    this.objects.set(key, {
      bytes,
      customMetadata: options?.customMetadata,
      etag,
    });
    return { etag } as R2Object;
  }

  async delete(key: string) {
    this.objects.delete(key);
  }
}

/** A tar archive of `files`, each a regular file with mode 0755. */
function tar(files: Record<string, string>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = new TextEncoder().encode(content);
    const header = new Uint8Array(512);
    const put = (offset: number, text: string) =>
      header.set(new TextEncoder().encode(text), offset);
    const octal = (value: number, width: number) =>
      value.toString(8).padStart(width - 1, "0") + "\0";
    put(0, name);
    put(100, octal(0o755, 8));
    put(108, octal(0, 8));
    put(116, octal(0, 8));
    put(124, octal(data.length, 12));
    put(136, octal(0, 12));
    put(148, "        ");
    put(156, "0");
    put(257, "ustar\u000000");
    const sum = header.reduce((total, byte) => total + byte, 0);
    put(148, sum.toString(8).padStart(6, "0") + "\0 ");
    blocks.push(header);
    const padded = new Uint8Array(Math.ceil(data.length / 512) * 512);
    padded.set(data);
    blocks.push(padded);
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let offset = 0;
  for (const block of blocks) {
    out.set(block, offset);
    offset += block.length;
  }
  return out;
}

const URL_OK = "https://github.com/o/r/releases/download/v1/tool.tar.gz";

describe("allowedUrl", () => {
  it("allows https URLs on GitHub, default forges, and aqua hosts only", () => {
    assert.ok(allowedUrl(URL_OK));
    assert.ok(
      allowedUrl("https://dl.k8s.io/release/v1.30.0/bin/linux/amd64/kubectl"),
    );
    assert.ok(allowedUrl("https://GitHub.com/o/r/releases/download/v1/x"));
    assert.ok(allowedUrl("https://release-assets.githubusercontent.com/x"));
    assert.ok(
      allowedUrl(
        "https://gitlab.com/gitlab-org/cli/-/releases/v1.50.0/downloads/glab_1.50.0_linux_amd64.tar.gz",
      ),
    );
    assert.ok(
      allowedUrl(
        "https://codeberg.org/mergiraf/mergiraf/releases/download/v0.20.0/mergiraf_x86_64-unknown-linux-gnu.tar.gz",
      ),
    );
    assert.ok(
      allowedUrl(
        "https://code.forgejo.org/forgejo/runner/releases/download/v12.13.3/forgejo-runner-12.13.3-linux-amd64",
      ),
    );
    assert.ok(!allowedUrl("http://github.com/o/r/releases/download/v1/x"));
    assert.ok(!allowedUrl("https://internal.example.com/tool.tar.gz"));
    assert.ok(!allowedUrl("https://ci:token@github.com/o/r/x"));
    assert.ok(!allowedUrl("https://github.com:8443/o/r/x"));
    assert.ok(!allowedUrl("https://"));
    assert.ok(!allowedUrl("https://github.com.evil.example/x"));
    assert.ok(
      !allowedUrl(
        "https://gitlab.example.com/o/r/-/releases/v1/downloads/tool.tar.gz",
      ),
    );
    assert.ok(!allowedUrl("https://codeberg.org.evil.example/x.tar.gz"));
  });

  it("knows the aqua hosts, sorted", () => {
    assert.ok(AQUA_HOSTS.length > 20);
    assert.deepEqual([...AQUA_HOSTS].sort(), [...AQUA_HOSTS]);
    for (const host of ["dl.k8s.io", "releases.hashicorp.com", "get.helm.sh"]) {
      assert.ok(AQUA_HOSTS.includes(host), host);
    }
  });

  it("agrees with mise's own rule", needsWasm, () => {
    const reader = new ArchiveReader(wasm!);
    const urls = [
      URL_OK,
      "https://dl.k8s.io/x",
      "https://DL.K8S.IO/x",
      "https://get.helm.sh?x",
      "https://releases.hashicorp.com#frag",
      "http://github.com/x",
      "https://user@github.com/x",
      "https://github.com:443/x",
      "https://example.com/x",
      "https://",
      "https:///x",
      "github.com/x",
      "https://objects.githubusercontent.com/x",
      "https://gitlab.com/o/r/-/releases/v1/downloads/tool.tar.gz",
      "https://codeberg.org/o/r/releases/download/v1/tool.tar.gz",
      "https://code.forgejo.org/o/r/releases/download/v1/tool",
      "https://gitlab.example.com/o/r/-/releases/v1/downloads/tool.tar.gz",
    ];
    for (const url of urls) {
      assert.equal(allowedUrl(url), reader.allowed(url, AQUA_HOSTS), url);
    }
  });

  it("matches the hosts mise reads from the registry", needsWasm, () => {
    const reader = new ArchiveReader(wasm!);
    const yaml = [
      "packages:",
      "  - type: http",
      "    url: https://Example.COM/{{.Version}}/x.tar.gz",
      "  - url: 'https://b.example.org/x'",
      "    url: https://{{.Host}}/x",
      "    url: http://plain.example/x",
    ].join("\n");
    assert.deepEqual(reader.hosts(yaml), ["b.example.org", "example.com"]);
  });
});

describe("parseJob", () => {
  it("accepts only valid jobs", () => {
    const sha = "A".repeat(64);
    assert.deepEqual(parseJob({ sha256: sha, format: "zip", url: URL_OK }), {
      sha256: "a".repeat(64),
      format: "zip",
      url: URL_OK,
    });
    assert.equal(parseJob({ sha256: "abc", format: "zip", url: URL_OK }), null);
    assert.equal(parseJob({ sha256: sha, format: "7z", url: URL_OK }), null);
    assert.equal(
      parseJob({ sha256: sha, format: "zip", url: "https://example.com/x" }),
      null,
    );
    assert.equal(parseJob("nope"), null);
  });
});

describe("handleArchiveListRequest", () => {
  const sha = "ab".repeat(32);
  const request = (query: string, ip = "1.2.3.4") =>
    new Request(
      `https://mise-versions.jdx.dev/api/archive-list/v1/sha256/${sha}?${query}`,
      { headers: { "cf-connecting-ip": ip } },
    );
  const query = `format=tar.gz&url=${encodeURIComponent(URL_OK)}`;

  function setup(limited = false) {
    const bucket = new FakeBucket();
    const sent: unknown[] = [];
    const env = {
      ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket,
      ARCHIVE_LIST_QUEUE: {
        send: async (job: unknown) => {
          sent.push(job);
        },
      } as unknown as Queue,
      ARCHIVE_LIST_LIMITER: {
        limit: async () => ({ success: !limited }),
      } as unknown as RateLimit,
    };
    return { bucket, sent, env };
  }

  it("refuses bad requests", async () => {
    const { env } = setup();
    const call = (path: string, q: string) =>
      handleArchiveListRequest(request(q), path, env, null);
    assert.equal((await call("xyz", query)).status, 400);
    assert.equal((await call(sha, "format=7z&url=x")).status, 400);
    assert.equal((await call(sha, "format=zip")).status, 400);
    const other = encodeURIComponent("https://example.com/x.zip");
    assert.equal((await call(sha, `format=zip&url=${other}`)).status, 403);
  });

  it("queues a miss once, then answers 202 until it is done", async () => {
    const { bucket, sent, env } = setup();
    const now = 1_000_000;
    const first = await handleArchiveListRequest(
      request(query),
      sha,
      env,
      null,
      now,
    );
    assert.equal(first.status, 202);
    assert.deepEqual(sent, [{ sha256: sha, format: "tar.gz", url: URL_OK }]);
    assert.ok(bucket.objects.has(pendingKey(sha, "tar.gz")));

    const again = await handleArchiveListRequest(
      request(query),
      sha,
      env,
      null,
      now + 1,
    );
    assert.equal(again.status, 202);
    assert.equal(sent.length, 1);

    // A pending marker older than its lifetime queues again.
    const later = now + PENDING_TTL_MS + 1;
    await handleArchiveListRequest(request(query), sha, env, null, later);
    assert.equal(sent.length, 2);
  });

  it("limits lookups that read R2, but not edge-cache hits", async () => {
    const { bucket, sent, env } = setup();
    let reads = 0;
    const get = bucket.get.bind(bucket);
    const head = bucket.head.bind(bucket);
    bucket.get = async (key: string) => (reads++, get(key));
    bucket.head = async (key: string) => (reads++, head(key));
    const limited = {
      ...env,
      ARCHIVE_LIST_READ_LIMITER: {
        limit: async () => ({ success: false }),
      } as unknown as RateLimit,
    };
    const response = await handleArchiveListRequest(
      request(query),
      sha,
      limited,
      null,
    );
    assert.equal(response.status, 429);
    assert.equal(reads, 0);
    assert.equal(sent.length, 0);

    const hit = new Response("{}");
    const cache = { match: async () => hit, put: async () => {} };
    const cached = await handleArchiveListRequest(
      request(query),
      sha,
      limited,
      cache as unknown as Cache,
    );
    assert.equal(cached, hit);
  });

  it("queues simultaneous misses once", async () => {
    const { bucket, sent, env } = setup();
    // Every request finds no marker before any writes one.
    env.ARCHIVE_LIST_LIMITER = {
      limit: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { success: true };
      },
    } as unknown as RateLimit;
    const responses = await Promise.all(
      [1, 2, 3].map(() =>
        handleArchiveListRequest(request(query), sha, env, null, 1_000_000),
      ),
    );
    assert.deepEqual(
      responses.map((r) => r.status),
      [202, 202, 202],
    );
    assert.equal(sent.length, 1);

    // Simultaneous requests that find the marker stale requeue it once.
    const stale = 1_000_000 + PENDING_TTL_MS + 1;
    await Promise.all(
      [1, 2].map(() =>
        handleArchiveListRequest(request(query), sha, env, null, stale),
      ),
    );
    assert.equal(sent.length, 2);
    assert.ok(bucket.objects.has(pendingKey(sha, "tar.gz")));

    // Each claim's body is unique, so its ETag is too.
    const again = stale + PENDING_TTL_MS + 1;
    await Promise.all(
      [1, 2, 3].map(() =>
        handleArchiveListRequest(request(query), sha, env, null, again),
      ),
    );
    assert.equal(sent.length, 3);
  });

  it("refuses a URL with a query, as a signed URL has", async () => {
    const { sent, env } = setup();
    for (const url of [`${URL_OK}?token=secret`, `${URL_OK}#x`]) {
      const response = await handleArchiveListRequest(
        request(`format=tar.gz&url=${encodeURIComponent(url)}`),
        sha,
        env,
        null,
      );
      assert.equal(response.status, 403);
    }
    assert.equal(sent.length, 0);
  });

  it("lets go of its claim when the queue refuses the job", async () => {
    const { bucket, env } = setup();
    env.ARCHIVE_LIST_QUEUE = {
      send: async () => {
        throw new Error("queue unavailable");
      },
    } as unknown as Queue;
    await assert.rejects(
      handleArchiveListRequest(request(query), sha, env, null),
      /queue unavailable/,
    );
    assert.ok(!bucket.objects.has(pendingKey(sha, "tar.gz")));
  });

  it("limits misses per client", async () => {
    const { sent, env } = setup(true);
    const response = await handleArchiveListRequest(
      request(query),
      sha,
      env,
      null,
    );
    assert.equal(response.status, 429);
    assert.equal(sent.length, 0);
  });

  it("needs a queue to queue", async () => {
    const { env } = setup();
    const response = await handleArchiveListRequest(
      request(query),
      sha,
      { ARCHIVE_LIST_BUCKET: env.ARCHIVE_LIST_BUCKET },
      null,
    );
    assert.equal(response.status, 503);
  });

  it("serves a stored list, immutable, through the edge cache", async () => {
    const { bucket, env } = setup();
    const list = { v: 1, format: "tar.gz", sha256: sha, entries: [] };
    bucket.objects.set(listKey(sha, "tar.gz"), {
      bytes: gzipSync(JSON.stringify(list)),
    });
    const cache = new Map<string, Response>();
    const edge = {
      match: async (key: Request) => cache.get(key.url)?.clone(),
      put: async (key: Request, value: Response) => {
        cache.set(key.url, value);
      },
    } as unknown as Cache;

    const response = await handleArchiveListRequest(
      request(query),
      sha,
      env,
      edge,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control")!, /immutable/);
    assert.deepEqual(await response.json(), list);

    // The cache key leaves the URL out: any URL for the checksum hits.
    bucket.objects.clear();
    const otherUrl = `format=tar.gz&url=${encodeURIComponent(URL_OK.replace("v1", "mirror"))}`;
    const cached = await handleArchiveListRequest(
      request(otherUrl),
      sha,
      env,
      edge,
    );
    assert.deepEqual(await cached.json(), list);
  });

  it("reports failures, and forgets the ones that expire", async () => {
    const { bucket, sent, env } = setup();
    const now = 5_000;
    const marker = (kind: string, expires_at: number | null) => ({
      bytes: new TextEncoder().encode(
        JSON.stringify({ kind, message: "m", at: 0, expires_at }),
      ),
    });
    bucket.objects.set(
      artifactFailureKey(sha, "tar.gz"),
      marker("unsupported", null),
    );
    let response = await handleArchiveListRequest(
      request(query),
      sha,
      env,
      null,
      now,
    );
    assert.equal(response.status, 404);
    assert.equal(
      ((await response.json()) as { kind: string }).kind,
      "unsupported",
    );

    bucket.objects.clear();
    const urlKey = await urlFailureKey(sha, "tar.gz", URL_OK);
    bucket.objects.set(urlKey, marker("checksum_mismatch", now + 1));
    response = await handleArchiveListRequest(
      request(query),
      sha,
      env,
      null,
      now,
    );
    assert.equal(response.status, 422);

    // The marker is the URL's: another URL for the checksum is queued.
    const other = `format=tar.gz&url=${encodeURIComponent(URL_OK + "2")}`;
    response = await handleArchiveListRequest(
      request(other),
      sha,
      env,
      null,
      now,
    );
    assert.equal(response.status, 202);
    assert.equal(sent.length, 1);

    // Expired, it no longer applies.
    bucket.objects.delete(pendingKey(sha, "tar.gz"));
    response = await handleArchiveListRequest(
      request(query),
      sha,
      env,
      null,
      now + 2,
    );
    assert.equal(response.status, 202);
    assert.equal(sent.length, 2);
  });
});

describe("processJob", () => {
  function deps(
    responses: Record<string, () => Response>,
    module = wasm!,
  ): ConsumerDeps & { fetched: string[] } {
    const fetched: string[] = [];
    return {
      fetched,
      fetch: (async (input: RequestInfo | URL) => {
        const url = String(input);
        fetched.push(url);
        const make = responses[url];
        if (!make) return new Response("missing", { status: 404 });
        return make();
      }) as typeof fetch,
      module,
      now: () => 1_000,
    };
  }

  const bytesResponse = (bytes: Uint8Array) => () =>
    new Response(bytes, {
      headers: { "content-length": String(bytes.length) },
    });

  async function readList(bucket: FakeBucket, sha: string, format: string) {
    const stored = await bucket.get(listKey(sha, format));
    assert.ok(stored, "a list was stored");
    const text = await new Response(
      stored.body.pipeThrough(new DecompressionStream("gzip")),
    ).text();
    return JSON.parse(text);
  }

  it(
    "lists a tar.gz with mise's reader, following GitHub's redirect",
    needsWasm,
    async () => {
      const artifact = gzipSync(tar({ "tool-1.0/bin/tool": "#!/bin/sh\n" }));
      const sha = sha256(artifact);
      const asset = "https://release-assets.githubusercontent.com/asset/1";
      const d = deps({
        [URL_OK]: () =>
          new Response(null, { status: 302, headers: { location: asset } }),
        [asset]: bytesResponse(artifact),
      });
      const bucket = new FakeBucket();
      await bucket.put(pendingKey(sha, "tar.gz"), "");
      const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };

      const outcome = await processJob(
        { sha256: sha, format: "tar.gz", url: URL_OK },
        1,
        env,
        d,
      );
      assert.equal(outcome, "listed");
      assert.deepEqual(d.fetched, [URL_OK, asset]);
      const list = await readList(bucket, sha, "tar.gz");
      assert.equal(list.v, 1);
      assert.equal(list.sha256, sha);
      assert.equal(list.format, "tar.gz");
      assert.deepEqual(
        list.entries.map(
          (e: { path: string; kind: string; sha256: string }) => [
            e.path,
            e.kind,
            e.sha256,
          ],
        ),
        [["tool-1.0/bin/tool", "file", sha256("#!/bin/sh\n")]],
      );
      assert.ok(!bucket.objects.has(pendingKey(sha, "tar.gz")));

      // The endpoint serves what the consumer stored.
      const response = await handleArchiveListRequest(
        new Request(
          `https://x/api/archive-list/v1/sha256/${sha}?format=tar.gz&url=${encodeURIComponent(URL_OK)}`,
        ),
        sha,
        env,
        null,
      );
      assert.deepEqual(await response.json(), list);

      // Once listed, a job for it fetches nothing.
      const again = deps({});
      assert.equal(
        await processJob(
          { sha256: sha, format: "tar.gz", url: URL_OK },
          1,
          env,
          again,
        ),
        "skipped",
      );
      assert.deepEqual(again.fetched, []);
    },
  );

  it("reads a stream with no Content-Length", needsWasm, async () => {
    const artifact = new TextEncoder().encode("a raw binary");
    const sha = sha256(artifact);
    const d = deps({
      [URL_OK]: () => new Response(new Blob([artifact]).stream()),
    });
    const bucket = new FakeBucket();
    const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
    assert.equal(
      await processJob({ sha256: sha, format: "raw", url: URL_OK }, 1, env, d),
      "listed",
    );
    const list = await readList(bucket, sha, "raw");
    assert.equal(list.entries[0].sha256, sha);
  });

  /**
   * A tar holding one file of `size` zero bytes, as a stream of 64 KiB chunks
   * made as they are read, so the test never holds it either.
   */
  function zerosTar(size: number): {
    length: number;
    stream(): ReadableStream<Uint8Array>;
  } {
    const header = tar({ big: "" }).slice(0, 512);
    const put = (offset: number, text: string) =>
      header.set(new TextEncoder().encode(text), offset);
    put(124, size.toString(8).padStart(11, "0") + "\0");
    put(148, "        ");
    const sum = header.reduce((total, byte) => total + byte, 0);
    put(148, sum.toString(8).padStart(6, "0") + "\0 ");
    const length = 512 + Math.ceil(size / 512) * 512 + 1024;
    return {
      length,
      stream() {
        let at = 0;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (at >= length) return controller.close();
            const chunk = new Uint8Array(Math.min(64 * 1024, length - at));
            if (at === 0) chunk.set(header);
            controller.enqueue(chunk);
            at += chunk.length;
          },
        });
      },
    };
  }

  async function sha256Of(stream: ReadableStream<Uint8Array>) {
    const hash = createHash("sha256");
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest("hex");
  }

  it(
    "lists an artifact larger than its memory as it streams in",
    needsWasm,
    async () => {
      // Over the 64 MB the consumer could hold when it read artifacts whole.
      const size = 80 * 1024 * 1024;
      const artifact = zerosTar(size);
      const sha = await sha256Of(artifact.stream());
      for (const declared of [artifact.length, null]) {
        const reader = new ArchiveReader(wasm!);
        const result = await reader.list(
          artifact.stream(),
          declared,
          MAX_ARTIFACT_BYTES,
          "tar",
          sha,
        );
        assert.ok("ok" in result, JSON.stringify(result));
        const list = (
          result as { ok: { sha256: string; entries: { sha256: string }[] } }
        ).ok;
        assert.equal(list.sha256, sha);
        assert.equal(
          list.entries[0].sha256,
          await sha256Of(
            new Blob([
              new Uint8Array(size),
            ]).stream() as ReadableStream<Uint8Array>,
          ),
        );
        assert.ok(
          reader.memoryBytes < 8 * 1024 * 1024,
          `${reader.memoryBytes} bytes of Wasm memory`,
        );
      }
    },
  );

  it(
    "lists every archive format the same however the body is cut",
    needsWasm,
    async () => {
      // Made with tar, gzip, xz, bzip2, zstd and zip from one tree: a script,
      // a README, a link to the script, and 200 KB of lines (more than one
      // zstd block and one decoder buffer once decoded).
      const fixtures = join(dirname(WASM_PATH), "fixtures");
      const lines = "mise archive list fixture line\n"
        .repeat(Math.ceil(200_000 / 31))
        .slice(0, 200_000);
      const expected = [
        ["tool-1.0/README", "file", sha256("read me\n")],
        ["tool-1.0/bin/alias", "symlink", "tool"],
        ["tool-1.0/bin/tool", "file", sha256("#!/bin/sh\necho hi\n")],
        ["tool-1.0/lines", "file", sha256(lines)],
      ];
      for (const [file, format] of [
        ["streamed.tar.gz", "tar.gz"],
        ["streamed.tar.xz", "tar.xz"],
        ["streamed.tar.bz2", "tar.bz2"],
        ["streamed.tar.zst", "tar.zst"],
        ["streamed.zip", "zip"],
      ]) {
        const artifact = readFileSync(join(fixtures, file));
        const sha = sha256(artifact);
        for (const chunk of [7, 100, artifact.length]) {
          let at = 0;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (at >= artifact.length) return controller.close();
              controller.enqueue(artifact.slice(at, at + chunk));
              at += chunk;
            },
          });
          const result = await new ArchiveReader(wasm!).list(
            body,
            artifact.length,
            MAX_ARTIFACT_BYTES,
            format,
            sha,
          );
          assert.ok("ok" in result, `${file}: ${JSON.stringify(result)}`);
          const entries = (
            result as {
              ok: {
                entries: {
                  path: string;
                  kind: string;
                  sha256?: string;
                  target?: string;
                }[];
              };
            }
          ).ok.entries
            .filter((e) => e.kind !== "dir")
            .map((e) => [e.path, e.kind, e.sha256 ?? e.target])
            .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
          assert.deepEqual(entries, expected, `${file} in chunks of ${chunk}`);
        }
      }
    },
  );

  it(
    "marks an archive too large to unpack against the URL when it has no length",
    needsWasm,
    async () => {
      // 300 MiB of zeros, over the 256 MiB any archive may unpack to, from a
      // few hundred KB of gzip read without a Content-Length.
      const artifact = gzipSync(
        await new Response(zerosTar(300 * 1024 * 1024).stream()).bytes(),
        { level: 9 },
      );
      const sha = sha256(artifact);
      const job = { sha256: sha, format: "tar.gz", url: URL_OK };
      const bucket = new FakeBucket();
      const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
      const unsized = deps({
        [URL_OK]: () => new Response(new Blob([artifact]).stream()),
      });
      assert.equal(await processJob(job, 1, env, unsized), "failed");
      const marker = await bucket.get(
        await urlFailureKey(sha, "tar.gz", URL_OK),
      );
      assert.equal(JSON.parse(await marker!.text()).kind, "too_large");
      assert.ok(!bucket.objects.has(artifactFailureKey(sha, "tar.gz")));

      // With its length it is judged by its size, for good.
      bucket.objects.clear();
      const sized = deps({ [URL_OK]: bytesResponse(artifact) });
      assert.equal(await processJob(job, 1, env, sized), "failed");
      const failed = await bucket.get(artifactFailureKey(sha, "tar.gz"));
      assert.equal(JSON.parse(await failed!.text()).kind, "too_large");
    },
  );

  it("marks a checksum mismatch against the URL only", needsWasm, async () => {
    const artifact = gzipSync("x");
    const sha = "0".repeat(64);
    const bucket = new FakeBucket();
    const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
    const outcome = await processJob(
      { sha256: sha, format: "gz", url: URL_OK },
      1,
      env,
      deps({ [URL_OK]: bytesResponse(artifact) }),
    );
    assert.equal(outcome, "failed");
    const marker = await bucket.get(await urlFailureKey(sha, "gz", URL_OK));
    assert.equal(JSON.parse(await marker!.text()).kind, "checksum_mismatch");
    assert.ok(!bucket.objects.has(artifactFailureKey(sha, "gz")));
  });

  it(
    "reports wrong bytes as a mismatch even when they do not read",
    needsWasm,
    async () => {
      const artifact = new TextEncoder().encode("not a tarball at all");
      const sha = "0".repeat(64);
      const bucket = new FakeBucket();
      const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
      const outcome = await processJob(
        { sha256: sha, format: "tar.gz", url: URL_OK },
        1,
        env,
        deps({ [URL_OK]: bytesResponse(artifact) }),
      );
      assert.equal(outcome, "failed");
      const marker = await bucket.get(
        await urlFailureKey(sha, "tar.gz", URL_OK),
      );
      assert.equal(JSON.parse(await marker!.text()).kind, "checksum_mismatch");
      assert.ok(!bucket.objects.has(artifactFailureKey(sha, "tar.gz")));
    },
  );

  it(
    "marks an artifact the reader cannot stream against the URL for a week",
    needsWasm,
    async () => {
      // Made with xz 5.8: a 66,000-byte block of noise, then a block that
      // chains x86 and delta filters, past the start the reader keeps.
      const artifact = readFileSync(
        join(dirname(WASM_PATH), "fixtures", "late-chained-filters.xz"),
      );
      const sha = sha256(artifact);
      const bucket = new FakeBucket();
      const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
      let at = 0;
      const chunked = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (at >= artifact.length) return controller.close();
              controller.enqueue(artifact.slice(at, at + 1000));
              at += 1000;
            },
          }),
          { headers: { "content-length": String(artifact.length) } },
        );
      assert.equal(
        await processJob(
          { sha256: sha, format: "xz", url: URL_OK },
          1,
          env,
          deps({ [URL_OK]: chunked }),
        ),
        "failed",
      );
      assert.equal(await bucket.get(artifactFailureKey(sha, "xz")), null);
      const marker = JSON.parse(
        await (await bucket.get(
          await urlFailureKey(sha, "xz", URL_OK),
        ))!.text(),
      );
      assert.equal(marker.kind, "unstreamable");
      assert.equal(marker.expires_at, 1_000 + 7 * 24 * 60 * 60 * 1000);
    },
  );

  it("marks an unreadable artifact for good", needsWasm, async () => {
    const artifact = new TextEncoder().encode("not a tarball at all");
    const sha = sha256(artifact);
    const bucket = new FakeBucket();
    const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
    await processJob(
      { sha256: sha, format: "tar.gz", url: URL_OK },
      1,
      env,
      deps({ [URL_OK]: bytesResponse(artifact) }),
    );
    const marker = JSON.parse(
      await (await bucket.get(artifactFailureKey(sha, "tar.gz")))!.text(),
    );
    assert.equal(marker.kind, "invalid");
    assert.equal(marker.expires_at, null);
  });

  it("refuses a redirect off the allowed hosts", async () => {
    const sha = "1".repeat(64);
    const bucket = new FakeBucket();
    const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
    const d = deps(
      {
        [URL_OK]: () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/x" },
          }),
      },
      {} as WebAssembly.Module,
    );
    assert.equal(
      await processJob({ sha256: sha, format: "zip", url: URL_OK }, 1, env, d),
      "failed",
    );
    assert.deepEqual(d.fetched, [URL_OK]);
    const marker = await bucket.get(await urlFailureKey(sha, "zip", URL_OK));
    assert.equal(JSON.parse(await marker!.text()).kind, "fetch_failed");
  });

  it("follows GitHub's redirect of a source archive to codeload", async () => {
    const sha = "4".repeat(64);
    const url = "https://github.com/o/r/archive/refs/tags/v1.tar.gz";
    const codeload = "https://codeload.github.com/o/r/tar.gz/refs/tags/v1";
    const bucket = new FakeBucket();
    const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
    const d = deps(
      {
        [url]: () =>
          new Response(null, { status: 302, headers: { location: codeload } }),
        [codeload]: () => new Response("busy", { status: 503 }),
      },
      {} as WebAssembly.Module,
    );
    assert.equal(
      await processJob({ sha256: sha, format: "tar.gz", url }, 1, env, d),
      "retry",
    );
    assert.deepEqual(d.fetched, [url, codeload]);
    // A redirect target is not a URL mise may ask about.
    assert.ok(!allowedUrl(codeload));
  });

  it("never replaces a list an overlapping job stored", needsWasm, async () => {
    const artifact = gzipSync(tar({ "tool-1.0/bin/tool": "#!/bin/sh\n" }));
    const sha = sha256(artifact);
    const bucket = new FakeBucket();
    await bucket.put(listKey(sha, "tar.gz"), "stored by the first job");
    const first = bucket.objects.get(listKey(sha, "tar.gz"))?.bytes;
    // This job checked before the other one stored its list.
    bucket.head = async () => null;
    const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
    const d = deps({ [URL_OK]: bytesResponse(artifact) });
    const job = { sha256: sha, format: "tar.gz", url: URL_OK };
    assert.equal(await processJob(job, 1, env, d), "listed");
    assert.deepEqual(bucket.objects.get(listKey(sha, "tar.gz"))?.bytes, first);
  });

  it("gives up on a download slower than its deadline", needsWasm, async () => {
    const sha = "5".repeat(64);
    const bucket = new FakeBucket();
    const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
    const d = deps({});
    // A body that sends one chunk, then nothing until the download is aborted.
    d.fetch = (async (_: RequestInfo | URL, init?: RequestInit) => {
      const signal = init!.signal!;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(16));
          signal.addEventListener("abort", () =>
            controller.error(signal.reason),
          );
        },
      });
      return new Response(body);
    }) as typeof fetch;
    d.timeoutMs = 50;
    const job = { sha256: sha, format: "tar.gz", url: URL_OK };
    assert.equal(await processJob(job, 1, env, d), "retry");
    assert.equal(await processJob(job, MAX_ATTEMPTS, env, d), "failed");
    const marker = await bucket.get(await urlFailureKey(sha, "tar.gz", URL_OK));
    assert.ok(marker);
    const failure = JSON.parse(await marker.text());
    assert.equal(failure.kind, "fetch_failed");
    assert.match(failure.message, /longer than 0.05 seconds/);
  });

  it("ignores the Content-Length of an encoded body", needsWasm, async () => {
    const artifact = new TextEncoder().encode("a raw binary, decoded");
    const sha = sha256(artifact);
    const d = deps({
      [URL_OK]: () =>
        new Response(artifact, {
          headers: { "content-encoding": "gzip", "content-length": "5" },
        }),
    });
    const bucket = new FakeBucket();
    const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
    assert.equal(
      await processJob({ sha256: sha, format: "raw", url: URL_OK }, 1, env, d),
      "listed",
    );
  });

  it(
    "retries a body longer than its Content-Length, not marking it too large",
    needsWasm,
    async () => {
      const artifact = new TextEncoder().encode("longer than declared");
      const sha = sha256(artifact);
      const d = deps({
        [URL_OK]: () =>
          new Response(artifact, { headers: { "content-length": "5" } }),
      });
      const bucket = new FakeBucket();
      const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
      const job = { sha256: sha, format: "raw", url: URL_OK };
      assert.equal(await processJob(job, 1, env, d), "retry");
      assert.equal(
        await bucket.get(await urlFailureKey(sha, "raw", URL_OK)),
        null,
      );
    },
  );

  it("retries a server error, then records it for an hour", async () => {
    const sha = "2".repeat(64);
    const bucket = new FakeBucket();
    const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
    const d = deps(
      { [URL_OK]: () => new Response("busy", { status: 503 }) },
      {} as WebAssembly.Module,
    );
    const job = { sha256: sha, format: "zip", url: URL_OK };
    assert.equal(await processJob(job, 1, env, d), "retry");
    assert.equal(await processJob(job, MAX_ATTEMPTS, env, d), "failed");
    const marker = JSON.parse(
      await (await bucket.get(await urlFailureKey(sha, "zip", URL_OK)))!.text(),
    );
    assert.equal(marker.kind, "fetch_failed");
    assert.equal(marker.expires_at, 1_000 + 60 * 60 * 1000);
  });

  it("does not download an artifact over the size cap", needsWasm, async () => {
    // A zip is held whole, so its cap is lower.
    for (const [format, cap] of [
      ["zip", MAX_ZIP_BYTES],
      ["tar.gz", MAX_ARTIFACT_BYTES],
    ] as const) {
      const sha = "3".repeat(64);
      const bucket = new FakeBucket();
      const env = { ARCHIVE_LIST_BUCKET: bucket as unknown as R2Bucket };
      let cancelled = false;
      const body = new ReadableStream({
        cancel() {
          cancelled = true;
        },
      });
      const d = deps({
        [URL_OK]: () =>
          new Response(body, {
            headers: { "content-length": String(cap + 1) },
          }),
      });
      assert.equal(
        await processJob({ sha256: sha, format, url: URL_OK }, 1, env, d),
        "failed",
      );
      assert.ok(cancelled, "the body is cancelled, not read");
      const marker = await bucket.get(await urlFailureKey(sha, format, URL_OK));
      assert.equal(JSON.parse(await marker!.text()).kind, "too_large");
    }
  });
});
