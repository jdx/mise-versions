#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeOutputs } from "./github-output.js";

test("writes every output between random end markers", () => {
  const dir = mkdtempSync(join(tmpdir(), "github-output-"));
  try {
    const file = join(dir, "output");
    writeOutputs(file, { title: "one", text: "two\ntitle=three\n" });
    const [, end] = /^title<<(end-[0-9a-f-]{36})\n/.exec(
      readFileSync(file, "utf8"),
    );
    assert.equal(
      readFileSync(file, "utf8"),
      `title<<${end}\none\n${end}\ntext<<${end}\ntwo\ntitle=three\n\n${end}\n`,
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});
