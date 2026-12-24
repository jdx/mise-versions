import { test } from "node:test";
import assert from "node:assert/strict";

import { isAdmin, requireAdminAuth } from "./admin";
import {
  getAuthCookie,
  returnToUrl,
  SESSION_TTL_SECONDS,
  setAuthCookie,
} from "./auth";

const SECRET = "s".repeat(32);
const NOW = Date.parse("2026-12-24T00:00:00Z");
const ORIGIN = "https://mise-versions.jdx.dev";
const USER = { id: 1, username: "octocat" };

const withCookie = (setCookie: string) =>
  new Request(ORIGIN, { headers: { Cookie: setCookie.split(";")[0] } });

async function signed(payload: unknown): Promise<Request> {
  const data = btoa(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(data),
  );
  const signature = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return withCookie(`mise_auth=${encodeURIComponent(`${data}.${signature}`)}`);
}

test("a session cookie identifies the user until it expires", async () => {
  const cookie = await setAuthCookie(USER, SECRET, NOW);
  assert.match(cookie, new RegExp(`Max-Age=${SESSION_TTL_SECONDS};`));
  const request = withCookie(cookie);
  const end = NOW + SESSION_TTL_SECONDS * 1000;
  assert.deepEqual(await getAuthCookie(request, SECRET, end - 1), USER);
  assert.equal(await getAuthCookie(request, SECRET, end), null);
});

test("a cookie signed with another key is refused", async () => {
  const request = withCookie(await setAuthCookie(USER, SECRET, NOW));
  assert.equal(await getAuthCookie(request, "t".repeat(32), NOW), null);
});

test("a signed cookie without an id or an end is refused", async () => {
  const exp = NOW / 1000 + 60;
  assert.deepEqual(
    await getAuthCookie(await signed({ ...USER, exp }), SECRET, NOW),
    USER,
  );
  for (const payload of [
    { username: "octocat" },
    { username: "octocat", exp },
    { ...USER },
    { ...USER, exp: "never" },
    { id: "1", username: "octocat", exp },
    { id: 1, exp },
    null,
  ]) {
    assert.equal(await getAuthCookie(await signed(payload), SECRET, NOW), null);
  }
});

test("a missing or short secret signs nobody in", async () => {
  const request = withCookie(await setAuthCookie(USER, SECRET, NOW));
  for (const secret of [undefined, "", "short"]) {
    assert.equal(await getAuthCookie(request, secret, NOW), null);
    await assert.rejects(setAuthCookie(USER, secret, NOW), /SESSION_SECRET/);
  }
});

test("admin goes by account id, not login", async () => {
  assert.equal(isAdmin({ id: 216188, username: "renamed" }), true);
  assert.equal(isAdmin({ id: 1, username: "jdx" }), false);
  assert.equal(isAdmin(null), false);

  const status = async (user: { id: number; username: string }) => {
    const result = await requireAdminAuth(
      withCookie(await setAuthCookie(user, SECRET)),
      SECRET,
    );
    return result instanceof Response ? result.status : 200;
  };
  assert.equal(await status({ id: 1, username: "jdx" }), 403);
  assert.equal(await status({ id: 216188, username: "jdx" }), 200);
});

test("return_to only leads back to this site", () => {
  const target = (value: string | null) => returnToUrl(value, ORIGIN).href;
  assert.equal(
    target("/tools/node?tab=versions#top"),
    `${ORIGIN}/tools/node?tab=versions#top`,
  );
  for (const value of [
    null,
    "",
    "tools/node",
    "https://example.com/",
    "//example.com",
    "/\\example.com",
    "/\t/example.com",
    "/\n/example.com",
    "javascript:alert(1)",
    `${ORIGIN}.example.com/`,
  ]) {
    assert.equal(target(value), `${ORIGIN}/`, String(value));
  }
  // A path that would be read as a host if sent as a relative URL.
  assert.equal(target("/.//example.com"), `${ORIGIN}//example.com`);
});
