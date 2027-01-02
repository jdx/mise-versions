// What the archive-list queue consumer (worker.ts) does with each job the
// endpoint queued: download the artifact from an allowed host, list it with
// mise's archive reader as it streams in while checking its sha256, and store
// the list, or a failure marker (see shared.ts).

import {
  type ArchiveListJob,
  type FailureKind,
  type FailureMarker,
  allowedRedirect,
  artifactFailureKey,
  listKey,
  maxArtifactBytes,
  parseJob,
  pendingFresh,
  pendingKey,
  releaseClaim,
  urlFailureKey,
} from "./shared.js";
import { ArchiveReader, ArtifactTooLarge } from "./wasm.js";

export interface ArchiveListConsumerEnv {
  ARCHIVE_LIST_BUCKET: Pick<R2Bucket, "head" | "put" | "delete">;
}

/** Deliveries of one job before a transient failure is recorded. */
export const MAX_ATTEMPTS = 3;
const MAX_REDIRECTS = 5;
/**
 * How long one download may take, redirects and body included: 256 MB at
 * about 1 MB/s. A slower one gives up its consumer slot and is retried. The
 * listing runs between reads, so its time counts too, but the deadline only
 * stops the next read: a call into the reader runs to its end, bounded by
 * the Worker's CPU limit (archive-list/cloudflare.config.ts). A list finished in
 * time is stored even if the deadline passes while storing it.
 */
export const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a URL waits after the reader could not read its artifact as it
 * streamed in, though mise reads it whole: long enough not to fetch it again
 * and again, short enough that a newer reader gets to try.
 */
const UNSTREAMABLE_RETRY_MS = 7 * DAY_MS;
const HOUR_MS = 60 * 60 * 1000;

/** What became of a job: done (stored a list or a marker), or retry later. */
export type JobOutcome = "listed" | "failed" | "retry" | "skipped";

export interface ConsumerDeps {
  fetch: typeof fetch;
  module: WebAssembly.Module;
  now(): number;
  /** Overrides [`DOWNLOAD_TIMEOUT_MS`], for tests. */
  timeoutMs?: number;
}

class FetchFailed extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
  ) {
    super(message);
  }
}

/** Fetches `url`, following at most 5 redirects, each to an allowed URL. */
async function fetchArtifact(
  url: string,
  doFetch: typeof fetch,
  signal: AbortSignal,
): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let response: Response;
    try {
      response = await doFetch(current, { redirect: "manual", signal });
    } catch (error) {
      throw new FetchFailed(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location)
        throw new FetchFailed("redirect without a location", false);
      current = new URL(location, current).toString();
      if (!allowedRedirect(current)) {
        throw new FetchFailed(
          `redirected to a host that is not allowed: ${new URL(current).host}`,
          false,
        );
      }
      continue;
    }
    if (response.ok && response.body) return response;
    await response.body?.cancel();
    throw new FetchFailed(
      `HTTP ${response.status}`,
      response.status === 429 || response.status >= 500,
    );
  }
  throw new FetchFailed(`more than ${MAX_REDIRECTS} redirects`, false);
}

async function writeFailure(
  env: ArchiveListConsumerEnv,
  key: string,
  kind: FailureKind,
  message: string,
  now: number,
  ttlMs: number | null,
): Promise<void> {
  const marker: FailureMarker = {
    kind,
    message,
    at: now,
    expires_at: ttlMs === null ? null : now + ttlMs,
  };
  await env.ARCHIVE_LIST_BUCKET.put(key, JSON.stringify(marker), {
    httpMetadata: { contentType: "application/json" },
  });
}

async function gzip(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([text])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

/**
 * Lists one artifact. `attempt` is its delivery count (1 for the first); a
 * transient download failure on the last attempt is recorded, for an hour.
 */
export async function processJob(
  body: unknown,
  attempt: number,
  env: ArchiveListConsumerEnv,
  deps: ConsumerDeps,
): Promise<JobOutcome> {
  const job: ArchiveListJob | null = parseJob(body);
  if (!job) {
    console.warn("archive_list_bad_job", { body });
    return "skipped";
  }
  const { sha256, format, url, claim } = job;
  // Only this job's claim is let go: an on-demand miss may have queued the
  // artifact again over a held-back pre-warm job's claim.
  const done = async (outcome: JobOutcome) => {
    await releaseClaim(env.ARCHIVE_LIST_BUCKET, sha256, format, claim);
    return outcome;
  };
  if (await env.ARCHIVE_LIST_BUCKET.head(listKey(sha256, format))) {
    return done("skipped");
  }
  // A newer claim that still holds: its job is queued or running, and
  // should list the artifact without this one. Come back later rather than
  // drop this job, since a claim does not promise its job finishes (its
  // producer may have died before sending it); on its last delivery this
  // job does the work itself. It records no failure while a newer claim
  // holds, checked again when it has one to record (a lookup may claim the
  // artifact during the download): lookups of that URL would get it while
  // the newer job may still list the artifact.
  const supersededNow = async () => {
    if (claim === undefined) return false;
    const pending = await env.ARCHIVE_LIST_BUCKET.head(
      pendingKey(sha256, format),
    );
    const holder = pending?.customMetadata?.claim;
    return !!holder && holder !== claim && pendingFresh(pending, deps.now());
  };
  if (attempt < MAX_ATTEMPTS && (await supersededNow())) return "retry";
  const recordFailure: typeof writeFailure = async (...args) => {
    if (await supersededNow()) return;
    await writeFailure(...args);
  };
  const urlKey = await urlFailureKey(sha256, format, url);
  const now = deps.now();

  // One deadline for the whole download: aborting it also ends the body.
  const timeoutMs = deps.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchArtifact(url, deps.fetch, deadline);
  } catch (error) {
    if (!(error instanceof FetchFailed)) throw error;
    if (error.transient && attempt < MAX_ATTEMPTS) return "retry";
    await recordFailure(
      env,
      urlKey,
      "fetch_failed",
      error.message,
      now,
      HOUR_MS,
    );
    return done("failed");
  }

  // Workers' fetch decodes a `Content-Encoding` body, and Content-Length then
  // counts the encoded bytes, not what the reader gets.
  const encoding = response.headers.get("content-encoding");
  const length =
    encoding === null || encoding.trim().toLowerCase() === "identity"
      ? response.headers.get("content-length")
      : null;
  const declared = length === null ? null : Number(length);
  const size =
    declared !== null && Number.isSafeInteger(declared) ? declared : null;
  const max = maxArtifactBytes(format);
  let result;
  try {
    result = await new ArchiveReader(deps.module).list(
      response.body!,
      size,
      max,
      format,
      sha256,
    );
  } catch (error) {
    if (error instanceof ArtifactTooLarge) {
      // Too large as this URL serves it; the checksum was never checked.
      await recordFailure(
        env,
        urlKey,
        "too_large",
        `over ${max} bytes`,
        now,
        null,
      );
      return done("failed");
    }
    if (deadline.aborted) {
      // Too slow from this URL: a download error, tried again later.
      if (attempt < MAX_ATTEMPTS) return "retry";
      await recordFailure(
        env,
        urlKey,
        "fetch_failed",
        `the download took longer than ${timeoutMs / 1000} seconds`,
        now,
        HOUR_MS,
      );
      return done("failed");
    }
    // A broken download, or the reader trapping (a bug in it).
    const message = error instanceof Error ? error.message : String(error);
    if (attempt < MAX_ATTEMPTS) return "retry";
    await recordFailure(env, urlKey, "error", message, now, DAY_MS);
    return done("failed");
  }

  if ("ok" in result) {
    // Written once: a job that overlapped this one may have stored the
    // list since the check above, and a stored list is never replaced.
    // A refused write (`null`) means it is there.
    await env.ARCHIVE_LIST_BUCKET.put(
      listKey(sha256, format),
      await gzip(JSON.stringify(result.ok)),
      {
        // Stored as gzip bytes, not as gzip-encoded JSON, so R2 never
        // decodes it on the way out; the endpoint gunzips it.
        httpMetadata: { contentType: "application/gzip" },
        onlyIf: { etagDoesNotMatch: "*" },
      },
    );
    return done("listed");
  }
  const { kind, message } = result.error;
  if (kind === "checksum_mismatch") {
    // The URL served other bytes. Another URL may still give the artifact.
    await recordFailure(env, urlKey, kind, message, now, DAY_MS);
  } else if (kind === "too_large" && size === null) {
    // Without a length, how much the archive may unpack to is judged by the
    // bytes read so far, which can refuse an archive whose start unpacks to
    // far more than the rest. A URL that sends a length may still list it.
    await recordFailure(env, urlKey, kind, message, now, DAY_MS);
  } else if (kind === "unstreamable") {
    // The reader's limit, not the artifact's (an xz block that chains
    // filters, found too late to read the xz whole): mise still unpacks it,
    // so nothing is said about the artifact itself.
    await recordFailure(env, urlKey, kind, message, now, UNSTREAMABLE_RETRY_MS);
  } else {
    // The checksum matched, so this holds for the artifact itself.
    await recordFailure(
      env,
      artifactFailureKey(sha256, format),
      kind,
      message,
      now,
      null,
    );
  }
  return done("failed");
}
