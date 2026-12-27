/**
 * Route table for the write tier of agent tokens whose team does not own the
 * project: the project role of the user who created the token decides whether
 * the token may write. PROJECT_VIEWER is refused on every write route,
 * PROJECT_CONTRIBUTOR and PROJECT_ADMIN pass the gate, and a token of the
 * owning team writes whatever its creator's project role is.
 *
 * Runs the REAL team-access service over mocked membership rows. The write and
 * hand-back rows are driven twice: through the task and GitHub routers alone,
 * which pins their own gates, and with the Grounding routers that the app
 * mounts in front of them on the same paths, which is the answer a caller gets.
 * GitHub is a stubbed fetch, so no request leaves the process.
 *
 * Project sync and attachment delete are routes for signed-in users only; their
 * rows sit in the signed-in table, with the allowed roles beside it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";

const db = vi.hoisted(() => ({
  projectRole: null as string | null,
  /** When set, the creator's role changes to this as a transaction opens. */
  roleInTransaction: null as string | null,
  /** Whether the task is enrolled in external Grounding. */
  enrolled: false,
  task: null as Record<string, unknown> | null,
  /** The token row the locked write reads back for the calling agent. */
  token: null as Record<string, unknown> | null,
  /** Who uploaded the attachment the delete route acts on. */
  attachmentAuthor: "creator",
  writes: [] as string[],
}));

const unlinkMock = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  unlink: unlinkMock,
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
    if (model === "user" && method === "findUnique") return { id: "creator", githubAccessToken: "gho_stored" };
    if (model === "taskAttachment" && method === "findUnique") {
      return { id: "attachment-1", taskId: db.task!.id, createdByUserId: db.attachmentAuthor, url: "/uploads/notes.txt", name: "notes.txt" };
    }
    if ((model === "groundingCohort" || model === "groundingBinding") && method === "findUnique") {
      return db.enrolled ? { taskId: db.task!.id, projectId: db.task!.projectId, mode: "EXTERNAL_V1", reservationId: null } : null;
    }
    // Authored by the calling token and by the signed-in user, so only the write gate can refuse either.
    if (model === "comment" && method === "findUnique") return { id: "comment-1", taskId: db.task!.id, authorAgentId: "token-1", authorUserId: "creator" };
    if (model === "taskArtifact" && method === "findUnique") return { id: "artifact-1", taskId: db.task!.id, createdByAgentId: "token-1", createdByUserId: "creator", type: "other" };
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
  selectGroundingRouteContext: vi.fn(async () => ({ mode: db.enrolled ? "EXTERNAL_V1" : "UNPROVISIONED" })),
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
import { projectRouter } from "../../src/routes/projects.js";
import { createGroundingTaskCompletionRouter } from "../../src/routes/grounding-task-completion.js";
import { createGroundingDirectTaskRouter } from "../../src/routes/grounding-direct-tasks.js";
import { createGroundingCreationRouter } from "../../src/routes/grounding-creation.js";
import { prisma } from "../../src/lib/prisma.js";

const PROJECT_ID = "11111111-1111-1111-1111-111111111111";
const TASK_ID = "00000000-0000-0000-0000-000000000001";
const READ_ONLY = "Requires write access (PROJECT_VIEWER is read-only)";
const NO_ACCESS = "Access denied to this project";
/** The completion router's refusal for finish, merge and abandon. */
const NO_WRITE = "No write access to this project";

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
const SIGNED_IN: Actor = { type: "human", userId: "creator" };

type Route = {
  name: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  /** State of the task the route acts on. */
  task?: Record<string, unknown>;
  /** The route sends a request to GitHub once it is let through. */
  github?: boolean;
  /** The completion router answers this path ahead of the task router. */
  completion?: boolean;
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
  { name: "finish", method: "POST", path: `${task}/finish`, body: { result: "done" }, task: workClaim, completion: true },
  { name: "abandon", method: "POST", path: `${task}/abandon`, body: {}, task: workClaim, completion: true },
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
  { name: "task merge", method: "POST", path: `${task}/merge`, body: {}, task: { ...inReview, prNumber: 9 }, github: true, completion: true },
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

/**
 * Releasing needs read access only. Abandon needs write access; its enrolled
 * case is here, its other cases are rows of the write table.
 */
const HAND_BACK_ROUTES: (Route & { enrolled: boolean; status: number })[] = [
  ...[false, true].flatMap((enrolled) => [
    { name: "release", method: "POST" as const, path: `${task}/release`, body: {}, task: workClaim, enrolled, status: 200 },
    {
      name: "review release",
      method: "POST" as const,
      path: `${task}/review/release`,
      body: {},
      task: { status: "review", reviewClaimedByAgentId: "token-1" },
      enrolled,
      status: 200,
    },
  ]),
  { name: "abandon", method: "POST", path: `${task}/abandon`, body: {}, task: workClaim, enrolled: true, status: 403 },
];

const byName = (name: string) => WRITE_ROUTES.find((r) => r.name === name)!;

const projectSync: Route = { name: "project sync", method: "POST", path: `/projects/${PROJECT_ID}/sync` };
const attachmentDelete: Route = { name: "attachment delete", method: "DELETE", path: `${task}/attachments/attachment-1` };

/** The same rows for a signed-in user, who holds the work claim where one is needed. */
const SIGNED_IN_ROUTES: Route[] = [
  { ...byName("finish"), task: { status: "in_progress", claimedByUserId: "creator" } },
  { ...byName("submit-pr"), task: { status: "in_progress", claimedByUserId: "creator" } },
  byName("comment delete"),
  byName("artifact delete"),
  projectSync,
  attachmentDelete,
];

const SYNC_WRITES = ["project.update", "board.create"];

/** The signed-in callers both user-only routes let through. */
const SIGNED_IN_ALLOWED = [
  { route: projectSync, role: "PROJECT_CONTRIBUTOR", author: "creator", writes: SYNC_WRITES },
  { route: projectSync, role: "PROJECT_ADMIN", author: "creator", writes: SYNC_WRITES },
  { route: attachmentDelete, role: "PROJECT_CONTRIBUTOR", author: "creator", writes: ["taskAttachment.delete"] },
  { route: attachmentDelete, role: "PROJECT_ADMIN", author: "someone-else", writes: ["taskAttachment.delete"] },
];

/** A signed-in user with no access to the project. */
const SIGNED_IN_STRANGERS = [
  { route: projectSync, message: "Access denied" },
  { route: attachmentDelete, message: NO_ACCESS },
];

/** An agent token is refused on both user-only routes, whatever its creator's project role. */
const AGENT_REFUSALS = [
  { route: projectSync, message: "Agents cannot trigger project sync" },
  { route: attachmentDelete, message: "Agents cannot delete attachments" },
];

/** Routes that check the write tier again on the locked row before they write. */
const LOCKED_WRITES: Route[] = [
  byName("creator-abandon"),
  byName("claim"),
  { ...byName("start"), name: "start of work" },
  { ...byName("start"), name: "start of a review", task: inReview },
  byName("review claim"),
];

const CALLERS = [
  { name: "foreign-team token, creator PROJECT_VIEWER", actor: FOREIGN, role: "PROJECT_VIEWER", writes: false },
  { name: "foreign-team token, creator PROJECT_CONTRIBUTOR", actor: FOREIGN, role: "PROJECT_CONTRIBUTOR", writes: true },
  { name: "foreign-team token, creator PROJECT_ADMIN", actor: FOREIGN, role: "PROJECT_ADMIN", writes: true },
  { name: "same-team token", actor: SAME_TEAM, role: null, writes: true },
];

const MOUNTS = [
  { mount: "task router alone", asApp: false },
  { mount: "app router order", asApp: true },
];

function makeApp(actor: Actor, asApp: boolean) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    c.set("groundingRemoteTargetGuard", null);
    await next();
  });
  if (asApp) {
    // The order of createApp without a Grounding capability, for the routers that share a path with these rows.
    app.route("/", createGroundingTaskCompletionRouter());
    app.route("/", createGroundingDirectTaskRouter());
    app.route("/", createGroundingCreationRouter(prisma));
  }
  app.route("/", projectRouter);
  app.route("/", taskRouter);
  app.route("/github", githubRouter);
  return app;
}

async function call(actor: Actor, route: Route, asApp = false) {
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
  const res = await makeApp(actor, asApp).request(route.path, {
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
  db.enrolled = false;
  db.attachmentAuthor = "creator";
  db.writes = [];
  unlinkMock.mockReset().mockResolvedValue(undefined);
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

function expectRefused(res: { status: number; text: string }, route: Route, asApp: boolean) {
  expect(res.status).toBe(403);
  expect(JSON.parse(res.text)).toMatchObject({ error: "forbidden", message: asApp && route.completion ? NO_WRITE : READ_ONLY });
  expect(db.writes).toEqual([]);
  expect(unlinkMock).not.toHaveBeenCalled();
  expect(findDelegationUserMock).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
}

describe.each(MOUNTS)("$mount", ({ asApp }) => {
  describe.each(CALLERS)("write routes: $name", (caller) => {
    it.each(WRITE_ROUTES)(caller.writes ? "$name passes the write gate" : "$name answers 403 read-only", async (route) => {
      db.projectRole = caller.role;
      const res = await call(caller.actor, route, asApp);
      if (caller.writes) {
        for (const refusal of [READ_ONLY, NO_ACCESS, NO_WRITE]) expect(res.text).not.toContain(refusal);
        expect(res.status).toBeLessThan(500);
        if (route.github) expect(fetchMock).toHaveBeenCalled();
      } else {
        expectRefused(res, route, asApp);
      }
    });
  });

  it.each(SIGNED_IN_ROUTES)("signed-in user with PROJECT_VIEWER: $name answers 403 read-only", async (route) => {
    db.projectRole = "PROJECT_VIEWER";
    expectRefused(await call(SIGNED_IN, route, asApp), route, asApp);
  });

  it.each(SIGNED_IN_ALLOWED)("signed-in user with $role: $route.name passes and writes", async ({ route, role, author, writes }) => {
    db.projectRole = role;
    db.attachmentAuthor = author;
    const res = await call(SIGNED_IN, route, asApp);
    expect(res.status).toBe(200);
    expect(db.writes).toEqual(writes);
    expect(unlinkMock).toHaveBeenCalledTimes(route === attachmentDelete ? 1 : 0);
  });

  it.each(SIGNED_IN_STRANGERS)("signed-in user without access: $route.name keeps its refusal", async ({ route, message }) => {
    const res = await call(SIGNED_IN, route, asApp);
    expect(res.status).toBe(403);
    expect(JSON.parse(res.text)).toMatchObject({ error: "forbidden", message });
    expect(db.writes).toEqual([]);
  });

  it.each(AGENT_REFUSALS)("an agent token is refused on $route.name before any role is read", async ({ route, message }) => {
    db.projectRole = "PROJECT_ADMIN";
    const res = await call(SAME_TEAM, route, asApp);
    expect(res.status).toBe(403);
    expect(JSON.parse(res.text)).toMatchObject({ message });
    expect(db.writes).toEqual([]);
    expect(unlinkMock).not.toHaveBeenCalled();
  });

  it.each(HAND_BACK_ROUTES)("foreign-team token, creator PROJECT_VIEWER: $name, enrolled $enrolled, answers $status", async (route) => {
    db.projectRole = "PROJECT_VIEWER";
    db.enrolled = route.enrolled;
    const res = await call(FOREIGN, route, asApp);
    expect(res.status).toBe(route.status);
    expect(db.writes.includes("task.updateMany")).toBe(route.status === 200);
  });
});

describe("foreign-team token, creator PROJECT_VIEWER", () => {
  it("still reads the task", async () => {
    db.projectRole = "PROJECT_VIEWER";
    const res = await call(FOREIGN, { name: "read", method: "GET", path: task });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({ task: { id: TASK_ID } });
  });
});

describe("the write tier is rechecked under the lock", () => {
  it.each(LOCKED_WRITES)("$name writes while the creator keeps PROJECT_CONTRIBUTOR", async (route) => {
    db.projectRole = "PROJECT_CONTRIBUTOR";
    const res = await call(FOREIGN, route);
    expect(res.status).toBe(200);
    expect(db.writes).toContain("task.updateMany");
  });

  it.each(LOCKED_WRITES)("$name refuses a creator lowered to PROJECT_VIEWER after the first check", async (route) => {
    db.projectRole = "PROJECT_CONTRIBUTOR";
    db.roleInTransaction = "PROJECT_VIEWER";
    const res = await call(FOREIGN, route);
    expect(res.status).toBe(403);
    expect(db.writes).toEqual([]);
  });
});
