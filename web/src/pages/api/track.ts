import type { APIRoute } from "astro";
import { drizzle } from "drizzle-orm/d1";
import { setupAnalytics } from "../../../../src/analytics";
import { cleanTrackingField } from "../../../../src/analytics/tracking";
import { hashIP, getClientIP } from "../../lib/hash";
import { env } from "cloudflare:workers";
import { isMiseCiRequest } from "../../lib/mise-client";
import { logCostProbe } from "../../lib/cost-observability";
import { analyticsEventsBinding } from "../../lib/analytics-events";

export const POST: APIRoute = async ({ request }) => {
  return trackDownloadRequest({ request });
};

export async function trackDownloadRequest({
  request,
  tool: pathTool,
}: {
  request: Parameters<APIRoute>[0]["request"];
  tool?: string;
}) {
  const started = Date.now();
  try {
    const body = (await request.json()) as {
      tool?: unknown;
      version?: unknown;
      os?: unknown;
      arch?: unknown;
      full?: unknown;
    } | null;

    const tool = cleanTrackingField(pathTool || body?.tool);
    const version = cleanTrackingField(body?.version);

    if (!tool || !version) {
      return new Response(
        JSON.stringify({ error: "Missing or invalid fields: tool, version" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    // Check if request is from CI environment
    const isCI = isMiseCiRequest(request);

    // Skip database storage for CI requests (excludes from MAU calculations)
    if (isCI) {
      logCostProbe({
        route: "api/track",
        status: 200,
        duration_ms: Date.now() - started,
        cache: "none",
        tracking: "ci_skipped",
        d1_write: "skipped",
      });
      return new Response(
        JSON.stringify({
          success: true,
          deduplicated: false,
          ci: true,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    const clientIP = getClientIP(request);
    const ipHash = await hashIP(clientIP, env.IP_HASH_SECRET);

    const db = drizzle(env.ANALYTICS_DB);
    const analyticsEvents = analyticsEventsBinding();
    const analytics = setupAnalytics(db, {
      analyticsEvents,
    });

    const result = analytics.trackDownload(
      tool,
      version,
      ipHash,
      cleanTrackingField(body?.os),
      cleanTrackingField(body?.arch),
      cleanTrackingField(body?.full),
    );

    logCostProbe({
      route: "api/track",
      status: 200,
      duration_ms: Date.now() - started,
      cache: "none",
      tracking: analyticsEvents ? "queued" : "none",
    });

    return new Response(
      JSON.stringify({
        success: true,
        deduplicated: result.deduplicated,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("Track error:", error);
    return new Response(JSON.stringify({ error: "Failed to track download" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}
