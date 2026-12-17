// GET /api/archive-list/v1/sha256/<hex>?format=<format>&url=<url>
//
// mise asks this for each artifact `mise lock` records a tree digest for (see
// shared.ts). The answer:
//
// - 200: the list, as JSON. Immutable, so cached at the edge and by clients.
// - 202: not listed yet. It is queued for the consumer, so a later request
//   gets the list; mise unpacks the artifact itself meanwhile.
// - 404 (unsupported, too large, unreadable, not readable as it streams),
//   422 (the URL's bytes do not match the checksum), 502 (the download
//   failed): a recorded failure.
// - 400, 403 (a URL mise would not send), 429 (too many misses from one
//   client), 503 (no queue configured).
//
// mise treats every answer but a 200 as "no list" and falls back.

import {
  ARCHIVE_FORMATS,
  ARCHIVE_LIST_VERSION,
  type ArchiveListJob,
  activeFailure,
  allowedUrl,
  artifactFailureKey,
  listKey,
  normalizeSha256,
  pendingFresh,
  pendingKey,
  urlFailureKey,
} from "./shared.js";

export interface ArchiveListEndpointEnv {
  ARCHIVE_LIST_BUCKET: Pick<R2Bucket, "get" | "head" | "put" | "delete">;
  ARCHIVE_LIST_QUEUE?: Pick<Queue<ArchiveListJob>, "send">;
  ARCHIVE_LIST_LIMITER?: Pick<RateLimit, "limit">;
  ARCHIVE_LIST_READ_LIMITER?: Pick<RateLimit, "limit">;
}

const IMMUTABLE = "public, max-age=31536000, immutable";

function json(body: unknown, status: number, cacheControl: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": cacheControl,
    },
  });
}

function problem(status: number, body: Record<string, unknown>): Response {
  return json(body, status, "no-store");
}

const FAILURE_STATUS: Record<string, number> = {
  unsupported: 404,
  too_large: 404,
  invalid: 404,
  unstreamable: 404,
  checksum_mismatch: 422,
  fetch_failed: 502,
  error: 502,
};

/** The Cache API cache lookups use: a named one, apart from the zone's. */
export const ARCHIVE_LIST_CACHE = "archive-lists";

/**
 * Answers a lookup. `cache` is the edge cache (the [`ARCHIVE_LIST_CACHE`]
 * named cache), keyed by checksum and format alone, since the list does not
 * depend on the URL.
 */
export async function handleArchiveListRequest(
  request: Request,
  sha256Param: string,
  env: ArchiveListEndpointEnv,
  cache: Pick<Cache, "match" | "put"> | null,
  now = Date.now(),
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const sha256 = normalizeSha256(sha256Param);
  const format = params.get("format") ?? "";
  const url = params.get("url") ?? "";
  if (!sha256) return problem(400, { error: "not a sha256" });
  if (!ARCHIVE_FORMATS.has(format)) {
    return problem(400, { error: `unsupported format ${format}` });
  }
  if (!url) return problem(400, { error: "missing url" });
  if (!allowedUrl(url)) return problem(403, { error: "url not allowed" });
  // A query is how a signed URL grants access to something not public. A
  // list is shared by checksum, so only public artifacts may be listed;
  // mise's URLs carry none (a redirect may, and the consumer follows it).
  if (/[?#]/.test(url)) {
    return problem(403, { error: "url with a query not allowed" });
  }

  const cacheKey = new Request(
    `https://mise-versions.jdx.dev/__archive-list/v${ARCHIVE_LIST_VERSION}/${sha256}/${encodeURIComponent(format)}`,
  );
  const cached = await cache?.match(cacheKey);
  if (cached) return cached;

  // Past the edge cache, every lookup reads R2, so those are limited per IP
  // too, generously: a lock of many tools on many platforms asks once per
  // artifact. mise unpacks the artifact itself on a 429.
  const client = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (env.ARCHIVE_LIST_READ_LIMITER) {
    const { success } = await env.ARCHIVE_LIST_READ_LIMITER.limit({
      key: client,
    });
    if (!success) return problem(429, { error: "too many lookups" });
  }

  const stored = await env.ARCHIVE_LIST_BUCKET.get(listKey(sha256, format));
  if (stored) {
    // Stored gzipped; sent as plain JSON, which Cloudflare compresses on the
    // way to clients that accept it.
    const body = await new Response(
      stored.body.pipeThrough(new DecompressionStream("gzip")),
    ).text();
    const response = new Response(body, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": IMMUTABLE,
      },
    });
    await cache?.put(cacheKey, response.clone());
    return response;
  }

  for (const key of [
    artifactFailureKey(sha256, format),
    await urlFailureKey(sha256, format, url),
  ]) {
    const marker = await env.ARCHIVE_LIST_BUCKET.get(key);
    const failure = marker && activeFailure(await marker.text(), now);
    if (failure) {
      return problem(FAILURE_STATUS[failure.kind] ?? 502, {
        status: "failed",
        kind: failure.kind,
        message: failure.message,
      });
    }
  }

  const pending = await env.ARCHIVE_LIST_BUCKET.head(
    pendingKey(sha256, format),
  );
  // A pre-warm job held back for later (prewarm.ts) does not make a client
  // wait for it: this one is queued now, over its claim. Whichever runs
  // second finds the list and stops there.
  if (pendingFresh(pending, now) && !scheduledLater(pending, now)) {
    return problem(202, { status: "queued" });
  }

  if (!env.ARCHIVE_LIST_QUEUE) {
    return problem(503, { error: "archive listing is not configured" });
  }
  if (env.ARCHIVE_LIST_LIMITER) {
    const { success } = await env.ARCHIVE_LIST_LIMITER.limit({ key: client });
    if (!success) return problem(429, { error: "too many lookups" });
  }
  // A request that loses the race to an immediate job reports it queued too.
  // One that loses it to a pre-warm claim held back for later (written
  // between the read above and this claim) takes over from that one too.
  let seen = pending;
  for (let attempt = 0; attempt < 3; attempt++) {
    const outcome = await claimAndQueue(
      env.ARCHIVE_LIST_BUCKET,
      env.ARCHIVE_LIST_QUEUE,
      { sha256, format, url },
      seen,
      now,
    );
    if (outcome !== "taken") break;
    seen = await env.ARCHIVE_LIST_BUCKET.head(pendingKey(sha256, format));
    if (pendingFresh(seen, now) && !scheduledLater(seen, now)) break;
  }
  return problem(202, { status: "queued" });
}

/** Whether `pending` claims a job that is held back until after `now`. */
export function scheduledLater(pending: R2Object | null, now: number): boolean {
  const readyAt = Number(pending?.customMetadata?.ready_at);
  return Number.isFinite(readyAt) && readyAt > now;
}

/**
 * Queues `job`, after claiming it with its pending marker so simultaneous
 * misses queue one job: the marker is written only if there is none, or only
 * over the stale `pending` seen before. "queued", or "taken" when another
 * claimed it first.
 *
 * With `schedule`, the job is held back until `readyAt`, counted once the
 * claim is written, so the time the write took does not shorten the delay;
 * the claim records `ready_at`, which lets an on-demand miss queue the
 * artifact now instead of waiting. If the claim is written at `giveUpAt` or
 * later, the job is not sent and the claim is let go ("late").
 */
export async function claimAndQueue(
  bucket: Pick<R2Bucket, "put">,
  queue: Pick<Queue<ArchiveListJob>, "send">,
  job: ArchiveListJob,
  pending: R2Object | null,
  now: number,
  schedule?: { readyAt: number; giveUpAt: number; clock: () => number },
): Promise<"queued" | "taken" | "late"> {
  const { sha256, format } = job;
  const key = pendingKey(sha256, format);
  // The body is unique: R2's ETag is of the contents, so two claims over the
  // same stale marker with equal bodies would both match it.
  const claim = crypto.randomUUID();
  const customMetadata: Record<string, string> = {
    queued_at: String(now),
    claim,
  };
  if (schedule) customMetadata.ready_at = String(schedule.readyAt);
  const claimed = await bucket.put(key, claim, {
    customMetadata,
    onlyIf: pending ? { etagMatches: pending.etag } : { etagDoesNotMatch: "*" },
  });
  if (!claimed) return "taken";
  const sentAt = schedule?.clock();
  // Let go only of this claim if it is not sent: an on-demand miss may have
  // claimed the artifact over it meanwhile.
  const release = () =>
    bucket
      .put(key, crypto.randomUUID(), {
        customMetadata: { queued_at: "0" },
        onlyIf: { etagMatches: claimed.etag },
      })
      .catch(() => {});
  if (schedule && sentAt! >= schedule.giveUpAt) {
    await release();
    return "late";
  }
  try {
    const delay = schedule
      ? Math.max(0, Math.ceil((schedule.readyAt - sentAt!) / 1000))
      : 0;
    await queue.send(
      { sha256, format, url: job.url, claim },
      delay ? { delaySeconds: delay } : undefined,
    );
  } catch (error) {
    await release();
    throw error;
  }
  return "queued";
}
