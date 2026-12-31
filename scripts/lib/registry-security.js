// Security details need one GitHub request for most tools, but rarely change.
// So they are looked up once a day and kept in between. Tools that are new, or
// whose backends changed, are looked up right away.
const DAY = 24 * 60 * 60 * 1000;
// More new tools than this are cheaper to look up all at once.
const MAX_SINGLE_LOOKUPS = 50;
// mise reports a failed lookup as a tool without details. A few tools do lose
// theirs, but not this many in a day.
const MIN_KEPT = 0.95;

const sameBackends = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function parseEntries(json) {
  const entries = JSON.parse(json);
  if (
    !Array.isArray(entries) ||
    !entries.length ||
    entries.some(
      (entry) =>
        typeof entry?.short !== "string" ||
        !entry.short ||
        !Array.isArray(entry.backends),
    )
  ) {
    throw new Error("Invalid registry output");
  }
  return entries;
}

export function parseState(json) {
  try {
    const state = JSON.parse(json);
    const checkedAt = Date.parse(state.checkedAt);
    if (!Number.isFinite(checkedAt) || !Array.isArray(state.tools)) return null;
    const tools = new Map();
    for (const { short, backends, security } of state.tools) {
      if (
        typeof short !== "string" ||
        !Array.isArray(backends) ||
        !Array.isArray(security)
      )
        return null;
      tools.set(short, { backends, security });
    }
    return { checkedAt, tools };
  } catch {
    return null;
  }
}

export function serializeState({ checkedAt, tools }) {
  return JSON.stringify({
    checkedAt: new Date(checkedAt).toISOString(),
    tools: [...tools].map(([short, tool]) => ({ short, ...tool })),
  });
}

function stateTools(entries) {
  return new Map(
    entries.map(({ short, backends, security }) => [
      short,
      { backends, security: security ?? [] },
    ]),
  );
}

function looksComplete(entries, previous) {
  if (!previous) return true;
  let had = 0;
  let kept = 0;
  for (const { short, backends, security } of entries) {
    const before = previous.tools.get(short);
    if (!before?.security.length || !sameBackends(before.backends, backends))
      continue;
    had++;
    // A failed request may drop only some of a tool's details.
    if ((security?.length ?? 0) >= before.security.length) kept++;
  }
  return had === 0 || kept / had >= MIN_KEPT;
}

/**
 * @param {object} options
 * @param {(args: string[]) => Promise<string>} options.registry runs `mise registry`
 * @param {() => Promise<boolean>} options.limitLeft whether GitHub still answered
 * @param {ReturnType<typeof parseState>} options.previous
 * @param {boolean} [options.force] look everything up again
 * @returns the registry with details, and the state to keep, or null if it
 * didn't change
 */
export async function loadRegistry({
  registry,
  limitLeft,
  previous,
  force = false,
  now = Date.now(),
}) {
  const age = previous ? now - previous.checkedAt : Infinity;
  if (!force && age >= 0 && age < DAY) {
    const entries = parseEntries(await registry(["--json"]));
    const missing = entries.filter(({ short, backends }) => {
      const known = previous.tools.get(short);
      return !known || !sameBackends(known.backends, backends);
    });
    if (missing.length <= MAX_SINGLE_LOOKUPS) {
      const found = new Map();
      for (const { short } of missing) {
        const [entry] = parseEntries(
          `[${await registry([short, "--json", "--security"])}]`,
        );
        found.set(short, entry.security ?? []);
      }
      const complete = !missing.length || (await limitLeft());
      const merged = entries.map((entry) => ({
        ...entry,
        security:
          found.get(entry.short) ?? previous.tools.get(entry.short).security,
      }));
      console.log(
        `Security details: kept ${entries.length - missing.length}, looked up ${missing.length}`,
      );
      if (missing.length && !complete)
        console.warn("GitHub's limit is used up, so new details aren't kept");
      return {
        entries: merged,
        state:
          missing.length && complete
            ? { checkedAt: previous.checkedAt, tools: stateTools(merged) }
            : null,
      };
    }
  }

  const entries = parseEntries(await registry(["--json", "--security"]));
  if ((await limitLeft()) && looksComplete(entries, previous)) {
    console.log(`Security details: looked up all ${entries.length}`);
    return { entries, state: { checkedAt: now, tools: stateTools(entries) } };
  }

  // The next run tries again.
  console.warn("The security lookup looks incomplete, so it isn't kept");
  return {
    entries: entries.map((entry) => {
      const known = previous?.tools.get(entry.short);
      return known && sameBackends(known.backends, entry.backends)
        ? { ...entry, security: known.security }
        : entry;
    }),
    state: null,
  };
}
