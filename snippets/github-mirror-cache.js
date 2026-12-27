// Cloudflare Snippet that answers GitHub-mirror requests from the colo's
// Cache API entries the Worker wrote, so a cache hit does not invoke (and
// bill) the Worker. Anything it cannot answer is passed to the Worker with
// `fetch(request)`. Deployed with `node scripts/deploy-snippet.js`; see
// CLAUDE.md.
//
// The Worker (web/src/lib/github/mirror.ts) imports the key and response
// helpers below, so both sides agree on them by construction.
//
// It also answers 404s the Worker stored for repos it does not serve and
// tags GitHub does not have, which would otherwise reach the Worker on every
// retry.
//
// Snippet limits: 5 ms CPU, 2 MB memory, 32 KB package. Keep this to one
// cache lookup, a few header reads, and a streamed body.

// Bump the version when the stored entry's shape or meaning changes; Cache
// API entries survive deploys.
export const SNIPPET_CACHE_PREFIX =
  "https://mise-versions.jdx.dev/__snippet-cache/v1/";

// Epoch seconds when GitHub last confirmed the repository is public, as of
// the Worker's last access check for this entry (which also applied
// GITHUB_MIRROR_ACCESS).
export const VERIFIED_AT_HEADER = "x-mise-mirror-verified-at";
// Epoch seconds until which that verification may be relied on: the Worker's
// visibility TTL for the repo after the GitHub check, and no more than
// VISIBILITY_TTL_SECONDS after the Worker's access check, so
// GITHUB_MIRROR_ACCESS changes reach snippet hits on the usual schedule.
// The snippet caps it at MAX_VISIBILITY_TTL_SECONDS after VERIFIED_AT_HEADER;
// an entry without it (or with an unparsable one) gets VISIBILITY_TTL_SECONDS,
// as before the header existed. So a repo that turns private stops being
// served as quickly through the snippet as through the Worker.
export const VERIFIED_UNTIL_HEADER = "x-mise-mirror-verified-until";
// Epoch seconds when the cached content stops being fresh (the Worker's edge
// TTL for it). Refreshing the verification never extends this.
export const EXPIRES_AT_HEADER = "x-mise-mirror-expires-at";
// The Cache-Control the Worker means clients to see. The zone's Browser
// Cache TTL rewrites a lower max-age on Cache API hits, so the intended value
// is kept here and put back (see mirror.ts).
export const INTENDED_CACHE_CONTROL_HEADER = "x-mise-cache-control";
// Debug header: who answered, `snippet` or `worker`.
export const SOURCE_HEADER = "x-mise-mirror";
// Marks a 404 the Worker stored for the snippet: a repo the mirror does not
// serve (private or missing) or a release tag GitHub does not have. Serving a
// 404 reveals nothing, so these need no visibility check; VERIFIED_AT_HEADER
// holds when the Worker gave the answer, and the entry is served until
// EXPIRES_AT_HEADER, at most MAX_NOT_FOUND_TTL_SECONDS after that.
export const NOT_FOUND_HEADER = "x-mise-mirror-not-found";
export const MAX_NOT_FOUND_TTL_SECONDS = 60 * 60;
// What an entry was made from, for the Worker: it neither serves nor renews an
// entry whose tag is not the one it would write now (see mirror.ts). The
// snippet does not know what that is, and goes by the times above.
export const ENTRY_TAG_HEADER = "x-mise-mirror-entry-tag";

// Must equal VISIBILITY_TTL_SECONDS and POPULAR_VISIBILITY_TTL_SECONDS in
// web/src/lib/github/visibility.ts (checked by a test): the default window,
// and the longest one the Worker gives any repo.
export const VISIBILITY_TTL_SECONDS = 60 * 60;
export const MAX_VISIBILITY_TTL_SECONDS = 24 * 60 * 60;
// Tolerated clock skew between the Worker that wrote an entry and the snippet.
const MAX_CLOCK_SKEW_SECONDS = 60;

const MIRROR_PREFIX = "/api/github/repos/";
const REPO = "[A-Za-z0-9_.-]+";
const ATTESTATION_PATH = new RegExp(
  `^${REPO}/${REPO}/attestations/[A-Za-z0-9_.-]+:[A-Fa-f0-9]+$`,
);
// Release tags (including `latest`), raw (possibly percent-encoded) as in
// the URL.
const RELEASE_PATH = new RegExp(
  `^${REPO}/${REPO}/releases/[A-Za-z0-9_.:@+%/-]+$`,
);
const RELEASE_LIST_PATH = new RegExp(`^${REPO}/${REPO}/releases$`);
// A repo's packslip list, or the one of a project in a subdirectory, raw
// (possibly percent-encoded) as in the URL.
const PACKSLIP_LIST_PATH = new RegExp(
  `^${REPO}/${REPO}/packslip-list(?:/[A-Za-z0-9_.@+~%/-]+)?$`,
);
// An agent skill at a full commit SHA, in the directory that follows it or the
// repository's root, raw (possibly percent-encoded) as in the URL.
const SKILL_PATH = new RegExp(
  `^${REPO}/${REPO}/skill/[0-9a-f]{40}(?:/[A-Za-z0-9_.@+~%/-]+)?$`,
);
// The only query the Worker's release-list handler honors: `page`, 1-10.
// Anything else (other params, repeats, non-canonical numbers) is not
// cached and goes to the Worker.
const RELEASE_LIST_QUERY = /^(?:\?page=([1-9]|10))?$/;

/**
 * The Cache API key for a mirror URL the snippet may answer, or null.
 * Attestations by digest, releases by tag and skills by commit (effectively
 * immutable), plus
 * `releases/latest`, release-list pages and packslip lists (mutable; the
 * Worker gives those entries a short expiry). The host is dropped so
 * mise-versions.jdx.dev and mise-tools.jdx.dev share entries. Attestation,
 * release, skill and packslip-list handlers ignore the query, so it is dropped; a
 * release list keeps its normalized `page`.
 */
export function snippetCacheKey(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const { pathname } = parsed;
  if (!pathname.startsWith(MIRROR_PREFIX)) return null;
  const rest = pathname.slice(MIRROR_PREFIX.length);
  if (
    ATTESTATION_PATH.test(rest) ||
    RELEASE_PATH.test(rest) ||
    PACKSLIP_LIST_PATH.test(rest) ||
    SKILL_PATH.test(rest)
  ) {
    return SNIPPET_CACHE_PREFIX + rest;
  }
  if (RELEASE_LIST_PATH.test(rest)) {
    const page = RELEASE_LIST_QUERY.exec(parsed.search);
    if (!page) return null;
    return `${SNIPPET_CACHE_PREFIX}${rest}?page=${page[1] ?? "1"}`;
  }
  return null;
}

/**
 * Epoch seconds until which an entry's visibility verification holds, or
 * null without a parsable VERIFIED_AT_HEADER. See VERIFIED_UNTIL_HEADER.
 */
export function verifiedUntil(headers) {
  const verifiedAt = epochSeconds(headers.get(VERIFIED_AT_HEADER));
  if (verifiedAt === null) return null;
  const until = epochSeconds(headers.get(VERIFIED_UNTIL_HEADER));
  return until === null
    ? verifiedAt + VISIBILITY_TTL_SECONDS
    : Math.min(until, verifiedAt + MAX_VISIBILITY_TTL_SECONDS);
}

/**
 * Whether a cached entry may be served at `nowSeconds` without asking the
 * Worker: its content is still fresh and its visibility check still holds
 * (a stored 404 needs none, see NOT_FOUND_HEADER). Missing or unparsable
 * metadata means no.
 */
export function servableEntry(response, nowSeconds) {
  if (!response) return false;
  const notFound =
    response.status === 404 && response.headers.get(NOT_FOUND_HEADER) === "1";
  if (response.status !== 200 && !notFound) return false;
  const expiresAt = epochSeconds(response.headers.get(EXPIRES_AT_HEADER));
  const verifiedAt = epochSeconds(response.headers.get(VERIFIED_AT_HEADER));
  if (expiresAt === null || verifiedAt === null) return false;
  if (!response.headers.get(INTENDED_CACHE_CONTROL_HEADER)) return false;
  if (nowSeconds >= expiresAt) return false;
  if (verifiedAt > nowSeconds + MAX_CLOCK_SKEW_SECONDS) return false;
  return notFound
    ? expiresAt <= verifiedAt + MAX_NOT_FOUND_TTL_SECONDS
    : nowSeconds < verifiedUntil(response.headers);
}

/** The client response for a cached entry, with the internal headers removed. */
export function clientResponse(cached, source) {
  const headers = new Headers(cached.headers);
  const intended = headers.get(INTENDED_CACHE_CONTROL_HEADER);
  if (intended) headers.set("Cache-Control", intended);
  headers.delete(INTENDED_CACHE_CONTROL_HEADER);
  headers.delete(VERIFIED_AT_HEADER);
  headers.delete(VERIFIED_UNTIL_HEADER);
  headers.delete(EXPIRES_AT_HEADER);
  headers.delete(NOT_FOUND_HEADER);
  headers.delete(ENTRY_TAG_HEADER);
  headers.set(SOURCE_HEADER, source);
  return new Response(cached.body, {
    status: cached.status,
    statusText: cached.statusText,
    headers,
  });
}

function epochSeconds(value) {
  if (!value || !/^\d{1,12}$/.test(value)) return null;
  return Number(value);
}

export default {
  async fetch(request) {
    if (request.method !== "GET") return fetch(request);
    const key = snippetCacheKey(request.url);
    if (!key) return fetch(request);
    let cached;
    try {
      cached = await caches.default.match(key);
    } catch {
      return fetch(request);
    }
    if (!servableEntry(cached, Date.now() / 1000)) return fetch(request);
    return clientResponse(cached, "snippet");
  },
};
