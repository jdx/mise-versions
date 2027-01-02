// Stretches of time for which Cloudflare's request logs (Logpush) are known to
// be lost for good. Plain JavaScript with a .d.ts so the site, the Worker and
// the Node scripts all read the same list.
//
// Only add a gap once its logs cannot be recovered. A day without logs that is
// not listed here fails the nightly maintenance run, which is how an
// unexpected gap is noticed.
//
// `start` is when the last log before the gap ends, `end` is when the first
// one after it starts, both in UTC.
export const LOGPUSH_GAPS = [
  // The R2 key Logpush wrote with had been revoked.
  { start: "2026-12-31T18:43:00Z", end: "2027-01-02T09:48:00Z" },
];

const DAY_MS = 86_400_000;

// Whether no logs exist for any part of the UTC day `date`.
export function isLogpushDayMissing(date, gaps = LOGPUSH_GAPS) {
  const dayStart = Date.parse(`${date}T00:00:00Z`);
  return gaps.some(
    (gap) =>
      Date.parse(gap.start) <= dayStart &&
      Date.parse(gap.end) >= dayStart + DAY_MS,
  );
}

// Whether logs are missing for the UTC day `date` or any part of it, so its
// counts are too low or absent.
export function isLogpushDayIncomplete(date, gaps = LOGPUSH_GAPS) {
  const dayStart = Date.parse(`${date}T00:00:00Z`);
  return gaps.some(
    (gap) =>
      Date.parse(gap.start) < dayStart + DAY_MS &&
      Date.parse(gap.end) > dayStart,
  );
}
