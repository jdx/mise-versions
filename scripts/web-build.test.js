#!/usr/bin/env node
/**
 * Regression tests for the built Astro/Tailwind output.
 *
 * These assume `aube --dir web run build` has already run. CI does that before
 * `aube run test`, which keeps this test focused on verifying the artifact.
 */
import { describe, it } from "node:test";
import assert from "node:assert";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DIST_CLIENT_DIR = fileURLToPath(
  new URL(
    "../web/.cloudflare/output/v1/workers/default/assets",
    import.meta.url,
  ),
);
const ASTRO_ASSET_DIR = join(DIST_CLIENT_DIR, "_astro");

function readBuiltCss() {
  assert.ok(
    existsSync(ASTRO_ASSET_DIR),
    "web build assets are missing; run `aube --dir web run build` before tests",
  );

  const cssFiles = readdirSync(ASTRO_ASSET_DIR)
    .filter((file) => file.endsWith(".css"))
    .sort();

  assert.ok(cssFiles.length > 0, "web build did not emit a CSS asset");

  return cssFiles
    .map((file) => readFileSync(join(ASTRO_ASSET_DIR, file), "utf8"))
    .join("\n");
}

describe("web build CSS", () => {
  it("includes Tailwind preflight and project utilities", () => {
    const css = readBuiltCss();

    assert.match(
      css,
      /a\{color:inherit;[-a-z:]*text-decoration:inherit/,
      "Tailwind preflight reset is missing",
    );

    assert.match(css, /--canvas:#111216/);
    assert.match(css, /data-theme=dark/);

    const expectedUtilities = [
      ".bg-dark-800{background-color:var(--surface)}",
      ".text-neon-purple{color:var(--accent)}",
      ".hover\\:text-neon-pink:hover{color:var(--accent-hover)}",
      ".px-4{padding-inline:calc(var(--spacing) * 4)}",
      ".py-8{padding-block:calc(var(--spacing) * 8)}",
      ".text-xl{font-size:var(--text-xl);",
    ];

    for (const utility of expectedUtilities) {
      assert.ok(css.includes(utility), `missing CSS utility: ${utility}`);
    }
  });
});

describe("web build static version files", () => {
  it("includes TOML assets under /data", () => {
    const nodeToml = join(DIST_CLIENT_DIR, "data", "node.toml");

    assert.ok(existsSync(nodeToml), "missing static /data/node.toml asset");

    assert.match(readFileSync(nodeToml, "utf8"), /^\[versions\]/);
  });

  it("includes byte-identical TOML assets under legacy /tools", () => {
    const legacyNodeToml = join(DIST_CLIENT_DIR, "tools", "node.toml");

    assert.ok(
      existsSync(legacyNodeToml),
      "missing static /tools/node.toml asset",
    );
    assert.deepStrictEqual(
      readFileSync(legacyNodeToml),
      readFileSync(join(DIST_CLIENT_DIR, "data", "node.toml")),
    );
  });

  it("includes the versions index under /data", () => {
    const indexFile = join(DIST_CLIENT_DIR, "data", "index.v1.json");

    assert.ok(existsSync(indexFile), "missing static /data/index.v1.json");

    const index = JSON.parse(readFileSync(indexFile, "utf8"));
    assert.strictEqual(index.format, 1);
    assert.ok(index.tools.node.versions.length > 0);
  });
});
