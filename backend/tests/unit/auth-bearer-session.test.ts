import { describe, expect, it, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    agentToken: { findUnique: vi.fn(), update: vi.fn() },
    user: { findUnique: vi.fn() },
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
import { authMiddleware } from "../../src/middleware/auth.js";
import { createSessionToken } from "../../src/services/session.js";

const findUnique = prisma.agentToken.findUnique as unknown as ReturnType<typeof vi.fn>;
const findUser = prisma.user.findUnique as unknown as ReturnType<typeof vi.fn>;

function buildApp() {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", authMiddleware);
  app.get("/probe", (c) => {
    const actor = c.get("actor");
    return c.json(actor);
  });
  return app;
}

describe("authMiddleware Bearer auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findUser.mockResolvedValue({ sessionEpoch: 0 });
  });

  it("accepts a valid session JWT via Bearer (human actor)", async () => {
    findUnique.mockResolvedValue(null);
    const session = await createSessionToken(
      "user-xyz",
      0,
      "test-session-secret-must-be-32chars!!",
    );

    const res = await buildApp().request("/probe", {
      headers: { Authorization: `Bearer ${session}` },
    });

    expect(res.status).toBe(200);
    const actor = (await res.json()) as { type: string; userId?: string };
    expect(actor.type).toBe("human");
    expect(actor.userId).toBe("user-xyz");
  });

  it("accepts a session JWT minted under the user's current non-zero epoch", async () => {
    findUnique.mockResolvedValue(null);
    findUser.mockResolvedValue({ sessionEpoch: 3 });
    const session = await createSessionToken("user-xyz", 3, "test-session-secret-must-be-32chars!!");

    const res = await buildApp().request("/probe", {
      headers: { Authorization: `Bearer ${session}` },
    });

    expect(res.status).toBe(200);
  });

  it("refuses a session JWT minted under an older epoch (401)", async () => {
    findUnique.mockResolvedValue(null);
    findUser.mockResolvedValue({ sessionEpoch: 1 });
    const session = await createSessionToken("user-xyz", 0, "test-session-secret-must-be-32chars!!");

    const res = await buildApp().request("/probe", {
      headers: { Authorization: `Bearer ${session}` },
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized", message: "Invalid or expired token" });
  });

  it("refuses a session JWT whose user row is gone (401)", async () => {
    findUnique.mockResolvedValue(null);
    findUser.mockResolvedValue(null);
    const session = await createSessionToken("user-xyz", 0, "test-session-secret-must-be-32chars!!");

    const res = await buildApp().request("/probe", {
      headers: { Authorization: `Bearer ${session}` },
    });

    expect(res.status).toBe(401);
  });

  it("does not look a valid AgentToken up as a session (no user read)", async () => {
    findUnique.mockResolvedValue({
      id: "t1",
      tokenHash: "x",
      teamId: "team-1",
      createdById: "user-owner",
      scopes: [],
      revokedAt: null,
      expiresAt: null,
    });
    (prisma.agentToken.update as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({});

    const res = await buildApp().request("/probe", {
      headers: { Authorization: "Bearer at_real_looking_token" },
    });

    expect(res.status).toBe(200);
    expect(findUser).not.toHaveBeenCalled();
  });

  it("reads a Bearer value that is a registered AgentToken and also a live session JWT as the agent (no user read)", async () => {
    const jwtShaped = await createSessionToken("user-xyz", 0, "test-session-secret-must-be-32chars!!");
    findUnique.mockResolvedValue({
      id: "t1",
      tokenHash: "x",
      teamId: "team-1",
      createdById: "user-owner",
      scopes: [],
      revokedAt: null,
      expiresAt: null,
    });
    (prisma.agentToken.update as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({});

    const res = await buildApp().request("/probe", {
      headers: { Authorization: `Bearer ${jwtShaped}` },
    });

    expect(res.status).toBe(200);
    expect(((await res.json()) as { type: string }).type).toBe("agent");
    expect(findUser).not.toHaveBeenCalled();
  });

  it("does not reinterpret a revoked AgentToken as a session (no user read)", async () => {
    findUnique.mockResolvedValue({
      id: "t1",
      tokenHash: "x",
      teamId: "team-1",
      scopes: [],
      revokedAt: new Date(),
      expiresAt: null,
    });

    const res = await buildApp().request("/probe", {
      headers: { Authorization: "Bearer anything" },
    });

    expect(res.status).toBe(401);
    expect(findUser).not.toHaveBeenCalled();
  });

  it("rejects a revoked AgentToken instead of falling through to session", async () => {
    // A token that happens to hash to an entry in AgentToken but is revoked
    // must 401 — it must NOT be reinterpreted as a session JWT.
    findUnique.mockResolvedValue({
      id: "t1",
      tokenHash: "x",
      teamId: "team-1",
      scopes: [],
      revokedAt: new Date(),
      expiresAt: null,
    });

    const res = await buildApp().request("/probe", {
      headers: { Authorization: "Bearer anything" },
    });

    expect(res.status).toBe(401);
  });

  it("rejects a garbage Bearer that is neither AgentToken nor session", async () => {
    findUnique.mockResolvedValue(null);

    const res = await buildApp().request("/probe", {
      headers: { Authorization: "Bearer not-a-real-token" },
    });

    expect(res.status).toBe(401);
  });

  it("still accepts a valid AgentToken (existing behavior unchanged)", async () => {
    findUnique.mockResolvedValue({
      id: "t1",
      tokenHash: "x",
      teamId: "team-1",
      createdById: "user-owner",
      scopes: ["read"],
      revokedAt: null,
      expiresAt: null,
    });
    (prisma.agentToken.update as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({});

    const res = await buildApp().request("/probe", {
      headers: { Authorization: "Bearer at_real_looking_token" },
    });

    expect(res.status).toBe(200);
    const actor = (await res.json()) as { type: string; tokenId?: string; userId?: string };
    expect(actor.type).toBe("agent");
    expect(actor.tokenId).toBe("t1");
    expect(actor.userId).toBe("user-owner");
  });
});
