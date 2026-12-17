import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import {
  ARCHIVE_LIST_CACHE,
  handleArchiveListRequest,
} from "../../../../../../../src/archive-list/endpoint";

// GET /api/archive-list/v1/sha256/<hex>?format=<format>&url=<url> (public)
//
// The list of what a release artifact holds, which `mise lock` turns into an
// install's tree digest. See src/archive-list/endpoint.ts.
export const GET: APIRoute = async ({ request, params }) => {
  // A named cache of its own, apart from the zone's default cache.
  const cache = (await globalThis.caches?.open(ARCHIVE_LIST_CACHE)) ?? null;
  return handleArchiveListRequest(request, params.sha256 ?? "", env, cache);
};
