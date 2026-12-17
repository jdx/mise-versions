// Archive lists for mise's `verify_installs`: what each entry of a release
// artifact is (path, kind, mode, link target, sha256), read with mise's own
// archive reader (crates/mise-archive-list in jdx/mise). `mise lock` computes
// an install's tree digest from them without downloading the artifact.
//
// The lookup endpoint (`endpoint.ts`) and the queue consumer (`consumer.ts`)
// share these rules. Storage is R2 only, under one prefix of ARCHIVE_LIST_BUCKET:
//
//   archive-lists/v1/lists/sha256/<hex>/<format>.json.gz             the list (gzip JSON)
//   archive-lists/v1/markers/sha256/<hex>/<format>.failed.json       the artifact can't be listed
//   archive-lists/v1/markers/sha256/<hex>/<format>.failed.<url>.json that URL didn't give it
//   archive-lists/v1/markers/sha256/<hex>/<format>.pending           queued, not done
//
// Lists are kept for good. Markers only save work, and an expired one is
// ignored but not deleted: the bucket's lifecycle rule `delete-old-markers`
// deletes everything under `markers/` 30 days after it is written. Losing a
// marker early only repeats a download, so a failure marked for good is
// retried at most once a month.
//
// A list is keyed by what it describes (the artifact's sha256, and the format
// it was read as), never by URL, and is never rewritten. Failures that depend
// on where the artifact came from (a download error, bytes that do not match
// the checksum) are keyed by the URL too, so a request naming the wrong URL
// for a checksum cannot block the right one.

import { AQUA_HOSTS } from "./aqua-hosts.js";

/** The list format mise reads (`mise_archive_list::VERSION`). */
export const ARCHIVE_LIST_VERSION = 1;

/** The format names mise sends (`mise_archive_list::Format::name`). */
export const ARCHIVE_FORMATS: ReadonlySet<string> = new Set([
  "tar",
  "tar.gz",
  "tar.xz",
  "tar.bz2",
  "tar.zst",
  "zip",
  "gz",
  "xz",
  "bz2",
  "zst",
  "raw",
]);

/**
 * The largest artifact the consumer downloads. It is listed as it streams in
 * and never held, so what bounds it is the time a download and its decoding
 * take (see `DOWNLOAD_TIMEOUT_MS` in consumer.ts). Larger ones are unpacked by
 * mise itself.
 */
export const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;

/**
 * The largest zip the consumer downloads. A zip names its entries at its end,
 * so it is held whole in the Wasm module's memory, and Workers have 128 MB.
 * mise's reader refuses a larger one too (`mise_archive_list::MAX_ZIP_BYTES`).
 */
export const MAX_ZIP_BYTES = 64 * 1024 * 1024;

/** The most bytes the consumer downloads of an artifact in `format`. */
export function maxArtifactBytes(format: string): number {
  return format === "zip" ? MAX_ZIP_BYTES : MAX_ARTIFACT_BYTES;
}

/** How long a queued artifact is not queued again. */
export const PENDING_TTL_MS = 60 * 60 * 1000;

/** GitHub's release download host and the hosts it redirects to. */
const GITHUB_HOSTS = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
];

/** The default GitLab and Forgejo download hosts. */
const FORGE_HOSTS = ["code.forgejo.org", "codeberg.org", "gitlab.com"];

/**
 * Hosts a download may be redirected to but that mise never asks about:
 * GitHub sends `github.com/<owner>/<repo>/archive/...` source archives to
 * codeload.
 */
const REDIRECT_ONLY_HOSTS = ["codeload.github.com"];

/**
 * Whether an artifact at `url` may be listed: https, no login or port, on
 * GitHub, on a default GitLab or Forgejo download host, or on a host the aqua
 * registry downloads from. The same rule as `mise_archive_list::allowed_url`,
 * which mise applies before asking; a test compares the two through the Wasm
 * module.
 */
export function allowedUrl(url: string): boolean {
  const host = httpsHost(url);
  if (host === null) return false;
  return (
    GITHUB_HOSTS.includes(host) ||
    FORGE_HOSTS.includes(host) ||
    sortedIncludes(AQUA_HOSTS, host)
  );
}

/**
 * Whether a download of an allowed URL may follow a redirect to `url`: one
 * [`allowedUrl`] accepts, or one on a host GitHub redirects its own
 * downloads to.
 */
export function allowedRedirect(url: string): boolean {
  if (allowedUrl(url)) return true;
  const host = httpsHost(url);
  return host !== null && REDIRECT_ONLY_HOSTS.includes(host);
}

/** The lowercased host of an https `url` with no login or port, or null. */
function httpsHost(url: string): string | null {
  if (!url.startsWith("https://")) return null;
  const rest = url.slice("https://".length);
  const host = rest.split(/[/?#]/, 1)[0] ?? "";
  if (host === "" || host.includes("@") || host.includes(":")) return null;
  return asciiLower(host);
}

/** Lowercases ASCII letters only, as Rust's `to_ascii_lowercase`. */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Binary search over a list sorted by code unit, as Rust sorts `String`s. */
function sortedIncludes(sorted: readonly string[], value: string): boolean {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const item = sorted[mid]!;
    if (item === value) return true;
    if (item < value) low = mid + 1;
    else high = mid;
  }
  return false;
}

/** A sha256 in hex, lowercased, or null if `value` is not one. */
export function normalizeSha256(value: string): string | null {
  return /^[0-9a-fA-F]{64}$/.test(value) ? value.toLowerCase() : null;
}

/** What a client asked to have listed. */
export interface ArchiveListJob {
  sha256: string;
  format: string;
  url: string;
  /**
   * The id of the pending marker's claim that queued it, so the consumer
   * lets go of that claim only, never a newer one. Missing on jobs queued
   * before claims carried one.
   */
  claim?: string;
}

/** The job in `value`, checked, or null if it is not a valid one. */
export function parseJob(value: unknown): ArchiveListJob | null {
  if (typeof value !== "object" || value === null) return null;
  const { sha256, format, url, claim } = value as Record<string, unknown>;
  if (typeof sha256 !== "string" || typeof format !== "string") return null;
  if (typeof url !== "string") return null;
  const sha = normalizeSha256(sha256);
  if (!sha || !ARCHIVE_FORMATS.has(format) || !allowedUrl(url)) return null;
  const job: ArchiveListJob = { sha256: sha, format, url };
  if (typeof claim === "string" && /^[A-Za-z0-9-]{1,64}$/.test(claim)) {
    job.claim = claim;
  }
  return job;
}

/** Whether `pending` (an artifact's pending marker) was queued lately. */
export function pendingFresh(pending: R2Object | null, now: number): boolean {
  const queuedAt = Number(pending?.customMetadata?.queued_at);
  return pending !== null && now - queuedAt < PENDING_TTL_MS;
}

/**
 * Lets go of the pending marker of `sha256` and `format` if it still holds
 * `claim` (any marker, for a job without one): rewritten as long expired,
 * conditionally, since R2 cannot delete conditionally. A newer claim, by an
 * on-demand miss that queued the artifact over a held-back pre-warm job, is
 * left alone.
 */
export async function releaseClaim(
  bucket: Pick<R2Bucket, "head" | "put" | "delete">,
  sha256: string,
  format: string,
  claim: string | undefined,
): Promise<void> {
  const key = pendingKey(sha256, format);
  if (claim === undefined) {
    await bucket.delete(key);
    return;
  }
  const marker = await bucket.head(key);
  if (!marker || marker.customMetadata?.claim !== claim) return;
  await bucket.put(key, crypto.randomUUID(), {
    customMetadata: { queued_at: "0" },
    onlyIf: { etagMatches: marker.etag },
  });
}

/** Where lists are kept, for good. */
export const LISTS_PREFIX = `archive-lists/v${ARCHIVE_LIST_VERSION}/lists/`;

/** Where pending and failure markers are kept, for a lifecycle rule. */
export const MARKERS_PREFIX = `archive-lists/v${ARCHIVE_LIST_VERSION}/markers/`;

function marker(sha256: string, format: string): string {
  return `${MARKERS_PREFIX}sha256/${sha256}/${format}`;
}

export function listKey(sha256: string, format: string): string {
  return `${LISTS_PREFIX}sha256/${sha256}/${format}.json.gz`;
}

export function pendingKey(sha256: string, format: string): string {
  return `${marker(sha256, format)}.pending`;
}

/** The marker for an artifact that cannot be listed, wherever it came from. */
export function artifactFailureKey(sha256: string, format: string): string {
  return `${marker(sha256, format)}.failed.json`;
}

/** The marker for a URL that did not give the artifact. */
export async function urlFailureKey(
  sha256: string,
  format: string,
  url: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(url),
  );
  const hex = [...new Uint8Array(digest).slice(0, 8)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${marker(sha256, format)}.failed.${hex}.json`;
}

/**
 * Why an artifact has no list. The first five are the reader's
 * (`mise_archive_list::Error::kind`); the consumer adds the others.
 */
export type FailureKind =
  | "unsupported"
  | "too_large"
  | "invalid"
  | "checksum_mismatch"
  | "unstreamable"
  | "fetch_failed"
  | "error";

/** A failure marker, as stored. */
export interface FailureMarker {
  kind: FailureKind;
  message: string;
  /** When it was written, in ms since the epoch. */
  at: number;
  /** When it stops applying, in ms since the epoch; null for never. */
  expires_at: number | null;
}

/** The marker in `text` if it still applies at `now`, else null. */
export function activeFailure(text: string, now: number): FailureMarker | null {
  try {
    const marker = JSON.parse(text) as FailureMarker;
    if (typeof marker.kind !== "string") return null;
    if (marker.expires_at !== null && marker.expires_at <= now) return null;
    return marker;
  } catch {
    return null;
  }
}
