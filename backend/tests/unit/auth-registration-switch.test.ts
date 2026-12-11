// ALLOW_REGISTRATION through the three routes that can create a user row:
// POST /register, GET /github/callback (login intent) and POST
// /register-from-project-pilot, plus the public GET /registration. The real
// route and the real services/user.ts run; only the outer boundaries are
// replaced (the config values, GitHub, and prisma as a small in-memory user
// table). A new file because the table spans three routes over one shared
// fake table; the per-route files each mock services/user.ts away.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  cfg: {
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    GITHUB_CLIENT_ID: "test-id",
    GITHUB_CLIENT_SECRET: "test-secret",
    FRONTEND_URL: "http://localhost:3000",
    CORS_ORIGINS: "http://localhost:3000",
    ALLOW_REGISTRATION: true,
  },
  allowlist: [] as string[],
  users: [] as Array<Record<string, unknown>>,
  created: [] as Array<Record<string, unknown>>,
  lookups: { count: 0 },
  // The e-mail GitHub reports for the signed-in account; null is an account
  // without a public e-mail address.
  githubEmail: "octo@example.com" as string | null,
}));

vi.mock("../../src/config/index.js", () => ({
  config: h.cfg,
  hasGitHubOAuthConfigured: true,
  allowedGitHubLogins: h.allowlist,
}));

vi.mock("../../src/lib/prisma.js", () => {
  const matches = (u: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => u[k] === v);
  return {
    prisma: {
      user: {
        findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
          h.lookups.count += 1;
          return h.users.find((u) => matches(u, where)) ?? null;
        }),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `new-${h.users.length + 1}`, sessionEpoch: 0, ...data };
          h.users.push(row);
          h.created.push(row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          const row = h.users.find((u) => matches(u, where))!;
          Object.assign(row, data);
          return row;
        }),
      },
    },
  };
});

vi.mock("../../src/lib/logger.js", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/services/audit.js", () => ({ logAuditEvent: vi.fn() }));
vi.mock("../../src/services/github-health.js", () => ({ getTokenHealth: vi.fn() }));
vi.mock("../../src/services/github-oauth.js", () => ({
  buildAuthorizationUrl: vi.fn(),
  generateState: vi.fn(),
  exchangeCodeForToken: vi.fn(async () => ({ access_token: "gh-token" })),
  fetchGitHubUser: vi.fn(async () => ({
    id: 7,
    login: "octocat",
    name: "Octo",
    avatar_url: "https://gh/u",
    email: h.githubEmail,
  })),
}));

import { authRouter } from "../../src/routes/auth.js";
import {
  RegistrationClosedError,
  createLocalUser,
  upsertUserFromGitHub,
} from "../../src/services/user.js";

type Switch = "open" | "closed";
type Existing = "none" | "same-email";

const JSON_HEADERS = { "Content-Type": "application/json" };
const CALLBACK_COOKIES = "oauth_state=S; oauth_intent=login";

function setSwitch(value: Switch) {
  h.cfg.ALLOW_REGISTRATION = value === "open";
}

// An account that is already there: for /register and the GitHub e-mail link
// it is a password account on the same e-mail; for the other GitHub rows it is
// the account already tied to this GitHub id.
function seed(existing: Existing | "github-id") {
  if (existing === "same-email") {
    h.users.push({ id: "u1", login: "octo", email: "octo@example.com", passwordHash: "x:y", sessionEpoch: 0 });
  } else if (existing === "github-id") {
    h.users.push({ id: "u1", login: "octocat", githubId: "7", email: "octo@example.com", sessionEpoch: 0 });
  }
}

const hasSessionCookie = (res: Response) =>
  res.headers.getSetCookie().some((v) => v.startsWith("session=") && !v.includes("Max-Age=0"));

beforeEach(() => {
  h.users.length = 0;
  h.created.length = 0;
  h.lookups.count = 0;
  h.allowlist.length = 0;
  h.githubEmail = "octo@example.com";
  h.cfg.ALLOW_REGISTRATION = true;
});

describe("GET /registration (public)", () => {
  it.each<[Switch, boolean]>([
    ["open", true],
    ["closed", false],
  ])("%s instance answers { open: %s } and nothing else", async (value, open) => {
    setSwitch(value);
    const res = await authRouter.request("/registration");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ open });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("POST /register", () => {
  const post = () =>
    authRouter.request("/register", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ email: "octo@example.com", password: "password-123", name: "Octo" }),
    });

  it.each<[string, Switch, Existing, number, string | null, number]>([
    // name, switch, existing user, status, error code, rows created
    ["open, new e-mail: account created", "open", "none", 201, null, 1],
    ["open, known e-mail: conflict", "open", "same-email", 409, "conflict", 0],
    ["closed, new e-mail: refused", "closed", "none", 403, "registration_closed", 0],
    ["closed, known e-mail: refused the same way", "closed", "same-email", 403, "registration_closed", 0],
  ])("%s", async (_name, value, existing, status, error, created) => {
    setSwitch(value);
    seed(existing);
    const res = await post();
    expect(res.status).toBe(status);
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? null).toBe(error);
    expect(h.created).toHaveLength(created);
    expect(hasSessionCookie(res)).toBe(status === 201);
  });

  it("closed: known and unknown e-mail get the identical response, with no user lookup at all", async () => {
    setSwitch("closed");
    const unknown = await post();
    const unknownBody = await unknown.text();
    seed("same-email");
    const known = await post();
    expect(known.status).toBe(unknown.status);
    expect(await known.text()).toBe(unknownBody);
    expect(h.lookups.count).toBe(0);
  });

  it("closed: the answer does not wait for body validation", async () => {
    setSwitch("closed");
    const res = await authRouter.request("/register", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ email: "not-an-email" }),
    });
    expect(res.status).toBe(403);
  });
});

describe("GET /github/callback (login intent)", () => {
  const callback = () =>
    authRouter.request("/github/callback?code=C&state=S", { headers: { Cookie: CALLBACK_COOKIES } });

  it.each<[string, Switch, Existing | "github-id", string, number, boolean]>([
    // name, switch, existing user, Location, rows created, GitHub account has no public e-mail
    ["open, new GitHub user: account created", "open", "none", "http://localhost:3000/home", 1, false],
    ["open, known GitHub id: signed in", "open", "github-id", "http://localhost:3000/home", 0, false],
    ["open, known e-mail: linked and signed in", "open", "same-email", "http://localhost:3000/home", 0, false],
    ["closed, new GitHub user: error page, nothing created", "closed", "none", "http://localhost:3000/auth/error?reason=registration_closed", 0, false],
    ["closed, known GitHub id: still signed in", "closed", "github-id", "http://localhost:3000/home", 0, false],
    ["closed, known e-mail: still linked and signed in", "closed", "same-email", "http://localhost:3000/home", 0, false],
    ["open, new GitHub user without a public e-mail: account created", "open", "none", "http://localhost:3000/home", 1, true],
    ["closed, new GitHub user without a public e-mail: error page, nothing created", "closed", "none", "http://localhost:3000/auth/error?reason=registration_closed", 0, true],
    ["closed, known GitHub id without a public e-mail: still signed in", "closed", "github-id", "http://localhost:3000/home", 0, true],
  ])("%s", async (_name, value, existing, location, created, noEmail) => {
    setSwitch(value);
    seed(existing);
    if (noEmail) h.githubEmail = null;
    const res = await callback();
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(location);
    expect(h.created).toHaveLength(created);
    expect(hasSessionCookie(res)).toBe(location.endsWith("/home"));
    if (existing === "same-email" && location.endsWith("/home")) {
      expect(h.users[0]!.githubId).toBe("7");
    }
  });
});

describe("POST /register-from-project-pilot", () => {
  const post = () =>
    authRouter.request("/register-from-project-pilot", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ githubAccessToken: "gh-token" }),
    });

  it.each<[string, Switch, Existing | "github-id", string[], number, string | null, number, boolean]>([
    // name, switch, existing user, allowlist, status, error code, rows created, GitHub account has no public e-mail
    ["open, new user: provisioned", "open", "none", [], 200, null, 1, false],
    ["open, known user: signed in", "open", "github-id", [], 200, null, 0, false],
    ["closed, new user: refused", "closed", "none", [], 403, "registration_closed", 0, false],
    ["closed, new user on the allowlist: refused too", "closed", "none", ["octocat"], 403, "registration_closed", 0, false],
    ["closed, known user: still signed in", "closed", "github-id", [], 200, null, 0, false],
    ["closed, known e-mail: still linked and signed in", "closed", "same-email", [], 200, null, 0, false],
    ["closed, login off the allowlist: the allowlist answer wins", "closed", "none", ["someone-else"], 403, "forbidden_github_login", 0, false],
    ["open, new user without a public e-mail: provisioned", "open", "none", [], 200, null, 1, true],
    ["closed, new user without a public e-mail: refused", "closed", "none", [], 403, "registration_closed", 0, true],
    ["closed, known user without a public e-mail: still signed in", "closed", "github-id", [], 200, null, 0, true],
  ])("%s", async (_name, value, existing, allowlist, status, error, created, noEmail) => {
    setSwitch(value);
    seed(existing);
    if (noEmail) h.githubEmail = null;
    h.allowlist.push(...allowlist);
    const res = await post();
    expect(res.status).toBe(status);
    const body = (await res.json()) as { error?: string; apiToken?: string };
    expect(body.error ?? null).toBe(error);
    expect(Boolean(body.apiToken)).toBe(status === 200);
    expect(h.created).toHaveLength(created);
  });
});

// The routes above ask first, so they cannot show that the functions which
// insert the row decide for themselves: another caller of these two
// functions gets the same refusal, before any row is written.
describe("services/user.ts refuses to insert on a closed instance", () => {
  const githubUser = { id: 7, login: "octocat", name: "Octo", avatar_url: "https://gh/u", email: "octo@example.com" };

  it.each<[string, () => Promise<unknown>]>([
    ["createLocalUser", () => createLocalUser({ email: "octo@example.com", password: "password-123" })],
    ["upsertUserFromGitHub for a user nobody has", () => upsertUserFromGitHub(githubUser, "gh-token")],
  ])("%s", async (_name, call) => {
    setSwitch("closed");
    await expect(call()).rejects.toBeInstanceOf(RegistrationClosedError);
    expect(h.created).toHaveLength(0);
  });

  it("upsertUserFromGitHub still updates a user it already has", async () => {
    setSwitch("closed");
    seed("github-id");
    await expect(upsertUserFromGitHub(githubUser, "gh-token")).resolves.toMatchObject({ id: "u1" });
    expect(h.created).toHaveLength(0);
  });
});
