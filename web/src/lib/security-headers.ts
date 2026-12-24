// Security headers for every response the Worker sends (web/src/middleware.ts).
// Static assets get theirs from web/public/_headers.

// Inline scripts are allowed because the pages have them (the theme script,
// Google Analytics, Astro's islands, the admin page's click handlers), so this
// is no defense against injected markup. It limits which hosts scripts and
// requests can use, and stops other sites from framing the pages.
// Cloudflare adds its Web Analytics script (cloudflareinsights.com) at the edge.
// Badge previews always load from mise-versions.jdx.dev, also on mise-tools.jdx.dev.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://www.googletagmanager.com https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https://mise-versions.jdx.dev https://www.googletagmanager.com https://*.google-analytics.com",
  "connect-src 'self' https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com https://cloudflareinsights.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** Adds the headers to `response`, or to a copy if its headers are locked. */
export function withSecurityHeaders(response: Response): Response {
  const headers: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
  };
  if (response.headers.get("Content-Type")?.startsWith("text/html")) {
    headers["Content-Security-Policy"] = CONTENT_SECURITY_POLICY;
    headers["X-Frame-Options"] = "DENY";
    headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
  }
  try {
    for (const [name, value] of Object.entries(headers)) {
      response.headers.set(name, value);
    }
    return response;
  } catch {
    // A response from the Cache API or fetch() has immutable headers.
    const copy = new Response(response.body, response);
    for (const [name, value] of Object.entries(headers)) {
      copy.headers.set(name, value);
    }
    return copy;
  }
}
