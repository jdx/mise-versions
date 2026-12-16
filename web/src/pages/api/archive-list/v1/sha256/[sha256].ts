import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleArchiveListRequest } from "../../../../../../../src/archive-list/endpoint";

// GET /api/archive-list/v1/sha256/<hex>?format=<format>&url=<url> (public)
//
// The list of what a release artifact holds, which `mise lock` turns into an
// install's tree digest. See src/archive-list/endpoint.ts.
export const GET: APIRoute = ({ request, params }) => {
  const cache =
    (globalThis.caches as CacheStorage & { default?: Cache }).default ?? null;
  return handleArchiveListRequest(request, params.sha256 ?? "", env, cache);
};
