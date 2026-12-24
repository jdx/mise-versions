import type { APIRoute } from "astro";
import { drizzle } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import { jsonResponse } from "../lib/api";

import { env } from "cloudflare:workers";
interface HealthCheck {
  name: string;
  status: "healthy" | "unhealthy";
  latencyMs?: number;
  error?: string;
}

async function checkDatabase(
  name: string,
  dbBinding: D1Database | undefined,
): Promise<HealthCheck> {
  if (!dbBinding) {
    return {
      name,
      status: "unhealthy",
      error: "Database binding not configured",
    };
  }

  const start = Date.now();
  try {
    const db = drizzle(dbBinding);
    // Simple connectivity check - use .all() for SELECT queries
    await db.all(sql`SELECT 1`);
    return {
      name,
      status: "healthy",
      latencyMs: Date.now() - start,
    };
  } catch (error) {
    // This page is public: the cause goes to the log only.
    console.error(`Health check failed for ${name}:`, error);
    return {
      name,
      status: "unhealthy",
      latencyMs: Date.now() - start,
      error: "Query failed",
    };
  }
}

// GET /health - Health check with D1 connectivity verification
export const GET: APIRoute = async ({ locals }) => {
  const checks: HealthCheck[] = [];

  // Check token database (DB)
  const tokenDbCheck = await checkDatabase("token_db", env.DB);
  checks.push(tokenDbCheck);

  // Check analytics database (ANALYTICS_DB)
  const analyticsDbCheck = await checkDatabase(
    "analytics_db",
    env.ANALYTICS_DB,
  );
  checks.push(analyticsDbCheck);

  const allHealthy = checks.every((c) => c.status === "healthy");

  return jsonResponse(
    {
      status: allHealthy ? "healthy" : "unhealthy",
      timestamp: new Date().toISOString(),
      checks,
    },
    allHealthy ? 200 : 503,
  );
};
