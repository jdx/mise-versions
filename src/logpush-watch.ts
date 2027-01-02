import { canSendMail, sendAlertMail } from "./token-observability.js";

// Notices when Cloudflare stops writing request logs (Logpush) to R2. Logs
// that are not delivered are lost for good, and the nightly rollup would only
// fail the next day.

const LOG_PREFIX = "http_requests";
export const LOG_ZONES = ["jdx.dev", "en.dev"];
// Both zones get an object about every 30 seconds, day and night: the longest
// wait between two was 84 seconds on 2026-12-29 and 30, also on the quieter
// en.dev, and they arrive up to 2 minutes late. Checked every 15 minutes, a
// stop is mailed within about 45 minutes.
export const SILENCE_MS = 30 * 60_000;
// While the logs stay away, mail again this often.
export const REPEAT_MS = 12 * 3_600_000;

type WatchEnv = Pick<
  Env,
  | "DB"
  | "LOG_BUCKET"
  | "TOKEN_ALERT_EMAIL"
  | "TOKEN_ALERT_FROM"
  | "TOKEN_ALERT_TO"
>;

// `http_requests/<zone>/<YYYYMMDD>/<start>_<end>_<hash>.log.gz` sorts by time,
// so one list call that starts after the key an object of `since` would have
// answers whether there is a newer one, also across midnight.
export async function hasLogsSince(
  bucket: Pick<R2Bucket, "list">,
  zone: string,
  since: Date,
): Promise<boolean> {
  const time = since.toISOString().replace(/[-:]|\.\d+/g, "");
  const prefix = `${LOG_PREFIX}/${zone}/`;
  const { objects } = await bucket.list({
    prefix,
    startAfter: `${prefix}${time.slice(0, 8)}/${time}`,
    limit: 1,
  });
  return objects.length > 0;
}

// A zone has a row from the mail that its logs are missing until the mail that
// they are back. `last_sent_at` is empty once they are.
async function loadAlerts(db: D1Database): Promise<Map<string, string>> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS logpush_alerts (
         zone TEXT PRIMARY KEY,
         last_sent_at TEXT NOT NULL
       )`,
    )
    .run();
  const { results } = await db
    .prepare("SELECT zone, last_sent_at FROM logpush_alerts")
    .all<{ zone: string; last_sent_at: string }>();
  return new Map(results.map((row) => [row.zone, row.last_sent_at]));
}

export async function watchLogpush(
  env: WatchEnv,
  now = new Date(),
): Promise<void> {
  const since = new Date(now.getTime() - SILENCE_MS);
  const silent: string[] = [];
  const arriving: string[] = [];
  for (const zone of LOG_ZONES) {
    try {
      const found = await hasLogsSince(env.LOG_BUCKET, zone, since);
      (found ? arriving : silent).push(zone);
    } catch (error) {
      // Neither silent nor back: the next check looks again. The other zone is
      // still judged now.
      console.error("logpush_list_failed", {
        zone,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (silent.length > 0) console.error("logpush_silent", { zones: silent });
  if (!canSendMail(env)) return;

  const alerts = await loadAlerts(env.DB);
  const due = silent.some((zone) => {
    const sentAt = alerts.get(zone);
    return !sentAt || now.getTime() - Date.parse(sentAt) >= REPEAT_MS;
  });
  if (due) {
    await sendAlertMail(
      env,
      `No request logs for ${silent.join(" and ")}`,
      `<h2>Cloudflare has stopped writing request logs for ${silent.join(" and ")}</h2>
        <p>No Logpush object covers the time since ${since.toISOString().slice(0, 16)}Z. Logs that are not delivered are lost for good, and with them the users and downloads of that time.</p>
        <p>The usual cause is a revoked R2 key. <a href="https://github.com/jdx/mise-versions#request-logs-logpush">How to check and fix it</a></p>
        <p>This mail is repeated every ${REPEAT_MS / 3_600_000} hours until the logs are back.</p>`,
    );
    // Only after the mail went out, so a failed one is tried again next time.
    // Every silent zone was named in it, so their repeats stay together.
    await env.DB.batch(
      silent.map((zone) =>
        env.DB.prepare(
          "INSERT OR REPLACE INTO logpush_alerts (zone, last_sent_at) VALUES (?, ?)",
        ).bind(zone, now.toISOString()),
      ),
    );
  }

  const back = [...alerts.keys()].filter((zone) => arriving.includes(zone));
  if (back.length > 0) {
    // First, so that if this mail fails and the logs stop again, that counts as
    // a new stop and is mailed at once.
    await env.DB.batch(
      back.map((zone) =>
        env.DB.prepare(
          "UPDATE logpush_alerts SET last_sent_at = '' WHERE zone = ?",
        ).bind(zone),
      ),
    );
    await sendAlertMail(
      env,
      `Request logs are back for ${back.join(" and ")}`,
      `<h2>Request logs are back for ${back.join(" and ")}</h2>
        <p>The time in between has no logs. <a href="https://github.com/jdx/mise-versions#request-logs-logpush">List the gap</a>, or the nightly run fails on it.</p>`,
    );
    await env.DB.batch(
      back.map((zone) =>
        env.DB.prepare("DELETE FROM logpush_alerts WHERE zone = ?").bind(zone),
      ),
    );
  }
}
