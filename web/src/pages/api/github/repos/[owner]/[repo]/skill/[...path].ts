import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { errorResponse } from "../../../../../../../lib/api";
import {
  cacheHeaders,
  deniedGitHubMirrorResponse,
  gitHubMirrorSnippetCacheKey,
  matchGitHubMirrorSnippetCache,
  putGitHubMirrorSnippetCache,
  putGitHubMirrorSnippetNotFound,
  validRepoPart,
} from "../../../../../../../lib/github/mirror";
import {
  SKILL_BUNDLE_EDGE_TTL_SECONDS,
  SKILL_BUNDLE_SHARED_TTL_SECONDS,
  SkillBundleLimited,
  getCachedSkillBundle,
  parseSkillPath,
  skillBundleTag,
  skillBundlesEnabled,
} from "../../../../../../../lib/github/skill-bundle";
import { checkGitHubMirrorAccessVerified } from "../../../../../../../lib/github/visibility";

// How long a refusal is kept for the snippet, which caps it at an hour.
const REFUSED_TTL_MS = 30 * 60 * 1000;

// GET /api/github/repos/{owner}/{repo}/skill/{commit sha}[/{dir}]
// The agent skill in the directory {dir} (without one, the repository's root)
// at a full commit SHA: { files: [{ path, content }] }, the paths relative to
// the directory and the contents base64. See lib/github/skill-bundle.ts for
// what counts as a skill; any other directory, and one over the limits, is a
// 404, and the client reads it from GitHub. No CORS header: web pages have no
// business reading files through this.
export const GET: APIRoute = async ({ params, request, locals }) => {
  const { owner, repo } = params;
  let skill: ReturnType<typeof parseSkillPath>;
  try {
    skill = parseSkillPath(decodeURIComponent(params.path ?? ""));
  } catch {
    skill = null;
  }
  if (!validRepoPart(owner) || !validRepoPart(repo) || skill === null) {
    return errorResponse("Expected skill/{full commit SHA}/{directory}", 400);
  }
  if (!skillBundlesEnabled(env.GITHUB_SKILL_BUNDLES)) {
    return errorResponse("Skill bundles are disabled", 404);
  }

  // Before any cache read: cached answers must not outlive a repo turning
  // private or the mirror being restricted.
  const clientKey = request.headers.get("cf-connecting-ip") ?? undefined;
  const access = await checkGitHubMirrorAccessVerified(env, owner, repo, {
    clientKey,
  });
  const waitUntil = (promise: Promise<unknown>) =>
    locals.cfContext.waitUntil(promise);
  if (access.denied) {
    return deniedGitHubMirrorResponse(request, access, waitUntil);
  }

  const { repoId } = access;
  if (repoId === undefined) {
    // An access answer from before it recorded the ID, for a day at most.
    return errorResponse("No skill bundle: repository ID not known", 404);
  }
  const tag = skillBundleTag(repoId);

  // The commit and directory are both in the URL's path, so it keys the entry.
  // A path the snippet does not take is still answered, from KV.
  const snippetKey = gitHubMirrorSnippetCacheKey(request);
  try {
    const cached =
      snippetKey &&
      (await matchGitHubMirrorSnippetCache(
        snippetKey,
        access.verifiedAt,
        waitUntil,
        access.verifiedUntil,
        tag,
      ));
    if (cached) return cached;

    const result = await getCachedSkillBundle(
      env,
      owner,
      repo,
      skill.sha,
      skill.dir,
      { repoId, clientKey },
    );
    if ("refused" in result) {
      const refusal = errorResponse(`No skill bundle: ${result.refused}`, 404);
      waitUntil(
        putGitHubMirrorSnippetNotFound(
          request,
          refusal,
          Date.now() + REFUSED_TTL_MS,
        ),
      );
      return refusal;
    }
    const options = {
      browserMaxAge: 0,
      edgeMaxAge: SKILL_BUNDLE_EDGE_TTL_SECONDS,
      sharedMaxAge: SKILL_BUNDLE_SHARED_TTL_SECONDS,
      staleWhileRevalidate: 0,
    };
    const response = new Response(JSON.stringify(result.bundle), {
      headers: {
        ...cacheHeaders({
          ...options,
          edgeMaxAge: SKILL_BUNDLE_SHARED_TTL_SECONDS,
        }),
        "Content-Type": "application/json",
        "X-Content-Type-Options": "nosniff",
        "x-mise-mirror": "worker",
      },
    });
    if (snippetKey) {
      waitUntil(
        putGitHubMirrorSnippetCache(
          snippetKey,
          response,
          options,
          access.verifiedAt,
          access.verifiedUntil,
          tag,
        ),
      );
    }
    return response;
  } catch (error) {
    if (error instanceof SkillBundleLimited) {
      return errorResponse("Too many uncached skill bundles", 429);
    }
    console.error(
      `GitHub skill bundle failed for ${owner}/${repo}@${skill.sha}:${skill.dir}:`,
      error,
    );
    return errorResponse("Failed to fetch the skill from GitHub", 502);
  }
};
