/**
 * DB-backed tests for POST /tasks/pickup (the MCP task_pickup verb) against
 * what POST /tasks/:id/start answers the same caller.
 *
 * Work pool: a task can sit in the initial state with no work claim and a
 * review lock still set. Under a distinct-reviewer project task_start refuses
 * the review holder on it with a 409, so the pool must not offer it back to
 * that holder; otherwise the agent loops pickup -> start -> 409. Other
 * callers, other governance modes and the holder's other tasks are unaffected.
 *
 * The work pool also leaves out a task whose own workflow gives a work start
 * nowhere to go: task_start refuses it, and offering it would hide every later
 * task.
 *
 * Review pool: the pool offers a task in review when task_start would let the
 * caller claim the review. Who created the task is not part of that rule: the
 * distinct-reviewer gate looks at the work claimant only. A live merge
 * reservation keeps the task out of the pool, as it blocks the review claim.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";
import { MERGE_RESERVATION_TTL_MS } from "../../src/services/task-merge-reservation.js";
import { groundingPostgres } from "../helpers/grounding-postgres.js";

const shared = vi.hoisted(() => ({ db: undefined as PrismaClient | undefined }));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, key) => {
        if (!shared.db) throw new Error("test database not connected");
        const value = Reflect.get(shared.db, key);
        return typeof value === "function" ? value.bind(shared.db) : value;
      },
    },
  ),
}));

vi.mock("../../src/services/audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/audit.js")>()),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/review-signal.js", () => ({
  emitReviewSignal: vi.fn().mockResolvedValue(undefined),
  emitChangesRequestedSignal: vi.fn().mockResolvedValue(undefined),
  emitTaskApprovedSignal: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/task-signal.js", () => ({
  emitTaskAvailableSignal: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/force-transition-signal.js", () => ({
  emitForceTransitionedSignal: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/self-merge-notice.js", () => ({
  emitSelfMergeNoticeIfApplicable: vi.fn().mockResolvedValue(0),
}));
vi.mock("../../src/services/github-merge.js", () => ({ performPrMerge: vi.fn() }));
vi.mock("../../src/services/github-delegation.js", () => ({
  findDelegationUser: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../src/services/board-default.js", () => ({
  ensureDefaultBoardForProject: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/grounding-client.js", () => ({
  getGroundingClient: () => ({
    start: vi.fn().mockResolvedValue(null),
    getLedgerSummary: vi.fn().mockResolvedValue({ entryCount: 0 }),
  }),
  RealGroundingClient: class {},
  NullGroundingClient: class {},
  __resetGroundingClientCacheForTests: () => {},
}));

import { taskRouter } from "../../src/routes/tasks.js";

let store: Awaited<ReturnType<typeof groundingPostgres>>;
let db: PrismaClient;
let teamId: string;
let projectId: string;
let adminId: string;
let holder: Actor; // agent holding the review lock
let other: Actor; // a distinct agent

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

const pickup = (actor: Actor) => makeApp(actor).request("/tasks/pickup", { method: "POST" });
const start = (actor: Actor, taskId: string) => makeApp(actor).request(`/tasks/${taskId}/start`, { method: "POST" });

async function seedAgent(): Promise<Actor> {
  const scopes = ["tasks:read", "tasks:claim", "tasks:transition"];
  const tokenId = randomUUID();
  await db.agentToken.create({
    data: { id: tokenId, teamId, createdById: adminId, name: `agent-${tokenId.slice(0, 8)}`, tokenHash: tokenId, scopes },
  });
  return { type: "agent", tokenId, teamId, userId: adminId, scopes };
}

async function seedProject(governanceMode: "REQUIRES_DISTINCT_REVIEWER" | "AUTONOMOUS" | null, requireDistinctReviewer: boolean, soloMode: boolean) {
  const id = randomUUID();
  await db.project.create({ data: { id, teamId, name: governanceMode ?? "LEGACY", slug: randomUUID(), governanceMode, requireDistinctReviewer, soloMode } });
  return id;
}

async function seedTask(overrides: Record<string, unknown> = {}, inProject = projectId) {
  const id = randomUUID();
  await db.task.create({
    data: { id, projectId: inProject, title: `Task ${id.slice(0, 8)}`, description: "d", status: "open", createdByUserId: adminId, ...overrides },
  });
  return id;
}

const reviewLockedBy = (actor: Actor) => ({
  reviewClaimedByAgentId: actor.type === "agent" ? actor.tokenId : null,
  reviewClaimedAt: new Date(),
});

beforeAll(async () => {
  store = await groundingPostgres();
  db = store.db;
  shared.db = db;
}, 60000);

afterAll(async () => {
  if (store) await store.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  adminId = randomUUID();
  await db.user.create({ data: { id: adminId, login: `admin-${adminId}`, name: "admin" } });
  teamId = randomUUID();
  await db.team.create({ data: { id: teamId, name: "Pickup", slug: randomUUID() } });
  await db.teamMember.create({ data: { teamId, userId: adminId, role: "ADMIN" } });
  projectId = await seedProject("REQUIRES_DISTINCT_REVIEWER", true, false);
  holder = await seedAgent();
  other = await seedAgent();
});

describe("POST /tasks/pickup work pool against Postgres", () => {
  it("does not offer a task whose review lock the caller holds under a distinct-reviewer project", async () => {
    const taskId = await seedTask(reviewLockedBy(holder));
    // The route the pool must agree with: task_start refuses this very caller.
    expect((await start(holder, taskId)).status).toBe(409);

    const res = await pickup(holder);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: "idle" });
  });

  it("offers the holder the next task instead, and the locked task to another caller", async () => {
    const lockedId = await seedTask({ ...reviewLockedBy(holder), createdAt: new Date("2026-01-01T00:00:00Z") }, projectId);
    const freeId = await seedTask({ createdAt: new Date("2026-01-02T00:00:00Z") }, projectId);

    const mine = await (await pickup(holder)).json();
    expect(mine.kind).toBe("work");
    expect(mine.task.id).toBe(freeId);

    const theirs = await pickup(other);
    const body = await theirs.json();
    expect(body.kind).toBe("work");
    expect([lockedId, freeId]).toContain(body.task.id);
    expect((await start(other, lockedId)).status).toBe(200);
  });

  it("still offers the task to a caller who does not hold the review lock", async () => {
    const taskId = await seedTask(reviewLockedBy(holder));
    const body = await (await pickup(other)).json();
    expect(body.kind).toBe("work");
    expect(body.task.id).toBe(taskId);
  });

  it("still offers the task to the review holder when the project permits self-review", async () => {
    const autonomous = await seedProject("AUTONOMOUS", false, true);
    const taskId = await seedTask(reviewLockedBy(holder), autonomous);
    const body = await (await pickup(holder)).json();
    expect(body.kind).toBe("work");
    expect(body.task.id).toBe(taskId);
    expect((await start(holder, taskId)).status).toBe(200);
  });

  it("falls back to the legacy flags when the project has no governance mode", async () => {
    const legacy = await seedProject(null, true, false);
    const taskId = await seedTask(reviewLockedBy(holder), legacy);
    expect((await start(holder, taskId)).status).toBe(409);

    const res = await pickup(holder);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: "idle" });
  });
});

const agentId = (actor: Actor) => (actor.type === "agent" ? actor.tokenId : null);

type ReviewRow = {
  name: string;
  mode: "REQUIRES_DISTINCT_REVIEWER" | "AUTONOMOUS";
  task: (caller: Actor, worker: Actor) => Record<string, unknown>;
  pickup: "offered" | "already_claimed" | "idle";
  start: number;
};

// The caller is `holder`, the other agent `other`. The review pool excludes a
// task with a live merge reservation and one whose review claim task_start
// refuses the caller under the distinct-reviewer rule. A caller that
// holds the work claim of a task in review has an active claim, so task_pickup
// answers 409 already_claimed before any pool is read, in every governance mode.
// task_start excludes the task itself from that
// wall and decides by the distinct-reviewer gate alone: 403 where the project
// requires a distinct reviewer, 200 where it allows self-review. That is why the
// last claimant row pairs a pickup 409 with a start 200.
const REVIEW_ROWS: ReviewRow[] = [
  {
    name: "created by the caller, claimed by another agent",
    mode: "REQUIRES_DISTINCT_REVIEWER",
    task: (caller, worker) => ({ createdByAgentId: agentId(caller), claimedByAgentId: agentId(worker) }),
    pickup: "offered",
    start: 200,
  },
  {
    name: "claimed by the caller, distinct reviewer required",
    mode: "REQUIRES_DISTINCT_REVIEWER",
    task: (caller) => ({ claimedByAgentId: agentId(caller) }),
    pickup: "already_claimed",
    start: 403,
  },
  {
    name: "claimed by the caller, project allows self-review (pickup is stopped by the claim wall, start allows it)",
    mode: "AUTONOMOUS",
    task: (caller) => ({ claimedByAgentId: agentId(caller) }),
    pickup: "already_claimed",
    start: 200,
  },
  {
    name: "created by a human, claimed by another agent",
    mode: "REQUIRES_DISTINCT_REVIEWER",
    task: (_caller, worker) => ({ claimedByAgentId: agentId(worker) }),
    pickup: "offered",
    start: 200,
  },
  {
    name: "claimed by a human",
    mode: "REQUIRES_DISTINCT_REVIEWER",
    task: () => ({ claimedByUserId: adminId }),
    pickup: "offered",
    start: 200,
  },
  {
    name: "nobody holds the claim and nobody is recorded as having worked on it",
    mode: "REQUIRES_DISTINCT_REVIEWER",
    task: () => ({}),
    pickup: "idle",
    start: 403,
  },
  {
    name: "nobody holds the claim or is recorded, project allows self-review",
    mode: "AUTONOMOUS",
    task: () => ({}),
    pickup: "offered",
    start: 200,
  },
  {
    name: "nobody holds the claim, another agent is recorded",
    mode: "REQUIRES_DISTINCT_REVIEWER",
    task: (_caller, worker) => ({ workActors: [`agent:${agentId(worker)}`] }),
    pickup: "offered",
    start: 200,
  },
  {
    name: "the caller worked on it before another agent claimed it",
    mode: "REQUIRES_DISTINCT_REVIEWER",
    task: (caller, worker) => ({ workActors: [`agent:${agentId(caller)}`], claimedByAgentId: agentId(worker) }),
    pickup: "idle",
    start: 403,
  },
  {
    name: "the caller worked on it, project allows self-review",
    mode: "AUTONOMOUS",
    task: (caller) => ({ workActors: [`agent:${agentId(caller)}`] }),
    pickup: "offered",
    start: 200,
  },
  {
    name: "live merge reservation: not offered, task_start answers merge_in_progress",
    mode: "REQUIRES_DISTINCT_REVIEWER",
    task: (_caller, worker) => ({ claimedByAgentId: agentId(worker), mergeReservedByAgentId: agentId(worker), mergeReservedAt: new Date() }),
    pickup: "idle",
    start: 409,
  },
  {
    name: "lapsed merge reservation: offered, task_start accepts the review claim",
    mode: "REQUIRES_DISTINCT_REVIEWER",
    task: (_caller, worker) => ({
      claimedByAgentId: agentId(worker),
      mergeReservedByAgentId: agentId(worker),
      mergeReservedAt: new Date(Date.now() - MERGE_RESERVATION_TTL_MS - 60_000),
    }),
    pickup: "offered",
    start: 200,
  },
];

describe("POST /tasks/pickup review pool against Postgres", () => {
  it.each(REVIEW_ROWS)("$name: pickup $pickup, task_start answers $start", async (row) => {
    const project = await seedProject(row.mode, row.mode === "REQUIRES_DISTINCT_REVIEWER", row.mode === "AUTONOMOUS");
    const taskId = await seedTask({ status: "review", ...row.task(holder, other) }, project);

    const res = await pickup(holder);
    if (row.pickup === "offered") {
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.kind).toBe("review");
      expect(body.task.id).toBe(taskId);
    } else if (row.pickup === "idle") {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ kind: "idle" });
    } else {
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("already_claimed");
    }
    expect((await start(holder, taskId)).status).toBe(row.start);
  });

  it("offers the task the caller created ahead of an older, lower-ranked one (priority, then age)", async () => {
    const worker = { claimedByAgentId: agentId(other) };
    await seedTask({ status: "review", ...worker, priority: "LOW", createdAt: new Date("2026-01-01T00:00:00Z") });
    const ownHigh = await seedTask({ status: "review", ...worker, priority: "HIGH", createdAt: new Date("2026-01-02T00:00:00Z"), createdByAgentId: agentId(holder) });
    const body = await (await pickup(holder)).json();
    expect(body.kind).toBe("review");
    expect(body.task.id).toBe(ownHigh);
  });
});

/** A workflow definition from "from>to" edges out of its states; `done` and `cancelled` are terminal. */
const definition = (...edges: string[]) => ({
  initialState: "open",
  states: ["open", "in_progress", "done", "cancelled"].map((name) => ({ name, label: name, terminal: name === "done" || name === "cancelled" })),
  transitions: edges.map((edge) => {
    const [from, to] = edge.split(">");
    return { from, to };
  }),
});
const ORDINARY = definition("open>in_progress", "in_progress>done");
const ALL_ENDING = definition("open>done", "open>cancelled", "in_progress>done");
const NO_START_EDGE = definition("in_progress>done");

type StartRow = {
  name: string;
  /** The project's default rows, oldest first. */
  defaults?: unknown[];
  /** The workflow the task is pinned to. */
  pinned?: unknown;
  /** A workflow of the project that is neither its default nor pinned. */
  other?: unknown;
  offered: boolean;
  /** What task_start answers on the task; absent where it cannot read the workflow. */
  start?: number;
};

const START_ROWS: StartRow[] = [
  { name: "built-in workflow", offered: true, start: 200 },
  { name: "a workflow that ends the task, neither default nor pinned", other: ALL_ENDING, offered: true, start: 200 },
  { name: "project default: every start edge ends the task", defaults: [ALL_ENDING], offered: false, start: 409 },
  { name: "project default: no start edge", defaults: [NO_START_EDGE], offered: false, start: 409 },
  { name: "project default: an ending edge listed before a working one", defaults: [definition("open>cancelled", "open>in_progress")], offered: true, start: 200 },
  { name: "pinned: every start edge ends the task", pinned: ALL_ENDING, offered: false, start: 409 },
  { name: "pinned: no start edge", pinned: NO_START_EDGE, offered: false, start: 409 },
  { name: "pinned that ends the task over an ordinary default", defaults: [ORDINARY], pinned: ALL_ENDING, offered: false, start: 409 },
  { name: "ordinary pinned over a default that ends the task", defaults: [ALL_ENDING], pinned: ORDINARY, offered: true, start: 200 },
  { name: "two default rows, the older one is ordinary", defaults: [ORDINARY, ALL_ENDING], offered: true, start: 200 },
  { name: "two default rows, the older one ends the task", defaults: [ALL_ENDING, ORDINARY], offered: false, start: 409 },
  { name: "stored start edge into backlog, which is dropped on read", defaults: [definition("open>backlog", "open>done")], offered: false, start: 409 },
  { name: "a definition that cannot be read", pinned: {}, offered: true },
];

async function seedWorkflow(inProject: string, stored: unknown, isDefault: boolean, createdAt = new Date()) {
  const id = randomUUID();
  await db.workflow.create({ data: { id, projectId: inProject, name: "w", isDefault, definition: stored as object, createdAt } });
  return id;
}

describe("POST /tasks/pickup work pool and the start edges of a task's workflow", () => {
  it.each(START_ROWS)("$name: offered $offered", async ({ defaults = [], pinned, other: unused, offered, start: startStatus }) => {
    const subjectProject = await seedProject("AUTONOMOUS", false, true);
    if (unused !== undefined) await seedWorkflow(subjectProject, unused, false);
    for (const [index, stored] of defaults.entries()) await seedWorkflow(subjectProject, stored, true, new Date(Date.UTC(2026, 0, index + 1)));
    const workflowId = pinned === undefined ? null : await seedWorkflow(subjectProject, pinned, false);
    const subject = await seedTask({ workflowId, createdAt: new Date("2026-01-01T00:00:00Z") }, subjectProject);
    // An ordinary task in another project, behind the subject in the pool.
    const next = await seedTask({ createdAt: new Date("2026-01-02T00:00:00Z") });

    const res = await pickup(holder);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.kind).toBe("work");
    expect(body.task.id).toBe(offered ? subject : next);
    if (startStatus !== undefined) expect((await start(holder, subject)).status).toBe(startStatus);
  });

  it("skips every unstartable task of a mixed pool, pinned and by project default", async () => {
    const byDefault = await seedProject("AUTONOMOUS", false, true);
    await seedWorkflow(byDefault, ALL_ENDING, true);
    const pinnedId = await seedWorkflow(projectId, NO_START_EDGE, false);
    const at = (day: number) => ({ createdAt: new Date(Date.UTC(2026, 0, day)) });
    await seedTask(at(1), byDefault);
    await seedTask({ ...at(2), workflowId: pinnedId });
    const rescued = await seedTask({ ...at(3), workflowId: await seedWorkflow(byDefault, ORDINARY, false) }, byDefault);

    const body = await (await pickup(holder)).json();
    expect(body.kind).toBe("work");
    expect(body.task.id).toBe(rescued);

    await db.task.delete({ where: { id: rescued } });
    expect(await (await pickup(holder)).json()).toEqual({ kind: "idle" });
  });
});
