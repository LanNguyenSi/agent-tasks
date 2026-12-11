import { createGroundingMigrationRouter } from "./routes/grounding-migration.js";
import type { GroundingMigrationService } from "./services/grounding-migration.js";
import { createGroundingGithubRouter } from "./routes/grounding-github.js";
import { createGroundingGithubWebhookRouter } from "./routes/grounding-github-webhooks.js";
import { GroundingGithubWebhookService } from "./services/grounding-github-webhook.js";
import { createGroundingCreationRouter } from "./routes/grounding-creation.js";
import { prisma } from "./lib/prisma.js";
import { createGroundingDirectTaskRouter } from "./routes/grounding-direct-tasks.js";
import { assertGroundingScopeWired, createGroundingTaskCompletionRouter, type GroundingTaskCompletionDependencies } from "./routes/grounding-task-completion.js";
import { createGroundingRemoteTargetGuard, type GroundingRemoteTargetGuard } from "./services/grounding-scope.js";
import { createGroundingRouter } from "./routes/grounding.js";
import type { GroundingAttemptsService } from "./services/grounding-attempts.js";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { requestContextMiddleware } from "./middleware/request-context.js";
import { healthRouter } from "./routes/health.js";
import { authRouter } from "./routes/auth.js";
import { agentTokenRouter } from "./routes/agent-tokens.js";
import { taskRouter } from "./routes/tasks.js";
import { projectRouter } from "./routes/projects.js";
import { workflowRouter } from "./routes/workflows.js";
import { boardRouter } from "./routes/boards.js";
import { auditRouter } from "./routes/audit.js";
import { teamRouter } from "./routes/teams.js";
import { teamInviteAdminRouter, teamInviteRouter } from "./routes/team-invites.js";
import { webhookRouter } from "./routes/webhooks.js";
import { signalRouter } from "./routes/signals.js";
import { githubRouter } from "./routes/github.js";
import { projectInviteAdminRouter, inviteAcceptRouter, sharesAdminRouter } from "./routes/invites.js";
import { mcpRouter, setApp as setMcpApp } from "./routes/mcp.js";
import { docsRouter } from "./routes/docs.js";
import { ssoLoginRouter, ssoAdminRouter } from "./routes/sso.js";
import { authMiddleware, hasBearerCredential } from "./middleware/auth.js";
import { extractSessionCookie } from "./services/session.js";
import { rateLimit } from "./middleware/rate-limit.js";
import { jsonBodyLimit } from "./middleware/json-body-limit.js";
import { appErrorHandler } from "./lib/error-handler.js";
import type { AppVariables } from "./types/hono.js";
import { hasForeignOrigin, parseOriginAllowlist } from "./lib/request-origin.js";

export function createApp(corsOrigins: string, grounding?: GroundingAttemptsService, completion?: GroundingTaskCompletionDependencies, migration?: GroundingMigrationService): Hono<{ Variables: AppVariables }> {
  const configured = grounding !== undefined || completion !== undefined || migration !== undefined;
  const groundingDb = completion?.db ?? prisma;
  // The effect-boundary guard every legacy remote handler (merge, PR create,
  // PR comment) runs on the exact GitHub target it sends. A completion service
  // must come with its guard (startup refuses otherwise); a configuration
  // without one gets a guard with no scope, which refuses every target; the
  // unconfigured application gets none, so its legacy handlers are unchanged.
  if (completion) assertGroundingScopeWired(completion);
  const remoteGuard: GroundingRemoteTargetGuard | null = configured
    ? completion?.remoteGuard ?? createGroundingRemoteTargetGuard({ db: groundingDb, scope: undefined })
    : null;
  const app = new Hono<{ Variables: AppVariables }>();

  // Structured logger w/ AsyncLocalStorage-backed per-request context.
  // Replaces Hono's built-in `logger()` middleware; emits JSON in prod and
  // pretty in dev. Every line within the request scope inherits requestId,
  // method, path — plus actorId/actorType (after auth) and verb (in
  // /api/mcp). See lib/logger.ts and middleware/request-context.ts.
  app.use("*", requestContextMiddleware);
  app.use("*", async (c, next) => {
    c.set("groundingRemoteTargetGuard", remoteGuard);
    await next();
  });

  // App-wide request-body-size ceiling (hardening, 769df3c4). Runs before
  // any router/validator so an oversized body is rejected at the transport
  // level, not after being buffered/parsed. Exempts the multipart
  // attachment-upload route (its own, larger bodyLimit governs further down
  // the stack) and gives the public GitHub webhook route its own, larger
  // ceiling. See middleware/json-body-limit.ts for sizing rationale.
  app.use("*", jsonBodyLimit);

  // Security headers
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("X-XSS-Protection", "1; mode=block");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  });

  app.use(
    "*",
    cors({
      origin: parseOriginAllowlist(corsOrigins),
      credentials: true,
    }),
  );

  // Cross-origin guard for the session cookie. SameSite=Lax does not keep a
  // same-site sibling origin (another subdomain) from sending a form POST
  // that carries the cookie, and a state-changing route that needs no JSON
  // body cannot tell it from the app's own. So a request that is not a safe
  // method, carries a session cookie, carries no Bearer credential and has an
  // Origin header outside `corsOrigins` (`null` and the empty string
  // included) is refused here, before any session, database or handler runs.
  // "Bearer" and "session cookie" mean what authMiddleware means by them
  // (`hasBearerCredential`, `extractSessionCookie`): a request authMiddleware
  // would authenticate by cookie is covered. A request with no Origin header
  // (a non-browser caller) passes. `POST /api/auth/logout` is exempt: it
  // always clears the cookie and applies this same check itself, ending the
  // session only for an allowed or absent Origin. Login and register fall
  // under the rule when they carry a cookie (a login from a foreign origin
  // into a browser that holds a session is a login-CSRF); without a cookie
  // they are untouched.
  app.use("/api/*", async (c, next) => {
    const method = c.req.method;
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
    if (c.req.path === "/api/auth/logout") return next();
    if (hasBearerCredential(c.req.header("Authorization"))) return next();
    if (extractSessionCookie(c.req.header("Cookie")) === null) return next();
    if (hasForeignOrigin(c.req.header("Origin"), corsOrigins)) {
      return c.json({ error: "forbidden", message: "Origin not allowed" }, 403);
    }
    return next();
  });

  // Rate limiting on auth endpoints
  app.use("/api/auth/register", rateLimit({ windowMs: 60_000, max: 5 }));
  app.use("/api/auth/register-from-project-pilot", rateLimit({ windowMs: 60_000, max: 10 }));
  app.use("/api/auth/login", rateLimit({ windowMs: 60_000, max: 10 }));
  app.use("/api/auth/github/*", rateLimit({ windowMs: 60_000, max: 10 }));
  app.use("/api/auth/sso/*", rateLimit({ windowMs: 60_000, max: 20 }));
  app.use("/api/sso/whoami", rateLimit({ windowMs: 60_000, max: 20 }));
  // Per-IP ceiling on MCP so a burst of bad AgentTokens can't DoS the DB
  // lookup in `authMiddleware`. 300/min allows a logical `task_pickup →
  // start → note → finish` sequence (~5 calls) every second per agent —
  // far above legitimate cadence, still enough to dampen a brute-force run.
  app.use("/api/mcp", rateLimit({ windowMs: 60_000, max: 300 }));
  // LLM rewrite helper: each call is a paid
  // Anthropic API request, and the SDK's own defaults (10-minute timeout,
  // 2 retries, timeouts ARE retried) let one client burn up to ~30 minutes
  // of server-side work per request before services/llm-rewrite.ts trims
  // those defaults down. 10/min per (IP, path) is far above one human
  // clicking "Suggest improvement" on one task, and dampens per-task
  // hammering (repeated calls against the same taskId) and its
  // thread-pool exhaustion. Fix-round-2b (review round-2 finding MED-1,
  // corrected overclaim): the key is (IP, path) and `path` here includes
  // the literal :id segment -- so this is a per-(IP, taskId) cap, NOT a
  // ceiling on a caller's total Anthropic spend. A caller with many
  // taskIds (or one that rotates them) is not slowed down by this limit at
  // all; it is not a substitute for an Anthropic-side spend cap. See
  // docs/llm-rewrite-helper.md's Security posture section.
  app.use("/api/tasks/:id/suggest-rewrite", rateLimit({ windowMs: 60_000, max: 10 }));

  // Public
  app.route("/api/health", healthRouter);
  app.route("/api/webhooks", configured ? createGroundingGithubWebhookRouter({ service: new GroundingGithubWebhookService(groundingDb, grounding, completion?.creationPolicy) }) : webhookRouter); // GitHub webhooks — signature-verified, no auth
  app.route("/", docsRouter);

  // Protected
  app.use("/api/auth/me", authMiddleware);
  // /api/auth/logout is deliberately not behind authMiddleware: it always
  // clears the cookie and resolves the caller's session itself (routes/auth.ts),
  // ending it only when the token is a live one and the request's Origin header,
  // if it has one, is in CORS_ORIGINS.
  app.use("/api/auth/delegation", authMiddleware);
  app.use("/api/auth/github/connect", authMiddleware);
  app.use("/api/auth/github/health", authMiddleware);
  // /api/teams/:teamId/sso has its OWN token+scope gate (ssoAdminGuard) and
  // must not go through the session-based authMiddleware — otherwise a valid
  // session alone would establish an actor on the request, weakening the
  // defense-in-depth intent of the scope-gated endpoint.
  app.use("/api/teams/*", async (c, next) => {
    if (/^\/api\/teams\/[^/]+\/sso$/.test(c.req.path)) return next();
    return authMiddleware(c, next);
  });
  app.use("/api/agent-tokens/*", authMiddleware);
  app.use("/api/tasks/*", authMiddleware);
  app.use("/api/agent/signals/*", authMiddleware);
  app.use("/api/agent/signals", authMiddleware);
  app.use("/api/projects/*", authMiddleware);
  // workflowRouter and boardRouter also serve /workflows/:id and /boards/:id
  // (read, update, validate-transition), which are keyed by the workflow or
  // board id and not by a /projects/:id prefix. Their handlers read the
  // actor, so without this mount they threw on the missing actor and
  // answered 500 for every caller. /api/workflow-rules and
  // /api/workflow-templates stay public: static catalogs, no actor read.
  app.use("/api/workflows/*", authMiddleware);
  app.use("/api/boards/*", authMiddleware);
  app.use("/api/invites/*", authMiddleware);
  app.use("/api/team-invites/*", authMiddleware);
  app.use("/api/admin/*", authMiddleware);
  app.use("/api/github/*", authMiddleware);
  // `/api/mcp` is exact-match for POST, and the mcpRouter also has
  // 405 handlers for GET/DELETE. Both need the outer authMiddleware
  // — the POST path to validate the Bearer token before any MCP
  // machinery runs, the 405 handlers to keep an unauthenticated GET
  // from leaking the method info (they still 405, but only after
  // auth, so an unauthed probe gets 401).
  app.use("/api/mcp", authMiddleware);

  // SSO login endpoints — public, under /api/auth/sso/*
  app.route("/api/auth", ssoLoginRouter);
  // SSO admin endpoints — auth-gated by the /api/teams/* middleware above
  app.route("/api", ssoAdminRouter);

  app.route("/api/auth", authRouter);
  app.route("/api", teamRouter);
  app.route("/api", teamInviteAdminRouter);
  app.route("/api/team-invites", teamInviteRouter);
  app.route("/api/agent-tokens", agentTokenRouter);
  app.route("/api", projectRouter);
  app.route("/api", projectInviteAdminRouter);
  app.route("/api/invites", inviteAcceptRouter);
  app.route("/api/admin", sharesAdminRouter);
  app.route("/api", createGroundingMigrationRouter(migration));
  app.route("/api", createGroundingRouter(grounding));
  app.route("/api", createGroundingTaskCompletionRouter(completion, configured));
  app.route("/api", createGroundingDirectTaskRouter(completion));
  app.route("/api", createGroundingCreationRouter(completion?.db ?? prisma, grounding, completion?.creationPolicy));
  app.route("/api", taskRouter);
  app.route("/api", workflowRouter);
  app.route("/api", boardRouter);
  app.route("/api", auditRouter);
  app.route("/api", signalRouter);
  if (configured) app.route("/api/github", createGroundingGithubRouter(completion ?? { db: groundingDb }));
  app.route("/api/github", githubRouter);
  app.route("/api/mcp", mcpRouter);

  // Make the Hono app available to the MCP route's self-dispatch
  // helper. Must happen after every `app.route(...)` call so the
  // inner router sees a fully-wired stack.
  setMcpApp(app);

  // 404
  app.notFound((c) => c.json({ error: "not_found", message: "Route not found" }, 404));

  // Global error handler — see `lib/error-handler.ts`.
  app.onError(appErrorHandler);

  return app;
}
