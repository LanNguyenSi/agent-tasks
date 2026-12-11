/**
 * Linking a project to a repository (POST /projects, PATCH /projects/:id) needs
 * the acting human's own GitHub connection to read it. GitHub is stubbed at
 * `fetch` and answers by the Authorization header, so the real access service
 * runs end to end. Inputs that decide the outcome, each its own case: whether
 * `githubRepo` is absent, unchanged or changed, and whether the actor has a
 * connected token. A changed value with a token that can read it is the only
 * combination that writes; an absent or unchanged value never asks GitHub.
 * A name the access service refuses (schema-valid, e.g. a percent sign or a
 * trailing space) answers `400 github_repo_invalid` with no request and no
 * user read; the agent, team, not-found and role checks still answer first.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";

const PROJECT_ID = "11111111-1111-1111-1111-111111111111";
const TEAM_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEAM_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOKEN_A = "gho_tokenOfUserA0123456789";
const TOKEN_B = "gho_tokenOfUserB0123456789";

const mocks = vi.hoisted(() => ({
  projectFindUnique: vi.fn(),
  projectCreate: vi.fn(),
  projectUpdate: vi.fn(),
  userFindUnique: vi.fn(),
  teamMemberFindUnique: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn(),
  hasProjectRole: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => {
  const prisma = {
    project: { findUnique: mocks.projectFindUnique, create: mocks.projectCreate, update: mocks.projectUpdate },
    user: { findUnique: mocks.userFindUnique },
    teamMember: { findUnique: mocks.teamMemberFindUnique },
    // A new project is written in a transaction (lock wait limit, own team
    // row, insert): it runs on the same stubs, the limit does nothing here
    // and the creator has a team row.
    $executeRaw: async () => 0,
    $queryRaw: async () => [{ id: "member-row" }],
    $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
  };
  return { prisma };
});

// The grounding transaction itself is covered by the integration suite. Here it
// only has to run the route's own callbacks once and be countable.
vi.mock("../../src/services/grounding-context-mutation.js", () => ({
  mutateGroundingContext: async (
    _client: unknown,
    input: {
      selectAndAuthorize: (db: unknown) => Promise<unknown>;
      mutate: (db: unknown, tasks: unknown[]) => Promise<unknown>;
    },
  ) => {
    mocks.transaction();
    const db = {
      $queryRaw: mocks.queryRaw,
      project: { findUnique: mocks.projectFindUnique, update: mocks.projectUpdate },
      task: { findMany: vi.fn().mockResolvedValue([]) },
    };
    await input.selectAndAuthorize(db);
    return input.mutate(db, []);
  },
}));

vi.mock("../../src/services/audit.js", () => ({ logAuditEvent: mocks.logAuditEvent }));
vi.mock("../../src/services/team-access.js", () => ({
  isProjectAdmin: vi.fn().mockResolvedValue(true),
  hasProjectAccess: vi.fn().mockResolvedValue(true),
  hasProjectRole: mocks.hasProjectRole,
  getProjectMembership: vi.fn(),
  resolveTeamId: vi.fn(),
  resolveTeamIdErrorBody: vi.fn(),
}));
vi.mock("../../src/services/board-default.js", () => ({
  ensureDefaultBoardForProject: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/gates/index.js", () => ({
  computeEffectiveGates: vi.fn().mockReturnValue([]),
}));

import { projectRouter } from "../../src/routes/projects.js";
import { logger } from "../../src/lib/logger.js";

const USER_A: Actor = { type: "human", userId: "user-a" };
const USER_B: Actor = { type: "human", userId: "user-b" };
const AGENT: Actor = { type: "agent", tokenId: "tok-1", teamId: TEAM_A, userId: "user-a", scopes: [] };

const fetchMock = vi.fn();

/** repo -> tokens that can read it; any other combination answers 404. */
function githubReadableBy(readable: Record<string, string[]>) {
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const repo = new URL(url).pathname.replace(/^\/repos\//, "");
    const auth = (init.headers as Record<string, string>).Authorization;
    const token = auth.replace(/^Bearer /, "");
    return new Response(null, { status: readable[repo]?.includes(token) ? 200 : 404 });
  });
}

function app(actor: Actor) {
  const a = new Hono<{ Variables: AppVariables }>();
  a.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  a.route("/", projectRouter);
  return a;
}

function post(body: Record<string, unknown>, actor: Actor = USER_A) {
  return app(actor).request("/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patch(body: Record<string, unknown>, actor: Actor = USER_A) {
  return app(actor).request(`/projects/${PROJECT_ID}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const createBody = (extra: Record<string, unknown> = {}) => ({ name: "Widgets", slug: "widgets", teamId: TEAM_A, ...extra });

const stored = (githubRepo: string | null) => ({
  id: PROJECT_ID,
  teamId: TEAM_A,
  name: "Widgets",
  slug: "widgets",
  description: null,
  githubRepo,
  githubSyncAt: null,
  taskTemplate: null,
  confidenceThreshold: 60,
  taskTypeThresholds: null,
  riskModifiers: null,
  enforcementMode: null,
  requireDistinctReviewer: false,
  soloMode: true,
  governanceMode: "AUTONOMOUS",
  requireGroundingForDebug: false,
  aiHelpersEnabled: false,
  notificationWebhookUrl: null,
  notificationWebhookSecret: null,
  createdAt: new Date(),
  updatedAt: new Date(),
});

const UNREADABLE = { error: "github_repo_unreadable", message: "Your GitHub account cannot read acme/widgets" };
const NOT_CONNECTED = { error: "github_not_connected", message: "Connect your GitHub account in settings before linking a repository" };
const INVALID_NAME = { error: "github_repo_invalid", message: "githubRepo must be owner/repo using letters, digits, '.', '-' or '_', and neither part may be . or .." };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  mocks.userFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => {
    if (where.id === "user-a") return { githubAccessToken: TOKEN_A };
    if (where.id === "user-b") return { githubAccessToken: TOKEN_B };
    return null;
  });
  mocks.teamMemberFindUnique.mockImplementation(async ({ where }: { where: { teamId_userId: { teamId: string; userId: string } } }) => {
    const { teamId, userId } = where.teamId_userId;
    return (teamId === TEAM_A && userId === "user-a") || (teamId === TEAM_B && userId === "user-b") ? { id: "m" } : null;
  });
  mocks.projectFindUnique.mockResolvedValue(null);
  mocks.projectCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...stored(null), ...data }));
  mocks.projectUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...stored("acme/old"), ...data }));
  mocks.queryRaw.mockResolvedValue([{ id: PROJECT_ID }]);
  mocks.hasProjectRole.mockResolvedValue(true);
  mocks.logAuditEvent.mockResolvedValue(undefined);
  githubReadableBy({ "acme/widgets": [TOKEN_A], "acme/old": [TOKEN_A], "acme/b-only": [TOKEN_B] });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /projects githubRepo access check", () => {
  it("creates the project when the actor's token can read the repository", async () => {
    const res = await post(createBody({ githubRepo: "acme/widgets" }));
    expect(res.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://api.github.com/repos/acme/widgets");
    expect(mocks.projectCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ githubRepo: "acme/widgets" }) });
  });

  it("answers 422 and creates nothing when the repository is not readable", async () => {
    githubReadableBy({});
    const res = await post(createBody({ githubRepo: "acme/widgets" }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual(UNREADABLE);
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["a percent sign", "acme/wid%gets"],
    ["a trailing space", "acme/widgets "],
    ["a parent segment", "acme/.."],
  ])("answers 400 and creates nothing without a request or user read when githubRepo has %s", async (_label, repo) => {
    const res = await post(createBody({ githubRepo: repo }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID_NAME);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it("answers 403 without a request when the actor has no connected token", async () => {
    mocks.userFindUnique.mockResolvedValue({ githubAccessToken: null });
    const res = await post(createBody({ githubRepo: "acme/widgets" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(NOT_CONNECTED);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it("answers 403 without a request when the actor's user row is missing", async () => {
    mocks.userFindUnique.mockResolvedValue(null);
    const res = await post(createBody({ githubRepo: "acme/widgets" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(NOT_CONNECTED);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 403 github_not_connected when GitHub rejects the token", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }));
    const res = await post(createBody({ githubRepo: "acme/widgets" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(NOT_CONNECTED);
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["a 500", () => fetchMock.mockResolvedValue(new Response(null, { status: 500 }))],
    ["a 429", () => fetchMock.mockResolvedValue(new Response(null, { status: 429 }))],
    ["a rate-limited 403", () => fetchMock.mockResolvedValue(new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }))],
    ["a network error", () => fetchMock.mockRejectedValue(new Error("socket hang up"))],
    ["a timeout", () => fetchMock.mockRejectedValue(new DOMException("timeout", "TimeoutError"))],
  ])("answers 502 and creates nothing on %s", async (_label, arrange) => {
    arrange();
    const res = await post(createBody({ githubRepo: "acme/widgets" }));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "github_unavailable" });
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it("logs nothing, and never the token, when the request to GitHub fails", async () => {
    fetchMock.mockRejectedValue(new Error(`socket hang up while sending Bearer ${TOKEN_A}`));
    const spies = [
      ...(["log", "info", "warn", "error", "debug", "trace"] as const).map(m => vi.spyOn(console, m).mockImplementation(() => undefined)),
      ...(["trace", "debug", "info", "warn", "error", "fatal"] as const).map(m => vi.spyOn(logger, m).mockImplementation(() => undefined)),
    ];
    const res = await post(createBody({ githubRepo: "acme/widgets" }));
    expect(res.status).toBe(502);
    expect(await res.clone().text()).not.toContain(TOKEN_A);
    expect(spies.flatMap(spy => spy.mock.calls)).toEqual([]);
  });

  it("makes no request and no user lookup when githubRepo is absent", async () => {
    const res = await post(createBody());
    expect(res.status).toBe(201);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(mocks.projectCreate).toHaveBeenCalledTimes(1);
  });

  it("creates without a connected token when githubRepo is absent", async () => {
    mocks.userFindUnique.mockResolvedValue({ githubAccessToken: null });
    expect((await post(createBody())).status).toBe(201);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a team the actor does not belong to before asking GitHub", async () => {
    const res = await post(createBody({ githubRepo: "acme/widgets", teamId: TEAM_B }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: "Access denied to this team" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a team the actor does not belong to before the malformed name answers 400", async () => {
    const res = await post(createBody({ githubRepo: "acme/wid%gets", teamId: TEAM_B }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: "Access denied to this team" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
  });

  it("keeps refusing an agent before anything else when the name is malformed", async () => {
    const res = await post(createBody({ githubRepo: "acme/wid%gets" }), AGENT);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: "Agents cannot create projects" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(mocks.teamMemberFindUnique).not.toHaveBeenCalled();
  });

  it("checks the repository before the slug is checked", async () => {
    githubReadableBy({});
    mocks.projectFindUnique.mockResolvedValue({ id: "existing" });
    const res = await post(createBody({ githubRepo: "acme/widgets" }));
    expect(res.status).toBe(422);
  });

  it("answers the malformed name 400 before the slug is checked", async () => {
    mocks.projectFindUnique.mockResolvedValue({ id: "existing" });
    const res = await post(createBody({ githubRepo: "acme/wid%gets" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID_NAME);
  });

  it("still answers 409 for a taken slug when the repository is readable", async () => {
    mocks.projectFindUnique.mockResolvedValue({ id: "existing" });
    const res = await post(createBody({ githubRepo: "acme/widgets" }));
    expect(res.status).toBe(409);
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it("does not reuse one actor's access for another: the token of the acting user decides", async () => {
    githubReadableBy({ "acme/widgets": [TOKEN_A], "acme/b-only": [TOKEN_B] });
    // A can read acme/widgets and links it in team A.
    expect((await post(createBody({ githubRepo: "acme/widgets" }), USER_A)).status).toBe(201);
    // B cannot read the same repository: refused in B's own team.
    const refused = await post(createBody({ githubRepo: "acme/widgets", teamId: TEAM_B }), USER_B);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual(UNREADABLE);
    expect(mocks.projectCreate).toHaveBeenCalledTimes(1);
    // The two requests carried different tokens.
    const used = fetchMock.mock.calls.map(call => (call[1] as RequestInit).headers as Record<string, string>).map(h => h.Authorization);
    expect(used).toEqual([`Bearer ${TOKEN_A}`, `Bearer ${TOKEN_B}`]);
    // A's PATCH to a repository only B can read is refused as well.
    mocks.projectFindUnique.mockResolvedValue(stored("acme/widgets"));
    const patched = await patch({ githubRepo: "acme/b-only" }, USER_A);
    expect(patched.status).toBe(422);
    expect(mocks.projectUpdate).not.toHaveBeenCalled();
  });
});

describe("PATCH /projects/:id githubRepo access check", () => {
  it("does not ask GitHub when githubRepo is absent", async () => {
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    const res = await patch({ description: "new text" });
    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
  });

  it("does not ask GitHub when githubRepo is absent and the actor has no token", async () => {
    mocks.userFindUnique.mockResolvedValue({ githubAccessToken: null });
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    expect((await patch({ description: "new text" })).status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not ask GitHub when githubRepo equals the stored value", async () => {
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    const res = await patch({ githubRepo: "acme/old" });
    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
  });

  it("does not ask GitHub when githubRepo equals the stored value and the actor has no token", async () => {
    mocks.userFindUnique.mockResolvedValue({ githubAccessToken: null });
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    expect((await patch({ githubRepo: "acme/old" })).status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stores a changed githubRepo the actor's token can read", async () => {
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    const res = await patch({ githubRepo: "acme/widgets" });
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.projectUpdate).toHaveBeenCalledWith({
      where: { id: PROJECT_ID },
      data: expect.objectContaining({ githubRepo: "acme/widgets" }),
    });
    expect((await res.json() as { project: { githubRepo: string } }).project.githubRepo).toBe("acme/widgets");
  });

  it("links a project that had no repository yet", async () => {
    mocks.projectFindUnique.mockResolvedValue(stored(null));
    expect((await patch({ githubRepo: "acme/widgets" })).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats a change of case only as a change", async () => {
    mocks.projectFindUnique.mockResolvedValue(stored("Acme/Widgets"));
    githubReadableBy({ "acme/widgets": [TOKEN_A] });
    expect((await patch({ githubRepo: "acme/widgets" })).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("answers 422 and writes nothing when the changed repository is not readable", async () => {
    githubReadableBy({});
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    const res = await patch({ githubRepo: "acme/widgets", description: "also changed" });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual(UNREADABLE);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.projectUpdate).not.toHaveBeenCalled();
    expect(mocks.logAuditEvent).not.toHaveBeenCalled();
  });

  it.each([
    ["a percent sign", "acme/wid%gets"],
    ["a trailing space", "acme/widgets "],
    ["a parent segment", "acme/.."],
  ])("answers 400 and writes nothing without a request or user read when the changed githubRepo has %s", async (_label, repo) => {
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    const res = await patch({ githubRepo: repo, description: "also changed" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID_NAME);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.projectUpdate).not.toHaveBeenCalled();
    expect(mocks.logAuditEvent).not.toHaveBeenCalled();
  });

  it("does not check a stored malformed value that stays unchanged", async () => {
    mocks.projectFindUnique.mockResolvedValue(stored("acme/wid%gets"));
    const res = await patch({ githubRepo: "acme/wid%gets" });
    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(mocks.projectUpdate).toHaveBeenCalledTimes(1);
  });

  it("answers 403 without a request when the actor has no token and githubRepo changes", async () => {
    mocks.userFindUnique.mockResolvedValue({ githubAccessToken: null });
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    const res = await patch({ githubRepo: "acme/widgets" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(NOT_CONNECTED);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.projectUpdate).not.toHaveBeenCalled();
  });

  it("answers 403 github_not_connected when GitHub rejects the token", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }));
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    const res = await patch({ githubRepo: "acme/widgets" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(NOT_CONNECTED);
    expect(mocks.projectUpdate).not.toHaveBeenCalled();
  });

  it("answers 502 and writes nothing when GitHub is unavailable", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 500 }));
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    const res = await patch({ githubRepo: "acme/widgets" });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "github_unavailable" });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.projectUpdate).not.toHaveBeenCalled();
  });

  it("keeps the existing 403 for a non-admin and makes no request", async () => {
    // A project contributor holds every role except ADMIN: only the role asked for decides.
    mocks.hasProjectRole.mockImplementation(async (_actor: unknown, _projectId: string, role: string) => role !== "ADMIN");
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    const res = await patch({ githubRepo: "acme/widgets" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden", message: "Only team admins can update project settings" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.hasProjectRole).toHaveBeenCalledWith(USER_A, PROJECT_ID, "ADMIN");
  });

  it("keeps the existing 403 for a non-admin ahead of the malformed name 400", async () => {
    mocks.hasProjectRole.mockImplementation(async (_actor: unknown, _projectId: string, role: string) => role !== "ADMIN");
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    const res = await patch({ githubRepo: "acme/wid%gets" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden", message: "Only team admins can update project settings" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
  });

  it("answers 404 for an unknown project and makes no request", async () => {
    mocks.projectFindUnique.mockResolvedValue(null);
    const res = await patch({ githubRepo: "acme/widgets" });
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 404 for an unknown project ahead of the malformed name 400", async () => {
    mocks.projectFindUnique.mockResolvedValue(null);
    const res = await patch({ githubRepo: "acme/wid%gets" });
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
  });

  it("keeps refusing an agent before anything else", async () => {
    const res = await patch({ githubRepo: "acme/widgets" }, AGENT);
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.projectFindUnique).not.toHaveBeenCalled();
  });

  it("keeps refusing an agent before anything else when the name is malformed", async () => {
    const res = await patch({ githubRepo: "acme/wid%gets" }, AGENT);
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.projectFindUnique).not.toHaveBeenCalled();
  });

  it("asks GitHub outside the transaction", async () => {
    mocks.projectFindUnique.mockResolvedValue(stored("acme/old"));
    let transactionOpenDuringFetch = true;
    fetchMock.mockImplementation(async () => {
      transactionOpenDuringFetch = mocks.transaction.mock.calls.length > 0;
      return new Response(null, { status: 200 });
    });
    expect((await patch({ githubRepo: "acme/widgets" })).status).toBe(200);
    expect(transactionOpenDuringFetch).toBe(false);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  // The access check reads the project before the transaction (first
  // `projectFindUnique` call); the transaction reads it again (second call).
  // Only `githubRepo` sent in the body makes the first read happen at all.
  const CHANGED = { error: "conflict", message: "Project settings changed before the request completed" };

  it("answers 409 and writes nothing when the link changed during the request and the body repeats the checked value", async () => {
    mocks.projectFindUnique.mockResolvedValueOnce(stored("a/x")).mockResolvedValueOnce(stored("b/y"));
    const res = await patch({ githubRepo: "a/x" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(CHANGED);
    expect(mocks.projectFindUnique).toHaveBeenCalledTimes(2);
    expect(mocks.projectUpdate).not.toHaveBeenCalled();
    expect(mocks.logAuditEvent).not.toHaveBeenCalled();
  });

  it("answers 409 and writes nothing when the link changed during the request and the body carries a readable new value", async () => {
    githubReadableBy({ "c/z": [TOKEN_A] });
    mocks.projectFindUnique.mockResolvedValueOnce(stored("a/x")).mockResolvedValueOnce(stored("b/y"));
    const res = await patch({ githubRepo: "c/z" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(CHANGED);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.projectUpdate).not.toHaveBeenCalled();
    expect(mocks.logAuditEvent).not.toHaveBeenCalled();
  });

  it("answers 409 when the link was set during the request and the pre-load saw none", async () => {
    githubReadableBy({ "c/z": [TOKEN_A] });
    mocks.projectFindUnique.mockResolvedValueOnce(stored(null)).mockResolvedValueOnce(stored("b/y"));
    expect((await patch({ githubRepo: "c/z" })).status).toBe(409);
    expect(mocks.projectUpdate).not.toHaveBeenCalled();
  });

  it("writes when the fresh link equals the checked one and the body repeats it", async () => {
    mocks.projectFindUnique.mockResolvedValueOnce(stored("a/x")).mockResolvedValueOnce(stored("a/x"));
    const res = await patch({ githubRepo: "a/x", description: "edited" });
    expect(res.status).toBe(200);
    expect(mocks.projectUpdate).toHaveBeenCalledTimes(1);
  });

  it("writes when the fresh link equals the checked one and the body changes it", async () => {
    githubReadableBy({ "c/z": [TOKEN_A] });
    mocks.projectFindUnique.mockResolvedValueOnce(stored("a/x")).mockResolvedValueOnce(stored("a/x"));
    const res = await patch({ githubRepo: "c/z" });
    expect(res.status).toBe(200);
    expect(mocks.projectUpdate).toHaveBeenCalledWith({
      where: { id: PROJECT_ID },
      data: expect.objectContaining({ githubRepo: "c/z" }),
    });
  });

  it("does not compare the link when githubRepo is not in the body", async () => {
    mocks.projectFindUnique.mockResolvedValueOnce(stored("b/y"));
    const res = await patch({ description: "edited" });
    expect(res.status).toBe(200);
    expect(mocks.projectFindUnique).toHaveBeenCalledTimes(1);
    expect(mocks.projectUpdate).toHaveBeenCalledTimes(1);
  });

  it("keeps the 404 inside the transaction ahead of the 409", async () => {
    mocks.projectFindUnique.mockResolvedValueOnce(stored("a/x")).mockResolvedValueOnce(null);
    const res = await patch({ githubRepo: "a/x" });
    expect(res.status).toBe(404);
    expect(mocks.projectUpdate).not.toHaveBeenCalled();
  });

  it("keeps the 403 inside the transaction ahead of the 409", async () => {
    // Admin when the access check runs (no transaction client), no longer
    // admin once the transaction reads the role.
    mocks.hasProjectRole.mockImplementation(async (_actor: unknown, _projectId: string, _role: string, db?: unknown) => db === undefined);
    mocks.projectFindUnique.mockResolvedValueOnce(stored("a/x")).mockResolvedValueOnce(stored("b/y"));
    const res = await patch({ githubRepo: "a/x" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden", message: "Only team admins can update project settings" });
    expect(mocks.projectUpdate).not.toHaveBeenCalled();
  });
});
