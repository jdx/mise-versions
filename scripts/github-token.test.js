import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { promisify } from "node:util";

test("checkout uses the live pool budget and only releases validated tokens", async (t) => {
  let payload;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const checkout = (fields) => {
    payload = { token: "fixture", token_id: 42, ...fields };
    return promisify(execFile)(
      process.execPath,
      ["scripts/github-token.js", "get-token"],
      {
        cwd: new URL("..", import.meta.url),
        env: {
          TOKEN_MANAGER_URL: "http://127.0.0.1:" + server.address().port,
          TOKEN_POOL_SECRET: "checkout",
          TOKEN_MANAGER_SECRET: "admin",
          GITHUB_ACTIONS: "true",
        },
      },
    );
  };

  for (const fields of [
    { rate_limit_remaining: 4001 },
    { rate_limit_remaining: 1001, emergency: true },
  ]) {
    const { stdout, stderr } = await checkout(fields);
    assert.equal(stdout, "fixture 42\n");
    assert.equal(stderr, "::add-mask::fixture\n");
  }
  const invalid = [
    {},
    { rate_limit_remaining: "5000" },
    { rate_limit_remaining: 4000 },
    { rate_limit_remaining: 1001, emergency: "true" },
    { rate_limit_remaining: 1000, emergency: true },
    { rate_limit_remaining: 5000, token_id: null },
    { rate_limit_remaining: 5000, token: "fixture\nbad" },
  ];
  for (const fields of invalid) {
    await assert.rejects(checkout(fields), (error) => {
      assert.equal(error.stdout, "");
      assert.match(error.stderr, /Invalid token checkout/);
      assert.doesNotMatch(error.stderr, /fixture/);
      return true;
    });
  }
  assert.deepEqual(
    requests,
    Array(2 + invalid.length).fill(["GET", "/api/token", "Bearer checkout"]),
  );
});
