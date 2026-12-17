// Pre-warming: when the catalog sync (POST /api/admin/versions/sync) sees a
// new GitHub release of a tool, the artifacts mise is likely to lock are
// queued for listing straight away, so the first `mise lock` of that release
// finds their lists instead of a 202 and unpacking them itself.
//
// Only what the endpoint would queue is queued: an allowed URL with no query,
// a format mise sends, and a sha256 from GitHub itself (the asset's `digest`).
// Nothing is guessed: an asset GitHub has no digest for, or whose format mise
// would read differently, is left to on-demand requests.
//
// Pre-warm jobs share the consumer and its 5 slots with on-demand ones, so
// they are bounded and spread out: a sync request queues at most
// PREWARM_MAX_JOBS, PREWARM_MAX_JOBS_PER_RELEASE of them per release, each
// made ready PREWARM_SPACING_SECONDS after the one before. The spacing is
// kept across requests and runs by a schedule in R2, at most
// PREWARM_HORIZON_MS ahead: one pre-warm job becomes ready every 30 seconds
// at most, while an on-demand job is ready at once. An on-demand miss never
// waits for a pre-warm job that is held back: the endpoint queues it now.

import { claimAndQueue } from "./endpoint.js";
import {
  ARCHIVE_FORMATS,
  type ArchiveListJob,
  MARKERS_PREFIX,
  activeFailure,
  allowedUrl,
  artifactFailureKey,
  listKey,
  normalizeSha256,
  pendingFresh,
  pendingKey,
  urlFailureKey,
} from "./shared.js";

/** Versions created longer ago than this are not new releases. */
export const PREWARM_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** Releases one run looks up on GitHub. */
export const PREWARM_MAX_RELEASES = 10;
/** Artifacts one release may queue. */
export const PREWARM_MAX_JOBS_PER_RELEASE = 16;
/** Artifacts one run may queue. */
export const PREWARM_MAX_JOBS = 40;
/**
 * How much longer each job of a run is held back than the one before: 40
 * jobs take 20 minutes to become ready, within the sync's 30-minute cycle.
 */
export const PREWARM_SPACING_SECONDS = 30;

/** A version as the catalog sync receives it. */
export interface SyncedVersion {
  version: string;
  created_at?: string | null;
  release_url?: string | null;
  prerelease?: boolean;
}

/** A GitHub release a new version was published as. */
export interface PrewarmRelease {
  tool: string;
  version: string;
  owner: string;
  repo: string;
  tag: string;
  /** `created_at` of the version, in ms since the epoch. */
  createdAt: number;
}

/** A release asset, as GitHub's API (or the mirror's cache) gives it. */
export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  digest?: string | null;
}

/** The owner, repo and tag of a `github.com/<o>/<r>/releases/tag/<t>` URL. */
export function releaseFromUrl(
  url: string | null | undefined,
): { owner: string; repo: string; tag: string } | null {
  if (!url) return null;
  const match = url.match(
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/tag\/([^?#]+)$/,
  );
  if (!match) return null;
  const [, owner, repo, encoded] = match as unknown as [
    string,
    string,
    string,
    string,
  ];
  if ([owner, repo].some((part) => part === "." || part === "..")) return null;
  let tag: string;
  try {
    tag = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  // The tags the mirror looks up (`validReleaseTag`).
  if (!/^[A-Za-z0-9_.\/:@+-]+$/.test(tag)) return null;
  return { owner, repo, tag };
}

/**
 * The GitHub releases of `tools`' versions created within PREWARM_MAX_AGE_MS
 * of `now`, newest first, leaving out prereleases (`mise lock` rarely pins
 * one). Which of them are new to the catalog is the caller's to check.
 */
export function recentReleases(
  tools: { tool: string; versions: SyncedVersion[] }[],
  now: number,
): PrewarmRelease[] {
  const releases: PrewarmRelease[] = [];
  for (const { tool, versions } of tools) {
    if (!tool || !Array.isArray(versions)) continue;
    for (const v of versions) {
      if (!v?.version || v.prerelease === true || !v.created_at) continue;
      const createdAt = Date.parse(v.created_at);
      if (!Number.isFinite(createdAt)) continue;
      if (createdAt > now || now - createdAt > PREWARM_MAX_AGE_MS) continue;
      const release = releaseFromUrl(v.release_url);
      if (release) {
        releases.push({ tool, version: v.version, ...release, createdAt });
      }
    }
  }
  return releases.sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * The format mise reads an artifact named `name` as
 * (`ExtractionFormat::from_file_name`), if it is one mise asks for lists of
 * and `name` looks like something a tool is installed from. A name mise
 * would read as `raw` counts only with no extension, a version-like one
 * (`tool-1.2.3-linux-amd64`) or `.exe`: checksums, signatures and packages
 * (`.sha256`, `.sig`, `.deb`) would be `raw` to mise too.
 */
export function artifactFormat(name: string): string | null {
  const lower = name.toLowerCase();
  const tarAt = lower.lastIndexOf(".tar.");
  if (tarAt !== -1) {
    const format = MISE_EXTENSIONS[lower.slice(tarAt + 1)];
    if (format !== undefined) return format;
  }
  const dot = lower.lastIndexOf(".");
  const ext = dot > 0 ? lower.slice(dot + 1) : "";
  const format = MISE_EXTENSIONS[ext];
  if (format !== undefined) return format;
  return ext === "" || ext === "exe" || !/^[a-z][a-z0-9]*$/.test(ext)
    ? "raw"
    : null;
}

/**
 * The extensions mise knows (`ExtractionFormat`'s names), each with the
 * format mise asks for lists as, or null for one it does not ask about.
 */
const MISE_EXTENSIONS: Readonly<Record<string, string | null>> = {
  "tar.gz": "tar.gz",
  tgz: "tar.gz",
  gz: "gz",
  "tar.xz": "tar.xz",
  txz: "tar.xz",
  xz: "xz",
  "tar.bz2": "tar.bz2",
  tbz2: "tar.bz2",
  tbz: "tar.bz2",
  bz2: "bz2",
  "tar.zst": "tar.zst",
  tzst: "tar.zst",
  zst: "zst",
  tar: "tar",
  zip: "zip",
  vsix: "zip",
  raw: "raw",
  "7z": null,
  "tar.br": null,
  tbr: null,
  br: null,
  "tar.lz4": null,
  tlz4: null,
  lz4: null,
  "tar.sz": null,
  tsz: null,
  sz: null,
  rar: null,
  msi: null,
};

const OTHER_OSES = new Set([
  "freebsd",
  "netbsd",
  "openbsd",
  "dragonfly",
  "dragonflybsd",
  "android",
  "illumos",
  "solaris",
  "sunos",
  "aix",
  "plan9",
  "ios",
  "js",
  "wasm",
  "wasi",
  "wasip1",
  "wasip2",
]);

const OTHER_ARCHES = new Set([
  "i386",
  "i586",
  "i686",
  "386",
  "x86",
  "x32",
  "32bit",
  "win32",
  "arm",
  "arm32",
  "armhf",
  "armel",
  "s390x",
  "riscv64",
  "sparc",
  "sparc64",
  "sparcv9",
  "ia64",
  "itanium",
  "alpha",
  "hppa",
  "m68k",
  "e2k",
]);

/** Names of things nobody installs a tool from. */
const NOT_INSTALLS = new Set([
  "debug",
  "dbg",
  "symbols",
  "dsym",
  "pdb",
  "src",
  "source",
  "sources",
  "vendor",
  "vendored",
  "sbom",
  "docs",
  "doc",
  "man",
  "manpages",
  "completions",
  "checksums",
]);

/**
 * Whether an artifact named `name` is for a platform `mise lock` records by
 * default, as far as its name tells: Linux, macOS or Windows must be named,
 * and other OSes, the architectures mise does not lock (a denylist: 32-bit,
 * armv5-7, ppc, mips, s390x, riscv, ia64, ...), debug symbols, sources and
 * docs must not. An architecture the denylist lacks is let through; it costs
 * at most one of a release's job slots.
 */
export function forLockedPlatform(name: string): boolean {
  const tokens = name
    .toLowerCase()
    .replace(/x86[_-]64/g, "x64")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const has = (test: (token: string) => boolean) => tokens.some(test);
  const os =
    has((t) => t.startsWith("linux") || t === "musl") ||
    has(
      (t) =>
        t.startsWith("darwin") ||
        t.startsWith("macos") ||
        ["osx", "apple", "mac"].includes(t),
    ) ||
    has(
      (t) =>
        t.startsWith("windows") || ["win", "win64", "msvc", "exe"].includes(t),
    );
  if (!os) return false;
  if (has((t) => OTHER_OSES.has(t) || NOT_INSTALLS.has(t))) return false;
  return !has(
    (t) =>
      OTHER_ARCHES.has(t) ||
      /^armv[5-7]/.test(t) ||
      /^(ppc|powerpc|mips|loong)/.test(t),
  );
}

/**
 * The jobs to queue for a release's `assets`: those with a sha256 digest from
 * GitHub, an allowed URL with no query, a format mise asks about and a
 * platform it locks, at most PREWARM_MAX_JOBS_PER_RELEASE of them, and how
 * many more were eligible past that cap.
 */
export function releaseJobs(assets: readonly ReleaseAsset[]): {
  jobs: ArchiveListJob[];
  overflow: number;
} {
  const jobs: ArchiveListJob[] = [];
  let overflow = 0;
  for (const asset of assets) {
    const job = assetJob(asset);
    if (job === null) continue;
    if (jobs.length < PREWARM_MAX_JOBS_PER_RELEASE) jobs.push(job);
    else overflow++;
  }
  return { jobs, overflow };
}

/** The job for `asset`, or null if it is not one to queue. */
function assetJob(asset: ReleaseAsset): ArchiveListJob | null {
  const digest = asset.digest ?? "";
  if (!digest.startsWith("sha256:")) return null;
  const sha256 = normalizeSha256(digest.slice("sha256:".length));
  const url = asset.browser_download_url;
  if (!sha256 || typeof url !== "string") return null;
  if (!allowedUrl(url) || /[?#]/.test(url)) return null;
  if (!forLockedPlatform(asset.name)) return null;
  const format = artifactFormat(asset.name);
  if (format === null || !ARCHIVE_FORMATS.has(format)) return null;
  return { sha256, format, url };
}

export interface PrewarmEnv {
  ARCHIVE_LIST_BUCKET: Pick<R2Bucket, "get" | "head" | "put" | "delete">;
  ARCHIVE_LIST_QUEUE?: Pick<Queue<ArchiveListJob>, "send">;
}

export interface PrewarmResult {
  /** Releases looked up. */
  releases: number;
  /** Releases that could not be looked up. */
  lookup_failures: number;
  /** Jobs queued. */
  queued: number;
  /** Artifacts already listed, failed or queued. */
  known: number;
  /** Releases or artifacts left out by the caps or the schedule. */
  capped: number;
}

/**
 * When the next pre-warm job may become ready (`next_at`, ms since the
 * epoch), shared by every sync request: a full sync posts many at once.
 * Under `markers/`, so the lifecycle rule deletes it when no run has written
 * it for 30 days, which only means no job is scheduled.
 */
export const PREWARM_SCHEDULE_KEY = `${MARKERS_PREFIX}prewarm-schedule`;
/**
 * How far ahead jobs are scheduled. A run finding the schedule full this far
 * queues nothing; on-demand requests still list those artifacts.
 */
export const PREWARM_HORIZON_MS = 30 * 60 * 1000;

/** How long one release lookup may take before it counts as failed. */
export const PREWARM_LOOKUP_TIMEOUT_MS = 5 * 1000;
/**
 * How long a run may spend looking releases up: no lookup starts after this,
 * so optional pre-warming holds the sync's response for about this long at
 * most.
 */
export const PREWARM_LOOKUP_BUDGET_MS = 15 * 1000;
/** Conditional writes a run tries before leaving the schedule to others. */
const SCHEDULE_ATTEMPTS = 10;

export interface PrewarmOptions {
  /** Overrides PREWARM_LOOKUP_TIMEOUT_MS, for tests. */
  lookupTimeoutMs?: number;
}

/**
 * Queues the artifacts of `releases` (new ones, newest first) for listing.
 * `assetsOf` looks a release up on GitHub; one that throws or takes longer
 * than PREWARM_LOOKUP_TIMEOUT_MS is skipped. `clock` gives the current time:
 * a job's delay is counted from when it is sent, not from when the run
 * started. A queue or R2 error ends the run by throwing.
 */
export async function prewarmReleases(
  env: PrewarmEnv,
  releases: readonly PrewarmRelease[],
  assetsOf: (release: PrewarmRelease) => Promise<readonly ReleaseAsset[]>,
  clock: () => number,
  options: PrewarmOptions = {},
): Promise<PrewarmResult> {
  const result: PrewarmResult = {
    releases: 0,
    lookup_failures: 0,
    queued: 0,
    known: 0,
    capped: 0,
  };
  const queue = env.ARCHIVE_LIST_QUEUE;
  if (!queue) return result;
  const bucket = env.ARCHIVE_LIST_BUCKET;
  const seen = new Set<string>();
  const unique = releases.filter((release) => {
    // Owners and repos are case-insensitive on GitHub; tags are not.
    const key = `${release.owner.toLowerCase()}/${release.repo.toLowerCase()}@${release.tag}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const lookups = unique.slice(0, PREWARM_MAX_RELEASES);
  result.capped += unique.length - lookups.length;

  // What needs queueing, and the pending marker each claim must replace.
  const todo: { job: ArchiveListJob; pending: R2Object | null }[] = [];
  const artifacts = new Set<string>();
  const lookupsEndAt = clock() + PREWARM_LOOKUP_BUDGET_MS;
  for (const [index, release] of lookups.entries()) {
    if (clock() >= lookupsEndAt) {
      result.capped += lookups.length - index;
      break;
    }
    let assets: readonly ReleaseAsset[];
    try {
      assets = await withTimeout(
        assetsOf(release),
        options.lookupTimeoutMs ?? PREWARM_LOOKUP_TIMEOUT_MS,
      );
    } catch (error) {
      result.lookup_failures++;
      console.warn("archive_list_prewarm_lookup_failed", {
        tool: release.tool,
        version: release.version,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    result.releases++;
    const { jobs, overflow } = releaseJobs(assets);
    result.capped += overflow;
    for (const job of jobs) {
      const key = `${job.sha256}/${job.format}`;
      if (artifacts.has(key)) continue;
      artifacts.add(key);
      if (todo.length >= PREWARM_MAX_JOBS) {
        result.capped++;
        continue;
      }
      if (await alreadyKnown(bucket, job, clock())) {
        result.known++;
        continue;
      }
      const pending = await bucket.head(pendingKey(job.sha256, job.format));
      if (pendingFresh(pending, clock())) {
        result.known++;
        continue;
      }
      todo.push({ job, pending });
    }
  }
  if (todo.length === 0) return result;

  const reserved = await reserveSlots(bucket, todo.length, clock);
  const slots = reserved?.take ?? 0;
  result.capped += todo.length - slots;
  for (const [i, { job, pending }] of todo.slice(0, slots).entries()) {
    const readyAt = reserved!.firstAt + i * SPACING_MS;
    // A slot this run fell behind on is given up rather than sent at once,
    // where it would be ready together with the next slot's job: checked
    // before the claim, and again once it is written.
    const giveUpAt = readyAt + SPACING_MS;
    if (clock() >= giveUpAt) {
      result.capped++;
      continue;
    }
    // The delay is counted once the claim is written, from when it is sent.
    const outcome = await claimAndQueue(bucket, queue, job, pending, clock(), {
      readyAt,
      giveUpAt,
      clock,
    });
    if (outcome === "queued") result.queued++;
    else if (outcome === "late") result.capped++;
    else result.known++;
  }
  return result;
}

const SPACING_MS = PREWARM_SPACING_SECONDS * 1000;

/** `promise`, or a rejection once `ms` have passed. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reserves up to `wanted` slots, PREWARM_SPACING_SECONDS apart and within
 * PREWARM_HORIZON_MS of the current time, in the shared schedule: the time
 * of the first one and how many, or null when none is free or other requests
 * kept changing the schedule. Unused reservations only leave gaps.
 */
async function reserveSlots(
  bucket: Pick<R2Bucket, "head" | "put">,
  wanted: number,
  clock: () => number,
): Promise<{ firstAt: number; take: number } | null> {
  for (let attempt = 0; attempt < SCHEDULE_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      // A full sync posts four requests at once: spread their retries out.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 50));
    }
    const now = clock();
    const current = await bucket.head(PREWARM_SCHEDULE_KEY);
    const stored = Number(current?.customMetadata?.next_at);
    const firstAt = Number.isFinite(stored) ? Math.max(now, stored) : now;
    const free = Math.floor((now + PREWARM_HORIZON_MS - firstAt) / SPACING_MS);
    const take = Math.min(wanted, free);
    if (take <= 0) return null;
    // A unique body, so the ETag changes with every write (see claimAndQueue).
    const written = await bucket.put(
      PREWARM_SCHEDULE_KEY,
      crypto.randomUUID(),
      {
        customMetadata: { next_at: String(firstAt + take * SPACING_MS) },
        onlyIf: current
          ? { etagMatches: current.etag }
          : { etagDoesNotMatch: "*" },
      },
    );
    if (written) return { firstAt, take };
  }
  console.warn("archive_list_prewarm_schedule_contended", { wanted });
  return null;
}

/** Whether `job`'s artifact has a list, or a failure that still applies. */
async function alreadyKnown(
  bucket: Pick<R2Bucket, "get" | "head">,
  job: ArchiveListJob,
  now: number,
): Promise<boolean> {
  if (await bucket.head(listKey(job.sha256, job.format))) return true;
  for (const key of [
    artifactFailureKey(job.sha256, job.format),
    await urlFailureKey(job.sha256, job.format, job.url),
  ]) {
    const marker = await bucket.get(key);
    if (marker && activeFailure(await marker.text(), now)) return true;
  }
  return false;
}
