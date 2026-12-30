import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test(
  "fetch shells reuse connections but get a new checked token for each attempt",
  { timeout: 15000 },
  async (t) => {
    let calls = 0;
    const sockets = new Set();
    const server = createServer((req, res) => {
      assert.equal(req.url, "/api/token");
      assert.equal(req.headers.authorization, "Bearer checkout");
      sockets.add(req.socket);
      const id = ++calls;
      if (id === 6) {
        res.writeHead(503);
        res.end("fixture-secret-response");
        return;
      }
      res.end(
        JSON.stringify({
          token: "fixture" + id,
          token_id: id,
          rate_limit_remaining: id === 3 ? 4000 : 5000,
        }),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const worker = `
 run_fetch(){
   [[ -z "$TOKEN_POOL_SECRET" ]] || exit 70
   for attempt in 1 2; do
     printf 'checkout\\n' >&3
     read -r token id <&3 || exit 71
     if [[ -z "$token" ]];then echo denied;continue;fi
     [[ "$token" == "fixture$id" ]] || exit 72
     echo "$id"
   done
 }
 export -f run_fetch
 exec node scripts/fetch-tools.js 2
 `;
    const child = spawn("bash", ["-c", worker], {
      cwd: new URL("..", import.meta.url),
      env: {
        PATH: process.env.PATH,
        TOKEN_POOL_SECRET: "checkout",
        TOKEN_MANAGER_URL: "http://127.0.0.1:" + server.address().port,
      },
      signal: t.signal,
    });
    let out = "",
      err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.stdin.end("one\ntwo\nthree\nfour\n");
    const [code] = await once(child, "close");
    assert.equal(code, 0, err);
    assert.equal(calls, 8);
    assert.ok(sockets.size < 8);
    assert.deepEqual(out.trim().split("\n").sort(), [
      "1",
      "2",
      "4",
      "5",
      "7",
      "8",
      "denied",
      "denied",
    ]);
    assert.match(err, /Invalid token checkout or insufficient quota/);
    assert.match(err, /Failed to fetch token: 503/);
    assert.doesNotMatch(err, /fixture/);
  },
);

test(
  "killed workers cancel pending checkouts without blocking the next tool",
  { timeout: 15000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "exit-checkout-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let calls = 0;
    const server = createServer((req, res) => {
      if (++calls === 1) {
        // Leave the response incomplete while the first worker exits.
        res.write("{");
        writeFileSync(join(dir, "received"), "");
        return;
      }
      res.end(
        JSON.stringify({
          token: "second",
          token_id: 2,
          rate_limit_remaining: 5000,
        }),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const child = spawn(
      "bash",
      [
        "-c",
        `
 run_fetch() {
   echo checkout >&3
   if [[ "$1" == first ]]; then
     for ((i=0;i<500;i++)); do
       [[ -f "$DIR/received" ]] && kill -KILL "$$"
       sleep 0.01
     done
     exit 1
   fi
   read -r token id <&3 || exit 1
   [[ "$token" == second && "$id" == 2 ]] && echo completed
 }
 export -f run_fetch
 exec node scripts/fetch-tools.js 1
 `,
      ],
      {
        cwd: new URL("..", import.meta.url),
        env: {
          DIR: dir,
          PATH: process.env.PATH,
          TOKEN_POOL_SECRET: "checkout",
          TOKEN_MANAGER_URL: "http://127.0.0.1:" + server.address().port,
        },
        signal: t.signal,
      },
    );
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    const done = once(child, "close");

    child.stdin.end("first\nsecond\n");

    const [code] = await done;
    assert.equal(code, 0);
    assert.equal(calls, 2);
    assert.equal(out, "completed\n");
    assert.equal(err, "");
  },
);
