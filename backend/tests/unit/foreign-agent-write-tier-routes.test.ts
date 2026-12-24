/**
 * Route table for the write tier of agent tokens whose team does not own the
 * project: the project role of the user who created the token decides whether
 * the token may write. PROJECT_VIEWER is refused on every write route,
 * PROJECT_CONTRIBUTOR and PROJECT_ADMIN pass the gate, and a token of the
 * owning team writes whatever its creator's project role is.
 *
 * Runs the REAL team-access service over mocked membership rows, through the
 * task and GitHub routers. GitHub is a stubbed fetch, so no request leaves the
 * process.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";

const db = vi.hoisted(() => ({
  projectRole: null as string | null,
  /** When set, the creator's role changes to this as a transaction opens. */
  roleInTransaction: null as string | null,
  task: null as Record<string, unknown> | null,
  /** The token row the locked write reads back for the calling agent. */
  token: null as Record<string, unknown> | null,
  writes: [] as string[],
}));

vi.mock("../../src/lib/prisma.js", () => {
  const WRITES = new Set(["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"]);
  const answer = (model: string, method: string, args: { data?: Record<string, unknown> } | undefined) => {
    if (model === "projectMember" && method === "findUnique") return db.projectRole ? { role: db.projectRole } : null;
    if (model === "teamMember" && method === "findUnique") return null;
    if (model === "project" && method === "findUnique") {
      return { id: "p", teamId: "team-1", githubRepo: "acme/thing", confidenceThreshold: 0, taskTemplate: null };
    }
    if (model === "task" && method === "findUnique") return db.task;
    if (model === "agentToken" && method === "findUnique") return db.token;
    if (model === "comment" && method === "findUnique") return { id: "comment-1", taskId: db.task!.id, authorAgentId: "token-1" };
    if (model === "taskArtifact" && method === "findUnique") return { id: "artifact-1", taskId: db.task!.id, createdByAgentId: "token-1", type: "other" };
    if (method === "findMany" || method === "groupBy") return [];
    if (method === "count") return 0;
    if (method === "aggregate") return { _sum: { sizeBytes: 0 }, _count: 0 };
    if (method === "updateMany" || method === "deleteMany" || method === "createMany") return { count: 1 };
    if (method === "create" || method === "update") {
      return { ...(model === "task" ? db.task : {}), id: `${model}-new`, ...args?.data, attachments: [], artifacts: [], comments: [] };
    }
    return null;
  };
  const models = new Map<string, unknown>();
  const prisma: Record<string, unknown> = new Proxy({}, {
    get(_target, name: string) {
      if (name === "then") return undefined;
      if (name === "$transaction") {
        return async (work: (tx: unknown) => unknown) => {
          if (db.roleInTransaction) db.projectRole = db.roleInTransaction;
          return work(prisma);
        };
      }
      // Row locks of the guarded writes: every locked row exists.
      if (name === "$queryRaw") return async () => [{ id: "row" }];
      if (name.startsWith("$")) return async () => 1;
      if (!models.has(name)) {
        models.set(name, new Proxy({}, {
          get: (_model, method: string) => async (args?: { data?: Record<string, unknown> }) => {
            if (WRITES.has(method)) db.writes.push(`${name}.${method}`);
            return answer(name, method, args);
          },
        }));
      }
      return models.get(name);
    },
  });
  return { prisma };
});

vi.mock("../../src/services/grounding-route-context.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/services/grounding-route-context.js")>(),
  selectGroundingRouteContext: vi.fn().mockResolvedValue({ mode: "UNPROVISIONED" }),
}));
vi.mock("../../src/services/audit.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/services/audit.js")>(),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

const findDelegationUserMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/github-delegation.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/services/github-delegation.js")>(),
  findDelegationUser: findDelegationUserMock,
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
import { githubRouter } from "../../src/routes/github.js";

const PROJECT_ID = "11111111-1111-1111-1111-111111111111";
const TASK_ID = "00000000-0000-0000-0000-000000000001";
const READ_ONLY = "Requires write access (PROJECT_VIEWER is read-only)";
const NO_ACCESS = "Access denied to this project";

const FOREIGN: Actor = {
  type: "agent",
  tokenId: "token-1",
  teamId: "team-2",
  userId: "creator",
  scopes: [
    "tasks:read",
    "tasks:create",
    "tasks:claim",
    "tasks:comment",
    "tasks:transition",
    "tasks:update",
    "github:pr_create",
    "github:pr_merge",
  ],
};
const SAME_TEAM: Actor = { ...FOREIGN, teamId: "team-1" };

type Route = {
  name: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  /** State of the task the route acts on. */
  task?: Record<string, unknown>;
  /** The route sends a request to GitHub once it is let through. */
  github?: boolean;
};

const task = `/tasks/${TASK_ID}`;
const workClaim = { status: "in_progress", claimedByAgentId: "token-1" };
const inReview = { status: "review", claimedByAgentId: "other-agent" };
const pr = { taskId: TASK_ID, owner: "acme", repo: "thing" };

const WRITE_ROUTES: Route[] = [
  { name: "task create", method: "POST", path: `/projects/${PROJECT_ID}/tasks`, body: { title: "T" } },
  { name: "task import", method: "POST", path: `/projects/${PROJECT_ID}/tasks/import`, body: { tasks: [{ title: "T" }] } },
  { name: "PATCH", method: "PATCH", path: task, body: { branchName: "feat/x" } },
  { name: "respec", method: "POST", path: `${task}/respec`, body: { description: "new text" }, task: { createdByAgentId: "token-1" } },
  { name: "creator-abandon", method: "POST", path: `${task}/creator-abandon`, body: {}, task: { createdByAgentId: "token-1" } },
  { name: "claim", method: "POST", path: `${task}/claim`, body: {} },
  { name: "start", method: "POST", path: `${task}/start`, body: {} },
  { name: "advance", method: "POST", path: `${task}/advance`, body: {}, task: workClaim },
  { name: "finish", method: "POST", path: `${task}/finish`, body: { result: "done" }, task: workClaim },
  {
    name: "submit-pr",
    method: "POST",
    path: `${task}/submit-pr`,
    body: { branchName: "feat/x", prUrl: "https://github.com/acme/thing/pull/9", prNumber: 9 },
    task: workClaim,
  },
  { name: "transition", method: "POST", path: `${task}/transition`, body: { status: "in_progress" } },
  { name: "review", method: "POST", path: `${task}/review`, body: { action: "approve" }, task: inReview },
  { name: "review claim", method: "POST", path: `${task}/review/claim`, body: {}, task: inReview },
  { name: "task merge", method: "POST", path: `${task}/merge`, body: {}, task: { ...inReview, prNumber: 9 }, github: true },
  { name: "comment create", method: "POST", path: `${task}/comments`, body: { content: "hi" } },
  { name: "comment delete", method: "DELETE", path: `${task}/comments/comment-1` },
  { name: "artifact create", method: "POST", path: `${task}/artifacts`, body: { type: "other", name: "a", content: "x" } },
  { name: "artifact delete", method: "DELETE", path: `${task}/artifacts/artifact-1` },
  {
    name: "PR create",
    method: "POST",
    path: "/github/pull-requests",
    body: { ...pr, head: "feat/x", title: "T" },
    task: workClaim,
    github: true,
  },
  { name: "PR merge", method: "POST", path: "/github/pull-requests/9/merge", body: pr, task: { ...inReview, prNumber: 9 }, github: true },
  { name: "PR comment", method: "POST", path: "/github/pull-requests/9/comments", body: { ...pr, body: "hi" }, github: true },
];

/** These only hand back a claim the caller holds, so read access is enough. */
const HAND_BACK_ROUTES: Route[] = [
  { name: "abandon", method: "POST", path: `${task}/abandon`, body: {}, task: workClaim },
  { name: "release", method: "POST", path: `${task}/release`, body: {}, task: workClaim },
  {
    name: "review release",
    method: "POST",
    path: `${task}/review/release`,
    body: {},
    task: { status: "review", reviewClaimedByAgentId: "token-1" },
  },
];

const CALLERS = [
  { name: "foreign-team token, creator PROJECT_VIEWER", actor: FOREIGN, role: "PROJECT_VIEWER", writes: false },
  { name: "foreign-team token, creator PROJECT_CONTRIBUTOR", actor: FOREIGN, role: "PROJECT_CONTRIBUTOR", writes: true },
  { name: "foreign-team token, creator PROJECT_ADMIN", actor: FOREIGN, role: "PROJECT_ADMIN", writes: true },
  { name: "same-team token", actor: SAME_TEAM, role: null, writes: true },
];

function makeApp(actor: Actor) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    c.set("groundingRemoteTargetGuard", null);
    await next();
  });
  app.route("/", taskRouter);
  app.route("/github", githubRouter);
  return app;
}

async function call(actor: Actor, route: Route) {
  if (actor.type === "agent") {
    db.token = { id: actor.tokenId, teamId: actor.teamId, createdById: actor.userId, scopes: actor.scopes, revokedAt: null, expiresAt: null };
  }
  db.task = {
    id: TASK_ID,
    projectId: PROJECT_ID,
    title: "T",
    description: "d",
    status: "open",
    statusVersion: 1,
    claimedByUserId: null,
    claimedByAgentId: null,
    reviewClaimedByUserId: null,
    reviewClaimedByAgentId: null,
    createdByAgentId: null,
    deliverableRepo: null,
    workflow: null,
    workflowId: null,
    blockedBy: [],
    attachments: [],
    artifacts: [],
    comments: [],
    project: {
      id: PROJECT_ID,
      teamId: "team-1",
      githubRepo: "acme/thing",
      governanceMode: "AUTONOMOUS",
      soloMode: true,
      requireDistinctReviewer: false,
      confidenceThreshold: 0,
      taskTemplate: null,
    },
    ...route.task,
  };
  const res = await makeApp(actor).request(route.path, {
    method: route.method,
    headers: { "Content-Type": "application/json" },
    ...(route.body === undefined ? {} : { body: JSON.stringify(route.body) }),
  });
  return { status: res.status, text: await res.text() };
}

const fetchMock = vi.fn();

beforeEach(() => {
  db.projectRole = null;
  db.roleInTransaction = null;
  db.writes = [];
  findDelegationUserMock.mockReset().mockResolvedValue({ userId: "u", login: "u", githubAccessToken: "t" });
  fetchMock.mockReset().mockImplementation(async (_url: string, init?: { method?: string }) =>
    new Response(
      JSON.stringify({ number: 9, id: 9, html_url: "https://github.com/acme/thing/pull/9", title: "T", merged: true, sha: "abc" }),
      { status: init?.method === "POST" ? 201 : 200 },
    ),
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(CALLERS)("write routes: $name", (caller) => {
  it.each(WRITE_ROUTES)(caller.writes ? "$name passes the write gate" : "$name answers 403 read-only", async (route) => {
    db.projectRole = caller.role;
    const res = await call(caller.actor, route);
    if (caller.writes) {
      expect(res.text).not.toContain(READ_ONLY);
      expect(res.text).not.toContain(NO_ACCESS);
      expect(res.status).toBeLessThan(500);
      if (route.github) expect(fetchMock).toHaveBeenCalled();
    } else {
      expect(res.status).toBe(403);
      expect(JSON.parse(res.text)).toMatchObject({ error: "forbidden", message: READ_ONLY });
      expect(db.writes).toEqual([]);
      expect(findDelegationUserMock).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });
});

describe("foreign-team token, creator PROJECT_VIEWER", () => {
  beforeEach(() => {
    db.projectRole = "PROJECT_VIEWER";
  });

  it("still reads the task", async () => {
    const res = await call(FOREIGN, { name: "read", method: "GET", path: task });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({ task: { id: TASK_ID } });
  });

  it.each(HAND_BACK_ROUTES)("$name still hands back a claim the token holds", async (route) => {
    const res = await call(FOREIGN, route);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(READ_ONLY);
  });
});

describe("creator-abandon rechecks the write tier under the lock", () => {
  const route = WRITE_ROUTES.find((r) => r.name === "creator-abandon")!;

  it("writes while the creator keeps PROJECT_CONTRIBUTOR", async () => {
    db.projectRole = "PROJECT_CONTRIBUTOR";
    const res = await call(FOREIGN, route);
    expect(res.status).toBe(200);
    expect(db.writes).toContain("task.updateMany");
  });

  it("refuses a creator lowered to PROJECT_VIEWER after the first check", async () => {
    db.projectRole = "PROJECT_CONTRIBUTOR";
    db.roleInTransaction = "PROJECT_VIEWER";
    const res = await call(FOREIGN, route);
    expect(res.status).toBe(403);
    expect(db.writes).toEqual([]);
  });
});
