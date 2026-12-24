// Auth utilities for cookie-based authentication

export const AUTH_COOKIE_NAME = "mise_auth";
export const OAUTH_STATE_COOKIE_NAME = "mise_oauth_state";

export interface AuthStatusResponse {
  authenticated: boolean;
  username?: string;
  lookups?: number;
  // False when the user is signed in but their token is no longer in the pool.
  sharing?: boolean;
}

// HMAC signing for secure cookies
async function signData(data: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

async function verifySignature(
  data: string,
  signature: string,
  secret: string,
): Promise<boolean> {
  const expectedSignature = await signData(data, secret);
  // Constant-time comparison to prevent timing attacks
  if (signature.length !== expectedSignature.length) return false;
  let result = 0;
  for (let i = 0; i < signature.length; i++) {
    result |= signature.charCodeAt(i) ^ expectedSignature.charCodeAt(i);
  }
  return result === 0;
}

/** How long a sign-in lasts. The signed cookie carries the end time. */
export const SESSION_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Who a session belongs to. */
export interface SessionUser {
  /** GitHub's numeric account id, which never changes or gets reused. */
  id: number;
  /** GitHub login at sign-in. Logins can be renamed and taken over. */
  username: string;
}

// Shorter keys could be guessed offline: anyone who signs in holds a value
// signed with this one.
const MIN_SESSION_SECRET_LENGTH = 32;

function usableSecret(secret: string | undefined): secret is string {
  return !!secret && secret.length >= MIN_SESSION_SECRET_LENGTH;
}

/** The signed-in user, or null without a valid, unexpired session cookie. */
export async function getAuthCookie(
  request: Request,
  secret: string | undefined,
  now = Date.now(),
): Promise<SessionUser | null> {
  if (!usableSecret(secret)) return null;
  const cookies = request.headers.get("Cookie") || "";
  const match = cookies.match(new RegExp(`${AUTH_COOKIE_NAME}=([^;]+)`));
  if (!match) return null;

  try {
    const decoded = decodeURIComponent(match[1]);
    const [data, signature] = decoded.split(".");
    if (!data || !signature) return null;

    const isValid = await verifySignature(data, signature, secret);
    if (!isValid) return null;

    const { id, username, exp } = JSON.parse(atob(data));
    if (!Number.isSafeInteger(id) || typeof username !== "string" || !username)
      return null;
    if (typeof exp !== "number" || exp * 1000 <= now) return null;
    return { id, username };
  } catch {
    return null;
  }
}

export async function setAuthCookie(
  user: SessionUser,
  secret: string | undefined,
  now = Date.now(),
): Promise<string> {
  if (!usableSecret(secret)) {
    throw new Error(
      `SESSION_SECRET must be set to at least ${MIN_SESSION_SECRET_LENGTH} characters`,
    );
  }
  const data = btoa(
    JSON.stringify({
      id: user.id,
      username: user.username,
      exp: Math.floor(now / 1000) + SESSION_TTL_SECONDS,
    }),
  );
  const signature = await signData(data, secret);
  const value = encodeURIComponent(`${data}.${signature}`);
  // httpOnly for security, sameSite=lax for OAuth redirect
  return `${AUTH_COOKIE_NAME}=${value}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; SameSite=Lax; Secure`;
}

export function clearAuthCookie(): string {
  return `${AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
}

export function newOAuthState(): string {
  return crypto.randomUUID();
}

export function setOAuthStateCookie(state: string): string {
  // Short-lived cookie (10 minutes) for CSRF protection during OAuth flow
  return `${OAUTH_STATE_COOKIE_NAME}=${state}; Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure`;
}

export function getOAuthStateCookie(request: Request): string | null {
  const cookies = request.headers.get("Cookie") || "";
  const match = cookies.match(new RegExp(`${OAUTH_STATE_COOKIE_NAME}=([^;]+)`));
  return match ? match[1] : null;
}

export function clearOAuthStateCookie(): string {
  return `${OAUTH_STATE_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
}

/**
 * Where to send the browser after signing in or out: `value` if it is a path
 * on this site, else the home page. Always absolute, so that a path such as
 * `/.//example.com` cannot turn into a link to another host.
 */
export function returnToUrl(value: string | null, origin: string): URL {
  const home = new URL("/", origin);
  if (!value?.startsWith("/")) return home;
  try {
    // Parsed the way browsers do, which catches `//host` and `/\\host`.
    const url = new URL(value, origin);
    return url.origin === home.origin ? url : home;
  } catch {
    return home;
  }
}

// Return URL cookie for preserving page during auth flow
export const RETURN_TO_COOKIE_NAME = "mise_return_to";

export function setReturnToCookie(returnTo: string): string {
  // Short-lived cookie (10 minutes) to remember where to return after auth
  const encoded = encodeURIComponent(returnTo);
  return `${RETURN_TO_COOKIE_NAME}=${encoded}; Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure`;
}

export function getReturnToCookie(request: Request): string | null {
  const cookies = request.headers.get("Cookie") || "";
  const match = cookies.match(new RegExp(`${RETURN_TO_COOKIE_NAME}=([^;]+)`));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function clearReturnToCookie(): string {
  return `${RETURN_TO_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
}
