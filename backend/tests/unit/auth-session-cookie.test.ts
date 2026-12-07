import { describe, expect, it, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    agentToken: { findUnique: vi.fn(), update: vi.fn() },
    user: { findUnique: vi.fn(), updateMany: vi.fn() },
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
    PORT: 3001,
    DATABASE_URL: "postgresql://test:test@localhost/test",
  },
}));

import { prisma } from "../../src/lib/prisma.js";
import { authMiddleware, resolveRequestSession } from "../../src/middleware/auth.js";
import { buildClearSessionCookie, createSessionToken } from "../../src/services/session.js";

const SECRET = "test-session-secret-must-be-32chars!!";
const findUser = prisma.user.findUnique as unknown as ReturnType<typeof vi.fn>;
const updateManyUsers = prisma.user.updateMany as unknown as ReturnType<typeof vi.fn>;

function buildApp() {
  const app = new Hono<{ Variables: AppVariables }>();
  // /logout is deliberately outside the middleware, as in app.ts.
  app.use("/probe", authMiddleware);
  app.get("/probe", (c) => c.json(c.get("actor") ?? null));
  // Mirrors the logout handler in routes/auth.ts, which app.ts mounts WITHOUT
  // authMiddleware: it resolves the session itself (the real
  // `resolveRequestSession`), ends it only when it is a live one, and always
  // clears the cookie and answers 200. The real handler is driven in
  // session-epoch-logout.test.ts.
  app.post("/logout", async (c) => {
    const session = await resolveRequestSession(c);
    if (session) {
      await prisma.user.updateMany({
        where: { id: session.userId, sessionEpoch: session.epoch },
        data: { sessionEpoch: { increment: 1 } },
      });
    }
    c.header("Set-Cookie", buildClearSessionCookie());
    return c.json({ message: "Logged out" });
  });
  return app;
}

describe("authMiddleware session cookie auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findUser.mockResolvedValue({ sessionEpoch: 0 });
    updateManyUsers.mockResolvedValue({ count: 1 });
  });

  it("accepts a valid session cookie (human actor)", async () => {
    const token = await createSessionToken("user-xyz", 0, SECRET);
    const res = await buildApp().request("/probe", {
      headers: { Cookie: `session=${encodeURIComponent(token)}` },
    });

    expect(res.status).toBe(200);
    const actor = (await res.json()) as { type: string; userId?: string };
    expect(actor.type).toBe("human");
    expect(actor.userId).toBe("user-xyz");
  });

  it("refuses a session cookie minted under an older epoch (401, no actor)", async () => {
    findUser.mockResolvedValue({ sessionEpoch: 1 });
    const token = await createSessionToken("user-xyz", 0, SECRET);
    const res = await buildApp().request("/probe", {
      headers: { Cookie: `session=${encodeURIComponent(token)}` },
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized", message: "Authentication required" });
  });

  it("accepts a session cookie minted under the user's current non-zero epoch", async () => {
    findUser.mockResolvedValue({ sessionEpoch: 3 });
    const token = await createSessionToken("user-xyz", 3, SECRET);
    const res = await buildApp().request("/probe", {
      headers: { Cookie: `session=${encodeURIComponent(token)}` },
    });

    expect(res.status).toBe(200);
    expect(findUser).toHaveBeenCalledWith({ where: { id: "user-xyz" }, select: { sessionEpoch: true } });
  });

  it("refuses a session cookie whose user row is gone (401)", async () => {
    findUser.mockResolvedValue(null);
    const token = await createSessionToken("user-xyz", 0, SECRET);
    const res = await buildApp().request("/probe", {
      headers: { Cookie: `session=${encodeURIComponent(token)}` },
    });

    expect(res.status).toBe(401);
  });

  it("answers the same 401 status and body for a malformed session cookie as for no cookie", async () => {
    const withoutCookie = await buildApp().request("/probe");
    const withMalformed = await buildApp().request("/probe", {
      headers: { Cookie: "session=%E0" },
    });

    expect(withoutCookie.status).toBe(401);
    expect(withMalformed.status).toBe(401);
    expect(await withMalformed.json()).toEqual(await withoutCookie.json());
  });

  it("401s when the malformed session value sits next to other cookies", async () => {
    const res = await buildApp().request("/probe", {
      headers: { Cookie: "theme=dark; session=%E0; csrf=abc" },
    });

    expect(res.status).toBe(401);
  });

  it("logout with a malformed session cookie answers 200 and clears the cookie like an absent session, not 500, and ends nothing", async () => {
    // app.ts mounts /api/auth/logout without authMiddleware: an absent or
    // malformed session is answered by the handler itself (200, cookie
    // cleared) and bumps nothing. Same status, body and Set-Cookie as no cookie.
    const withMalformed = await buildApp().request("/logout", {
      method: "POST",
      headers: { Cookie: "session=%E0" },
    });
    const withoutCookie = await buildApp().request("/logout", { method: "POST" });

    expect(withMalformed.status).toBe(200);
    expect(withoutCookie.status).toBe(200);
    expect(await withMalformed.json()).toEqual(await withoutCookie.json());
    expect(withMalformed.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(withoutCookie.headers.get("set-cookie")).toBe(withMalformed.headers.get("set-cookie"));
    expect(findUser).not.toHaveBeenCalled();
    expect(updateManyUsers).not.toHaveBeenCalled();
  });

  it("logout with a valid session cookie answers 200 and clears the cookie", async () => {
    const token = await createSessionToken("user-xyz", 0, SECRET);
    const res = await buildApp().request("/logout", {
      method: "POST",
      headers: { Cookie: `session=${encodeURIComponent(token)}` },
    });

    expect(res.status).toBe(200);
    const clearCookie = res.headers.get("set-cookie");
    expect(clearCookie).toContain("session=;");
    expect(clearCookie).toContain("Max-Age=0");
    expect(updateManyUsers).toHaveBeenCalledTimes(1);
    expect(updateManyUsers).toHaveBeenCalledWith({
      where: { id: "user-xyz", sessionEpoch: 0 },
      data: { sessionEpoch: { increment: 1 } },
    });
  });
});
