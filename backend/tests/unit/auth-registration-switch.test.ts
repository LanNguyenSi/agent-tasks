// ALLOW_REGISTRATION through the three routes that can create a user row:
// POST /register, GET /github/callback (login intent) and POST
// /register-from-project-pilot, plus the public GET /registration, and the
// rule that a GitHub login never links to a user by e-mail. The real route and
// the real services/user.ts run; only the outer boundaries are replaced (the
// config values, GitHub, the audit writer, and prisma as a small in-memory user
// table that enforces the unique columns like the database). A new file because
// the table spans three routes over one shared fake table; the per-route files
// each mock services/user.ts away.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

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
  // Lookups by e-mail / GitHub id that answer "nobody" although a row exists:
  // the row another request commits between the check and the write.
  blind: { email: 0, githubId: 0 },
  audit: [] as Array<{ action: string; payload?: Record<string, unknown> }>,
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
  // The unique columns of the user table: a write that would duplicate one
  // fails the way the database does.
  const assertUnique = (row: Record<string, unknown>) => {
    for (const column of ["email", "githubId", "login"]) {
      if (row[column] != null && h.users.some((u) => u.id !== row.id && u[column] === row[column])) {
        throw new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on ${column}`, {
          code: "P2002",
          clientVersion: "test",
          meta: { target: [column] },
        });
      }
    }
  };
  return {
    prisma: {
      user: {
        findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
          h.lookups.count += 1;
          for (const key of ["email", "githubId"] as const) {
            if (key in where && h.blind[key] > 0) {
              h.blind[key] -= 1;
              return null;
            }
          }
          return h.users.find((u) => matches(u, where)) ?? null;
        }),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `new-${h.users.length + 1}`, sessionEpoch: 0, ...data };
          assertUnique(row);
          h.users.push(row);
          h.created.push(row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          const row = h.users.find((u) => matches(u, where))!;
          assertUnique({ ...row, ...data });
          Object.assign(row, data);
          return row;
        }),
        updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          const rows = h.users.filter((u) => matches(u, where));
          for (const row of rows) {
            assertUnique({ ...row, ...data });
            Object.assign(row, data);
          }
          return { count: rows.length };
        }),
      },
    },
  };
});

vi.mock("../../src/lib/logger.js", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/services/audit.js", () => ({
  logAuditEvent: vi.fn((event: { action: string; payload?: Record<string, unknown> }) => {
    h.audit.push(event);
  }),
}));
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

// An account that is already there: for /register it is a password account on
// the same e-mail; for the GitHub rows it is the account already tied to this
// GitHub id.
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
  h.blind.email = 0;
  h.blind.githubId = 0;
  h.audit.length = 0;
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
    ["closed, new GitHub user: error page, nothing created", "closed", "none", "http://localhost:3000/auth/error?reason=registration_closed", 0, false],
    ["closed, known GitHub id: still signed in", "closed", "github-id", "http://localhost:3000/home", 0, false],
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

// A GitHub login with no user of its own never links to a user by e-mail,
// whatever that user's account is and whichever way the instance is set. The
// rows are the accounts that held the address: a password registration, an SSO
// account (no password, no GitHub id), and an account already tied to another
// GitHub id. Both GitHub routes answer in their own form and write nothing.
describe("a GitHub login whose e-mail another user holds", () => {
  type Holder = "password" | "sso" | "other-github";
  const HOLDER_ROW: Record<Holder, Record<string, unknown>> = {
    password: { id: "u1", login: "octo", email: "octo@example.com", passwordHash: "x:y", sessionEpoch: 0 },
    sso: { id: "u1", login: "octo", email: "octo@example.com", name: "Octo SSO", sessionEpoch: 0 },
    "other-github": { id: "u1", login: "octo", email: "octo@example.com", githubId: "99", sessionEpoch: 0 },
  };
  const seedHolder = (holder: Holder) => h.users.push({ ...HOLDER_ROW[holder] });

  const viaCallback = () =>
    authRouter.request("/github/callback?code=C&state=S", { headers: { Cookie: CALLBACK_COOKIES } });
  const viaPilot = () =>
    authRouter.request("/register-from-project-pilot", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ githubAccessToken: "gh-token" }),
    });

  const REFUSED_AUDIT = (source: string) => [
    { action: "user.github_email_link_refused", payload: { userId: "u1", source } },
  ];

  const rows: Array<[string, Switch, Holder, string]> = [];
  for (const value of ["open", "closed"] as const) {
    for (const holder of ["password", "sso", "other-github"] as const) {
      // GitHub reports the address in another letter case than the stored one.
      rows.push([`${value}, ${holder} account`, value, holder, "octo@example.com"]);
    }
    rows.push([`${value}, address in another letter case`, value, "password", "Octo@Example.COM"]);
  }

  describe("GET /github/callback", () => {
    it.each(rows)("%s: error page, account untouched, no session, audit without the address", async (_name, value, holder, githubEmail) => {
      setSwitch(value);
      seedHolder(holder);
      h.githubEmail = githubEmail;
      const before = structuredClone(h.users);
      const res = await viaCallback();
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("http://localhost:3000/auth/error?reason=github_not_linked");
      expect(hasSessionCookie(res)).toBe(false);
      expect(h.users).toEqual(before);
      expect(h.created).toHaveLength(0);
      expect(h.audit).toEqual(REFUSED_AUDIT("github-callback"));
      expect(JSON.stringify(h.audit).toLowerCase()).not.toContain("octo@example.com");
    });
  });

  describe("POST /register-from-project-pilot", () => {
    it.each(rows)("%s: 409 github_not_linked, account untouched, no token, audit without the address", async (_name, value, holder, githubEmail) => {
      setSwitch(value);
      seedHolder(holder);
      h.githubEmail = githubEmail;
      const before = structuredClone(h.users);
      const res = await viaPilot();
      expect(res.status).toBe(409);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toBe("github_not_linked");
      expect(typeof body.message).toBe("string");
      expect(JSON.stringify(body).toLowerCase()).not.toContain("octo@example.com");
      expect(body).not.toHaveProperty("apiToken");
      expect(h.users).toEqual(before);
      expect(h.created).toHaveLength(0);
      expect(h.audit).toEqual(REFUSED_AUDIT("project-pilot"));
    });
  });

  // The address is free when the check runs and taken when the row is
  // written: the database refuses the insert and the answer is the same
  // refusal, not a 500.
  describe("a parallel request takes the address between the check and the write", () => {
    const racing = () => {
      h.users.push({ ...HOLDER_ROW.password });
      h.blind.email = 1;
    };

    it("callback: the same refusal", async () => {
      racing();
      const res = await viaCallback();
      expect(res.headers.get("Location")).toBe("http://localhost:3000/auth/error?reason=github_not_linked");
      expect(hasSessionCookie(res)).toBe(false);
      expect(h.created).toHaveLength(0);
      expect(h.audit).toEqual(REFUSED_AUDIT("github-callback"));
    });

    it("project-pilot route: the same 409", async () => {
      racing();
      const res = await viaPilot();
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe("github_not_linked");
      expect(h.created).toHaveLength(0);
      expect(h.audit).toEqual(REFUSED_AUDIT("project-pilot"));
    });

    // The second of two parallel first logins of one person: the row the first
    // one wrote carries this GitHub id, so it is no one else's account. Blind
    // lookups place the miss: githubId 1 / email 0 finds the row by address at
    // the check; githubId 1 / email 1 misses both and finds it after the
    // insert failed. Both routes sign the person in to that one row.
    it.each<[string, "callback" | "project-pilot", number, number]>([
      ["callback, the address check finds the row of this GitHub id", "callback", 1, 0],
      ["callback, the insert fails and the row of this GitHub id is there", "callback", 1, 1],
      ["project-pilot, the address check finds the row of this GitHub id", "project-pilot", 1, 0],
      ["project-pilot, the insert fails and the row of this GitHub id is there", "project-pilot", 1, 1],
    ])("two first logins of the same GitHub user, %s: signed in, one row, no refusal", async (_name, route, blindGithubId, blindEmail) => {
      h.users.push({ id: "u1", login: "octocat", githubId: "7", email: "octo@example.com", sessionEpoch: 0 });
      h.blind.githubId = blindGithubId;
      h.blind.email = blindEmail;
      if (route === "callback") {
        const res = await viaCallback();
        expect(res.headers.get("Location")).toBe("http://localhost:3000/home");
        expect(hasSessionCookie(res)).toBe(true);
      } else {
        const res = await viaPilot();
        expect(res.status).toBe(200);
        expect(Boolean(((await res.json()) as { apiToken?: string }).apiToken)).toBe(true);
      }
      expect(h.users).toHaveLength(1);
      expect(h.audit.map((e) => e.action)).not.toContain("user.github_email_link_refused");
    });
  });
});

// A user already tied to this GitHub id signs in as before. The GitHub e-mail
// only fills an account without an e-mail, and only while no other user holds
// it; an address the account has is never replaced.
describe("a GitHub login with a known GitHub id and an e-mail that differs from the account's", () => {
  const callback = () =>
    authRouter.request("/github/callback?code=C&state=S", { headers: { Cookie: CALLBACK_COOKIES } });
  const pilot = () =>
    authRouter.request("/register-from-project-pilot", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ githubAccessToken: "gh-token" }),
    });
  const own = () => ({ id: "u1", login: "octocat", githubId: "7", email: "old@example.com", sessionEpoch: 0 });
  const ownWithoutEmail = () => ({ id: "u1", login: "octocat", githubId: "7", email: null, sessionEpoch: 0 });
  const other = () => ({ id: "u2", login: "someone", email: "octo@example.com", passwordHash: "x:y", sessionEpoch: 0 });

  it.each<[string, "callback" | "pilot", () => void, string]>([
    // name, route, setup, e-mail the account ends with
    ["address is free: the account keeps its own (callback)", "callback", () => h.users.push(own()), "old@example.com"],
    ["address is free: the account keeps its own (project-pilot)", "pilot", () => h.users.push(own()), "old@example.com"],
    ["address is free and the account has none: copied into the account (callback)", "callback", () => h.users.push(ownWithoutEmail()), "octo@example.com"],
    ["address is free and the account has none: copied into the account (project-pilot)", "pilot", () => h.users.push(ownWithoutEmail()), "octo@example.com"],
    ["address belongs to another user: the account keeps its own (callback)", "callback", () => h.users.push(own(), other()), "old@example.com"],
    ["address belongs to another user: the account keeps its own (project-pilot)", "pilot", () => h.users.push(own(), other()), "old@example.com"],
  ])("%s", async (_name, route, setup, endsWith) => {
    setup();
    const res = await (route === "callback" ? callback() : pilot());
    if (route === "callback") {
      expect(res.headers.get("Location")).toBe("http://localhost:3000/home");
      expect(hasSessionCookie(res)).toBe(true);
    } else {
      expect(res.status).toBe(200);
      expect(((await res.json()) as { userId: string }).userId).toBe("u1");
    }
    expect(h.users.find((u) => u.id === "u1")!.email).toBe(endsWith);
    expect(h.users.find((u) => u.id === "u1")!.githubAccessToken).toBeTruthy();
    expect(h.users.filter((u) => u.id !== "u1" && u.id !== "u2")).toHaveLength(0);
    if (h.users.some((u) => u.id === "u2")) expect(h.users.find((u) => u.id === "u2")!.email).toBe("octo@example.com");
    expect(h.audit.some((e) => e.action === "user.github_email_link_refused")).toBe(false);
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
