/**
 * POST /auth/logout against the real handler (routes/auth.ts) and the real
 * session verification (only the database is replaced by a small in-memory
 * store). Logout always answers 200 and clears the cookie; it moves a user's
 * epoch up by one only when the request carries a session that resolves on
 * the user's CURRENT epoch. One test per input; when a request carries both a
 * Bearer header and a cookie, the Bearer header wins (as in `authMiddleware`).
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  epochs: new Map<string, number>(),
  agentTokens: new Map<string, { id: string }>(),
  /** Called by the user read; a test can hold it to force an interleaving. */
  gate: undefined as undefined | (() => Promise<void>),
  findUser: vi.fn(),
  updateMany: vi.fn(),
  findAgent: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    user: { findUnique: db.findUser, updateMany: db.updateMany },
    agentToken: { findUnique: db.findAgent },
  },
}));

vi.mock("../../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    GITHUB_CLIENT_ID: "test-id",
    GITHUB_CLIENT_SECRET: "test-secret",
    FRONTEND_URL: "http://localhost:3000",
    CORS_ORIGINS: "http://localhost:3000",
  },
  hasGitHubOAuthConfigured: true,
  allowedGitHubLogins: [] as string[],
}));

vi.mock("../../src/services/github-oauth.js", () => ({
  buildAuthorizationUrl: vi.fn(),
  exchangeCodeForToken: vi.fn(),
  fetchGitHubUser: vi.fn(),
  generateState: vi.fn(),
}));
vi.mock("../../src/services/github-health.js", () => ({ getTokenHealth: vi.fn() }));
vi.mock("../../src/services/audit.js", () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  setLogContext: vi.fn(),
}));

import { config } from "../../src/config/index.js";
import { authRouter } from "../../src/routes/auth.js";
import { createSessionToken } from "../../src/services/session.js";

const SECRET = "test-session-secret-must-be-32chars!!";
const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");

beforeEach(() => {
  vi.clearAllMocks();
  config.CORS_ORIGINS = "http://localhost:3000";
  db.epochs.clear();
  db.agentTokens.clear();
  db.gate = undefined;
  db.findUser.mockImplementation(async ({ where }: { where: { id: string } }) => {
    if (db.gate) await db.gate();
    const epoch = db.epochs.get(where.id);
    return epoch === undefined ? null : { sessionEpoch: epoch };
  });
  // Compare-and-increment, the way the database applies it: atomic per call.
  db.updateMany.mockImplementation(
    async ({ where, data }: { where: { id: string; sessionEpoch: number }; data: { sessionEpoch: { increment: number } } }) => {
      if (db.epochs.get(where.id) !== where.sessionEpoch) return { count: 0 };
      db.epochs.set(where.id, where.sessionEpoch + data.sessionEpoch.increment);
      return { count: 1 };
    },
  );
  db.findAgent.mockImplementation(async ({ where }: { where: { tokenHash: string } }) => db.agentTokens.get(where.tokenHash) ?? null);
});

const cookieOf = (token: string) => `session=${encodeURIComponent(token)}`;

function logout(headers: Record<string, string> = {}) {
  return authRouter.request("/logout", { method: "POST", headers });
}

function expectLoggedOut(res: Response) {
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie");
  expect(cookie).toContain("session=;");
  expect(cookie).toContain("Max-Age=0");
}

describe("POST /auth/logout", () => {
  it("valid cookie on the current epoch: 200, cookie cleared, epoch +1 exactly once", async () => {
    db.epochs.set("user-1", 2);
    const token = await createSessionToken("user-1", 2, SECRET);

    const res = await logout({ Cookie: cookieOf(token) });

    expectLoggedOut(res);
    expect(db.epochs.get("user-1")).toBe(3);
    expect(db.updateMany).toHaveBeenCalledTimes(1);
    expect(db.updateMany).toHaveBeenCalledWith({
      where: { id: "user-1", sessionEpoch: 2 },
      data: { sessionEpoch: { increment: 1 } },
    });
  });

  it("valid Bearer session JWT: 200, cookie cleared, epoch +1 exactly once", async () => {
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    const res = await logout({ Authorization: `Bearer ${token}` });

    expectLoggedOut(res);
    expect(db.epochs.get("user-1")).toBe(1);
    expect(db.updateMany).toHaveBeenCalledTimes(1);
  });

  it("agent token: 200, cookie cleared, no bump, never read as a session", async () => {
    db.epochs.set("user-1", 0);
    db.agentTokens.set(hash("at_agent_secret"), { id: "agent-1" });

    const res = await logout({ Authorization: "Bearer at_agent_secret" });

    expectLoggedOut(res);
    expect(db.epochs.get("user-1")).toBe(0);
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(db.findUser).not.toHaveBeenCalled();
  });

  it("a Bearer value that is a registered agent token AND a live session JWT is read as the agent token: no bump", async () => {
    db.epochs.set("user-1", 0);
    const jwtShaped = await createSessionToken("user-1", 0, SECRET);
    db.agentTokens.set(hash(jwtShaped), { id: "agent-1" });

    const res = await logout({ Authorization: `Bearer ${jwtShaped}` });

    expectLoggedOut(res);
    expect(db.epochs.get("user-1")).toBe(0);
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(db.findUser).not.toHaveBeenCalled();
  });

  it("no token: 200, cookie cleared, no bump, no read", async () => {
    db.epochs.set("user-1", 0);

    const res = await logout();

    expectLoggedOut(res);
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(db.findUser).not.toHaveBeenCalled();
  });

  it("malformed cookie `session=%E0`: 200, cleared, no bump", async () => {
    db.epochs.set("user-1", 0);

    const res = await logout({ Cookie: "session=%E0" });

    expectLoggedOut(res);
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(db.findUser).not.toHaveBeenCalled();
  });

  it("garbage Bearer value: 200, cleared, no bump", async () => {
    const res = await logout({ Authorization: "Bearer not-a-token" });

    expectLoggedOut(res);
    expect(db.updateMany).not.toHaveBeenCalled();
  });

  it("stale-epoch token: 200, cleared, no bump (a captured old token cannot end a newer session)", async () => {
    db.epochs.set("user-1", 5);
    const stale = await createSessionToken("user-1", 4, SECRET);

    const res = await logout({ Cookie: cookieOf(stale) });

    expectLoggedOut(res);
    expect(db.epochs.get("user-1")).toBe(5);
    expect(db.updateMany).not.toHaveBeenCalled();
  });

  it("token of a deleted user: 200, cleared, no bump", async () => {
    const token = await createSessionToken("gone", 0, SECRET);

    const res = await logout({ Cookie: cookieOf(token) });

    expectLoggedOut(res);
    expect(db.updateMany).not.toHaveBeenCalled();
  });

  it("forged token (wrong secret): 200, cleared, no read, no bump", async () => {
    db.epochs.set("user-1", 0);
    const forged = await createSessionToken("user-1", 0, "an-attacker-secret-that-is-32chars!!");

    const res = await logout({ Cookie: cookieOf(forged) });

    expectLoggedOut(res);
    expect(db.findUser).not.toHaveBeenCalled();
    expect(db.updateMany).not.toHaveBeenCalled();
  });

  it("two concurrent logouts with the same token: epoch +1, not +2", async () => {
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);
    // Hold both user reads until both requests have read the (still current)
    // epoch, so both reach the bump: only the compare in the update decides.
    let waiting = 0;
    let open!: () => void;
    const both = new Promise<void>((resolve) => (open = resolve));
    db.gate = async () => {
      waiting += 1;
      if (waiting === 2) open();
      await both;
    };

    const [a, b] = await Promise.all([logout({ Cookie: cookieOf(token) }), logout({ Cookie: cookieOf(token) })]);

    expectLoggedOut(a);
    expectLoggedOut(b);
    expect(db.updateMany).toHaveBeenCalledTimes(2);
    expect(db.epochs.get("user-1")).toBe(1);
  });

  describe("a Bearer header and a cookie together (the Bearer header wins, as in authMiddleware)", () => {
    it("agent token plus a live session cookie: no bump", async () => {
      db.epochs.set("user-1", 0);
      db.agentTokens.set(hash("at_agent_secret"), { id: "agent-1" });
      const token = await createSessionToken("user-1", 0, SECRET);

      const res = await logout({ Authorization: "Bearer at_agent_secret", Cookie: cookieOf(token) });

      expectLoggedOut(res);
      expect(db.epochs.get("user-1")).toBe(0);
    });

    it("garbage Bearer plus a live session cookie: no fall-through to the cookie, no bump", async () => {
      db.epochs.set("user-1", 0);
      const token = await createSessionToken("user-1", 0, SECRET);

      const res = await logout({ Authorization: "Bearer not-a-token", Cookie: cookieOf(token) });

      expectLoggedOut(res);
      expect(db.epochs.get("user-1")).toBe(0);
    });

    it("session Bearer of user A plus a session cookie of user B: only user A is ended", async () => {
      db.epochs.set("user-a", 0);
      db.epochs.set("user-b", 0);
      const bearer = await createSessionToken("user-a", 0, SECRET);
      const cookie = await createSessionToken("user-b", 0, SECRET);

      const res = await logout({ Authorization: `Bearer ${bearer}`, Cookie: cookieOf(cookie) });

      expectLoggedOut(res);
      expect(db.epochs.get("user-a")).toBe(1);
      expect(db.epochs.get("user-b")).toBe(0);
    });
  });

  it("a failing database read is not reported as a logout: the request errors, nothing is bumped", async () => {
    db.findUser.mockRejectedValue(new Error("database unavailable"));
    const token = await createSessionToken("user-1", 0, SECRET);

    const res = await logout({ Cookie: cookieOf(token) });

    expect(res.status).toBe(500);
    expect(db.updateMany).not.toHaveBeenCalled();
  });
});

describe("POST /auth/logout and the Origin header (exact match against CORS_ORIGINS)", () => {
  const ALLOWED = "http://localhost:3000";

  /** Expect a logout that only cleared the cookie: no user read, no bump. */
  function expectCookieOnly(res: Response) {
    expectLoggedOut(res);
    expect(db.epochs.get("user-1")).toBe(0);
    expect(db.findUser).not.toHaveBeenCalled();
    expect(db.updateMany).not.toHaveBeenCalled();
  }

  it("live cookie + allowed Origin: epoch +1", async () => {
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    const res = await logout({ Cookie: cookieOf(token), Origin: ALLOWED });

    expectLoggedOut(res);
    expect(db.epochs.get("user-1")).toBe(1);
    expect(db.updateMany).toHaveBeenCalledTimes(1);
  });

  it("live Bearer + allowed Origin: epoch +1", async () => {
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    const res = await logout({ Authorization: `Bearer ${token}`, Origin: ALLOWED });

    expectLoggedOut(res);
    expect(db.epochs.get("user-1")).toBe(1);
  });

  it("live cookie + no Origin: epoch +1 (non-browser callers keep working)", async () => {
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    const res = await logout({ Cookie: cookieOf(token) });

    expectLoggedOut(res);
    expect(db.epochs.get("user-1")).toBe(1);
  });

  it("live cookie + foreign Origin: 200, cookie cleared, no user read, no bump", async () => {
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    expectCookieOnly(await logout({ Cookie: cookieOf(token), Origin: "https://evil.example" }));
  });

  it("live Bearer + foreign Origin: 200, cookie cleared, no user read, no bump", async () => {
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    expectCookieOnly(await logout({ Authorization: `Bearer ${token}`, Origin: "https://evil.example" }));
  });

  it("Origin `null` (sandboxed or cross-origin redirect): cookie only", async () => {
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    expectCookieOnly(await logout({ Cookie: cookieOf(token), Origin: "null" }));
  });

  it("Origin present but empty: cookie only", async () => {
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    expectCookieOnly(await logout({ Cookie: cookieOf(token), Origin: "" }));
  });

  it.each([
    ["trailing slash", `${ALLOWED}/`],
    ["different case", "HTTP://LOCALHOST:3000"],
    ["different port", "http://localhost:3001"],
    ["different scheme", "https://localhost:3000"],
    ["prefix of the allowed value", "http://localhost:300"],
    ["allowed value as a prefix of a longer host", "http://localhost:3000.evil.example"],
  ])("Origin that is not an exact match (%s): cookie only", async (_name, origin) => {
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    expectCookieOnly(await logout({ Cookie: cookieOf(token), Origin: origin }));
  });

  it("allowlist with two entries and spaces: the second entry is allowed", async () => {
    config.CORS_ORIGINS = "http://a.test, http://b.test";
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    const res = await logout({ Cookie: cookieOf(token), Origin: "http://b.test" });

    expectLoggedOut(res);
    expect(db.epochs.get("user-1")).toBe(1);
  });

  it("allowlist with two entries and spaces: an unlisted origin is refused", async () => {
    config.CORS_ORIGINS = "http://a.test, http://b.test";
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    expectCookieOnly(await logout({ Cookie: cookieOf(token), Origin: "http://c.test" }));
  });

  it("allowlist with an empty entry (`http://a.test,,`) and an empty Origin: refused", async () => {
    config.CORS_ORIGINS = "http://a.test,,";
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    expectCookieOnly(await logout({ Cookie: cookieOf(token), Origin: "" }));
  });

  it("an empty allowlist refuses every Origin but still honours a request with none", async () => {
    config.CORS_ORIGINS = "";
    db.epochs.set("user-1", 0);
    const token = await createSessionToken("user-1", 0, SECRET);

    expectCookieOnly(await logout({ Cookie: cookieOf(token), Origin: ALLOWED }));
    const res = await logout({ Cookie: cookieOf(token) });
    expectLoggedOut(res);
    expect(db.epochs.get("user-1")).toBe(1);
  });
});
