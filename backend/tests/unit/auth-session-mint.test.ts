/**
 * Mint sites of POST /auth/register and POST /auth/login: the session cookie
 * they set carries the user's current epoch (0 for a new user, 3 for a user
 * who is at epoch 3). The real session service signs and decodes the token, so
 * the payload is read the way a verify site reads it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/prisma.js", () => ({ prisma: { user: { findUnique: vi.fn() } } }));

vi.mock("../../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    GITHUB_CLIENT_ID: "test-id",
    GITHUB_CLIENT_SECRET: "test-secret",
    FRONTEND_URL: "http://localhost:3000",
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

vi.mock("../../src/services/user.js", () => ({
  upsertUserFromGitHub: vi.fn(),
  getUserById: vi.fn(),
  getUserByEmail: vi.fn(),
  createLocalUser: vi.fn(),
  connectGitHubToExistingUser: vi.fn(),
  updateUserDelegation: vi.fn(),
  isRegistrationOpen: () => true,
  RegistrationClosedError: class RegistrationClosedError extends Error {},
  GitHubEmailLinkRefusedError: class GitHubEmailLinkRefusedError extends Error {},
}));

vi.mock("../../src/services/password.js", () => ({
  hashPassword: vi.fn(),
  verifyPassword: vi.fn(),
  fakeVerifyPassword: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/services/audit.js", () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }));

vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { authRouter } from "../../src/routes/auth.js";
import { createLocalUser, getUserByEmail } from "../../src/services/user.js";
import { verifyPassword } from "../../src/services/password.js";
import { extractSessionCookie, verifySessionToken } from "../../src/services/session.js";

const SECRET = "test-session-secret-must-be-32chars!!";

function post(path: string, body: unknown) {
  return authRouter.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function mintedPayload(res: Response) {
  const cookie = res.headers.getSetCookie().find((v) => v.startsWith("session="));
  expect(cookie).toBeDefined();
  const token = extractSessionCookie(cookie!.split(";")[0]!);
  const payload = await verifySessionToken(token!, SECRET);
  expect(payload).not.toBeNull();
  return payload!;
}

const userRow = (sessionEpoch: number) =>
  ({
    id: "user-1",
    login: "someone",
    name: null,
    avatarUrl: null,
    email: "someone@example.test",
    passwordHash: "salt:digest",
    githubConnectedAt: null,
    githubAccessToken: null,
    allowAgentPrCreate: false,
    allowAgentPrMerge: false,
    allowAgentPrComment: false,
    sessionEpoch,
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("POST /auth/register mints the session at the user's epoch", () => {
  const body = { email: "someone@example.test", password: "long-enough-pass", name: "Some One" };

  it("a new user starts at epoch 0 and the cookie token carries 0", async () => {
    vi.mocked(getUserByEmail).mockResolvedValue(null);
    vi.mocked(createLocalUser).mockResolvedValue(userRow(0));

    const res = await post("/register", body);

    expect(res.status).toBe(201);
    expect(await mintedPayload(res)).toMatchObject({ userId: "user-1", epoch: 0 });
  });

  it("carries whatever epoch the created row has", async () => {
    vi.mocked(getUserByEmail).mockResolvedValue(null);
    vi.mocked(createLocalUser).mockResolvedValue(userRow(3));

    expect((await mintedPayload(await post("/register", body))).epoch).toBe(3);
  });
});

describe("POST /auth/login mints the session at the user's epoch", () => {
  const body = { email: "someone@example.test", password: "long-enough-pass" };

  it("a user at epoch 0 gets a token carrying 0", async () => {
    vi.mocked(getUserByEmail).mockResolvedValue(userRow(0));
    vi.mocked(verifyPassword).mockResolvedValue(true);

    const res = await post("/login", body);

    expect(res.status).toBe(200);
    expect(await mintedPayload(res)).toMatchObject({ userId: "user-1", epoch: 0 });
  });

  it("a user at epoch 3 gets a token carrying 3, not 0", async () => {
    vi.mocked(getUserByEmail).mockResolvedValue(userRow(3));
    vi.mocked(verifyPassword).mockResolvedValue(true);

    expect((await mintedPayload(await post("/login", body))).epoch).toBe(3);
  });

  it("a wrong password mints nothing", async () => {
    vi.mocked(getUserByEmail).mockResolvedValue(userRow(3));
    vi.mocked(verifyPassword).mockResolvedValue(false);

    const res = await post("/login", body);

    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie().some((v) => v.startsWith("session="))).toBe(false);
  });
});
