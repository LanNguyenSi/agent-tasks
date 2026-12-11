/**
 * SSO (OIDC) routes
 *
 *  GET  /api/auth/sso/discover?email=… — returns login URL for the IdP that
 *                                         owns the email domain, if any.
 *  GET  /api/auth/sso/:teamSlug         — kicks off the OIDC auth code flow.
 *  GET  /api/auth/sso/:teamSlug/callback — handles the IdP callback.
 *
 *  GET  /api/teams/:teamId/sso          — read team's SSO connection (admin)
 *  PUT  /api/teams/:teamId/sso          — create/update (admin)
 *  DELETE /api/teams/:teamId/sso        — remove (admin)
 */

import { Hono, type Context, type Next } from "hono";
import { z } from "zod";
import { zValidate } from "../lib/z-validate.js";
import { prisma } from "../lib/prisma.js";
import { config } from "../config/index.js";
import type { AppVariables } from "../types/hono.js";
import { forbidden, notFound } from "../middleware/error.js";
import { logger } from "../lib/logger.js";
import { hashToken } from "../middleware/auth.js";
import { RegistrationClosedError } from "../services/user.js";
import type { Actor } from "../types/auth.js";
import {
  buildAuthorizeUrl,
  discover,
  exchangeCode,
  generatePkcePair,
  invalidateDiscovery,
  randomToken,
  verifyIdToken,
} from "../services/oidc.js";
import {
  decryptClientSecret,
  deleteSsoConnection,
  findSsoConnectionForEmail,
  getSsoConnectionByTeamId,
  getSsoConnectionByTeamSlug,
  publicSsoConnection,
  upsertSsoConnection,
  upsertUserFromOidc,
} from "../services/sso.js";
import { createSessionToken, buildSessionCookie } from "../services/session.js";
import { logAuditEvent } from "../services/audit.js";
import { httpUrl } from "../lib/url-guard.js";
import { safeAuthRedirect } from "../lib/auth-redirect.js";

// Public login-flow endpoints: mounted under /api/auth.
export const ssoLoginRouter = new Hono<{ Variables: AppVariables }>();
// Admin CRUD endpoints: mounted under /api and gated by /api/teams/* auth.
export const ssoAdminRouter = new Hono<{ Variables: AppVariables }>();

// ── Cookie helpers (scoped to this file to avoid coupling to auth.ts) ────────

const STATE_COOKIE = "sso_state";
const NONCE_COOKIE = "sso_nonce";
const TEAM_COOKIE = "sso_team";
const PKCE_COOKIE = "sso_pkce";
// Post-login landing (an /invite/ or /projects/ path) carried across the IdP round-trip.
const REDIRECT_COOKIE = "sso_redirect";
const COOKIE_TTL = 600; // 10 min — enough for the round-trip, short enough to limit replay.

function buildCookie(name: string, value: string, maxAge: number, secure: boolean): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    "Path=/",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function clearCookie(name: string): string {
  return `${name}=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/`;
}

// A cookie value the browser sent back is input: a truncated escape (the
// `sso_state=%E0` of a request that hit the cookie-size limit) makes
// `decodeURIComponent` throw. Such a value is read as absent, so the callback
// takes the same invalid-state path it takes for a missing cookie (redirect
// with a reason, transient cookies cleared) instead of answering 500.
function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1] ?? "");
  } catch {
    return null;
  }
}

function buildRedirectUri(teamSlug: string): string {
  return `${config.BACKEND_URL.replace(/\/+$/, "")}/api/auth/sso/${encodeURIComponent(teamSlug)}/callback`;
}

// ── Login flow: discovery (public) ───────────────────────────────────────────

ssoLoginRouter.get("/sso/discover", async (c) => {
  const email = c.req.query("email");
  if (!email) {
    return c.json({ connection: null });
  }
  const match = await findSsoConnectionForEmail(email);
  if (!match) {
    return c.json({ connection: null });
  }
  return c.json({
    connection: {
      teamSlug: match.team.slug,
      teamName: match.team.name,
      displayName: match.displayName,
      loginUrl: `/api/auth/sso/${encodeURIComponent(match.team.slug)}`,
    },
  });
});

// ── Login flow: authorize ────────────────────────────────────────────────────

ssoLoginRouter.get("/sso/:teamSlug", async (c) => {
  const teamSlug = c.req.param("teamSlug");
  const result = await getSsoConnectionByTeamSlug(teamSlug);
  if (!result || !result.connection.enabled) {
    return c.json({ error: "not_found", message: "SSO not configured for this team" }, 404);
  }
  const { connection } = result;

  try {
    const { discovery } = await discover(connection.issuer);
    const state = randomToken(16);
    const nonce = randomToken(16);
    const pkce = await generatePkcePair();
    const redirectUri = buildRedirectUri(teamSlug);
    const url = buildAuthorizeUrl({
      discovery,
      clientId: connection.clientId,
      redirectUri,
      state,
      nonce,
      codeChallenge: pkce.challenge,
    });

    const isSecure = config.NODE_ENV === "production";
    c.header("Set-Cookie", buildCookie(STATE_COOKIE, state, COOKIE_TTL, isSecure), { append: true });
    c.header("Set-Cookie", buildCookie(NONCE_COOKIE, nonce, COOKIE_TTL, isSecure), { append: true });
    c.header("Set-Cookie", buildCookie(TEAM_COOKIE, teamSlug, COOKIE_TTL, isSecure), { append: true });
    c.header("Set-Cookie", buildCookie(PKCE_COOKIE, pkce.verifier, COOKIE_TTL, isSecure), { append: true });
    // A rejected value is dropped silently: the login then lands on /home. With
    // no valid target any leftover cookie of an abandoned attempt is cleared.
    const redirectTarget = safeAuthRedirect(c.req.query("redirect"));
    c.header(
      "Set-Cookie",
      redirectTarget
        ? buildCookie(REDIRECT_COOKIE, redirectTarget, COOKIE_TTL, isSecure)
        : clearCookie(REDIRECT_COOKIE),
      { append: true },
    );
    return c.redirect(url);
  } catch (err) {
    logger.error({ component: "sso", phase: "authorize", errMessage: (err as Error).message }, "SSO authorize error");
    return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=sso_unavailable`);
  }
});

// ── Login flow: callback ─────────────────────────────────────────────────────

ssoLoginRouter.get("/sso/:teamSlug/callback", async (c) => {
  const teamSlug = c.req.param("teamSlug");
  const code = c.req.query("code");
  const state = c.req.query("state");
  const idpError = c.req.query("error");
  const cookieHeader = c.req.header("Cookie");

  const storedState = readCookie(cookieHeader, STATE_COOKIE);
  const storedNonce = readCookie(cookieHeader, NONCE_COOKIE);
  const storedTeam = readCookie(cookieHeader, TEAM_COOKIE);
  const storedVerifier = readCookie(cookieHeader, PKCE_COOKIE);
  const storedRedirect = readCookie(cookieHeader, REDIRECT_COOKIE);

  // Always clear the transient cookies, regardless of outcome.
  c.header("Set-Cookie", clearCookie(STATE_COOKIE), { append: true });
  c.header("Set-Cookie", clearCookie(NONCE_COOKIE), { append: true });
  c.header("Set-Cookie", clearCookie(TEAM_COOKIE), { append: true });
  c.header("Set-Cookie", clearCookie(PKCE_COOKIE), { append: true });
  c.header("Set-Cookie", clearCookie(REDIRECT_COOKIE), { append: true });

  if (idpError) {
    // idpError is echoed by the IdP; restrict to a safe charset before
    // forwarding to the frontend error page.
    const safe = idpError.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
    return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=${safe}`);
  }
  if (!code || !state || !storedState || !storedNonce || !storedVerifier) {
    return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=bad_request`);
  }
  if (state !== storedState || storedTeam !== teamSlug) {
    return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=state_mismatch`);
  }

  const result = await getSsoConnectionByTeamSlug(teamSlug);
  if (!result || !result.connection.enabled) {
    return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=sso_not_configured`);
  }
  const { connection } = result;

  try {
    const { discovery, jwks } = await discover(connection.issuer);
    const clientSecret = await decryptClientSecret(connection.clientSecretEnc);

    const tokens = await exchangeCode({
      discovery,
      clientId: connection.clientId,
      clientSecret,
      code,
      redirectUri: buildRedirectUri(teamSlug),
      codeVerifier: storedVerifier,
    });

    const claims = await verifyIdToken({
      idToken: tokens.id_token,
      jwks,
      expectedIssuer: connection.issuer,
      expectedAudience: connection.clientId,
      expectedNonce: storedNonce,
    });

    // Only the id and the issuer the token was verified against are passed:
    // the service re-reads every other setting of the connection under a lock.
    const user = await upsertUserFromOidc({ id: connection.id, issuer: connection.issuer }, claims);

    if (!user) {
      return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=not_provisioned`);
    }
    // The sub is already bound to an identity of another issuer (or of an
    // unknown connection): no session, nothing was written.
    if ("refused" in user) {
      if (user.refused === "email_link_not_member") {
        // A verified, claimed email matched an existing user outside the
        // connection's team: no session, nothing was written. The email and
        // the sub stay out of the audit row and the log line.
        const refusal = { userId: user.userId, teamId: user.teamId, connectionId: user.connectionId };
        logger.warn({ component: "sso", phase: "email_link", ...refusal }, "SSO login refused: email matches a user outside the team");
        void logAuditEvent({
          action: "user.sso_email_link_refused",
          payload: refusal,
        });
        return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=not_provisioned`);
      }
      return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=sso_identity_conflict`);
    }

    // The login service returns a narrowed row, so the epoch the token has to
    // carry is read here (one primary-key read on a login, not a hot path). A
    // user deleted since the upsert gets no session.
    const epochRow = await prisma.user.findUnique({
      where: { id: user.id },
      select: { sessionEpoch: true },
    });
    if (!epochRow) {
      logger.warn({ component: "sso", phase: "session_epoch", userId: user.id }, "SSO login refused: user row is gone");
      return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=sso_failed`);
    }

    const sessionToken = await createSessionToken(user.id, epochRow.sessionEpoch, config.SESSION_SECRET);
    const isSecure = config.NODE_ENV === "production";
    c.header("Set-Cookie", buildSessionCookie(sessionToken, isSecure), { append: true });

    // The cookie is re-validated: it is client-held, so its value is input.
    const landing = safeAuthRedirect(storedRedirect) ?? "/home";
    return c.redirect(`${config.FRONTEND_URL}${landing}`);
  } catch (err) {
    if (err instanceof RegistrationClosedError) {
      // A login that would create a user on a closed instance: a refusal, not
      // a failure. No session; nothing was written. The email and the sub
      // stay out of the log line.
      logger.info({ component: "sso", phase: "provision" }, "SSO sign-in refused: registration is closed");
      return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=registration_closed`);
    }
    // Never include the raw error (may contain token-exchange response body) —
    // log the message alone and fall through to a generic reason.
    logger.error({ component: "sso", phase: "callback", errMessage: (err as Error).message }, "SSO callback error");
    return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=sso_failed`);
  }
});

// ── Admin CRUD on the team's SSO connection ─────────────────────────────────

const upsertSchema = z.object({
  displayName: z.string().min(1).max(100),
  issuer: httpUrl(),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  emailDomains: z.array(z.string().min(1).max(253)).max(20).default([]),
  autoProvision: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

/**
 * SSO admin endpoints are deliberately NOT protected by the normal session
 * middleware. Instead they require a team-scoped AgentToken carrying the
 * `sso:admin` scope, passed as `Authorization: Bearer <token>`. This decouples
 * SSO configuration from normal team administration:
 *
 *  - Session cookies alone cannot configure SSO. Stealing a browser session
 *    of a team ADMIN does not give the attacker IdP-config access.
 *  - The token is issued once (Team settings, API Tokens, at /settings/team)
 *    and handed out-of-band to whoever owns IdP setup.
 *  - Rotation/revocation piggy-backs on existing AgentToken tooling.
 *  - The token's `teamId` MUST match the URL param so a token issued for
 *    team A can never configure team B.
 */
const SSO_ADMIN_SCOPE = "sso:admin";

async function ssoAdminGuard(
  c: Context<{ Variables: AppVariables }>,
  next: Next,
): Promise<Response | void> {
  const authorization = c.req.header("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return c.json(
      { error: "unauthorized", message: "SSO admin endpoints require an AgentToken" },
      401,
    );
  }
  const rawToken = authorization.slice(7).trim();
  if (!rawToken) {
    return c.json({ error: "unauthorized", message: "Empty token" }, 401);
  }
  const token = await prisma.agentToken.findUnique({ where: { tokenHash: hashToken(rawToken) } });
  if (!token || token.revokedAt || (token.expiresAt && token.expiresAt < new Date())) {
    return c.json({ error: "unauthorized", message: "Invalid or expired token" }, 401);
  }
  if (!token.scopes.includes(SSO_ADMIN_SCOPE)) {
    return forbidden(c, `Token missing scope: ${SSO_ADMIN_SCOPE}`);
  }

  // Bind the token to the URL team — a token issued for team A cannot touch
  // team B's SSO config, even if the scope is present.
  const urlTeamId = c.req.param("teamId");
  if (urlTeamId && token.teamId !== urlTeamId) {
    return forbidden(c, "Token does not belong to this team");
  }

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
  c.set("actor", actor);
  return next();
}

ssoAdminRouter.use("/teams/:teamId/sso", ssoAdminGuard);
ssoAdminRouter.use("/sso/whoami", ssoAdminGuard);

// Resolve "which team does this token belong to" — the frontend SSO config
// page calls this first so it doesn't need the admin to type the team UUID
// out of band. Returns the team info + the existing connection (if any).
ssoAdminRouter.get("/sso/whoami", async (c) => {
  const actor = c.get("actor");
  if (!actor || actor.type !== "agent") {
    return c.json({ error: "unauthorized" }, 401);
  }
  const team = await prisma.team.findUnique({ where: { id: actor.teamId } });
  if (!team) return notFound(c);
  const connection = await getSsoConnectionByTeamId(team.id);
  return c.json({
    team: { id: team.id, name: team.name, slug: team.slug },
    connection: connection ? publicSsoConnection(connection) : null,
  });
});

ssoAdminRouter.get("/teams/:teamId/sso", async (c) => {
  const teamId = c.req.param("teamId");
  const team = await prisma.team.findUnique({ where: { id: teamId } });
  if (!team) return notFound(c);

  const connection = await getSsoConnectionByTeamId(teamId);
  return c.json({ connection: connection ? publicSsoConnection(connection) : null });
});

ssoAdminRouter.put("/teams/:teamId/sso", zValidate("json", upsertSchema), async (c) => {
  const teamId = c.req.param("teamId");
  const team = await prisma.team.findUnique({ where: { id: teamId } });
  if (!team) return notFound(c);

  if (!config.SSO_ENCRYPTION_KEY) {
    return c.json(
      {
        error: "not_configured",
        message: "SSO_ENCRYPTION_KEY must be set on the backend before creating SSO connections",
      },
      503,
    );
  }

  const body = c.req.valid("json");

  // Validate that the issuer actually advertises OIDC discovery before saving —
  // this gives admins fast feedback instead of a broken login button.
  try {
    await discover(body.issuer);
  } catch (err) {
    return c.json(
      {
        error: "invalid_issuer",
        message: `OIDC discovery failed: ${(err as Error).message}`,
      },
      400,
    );
  }

  // Invalidate discovery cache for both the prior issuer (if it's changing)
  // and the new one, so a stale metadata document can't be used on the next
  // login attempt.
  const prior = await getSsoConnectionByTeamId(teamId);
  if (prior && prior.issuer !== body.issuer) {
    invalidateDiscovery(prior.issuer);
  }

  const saved = await upsertSsoConnection(teamId, body);
  invalidateDiscovery(body.issuer);
  return c.json({ connection: publicSsoConnection(saved) });
});

ssoAdminRouter.delete("/teams/:teamId/sso", async (c) => {
  const teamId = c.req.param("teamId");
  const team = await prisma.team.findUnique({ where: { id: teamId } });
  if (!team) return notFound(c);

  const prior = await getSsoConnectionByTeamId(teamId);
  await deleteSsoConnection(teamId);
  if (prior) invalidateDiscovery(prior.issuer);
  return c.json({ ok: true });
});
