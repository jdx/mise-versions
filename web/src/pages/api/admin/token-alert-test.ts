import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { sendTestAlert } from "../../../../../src/token-observability";
import { requireAdminAuth } from "../../../lib/admin";
import { jsonResponse } from "../../../lib/api";

const NO_STORE = { "Cache-Control": "private, no-store" };

// Sends a test mail the way the token pool alerts are sent.
export const POST: APIRoute = async ({ request }) => {
  const auth = await requireAdminAuth(request, env.SESSION_SECRET);
  if (auth instanceof Response) return auth;

  try {
    return jsonResponse(await sendTestAlert(env), 200, NO_STORE);
  } catch (error) {
    console.error("token-alert-test failed:", error);
    const message = error instanceof Error ? error.message : String(error);
    return jsonResponse({ error: message }, 500, NO_STORE);
  }
};
