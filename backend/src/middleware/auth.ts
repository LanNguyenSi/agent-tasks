import type { Context, Next } from "hono";
import type { AppVariables } from "../types/hono.js";
import { prisma } from "../lib/prisma.js";
import { createHash } from "node:crypto";
import type { Actor } from "../types/auth.js";
import { extractSessionCookie } from "../services/session.js";
import { resolveSession, type ResolvedSession } from "../services/session-resolve.js";
import { config } from "../config/index.js";
import { setLogContext } from "../lib/logger.js";

/**
 * Set the actor on the Hono context AND stamp it into the active log
 * context so every log line emitted by downstream handlers inherits
 * `actorId` / `actorType`. Doing this here (before `next()`) instead of
 * post-handler in request-context middleware is the only way handler logs
 * — which run during `next()` — get the actor fields.
 */
function setActor(c: Context<{ Variables: AppVariables }>, actor: Actor): void {
  c.set("actor", actor);
  setLogContext({
    actorId: actor.type === "agent" ? actor.tokenId : actor.userId,
    actorType: actor.type,
  });
}

/**
 * Does this `Authorization` header make `authMiddleware` take the Bearer
 * branch? Only the exact, case-sensitive prefix `Bearer ` does (the value
 * after it may be empty). Anything else (`Basic`, `bearer`, an empty header)
 * is ignored by the middleware, which then reads the session cookie. Every
 * place that has to agree with the middleware on this asks here.
 */
export function hasBearerCredential(authorization: string | undefined): authorization is string {
  return authorization?.startsWith("Bearer ") === true;
}

/**
 * Extracts and validates the actor from the request.
 * - Bearer token → AgentActor (API token)
 * - Session cookie → HumanActor (user session)
 */
export async function authMiddleware(c: Context<{ Variables: AppVariables }>, next: Next): Promise<Response | void> {
  const authorization = c.req.header("Authorization");

  // Bearer auth: AgentToken (sha256-hashed) OR session JWT (signed, for
  // server-to-server callers like project-pilot that have no cookie jar).
  // We try AgentToken first — it's the canonical API path and a revoked
  // token must not fall through to be re-interpreted as a session.
  if (hasBearerCredential(authorization)) {
    const rawToken = authorization.slice(7).trim();
    const tokenHash = hashToken(rawToken);

    const token = await prisma.agentToken.findUnique({
      where: { tokenHash },
    });

    if (token) {
      if (token.revokedAt || (token.expiresAt && token.expiresAt < new Date())) {
        return c.json({ error: "unauthorized", message: "Invalid or expired token" }, 401);
      }

      // Update last used
      await prisma.agentToken.update({
        where: { id: token.id },
        data: { lastUsedAt: new Date() },
      });

      const actor: Actor = {
        type: "agent",
        tokenId: token.id,
        teamId: token.teamId,
        scopes: token.scopes,
        userId: token.createdById,
      };
      setActor(c, actor);
      return next();
    }

    // Not an AgentToken: try as a session JWT (signature, expiry and the
    // user's current session epoch; see services/session-resolve.ts).
    const session = await resolveSession(rawToken, config.SESSION_SECRET);
    if (session) {
      const actor: Actor = { type: "human", userId: session.userId };
      setActor(c, actor);
      return next();
    }

    return c.json({ error: "unauthorized", message: "Invalid or expired token" }, 401);
  }

  // Session cookie auth
  const sessionToken = extractSessionCookie(c.req.header("Cookie"));
  if (sessionToken) {
    const session = await resolveSession(sessionToken, config.SESSION_SECRET);
    if (session) {
      const actor: Actor = { type: "human", userId: session.userId };
      setActor(c, actor);
      return next();
    }
  }

  return c.json({ error: "unauthorized", message: "Authentication required" }, 401);
}

/**
 * The live session a request carries, read with the same precedence as
 * `authMiddleware` (a Bearer header wins over the cookie and never falls
 * through to it), or `null` when there is none. An AgentToken is never read
 * as a session, so a Bearer value that matches one yields `null` (revoked or
 * expired ones included). The logout handler uses this to know which epoch
 * to end; it sets no actor and answers nothing.
 */
export async function resolveRequestSession(
  c: Context<{ Variables: AppVariables }>,
): Promise<ResolvedSession | null> {
  const authorization = c.req.header("Authorization");

  if (hasBearerCredential(authorization)) {
    const rawToken = authorization.slice(7).trim();
    const agentToken = await prisma.agentToken.findUnique({
      where: { tokenHash: hashToken(rawToken) },
      select: { id: true },
    });
    if (agentToken) return null;
    return resolveSession(rawToken, config.SESSION_SECRET);
  }

  const sessionToken = extractSessionCookie(c.req.header("Cookie"));
  return sessionToken ? resolveSession(sessionToken, config.SESSION_SECRET) : null;
}

/** Optional auth — sets actor if present but doesn't block */
export async function optionalAuth(c: Context<{ Variables: AppVariables }>, next: Next): Promise<Response | void> {
  try {
    await authMiddleware(c, async () => {});
  } catch {
    // ignore auth errors
  }
  return next();
}

/** Require agent token to have a specific scope */
export function requireScope(scope: string) {
  return async (c: Context, next: Next): Promise<Response | void> => {
    const actor = c.get("actor") as Actor | undefined;
    if (!actor || actor.type !== "agent") {
      return c.json({ error: "forbidden", message: "Agent token required" }, 403);
    }
    if (!actor.scopes.includes(scope)) {
      return c.json({ error: "forbidden", message: `Token missing scope: ${scope}` }, 403);
    }
    return next();
  };
}

export function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}
