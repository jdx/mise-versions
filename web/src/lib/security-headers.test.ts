import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONTENT_SECURITY_POLICY,
  withSecurityHeaders,
} from "./security-headers";

test("pages cannot be framed and carry a policy", () => {
  const { headers } = withSecurityHeaders(
    new Response("<p>", {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    }),
  );
  assert.equal(headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(headers.get("X-Frame-Options"), "DENY");
  assert.equal(headers.get("Content-Security-Policy"), CONTENT_SECURITY_POLICY);
});

test("other responses only get nosniff, so badges can still be embedded", () => {
  const { headers } = withSecurityHeaders(
    new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } }),
  );
  assert.equal(headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(headers.get("X-Frame-Options"), null);
  assert.equal(headers.get("Content-Security-Policy"), null);
});

test("a response with immutable headers is copied, not refused", async () => {
  const locked = new Response("body", {
    status: 404,
    headers: { "Cache-Control": "public, max-age=60" },
  });
  locked.headers.set = () => {
    throw new TypeError("immutable");
  };
  const response = withSecurityHeaders(locked);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=60");
  assert.equal(await response.text(), "body");
});
