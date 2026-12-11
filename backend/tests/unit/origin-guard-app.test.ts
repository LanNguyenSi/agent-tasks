/**
 * The cross-origin guard for the session cookie, against the REAL
 * `createApp()` (same harness as auth-session-cookie-app.test.ts: fake but
 * well-formed DATABASE_URL/SESSION_SECRET before the import, prisma mocked so
 * no case reaches a database).
 *
 * Why a new file: the rule is app-wide wiring, so it can only be proven on
 * the assembled app, and the existing app-level files each own one other
 * concern (malformed cookie, GitHub health).
 *
 * A request that passes the guard reaches `authMiddleware`, which answers 401
 * without a database read for these fake credentials. The two 401 bodies tell
 * the branch apart: "Invalid or expired token" is the Bearer branch,
 * "Authentication required" is the cookie branch. That makes the Bearer table
 * a check that the guard and authMiddleware agree on what a Bearer is.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    agentToken: { findUnique: vi.fn().mockResolvedValue(null), update: vi.fn() },
    user: { findUnique: vi.fn().mockResolvedValue({ sessionEpoch: 0 }), updateMany: vi.fn() },
  },
}));

const PREVIOUS_DATABASE_URL = process.env.DATABASE_URL;
const PREVIOUS_SESSION_SECRET = process.env.SESSION_SECRET;
const ALLOWED = "http://app.test";
const FOREIGN = "https://evil.example";
const COOKIE = "session=not-a-real-token";

let createApp: (corsOrigins: string) => Hono<{ Variables: AppVariables }>;

beforeAll(async () => {
  process.env.DATABASE_URL = "postgresql://fake:fake@localhost:5432/fake";
  process.env.SESSION_SECRET = "x".repeat(32);
  ({ createApp } = await import("../../src/app.js"));
});

afterAll(() => {
  if (PREVIOUS_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = PREVIOUS_DATABASE_URL;
  if (PREVIOUS_SESSION_SECRET === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = PREVIOUS_SESSION_SECRET;
});

const REFUSED = { status: 403, error: "forbidden", message: "Origin not allowed" };
const COOKIE_BRANCH = { status: 401, error: "unauthorized", message: "Authentication required" };
const BEARER_BRANCH = { status: 401, error: "unauthorized", message: "Invalid or expired token" };

type Headers = Record<string, string>;

async function answer(method: string, path: string, headers: Headers) {
  const res = await createApp(ALLOWED).request(path, { method, headers });
  const body = (await res.json()) as { error: string; message: string };
  return { status: res.status, error: body.error, message: body.message };
}

describe("origin guard: POST /api/tasks/x/comments (behind authMiddleware)", () => {
  // Every row is one request; `expected` is what the caller sees. A refused
  // row never reached authMiddleware; a 401 row passed the guard and shows
  // which authMiddleware branch took it.
  const rows: Array<[string, Headers, typeof REFUSED]> = [
    ["cookie + foreign Origin", { Cookie: COOKIE, Origin: FOREIGN }, REFUSED],
    ["cookie + Origin `null`", { Cookie: COOKIE, Origin: "null" }, REFUSED],
    ["cookie + empty Origin", { Cookie: COOKIE, Origin: "" }, REFUSED],
    ["cookie + allowed Origin", { Cookie: COOKIE, Origin: ALLOWED }, COOKIE_BRANCH],
    ["cookie + no Origin (non-browser caller)", { Cookie: COOKIE }, COOKIE_BRANCH],
    ["foreign Origin, no cookie, no Authorization", { Origin: FOREIGN }, COOKIE_BRANCH],
    ["foreign Origin + a cookie that is not the session", { Cookie: "other=1", Origin: FOREIGN }, COOKIE_BRANCH],
    ["foreign Origin + malformed session cookie (read as absent)", { Cookie: "session=%E0", Origin: FOREIGN }, COOKIE_BRANCH],
    ["session cookie second in the jar + foreign Origin", { Cookie: "a=1; session=abc", Origin: FOREIGN }, REFUSED],
    ["Bearer + cookie + foreign Origin (Bearer wins, as in authMiddleware)", { Authorization: "Bearer abc", Cookie: COOKIE, Origin: FOREIGN }, BEARER_BRANCH],
    ["Basic + cookie + foreign Origin (authMiddleware takes the cookie)", { Authorization: "Basic YTpi", Cookie: COOKIE, Origin: FOREIGN }, REFUSED],
    ["lowercase `bearer` + cookie + foreign Origin", { Authorization: "bearer abc", Cookie: COOKIE, Origin: FOREIGN }, REFUSED],
    ["`Bearer` without the space (the fetch Headers API trims a trailing space, so `Bearer ` arrives as this) + cookie + foreign Origin", { Authorization: "Bearer", Cookie: COOKIE, Origin: FOREIGN }, REFUSED],
    ["empty Authorization + cookie + foreign Origin", { Authorization: "", Cookie: COOKIE, Origin: FOREIGN }, REFUSED],
    ["Basic + cookie + allowed Origin", { Authorization: "Basic YTpi", Cookie: COOKIE, Origin: ALLOWED }, COOKIE_BRANCH],
  ];

  it.each(rows)("%s", async (_name, headers, expected) => {
    expect(await answer("POST", "/api/tasks/x/comments", headers)).toEqual(expected);
  });

  it.each(["PUT", "PATCH", "DELETE", "POST"])("%s with cookie + foreign Origin is refused", async (method) => {
    expect(await answer(method, "/api/tasks/x", { Cookie: COOKIE, Origin: FOREIGN })).toEqual(REFUSED);
  });

  // Safe methods are never refused by the guard. HEAD has no body, so the
  // status alone says whether the request reached authentication (401).
  it.each(["GET", "HEAD"])("%s with cookie + foreign Origin is not refused by the guard", async (method) => {
    const res = await createApp(ALLOWED).request("/api/tasks/x", { method, headers: { Cookie: COOKIE, Origin: FOREIGN } });
    expect(res.status).toBe(401);
  });

  it("the logout exemption compares the path only, not the query string", async () => {
    expect(
      await answer("POST", "/api/tasks/x/comments?n=/api/auth/logout", { Cookie: COOKIE, Origin: FOREIGN }),
    ).toEqual(REFUSED);
  });
});

describe("origin guard: routes outside authMiddleware and the old special case", () => {
  it.each([
    ["POST /api/auth/login", "/api/auth/login"],
    ["POST /api/auth/register", "/api/auth/register"],
    ["POST /api/team-invites/x/accept", "/api/team-invites/x/accept"],
    ["POST /api/mcp", "/api/mcp"],
  ])("%s with cookie + foreign Origin is refused", async (_name, path) => {
    expect(await answer("POST", path, { Cookie: COOKIE, Origin: FOREIGN })).toEqual(REFUSED);
  });

  it("POST /api/auth/login without a cookie is not touched by the guard", async () => {
    const res = await createApp(ALLOWED).request("/api/auth/login", {
      method: "POST",
      headers: { Origin: FOREIGN, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).not.toBe(403);
  });

  it("POST /api/team-invites/x/accept: no Origin header passes the guard, as before", async () => {
    expect(await answer("POST", "/api/team-invites/x/accept", { Cookie: COOKIE })).toEqual(COOKIE_BRANCH);
  });
});

// Every state-changing route the real app registers must refuse a cookie
// request from a foreign Origin. A route mounted later without the rule (or a
// rule narrowed to some prefixes) turns this red. An exception needs a reason.
const EXEMPT_FROM_GUARD: Record<string, string> = {
  "POST /api/auth/logout":
    "always answers 200 and clears the cookie; it applies the same Origin check itself and only skips ending the session (session-epoch-logout.test.ts)",
};

// A route with a regex parameter (`:id{[0-9]+}`) cannot be reached with the
// placeholder `x` the walk below uses for plain parameters, so it needs a
// concrete example path here. A new such route without one fails the walk.
const REGEX_PARAM_EXAMPLES: Record<string, string> = {};

describe("origin guard: every registered state-changing /api route", () => {
  it("refuses a cookie request from a foreign Origin, except the named exemptions", async () => {
    const app = createApp(ALLOWED);
    const probes = new Map<string, { method: string; path: string }>();
    const missingExamples: string[] = [];
    for (const route of app.routes) {
      if (!route.path.startsWith("/api")) continue;
      if (["GET", "HEAD", "OPTIONS"].includes(route.method)) continue;
      const method = route.method === "ALL" ? "POST" : route.method;
      if (/:\w+\{/.test(route.path) && !(route.path in REGEX_PARAM_EXAMPLES)) {
        missingExamples.push(`${route.method} ${route.path}`);
        continue;
      }
      const path = route.path in REGEX_PARAM_EXAMPLES
        ? REGEX_PARAM_EXAMPLES[route.path]
        : route.path.replace(/:[^/]+/g, "x").replace(/\*/g, "x");
      probes.set(`${method} ${path}`, { method, path });
    }
    expect(missingExamples, "regex-parameter routes need an entry in REGEX_PARAM_EXAMPLES").toEqual([]);
    expect(probes.size).toBeGreaterThan(50);
    for (const key of Object.keys(EXEMPT_FROM_GUARD)) expect(probes.has(key), `stale exemption ${key}`).toBe(true);

    const notRefused: string[] = [];
    for (const [key, { method, path }] of probes) {
      if (key in EXEMPT_FROM_GUARD) continue;
      const res = await app.request(path, { method, headers: { Cookie: COOKIE, Origin: FOREIGN } });
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (res.status !== 403 || body.message !== "Origin not allowed") notRefused.push(`${key} -> ${res.status}`);
    }
    expect(notRefused).toEqual([]);
  });
});
