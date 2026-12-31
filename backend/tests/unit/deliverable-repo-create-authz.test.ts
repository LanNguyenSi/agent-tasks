/**
 * Who may name `deliverableRepo` when a task is created.
 *
 * `deliverableRepo` decides which repository `ciGreen` / `prMerged` are
 * measured against, so both create routes (single create and batch import)
 * answer 403 and create nothing unless the caller is a human project admin:
 * a team ADMIN or a per-project PROJECT_ADMIN. Unlike deliverable-repo-routes
 * (which mocks the access helpers), this file runs the REAL team-access
 * service over mocked membership rows, so each role is judged by the code
 * that decides it in production.
 *
 * An admin also needs their own GitHub connection to read the repository;
 * here the admin is connected and GitHub reads everything, so the role rule
 * alone decides. The check itself is in deliverable-repo-routes.test.ts.
 *
 * The grounding creation router (the third path) is covered in
 * grounding-route-matrix.test.ts against real PostgreSQL.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";

const db = vi.hoisted(() => ({
  teamRole: null as string | null,
  projectRole: null as string | null,
  taskCreate: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    task: {
      findUnique: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn(),
      create: db.taskCreate,
    },
    project: {
      findUnique: vi.fn().mockResolvedValue({ teamId: "team-1", confidenceThreshold: 0, taskTemplate: null }),
    },
    teamMember: { findUnique: vi.fn().mockImplementation(async () => (db.teamRole ? { role: db.teamRole } : null)) },
    projectMember: { findUnique: vi.fn().mockImplementation(async () => (db.projectRole ? { role: db.projectRole } : null)) },
    signal: { findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    workflow: { findFirst: vi.fn().mockResolvedValue(null) },
    agentToken: { findUnique: vi.fn().mockResolvedValue({ name: "Agent" }) },
    user: { findUnique: vi.fn().mockResolvedValue({ name: "Human", githubAccessToken: "gho_tokenOfTheAdmin" }) },
  },
}));

vi.mock("../../src/services/grounding-route-context.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/services/grounding-route-context.js")>(),
  selectGroundingRouteContext: vi.fn().mockResolvedValue({ mode: "UNPROVISIONED" }),
}));

const logAuditEventMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../../src/services/audit.js", () => ({ logAuditEvent: logAuditEventMock }));
vi.mock("../../src/services/task-signal.js", () => ({
  emitTaskAvailableSignal: vi.fn().mockResolvedValue(undefined),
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

import { taskRouter } from "../../src/routes/tasks.js";

const PROJECT_ID = "11111111-1111-1111-1111-111111111111";
const HOME_REPO = "acme/thing";
const FOREIGN_REPO = "foreign-org/foreign-repo";

const AGENT: Actor = {
  type: "agent",
  tokenId: "agent-1",
  teamId: "team-1",
  userId: "agent-owner",
  scopes: ["tasks:read", "tasks:create"],
};
const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };

function makeApp(actor: Actor) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    c.set("groundingRemoteTargetGuard", null);
    await next();
  });
  app.route("/", taskRouter);
  return app;
}

type Caller = {
  name: string;
  actor: Actor;
  teamRole: string | null;
  projectRole: string | null;
  admin: boolean;
};

const CALLERS: Caller[] = [
  { name: "agent token (team member)", actor: AGENT, teamRole: null, projectRole: null, admin: false },
  // Tokens are minted by team admins: every membership lookup for the token's owner answers ADMIN, so only the actor type separates it from an admin.
  { name: "agent token owned by a team ADMIN", actor: AGENT, teamRole: "ADMIN", projectRole: null, admin: false },
  { name: "team HUMAN_MEMBER", actor: HUMAN, teamRole: "HUMAN_MEMBER", projectRole: null, admin: false },
  { name: "team REVIEWER", actor: HUMAN, teamRole: "REVIEWER", projectRole: null, admin: false },
  { name: "PROJECT_CONTRIBUTOR", actor: HUMAN, teamRole: null, projectRole: "PROJECT_CONTRIBUTOR", admin: false },
  { name: "team ADMIN", actor: HUMAN, teamRole: "ADMIN", projectRole: null, admin: true },
  { name: "PROJECT_ADMIN", actor: HUMAN, teamRole: null, projectRole: "PROJECT_ADMIN", admin: true },
];

async function post(actor: Actor, path: string, body: unknown) {
  return makeApp(actor).request(`/projects/${PROJECT_ID}/tasks${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const deliverableAudits = () =>
  logAuditEventMock.mock.calls.filter(([event]) => event.action === "task.deliverable_repo_set");

const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
afterEach(() => vi.unstubAllGlobals());

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  db.teamRole = null;
  db.projectRole = null;
  db.taskCreate.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: "task-new", ...data, attachments: [], artifacts: [], comments: [] }),
  );
});

describe.each(CALLERS)("deliverableRepo at create: $name", (caller) => {
  beforeEach(() => {
    db.teamRole = caller.teamRole;
    db.projectRole = caller.projectRole;
  });

  it.each([FOREIGN_REPO, HOME_REPO])(
    caller.admin
      ? "single create with %s is created and audited as via create"
      : "single create with %s answers 403, creates nothing and writes no audit row",
    async (repo) => {
      const res = await post(caller.actor, "", { title: "T", deliverableRepo: repo });
      if (caller.admin) {
        expect(res.status).toBe(201);
        expect(db.taskCreate).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ deliverableRepo: repo }) }),
        );
        expect(deliverableAudits()).toEqual([
          [expect.objectContaining({ payload: expect.objectContaining({ deliverableRepo: repo, via: "create" }) })],
        ]);
      } else {
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({
          error: "forbidden",
          message: "Only project admins may set deliverableRepo",
        });
        expect(db.taskCreate).not.toHaveBeenCalled();
        expect(logAuditEventMock).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
      }
    },
  );

  it.each([FOREIGN_REPO, HOME_REPO])(
    caller.admin
      ? "import with %s on the second item imports the batch and audits via batch_import"
      : "import with %s on the second item only refuses the whole batch with 403",
    async (repo) => {
      const res = await post(caller.actor, "/import", {
        tasks: [{ title: "first" }, { title: "second", deliverableRepo: repo }, { title: "third" }],
      });
      if (caller.admin) {
        expect(res.status).toBe(201);
        expect(db.taskCreate).toHaveBeenCalledTimes(3);
        expect(deliverableAudits()).toEqual([
          [expect.objectContaining({ payload: expect.objectContaining({ deliverableRepo: repo, via: "batch_import" }) })],
        ]);
      } else {
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: "forbidden" });
        expect(db.taskCreate).not.toHaveBeenCalled();
        expect(logAuditEventMock).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
      }
    },
  );

  it("single create without deliverableRepo is unchanged", async () => {
    const res = await post(caller.actor, "", { title: "T" });
    expect(res.status).toBe(201);
    expect(db.taskCreate).toHaveBeenCalledTimes(1);
    expect(db.taskCreate.mock.calls[0]![0].data).not.toHaveProperty("deliverableRepo");
    expect(deliverableAudits()).toEqual([]);
  });

  it("import without deliverableRepo is unchanged", async () => {
    const res = await post(caller.actor, "/import", { tasks: [{ title: "a" }, { title: "b" }] });
    expect(res.status).toBe(201);
    expect(db.taskCreate).toHaveBeenCalledTimes(2);
    expect(deliverableAudits()).toEqual([]);
  });
});

describe("deliverableRepo at create: ordering of the refusal", () => {
  it("a malformed value from a non-admin is still a 400 from body validation", async () => {
    db.teamRole = "HUMAN_MEMBER";
    const res = await post(HUMAN, "", { title: "T", deliverableRepo: "not-a-repo" });
    expect(res.status).toBe(400);
    expect(db.taskCreate).not.toHaveBeenCalled();
  });

  it("a malformed value from an admin is still a 400", async () => {
    db.teamRole = "ADMIN";
    const res = await post(HUMAN, "", { title: "T", deliverableRepo: "a/b/c" });
    expect(res.status).toBe(400);
    expect(db.taskCreate).not.toHaveBeenCalled();
  });

  it("an agent without tasks:create is refused on the scope before the admin rule", async () => {
    const res = await post({ ...AGENT, scopes: ["tasks:read"] }, "", { title: "T", deliverableRepo: FOREIGN_REPO });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: "Missing scope: tasks:create" });
  });

  it("a PROJECT_VIEWER is refused on the write rule before the admin rule", async () => {
    db.projectRole = "PROJECT_VIEWER";
    const res = await post(HUMAN, "", { title: "T", deliverableRepo: FOREIGN_REPO });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: expect.stringContaining("PROJECT_VIEWER") });
  });

  it("an empty string is not treated as absent (400, not a bypass of the admin rule)", async () => {
    db.teamRole = "HUMAN_MEMBER";
    const res = await post(HUMAN, "/import", { tasks: [{ title: "a", deliverableRepo: "" }] });
    expect(res.status).toBe(400);
    expect(db.taskCreate).not.toHaveBeenCalled();
  });
});
