// Admin authentication utilities

import { getAuthCookie, type SessionUser } from "./auth";
import { errorResponse } from "./api";

// github.com/jdx. The id, not the login: a login can be renamed and then
// registered by someone else.
const ADMIN_GITHUB_ID = 216188;

export async function requireAdminAuth(
  request: Request,
  sessionSecret: string | undefined,
): Promise<Response | SessionUser> {
  const auth = await getAuthCookie(request, sessionSecret);

  if (!auth) {
    return errorResponse("Not authenticated", 401);
  }

  if (!isAdmin(auth)) {
    return errorResponse("Forbidden: Admin access required", 403);
  }

  return auth;
}

export function isAdmin(user: SessionUser | null): boolean {
  return user?.id === ADMIN_GITHUB_ID;
}

// Constant-time string comparison to avoid leaking the secret's prefix
// through response-time side channels. Returns false immediately on length
// mismatch — that's acceptable here because the header format ("Bearer …")
// fixes the length and an attacker already knows it.
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

// Accept either a Bearer API_SECRET (for CLI/external callers) or an admin
// session cookie (for the admin UI). Returns a Response on auth failure.
export async function requireBearerOrAdmin(
  request: Request,
  apiSecret: string,
  sessionSecret: string | undefined,
): Promise<Response | { source: "bearer" | "cookie" }> {
  const authHeader = request.headers.get("Authorization");
  if (apiSecret && authHeader && safeEqual(authHeader, `Bearer ${apiSecret}`)) {
    return { source: "bearer" };
  }

  const adminAuth = await requireAdminAuth(request, sessionSecret);
  if (adminAuth instanceof Response) return adminAuth;
  return { source: "cookie" };
}
