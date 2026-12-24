import { test } from "node:test";
import assert from "node:assert/strict";
import { webUrl } from "./web-url";

test("only http and https URLs are linked", () => {
  for (const url of ["https://example.com/a", "http://example.com"]) {
    assert.equal(webUrl(url), url);
  }
  for (const value of [
    null,
    undefined,
    42,
    "",
    "example.com",
    "/tools/node",
    "javascript:alert(1)",
    "javascript://example.com/%0aalert(1)",
    " JavaScript:alert(1)",
    "java\nscript:alert(1)",
    "data:text/html,x",
  ]) {
    assert.equal(webUrl(value), null, String(value));
  }
});
