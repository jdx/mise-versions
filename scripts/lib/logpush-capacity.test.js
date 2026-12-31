#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_MAX_DAY_LINES,
  capacityAlert,
  capacityLimitsFromEnv,
  capacityMarkdown,
  capacityWarnings,
  jobStartedAtMs,
  reportCapacity,
} from "./logpush-capacity.js";

const MB = 1024 * 1024;
const LIMITS = {
  timeoutMinutes: 90,
  heapLimitMb: 6144,
  runtimeRatio: 0.5,
  rssRatio: 0.5,
  maxDayLines: 100_000_000,
};

function day(overrides = {}) {
  return {
    date: "2026-10-14",
    readMs: 115_000,
    objects: 2059,
    compressedBytes: 1_000 * MB,
    uncompressedBytes: 12_000 * MB,
    lines: 12_900_000,
    ...overrides,
  };
}

function metrics(overrides = {}) {
  return {
    jobElapsedMs: 10 * 60_000,
    peakRssBytes: 1_500 * MB,
    days: [day()],
    ...overrides,
  };
}

const thresholds = (warnings) => warnings.map((w) => w.threshold);

async function captureLog(fn) {
  const logged = [];
  const originalLog = console.log;
  console.log = (msg) => logged.push(msg);
  try {
    await fn();
  } finally {
    console.log = originalLog;
  }
  return logged;
}

describe("logpush-capacity", () => {
  let dir;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("stays quiet with headroom", () => {
    assert.deepEqual(capacityWarnings(metrics(), LIMITS), []);
  });

  it("warns past half the job timeout", () => {
    // 45 min is exactly half; only going over warns.
    assert.deepEqual(
      capacityWarnings(metrics({ jobElapsedMs: 45 * 60_000 }), LIMITS),
      [],
    );
    const warnings = capacityWarnings(
      metrics({ jobElapsedMs: 46 * 60_000 }),
      LIMITS,
    );
    assert.deepEqual(thresholds(warnings), ["runtime"]);
    assert.match(warnings[0].message, /46\.0 min exceeds 50% of the 90 min/);
  });

  it("warns past half the heap limit", () => {
    const warnings = capacityWarnings(
      metrics({ peakRssBytes: 3_100 * MB }),
      LIMITS,
    );
    assert.deepEqual(thresholds(warnings), ["memory"]);
    assert.match(warnings[0].message, /3,100 MB exceeds 50% of the 6,144 MB/);
  });

  it("warns for each day over the line ceiling", () => {
    const warnings = capacityWarnings(
      metrics({
        days: [
          day({ date: "2026-10-13", lines: 100_000_001 }),
          day({ date: "2026-10-14", lines: 100_000_000 }),
          day({ date: "2026-10-15", lines: 250_000_000 }),
        ],
      }),
      LIMITS,
    );
    assert.deepEqual(thresholds(warnings), ["lines", "lines"]);
    assert.match(warnings[0].message, /^2026-10-13 had 100,000,001 log lines/);
    assert.match(warnings[1].message, /^2026-10-15 had 250,000,000/);
  });

  it("reports every threshold crossed at once", () => {
    const warnings = capacityWarnings(
      metrics({
        jobElapsedMs: 80 * 60_000,
        peakRssBytes: 5_000 * MB,
        days: [day({ lines: 200_000_000 })],
      }),
      LIMITS,
    );
    assert.deepEqual(thresholds(warnings), ["runtime", "memory", "lines"]);
  });

  it("skips the runtime and memory checks without their limits", () => {
    const warnings = capacityWarnings(
      metrics({ jobElapsedMs: 1e9, peakRssBytes: 1e12 }),
      { ...LIMITS, timeoutMinutes: null, heapLimitMb: null },
    );
    assert.deepEqual(warnings, []);
  });

  it("honors custom ratios", () => {
    const limits = { ...LIMITS, runtimeRatio: 0.25, rssRatio: 0.2 };
    assert.deepEqual(
      thresholds(
        capacityWarnings(
          metrics({ jobElapsedMs: 23 * 60_000, peakRssBytes: 1_300 * MB }),
          limits,
        ),
      ),
      ["runtime", "memory"],
    );
  });

  it("reads limits from the environment", () => {
    assert.deepEqual(capacityLimitsFromEnv({}), {
      timeoutMinutes: null,
      heapLimitMb: null,
      runtimeRatio: 0.5,
      rssRatio: 0.5,
      maxDayLines: DEFAULT_MAX_DAY_LINES,
    });
    assert.deepEqual(
      capacityLimitsFromEnv({
        LOGPUSH_TIMEOUT_MINUTES: "90",
        LOGPUSH_HEAP_LIMIT_MB: "6144",
        LOGPUSH_CAPACITY_RUNTIME_RATIO: "0.4",
        LOGPUSH_CAPACITY_RSS_RATIO: "0.6",
        LOGPUSH_CAPACITY_MAX_DAY_LINES: "5e7",
      }),
      {
        timeoutMinutes: 90,
        heapLimitMb: 6144,
        runtimeRatio: 0.4,
        rssRatio: 0.6,
        maxDayLines: 50_000_000,
      },
    );
    // A bad value falls back to the default instead of failing the rollup.
    assert.equal(
      capacityLimitsFromEnv({ LOGPUSH_CAPACITY_RUNTIME_RATIO: "half" })
        .runtimeRatio,
      0.5,
    );
  });

  it("measures runtime from the job start when the workflow passes it", () => {
    assert.equal(
      jobStartedAtMs({ LOGPUSH_JOB_STARTED_AT: "1760400000" }),
      1_760_400_000_000,
    );
    const now = Date.now();
    assert.ok(jobStartedAtMs({}, now) <= now);
  });

  it("renders a markdown table", () => {
    const md = capacityMarkdown(metrics(), LIMITS, []);
    assert.match(
      md,
      /\| 2026-10-14 \| 115\.0 \| 2,059 \| 1,000 \| 12,000 \| 12,900,000 \|/,
    );
    assert.match(md, /No capacity thresholds crossed/);
  });

  it("builds the alert", () => {
    const alert = capacityAlert(
      metrics({
        jobElapsedMs: 50 * 60_000,
        days: [day({ date: "2026-10-13" }), day({ date: "2026-10-14" })],
      }),
      LIMITS,
      [{ threshold: "runtime", message: "job runtime 50.0 min exceeds" }],
      {
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "jdx/mise-versions",
        GITHUB_RUN_ID: "42",
      },
      Date.UTC(2026, 9, 15, 2, 30),
    );
    // The title names the newest day read, not the day it is sent.
    assert.equal(
      alert.title,
      "⚠ Logpush rollup approaching capacity (2026-10-14)",
    );
    assert.match(alert.text, /The run\nsucceeded and wrote its data/);
    assert.match(alert.text, /job runtime 50\.0 min exceeds/);
    assert.match(alert.text, /\| 2026-10-13 \| 115\.0 \|/);
    assert.match(
      alert.text,
      /Run: https:\/\/github\.com\/jdx\/mise-versions\/actions\/runs\/42/,
    );

    // A run that died before it finished a day.
    const failed = capacityAlert(
      metrics({ days: [] }),
      LIMITS,
      [],
      {},
      Date.UTC(2026, 9, 15, 3),
      { ok: false, error: "D1 query failed: 503" },
    );
    assert.match(failed.title, /\(2026-10-15\)$/);
    assert.match(failed.text, /FAILED: D1 query failed: 503/);
    assert.doesNotMatch(failed.text, /succeeded|Run: /);
  });

  // Reads the file as the runner does.
  function outputs(file) {
    const lines = readFileSync(file, "utf8").split("\n");
    const result = {};
    while (lines.length > 1) {
      const line = lines.shift();
      const [, name, end] = /^([\w-]+)<<(.+)$/.exec(line) ?? [];
      if (name) {
        result[name] = lines.splice(0, lines.indexOf(end)).join("\n");
        lines.shift();
      } else {
        const split = line.indexOf("=");
        result[line.slice(0, split)] = line.slice(split + 1);
      }
    }
    return result;
  }

  it("writes the summary, annotations and outputs for a warning", async () => {
    dir = mkdtempSync(join(tmpdir(), "logpush-capacity-warning-"));
    const env = {
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
      GITHUB_OUTPUT: join(dir, "output"),
    };
    const run = { jobElapsedMs: 50 * 60_000 };
    const outcome = { ok: false, error: "boom\nalert=false" };
    const logged = await captureLog(() =>
      reportCapacity(metrics(run), LIMITS, { env, outcome }),
    );
    assert.match(logged[0], /^capacity: \{/);
    assert.equal(
      JSON.parse(logged[0].slice("capacity: ".length)).days[0].lines,
      12_900_000,
    );
    assert.match(
      logged[1],
      /^::warning title=Logpush rollup approaching capacity::job runtime/,
    );
    const summary = readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
    assert.match(summary, /\| Day \|/);
    assert.match(summary, /Thresholds crossed/);
    const {
      alert,
      "alert-title": title,
      "alert-text": text,
    } = outputs(env.GITHUB_OUTPUT);
    assert.equal(alert, "true");
    assert.match(title, /approaching capacity \(2026-10-14\)$/);
    assert.match(text, /FAILED: boom\nalert=false/);
    assert.match(text, /maintenance\.yml\.\n$/);
  });

  it("annotates instead of throwing when a file can't be written", async () => {
    dir = mkdtempSync(join(tmpdir(), "logpush-capacity-warning-"));
    let warnings;
    const logged = await captureLog(() => {
      warnings = reportCapacity(
        metrics({ peakRssBytes: 4_000 * MB }),
        LIMITS,
        // Directories.
        { env: { GITHUB_STEP_SUMMARY: dir, GITHUB_OUTPUT: dir } },
      );
    });
    assert.deepEqual(thresholds(warnings), ["memory"]);
    for (const title of [
      "Capacity step summary failed",
      "Logpush rollup approaching capacity",
      "Capacity alert failed",
    ]) {
      assert.ok(
        logged.some((l) => l.startsWith(`::warning title=${title}::`)),
        title,
      );
    }
  });

  it("annotates when there is no workflow to mail the alert", async () => {
    const logged = await captureLog(() =>
      reportCapacity(metrics({ peakRssBytes: 4_000 * MB }), LIMITS, {
        env: {},
      }),
    );
    assert.match(logged.at(-1), /GITHUB_OUTPUT is not set/);
  });

  it("hands over no alert without a warning or in a dry run", async () => {
    dir = mkdtempSync(join(tmpdir(), "logpush-capacity-warning-"));
    const env = {
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
      GITHUB_OUTPUT: join(dir, "output"),
    };
    await captureLog(() => {
      assert.deepEqual(reportCapacity(metrics(), LIMITS, { env }), []);
      assert.deepEqual(
        thresholds(
          reportCapacity(metrics({ peakRssBytes: 4_000 * MB }), LIMITS, {
            env,
            alert: false,
          }),
        ),
        ["memory"],
      );
    });
    assert.ok(!existsSync(env.GITHUB_OUTPUT));
    assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /No capacity/);
  });
});
