/**
 * Session management
 *
 * Simple JWT-based sessions.
 * Stores userId and the user's session epoch in a signed JWT cookie.
 *
 * `verifySessionToken` only proves the signature, the expiry and the shape of
 * the claims. Whether the token is still live (the epoch matches the user's
 * current one) is decided against the database by `resolveSession` in
 * session-resolve.ts, which every verify site calls.
 */

export interface SessionPayload {
  userId: string;
  /** The user's `sessionEpoch` at mint time; a later logout moves the user past it. */
  epoch: number;
  iat: number;
  exp: number;
}

const SESSION_DURATION_SECONDS = 60 * 60 * 24 * 7; // 7 days

/** Encode a session payload as a simple base64url signed token (HMAC-SHA256) */
export async function createSessionToken(
  userId: string,
  epoch: number,
  secret: string,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = {
    userId,
    epoch,
    iat: now,
    exp: now + SESSION_DURATION_SECONDS,
  };

  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64url(JSON.stringify(payload));
  const signature = await sign(`${header}.${body}`, secret);

  return `${header}.${body}.${signature}`;
}

/**
 * Verify and decode a session token: signature, expiry and claim shape. A
 * token without an `epoch` claim, or with one that is not a non-negative safe
 * integer, is refused (tokens minted before the claim existed end here).
 */
export async function verifySessionToken(
  token: string,
  secret: string,
): Promise<SessionPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [header, body, signature] = parts as [string, string, string];
  const expectedSig = await sign(`${header}.${body}`, secret);

  if (!timingSafeEqual(signature, expectedSig)) return null;

  try {
    const payload = JSON.parse(Buffer.from(base64urlToBase64(body), "base64").toString("utf8")) as SessionPayload;
    if (typeof payload.userId !== "string" || payload.userId === "") return null;
    if (!Number.isSafeInteger(payload.epoch) || payload.epoch < 0) return null;
    if (typeof payload.exp !== "number" || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Extract session from cookie header */
export function extractSessionCookie(cookieHeader: string | null | undefined): string | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)session=([^;]+)/);
  if (!match) return null;
  // The cookie value is input: a truncated escape (`session=%E0`) makes
  // `decodeURIComponent` throw. The cookie is HttpOnly, so the user cannot
  // clear it by hand; read such a value as absent and let the caller answer
  // as it does for a missing cookie instead of throwing through the routes.
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

/** Build a Set-Cookie header value for the session */
export function buildSessionCookie(token: string, secure: boolean): string {
  const parts = [
    `session=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_DURATION_SECONDS}`,
    "Path=/",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** Build a cookie that clears the session */
export function buildClearSessionCookie(): string {
  return "session=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/";
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function base64url(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

async function sign(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return Buffer.from(sig).toString("base64url");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function base64urlToBase64(value: string): string {
  return value.replace(/-/g, "+").replace(/_/g, "/");
}
