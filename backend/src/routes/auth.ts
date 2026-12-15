import { Hono } from "hono";
import { z } from "zod";
import { zValidate } from "../lib/z-validate.js";
import type { AppVariables } from "../types/hono.js";
import { config, hasGitHubOAuthConfigured, allowedGitHubLogins } from "../config/index.js";
import {
  buildAuthorizationUrl,
  exchangeCodeForToken,
  fetchGitHubUser,
  generateState,
} from "../services/github-oauth.js";
import {
  createSessionToken,
  extractSessionCookie,
  buildSessionCookie,
  buildClearSessionCookie,
} from "../services/session.js";
import { resolveSession } from "../services/session-resolve.js";
import { resolveRequestSession } from "../middleware/auth.js";
import {
  upsertUserFromGitHub,
  getUserById,
  getUserByEmail,
  createLocalUser,
  connectGitHubToExistingUser,
  GitHubAlreadyLinkedError,
  updateUserDelegation,
  isRegistrationOpen,
  RegistrationClosedError,
  GitHubEmailLinkRefusedError,
} from "../services/user.js";
import { fakeVerifyPassword, verifyPassword } from "../services/password.js";
import { getTokenHealth } from "../services/github-health.js";
import { decryptGithubToken } from "../services/github-token-crypto.js";
import { logger } from "../lib/logger.js";
import { safeAuthRedirect } from "../lib/auth-redirect.js";
import { hasForeignOrigin } from "../lib/request-origin.js";
import { logAuditEvent } from "../services/audit.js";
import { prisma } from "../lib/prisma.js";

export const authRouter = new Hono<{ Variables: AppVariables }>();

const oauthConfig = {
  clientId: config.GITHUB_CLIENT_ID,
  clientSecret: config.GITHUB_CLIENT_SECRET,
};

const registerSchema = z.object({
  email: z.email(),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(100).optional(),
});

const loginSchema = z.object({
  email: z.email(),
  password: z.string().min(1),
});

const registerFromProjectPilotSchema = z.object({
  githubAccessToken: z.string().min(1),
  githubLogin: z.string().min(1).optional(),
});

const OAUTH_STATE_COOKIE = "oauth_state";
const OAUTH_INTENT_COOKIE = "oauth_intent";
const OAUTH_CONNECT_USER_COOKIE = "oauth_connect_user";
// Post-login landing (an /invite/ or /projects/ path) carried across the GitHub
// round-trip; only the login intent sets and reads it.
const OAUTH_REDIRECT_COOKIE = "oauth_redirect";
type CookieWriter = {
  header: (name: string, value: string, options?: { append?: boolean }) => void;
};

// A cookie value the browser sent back is input: a truncated escape (the
// `oauth_state=%E0` of a request that hit the cookie-size limit) makes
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

function buildCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}; Path=/`;
}

function clearCookie(name: string): string {
  return `${name}=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/`;
}

function appendOAuthCookies(c: CookieWriter, options: {
  state: string;
  intent: "login" | "connect";
  connectUserId?: string;
  redirectTarget?: string;
}): void {
  c.header("Set-Cookie", buildCookie(OAUTH_STATE_COOKIE, options.state, 600), { append: true });
  c.header("Set-Cookie", buildCookie(OAUTH_INTENT_COOKIE, options.intent, 600), { append: true });
  if (options.connectUserId) {
    c.header("Set-Cookie", buildCookie(OAUTH_CONNECT_USER_COOKIE, options.connectUserId, 600), {
      append: true,
    });
  } else {
    c.header("Set-Cookie", clearCookie(OAUTH_CONNECT_USER_COOKIE), { append: true });
  }
  if (options.redirectTarget) {
    c.header("Set-Cookie", buildCookie(OAUTH_REDIRECT_COOKIE, options.redirectTarget, 600), {
      append: true,
    });
  } else {
    // Also drops a target left behind by an abandoned earlier attempt.
    c.header("Set-Cookie", clearCookie(OAUTH_REDIRECT_COOKIE), { append: true });
  }
}

function clearOAuthCookies(c: CookieWriter): void {
  c.header("Set-Cookie", clearCookie(OAUTH_STATE_COOKIE), { append: true });
  c.header("Set-Cookie", clearCookie(OAUTH_INTENT_COOKIE), { append: true });
  c.header("Set-Cookie", clearCookie(OAUTH_CONNECT_USER_COOKIE), { append: true });
  c.header("Set-Cookie", clearCookie(OAUTH_REDIRECT_COOKIE), { append: true });
}

// Reason codes the GitHub callback hands to the frontend error page
// (`/auth/error?reason=<code>`): `bad_request`, `state_mismatch`,
// `session_mismatch`, `registration_closed`, `github_not_linked`,
// `github_linked_elsewhere` (a connect from the settings with a GitHub account
// another user here already holds), `callback_failed`, or GitHub's own
// sanitised `error` value (for example `access_denied`). The page maps each
// code to a user-facing message (frontend/src/app/auth/error/messages.ts); the
// SSO callback uses the same parameter name (and `registration_closed` too).
//
// Every failed callback ends here: the transient OAuth cookies are cleared
// (as on success) and the browser lands on the error page with a reason.
// `reason` is either a literal code from the list above or the provider's
// `error` value after `sanitizeProviderError`, so it is always [A-Za-z0-9_-].
function redirectToAuthError(
  c: CookieWriter & { redirect: (location: string) => Response },
  reason: string,
): Response {
  clearOAuthCookies(c);
  return c.redirect(`${config.FRONTEND_URL}/auth/error?reason=${reason}`);
}

// A GitHub login whose e-mail belongs to an existing user is never linked to
// it (see GitHubEmailLinkRefusedError). The refusal is recorded with the
// holder's user id and where it came from, never the address; the caller turns
// it into its own answer and issues no session.
function recordGitHubEmailLinkRefusal(
  err: GitHubEmailLinkRefusedError,
  source: "github-callback" | "project-pilot",
): void {
  logger.warn(
    { component: "oauth", phase: "email_link", source },
    "GitHub sign-in refused: its e-mail matches an existing user",
  );
  void logAuditEvent({
    action: "user.github_email_link_refused",
    payload: { userId: err.userId, source },
  });
}

// GitHub echoes `error` (for example `access_denied` when the user declines)
// back on the callback; restrict it to a safe charset before forwarding it.
// An empty result (nothing but unsafe characters) is a generic failure.
function sanitizeProviderError(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
  return safe || "callback_failed";
}

// A connection counts as usable only when the server can still use it: a stored
// token that cannot be read (the encryption key changed, or the value was
// tampered with) is the same as no connection. Two callers share this one
// predicate: the `githubConnected` field of the user response (so the Settings
// and projects pages offer "Connect GitHub" rather than a sync that would
// fail) and the PUT /delegation guard that refuses to enable delegation.
// Pure read, nothing is rewritten and nothing about the value is logged.
function hasUsableGithubConnection(user: {
  githubConnectedAt: Date | null;
  githubAccessToken: string | null;
}): boolean {
  return Boolean(user.githubConnectedAt && decryptGithubToken(user.githubAccessToken) !== null);
}

function buildUserResponse(user: {
  id: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  email: string | null;
  githubConnectedAt: Date | null;
  githubAccessToken: string | null;
  allowAgentPrCreate: boolean;
  allowAgentPrMerge: boolean;
  allowAgentPrComment: boolean;
}) {
  return {
    id: user.id,
    login: user.login,
    name: user.name,
    avatarUrl: user.avatarUrl,
    email: user.email,
    githubConnected: hasUsableGithubConnection(user),
    allowAgentPrCreate: user.allowAgentPrCreate,
    allowAgentPrMerge: user.allowAgentPrMerge,
    allowAgentPrComment: user.allowAgentPrComment,
  };
}

// ── Register / Login ─────────────────────────────────────────────────────────

// Public and read-only: tells the sign-in page whether to offer "Create one".
// It carries nothing but the switch.
authRouter.get("/registration", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({ open: isRegistrationOpen() });
});

function registrationClosedResponse(c: { json: (body: unknown, status: 403) => Response }): Response {
  return c.json(
    { error: "registration_closed", message: "Registration is closed on this instance" },
    403,
  );
}

// On a closed instance the answer comes before body validation, the e-mail
// lookup and the password hashing, so a known and an unknown address (and a
// valid and an invalid body) cannot be told apart by status, body or timing.
authRouter.post("/register", async (c, next) => {
  if (!isRegistrationOpen()) return registrationClosedResponse(c);
  await next();
});

authRouter.post("/register", zValidate("json", registerSchema), async (c) => {
  const body = c.req.valid("json");
  const email = body.email.toLowerCase().trim();

  const existing = await getUserByEmail(email);
  if (existing) {
    return c.json({ error: "conflict", message: "Email already registered" }, 409);
  }

  const user = await createLocalUser({
    email,
    password: body.password,
    name: body.name,
  });

  const sessionToken = await createSessionToken(user.id, user.sessionEpoch, config.SESSION_SECRET);
  const isSecure = config.NODE_ENV === "production";
  c.header("Set-Cookie", buildSessionCookie(sessionToken, isSecure));

  return c.json({ user: buildUserResponse(user) }, 201);
});

authRouter.post("/login", zValidate("json", loginSchema), async (c) => {
  const body = c.req.valid("json");
  const user = await getUserByEmail(body.email.toLowerCase().trim());

  if (!user || !user.passwordHash) {
    // Equalize timing with the real-user path so login response time does not
    // reveal whether an email is registered (user-enumeration oracle).
    await fakeVerifyPassword(body.password);
    return c.json({ error: "unauthorized", message: "Invalid email or password" }, 401);
  }

  const valid = await verifyPassword(body.password, user.passwordHash);
  if (!valid) {
    return c.json({ error: "unauthorized", message: "Invalid email or password" }, 401);
  }

  const sessionToken = await createSessionToken(user.id, user.sessionEpoch, config.SESSION_SECRET);
  const isSecure = config.NODE_ENV === "production";
  c.header("Set-Cookie", buildSessionCookie(sessionToken, isSecure));

  return c.json({ user: buildUserResponse(user) });
});

// ── Initiate OAuth ────────────────────────────────────────────────────────────

authRouter.get("/github", (c) => {
  if (!hasGitHubOAuthConfigured) {
    return c.json({ error: "not_configured", message: "GitHub OAuth is not configured" }, 503);
  }

  const state = generateState();
  const url = buildAuthorizationUrl(oauthConfig, state);

  // A rejected value is dropped silently: the login then lands on /home.
  const redirectTarget = safeAuthRedirect(c.req.query("redirect")) ?? undefined;

  appendOAuthCookies(c, { state, intent: "login", redirectTarget });
  return c.redirect(url);
});

authRouter.get("/github/connect", (c) => {
  if (!hasGitHubOAuthConfigured) {
    return c.json({ error: "not_configured", message: "GitHub OAuth is not configured" }, 503);
  }

  const actor = c.get("actor");
  if (!actor || actor.type !== "human") {
    return c.json({ error: "unauthorized", message: "Authentication required" }, 401);
  }

  const state = generateState();
  const url = buildAuthorizationUrl(oauthConfig, state);

  appendOAuthCookies(c, { state, intent: "connect", connectUserId: actor.userId });
  return c.redirect(url);
});

// ── OAuth Callback ────────────────────────────────────────────────────────────

authRouter.get("/github/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  const providerError = c.req.query("error");
  const cookieHeader = c.req.header("Cookie");

  const storedState = readCookie(cookieHeader, OAUTH_STATE_COOKIE);
  const intent = readCookie(cookieHeader, OAUTH_INTENT_COOKIE);
  const connectUserId = readCookie(cookieHeader, OAUTH_CONNECT_USER_COOKIE);
  const storedRedirect = readCookie(cookieHeader, OAUTH_REDIRECT_COOKIE);

  // The user declined (or GitHub refused) the authorization: GitHub redirects
  // back with `error` and no code.
  if (providerError) {
    return redirectToAuthError(c, sanitizeProviderError(providerError));
  }

  if (!code) {
    return redirectToAuthError(c, "bad_request");
  }

  if (!storedState || storedState !== state) {
    return redirectToAuthError(c, "state_mismatch");
  }

  try {
    const tokenResponse = await exchangeCodeForToken(oauthConfig, code);
    const githubUser = await fetchGitHubUser(tokenResponse.access_token);

    if (intent === "connect") {
      const sessionToken = extractSessionCookie(cookieHeader);
      const session = sessionToken
        ? await resolveSession(sessionToken, config.SESSION_SECRET)
        : null;

      if (!session || !connectUserId || session.userId !== connectUserId) {
        return redirectToAuthError(c, "session_mismatch");
      }

      await connectGitHubToExistingUser(session.userId, githubUser, tokenResponse.access_token);
      clearOAuthCookies(c);
      return c.redirect(`${config.FRONTEND_URL}/settings?github_connected=1`);
    }

    const user = await upsertUserFromGitHub(githubUser, tokenResponse.access_token);

    const sessionToken = await createSessionToken(user.id, user.sessionEpoch, config.SESSION_SECRET);
    const isSecure = config.NODE_ENV === "production";

    c.header("Set-Cookie", buildSessionCookie(sessionToken, isSecure), { append: true });
    clearOAuthCookies(c);

    // The cookie is re-validated: it is client-held, so its value is input.
    const landing = safeAuthRedirect(storedRedirect) ?? "/home";
    return c.redirect(`${config.FRONTEND_URL}${landing}`);
  } catch (err) {
    if (err instanceof GitHubEmailLinkRefusedError) {
      recordGitHubEmailLinkRefusal(err, "github-callback");
      return redirectToAuthError(c, "github_not_linked");
    }
    if (err instanceof GitHubAlreadyLinkedError) {
      // The log names no GitHub login, token, e-mail or user id.
      logger.warn(
        { component: "oauth", phase: "connect" },
        "GitHub connect refused: the account is already connected to another user",
      );
      return redirectToAuthError(c, "github_linked_elsewhere");
    }
    if (err instanceof RegistrationClosedError) {
      // Only a GitHub account with no user here gets this far, and the
      // message says no more than that registration is closed.
      logger.info({ component: "oauth" }, "OAuth sign-in refused: registration is closed");
      return redirectToAuthError(c, "registration_closed");
    }
    logger.error(
      { component: "oauth", err, errMessage: err instanceof Error ? err.message : String(err) },
      "OAuth callback error",
    );
    return redirectToAuthError(c, "callback_failed");
  }
});

// ── Identity-broker registration (e.g. project-pilot) ────────────────────────
//
// A trusted broker (project-pilot) has already performed its own GitHub OAuth
// dance with the user. It calls this endpoint to provision the user locally
// and obtain an agent-tasks session token the broker can cache. The broker's
// word is NOT trusted: we re-verify the access-token against GitHub so
// agent-tasks remains sovereign — a compromised broker cannot impersonate
// arbitrary users.
//
// Response shape `{ apiToken, userId, githubLogin }` is the shared contract
// that sibling modules (project-forge, deploy-panel) must mirror. The
// `apiToken` is a session JWT with a 7-day lifetime (see services/session.ts);
// callers should handle 401 on expiry by re-invoking this endpoint.

authRouter.post(
  "/register-from-project-pilot",
  zValidate("json", registerFromProjectPilotSchema),
  async (c) => {
    const body = c.req.valid("json");

    let githubUser;
    try {
      githubUser = await fetchGitHubUser(body.githubAccessToken);
    } catch (err) {
      // Distinguish token rejection (GitHub said 401) from transient network
      // failures — the latter should not force a user re-auth. We can't
      // always tell from the thrown Error, but status-code-bearing messages
      // do tell us, and anything else we treat as "upstream unavailable".
      const message = (err as Error).message ?? "";
      const isAuthFailure = /\b(401|403|404)\b/.test(message);
      if (isAuthFailure) {
        return c.json(
          { error: "unauthorized", message: "GitHub access-token verification failed" },
          401,
        );
      }
      return c.json(
        {
          error: "upstream_unavailable",
          message: "Could not reach GitHub to verify access-token; retry shortly",
        },
        503,
      );
    }

    if (body.githubLogin && body.githubLogin !== githubUser.login) {
      return c.json(
        {
          error: "unauthorized",
          message: "Claimed githubLogin does not match verified GitHub identity",
        },
        401,
      );
    }

    // Optional allowlist stop-gap: gate broker registration by
    // ALLOWED_GITHUB_LOGINS when set. Empty = back-compat accept-all.
    // Matches the sibling guard in deploy-panel (PR #57) and project-forge.
    if (
      allowedGitHubLogins.length > 0 &&
      !allowedGitHubLogins.includes(githubUser.login)
    ) {
      return c.json(
        {
          error: "forbidden_github_login",
          message: "This GitHub login is not permitted on this agent-tasks instance",
        },
        403,
      );
    }

    // Distinguish first-provision from returning-login so the audit trail
    // preserves the difference. The upsert itself is race-safe (keyed on
    // githubId), but the pre-check may race with another concurrent
    // registration; treat the "existed beforehand" signal as advisory.
    const existed = await prisma.user.findUnique({
      where: { githubId: String(githubUser.id) },
      select: { id: true },
    });

    // On a closed instance a login that has no user yet stops here (the
    // upsert refuses before it inserts); returning users pass.
    let user;
    try {
      user = await upsertUserFromGitHub(githubUser, body.githubAccessToken);
    } catch (err) {
      if (err instanceof RegistrationClosedError) return registrationClosedResponse(c);
      if (err instanceof GitHubEmailLinkRefusedError) {
        recordGitHubEmailLinkRefusal(err, "project-pilot");
        // No account detail in the answer: the broker's user signs in with the
        // method they used before and connects GitHub in the settings.
        return c.json(
          {
            error: "github_not_linked",
            message:
              "This GitHub account is not linked to a user here. Sign in with the method you used before, then connect GitHub in the settings.",
          },
          409,
        );
      }
      throw err;
    }
    const apiToken = await createSessionToken(user.id, user.sessionEpoch, config.SESSION_SECRET);

    void logAuditEvent({
      action: existed ? "user.login" : "user.registered",
      actorId: user.id,
      payload: {
        source: "project-pilot",
        githubLogin: githubUser.login,
        isNewUser: !existed,
      },
    });

    return c.json({
      apiToken,
      userId: user.id,
      githubLogin: githubUser.login,
    });
  },
);

// ── Current User ──────────────────────────────────────────────────────────────

authRouter.get("/me", async (c) => {
  const cookieHeader = c.req.header("Cookie");
  const sessionToken = extractSessionCookie(cookieHeader);

  if (!sessionToken) {
    return c.json({ user: null });
  }

  const session = await resolveSession(sessionToken, config.SESSION_SECRET);
  if (!session) {
    return c.json({ user: null });
  }

  const user = await getUserById(session.userId);
  if (!user) {
    return c.json({ user: null });
  }

  return c.json({ user: buildUserResponse(user) });
});

// ── GitHub token health probe ────────────────────────────────────────────────

/**
 * Returns the health of the current user's GitHub OAuth token. Lazy:
 * re-probes GitHub when the cached state is older than 1h, otherwise
 * returns the cached result. Used by the Settings page to show a
 * "Reconnect GitHub" prompt when the token has been revoked, and by
 * the ops dashboard to surface the count of affected users.
 */
authRouter.get("/github/health", async (c) => {
  const actor = c.get("actor");
  if (!actor || actor.type !== "human") {
    return c.json({ error: "unauthorized", message: "Authentication required" }, 401);
  }
  const health = await getTokenHealth(actor.userId);
  return c.json({
    state: health.state,
    lastCheckedAt: health.lastCheckedAt?.toISOString() ?? null,
  });
});

// ── Agent Delegation Settings ────────────────────────────────────────────────

const delegationSchema = z.object({
  allowAgentPrCreate: z.boolean(),
  allowAgentPrMerge: z.boolean(),
  allowAgentPrComment: z.boolean(),
});

authRouter.put("/delegation", zValidate("json", delegationSchema), async (c) => {
  const actor = c.get("actor");
  if (!actor || actor.type !== "human") {
    return c.json({ error: "unauthorized", message: "Authentication required" }, 401);
  }

  const body = c.req.valid("json");
  // Turning delegation on needs a connection the server can use; turning
  // everything off always works, so a disconnected user can clear old flags
  // through the API.
  if (body.allowAgentPrCreate || body.allowAgentPrMerge || body.allowAgentPrComment) {
    const current = await getUserById(actor.userId);
    if (!current) {
      return c.json({ error: "not_found", message: "User not found" }, 404);
    }
    if (!hasUsableGithubConnection(current)) {
      return c.json(
        {
          error: "github_not_connected",
          message: "Connect your GitHub account in settings before enabling delegation",
        },
        403,
      );
    }
  }
  const user = await updateUserDelegation(actor.userId, body);
  if (!user) {
    return c.json({ error: "not_found", message: "User not found" }, 404);
  }

  return c.json({ user: buildUserResponse(user) });
});

// ── Logout ────────────────────────────────────────────────────────────────────

// Mounted without `authMiddleware` (app.ts): it always answers 200 and clears
// the cookie, whether or not the request carried a usable session. Only a
// session that resolves on the user's current epoch ends anything: the epoch
// moves up by one, which refuses every session token of that user from the
// next request on. A missing, malformed, stale-epoch or agent-token
// credential bumps nothing, so a captured old token cannot end a newer session.
//
// A request that carries an Origin header (present, including `null` and the
// empty string) whose value is not in `CORS_ORIGINS` only clears the cookie:
// it neither resolves the session nor bumps, so a forged same-site form POST
// from a sibling origin cannot end every session of the victim. A request with
// no Origin header behaves as above: browsers send Origin on every POST, while
// non-browser callers (a server that holds a session token) send none.
// Referer is not consulted.
//
// The bump is a compare-and-increment on the epoch the token carried: two
// logouts with the same token move the epoch once, and the second one finds the
// row already past its claim.
authRouter.post("/logout", async (c) => {
  const origin = c.req.header("Origin");
  const foreignOrigin = hasForeignOrigin(origin, config.CORS_ORIGINS);
  const session = foreignOrigin ? null : await resolveRequestSession(c);
  if (session) {
    await prisma.user.updateMany({
      where: { id: session.userId, sessionEpoch: session.epoch },
      data: { sessionEpoch: { increment: 1 } },
    });
  }

  c.header("Set-Cookie", buildClearSessionCookie());
  return c.json({ message: "Logged out" });
});
