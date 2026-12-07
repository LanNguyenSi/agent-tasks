import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppVariables } from "../../src/types/hono.js";
import { groundingPostgres } from "../helpers/grounding-postgres.js";

const shared = vi.hoisted(() => ({ db: undefined as PrismaClient | undefined }));
vi.mock("../../src/lib/prisma.js", () => ({
  prisma: new Proxy({}, {
    get: (_target, key) => {
      if (!shared.db) throw new Error("test database not connected");
      const value = Reflect.get(shared.db, key);
      return typeof value === "function" ? value.bind(shared.db) : value;
    },
  }),
}));
const SECRET = "test-secret-which-is-long-enough-1234";
vi.mock("../../src/config/index.js", () => ({
  config: { NODE_ENV: "test", SESSION_SECRET: "test-secret-which-is-long-enough-1234", TRUSTED_PROXY_HOPS: 0 },
  hasGitHubOAuthConfigured: false,
  allowedGitHubLogins: [] as string[],
}));

import { createApp } from "../../src/app.js";
import { hashPassword } from "../../src/services/password.js";
import { createSessionToken } from "../../src/services/session.js";

// Against a real PostgreSQL: the epoch column, its default, the login that
// reads it, the compare-and-increment of logout and the middleware's read, all
// through the real createApp().
let store: Awaited<ReturnType<typeof groundingPostgres>> | undefined;
let app: Hono<{ Variables: AppVariables }>;
let userId: string;
let email: string;
const PASSWORD = "correct horse battery";

beforeAll(async () => {
  store = await groundingPostgres();
  shared.db = store.db;
  app = createApp("http://localhost:3000");
}, 60_000);
afterAll(async () => { if (store) await store.close(); });

beforeEach(async () => {
  userId = randomUUID();
  email = `epoch-${userId}@example.test`;
  await shared.db!.user.create({
    data: { id: userId, login: `epoch-${userId}`, email, passwordHash: await hashPassword(PASSWORD) },
  });
});

const epochOf = async (id = userId) => (await shared.db!.user.findUniqueOrThrow({ where: { id } })).sessionEpoch;
const cookie = (token: string) => ({ headers: { Cookie: `session=${encodeURIComponent(token)}` } });
const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });
const logout = (init: RequestInit) => app.request("/api/auth/logout", { method: "POST", ...init });

async function login(): Promise<string> {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  const set = res.headers.getSetCookie().find((v) => v.startsWith("session="))!;
  return decodeURIComponent(set.split(";")[0]!.slice("session=".length));
}

describe("session epoch against PostgreSQL", () => {
  it("a new user row starts at epoch 0", async () => {
    expect(await epochOf()).toBe(0);
  });

  it("login, protected routes, logout, then the captured cookie and its Bearer copy are refused", async () => {
    const token = await login();
    expect((await app.request("/api/teams", cookie(token))).status).toBe(200);
    expect((await app.request("/api/teams", bearer(token))).status).toBe(200);

    expect((await logout(cookie(token))).status).toBe(200);

    expect(await epochOf()).toBe(1);
    expect((await app.request("/api/teams", cookie(token))).status).toBe(401);
    expect((await app.request("/api/teams", bearer(token))).status).toBe(401);
    expect((await app.request("/api/auth/me", cookie(token))).status).toBe(401);
    // A login after the logout carries the new epoch and works.
    const fresh = await login();
    expect((await app.request("/api/teams", cookie(fresh))).status).toBe(200);
  });

  it("two concurrent logouts with the same token move the epoch once", async () => {
    const token = await login();

    const [a, b] = await Promise.all([logout(cookie(token)), logout(cookie(token))]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await epochOf()).toBe(1);
  });

  it("a stale token cannot end a newer session of the same user", async () => {
    const old = await login();
    await logout(cookie(old));
    const fresh = await login();

    expect((await logout(cookie(old))).status).toBe(200);

    expect(await epochOf()).toBe(1);
    expect((await app.request("/api/teams", cookie(fresh))).status).toBe(200);
  });

  it("a token minted for a user with no row is refused", async () => {
    const orphan = await createSessionToken(randomUUID(), 0, SECRET);
    expect((await app.request("/api/teams", cookie(orphan))).status).toBe(401);
    expect((await app.request("/api/teams", bearer(orphan))).status).toBe(401);
  });

  it("an epoch claim the row has not reached (ahead of the user) is refused", async () => {
    const ahead = await createSessionToken(userId, 1, SECRET);
    expect((await app.request("/api/teams", cookie(ahead))).status).toBe(401);
  });
});
