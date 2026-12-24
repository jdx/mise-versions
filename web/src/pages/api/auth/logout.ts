import type { APIRoute } from "astro";
import { clearAuthCookie, returnToUrl } from "../../../lib/auth";

// GET/POST /api/auth/logout - Clear auth cookie and log out
export const GET: APIRoute = async ({ request }) => {
  const url = new URL(request.url);
  const returnTo = returnToUrl(url.searchParams.get("return_to"), url.origin);

  return new Response(null, {
    status: 302,
    headers: {
      Location: returnTo.href,
      "Set-Cookie": clearAuthCookie(),
    },
  });
};

export const POST: APIRoute = GET;
