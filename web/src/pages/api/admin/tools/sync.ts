import type { APIRoute } from "astro";
import { drizzle } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import { env } from "cloudflare:workers";
import {
  jsonResponse,
  errorResponse,
  requireApiAuth,
} from "../../../../lib/api";
import { runAnalyticsMigrations } from "../../../../../../src/analytics";
import {
  planCatalogRemovals,
  upsertCatalogTools,
  type ToolMetadata,
  type ExistingTool,
} from "../../../../../../src/catalog-sync";

// POST /api/admin/tools/sync - Sync tool metadata from CI
export const POST: APIRoute = async ({ request, locals }) => {
  // Check API auth (Bearer token for CI)
  const authError = requireApiAuth(request, env.API_SECRET);
  if (authError) {
    return authError;
  }

  let body: { tools: (ToolMetadata | null)[] } | null;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON body", 400);
  }

  if (!body || !Array.isArray(body.tools) || body.tools.length === 0) {
    return errorResponse("tools must be a non-empty array", 400);
  }

  const db = drizzle(env.ANALYTICS_DB);

  // Run migrations to ensure schema is up to date
  await runAnalyticsMigrations(db);

  const { upserted, failedTools } = await upsertCatalogTools(
    env.ANALYTICS_DB,
    body.tools,
    new Date().toISOString(),
  );
  let errors = failedTools.length;
  let deleted = 0;

  // An unnamed row could be any existing tool. Keep valid upserts, but
  // only infer deletions from a catalog where every name is known.
  const incomingToolsSet = new Set<string>();
  const complete = body.tools.every((tool) => {
    if (typeof tool?.name !== "string" || !tool.name) return false;
    incomingToolsSet.add(tool.name);
    return true;
  });

  // Fetch existing tools to identify deletions (payload must be complete list)
  let existingTools: ExistingTool[] = [];
  try {
    existingTools = await db.all<ExistingTool>(
      sql`
        SELECT
          name,
          metadata_updated_at,
          EXISTS (SELECT 1 FROM versions WHERE tool_id = tools.id) AS has_versions
        FROM tools
      `,
    );
  } catch (e) {
    console.error("Failed to fetch existing tools:", e);
    // Proceeding without deletion if this fails is safer than deleting everything
  }

  const {
    remove: toolsToDelete,
    catalogSize,
    minExpected,
    safe,
  } = planCatalogRemovals(existingTools, incomingToolsSet);

  // Delete tools in batches
  if (complete && toolsToDelete.length > 0) {
    if (!safe) {
      const msg = `Safety check failed: Incoming payload has ${incomingToolsSet.size} tools but expected at least ${minExpected} (80% of ${catalogSize} existing). Aborting deletion.`;
      console.error(msg);
      return errorResponse(msg, 400);
    }

    console.log(
      `Found ${toolsToDelete.length} tools to delete: ${toolsToDelete.join(", ")}`,
    );

    const BATCH_SIZE = 50;
    // Child tables with FK references to tools(id), plus the other
    // tool-owned rollups and summaries.
    const childTables = [
      "versions",
      "version_updates",
      "daily_tool_stats",
      "daily_tool_backend_stats",
      "daily_tool_version_stats",
      "daily_tool_platform_stats",
      "tool_download_summaries",
      "tool_platform_download_summaries",
      "tool_version_download_summaries",
      "trending_tool_summaries",
    ];
    // The retired raw download tables still hold FK rows until
    // scripts/retire-legacy-downloads-direct.js drops them.
    const legacyTables = await env.ANALYTICS_DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('downloads', 'downloads_daily')",
    ).all<{ name: string }>();
    childTables.push(...legacyTables.results.map((row) => row.name));
    for (let i = 0; i < toolsToDelete.length; i += BATCH_SIZE) {
      const batch = toolsToDelete.slice(i, i + BATCH_SIZE);
      try {
        const placeholders = batch.map(() => "?").join(", ");
        // Delete from child tables first to satisfy FK constraints
        for (const table of childTables) {
          await env.ANALYTICS_DB.prepare(
            `DELETE FROM ${table} WHERE tool_id IN (SELECT id FROM tools WHERE name IN (${placeholders}))`,
          )
            .bind(...batch)
            .run();
        }
        await env.ANALYTICS_DB.prepare(
          `DELETE FROM tools WHERE name IN (${placeholders})`,
        )
          .bind(...batch)
          .run();
        deleted += batch.length;
      } catch (e: any) {
        console.error(`Failed to delete batch of tools: ${e?.message ?? e}`);
        batch.forEach((name) => {
          errors++;
          failedTools.push({ name, error: e?.message ?? String(e) });
        });
      }
    }
  }

  return jsonResponse({
    success: true,
    upserted,
    errors,
    deleted,
    total: body.tools.length,
    failed_tools: failedTools.length > 0 ? failedTools : undefined,
  });
};
