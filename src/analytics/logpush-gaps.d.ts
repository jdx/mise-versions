// Types for logpush-gaps.js (see there for the rules).
export type LogpushGap = { start: string; end: string };

export declare const LOGPUSH_GAPS: LogpushGap[];

export declare function isLogpushDayMissing(
  date: string,
  gaps?: LogpushGap[],
): boolean;

export declare function isLogpushDayIncomplete(
  date: string,
  gaps?: LogpushGap[],
): boolean;
