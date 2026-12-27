import {
  type GitHubContentsEntry,
  fetchGitHubDirectory,
  normalizeContentsPath,
} from "./contents";
import { GitHubError, githubPoolJson } from "./mirror";

// An agent skill, whole, as one JSON document: a directory holding a SKILL.md
// with skill frontmatter, at a full commit SHA. The mirror serves no single
// file, so it does not stand in for raw.githubusercontent.com: what is asked
// for has to be a skill, small enough to be one, and comes back base64-encoded
// inside JSON, which nothing but a client written for it can use.
//
// File contents are read from raw.githubusercontent.com without a token. An
// uncached bundle therefore costs the token pool at most two requests however
// many files it has, and a file GitHub does not serve publicly is never read.
// Each file is held to the git blob ID its listing gives.

/** Most files one bundle holds. */
export const MAX_SKILL_FILES = 256;
/** Most bytes the files of one bundle hold together. */
export const MAX_SKILL_BYTES = 2 * 1024 * 1024;

// A commit's files never change, and neither does the reason one of its
// directories is not served.
const BUNDLE_TTL_SECONDS = 30 * 24 * 60 * 60;
// "Not found" is kept briefly: a commit that has not been pushed yet can still
// appear.
const NOT_FOUND_TTL_SECONDS = 30 * 60;
export const SKILL_BUNDLE_EDGE_TTL_SECONDS = 365 * 24 * 60 * 60;
// What other shared caches are told: to ask again each time. They cannot know
// how long the repository's being public is taken for granted here.
export const SKILL_BUNDLE_SHARED_TTL_SECONDS = 0;
// Workers hold at most six connections open at once.
const CONCURRENT_DOWNLOADS = 6;
const DOWNLOAD_TIMEOUT_MS = 10_000;
// KV keys are at most 512 bytes; longer ones use a hash of the path.
const MAX_KEY_LENGTH = 480;
// Part of the KV key and of the edge entry's tag: raise it when the bundle's
// shape or the rules for what is served change.
const BUNDLE_VERSION = 1;

export interface SkillBundleFile {
  /** Relative to the skill's directory. */
  path: string;
  /** Base64. */
  content: string;
}

export interface SkillBundle {
  files: SkillBundleFile[];
}

/** Why there is no bundle for a directory. Each is a 404. */
export type SkillBundleRefusal = "not-found" | "not-a-skill" | "too-large";

export type SkillBundleResult =
  | { bundle: SkillBundle }
  | { refused: SkillBundleRefusal };

interface CachedBundle {
  cached_at: number;
  data: SkillBundleResult;
}

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

interface Env {
  DB: D1Database;
  GITHUB_CACHE: KVNamespace;
  /** Bounds how many uncached bundles one client can have built. */
  GITHUB_SKILL_LIMITER?: RateLimiter;
}

/** A client asked for too many uncached bundles. */
export class SkillBundleLimited extends Error {}

interface GitHubTree {
  tree?: {
    path: string;
    mode: string;
    type: string;
    sha: string;
    size?: number;
  }[];
  truncated?: boolean;
}

/** Whether the bundles are served at all (`GITHUB_SKILL_BUNDLES`). */
export function skillBundlesEnabled(value: string | undefined): boolean {
  return value !== "off";
}

/**
 * The commit and directory a request's path names, `{sha}[/{dir}]`, or null.
 * The SHA must be lowercase and the directory without stray slashes, so that
 * one skill has one URL and one cache entry.
 */
export function parseSkillPath(
  value: string,
): { sha: string; dir: string } | null {
  const slash = value.indexOf("/");
  const sha = slash === -1 ? value : value.slice(0, slash);
  if (!/^[0-9a-f]{40}$/.test(sha)) return null;
  if (slash === -1) return { sha, dir: "" };
  const dir = value.slice(slash + 1);
  return dir !== "" && normalizeContentsPath(dir) === dir ? { sha, dir } : null;
}

/**
 * What a cached copy of a bundle depends on besides its commit and directory:
 * the rules it was made by, and the repository, by GitHub's ID. A name can pass
 * to another repository, whose being public says nothing about the files of the
 * one before it.
 */
export function skillBundleTag(repoId: number): string {
  return `v${BUNDLE_VERSION}:${repoId}`;
}

/**
 * The bundle of the skill at `dir` ("" for the root) of commit `sha`. `repoId`
 * is the ID GitHub gave for `owner/repo` when it was found to be public.
 */
export async function getCachedSkillBundle(
  env: Env,
  owner: string,
  repo: string,
  sha: string,
  dir: string,
  { repoId, clientKey }: { repoId: number; clientKey?: string },
): Promise<SkillBundleResult> {
  const cacheKey = await bundleCacheKey(repoId, sha, dir);
  const cached = await env.GITHUB_CACHE.get<CachedBundle>(cacheKey, "json");
  if (cached) return cached.data;

  if (
    env.GITHUB_SKILL_LIMITER &&
    !(await env.GITHUB_SKILL_LIMITER.limit({ key: clientKey ?? "unknown" }))
      .success
  ) {
    throw new SkillBundleLimited();
  }

  const data = await buildSkillBundle(env, repoId, owner, repo, sha, dir);
  const entry: CachedBundle = { cached_at: Date.now(), data };
  try {
    await env.GITHUB_CACHE.put(cacheKey, JSON.stringify(entry), {
      expirationTtl:
        "refused" in data && data.refused === "not-found"
          ? NOT_FOUND_TTL_SECONDS
          : BUNDLE_TTL_SECONDS,
    });
  } catch (error) {
    console.warn(`failed to cache ${cacheKey}:`, error);
  }
  return data;
}

async function buildSkillBundle(
  env: Env,
  repoId: number,
  owner: string,
  repo: string,
  sha: string,
  dir: string,
): Promise<SkillBundleResult> {
  // One level first, so that a directory which is no skill, such as the root
  // of a large repository, is refused before its whole tree is asked for.
  // Listed by the repository's ID: listings kept by name could be those of
  // another repository that had it.
  const repoUrl = `https://api.github.com/repositories/${repoId}`;
  const listing = await fetchGitHubDirectory(env, repoUrl, sha, dir);
  // No directory there, or a 422, which GitHub gives for a path that is a file
  // but also for reasons that pass: neither is kept for long.
  if ("status" in listing) return { refused: "not-found" };
  const { entries } = listing;
  const skillMd = entries.find(
    (entry) => entry.name === "SKILL.md" && entry.type === "file",
  );
  if (!skillMd) return { refused: "not-a-skill" };
  if (!withinLimits(entries.filter((entry) => entry.type === "file"))) {
    return { refused: "too-large" };
  }

  const files = entries.some((entry) => entry.type === "dir")
    ? await listFilesBelow(env, repoUrl, sha, dir)
    : entries
        .filter((entry) => entry.type === "file")
        .map(({ name, size, sha }) => ({ path: name, size, sha }));
  if (files === null || !withinLimits(files)) return { refused: "too-large" };

  // One failure ends the other downloads.
  const failed = new AbortController();
  const read = (file: ListedFile) =>
    readFile(owner, repo, sha, dir, file, failed.signal);
  // Before the rest is downloaded.
  const skillBytes = await read({
    path: "SKILL.md",
    size: skillMd.size,
    sha: skillMd.sha,
  });
  if (!hasSkillFrontmatter(skillBytes)) return { refused: "not-a-skill" };

  const contents = new Map([["SKILL.md", encodeBase64(skillBytes)]]);
  const queue = files.filter((file) => file.path !== "SKILL.md");
  const work = async () => {
    for (let file = queue.pop(); file; file = queue.pop()) {
      contents.set(file.path, encodeBase64(await read(file)));
    }
  };
  try {
    await Promise.all(Array.from({ length: CONCURRENT_DOWNLOADS }, work));
  } catch (error) {
    queue.length = 0;
    failed.abort();
    throw error;
  }
  return {
    bundle: {
      files: files.map(({ path }) => ({ path, content: contents.get(path)! })),
    },
  };
}

type ListedFile = Pick<GitHubContentsEntry, "path" | "size" | "sha">;

function withinLimits(files: { size: number }[]): boolean {
  return (
    files.length <= MAX_SKILL_FILES &&
    files.reduce((total, file) => total + file.size, 0) <= MAX_SKILL_BYTES
  );
}

/**
 * Every regular file below `dir`, by its path in it, or null when there are
 * more than GitHub lists at once. Symlinks and submodules are left out, as mise
 * leaves them out of a skill it fetches itself.
 */
async function listFilesBelow(
  env: Env,
  repoUrl: string,
  sha: string,
  dir: string,
): Promise<ListedFile[] | null> {
  const treeish = dir ? `${sha}:${encodePath(dir)}` : sha;
  const { tree, truncated } = await githubPoolJson<GitHubTree>(
    env,
    `${repoUrl}/git/trees/${treeish}?recursive=1`,
  );
  if (truncated) return null;
  if (!Array.isArray(tree)) {
    throw new GitHubError(
      502,
      "GitHub tree response did not include entries",
      new Headers(),
    );
  }
  return tree
    .filter((entry) => entry.type === "blob" && entry.mode !== "120000")
    .map((entry) => ({
      path: entry.path,
      size: entry.size ?? 0,
      sha: entry.sha,
    }));
}

/**
 * One file's bytes from raw.githubusercontent.com, read without a token and
 * held to the size and blob ID of its listing. Any failure is thrown, so that
 * a bundle is never served or cached with a file missing.
 */
async function readFile(
  owner: string,
  repo: string,
  sha: string,
  dir: string,
  file: ListedFile,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const path = dir ? `${dir}/${file.path}` : file.path;
  const url = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${sha}/${encodePath(path)}`;
  const response = await fetch(url, {
    headers: { "User-Agent": "mise-versions" },
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new GitHubError(
      response.status,
      `GitHub answered ${response.status} for a skill's file`,
      response.headers,
      url,
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== file.size || (await gitBlobId(bytes)) !== file.sha) {
    throw new GitHubError(
      502,
      "GitHub's file is not the one its listing names",
      new Headers(),
      url,
    );
  }
  return bytes;
}

/** The ID git gives a file with these contents. */
async function gitBlobId(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const object = new Uint8Array(header.length + bytes.length);
  object.set(header);
  object.set(bytes, header.length);
  return hex(await crypto.subtle.digest("SHA-1", object));
}

/**
 * Whether a SKILL.md opens with frontmatter that names and describes a skill,
 * which the format requires. This keeps out directories that are no skill; it
 * does not validate one, so it reads lines and brings in no YAML parser. A skill
 * it misreads (a flow mapping, say) is one mise reads from GitHub.
 */
export function hasSkillFrontmatter(bytes: Uint8Array): boolean {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  const lines = text.split(/\r?\n/);
  if (lines[0].trimEnd() !== "---") return false;
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
  if (end === -1) return false;
  const frontmatter = lines.slice(1, end);
  return ["name", "description"].every((key) =>
    frontmatter.some((line) => new RegExp(`^(["']?)${key}\\1\\s*:`).test(line)),
  );
}

function encodeBase64(bytes: Uint8Array): string {
  // In pieces: `fromCharCode` takes its input as arguments, and there is a
  // limit to those.
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  }
  return btoa(parts.join(""));
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function bundleCacheKey(
  repoId: number,
  sha: string,
  dir: string,
): Promise<string> {
  const tag = skillBundleTag(repoId);
  const key = `github:skill:${tag}:${sha}:${dir}`;
  if (new TextEncoder().encode(key).length <= MAX_KEY_LENGTH) return key;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(dir),
  );
  return `github:skill-hash:${tag}:${sha}:${hex(digest)}`;
}
