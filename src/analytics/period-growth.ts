// Growth between two periods when some of their days have incomplete logs (see
// logpush-gaps.js). Sums would read a lost day as a drop in downloads, so the
// periods are compared by their average over the complete days.

import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { incompleteLogpushDays } from "./logpush-gaps.js";

// A period that lost more than this share of its days is not compared at all:
// what is left of a week depends on which weekdays were lost.
const MAX_INCOMPLETE_SHARE = 0.1;

const DAY_MS = 86_400_000;

// A period of whole UTC days: from `start` up to, not including, `end`.
export type Period = { start: string; end: string };

function periodDays({ start, end }: Period) {
  return Math.round((Date.parse(end) - Date.parse(start)) / DAY_MS);
}

export function incompleteDaysIn({ start, end }: Period): string[] {
  return incompleteLogpushDays(start, end).filter((date) => date < end);
}

// Enough complete days to compare this period with another one.
export function isComparable(period: Period): boolean {
  return (
    incompleteDaysIn(period).length <= periodDays(period) * MAX_INCOMPLETE_SHARE
  );
}

// SQL: `downloads` summed over the complete days of `period` only.
export function completeDaysSum(
  downloads: SQLWrapper,
  date: SQLWrapper,
  period: Period,
): SQL<number> {
  const days = incompleteDaysIn(period);
  if (days.length === 0) return sql<number>`coalesce(sum(${downloads}), 0)`;
  return sql<number>`coalesce(sum(case when ${date} not in (${sql.join(
    days.map((day) => sql`${day}`),
    sql`, `,
  )}) then ${downloads} else 0 end), 0)`;
}

// Percent change of the average complete day, or null when the periods can't
// be compared. The totals come from completeDaysSum.
export function periodGrowth(
  current: Period,
  currentTotal: number,
  previous: Period,
  previousTotal: number,
): number | null {
  if (!isComparable(current) || !isComparable(previous)) return null;
  if (!(previousTotal > 0)) return null;
  const average = (period: Period, total: number) =>
    total / (periodDays(period) - incompleteDaysIn(period).length);
  const before = average(previous, previousTotal);
  return ((average(current, currentTotal) - before) / before) * 100;
}
