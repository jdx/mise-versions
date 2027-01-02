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

// The incomplete days from `start` through `end`, inclusive, oldest first.
export function incompleteLogpushDays(start, end, gaps = LOGPUSH_GAPS) {
  const days = [];
  for (const gap of gaps) {
    for (
      let ms = Math.floor(Date.parse(gap.start) / DAY_MS) * DAY_MS;
      ms < Date.parse(gap.end);
      ms += DAY_MS
    ) {
      const date = new Date(ms).toISOString().slice(0, 10);
      if (date >= start && date <= end && !days.includes(date)) days.push(date);
    }
  }
  return days.sort();
}

// The 30-day window ending at `date` as its MAU sees it: how many of its days
// have no logs at all, and whether any have only a part.
export function logpushMauWindow(date, windowDays = 30, gaps = LOGPUSH_GAPS) {
  const start = new Date(
    Date.parse(`${date}T00:00:00Z`) - (windowDays - 1) * DAY_MS,
  )
    .toISOString()
    .slice(0, 10);
  const days = incompleteLogpushDays(start, date, gaps);
  return {
    incomplete: days.length > 0,
    missingDays: days.filter((day) => isLogpushDayMissing(day, gaps)).length,
  };
}
