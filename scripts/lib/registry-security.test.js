import assert from "node:assert/strict";
import { test } from "node:test";
import {
  loadRegistry,
  parseState,
  serializeState,
} from "./registry-security.js";

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-01-02T00:00:00Z");
const checksum = [{ type: "checksum", algorithm: "sha256" }];

const catalog = (count) =>
  Array.from({ length: count }, (_, i) => ({
    short: `tool-${i}`,
    backends: [`github:a/tool-${i}`],
  }));

function setup(tools, details = () => checksum) {
  const calls = [];
  const registry = async (args) => {
    calls.push(args.join(" "));
    const withDetails = args.includes("--security");
    const show = (tool) =>
      withDetails ? { ...tool, security: details(tool.short) } : tool;
    if (!args[0].startsWith("--"))
      return JSON.stringify(show(tools.find((t) => t.short === args[0])));
    return JSON.stringify(tools.map(show));
  };
  return { calls, registry, limitLeft: async () => true, now: NOW };
}

const saved = (tools, hours, security = checksum) =>
  parseState(
    serializeState({
      checkedAt: NOW - hours * HOUR,
      tools: new Map(
        tools.map(({ short, backends }) => [short, { backends, security }]),
      ),
    }),
  );

test("without saved details, all are looked up and kept", async () => {
  const run = setup(catalog(3));
  const { entries, state } = await loadRegistry({ ...run, previous: null });
  assert.deepEqual(run.calls, ["--json --security"]);
  assert.deepEqual(entries[2].security, checksum);
  assert.deepEqual(parseState(serializeState(state)), state);
  assert.equal(state.checkedAt, NOW);
});

test("saved details are used for a day without asking GitHub", async () => {
  const tools = catalog(3);
  const run = setup(tools, () => assert.fail("looked up"));
  run.limitLeft = () => assert.fail("asked for the limit");
  const { entries, state } = await loadRegistry({
    ...run,
    previous: saved(tools, 23),
  });
  assert.deepEqual(run.calls, ["--json"]);
  assert.deepEqual(entries[0].security, checksum);
  assert.equal(state, null);
});

test("after a day, on request, or with a date in the future, all are looked up", async () => {
  const tools = catalog(3);
  for (const [hours, force] of [
    [24, false],
    [1, true],
    [-1, false],
  ]) {
    const run = setup(tools);
    const { state } = await loadRegistry({
      ...run,
      force,
      previous: saved(tools, hours),
    });
    assert.deepEqual(run.calls, ["--json --security"]);
    assert.equal(state.checkedAt, NOW);
  }
});

test("only new tools and changed backends are looked up in between", async () => {
  const old = catalog(3);
  const tools = structuredClone(catalog(4));
  tools[1].backends = ["aqua:a/tool-1"];
  const run = setup(tools, () => []);
  const previous = saved([...old, { short: "gone", backends: [] }], 5);
  const { entries, state } = await loadRegistry({ ...run, previous });
  assert.deepEqual(run.calls, [
    "--json",
    "tool-1 --json --security",
    "tool-3 --json --security",
  ]);
  assert.deepEqual(
    entries.map((entry) => entry.security.length),
    [1, 0, 1, 0],
  );
  // A failed lookup looks the same as no details, so the next run asks again.
  assert.equal(state, null);
});

test("many new tools are looked up at once", async () => {
  const run = setup(catalog(60));
  await loadRegistry({ ...run, previous: saved(catalog(3), 5) });
  assert.deepEqual(run.calls, ["--json", "--json --security"]);
});

const lose = (count) => (short) =>
  Number(short.split("-")[1]) < count ? [] : checksum;

test("a few lost details are accepted", async () => {
  const tools = catalog(20);
  const { entries, state } = await loadRegistry({
    ...setup(tools, lose(1)),
    previous: saved(tools, 30),
  });
  assert.equal(state.checkedAt, NOW);
  assert.deepEqual(entries[0].security, []);
});

test("many lost details are accepted once a later lookup confirms them", async () => {
  const tools = catalog(20);
  const previous = saved(tools, 30);
  const first = await loadRegistry({ ...setup(tools, lose(5)), previous });
  assert.ok(first.entries.every((entry) => entry.security.length === 1));
  assert.equal(first.state.checkedAt, previous.checkedAt);
  const rejected = parseState(serializeState(first.state));
  assert.deepEqual(rejected, first.state);

  // Until then, the saved details are used without asking GitHub.
  const waiting = setup(tools);
  await loadRegistry({
    ...waiting,
    previous: rejected,
    now: NOW + 5 * HOUR,
  });
  assert.deepEqual(waiting.calls, ["--json"]);

  // Even many new tools don't confirm the loss early.
  const more = catalog(80);
  const early = setup(more, lose(5));
  const soon = await loadRegistry({
    ...early,
    previous: rejected,
    now: NOW + HOUR,
  });
  assert.ok(!early.calls.includes("--json --security"));
  assert.equal(early.calls.length, 61);
  assert.equal(soon.state, null);
  assert.ok(soon.entries.every((entry) => entry.security.length === 1));

  // Nor does a rejection dated in the future.
  const future = await loadRegistry({
    ...setup(tools, lose(5)),
    previous: rejected,
    now: NOW - 1000,
  });
  assert.equal(future.state.checkedAt, previous.checkedAt);
  assert.ok(future.entries.every((entry) => entry.security.length === 1));

  const now = NOW + 6 * HOUR;
  const other = await loadRegistry({
    ...setup(tools, lose(15)),
    previous: rejected,
    now,
  });
  assert.equal(other.state.checkedAt, previous.checkedAt);
  assert.equal(other.state.rejected.at, now);

  const same = await loadRegistry({
    ...setup(tools, lose(5)),
    previous: rejected,
    now,
  });
  assert.equal(same.state.checkedAt, now);
  assert.equal(same.state.rejected, undefined);
  assert.deepEqual(same.entries[0].security, []);
});

test("a requested full lookup accepts any loss", async () => {
  const tools = catalog(20);
  const { entries, state } = await loadRegistry({
    ...setup(tools, () => []),
    force: true,
    previous: saved(tools, 1),
  });
  assert.equal(state.checkedAt, NOW);
  assert.deepEqual(entries[0].security, []);
});

test("nothing looked up is kept once GitHub's limit is used up", async () => {
  const tools = catalog(4);
  for (const previous of [null, saved(tools, 30), saved(catalog(3), 5)]) {
    const run = setup(tools);
    run.limitLeft = async () => false;
    const { entries, state } = await loadRegistry({ ...run, previous });
    assert.equal(state, null);
    assert.equal(entries.length, 4);
  }
});

test("damaged saved details are ignored", () => {
  for (const json of [
    "",
    "{",
    "null",
    "{}",
    '{"checkedAt":"x","tools":[]}',
    '{"checkedAt":"2026-01-01T00:00:00Z"}',
    '{"checkedAt":"2026-01-01T00:00:00Z","tools":[{"short":"a"}]}',
    '{"checkedAt":"2026-01-01T00:00:00Z","tools":[],"rejected":{}}',
  ])
    assert.equal(parseState(json), null);
});

test("invalid registry output is an error", async () => {
  for (const output of ["[]", "{}", "[{}]"])
    await assert.rejects(
      loadRegistry({
        registry: async () => output,
        limitLeft: async () => true,
        previous: null,
      }),
      /Invalid registry output/,
    );
});
