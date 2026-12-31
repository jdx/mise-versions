// Security details need one GitHub request for most tools, but rarely change.
// So they are looked up once a day and kept in between. Tools that are new, or
// whose backends changed, are looked up right away.
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// More new tools than this are cheaper to look up all at once.
const MAX_SINGLE_LOOKUPS = 50;
// mise reports a failed lookup as a tool without details. A few tools do lose
// theirs, but not this many in a day. So a bigger loss counts only once a second
// lookup, hours later, finds it too.
const MAX_LOST = 0.05;
const RETRY_AFTER = 6 * HOUR;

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
    if (!state.rejected) return { checkedAt, tools };
    const at = Date.parse(state.rejected.at);
    const { lost } = state.rejected;
    if (!Number.isFinite(at) || !Array.isArray(lost)) return null;
    return { checkedAt, tools, rejected: { at, lost } };
  } catch {
    return null;
  }
}

export function serializeState({ checkedAt, tools, rejected }) {
  return JSON.stringify({
    checkedAt: new Date(checkedAt).toISOString(),
    tools: [...tools].map(([short, tool]) => ({ short, ...tool })),
    ...(rejected && {
      rejected: { ...rejected, at: new Date(rejected.at).toISOString() },
    }),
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

// Tools with fewer details than before. A failed request may drop only some.
function findLost(entries, previous) {
  let had = 0;
  const lost = [];
  for (const { short, backends, security } of entries) {
    const before = previous?.tools.get(short);
    if (!before?.security.length || !sameBackends(before.backends, backends))
      continue;
    had++;
    if ((security?.length ?? 0) < before.security.length) lost.push(short);
  }
  return { had, lost };
}

function isDue(previous, now) {
  if (!previous) return true;
  const { checkedAt, rejected } = previous;
  const [last, wait] = rejected ? [rejected.at, RETRY_AFTER] : [checkedAt, DAY];
  return now < last || now - last >= wait;
}

/**
 * @param {object} options
 * @param {(args: string[]) => Promise<string>} options.registry runs `mise registry`
 * @param {() => Promise<boolean>} options.limitLeft whether GitHub still answered
 * @param {ReturnType<typeof parseState>} options.previous
 * @param {boolean} [options.force] look everything up again, and accept any loss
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
  if (!force && !isDue(previous, now)) {
    const entries = parseEntries(await registry(["--json"]));
    const missing = entries.filter(({ short, backends }) => {
      const known = previous.tools.get(short);
      return !known || !sameBackends(known.backends, backends);
    });
    // A full lookup now would confirm a rejected one too early.
    if (missing.length <= MAX_SINGLE_LOOKUPS || previous.rejected) {
      // These aren't kept, because a failed lookup looks like a tool without
      // details. Each run repeats them until the next full lookup.
      const found = new Map();
      for (const { short } of missing) {
        const [entry] = parseEntries(
          `[${await registry([short, "--json", "--security"])}]`,
        );
        found.set(short, entry.security ?? []);
      }
      console.log(
        `Security details: kept ${entries.length - missing.length}, looked up ${missing.length}`,
      );
      return {
        entries: entries.map((entry) => ({
          ...entry,
          security:
            found.get(entry.short) ?? previous.tools.get(entry.short).security,
        })),
        state: null,
      };
    }
  }

  const entries = parseEntries(await registry(["--json", "--security"]));
  const limited = !(await limitLeft());
  const { had, lost } = findLost(entries, previous);
  const rejected = previous?.rejected;
  const lostBefore = new Set(
    rejected && now - rejected.at >= RETRY_AFTER ? rejected.lost : [],
  );
  const unexpected = lost.filter((short) => !lostBefore.has(short));
  if (!limited && (force || unexpected.length <= had * MAX_LOST)) {
    console.log(`Security details: looked up all ${entries.length}`);
    return { entries, state: { checkedAt: now, tools: stateTools(entries) } };
  }

  console.warn(
    limited
      ? "GitHub's limit is used up, so the security lookup isn't kept"
      : `${lost.length} of ${had} tools lost security details, so the lookup isn't kept yet`,
  );
  return {
    entries: entries.map((entry) => {
      const known = previous?.tools.get(entry.short);
      return known && sameBackends(known.backends, entry.backends)
        ? { ...entry, security: known.security }
        : entry;
    }),
    // When the limit was used up, the next run tries again.
    state: limited ? null : { ...previous, rejected: { at: now, lost } },
  };
}
