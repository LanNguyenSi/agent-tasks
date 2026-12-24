/**
 * Postcondition of a logout, read the way its consumers read it: through the
 * REAL `createApp()` (real route mounts, real middleware order, real login,
 * real session signing), with the database replaced by a small in-memory user
 * store that applies the epoch compare-and-increment like the database does.
 *
 * A cookie captured from login works on protected routes. After
 * `POST /api/auth/logout` with that cookie, the same captured cookie is refused
 * on a protected route, and so is a Bearer copy of the same token (what a
 * server-to-server caller stores and sends). A session minted after the logout
 * works, and a replay of the old cookie to logout again does not end it.
 * A GitHub sign-in of a known user leaves the epoch where it was, so it
 * neither revives an ended token nor ends a live one.
 *
 * `GET /api/auth/me` is mounted behind `authMiddleware` in app.ts, so through
 * the app a stale cookie gets the middleware's 401; the `{ user: null }` answer
 * is the handler's own, driven here on the router with the same store.
 *
 * The last describe block pins that no route serves the former sign-in path
 * that took a GitHub access token from the request body.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";

interface UserRow {
  id: string;
  login: string;
  email: string | null;
  githubId: string | null;
  passwordHash: string | null;
  sessionEpoch: number;
  [key: string]: unknown;
}

const store = vi.hoisted(() => ({ users: new Map<string, Record<string, unknown>>() }));

function findUser(where: Record<string, unknown>): UserRow | null {
  for (const row of store.users.values()) {
    if (Object.entries(where).every(([key, value]) => row[key] === value)) return row as UserRow;
  }
  return null;
}

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    agentToken: { findUnique: vi.fn().mockResolvedValue(null), update: vi.fn() },
    teamMember: { findMany: vi.fn().mockResolvedValue([]) },
    user: {
      findUnique: vi.fn(async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
        const row = findUser(where);
        if (!row) return null;
        return select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : { ...row };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = store.users.get(where.id)!;
        // `{ increment: n }` adds to the column, as the database does.
        for (const [key, value] of Object.entries(data)) {
          const step = (value as { increment?: number } | null | undefined)?.increment;
          row[key] = step === undefined ? value : (row[key] as number) + step;
        }
        return { ...row };
      }),
      updateMany: vi.fn(
        async ({ where, data }: { where: { id: string; sessionEpoch: number }; data: { sessionEpoch: { increment: number } } }) => {
          const row = store.users.get(where.id);
          if (!row || row.sessionEpoch !== where.sessionEpoch) return { count: 0 };
          row.sessionEpoch = (row.sessionEpoch as number) + data.sessionEpoch.increment;
          return { count: 1 };
        },
      ),
    },
  },
}));

vi.mock("../../src/services/github-oauth.js", () => ({
  buildAuthorizationUrl: vi.fn(),
  exchangeCodeForToken: vi.fn().mockResolvedValue({ access_token: "gho_exchanged" }),
  generateState: vi.fn(),
  fetchGitHubUser: vi.fn().mockResolvedValue({ id: 7, login: "someone", name: null, avatar_url: "", email: null }),
}));
vi.mock("../../src/services/audit.js", () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }));

const PREVIOUS_DATABASE_URL = process.env.DATABASE_URL;
const PREVIOUS_SESSION_SECRET = process.env.SESSION_SECRET;
const SESSION_SECRET = "z".repeat(32);
const PASSWORD = "correct horse battery";

let createApp: (corsOrigins: string) => Hono<{ Variables: AppVariables }>;
let authRouter: Hono<{ Variables: AppVariables }>;
let hashPassword: (password: string) => Promise<string>;

beforeAll(async () => {
  process.env.DATABASE_URL = "postgresql://fake:fake@localhost:5432/fake";
  process.env.SESSION_SECRET = SESSION_SECRET;
  // The logout Origin check reads config.CORS_ORIGINS, the CORS middleware the
  // createApp argument: pin both to the same value so an ambient CORS_ORIGINS
  // cannot split them.
  process.env.CORS_ORIGINS = "http://localhost:3000";
  ({ createApp } = await import("../../src/app.js"));
  ({ authRouter } = await import("../../src/routes/auth.js"));
  ({ hashPassword } = await import("../../src/services/password.js"));
});

afterAll(() => {
  if (PREVIOUS_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = PREVIOUS_DATABASE_URL;
  if (PREVIOUS_SESSION_SECRET === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = PREVIOUS_SESSION_SECRET;
});

beforeEach(async () => {
  store.users.clear();
  store.users.set("user-1", {
    id: "user-1",
    login: "someone",
    name: null,
    avatarUrl: null,
    email: "someone@example.test",
    githubId: null,
    passwordHash: await hashPassword(PASSWORD),
    githubConnectedAt: null,
    githubAccessToken: null,
    allowAgentPrCreate: false,
    allowAgentPrMerge: false,
    allowAgentPrComment: false,
    sessionEpoch: 0,
  });
});

const app = () => createApp("http://localhost:3000");

/** The `session=<value>` pair a browser would send back for this response. */
function capturedCookie(res: Response): { pair: string; token: string } {
  const set = res.headers.getSetCookie().find((v) => v.startsWith("session=") && !v.startsWith("session=;"));
  expect(set).toBeDefined();
  const pair = set!.split(";")[0]!;
  return { pair, token: decodeURIComponent(pair.slice("session=".length)) };
}

async function login(): Promise<{ pair: string; token: string }> {
  const res = await app().request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "someone@example.test", password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return capturedCookie(res);
}

const withCookie = (pair: string) => ({ headers: { Cookie: pair } });
const withBearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });
const logout = (init: RequestInit) => app().request("/api/auth/logout", { method: "POST", ...init });

describe("logout ends the sessions a user captured before it (real createApp)", () => {
  it("a login cookie works on /api/auth/me and on /api/teams, and so does a Bearer copy of its token", async () => {
    const { pair, token } = await login();

    const me = await app().request("/api/auth/me", withCookie(pair));
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { id: string } }).user.id).toBe("user-1");
    expect((await app().request("/api/teams", withCookie(pair))).status).toBe(200);
    expect((await app().request("/api/teams", withBearer(token))).status).toBe(200);
  });

  it("after logout the same captured cookie is refused on a protected route and on /me, and the Bearer copy too", async () => {
    const { pair, token } = await login();

    const res = await logout(withCookie(pair));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(store.users.get("user-1")!.sessionEpoch).toBe(1);

    const teams = await app().request("/api/teams", withCookie(pair));
    expect(teams.status).toBe(401);
    expect(await teams.json()).toMatchObject({ error: "unauthorized" });
    expect((await app().request("/api/auth/me", withCookie(pair))).status).toBe(401);
    // The /me handler itself, without the middleware in front: no user.
    const handler = await authRouter.request("/me", withCookie(pair));
    expect(handler.status).toBe(200);
    expect(await handler.json()).toEqual({ user: null });
    // A server-to-server caller: the same token as a Bearer header.
    expect((await app().request("/api/teams", withBearer(token))).status).toBe(401);
  });

  it("a Bearer session token ending the session refuses the cookie of the same login too (one epoch per user)", async () => {
    const { pair, token } = await login();

    expect((await logout(withBearer(token))).status).toBe(200);

    expect((await app().request("/api/teams", withCookie(pair))).status).toBe(401);
    expect((await app().request("/api/teams", withBearer(token))).status).toBe(401);
  });

  it("a session minted after the logout works, and replaying the old cookie to log out again does not end it", async () => {
    const old = await login();
    await logout(withCookie(old.pair));
    const fresh = await login();
    expect(store.users.get("user-1")!.sessionEpoch).toBe(1);

    const replay = await logout(withCookie(old.pair));
    expect(replay.status).toBe(200);

    expect(store.users.get("user-1")!.sessionEpoch).toBe(1);
    expect((await app().request("/api/teams", withCookie(fresh.pair))).status).toBe(200);
    expect((await app().request("/api/teams", withCookie(old.pair))).status).toBe(401);
  });

  it("a token the user never had a session for (no epoch claim, signed with the secret) is refused on a protected route", async () => {
    const { createHmac } = await import("node:crypto");
    const part = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const head = `${part({ alg: "HS256", typ: "JWT" })}.${part({ userId: "user-1", iat: now, exp: now + 3600 })}`;
    const legacy = `${head}.${createHmac("sha256", SESSION_SECRET).update(head).digest("base64url")}`;

    expect((await app().request("/api/teams", withBearer(legacy))).status).toBe(401);
    expect((await app().request("/api/teams", withCookie(`session=${encodeURIComponent(legacy)}`))).status).toBe(401);
  });

  it("a stored Bearer copy of a login token carries the user's epoch and ends with a later browser logout", async () => {
    store.users.get("user-1")!.sessionEpoch = 2;
    const stored = (await login()).token;
    expect((await app().request("/api/teams", withBearer(stored))).status).toBe(200);

    // The same user logs out in the browser (any session token on the current epoch).
    const { createSessionToken } = await import("../../src/services/session.js");
    const browser = await createSessionToken("user-1", 2, SESSION_SECRET);
    expect((await logout(withCookie(`session=${encodeURIComponent(browser)}`))).status).toBe(200);

    expect(store.users.get("user-1")!.sessionEpoch).toBe(3);
    expect((await app().request("/api/teams", withBearer(stored))).status).toBe(401);
    // Signing in again gives a token on the new epoch.
    const next = (await login()).token;
    expect((await app().request("/api/teams", withBearer(next))).status).toBe(200);
  });
});

describe("a GitHub sign-in of a known user and the session epoch (real createApp, real services/user.ts)", () => {
  it("keeps the epoch, so the new token and an earlier one both work, and stores the exchanged GitHub token", async () => {
    const user = store.users.get("user-1")!;
    user.githubId = "7";
    user.sessionEpoch = 2;
    const { createSessionToken } = await import("../../src/services/session.js");
    const earlier = await createSessionToken("user-1", 2, SESSION_SECRET);

    const res = await app().request("/api/auth/github/callback?code=oauth-code&state=oauth-state", {
      headers: { Cookie: "oauth_state=oauth-state; oauth_intent=login" },
    });

    expect(res.status).toBe(302);
    expect((await app().request("/api/teams", withCookie(capturedCookie(res).pair))).status).toBe(200);
    expect((await app().request("/api/teams", withBearer(earlier))).status).toBe(200);
    expect(user.sessionEpoch).toBe(2);
    const { decryptGithubToken } = await import("../../src/services/github-token-crypto.js");
    expect(decryptGithubToken(user.githubAccessToken as string)).toBe("gho_exchanged");
  });
});

describe("logout and the Origin header (real createApp, CORS_ORIGINS http://localhost:3000)", () => {
  it("a foreign-Origin logout clears the cookie but the session survives: the same cookie still works", async () => {
    const { pair } = await login();

    const res = await logout({ headers: { Cookie: pair, Origin: "https://evil.example" } });

    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(store.users.get("user-1")!.sessionEpoch).toBe(0);
    expect((await app().request("/api/teams", withCookie(pair))).status).toBe(200);
  });

  it("an allowed-Origin logout ends the session: the same cookie is refused afterwards", async () => {
    const { pair } = await login();

    const res = await logout({ headers: { Cookie: pair, Origin: "http://localhost:3000" } });

    expect(res.status).toBe(200);
    expect(store.users.get("user-1")!.sessionEpoch).toBe(1);
    expect((await app().request("/api/teams", withCookie(pair))).status).toBe(401);
  });

  it("the CORS middleware answers a preflight for an allowed origin and not for a foreign one", async () => {
    const preflight = (origin: string) =>
      app().request("/api/auth/logout", {
        method: "OPTIONS",
        headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
      });

    const allowed = await preflight("http://localhost:3000");
    expect(allowed.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");

    const foreign = await preflight("https://evil.example");
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
  });
});


describe("POST /api/auth/register-from-project-pilot (removed, real createApp)", () => {
  it.each<[string, RequestInit]>([
    [
      "a GitHub access token in the body",
      { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ githubAccessToken: "gho_caller" }) },
    ],
    ["no body", {}],
  ])("with %s it is answered like an unknown sibling path, with no session and no user write", async (_name, init) => {
    // The GitHub account the mocked token check reports is this user's.
    store.users.get("user-1")!.githubId = "7";
    const before = structuredClone(store.users);
    const answer = async (path: string) => {
      const res = await app().request(path, { method: "POST", ...init });
      return {
        status: res.status,
        body: await res.text(),
        contentType: res.headers.get("content-type"),
        cookies: res.headers.getSetCookie(),
      };
    };

    const removed = await answer("/api/auth/register-from-project-pilot");

    expect(removed).toEqual(await answer("/api/auth/no-such-route"));
    expect(removed.cookies).toEqual([]);
    expect(store.users).toEqual(before);
  });
});
