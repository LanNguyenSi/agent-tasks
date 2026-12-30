/**
 * DB-backed test for the legacy POST /tasks/:id/review route.
 *
 * An agent decides a review here only while it holds the task's review lock, in
 * every governance mode; a human needs none. The table at the end crosses the
 * actor, the two claims, the modes and the actions.
 *
 * Approve lands the task in a terminal state of its own workflow and must
 * leave no claim behind: work claim and review lock are cleared in the same
 * write, as task_finish and the raw transition do. Request-changes keeps the
 * work claim (the author resumes) and clears only the review lock.
 *
 * The pinned workflow names its terminal state `shipped` and its review-like
 * state `qa`, so the terminal decision must come from the task's own workflow
 * and not from the literal `done`.
 */
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";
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

const accessMocks = vi.hoisted(() => ({
  hasProjectAccess: vi.fn().mockResolvedValue(true),
  hasProjectRole: vi.fn().mockResolvedValue(true),
  isProjectAdmin: vi.fn().mockResolvedValue(true),
  requireProjectWrite: vi.fn().mockResolvedValue(true),
  resolveTeamId: vi.fn().mockResolvedValue({ ok: true, teamId: "team-1" }),
  resolveTeamIdErrorBody: vi.fn(),
}));
vi.mock("../../src/services/team-access.js", () => accessMocks);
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
import { logAuditEvent } from "../../src/services/audit.js";
import { emitChangesRequestedSignal, emitTaskApprovedSignal } from "../../src/services/review-signal.js";

let store: Awaited<ReturnType<typeof groundingPostgres>>;
let db: PrismaClient;
let teamId: string;
let userId: string;
let agentTokenId: string;

const pinnedDefinition = {
  initialState: "todo",
  states: [
    { name: "todo", label: "Todo", terminal: false },
    { name: "doing", label: "Doing", terminal: false },
    { name: "qa", label: "QA", terminal: false },
    { name: "review", label: "Review", terminal: false },
    { name: "shipped", label: "Shipped", terminal: true },
  ],
  transitions: [
    { from: "todo", to: "doing" },
    { from: "todo", to: "review" },
    { from: "doing", to: "qa" },
    { from: "review", to: "doing" },
    { from: "qa", to: "shipped" },
  ],
};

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

function reviewer(id: string): Actor {
  const scopes = ["tasks:read", "tasks:claim", "tasks:transition", "tasks:update"];
  return { type: "agent", tokenId: id, teamId, userId, scopes };
}

let reviewerTokenId: string;

type Mode = "AUTONOMOUS" | "AWAITS_CONFIRMATION" | "REQUIRES_DISTINCT_REVIEWER";
/** Who holds a claim: the calling actor, the author, a third agent, or the human. */
type Holder = "caller" | "author" | "other" | "human" | null;

async function seedReviewTask(opts: {
  pinned: boolean;
  /** Without it the legacy flag requires a distinct reviewer. */
  mode?: Mode;
  claims?: Prisma.TaskUncheckedUpdateInput;
}) {
  const projectId = randomUUID();
  await db.project.create({ data: { id: projectId, teamId, name: "P", slug: randomUUID(), requireDistinctReviewer: true, governanceMode: opts.mode ?? null } });
  const workflow = opts.pinned
    ? await db.workflow.create({ data: { projectId, name: "pinned", isDefault: false, definition: pinnedDefinition } })
    : null;
  const taskId = randomUUID();
  await db.task.create({
    data: {
      id: taskId,
      projectId,
      title: `Task ${taskId.slice(0, 8)}`,
      description: "Seeded task.",
      status: opts.pinned ? "qa" : "review",
      workflowId: workflow?.id ?? null,
      createdByUserId: userId,
      claimedByAgentId: agentTokenId,
      claimedAt: new Date(),
      reviewClaimedByAgentId: reviewerTokenId,
      reviewClaimedAt: new Date(),
    },
  });
  if (opts.claims) await db.task.update({ where: { id: taskId }, data: opts.claims });
  return taskId;
}

async function review(taskId: string, action: "approve" | "request_changes") {
  const res = await makeApp(reviewer(reviewerTokenId)).request(`/tasks/${taskId}/review`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, comment: "ok" }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const rowOf = (taskId: string) => db.task.findUniqueOrThrow({ where: { id: taskId } });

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
  accessMocks.hasProjectAccess.mockResolvedValue(true);
  accessMocks.hasProjectRole.mockResolvedValue(true);
  accessMocks.isProjectAdmin.mockResolvedValue(true);
  accessMocks.requireProjectWrite.mockResolvedValue(true);

  userId = randomUUID();
  await db.user.create({ data: { id: userId, login: `u-${userId}` } });
  teamId = randomUUID();
  await db.team.create({ data: { id: teamId, name: "Review", slug: randomUUID() } });
  await db.teamMember.create({ data: { teamId, userId, role: "ADMIN" } });
  const scopes = ["tasks:read", "tasks:claim", "tasks:transition", "tasks:update"];
  agentTokenId = randomUUID();
  await db.agentToken.create({ data: { id: agentTokenId, teamId, createdById: userId, name: "author", tokenHash: randomUUID(), scopes } });
  reviewerTokenId = randomUUID();
  await db.agentToken.create({ data: { id: reviewerTokenId, teamId, createdById: userId, name: "reviewer", tokenHash: randomUUID(), scopes } });
});

describe("POST /tasks/:id/review", () => {
  it("approve on the built-in workflow clears the work claim and the review lock", async () => {
    const taskId = await seedReviewTask({ pinned: false });

    const { status } = await review(taskId, "approve");

    expect(status).toBe(200);
    const row = await rowOf(taskId);
    expect(row.status).toBe("done");
    expect(row.claimedByAgentId).toBeNull();
    expect(row.claimedByUserId).toBeNull();
    expect(row.claimedAt).toBeNull();
    expect(row.reviewClaimedByAgentId).toBeNull();
    expect(row.reviewClaimedByUserId).toBeNull();
    expect(row.reviewClaimedAt).toBeNull();
  });

  it("approve on a pinned workflow clears both claims when it lands in that workflow's terminal state", async () => {
    const taskId = await seedReviewTask({ pinned: true });

    const { status } = await review(taskId, "approve");

    expect(status).toBe(200);
    const row = await rowOf(taskId);
    expect(row.status).toBe("shipped");
    expect(row.claimedByAgentId).toBeNull();
    expect(row.claimedAt).toBeNull();
    expect(row.reviewClaimedByAgentId).toBeNull();
    expect(row.reviewClaimedAt).toBeNull();
  });

  it("request_changes keeps the work claim and clears only the review lock", async () => {
    const taskId = await seedReviewTask({ pinned: false });

    const { status } = await review(taskId, "request_changes");

    expect(status).toBe(200);
    const row = await rowOf(taskId);
    expect(row.status).toBe("in_progress");
    expect(row.claimedByAgentId).toBe(agentTokenId);
    expect(row.claimedAt).not.toBeNull();
    expect(row.reviewClaimedByAgentId).toBeNull();
    expect(row.reviewClaimedByUserId).toBeNull();
    expect(row.reviewClaimedAt).toBeNull();
  });
});

const MODES: Mode[] = ["AUTONOMOUS", "AWAITS_CONFIRMATION", "REQUIRES_DISTINCT_REVIEWER"];
const ACTIONS = ["approve", "request_changes"] as const;
/** The status each action writes on the built-in workflow. */
const LANDS = { approve: "done", request_changes: "in_progress" } as const;
const NO_LOCK = "An agent approves or requests changes only while it holds the review claim on this task. Take the review claim first";
const OWN_TASK = "Cannot review your own task";
const NO_REVIEW_LOCK = "nobody holds the review lock on this task. Take it with POST /tasks/:id/review/claim";
const WORKER_HOLDS_LOCK = "the review lock on this task is held by someone who worked on it";

interface LockRow {
  name: string;
  by: "agent" | "human";
  work: Holder;
  lock: Holder;
  status?: string;
  /** The answer where self-review is allowed, and under a distinct reviewer. */
  open: number;
  distinct: number;
  message?: string;
  /** The answer under a distinct reviewer, where it is another one. */
  distinctMessage?: string;
}

const LOCK_ROWS: LockRow[] = [
  { name: "an agent with the work claim and no lock", by: "agent", work: "caller", lock: null, open: 403, distinct: 403, message: NO_LOCK },
  { name: "an agent with no claim", by: "agent", work: "author", lock: null, open: 403, distinct: 403, message: NO_LOCK },
  { name: "an agent while another agent holds the lock", by: "agent", work: "author", lock: "other", open: 403, distinct: 403, message: NO_LOCK },
  { name: "an agent with the work claim while a human holds the lock", by: "agent", work: "caller", lock: "human", open: 403, distinct: 403, message: NO_LOCK },
  { name: "an agent with the lock", by: "agent", work: "author", lock: "caller", open: 200, distinct: 200 },
  { name: "an agent with both claims", by: "agent", work: "caller", lock: "caller", open: 200, distinct: 403, message: OWN_TASK },
  { name: "an agent with no lock on a task outside review", by: "agent", work: "caller", lock: null, status: "in_progress", open: 403, distinct: 403, message: NO_LOCK },
  { name: "an agent with the lock on a task outside review", by: "agent", work: "author", lock: "caller", status: "in_progress", open: 400, distinct: 400, message: "Task must be in review status" },
  { name: "a human with no claim", by: "human", work: "author", lock: null, open: 200, distinct: 403, message: NO_REVIEW_LOCK },
  { name: "a human with the work claim and no lock", by: "human", work: "caller", lock: null, open: 200, distinct: 403, message: OWN_TASK },
  { name: "a human while another agent holds the lock", by: "human", work: "author", lock: "other", open: 409, distinct: 409, message: "already being reviewed by another reviewer" },
  { name: "a human with the lock", by: "human", work: "author", lock: "caller", open: 200, distinct: 200 },
  { name: "a human while a worker of the task holds the lock", by: "human", work: "author", lock: "author", open: 409, distinct: 403, message: "already being reviewed by another reviewer", distinctMessage: WORKER_HOLDS_LOCK },
];

describe.each(LOCK_ROWS)("POST /tasks/:id/review by $name", (row) => {
  it.each(MODES.flatMap((mode) => ACTIONS.map((action) => ({ mode, action }))))("$mode, $action", async ({ mode, action }) => {
    const otherTokenId = randomUUID();
    await db.agentToken.create({ data: { id: otherTokenId, teamId, createdById: userId, name: "other", tokenHash: randomUUID(), scopes: [] } });
    const caller: Actor = row.by === "agent" ? reviewer(reviewerTokenId) : { type: "human", userId, teamId };
    const claim = (holder: Holder) => ({
      agent: holder === "author" ? agentTokenId : holder === "other" ? otherTokenId : holder === "caller" && row.by === "agent" ? reviewerTokenId : null,
      human: holder === "human" || (holder === "caller" && row.by === "human") ? userId : null,
    });
    const work = claim(row.work);
    const lock = claim(row.lock);
    const taskId = await seedReviewTask({
      pinned: false,
      mode,
      claims: {
        status: row.status ?? "review",
        claimedByAgentId: work.agent,
        claimedByUserId: work.human,
        reviewClaimedByAgentId: lock.agent,
        reviewClaimedByUserId: lock.human,
        reviewClaimedAt: row.lock ? new Date() : null,
      },
    });
    const before = await rowOf(taskId);

    const res = await makeApp(caller).request(`/tasks/${taskId}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, comment: "ok" }),
    });

    const answer = await res.text();
    const code = mode === "REQUIRES_DISTINCT_REVIEWER" ? row.distinct : row.open;
    expect(res.status, answer).toBe(code);
    if (code === 200) {
      expect((await rowOf(taskId)).status).toBe(LANDS[action]);
      return;
    }
    const message = (mode === "REQUIRES_DISTINCT_REVIEWER" && row.distinctMessage) || row.message;
    if (message) expect(answer).toContain(message);
    expect(await rowOf(taskId)).toEqual(before);
    expect(await db.comment.count({ where: { taskId } })).toBe(0);
    expect(logAuditEvent).not.toHaveBeenCalled();
    expect(emitTaskApprovedSignal).not.toHaveBeenCalled();
    expect(emitChangesRequestedSignal).not.toHaveBeenCalled();
  });
});
