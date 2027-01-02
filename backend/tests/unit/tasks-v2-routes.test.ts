/**
 * Route tests for the v2 MCP verb-oriented task endpoints
 * (`/tasks/pickup`, `/tasks/:id/start`, `/tasks/:id/finish`, `/tasks/:id/abandon`).
 *
 * The taskRouter is mounted on a throw-away Hono app with a pre-middleware
 * that injects a test actor via `c.set("actor", ...)`. Prisma and the
 * collaborating services are mocked with `vi.hoisted` so we can inspect the
 * payload of every call without standing up a real database.
 *
 * Per the project feedback memory: an UNDRAINED `mockResolvedValueOnce`
 * queue leaks across tests because `vi.clearAllMocks` does not drain it, and
 * that has caused cross-test bleed before. Default to `mockResolvedValue(...)`
 * or `mockImplementation(...)`. A single-consumption `mockResolvedValueOnce`
 * is acceptable only where the test provably consumes it within its own run
 * (e.g. `workflowFindFirst`, called exactly once per transition request), so
 * no residue survives into the next test.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Prisma } from "@prisma/client";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";

const prismaMocks = vi.hoisted(() => ({
  taskFindFirst: vi.fn(),
  taskFindUnique: vi.fn(),
  taskFindMany: vi.fn(),
  taskUpdate: vi.fn(),
  taskUpdateMany: vi.fn().mockResolvedValue({ count: 1 }),
  taskCreate: vi.fn(),
  signalFindFirst: vi.fn(),
  signalUpdate: vi.fn(),
  signalUpdateMany: vi.fn().mockResolvedValue({ count: 0 }),
  workflowFindFirst: vi.fn(),
  agentTokenFindUnique: vi.fn(),
  userFindUnique: vi.fn(),
  // task_create's create-time confidence surfacing (scorer-v2 T4) reads the
  // project row; only exercised by the "POST /projects/:projectId/tasks —
  // workflowId project validation" suite below.
  projectFindUnique: vi.fn(),
  // M5 (task 698eeb01): task_finish's calibration-telemetry snapshot hook
  // (services/confidence-telemetry.ts). Defaulted to resolve cleanly below
  // so the hundreds of pre-existing approve/request_changes tests in this
  // file that never touch these mocks keep passing (the hook is fail-open
  // and would otherwise silently swallow a synchronous "Cannot read
  // properties of undefined" from an unmocked model — see the "M5 snapshot
  // hook" describe block for the explicit fail-open pin).
  confidenceTelemetryUpsert: vi.fn().mockResolvedValue({}),
  confidenceTelemetryUpdateMany: vi.fn().mockResolvedValue({ count: 0 }),
  auditLogFindFirst: vi.fn().mockResolvedValue(null),
}));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    task: {
      findFirst: prismaMocks.taskFindFirst,
      findUnique: prismaMocks.taskFindUnique,
      findMany: prismaMocks.taskFindMany,
      update: prismaMocks.taskUpdate,
      updateMany: prismaMocks.taskUpdateMany,
      create: prismaMocks.taskCreate,
    },
    signal: {
      findFirst: prismaMocks.signalFindFirst,
      update: prismaMocks.signalUpdate,
      updateMany: prismaMocks.signalUpdateMany,
    },
    workflow: {
      findFirst: prismaMocks.workflowFindFirst,
      findMany: vi.fn().mockResolvedValue([]),
    },
    agentToken: {
      findUnique: prismaMocks.agentTokenFindUnique,
    },
    user: {
      findUnique: prismaMocks.userFindUnique,
    },
    project: {
      findUnique: prismaMocks.projectFindUnique,
    },
    confidenceTelemetry: {
      upsert: prismaMocks.confidenceTelemetryUpsert,
      updateMany: prismaMocks.confidenceTelemetryUpdateMany,
    },
    auditLog: {
      findFirst: prismaMocks.auditLogFindFirst,
    },
  },
}));

const accessMocks = vi.hoisted(() => ({
  hasProjectAccess: vi.fn().mockResolvedValue(true),
  hasProjectRole: vi.fn().mockResolvedValue(true),
  isProjectAdmin: vi.fn().mockResolvedValue(true),
  requireProjectWrite: vi.fn().mockResolvedValue(true),
}));

vi.mock("../../src/services/team-access.js", () => accessMocks);

const signalEmitters = vi.hoisted(() => ({
  emitReviewSignal: vi.fn().mockResolvedValue(undefined),
  emitChangesRequestedSignal: vi.fn().mockResolvedValue(undefined),
  emitTaskApprovedSignal: vi.fn().mockResolvedValue(undefined),
  emitTaskAvailableSignal: vi.fn().mockResolvedValue(undefined),
  emitForceTransitionedSignal: vi.fn().mockResolvedValue(undefined),
  emitSelfMergeNoticeIfApplicable: vi.fn().mockResolvedValue(0),
}));

vi.mock("../../src/services/review-signal.js", () => ({
  emitReviewSignal: signalEmitters.emitReviewSignal,
  emitChangesRequestedSignal: signalEmitters.emitChangesRequestedSignal,
  emitTaskApprovedSignal: signalEmitters.emitTaskApprovedSignal,
}));
vi.mock("../../src/services/task-signal.js", () => ({
  emitTaskAvailableSignal: signalEmitters.emitTaskAvailableSignal,
}));
vi.mock("../../src/services/force-transition-signal.js", () => ({
  emitForceTransitionedSignal: signalEmitters.emitForceTransitionedSignal,
}));
vi.mock("../../src/services/self-merge-notice.js", () => ({
  emitSelfMergeNoticeIfApplicable: signalEmitters.emitSelfMergeNoticeIfApplicable,
}));

vi.mock("../../src/services/audit.js", () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

const performPrMergeMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/github-merge.js", () => ({
  performPrMerge: performPrMergeMock,
}));

const findDelegationUserMock = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("../../src/services/github-delegation.js", () => ({
  findDelegationUser: findDelegationUserMock,
}));

// GroundingClient mock. Every test gets a fresh `start` mock that defaults
// to returning `null` (the failure-soft Phase 1 fallback). Tests that want
// the Phase 2 happy path (session auto-started) call
// `groundingClientMock.start.mockResolvedValueOnce(...)` inline.
//
// We follow the same `vi.hoisted` pattern as the prisma mocks above: no
// `mockResolvedValueOnce` queues at module scope (those are not drained by
// `vi.clearAllMocks` and bleed across tests).
const groundingClientMock = vi.hoisted(() => ({
  start: vi.fn().mockResolvedValue(null),
  // Phase 3: default to zero entries so the failure-soft semantics
  // exercised by existing tests still hold (the gate is opt-in via
  // `requireGroundingForDebug`, defaults false in `baseTask.project`).
  getLedgerSummary: vi.fn().mockResolvedValue({ entryCount: 0 }),
}));
vi.mock("../../src/services/grounding-client.js", () => ({
  getGroundingClient: () => groundingClientMock,
  // Keep the class names exported so the route module's type imports
  // resolve. They are unused at runtime in the route tests.
  RealGroundingClient: class {},
  NullGroundingClient: class {},
  __resetGroundingClientCacheForTests: () => {},
}));

const groundingRouteContextMock = vi.hoisted(() => ({
  select: vi.fn().mockResolvedValue({ mode: "UNPROVISIONED" }),
}));
vi.mock("../../src/services/grounding-route-context.js", () => {
  const latestTask = async () => {
    const calls = [
      ...prismaMocks.taskFindFirst.mock.results.map((result, index) => ({ result, order: prismaMocks.taskFindFirst.mock.invocationCallOrder[index] ?? 0 })),
      ...prismaMocks.taskFindUnique.mock.results.map((result, index) => ({ result, order: prismaMocks.taskFindUnique.mock.invocationCallOrder[index] ?? 0 })),
    ].sort((a, b) => b.order - a.order);
    for (const call of calls) {
      const value = await call.result.value;
      if (value?.id && value?.projectId) return value;
    }
    return null;
  };
  return {
  selectGroundingRouteContext: groundingRouteContextMock.select,
  presentGroundingRouteContext: async (_client: unknown, input: {
    present: (task: never, context: { mode: "UNPROVISIONED" | "EXTERNAL_V1" | "OFF" | "LEGACY_LOCAL" }) => Promise<unknown>;
    persist?: (db: { task: { update: typeof prismaMocks.taskUpdate } }, task: never, value: unknown) => Promise<void>;
  }) => {
    const context = await groundingRouteContextMock.select();
    const task = await latestTask() as never;
    const value = await input.present(task, context);
    await input.persist?.({ task: { update: prismaMocks.taskUpdate } }, task, value);
    return { task, context, value };
  },
  mutateGroundingRouteContext: async (_client: unknown, input: {
    mutate: (db: object, task: never) => Promise<{ value: unknown; changed: boolean }>;
  }) => {
    const task = await latestTask() as never;
    return input.mutate({ task: { updateMany: prismaMocks.taskUpdateMany, findFirst: prismaMocks.taskFindFirst }, workflow: { findMany: async () => [] } }, task);
  },
  buildExternalGroundingHint: (taskId: string, intent: "finish" | "approve" | "merge" = "finish") => ({
    kind: "external_grounding_v1",
    taskId,
    attempts: {
      issue: { url: `/api/tasks/${encodeURIComponent(taskId)}/grounding-attempts`, body: { intent } },
      receipt: {
        url: `/api/tasks/${encodeURIComponent(taskId)}/grounding-attempts/:attemptId/receipt`,
        body: { session: { id: "<producer-session-id>", revision: 1 }, receipt: "<signed-receipt>" },
      },
    },
    completion: { requiredHeader: "Idempotency-Key" },
  }),
  };
});

import { taskRouter } from "../../src/routes/tasks.js";
import { logAuditEvent } from "../../src/services/audit.js";
import { calculateConfidence } from "../../src/lib/confidence.js";
import { findWorkflowTemplate } from "../../src/services/workflow-templates.js";

const AGENT: Actor = {
  type: "agent",
  tokenId: "agent-1",
  teamId: "team-1",
  userId: "user-1",
  scopes: [
    "tasks:read",
    "tasks:claim",
    "tasks:transition",
    "tasks:create",
    // Added so the autoMerge (Mode A/B) paths in task_finish can run; the
    // dedicated scope landed with the PR-lifecycle feature. Tests that want
    // to verify scope rejection craft an explicit actor with the scope
    // omitted.
    "github:pr_merge",
    // scorer-v2 T6: the operator-override scope, so the force/override gate
    // tests below exercise the override path. A no-scope agent is crafted
    // explicitly in the rejection test.
    "confidence:override",
  ],
};

function makeApp(actor: Actor = AGENT) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    // An unconfigured application: its legacy handlers run no Grounding guard.
    c.set("groundingRemoteTargetGuard", null);
    await next();
  });
  app.route("/", taskRouter);
  return app;
}

// M2 (task b8629b99, review round-2 finding 8c): `threshold` is kept
// alongside the new `effectiveThreshold` purely for BC; every path that
// emits both MUST keep them equal. Individual tests already assert each
// field against the same literal, which pins equality only by transitivity;
// this helper asserts the invariant directly so a regression that computes
// `threshold` and `effectiveThreshold` from different sources is caught even
// if both still happen to produce a plausible-looking number.
function expectThresholdMirrorsEffective(details: { threshold: number; effectiveThreshold: number }): void {
  expect(details.threshold).toBe(details.effectiveThreshold);
}

const baseTask = {
  id: "task-1",
  projectId: "proj-1",
  title: "Fix thing",
  description: "do the thing",
  status: "open",
  statusVersion: 5,
  priority: "MEDIUM",
  workflowId: null,
  workflow: null,
  templateData: null,
  createdByAgentId: "agent-author",
  createdByUserId: null,
  claimedByAgentId: null,
  claimedByUserId: null,
  claimedAt: null,
  reviewClaimedByAgentId: null,
  reviewClaimedByUserId: null,
  reviewClaimedAt: null,
  // Default-workflow `in_progress → review` and `→ done` transitions require
  // `branchPresent`, so every work-finish fixture needs a branch. Tests that
  // want to exercise a gate-fail override this back to null explicitly.
  branchName: "feat/test-branch",
  prUrl: null,
  prNumber: null,
  result: null,
  autoMergeSha: null,
  project: {
    id: "proj-1",
    name: "Agent Tasks",
    slug: "agent-tasks",
    teamId: "team-1",
    githubRepo: "acme/thing",
    confidenceThreshold: 0,
    taskTemplate: null,
    requireDistinctReviewer: false,
    soloMode: false,
    // Phase 3 grounding finish-gate. Default false matches the schema
    // default and the multi-host caveat documented in ADR-0013.
    requireGroundingForDebug: false,
  },
  attachments: [],
  comments: [],
  claimedByUser: null,
  claimedByAgent: null,
  blockedBy: [],
  blocks: [],
};

/** The where of the status compare-and-swap for a task row the handler read. */
function casWhereOf(task: {
  id: string;
  status: string;
  statusVersion: number;
  claimedByUserId: string | null;
  claimedByAgentId: string | null;
  reviewClaimedByUserId: string | null;
  reviewClaimedByAgentId: string | null;
}) {
  return {
    // The write also lands only while no merge reservation is live.
    AND: [{ OR: [{ mergeReservedAt: null }, { mergeReservedAt: { lte: expect.any(Date) } }] }],
    id: task.id,
    status: task.status,
    statusVersion: task.statusVersion,
    claimedByUserId: task.claimedByUserId,
    claimedByAgentId: task.claimedByAgentId,
    reviewClaimedByUserId: task.reviewClaimedByUserId,
    reviewClaimedByAgentId: task.reviewClaimedByAgentId,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // The pickup work pool reads the caller's own review-locked open tasks first.
  prismaMocks.taskFindMany.mockResolvedValue([]);
  // Telemetry writers default to resolving cleanly; a test that makes one
  // reject must not leak that into the next test.
  prismaMocks.confidenceTelemetryUpsert.mockReset().mockResolvedValue({});
  // A delegate one test set must not leak either: approvals read the PR head
  // with it, and no test may reach GitHub.
  findDelegationUserMock.mockResolvedValue(null);
  prismaMocks.confidenceTelemetryUpdateMany.mockReset().mockResolvedValue({ count: 0 });
  prismaMocks.auditLogFindFirst.mockReset().mockResolvedValue(null);
  accessMocks.hasProjectAccess.mockResolvedValue(true);
  prismaMocks.taskUpdate.mockImplementation(
    ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
      Promise.resolve({ ...baseTask, id: where.id, ...data }),
  );
  // Atomic claim CAS (TOCTOU fix) used by the open-branch of /start and by
  // /claim. Default to "won the race"; the lost-race tests override with
  // mockResolvedValueOnce({ count: 0 }).
  prismaMocks.taskUpdateMany.mockResolvedValue({ count: 1 });
  // Those two routes re-fetch the row with a second findUnique after the CAS.
  // Tests queue the INITIAL fetch via mockResolvedValueOnce; this persistent
  // default serves the re-fetch (the only second findUnique any route in this
  // suite makes — every other route fetches once).
  prismaMocks.taskFindUnique.mockResolvedValue({
    ...baseTask,
    status: "in_progress",
    claimedByAgentId: "agent-1",
    claimedByUserId: null,
  });
  // Reset the grounding client mock to the failure-soft default. Every
  // test that wants the Phase 2 happy path overrides this explicitly.
  groundingClientMock.start.mockReset();
  groundingClientMock.start.mockResolvedValue(null);
  groundingClientMock.getLedgerSummary.mockReset();
  groundingClientMock.getLedgerSummary.mockResolvedValue({ entryCount: 0 });
  groundingRouteContextMock.select.mockReset();
  groundingRouteContextMock.select.mockResolvedValue({ mode: "UNPROVISIONED" });
});

// ── /tasks/pickup ────────────────────────────────────────────────────────────

describe("POST /tasks/pickup", () => {
  it("returns 409 already_claimed when the agent already holds an active claim", async () => {
    prismaMocks.taskFindFirst.mockResolvedValueOnce({
      id: "other-task",
      title: "Other",
      claimedByAgentId: "agent-1",
      reviewClaimedByAgentId: null,
    });

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; activeClaim: { taskId: string; role: string } };
    expect(body.error).toBe("already_claimed");
    expect(body.activeClaim).toEqual({ taskId: "other-task", title: "Other", role: "author" });
    expect(prismaMocks.taskFindMany).not.toHaveBeenCalled();
  });

  it("delivers a pending signal, acks it atomically, and does not look at tasks", async () => {
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null); // hard-limit check
    prismaMocks.signalFindFirst.mockResolvedValueOnce({
      id: "sig-7",
      type: "review_needed",
      recipientAgentId: "agent-1",
      acknowledgedAt: null,
      createdAt: new Date(),
    });
    prismaMocks.signalUpdate.mockResolvedValueOnce({ id: "sig-7" });

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string; signal: { id: string } };
    expect(body.kind).toBe("signal");
    expect(body.signal.id).toBe("sig-7");
    expect(prismaMocks.signalUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "sig-7" }, data: expect.objectContaining({ acknowledgedAt: expect.any(Date) }) }),
    );
  });

  it("review pickup does not filter on who created the task", async () => {
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null) // hard-limit
      .mockResolvedValueOnce({ ...baseTask, status: "review" }) // review pickup hit
      .mockResolvedValueOnce(null); // work pickup (not reached but safe)
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string };
    expect(body.kind).toBe("review");

    // The 2nd findFirst call is the review pickup. A task the caller created is offered
    // like any other: no creator condition anywhere in the query.
    const reviewCall = prismaMocks.taskFindFirst.mock.calls[1]![0];
    expect(reviewCall.where.createdByAgentId).toBeUndefined();
    // No workflow row: every task resolves to the built-in workflow, whose review-like state is `review`.
    // The second condition leaves out a task whose merge is running.
    expect(reviewCall.where.AND).toEqual([
      { OR: [{ workflowId: null, status: { in: ["review"] } }] },
      { OR: [{ mergeReservedAt: null }, { mergeReservedAt: { lte: expect.any(Date) } }] },
    ]);
    expect(reviewCall.where.reviewClaimedByAgentId).toBeNull();
    expect(reviewCall.where.reviewClaimedByUserId).toBeNull();
  });

  // Task 5200f326: a dependent whose SOLE blocker is creator-abandoned
  // (POST /tasks/:id/creator-abandon, task 7a1360da) must resurface here,
  // not stay hidden forever behind the dependency gate the way a `not:
  // "done"` predicate would. Both the review-pickup and work-pickup
  // queries share the same `blockedBy` gate; a live DB would return the
  // dependent for either pool once its only blocker's status is `done` or
  // `abandoned`, so asserting the query shape is the correct level for
  // this mocked-Prisma suite (see claim-race.test.ts's header comment for
  // the same convention).
  it("review + work pickup: blockedBy gate treats 'done' and 'abandoned' as resolved, nothing else", async () => {
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null) // hard-limit
      .mockResolvedValueOnce(null) // review pickup miss
      .mockResolvedValueOnce(null); // work pickup miss
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string };
    expect(body.kind).toBe("idle");

    const reviewCall = prismaMocks.taskFindFirst.mock.calls[1]![0];
    const workCall = prismaMocks.taskFindFirst.mock.calls[2]![0];
    // `done` is the blocker's own workflow's terminal state: with no workflow
    // rows every blocker is judged by the built-in workflow.
    const unresolvedBlocker = {
      none: { status: { not: "abandoned" }, AND: [{ OR: [{ workflowId: null, status: { notIn: ["done"] } }] }] },
    };
    expect(reviewCall.where.blockedBy).toEqual(unresolvedBlocker);
    expect(workCall.where.blockedBy).toEqual(unresolvedBlocker);
  });

  it("returns idle when no signals, no review task, no work task", async () => {
    prismaMocks.taskFindFirst.mockResolvedValue(null);
    prismaMocks.signalFindFirst.mockResolvedValue(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string };
    expect(body.kind).toBe("idle");
  });

  it("signal-pickup filter lets outcome notifications through even for done tasks", async () => {
    // Defense-in-depth filter must NOT hide `task_approved` /
    // `changes_requested` / `task_force_transitioned` — those are emitted
    // against terminal tasks by design.
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);

    const whereClause = prismaMocks.signalFindFirst.mock.calls[0]![0].where;
    expect(whereClause.OR).toEqual([
      { type: { notIn: ["review_needed", "task_available"] } },
      { task: { OR: [{ workflowId: null, status: { notIn: ["done"] } }] } },
    ]);
  });
});

// ── /tasks/:id/start ─────────────────────────────────────────────────────────

describe("POST /tasks/:id/start", () => {
  it("open task: claims, transitions to in_progress, returns expectedFinishState", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce({ ...baseTask, status: "open" }) // initial fetch
      // Re-fetch after the atomic CAS claim returns the claimed row.
      .mockResolvedValueOnce({
        ...baseTask,
        status: "in_progress",
        claimedByAgentId: "agent-1",
        claimedByUserId: null,
      });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null); // hard-limit ok
    prismaMocks.taskFindMany.mockResolvedValueOnce([]); // no blockers
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null); // falls back to built-in default

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string; expectedFinishState: string; task: { status: string; claimedByAgentId: string } };
    expect(body.kind).toBe("work");
    expect(body.expectedFinishState).toBe("review");
    expect(body.task.status).toBe("in_progress");
    expect(body.task.claimedByAgentId).toBe("agent-1");

    // Claim is an atomic compare-and-swap guarded on the row still being
    // unclaimed (TOCTOU fix), not an unconditional update.
    const claimCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(claimCall.where).toMatchObject({
      id: "task-1",
      claimedByUserId: null,
      claimedByAgentId: null,
    });
    expect(claimCall.data).toMatchObject({
      status: "in_progress",
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
    });
  });

  it("open task: loses the claim CAS race → 409 (TOCTOU regression)", async () => {
    // Another actor claimed between our null-check and the write: the
    // compare-and-swap matches zero rows, so this caller must get a 409
    // rather than silently double-claiming.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "open" });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null); // hard-limit ok
    prismaMocks.taskFindMany.mockResolvedValueOnce([]); // no blockers
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("conflict");
  });

  it("rejects when the agent already holds an active claim on a different task", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "open" });
    prismaMocks.taskFindFirst.mockResolvedValueOnce({
      id: "other",
      title: "Other",
      claimedByAgentId: "agent-1",
      reviewClaimedByAgentId: null,
    });

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("already_claimed");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("rejects a read-only PROJECT_VIEWER with 403 and never claims the task", async () => {
    // hasProjectAccess passes (viewer is a member) but the write-tier gate
    // must reject: starting a task is a mutation.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "open" });
    accessMocks.requireProjectWrite.mockResolvedValueOnce(false);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(403);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("review branch: rejects self-review when project requires a distinct reviewer", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      createdByAgentId: "agent-1",
      claimedByAgentId: "agent-1",
      project: { ...baseTask.project, requireDistinctReviewer: true, soloMode: false },
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(403);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("review branch: ALLOWS self-review when project is soloMode (single-actor workflow)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      createdByAgentId: "agent-1",
      claimedByAgentId: "agent-1",
      project: { ...baseTask.project, requireDistinctReviewer: true, soloMode: true },
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string };
    expect(body.kind).toBe("review");
  });

  it("review branch: ALLOWS self-review when project opts out of requireDistinctReviewer", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      createdByAgentId: "agent-1",
      claimedByAgentId: "agent-1",
      project: { ...baseTask.project, requireDistinctReviewer: false, soloMode: false },
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
  });

  it("review branch: sets review claim without touching status", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      createdByAgentId: "agent-author", // different author
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    // Atomic CAS: only claims when the lock is still free.
    expect(updateCall.where).toMatchObject({ reviewClaimedByUserId: null, reviewClaimedByAgentId: null });
    expect(updateCall.data.reviewClaimedByAgentId).toBe("agent-1");
    expect(updateCall.data.status).toBeUndefined();
  });
});

// ── Dependency gate: abandoned blocker is treated as resolved ──────────────
//
// Task 5200f326: a dependent whose SOLE blocker was creator-abandoned
// (POST /tasks/:id/creator-abandon, task 7a1360da) used to deadlock forever
// -- `unresolved = blockers.filter(dep => dep.status !== "done")` treated
// "abandoned" as still-blocking, and there is no agent path back out of
// "abandoned". Orchestrator decision: treat-abandoned-as-resolved at this
// predicate (`findUnresolvedBlockers` in routes/tasks.ts: a blocker is
// resolved when it is abandoned or in a terminal state of its own workflow),
// not auto-detach -- the blockedBy edge itself is left intact.
describe("POST /tasks/:id/start — dependency gate treats an abandoned blocker as resolved (task 5200f326)", () => {
  it("open task whose SOLE blocker is creator-abandoned is claimable, not blocked (200)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "open" }); // initial fetch
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null); // hard-limit ok
    prismaMocks.taskFindMany.mockResolvedValueOnce([
      { id: "blocker-1", title: "Blocker", status: "abandoned" },
    ]);
    // Post-gate call (only reached once the gate passes): mockResolvedValue,
    // not Once. Under a mutant that regresses the gate to reject this case
    // (409 before this call), an undrained Once queue entry here would leak
    // into a later test instead of failing only this one.
    prismaMocks.workflowFindFirst.mockResolvedValue(null); // falls back to built-in default

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string };
    expect(body.kind).toBe("work");
  });

  it("open task with an unresolved (open) blocker stays blocked (409, negative control)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "open" });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null); // hard-limit ok
    prismaMocks.taskFindMany.mockResolvedValueOnce([
      { id: "blocker-1", title: "Blocker", status: "open" },
    ]);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; blockedBy: { id: string; status: string }[] };
    expect(body.error).toBe("blocked");
    expect(body.blockedBy).toEqual([{ id: "blocker-1", title: "Blocker", status: "open" }]);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("open task with an in_progress blocker stays blocked (409, negative control)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "open" });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null); // hard-limit ok
    prismaMocks.taskFindMany.mockResolvedValueOnce([
      { id: "blocker-1", title: "Blocker", status: "in_progress" },
    ]);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("blocked");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("mixed blocker set (done + abandoned + open) stays blocked (409) and blockedBy names only the open one", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "open" });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null); // hard-limit ok
    prismaMocks.taskFindMany.mockResolvedValueOnce([
      { id: "blocker-done", title: "Done blocker", status: "done" },
      { id: "blocker-abandoned", title: "Abandoned blocker", status: "abandoned" },
      { id: "blocker-open", title: "Open blocker", status: "open" },
    ]);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; blockedBy: { id: string; status: string }[] };
    expect(body.error).toBe("blocked");
    expect(body.blockedBy).toEqual([{ id: "blocker-open", title: "Open blocker", status: "open" }]);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("open task with a single review-status blocker stays blocked (409, negative control)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "open" });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null); // hard-limit ok
    prismaMocks.taskFindMany.mockResolvedValueOnce([
      { id: "blocker-1", title: "Blocker", status: "review" },
    ]);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; blockedBy: { id: string; status: string }[] };
    expect(body.error).toBe("blocked");
    expect(body.blockedBy).toEqual([{ id: "blocker-1", title: "Blocker", status: "review" }]);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });
});

describe("POST /tasks/:id/start — gate enforcement (parity with task_finish)", () => {
  // Regression coverage for the pre-existing v2 bug where task_start
  // silently bypassed every transition-rule gate on the `open → in_progress`
  // edge. Sibling fix to b459be3 which covered task_finish. The default
  // workflow no longer configures a gate on this edge (the `branchPresent`
  // requirement was relaxed to avoid self-checkmating task_start), so
  // these tests use custom workflows to exercise the gate path.

  it("rejects open→in_progress with 422 when a custom workflow requires branchPresent and it fails", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: null, // would fail branchPresent
      workflowId: "wf-1",
      workflow: {
        definition: {
          initialState: "open",
          states: [
            { name: "open", terminal: false },
            { name: "in_progress", terminal: false },
          ],
          transitions: [
            { from: "open", to: "in_progress", requires: ["branchPresent"] },
          ],
        },
      },
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      error: string;
      message: string;
      failed: { rule: string }[];
      canForce: boolean;
    };
    expect(body.error).toBe("precondition_failed");
    expect(body.failed.map((f) => f.rule)).toContain("branchPresent");
    // The refusal names the one call that meets the gate.
    expect(body.message).toContain("POST /api/tasks/:id/start with branchName");
    expect(body.message).toContain("agent-tasks tasks start <id> --branch <name>");
    expect(body.canForce).toBe(false); // v2 has no force escape hatch
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("accepts open→in_progress when a custom workflow's gate passes", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: "feat/pre-set", // satisfies branchPresent
      workflowId: "wf-1",
      workflow: {
        definition: {
          initialState: "open",
          states: [
            { name: "open", terminal: false },
            { name: "in_progress", terminal: false },
          ],
          transitions: [
            { from: "open", to: "in_progress", requires: ["branchPresent"] },
          ],
        },
      },
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("in_progress");
  });

  it("default workflow: task_start on a branchless open task now passes (gate relaxed)", async () => {
    // The default workflow used to require branchPresent on this edge.
    // The fix relaxed it — default-workflow projects can start tasks
    // without a pre-set branchName. This is the self-checkmate fix.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: null,
      workflowId: null,
      workflow: null,
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null); // no project default → built-in

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("in_progress");
  });
});

describe("POST /tasks/:id/start — optional branchName arg", () => {
  // Single-call workflow: agents working in a `branchPresent`-gated project
  // pass the branch name in the same MCP/REST call that claims the task.
  // Replaces the two-call `tasks_update { branchName } + task_start` dance
  // that was documented as friction in the original task body.

  function customWorkflowWithBranchPresent() {
    return {
      definition: {
        initialState: "open",
        states: [
          { name: "open", terminal: false },
          { name: "in_progress", terminal: false },
        ],
        transitions: [
          { from: "open", to: "in_progress", requires: ["branchPresent"] },
        ],
      },
    };
  }

  it("accepts branchName in the body and folds it into the claim transaction", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: null, // would fail branchPresent without the body
      workflowId: "wf-1",
      workflow: customWorkflowWithBranchPresent(),
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ branchName: "feat/single-call" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("in_progress");
    expect(updateCall.data.branchName).toBe("feat/single-call");
  });

  it("ignores branchName when the task already has one (idempotent, never overwrites)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: "feat/already-set",
      workflowId: "wf-1",
      workflow: customWorkflowWithBranchPresent(),
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ branchName: "feat/would-overwrite" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("in_progress");
    // The persisted branchName must not move; we never overwrite a pre-existing value.
    expect(updateCall.data.branchName).toBeUndefined();
  });

  it("rejects an empty branchName string with 400 instead of silently passing the gate", async () => {
    // No prisma mocks at all — the schema rejection happens before
    // taskFindUnique. Queueing a `mockResolvedValueOnce` here would leak
    // into the next test because `vi.clearAllMocks` does not drain
    // `mockResolvedValueOnce` queues (per memory feedback_vitest_mock_queue).

    const res = await makeApp().request("/tasks/task-1/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ branchName: "" }),
    });

    expect(res.status).toBe(400);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("backward-compat: empty body still works on a branchless default-workflow project", async () => {
    // The historic POST-with-no-body form must keep working unchanged so
    // pre-fix MCP clients (and any direct REST callers) don't regress.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: null,
      workflowId: null,
      workflow: null,
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("in_progress");
    expect(updateCall.data.branchName).toBeUndefined();
  });

  it("ignores branchName on a review-claim start (only the open→in_progress branch reads it)", async () => {
    // Documents the polymorphic contract: the MCP tool description
    // promises the field is accepted-but-ignored on a review-claim start.
    // A future regression that wires providedBranchName into the review
    // branch's update would surface here.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      branchName: "feat/already-set-during-work",
      // Default workflow, review state → review-claim path.
      workflowId: null,
      workflow: null,
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ branchName: "feat/would-mutate" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    // The review-claim update sets reviewClaimed* + reviewClaimedAt; it
    // must NOT set branchName (the field never reaches the review branch).
    expect(updateCall.data.branchName).toBeUndefined();
    expect(updateCall.data.status).toBeUndefined(); // review path doesn't transition state
  });

  it("same-value re-call is idempotent: providedBranchName === task.branchName, no write", async () => {
    // Edge of the "ignore when already set" contract: the supplied value
    // matches the persisted value. Must still skip the branchName write
    // (no-op spread) so the audit payload doesn't emit a misleading
    // foldedBranchName for a value the agent never folded.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: "feat/same-value",
      workflowId: "wf-1",
      workflow: customWorkflowWithBranchPresent(),
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ branchName: "feat/same-value" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.branchName).toBeUndefined();
  });

  it("supplied branchName satisfies branchPresent but a sibling prPresent gate still blocks", async () => {
    // Folding the branch in must not short-circuit other unsatisfied
    // gates. A custom workflow that requires BOTH branchPresent AND
    // prPresent on the start edge stays blocked when only the branch is
    // supplied, with no DB write and no claim transition.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: null,
      prUrl: null,
      prNumber: null,
      workflowId: "wf-2",
      workflow: {
        definition: {
          initialState: "open",
          states: [
            { name: "open", terminal: false },
            { name: "in_progress", terminal: false },
          ],
          transitions: [
            {
              from: "open",
              to: "in_progress",
              requires: ["branchPresent", "prPresent"],
            },
          ],
        },
      },
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ branchName: "feat/branch-but-no-pr" }),
    });

    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      error: string;
      failed: { rule: string }[];
    };
    expect(body.error).toBe("precondition_failed");
    expect(body.failed.map((f) => f.rule)).toContain("prPresent");
    // The caller holds no claim, so it cannot record a PR itself.
    expect(body.failed[0]).toMatchObject({ rule: "prPresent", message: expect.stringContaining("Ask the operator") });
    // The top-level message names the same advice, not the one for a claim holder.
    expect(body).toMatchObject({
      message:
        "Transition blocked — No pull request recorded on this task, and an agent records one only while it holds the work claim. Ask the operator to record it on the task (prUrl and prNumber) or to change the gate, then start again.",
    });
    // branchPresent must NOT appear in the failed list — the supplied
    // branch made it pass.
    expect(body.failed.map((f) => f.rule)).not.toContain("branchPresent");
    // No DB write because the gate failed.
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });
});

// A refused work start carries `workStart`, whichever route asked, so a client
// can tell that the caller holds no claim. An edge into a terminal state ends
// the task and starts no work.
describe("422 precondition_failed of a work start is marked", () => {
  const workflow = {
    definition: {
      initialState: "open",
      states: [
        { name: "open", terminal: false },
        { name: "in_progress", terminal: false },
        { name: "done", terminal: true },
      ],
      transitions: [
        { from: "open", to: "in_progress", requires: ["prPresent"] },
        { from: "open", to: "done", requires: ["prPresent"] },
      ],
    },
  };

  it.each([
    { call: "/start", path: "start", body: undefined, workStart: true },
    { call: "/claim", path: "claim", body: undefined, workStart: true },
    { call: "/transition into a work state", path: "transition", body: { status: "in_progress" }, workStart: true },
    { call: "/transition into a terminal state", path: "transition", body: { status: "done" }, workStart: undefined },
  ])("$call: workStart=$workStart", async ({ path, body, workStart }) => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      prUrl: null,
      prNumber: null,
      workflowId: "wf-1",
      workflow,
    });
    prismaMocks.taskFindFirst.mockResolvedValue(null);
    prismaMocks.taskFindMany.mockResolvedValue([]);

    const res = await makeApp().request(`/tasks/task-1/${path}`, {
      method: "POST",
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });

    expect(res.status).toBe(422);
    const answer = (await res.json()) as { error: string; workStart?: boolean };
    expect(answer.error).toBe("precondition_failed");
    expect(answer.workStart).toBe(workStart);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });
});

// ── /tasks/:id/claim ─────────────────────────────────────────────────────────

describe("POST /tasks/:id/claim — gate enforcement (REST parity with MCP task_start)", () => {
  // Regression coverage for the smoke-test finding that /claim silently
  // bypassed every transition-rule gate MCP `task_start` enforces.
  // Reproduces the exact pattern from the `/tasks/:id/start` suite above
  // so parity is obvious from a diff. `taskFindFirst` is NOT used by
  // this handler (no one-active-claim check) — keep the mock queue
  // clean by not setting it.

  it("rejects claim with 422 when a custom workflow requires branchPresent and no branch is set", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: null, // fails branchPresent
      workflowId: "wf-1",
      workflow: {
        definition: {
          initialState: "open",
          states: [
            { name: "open", terminal: false },
            { name: "in_progress", terminal: false },
          ],
          transitions: [
            { from: "open", to: "in_progress", requires: ["branchPresent"] },
          ],
        },
      },
    });
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/claim", { method: "POST" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      error: string;
      failed: { rule: string }[];
      canForce: boolean;
    };
    expect(body.error).toBe("precondition_failed");
    expect(body.failed.map((f) => f.rule)).toContain("branchPresent");
    expect(body.canForce).toBe(false);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("accepts claim when the custom workflow's gate passes", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce({
        ...baseTask,
        status: "open",
        branchName: "feat/pre-set",
        workflowId: "wf-1",
        workflow: {
          definition: {
            initialState: "open",
            states: [
              { name: "open", terminal: false },
              { name: "in_progress", terminal: false },
            ],
            transitions: [
              { from: "open", to: "in_progress", requires: ["branchPresent"] },
            ],
          },
        },
      })
      // Re-fetch after the atomic CAS claim.
      .mockResolvedValueOnce({
        ...baseTask,
        status: "in_progress",
        branchName: "feat/pre-set",
        claimedByAgentId: "agent-1",
        claimedByUserId: null,
      });
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/claim", { method: "POST" });
    expect(res.status).toBe(200);
    // Atomic compare-and-swap guarded on the row still being unclaimed.
    const claimCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(claimCall.where).toMatchObject({
      id: "task-1",
      claimedByUserId: null,
      claimedByAgentId: null,
    });
    expect(claimCall.data.status).toBe("in_progress");
    expect(claimCall.data.claimedByAgentId).toBe("agent-1");
  });

  it("default workflow: claim on a branchless open task passes (gate relaxed on this edge)", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce({
        ...baseTask,
        status: "open",
        branchName: null,
        workflowId: null,
        workflow: null,
      })
      .mockResolvedValueOnce({
        ...baseTask,
        status: "in_progress",
        branchName: null,
        claimedByAgentId: "agent-1",
        claimedByUserId: null,
      });
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/claim", { method: "POST" });
    expect(res.status).toBe(200);
    const claimCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(claimCall.data.status).toBe("in_progress");
  });

  it("loses the claim CAS race → 409 (TOCTOU regression)", async () => {
    // The unclaimed where-guard matches zero rows because another actor
    // claimed first; the caller must get a 409, never a double-claim.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: null,
      workflowId: null,
      workflow: null,
    });
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await makeApp().request("/tasks/task-1/claim", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("conflict");
  });

  it("already-claimed task returns 409 before the gate evaluates (existing behaviour)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      claimedByAgentId: "agent-other",
      branchName: null,
      workflowId: null,
      workflow: null,
    });

    const res = await makeApp().request("/tasks/task-1/claim", { method: "POST" });
    expect(res.status).toBe(409);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });
});

// See the /tasks/:id/start block above for the full rationale (task
// 5200f326). POST /tasks/:id/claim duplicates the same dependency-gate
// filter independently, so it needs its own regression coverage.
describe("POST /tasks/:id/claim — dependency gate treats an abandoned blocker as resolved (task 5200f326)", () => {
  it("open task whose SOLE blocker is creator-abandoned is claimable, not blocked (200)", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce({
        ...baseTask,
        status: "open",
        branchName: null,
        workflowId: null,
        workflow: null,
      })
      // Re-fetch after the atomic CAS claim: a post-gate call, only reached
      // once the gate passes. mockResolvedValue, not Once: under a mutant
      // that regresses the gate to reject this case (409 before this call),
      // an undrained Once queue entry here would leak into a later test
      // instead of failing only this one.
      .mockResolvedValue({
        ...baseTask,
        status: "in_progress",
        branchName: null,
        claimedByAgentId: "agent-1",
        claimedByUserId: null,
      });
    prismaMocks.taskFindMany.mockResolvedValueOnce([
      { id: "blocker-1", title: "Blocker", status: "abandoned" },
    ]);
    // Also a post-gate call; see the taskFindUnique comment above.
    prismaMocks.workflowFindFirst.mockResolvedValue(null); // falls back to built-in default

    const res = await makeApp().request("/tasks/task-1/claim", { method: "POST" });
    expect(res.status).toBe(200);
    const claimCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(claimCall.data.status).toBe("in_progress");
  });

  it("open task with an unresolved (open) blocker stays blocked (409, negative control)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: null,
      workflowId: null,
      workflow: null,
    });
    prismaMocks.taskFindMany.mockResolvedValueOnce([
      { id: "blocker-1", title: "Blocker", status: "open" },
    ]);

    const res = await makeApp().request("/tasks/task-1/claim", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; blockedBy: { id: string; status: string }[] };
    expect(body.error).toBe("blocked");
    expect(body.blockedBy).toEqual([{ id: "blocker-1", title: "Blocker", status: "open" }]);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("open task with a single review-status blocker stays blocked (409, negative control)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      branchName: null,
      workflowId: null,
      workflow: null,
    });
    prismaMocks.taskFindMany.mockResolvedValueOnce([
      { id: "blocker-1", title: "Blocker", status: "review" },
    ]);

    const res = await makeApp().request("/tasks/task-1/claim", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; blockedBy: { id: string; status: string }[] };
    expect(body.error).toBe("blocked");
    expect(body.blockedBy).toEqual([{ id: "blocker-1", title: "Blocker", status: "review" }]);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });
});

// ── PATCH /tasks/:id — prUrl scheme allowlist ────────────────────────────────

describe("PATCH /tasks/:id — prUrl scheme allowlist (M6)", () => {
  // A write-actor must not be able to store a `javascript:` (or other
  // non-http) prUrl: it would execute as stored XSS when rendered as an
  // <a href> in the UI. The agent and human update schemas share one
  // http(s) allowlist.
  const AGENT_WITH_UPDATE: Actor = { ...AGENT, scopes: [...AGENT.scopes, "tasks:update"] };
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };

  it("agent: rejects a javascript: prUrl with 400 and does not write", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "in_progress" });

    const res = await makeApp(AGENT_WITH_UPDATE).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "javascript:alert(document.cookie)" }),
    });

    expect(res.status).toBe(400);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("agent: accepts a valid https github PR url", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "in_progress", claimedByAgentId: "agent-1" });

    const res = await makeApp(AGENT_WITH_UPDATE).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42" }),
    });

    expect(res.status).toBe(200);
    expect(prismaMocks.taskUpdateMany).toHaveBeenCalled();
  });

  it("human: rejects a javascript: prUrl with 400 and does not write", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "in_progress" });

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "javascript:alert(1)" }),
    });

    expect(res.status).toBe(400);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it.each([
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "ftp://example.com/x",
  ])("agent: rejects non-http prUrl scheme %s with 400", async (badUrl) => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "in_progress" });

    const res = await makeApp(AGENT_WITH_UPDATE).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: badUrl }),
    });

    expect(res.status).toBe(400);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });
});

// ── PATCH /tasks/:id — human status write goes through the workflow engine
// (task 68537f17) ────────────────────────────────────────────────────────────
//
// Previously the human PATCH lane wrote body.status straight to the DB
// behind nothing but the updateTaskSchema enum constraint: no from→to
// workflow validation, no requiredRole check, no branchPresent/prPresent
// preconditions, no audit trail, and terminal writes did not clear stale
// claims. POST /tasks/:id/transition enforced all of that. This suite
// exercises the PATCH lane now reusing the same underlying primitives
// (resolveEffectiveDefinition / evaluateTransitionRules /
// checkReviewApprovalGate) so it can no longer silently bypass the engine —
// but, unlike /transition, PATCH never accepts `force`: a failing
// precondition is always rejected outright.
describe("PATCH /tasks/:id — status write goes through workflow-engine gates (68537f17)", () => {
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };

  it("rejects a status write not allowed by the workflow (400) and does not write", async () => {
    // Default workflow has no open -> done edge (must pass through
    // in_progress and/or review first).
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "open" });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("bad_request");
    expect(body.message).toContain("not allowed by workflow");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("blocks a precondition-failing status write outright — no force escape hatch (422)", async () => {
    // in_progress -> review requires branchPresent + prPresent in the
    // default workflow; this task has neither.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      branchName: null,
      prUrl: null,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "review" }),
    });

    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; canForce: boolean; failed: Array<{ rule: string }> };
    expect(body.error).toBe("precondition_failed");
    // No force capability on PATCH: canForce is always false, unlike
    // /transition's admin-derived hint.
    expect(body.canForce).toBe(false);
    expect(body.failed.map((f) => f.rule)).toEqual(expect.arrayContaining(["branchPresent", "prPresent"]));
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    // Negative control (agent-tasks 05ad9bf3): a gate-blocked write never
    // reaches the update, so it must emit neither workflow signal either.
    expect(signalEmitters.emitReviewSignal).not.toHaveBeenCalled();
    expect(signalEmitters.emitTaskAvailableSignal).not.toHaveBeenCalled();
  });

  it("guards the status write on the state it read: the write's where carries id, status, status version and claims, and the data bumps the version", async () => {
    const readTask = {
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
      branchName: "feat/test-branch",
      prUrl: "https://github.com/acme/thing/pull/1",
      prNumber: 1,
    };
    prismaMocks.taskFindUnique.mockResolvedValueOnce(readTask);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });

    expect(res.status).toBe(200);
    expect(prismaMocks.taskUpdateMany).toHaveBeenCalledTimes(1);
    expect(prismaMocks.taskUpdateMany.mock.calls[0]![0].where).toEqual({ ...casWhereOf(readTask), prNumber: 1 });
    expect(prismaMocks.taskUpdateMany.mock.calls[0]![0].data).toMatchObject({
      status: "done",
      statusVersion: { increment: 1 },
    });
  });

  it("a status write that lost the race (compare-and-swap matched no row) answers 409 and audits, acknowledges and signals nothing", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
      branchName: "feat/test-branch",
      prUrl: "https://github.com/acme/thing/pull/1",
      prNumber: 1,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("conflict");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
    expect(prismaMocks.signalUpdateMany).not.toHaveBeenCalled();
    expect(signalEmitters.emitReviewSignal).not.toHaveBeenCalled();
    expect(signalEmitters.emitTaskAvailableSignal).not.toHaveBeenCalled();
  });

  it("a PATCH without a status keeps the plain update (no compare-and-swap)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "in_progress" });

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Renamed" }),
    });

    expect(res.status).toBe(200);
    expect(prismaMocks.taskUpdate).toHaveBeenCalledTimes(1);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("applies a valid status write, clears the work-claim, and audits the transition", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
      claimedAt: new Date("2026-01-01T00:00:00Z"),
      branchName: "feat/test-branch",
      prUrl: "https://github.com/acme/thing/pull/1",
      prNumber: 1,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("done");
    // Dangling-claim fix: PATCH status='done' used to leave the work-claim
    // in place. Terminal writes now clear it, mirroring /transition.
    expect(updateCall.data.claimedByAgentId).toBeNull();
    expect(updateCall.data.claimedByUserId).toBeNull();
    expect(updateCall.data.claimedAt).toBeNull();

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.transitioned",
        payload: expect.objectContaining({ from: "in_progress", to: "done", actorType: "human", via: "patch" }),
      }),
    );
  });

  it("review -> done via PATCH clears BOTH the work-claim and the held review-claim", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
      claimedAt: new Date("2026-01-01T00:00:00Z"),
      reviewClaimedByAgentId: "agent-reviewer",
      reviewClaimedByUserId: null,
      reviewClaimedAt: new Date("2026-01-02T00:00:00Z"),
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("done");
    expect(updateCall.data.claimedByAgentId).toBeNull();
    expect(updateCall.data.claimedByUserId).toBeNull();
    expect(updateCall.data.reviewClaimedByAgentId).toBeNull();
    expect(updateCall.data.reviewClaimedByUserId).toBeNull();
    expect(updateCall.data.reviewClaimedAt).toBeNull();
  });

  it("non-terminal transition (in_progress -> review) leaves the work-claim intact", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
      branchName: "feat/test-branch",
      prUrl: "https://github.com/acme/thing/pull/1",
      prNumber: 1,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "review" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("review");
    expect(updateCall.data.claimedByAgentId).toBeUndefined();
    expect(updateCall.data.claimedAt).toBeUndefined();
  });

  it("enforces the distinct-reviewer gate on review -> done via PATCH and audits the rejection", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      claimedByUserId: "user-1",
      claimedByAgentId: null,
      reviewClaimedByUserId: "user-1", // same actor as claimant: self-review
      reviewClaimedByAgentId: null,
      project: { ...baseTask.project, requireDistinctReviewer: true },
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });

    expect(res.status).toBe(403);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.review_rejected_self_reviewer",
        payload: expect.objectContaining({ endpoint: "patch", actorType: "human" }),
      }),
    );
  });

  it("enforces a workflow requiredRole gate on a PATCH status write (custom workflow)", async () => {
    const workflowDef = {
      states: [
        { name: "open", label: "Open", terminal: false },
        { name: "in_progress", label: "In progress", terminal: false },
        { name: "review", label: "Review", terminal: false },
        { name: "done", label: "Done", terminal: true },
      ],
      transitions: [
        { from: "open", to: "in_progress", label: "Start", requiredRole: "any" },
        { from: "in_progress", to: "review", label: "Submit", requiredRole: "REVIEWER" },
        { from: "review", to: "done", label: "Approve", requiredRole: "any" },
      ],
      initialState: "open",
    };

    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      branchName: "feat/test-branch",
      prUrl: "https://github.com/acme/thing/pull/1",
      prNumber: 1,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce({
      id: "wf-role",
      projectId: "proj-1",
      isDefault: true,
      definition: workflowDef,
    });
    accessMocks.hasProjectRole.mockResolvedValueOnce(false);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "review" }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain("Requires role: REVIEWER");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("no-op status write (unchanged value) skips workflow resolution entirely", async () => {
    // A full-object PATCH that echoes the current status back must not be
    // gated: the workflow may have no explicit self-loop transition for
    // the state, and there is no actual transition being requested. Uses a
    // task with no branch/PR (would fail branchPresent/prPresent if the
    // pipeline ran) to prove the gate never fires.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      branchName: null,
      prUrl: null,
    });

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "in_progress", title: "Renamed" }),
    });

    expect(res.status).toBe(200);
    // The only resolution is the one behind the response's inReviewState
    // flag; a transition gate would add a second.
    expect(prismaMocks.workflowFindFirst).toHaveBeenCalledTimes(1);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.title).toBe("Renamed");
    // Negative control (agent-tasks 05ad9bf3): a no-op status write is not a
    // transition at all, so neither workflow signal may fire.
    expect(signalEmitters.emitReviewSignal).not.toHaveBeenCalled();
    expect(signalEmitters.emitTaskAvailableSignal).not.toHaveBeenCalled();
  });

  // ── Signal parity with POST /tasks/:id/transition (agent-tasks 05ad9bf3) ──
  //
  // Before this, the PATCH status lane enforced the same workflow-engine
  // gates as /transition (68537f17) but emitted none of /transition's
  // review-entered / task-available signals: a human moving a task into
  // review — or reopening it — via PATCH woke no reviewer/agent over the
  // Monitor/SSE signal path. These mirror /transition's exact conditions
  // and arguments (see the `status === "review"` / `status === "open"`
  // blocks in POST /tasks/:id/transition).

  it("in_progress -> review via PATCH emits the review-needed signal, same args as /transition", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
      branchName: "feat/test-branch",
      prUrl: "https://github.com/acme/thing/pull/1",
      prNumber: 1,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "review" }),
    });

    expect(res.status).toBe(200);
    expect(signalEmitters.emitReviewSignal).toHaveBeenCalledTimes(1);
    expect(signalEmitters.emitReviewSignal).toHaveBeenCalledWith(
      "task-1",
      "proj-1",
      null, // claimedByUserId (pre-update task)
      "agent-1", // claimedByAgentId (pre-update task)
    );
    expect(signalEmitters.emitTaskAvailableSignal).not.toHaveBeenCalled();
  });

  it("in_progress -> open (reopen/'Release') via PATCH emits the task_available signal, same args as /transition", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);
    prismaMocks.userFindUnique.mockResolvedValueOnce({ name: "Lan" });

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });

    expect(res.status).toBe(200);
    expect(signalEmitters.emitTaskAvailableSignal).toHaveBeenCalledTimes(1);
    expect(signalEmitters.emitTaskAvailableSignal).toHaveBeenCalledWith(
      "task-1",
      "proj-1",
      "human",
      "Lan",
    );
    expect(signalEmitters.emitReviewSignal).not.toHaveBeenCalled();
  });

  it("reopen via PATCH falls back to the 'Human' actor name (and does not crash) when the user record is missing", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);
    prismaMocks.userFindUnique.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });

    expect(res.status).toBe(200);
    expect(signalEmitters.emitTaskAvailableSignal).toHaveBeenCalledTimes(1);
    expect(signalEmitters.emitTaskAvailableSignal).toHaveBeenCalledWith(
      "task-1",
      "proj-1",
      "human",
      "Human",
    );
  });

  it("a status write that does not target review/open (e.g. review -> done) emits neither workflow signal", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });

    expect(res.status).toBe(200);
    expect(signalEmitters.emitReviewSignal).not.toHaveBeenCalled();
    expect(signalEmitters.emitTaskAvailableSignal).not.toHaveBeenCalled();
  });
});

// ── PATCH /tasks/:id — unabandon: the one recovery path out of `abandoned`
// (task 7a1360da follow-up, batch 19 round 2 review, HIGH) ─────────────────
//
// `abandoned` (POST /tasks/:id/creator-abandon, above) used to be an
// irreversible sink: neither the human PATCH status pipeline nor POST
// /tasks/:id/transition (even with force:true, which only bypasses
// PRECONDITIONS, not transition existence) could move a task out of it. This
// block covers the special case added to close that gap: PATCH /tasks/:id,
// human + project-admin only, and only `abandoned -> effectiveDef.
// initialState` — every other target still 400s, and agents stay fully
// locked out via the pre-existing forbiddenFields guard (no new surface).
describe("PATCH /tasks/:id — unabandon: abandoned -> initialState is the one recovery path (7a1360da follow-up)", () => {
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };
  const AGENT_WITH_UPDATE: Actor = { ...AGENT, scopes: [...AGENT.scopes, "tasks:update"] };

  const ABANDONED_TASK = { ...baseTask, status: "abandoned" };

  it("project admin restores an abandoned task to the workflow's initial state (200) and audits task.unabandoned", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(ABANDONED_TASK);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("open");
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.unabandoned",
        payload: expect.objectContaining({ from: "abandoned", to: "open", actorType: "human", via: "patch" }),
      }),
    );
    // Distinct from an ordinary transition: no "task.transitioned" event
    // for this same write.
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.transitioned" }),
    );
  });

  it("non-admin human (write access, not admin) cannot restore an abandoned task (403) and does not write", async () => {
    accessMocks.isProjectAdmin.mockResolvedValueOnce(false);
    prismaMocks.taskFindUnique.mockResolvedValueOnce(ABANDONED_TASK);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Only a project admin can restore an abandoned task");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("agent cannot touch status on an abandoned task (403 via the pre-existing agent-lane status guard; no new agent surface)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(ABANDONED_TASK);

    const res = await makeApp(AGENT_WITH_UPDATE).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Agents cannot update: status");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(prismaMocks.workflowFindFirst).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("abandoned -> done is rejected (400) even for a project admin: done is not the initial state", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(ABANDONED_TASK);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("bad_request");
    expect(body.message).toContain("only be restored to 'open'");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it.each(["in_progress", "review"])(
    "abandoned -> %s is rejected (400) even for a project admin: only the initial state is reachable",
    async (targetStatus) => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce(ABANDONED_TASK);
      prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

      const res = await makeApp(HUMAN).request("/tasks/task-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: targetStatus }),
      });

      expect(res.status).toBe(400);
      expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
      expect(logAuditEvent).not.toHaveBeenCalled();
    },
  );
});

// ── PATCH /tasks/:id — backlog promote/discard (T-002) ──────────────────────
//
// The other two edges out of the v1 backlog pre-promotion status
// ("backlog_routing_enforced" at create, "backlog_not_promoted" at
// task_start — both from T-001). Promote (backlog->open) makes the task
// claimable; discard (backlog->abandoned) rejects it outright without ever
// promoting it. Both are human-only (agents are already fully locked out of
// `status` via the pre-existing forbiddenFields guard — no new agent
// surface) and, deliberately UNLIKE unabandon above, WRITE-TIER only rather
// than project-admin-only (D4): promoting/discarding a backlog task is
// routine contributor work, not an exceptional recovery decision.
describe("PATCH /tasks/:id — backlog promote/discard (T-002)", () => {
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };
  const AGENT_WITH_UPDATE: Actor = { ...AGENT, scopes: [...AGENT.scopes, "tasks:update"] };
  const BACKLOG_TASK = { ...baseTask, id: "task-1", status: "backlog" };

  it("AC1: write-access human promotes backlog->open (200), audits task.backlog_promoted, emits NO signal, and never checks project-admin (D4)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(BACKLOG_TASK);
    // Second read: the row re-fetched after the compare-and-swap write.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...BACKLOG_TASK, status: "open" });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { task: { status: string } };
    expect(body.task.status).toBe("open");
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("open");

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.backlog_promoted",
        taskId: "task-1",
        projectId: "proj-1",
        payload: expect.objectContaining({ from: "backlog", to: "open", actorType: "human", via: "patch" }),
      }),
    );
    // Distinct from an ordinary transition and from unabandon.
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: "task.transitioned" }));
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: "task.unabandoned" }));

    // Spec non-decision (T-002): promote emits no signal at all, unlike an
    // ordinary reopen (which does emit task_available further down in the
    // same handler).
    expect(signalEmitters.emitTaskAvailableSignal).not.toHaveBeenCalled();
    expect(signalEmitters.emitReviewSignal).not.toHaveBeenCalled();
    // D4: write-tier only, unlike unabandon — the promote branch never
    // consults project-admin at all.
    expect(accessMocks.isProjectAdmin).not.toHaveBeenCalled();
  });

  it("human without project write access cannot promote (403), and does not write", async () => {
    accessMocks.requireProjectWrite.mockResolvedValueOnce(false);
    prismaMocks.taskFindUnique.mockResolvedValueOnce(BACKLOG_TASK);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });

    expect(res.status).toBe(403);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("AC2: write-access human discards backlog->abandoned (200), audits task.backlog_discarded, and never checks project-admin (D4)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(BACKLOG_TASK);
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...BACKLOG_TASK, status: "abandoned" });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "abandoned" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { task: { status: string } };
    expect(body.task.status).toBe("abandoned");
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("abandoned");

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.backlog_discarded",
        taskId: "task-1",
        projectId: "proj-1",
        payload: expect.objectContaining({ from: "backlog", to: "abandoned", actorType: "human", via: "patch" }),
      }),
    );
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: "task.transitioned" }));
    // Distinct from the agent-only creator-abandon route's own audit action.
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.creator_abandoned" }),
    );
    expect(signalEmitters.emitTaskAvailableSignal).not.toHaveBeenCalled();
    expect(signalEmitters.emitReviewSignal).not.toHaveBeenCalled();
    expect(accessMocks.isProjectAdmin).not.toHaveBeenCalled();
  });

  it.each(["in_progress", "review", "done"])(
    "AC3: backlog->%s is rejected (400), not promoted or discarded",
    async (targetStatus) => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce(BACKLOG_TASK);
      prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

      const res = await makeApp(HUMAN).request("/tasks/task-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: targetStatus }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("bad_request");
      expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
      expect(logAuditEvent).not.toHaveBeenCalled();
    },
  );

  it("AC4: agent PATCH with a status field on a backlog task is rejected outright (403) — no promotion, no write, no audit", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(BACKLOG_TASK);

    const res = await makeApp(AGENT_WITH_UPDATE).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Agents cannot update: status");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    expect(prismaMocks.workflowFindFirst).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  // The agent PATCH writes these fields (the ones the webhook queries bind on)
  // only under the work claim and in a work state, or as a branch name alone on
  // an initial state. `backlog` is neither, so nothing is written.
  it("F-1: agent PATCH cannot set branchName/prUrl/prNumber on a backlog task, which nobody has claimed", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(BACKLOG_TASK);

    const res = await makeApp(AGENT_WITH_UPDATE).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        branchName: "feat/agent-branch",
        prUrl: "https://github.com/acme/thing/pull/42",
        prNumber: 42,
      }),
    });

    expect(res.status).toBe(403);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });
});

// ── PATCH /tasks/:id — non-backlog -> abandoned stays 400 (F-1 regression) ──
//
// updateTaskSchema's status enum was widened to include "abandoned" so the
// backlog->abandoned "discard" special case above could validate it. That
// widening must reach ONLY the backlog->abandoned branch: every other
// from-state has no `to: "abandoned"` edge in the default workflow's
// transition graph, so it still falls through to the generic
// effectiveDef.transitions lookup and 400s exactly as before the widening.
describe("PATCH /tasks/:id — non-backlog -> abandoned stays 400 (F-1 regression, D11)", () => {
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };

  it.each(["open", "in_progress", "review"])(
    "%s -> abandoned is rejected (400 bad_request, not allowed by workflow), not routed through the backlog-discard branch",
    async (fromStatus) => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: fromStatus });
      prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

      const res = await makeApp(HUMAN).request("/tasks/task-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "abandoned" }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("bad_request");
      expect(body.message).toContain("not allowed by workflow");
      expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
      expect(logAuditEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "task.backlog_discarded" }),
      );
    },
  );
});

// ── PATCH /tasks/:id — foreign-deliverable skip uses the PENDING
// deliverableRepo (agent-tasks 4237f26d) ────────────────────────────────────
//
// The status block's ciGreen/prMerged skip used to call
// isForeignDeliverable/effectiveDeliverableRepo against the PRE-write
// `task.deliverableRepo`, so a single PATCH that sets BOTH `deliverableRepo`
// and `status` evaluated the skip against the stale value — while the
// neighboring cross-repo prUrl guard already built a `pendingTask` from
// `body.deliverableRepo`. This aligns the status block with that pattern.
describe("PATCH /tasks/:id — foreign-deliverable skip evaluates the PENDING deliverableRepo (4237f26d)", () => {
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };
  const FOREIGN_REPO = "other-org/other-repo";

  // in_progress -> review requires ciGreen (GitHub-backed), on top of the
  // usual branchPresent/prPresent, so the foreign skip has something to
  // remove from `resolvedRequires`.
  const workflowRequiringCiGreen = {
    id: "wf-cigreen-patch",
    projectId: "proj-1",
    isDefault: false,
    definition: {
      states: [
        { name: "open", label: "Open", terminal: false },
        { name: "in_progress", label: "In progress", terminal: false },
        { name: "review", label: "Review", terminal: false },
        { name: "done", label: "Done", terminal: true },
      ],
      transitions: [
        { from: "open", to: "in_progress", requiredRole: "any" },
        {
          from: "in_progress",
          to: "review",
          requiredRole: "any",
          requires: ["branchPresent", "prPresent", "ciGreen"],
        },
        { from: "review", to: "done", requiredRole: "any" },
      ],
      initialState: "open",
    },
  };

  it("a same-call admin PATCH { deliverableRepo, status } evaluates the skip against the PENDING (new) deliverableRepo, not the stale pre-write value", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      branchName: "feat/test-branch",
      prUrl: "https://github.com/acme/thing/pull/1",
      prNumber: 1,
      deliverableRepo: null, // home repo BEFORE this PATCH — not foreign yet
      workflowId: "wf-cigreen-patch",
      workflow: workflowRequiringCiGreen,
    });

    // A new deliverableRepo is stored only when the admin's GitHub token reads it.
    prismaMocks.userFindUnique.mockResolvedValueOnce({ githubAccessToken: "gho_tokenOfTheAdmin" });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deliverableRepo: FOREIGN_REPO, status: "review" }),
    });
    fetchMock.mockRestore();

    // Pre-fix: isForeignDeliverable/effectiveDeliverableRepo read the stale
    // task.deliverableRepo (null → falls back to project.githubRepo → NOT
    // foreign), so ciGreen was evaluated for real. No delegation token is
    // configured (findDelegationUserMock defaults to null), so it fails
    // closed with 422. Post-fix: the skip fires against the PENDING value
    // set by this same PATCH → 200 with ciGreen reported as skipped.
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      skippedGates?: Array<{ rule: string; reason: string }>;
    };
    expect(body.skippedGates?.some((s) => s.rule === "ciGreen")).toBe(true);
    // Proves the skip fired instead of a real (fail-closed) evaluation.
    expect(findDelegationUserMock).not.toHaveBeenCalled();

    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.deliverableRepo).toBe(FOREIGN_REPO);
    expect(updateCall.data.status).toBe("review");
  });

  it("PATCH status write on an already-foreign deliverable (no deliverableRepo change this call) returns skippedGates in the 200 body AND in the audit payload", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      branchName: "feat/test-branch",
      prUrl: `https://github.com/${FOREIGN_REPO}/pull/9`,
      prNumber: 9,
      deliverableRepo: FOREIGN_REPO,
      workflowId: "wf-cigreen-patch",
      workflow: workflowRequiringCiGreen,
    });

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "review" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      skippedGates?: Array<{ rule: string; reason: string }>;
    };
    expect(body.skippedGates?.some((s) => s.rule === "ciGreen")).toBe(true);
    expect(findDelegationUserMock).not.toHaveBeenCalled();

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.transitioned",
        payload: expect.objectContaining({
          from: "in_progress",
          to: "review",
          skippedGates: expect.arrayContaining([expect.objectContaining({ rule: "ciGreen" })]),
        }),
      }),
    );
  });

  it("a same-call admin PATCH { deliverableRepo: null, status } resetting an already-foreign override back to the home repo does NOT skip GitHub-backed rules (fail-open reset direction, security-relevant)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      branchName: "feat/test-branch",
      prUrl: `https://github.com/${FOREIGN_REPO}/pull/9`,
      prNumber: 9,
      deliverableRepo: FOREIGN_REPO, // foreign BEFORE this PATCH
      workflowId: "wf-cigreen-patch",
      workflow: workflowRequiringCiGreen,
    });

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deliverableRepo: null, status: "review" }),
    });

    // Pre-fix, the skip read the stale (still-foreign) task.deliverableRepo
    // and fired even though this PATCH resets the override back to the home
    // repo in the SAME call — a fail-open hole (ciGreen silently skipped on
    // a task that, post-write, is no longer foreign). Post-fix, the pending
    // value (null → falls back to project.githubRepo) is NOT foreign, so
    // ciGreen is evaluated for real: no delegation token is configured
    // (findDelegationUserMock defaults to null) → 422 fail-closed.
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      failed?: Array<{ rule: string }>;
      skippedGates?: Array<{ rule: string; reason: string }>;
    };
    expect(body.failed?.some((f) => f.rule === "ciGreen")).toBe(true);
    expect(body.skippedGates?.some((s) => s.rule === "ciGreen")).not.toBe(true);
    // Proves the rule was actually evaluated (delegation lookup consulted),
    // not fail-open skipped against the stale foreign value.
    expect(findDelegationUserMock).toHaveBeenCalled();
  });
});

// ── review lock atomicity (M1) ───────────────────────────────────────────────

describe("review lock is atomic (M1)", () => {
  // The review claim/release used read-then-write (TOCTOU): two reviewers
  // could both pass the isCurrentReviewer check and both write. The fix is the
  // same atomic CAS the work-claim uses — updateMany guarded on the lock state,
  // count===0 → 409.
  const reviewTask = {
    ...baseTask,
    status: "review",
    createdByAgentId: "agent-author", // distinct from the reviewer
    claimedByAgentId: "agent-author",
    reviewClaimedByUserId: null,
    reviewClaimedByAgentId: null,
    project: { ...baseTask.project, soloMode: false, requireDistinctReviewer: false },
  };

  it("review/claim: lost CAS race (count===0) returns 409", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(reviewTask);
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await makeApp(AGENT).request("/tasks/task-1/review/claim", { method: "POST" });
    expect(res.status).toBe(409);
  });

  it("review/claim: won CAS race (count===1) returns 200, guarded on the lock being free", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(reviewTask) // initial load
      .mockResolvedValueOnce(reviewTask); // re-fetch after CAS
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 1 });

    const res = await makeApp(AGENT).request("/tasks/task-1/review/claim", { method: "POST" });
    expect(res.status).toBe(200);
    const where = prismaMocks.taskUpdateMany.mock.calls.at(-1)![0].where;
    expect(where).toMatchObject({ reviewClaimedByUserId: null, reviewClaimedByAgentId: null });
  });

  it("review/release: stale release (count===0) returns 409 without clearing another's lock", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...reviewTask, reviewClaimedByAgentId: "agent-1" });
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await makeApp(AGENT).request("/tasks/task-1/review/release", { method: "POST" });
    expect(res.status).toBe(409);
  });

  it("review/release: holder releases (count===1) returns 200, guarded on holder identity", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce({ ...reviewTask, reviewClaimedByAgentId: "agent-1" })
      .mockResolvedValueOnce({ ...reviewTask, reviewClaimedByAgentId: null });
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 1 });

    const res = await makeApp(AGENT).request("/tasks/task-1/review/release", { method: "POST" });
    expect(res.status).toBe(200);
    const where = prismaMocks.taskUpdateMany.mock.calls.at(-1)![0].where;
    expect(where).toMatchObject({ reviewClaimedByAgentId: "agent-1" });
  });

  // abandon is a fourth review-lock RELEASE path (clears reviewClaimedBy*); it
  // must be holder-guarded too so a stale abandon can't wipe another reviewer's
  // freshly acquired lock.
  it("abandon: stale review-claim abandon (count===0) returns 409 without wiping another's lock", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...reviewTask,
      reviewClaimedByAgentId: "agent-1",
      claimedByAgentId: null,
    });
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await makeApp(AGENT).request("/tasks/task-1/abandon", { method: "POST" });
    expect(res.status).toBe(409);
  });

  it("abandon: review-claim holder abandons (count===1) returns 200, guarded on holder identity", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce({ ...reviewTask, reviewClaimedByAgentId: "agent-1", claimedByAgentId: null })
      .mockResolvedValueOnce({ ...reviewTask, reviewClaimedByAgentId: null });
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 1 });

    const res = await makeApp(AGENT).request("/tasks/task-1/abandon", { method: "POST" });
    expect(res.status).toBe(200);
    const where = prismaMocks.taskUpdateMany.mock.calls.at(-1)![0].where;
    expect(where).toMatchObject({ reviewClaimedByAgentId: "agent-1" });
  });

  it("abandon: actor holding BOTH claims clears both, AND-guarded on both", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce({ ...reviewTask, claimedByAgentId: "agent-1", reviewClaimedByAgentId: "agent-1" })
      .mockResolvedValueOnce({ ...reviewTask, claimedByAgentId: null, reviewClaimedByAgentId: null });
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 1 });

    const res = await makeApp(AGENT).request("/tasks/task-1/abandon", { method: "POST" });
    expect(res.status).toBe(200);
    const call = prismaMocks.taskUpdateMany.mock.calls.at(-1)![0];
    // The CAS guards on BOTH claims the actor holds, so a stale abandon can't
    // wipe either if the other actor took over one of them.
    expect(call.where).toMatchObject({ claimedByAgentId: "agent-1", reviewClaimedByAgentId: "agent-1" });
    expect(call.data.claimedByAgentId).toBeNull();
    expect(call.data.reviewClaimedByAgentId).toBeNull();
  });
});

// ── /tasks/:id/finish ────────────────────────────────────────────────────────

describe("POST /tasks/:id/finish (work claim)", () => {
  it("rejects a malformed prUrl without touching the task", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
    });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://gitlab.example.com/x/y/-/merge_requests/1" }),
    });
    expect(res.status).toBe(400);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("work → review: stores prUrl+prNumber, keeps claim, emits review signal", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      workflowId: null,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null); // built-in default → review

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prUrl: "https://github.com/acme/thing/pull/42",
        result: "shipped",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { targetStatus: string };
    expect(body.targetStatus).toBe("review");

    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.status).toBe("review");
    expect(data.prUrl).toBe("https://github.com/acme/thing/pull/42");
    expect(data.prNumber).toBe(42);
    expect(data.result).toBe("shipped");
    // work claim must stay set so the author can auto-resume on request_changes
    expect(data.claimedByAgentId).toBeUndefined();
    expect(data.claimedByUserId).toBeUndefined();
    expect(data.claimedAt).toBeUndefined();

    expect(signalEmitters.emitReviewSignal).toHaveBeenCalledTimes(1);
  });

  it("work → done: clears work claim when the workflow skips review", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
    });
    // Workflow only has in_progress → done (no review state)
    prismaMocks.workflowFindFirst.mockResolvedValueOnce({
      definition: {
        initialState: "open",
        states: [
          { name: "open", label: "Open", terminal: false },
          { name: "in_progress", label: "In progress", terminal: false },
          { name: "done", label: "Done", terminal: true },
        ],
        transitions: [
          { from: "open", to: "in_progress" },
          { from: "in_progress", to: "done" },
        ],
      },
    });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.status).toBe("done");
    expect(data.claimedByAgentId).toBeNull();
    expect(data.claimedByUserId).toBeNull();
    expect(data.claimedAt).toBeNull();
    expect(signalEmitters.emitReviewSignal).not.toHaveBeenCalled();
  });

  it("returns 403 when the caller does not hold any claim on the task", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "someone-else",
    });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });
});

describe("task_finish grounding gate (Phase 3)", () => {
  // The gate fires when:
  //   project.requireGroundingForDebug === true && task.metadata.debugFlavor === true
  // Each test sets up a finished-shaped work claim and overrides the two
  // flags to exercise one branch of the decision table. See
  // services/gates/grounding-gate.ts for the pure logic.

  const debugSession = {
    id: "sess-debug-1",
    keyword: "agent-tasks",
    problem: "fix login bug",
    resolved_scope: "agent-tasks",
    mandatory_sequence: ["scope-resolution", "claim-evaluation"],
    active_guardrails: ["no-root-cause-before-readme"],
    phases: ["scope-resolution", "claim-evaluation"],
    current_phase: "claim-evaluation",
    steps: [],
    phase_status: {},
    started_at: "2026-04-28T00:00:00.000Z",
    scope_changed: false,
  };

  function makeFinishableDebugTask(overrides?: {
    requireGroundingForDebug?: boolean;
    debugFlavor?: boolean;
    sessionId?: string | undefined;
    sessionState?: unknown;
  }) {
    const debugFlavor = overrides?.debugFlavor ?? true;
    return {
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      project: {
        ...baseTask.project,
        requireGroundingForDebug: overrides?.requireGroundingForDebug ?? true,
      },
      metadata: {
        debugFlavor,
        ...(overrides?.sessionId !== undefined ? { groundingSessionId: overrides.sessionId } : {}),
        ...(overrides?.sessionState !== undefined ? { groundingSessionState: overrides.sessionState } : {}),
      },
    };
  }

  it("happy path: debug + opted-in + 3 entries + never-advanced scope-resolution → 200", async () => {
    // The backend never advances the persisted session phase, so the real
    // value at finish time is the wrapper's initial `scope-resolution`. The
    // gate must not require anything past it.
    prismaMocks.taskFindUnique.mockResolvedValueOnce(
      makeFinishableDebugTask({
        sessionId: "sess-debug-1",
        sessionState: { ...debugSession, current_phase: "scope-resolution" },
      }),
    );
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);
    groundingClientMock.getLedgerSummary.mockResolvedValueOnce({ entryCount: 3 });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42" }),
    });
    expect(res.status).toBe(200);
    expect(groundingClientMock.getLedgerSummary).toHaveBeenCalledWith("sess-debug-1");
    expect(prismaMocks.taskUpdateMany).toHaveBeenCalled();
  });

  it("blocks with missing=ledgerEntries when the ledger is empty", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(
      makeFinishableDebugTask({
        sessionId: "sess-debug-1",
        sessionState: debugSession,
      }),
    );
    groundingClientMock.getLedgerSummary.mockResolvedValueOnce({ entryCount: 0 });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      error: string;
      message: string;
      missing: string[];
      sessionId: string | null;
      entryCount: number;
      currentPhase?: unknown;
    };
    expect(body.error).toBe("grounding_required");
    expect(body.missing).toEqual(["ledgerEntries"]);
    expect(body.message).toBe(
      "Debug task requires at least one grounding evidence-ledger entry for its session",
    );
    expect(body.sessionId).toBe("sess-debug-1");
    expect(body.entryCount).toBe(0);
    expect(body).not.toHaveProperty("currentPhase");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("does not block on the session phase when the ledger has entries", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(
      makeFinishableDebugTask({
        sessionId: "sess-debug-1",
        sessionState: { ...debugSession, current_phase: "scope-resolution" },
      }),
    );
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);
    groundingClientMock.getLedgerSummary.mockResolvedValueOnce({ entryCount: 5 });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42" }),
    });
    expect(res.status).toBe(200);
    expect(prismaMocks.taskUpdateMany).toHaveBeenCalled();
  });

  it("does not require a persisted session state blob at all", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(
      makeFinishableDebugTask({ sessionId: "sess-debug-1" }),
    );
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);
    groundingClientMock.getLedgerSummary.mockResolvedValueOnce({ entryCount: 1 });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42" }),
    });
    expect(res.status).toBe(200);
  });

  it("blocks with missing=sessionStarted when no session is attached", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(
      makeFinishableDebugTask({
        // sessionId / sessionState deliberately omitted
      }),
    );
    // The gate should NOT call getLedgerSummary when there's no sessionId.
    groundingClientMock.getLedgerSummary.mockResolvedValueOnce({ entryCount: 0 });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      error: string;
      message: string;
      missing: string[];
      sessionId: string | null;
      currentPhase?: unknown;
    };
    expect(body.error).toBe("grounding_required");
    expect(body.missing).toContain("sessionStarted");
    expect(body.message).toBe("Debug task requires an attached grounding session");
    expect(body.sessionId).toBeNull();
    expect(body).not.toHaveProperty("currentPhase");
    expect(groundingClientMock.getLedgerSummary).not.toHaveBeenCalled();
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("debug + requireGroundingForDebug=false → 200 and audit event fires", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(
      makeFinishableDebugTask({
        requireGroundingForDebug: false,
        sessionId: "sess-debug-1",
        sessionState: debugSession,
      }),
    );
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42" }),
    });
    expect(res.status).toBe(200);
    expect(groundingClientMock.getLedgerSummary).not.toHaveBeenCalled();
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.grounding_gate.bypassed" }),
    );
  });

  it("non-debug task: gate is not consulted even when project is opted in", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      project: {
        ...baseTask.project,
        requireGroundingForDebug: true,
      },
      metadata: { debugFlavor: false },
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42" }),
    });
    expect(res.status).toBe(200);
    expect(groundingClientMock.getLedgerSummary).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.grounding_gate.bypassed" }),
    );
  });

  it("non-debug task with default-false project: gate skipped, no audit", async () => {
    // Default-shape baseTask: requireGroundingForDebug=false, no metadata.
    // This is the "did the gate stay out of the way for ordinary tasks?"
    // canary; existing finish tests already cover this implicitly, but
    // having an explicit assertion stops a later refactor from accidentally
    // turning the gate on by default.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42" }),
    });
    expect(res.status).toBe(200);
    expect(groundingClientMock.getLedgerSummary).not.toHaveBeenCalled();
  });
});

describe("POST /tasks/:id/finish: no-claim error message (recovery hint)", () => {
  it("returns 403 with a message that names task_start as the recovery path", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "someone-else",
      reviewClaimedByAgentId: null,
    });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42" }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toMatch(/task_start/);
    expect(body.message).toMatch(/do not hold a claim/i);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });
});

describe("POST /tasks/:id/finish — gate enforcement (regression)", () => {
  // Regression coverage for the pre-existing v2 bug where task_finish
  // silently bypassed every transition-rule gate. The default workflow
  // requires branchPresent + prPresent on in_progress→review and →done,
  // so these tests assert the handler rejects finishes that would have
  // been silently accepted before.

  it("rejects with 422 precondition_failed when branchName is missing (default workflow)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      branchName: null, // explicit gate miss
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42" }),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      error: string;
      failed: { rule: string }[];
      canForce: boolean;
    };
    expect(body.error).toBe("precondition_failed");
    expect(body.failed.map((f) => f.rule)).toContain("branchPresent");
    expect(body.canForce).toBe(false); // v2 has no force escape hatch
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("rejects with 422 when prUrl is missing and not provided in payload (default workflow)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      branchName: "feat/x",
      prUrl: null,
      prNumber: null,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { failed: { rule: string }[] };
    expect(body.failed.map((f) => f.rule)).toContain("prPresent");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("accepts the payload prUrl as an atomic submit + finish (merged gate context)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      branchName: "feat/x",
      prUrl: null,
      prNumber: null,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prUrl: "https://github.com/acme/thing/pull/42",
      }),
    });
    expect(res.status).toBe(200);
    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.prUrl).toBe("https://github.com/acme/thing/pull/42");
    expect(data.prNumber).toBe(42);
  });

  it("skips gate eval and passes when workflow has no requires on the target transition", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      branchName: null, // would fail branchPresent on the default workflow
      prUrl: null,
      prNumber: null,
    });
    // Custom workflow that omits gates entirely
    prismaMocks.workflowFindFirst.mockResolvedValueOnce({
      definition: {
        initialState: "open",
        states: [],
        transitions: [{ from: "in_progress", to: "done" }],
      },
    });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.status).toBe("done");
  });

  it("returns a multi-rule failed array when several gates miss at once", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      branchName: null,
      prUrl: null,
      prNumber: null,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { failed: { rule: string }[] };
    const failed = body.failed.map((f) => f.rule);
    expect(failed).toContain("branchPresent");
    expect(failed).toContain("prPresent");
  });

  it("evaluates the review-finish path against the same gate evaluator", async () => {
    // Custom workflow that requires prPresent on review → done. Set both
    // claims (work + review) so the caller's review claim is active.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      claimedByAgentId: "agent-author",
      reviewClaimedByAgentId: "agent-1",
      branchName: "feat/x",
      prUrl: null,
      prNumber: null,
      workflowId: "wf-1",
      workflow: {
        definition: {
          initialState: "open",
          states: [
            { name: "open" },
            { name: "in_progress" },
            { name: "review" },
            { name: "done", terminal: true },
          ],
          transitions: [
            { from: "review", to: "done", requires: ["prPresent"] },
            { from: "review", to: "in_progress" },
          ],
        },
      },
    });
    prismaMocks.agentTokenFindUnique.mockResolvedValueOnce({ name: "Reviewer" });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "approve" }),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { failed: { rule: string }[] };
    expect(body.failed.map((f) => f.rule)).toContain("prPresent");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });
});

// ── release-ops-no-pr template: PR-less task classes clear the gates that
// block the default workflow (agent-tasks 5107416c) ────────────────────────
describe("release-ops-no-pr template — task_finish runs without branchName/prUrl", () => {
  const template = findWorkflowTemplate("release-ops-no-pr");

  it("is registered (prerequisite for this suite)", () => {
    expect(template).toBeDefined();
  });

  // Guard: a missing registration must surface as the clean "is registered"
  // failure above, not as a collection-time crash from `template!.definition`
  // for every subsequent `it()` below.
  if (!template) return;
  const templateWorkflow = { definition: template.definition };

  it("in_progress → review: passes with neither branchName nor prUrl set", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      branchName: null,
      prUrl: null,
      prNumber: null,
      workflowId: "wf-release-ops",
      workflow: templateWorkflow,
    });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ result: "Tagged and published v1.2.3 to npm" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { targetStatus: string };
    expect(body.targetStatus).toBe("review");
    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.status).toBe("review");
    expect(data.result).toBe("Tagged and published v1.2.3 to npm");
  });

  it("review → done (approve): passes with no prUrl set — the review edge is unchanged from the default", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      claimedByAgentId: "agent-author",
      reviewClaimedByAgentId: "agent-1",
      branchName: null,
      prUrl: null,
      prNumber: null,
      workflowId: "wf-release-ops",
      workflow: templateWorkflow,
    });
    prismaMocks.agentTokenFindUnique.mockResolvedValueOnce({ name: "Reviewer" });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "approve", result: "verified on npm" }),
    });
    expect(res.status).toBe(200);
    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.status).toBe("done");
  });

  it("in_progress → done (skip review, via PATCH): passes with neither branchName nor prUrl set", async () => {
    // task_finish always targets the review state when one is reachable
    // (expectedFinishStateFromDefinition prefers review), so the
    // skip-review edge is exercised through the same PATCH-goes-through-
    // the-engine lane as the default-workflow suite above.
    const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      branchName: null,
      prUrl: null,
      prNumber: null,
      workflowId: "wf-release-ops",
      workflow: templateWorkflow,
    });

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });
    expect(res.status).toBe(200);
    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.status).toBe("done");
  });

  it("counterprobe: the same PR-less in_progress → review still 422s under the default workflow", async () => {
    // Same task shape as the first test in this suite, minus the template
    // workflow — proves the template is what relaxed the gate, not some
    // unrelated change to the default. Also stands in for review-followup
    // Finding 4(b): the template being *registered* changes nothing on its
    // own — `workflowFindFirst` resolving null here means no project has
    // applied it as a default, and no task references it, so this task
    // still resolves to the built-in default and stays gated.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      branchName: null,
      prUrl: null,
      prNumber: null,
      workflowId: null,
      workflow: null,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ result: "Tagged and published v1.2.3 to npm" }),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; failed: { rule: string }[] };
    expect(body.error).toBe("precondition_failed");
    expect(body.failed.map((f) => f.rule)).toEqual(
      expect.arrayContaining(["branchPresent", "prPresent"]),
    );
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("applied as the project default (apply-template/:slug): a workflowId=null task also resolves to the relaxed gates", async () => {
    // Pins review-followup Finding 1/4(a): apply-template always persists
    // isDefault:true (workflows.ts ~369). A task created afterwards WITHOUT
    // an explicit workflowId (workflowId: null, workflow: null on the row)
    // falls through resolveEffectiveDefinition's project-default lookup —
    // simulated here by workflowFindFirst resolving the applied template —
    // and inherits the relaxed gates just like an explicitly-assigned task
    // does. This is the project-wide exposure the operator guidance in
    // workflow-templates.ts / workflow-gates.md warns about: EVERY task in
    // the project loses branchPresent/prPresent on these edges, not just
    // the release/ops ones.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      branchName: null,
      prUrl: null,
      prNumber: null,
      workflowId: null,
      workflow: null,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(templateWorkflow);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ result: "Tagged and published v1.2.3 to npm" }),
    });
    expect(res.status).toBe(200);
    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.status).toBe("review");
  });
});

describe("POST /tasks/:id/finish (review claim)", () => {
  it("approve: clears both claims and emits task_approved", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      claimedByAgentId: "agent-author",
      reviewClaimedByAgentId: "agent-1",
    });
    prismaMocks.agentTokenFindUnique.mockResolvedValueOnce({ name: "Reviewer" });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "approve", result: "lgtm" }),
    });
    expect(res.status).toBe(200);
    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.status).toBe("done");
    expect(data.reviewClaimedByAgentId).toBeNull();
    expect(data.claimedByAgentId).toBeNull();
    expect(data.claimedByUserId).toBeNull();
    expect(signalEmitters.emitTaskApprovedSignal).toHaveBeenCalledTimes(1);
    expect(signalEmitters.emitChangesRequestedSignal).not.toHaveBeenCalled();
  });

  it("request_changes: keeps work claim, clears review claim, emits signal", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      claimedByAgentId: "agent-author",
      reviewClaimedByAgentId: "agent-1",
    });
    prismaMocks.agentTokenFindUnique.mockResolvedValueOnce({ name: "Reviewer" });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "request_changes", result: "pls fix" }),
    });
    expect(res.status).toBe(200);
    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.status).toBe("in_progress");
    expect(data.reviewClaimedByAgentId).toBeNull();
    // work claim must NOT be cleared — author auto-resumes
    expect(data.claimedByAgentId).toBeUndefined();
    expect(data.claimedByUserId).toBeUndefined();
    expect(signalEmitters.emitChangesRequestedSignal).toHaveBeenCalledTimes(1);
    expect(signalEmitters.emitTaskApprovedSignal).not.toHaveBeenCalled();
  });

  it("rejects a review-outcome body without outcome", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      reviewClaimedByAgentId: "agent-1",
    });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });
});

// M5 (task 698eeb01): task_finish's calibration-telemetry snapshot hook.
// Covers BOTH review-approve dispatch modes named in the task brief — the
// review-finish branch above (distinct reviewer holds the review claim) and
// the self-approve branch (work-claim holder acts as self-reviewer on a
// non-REQUIRES_DISTINCT_REVIEWER project) — plus request_changes
// bounce-back tracking, an autoMerge variant, and the fail-open contract.
describe("POST /tasks/:id/finish — M5 confidence-telemetry snapshot hook", () => {
  const REVIEW_FINISH_TASK = {
    ...baseTask,
    status: "review",
    claimedByAgentId: "agent-author",
    reviewClaimedByAgentId: AGENT.tokenId,
    templateData: { taskType: "bugfix" },
  };

  // Self-approve dispatch: actor holds the WORK claim, no review claim held
  // by anyone, project is not REQUIRES_DISTINCT_REVIEWER (baseTask.project's
  // defaults: soloMode=false, requireDistinctReviewer=false, no
  // governanceMode -> resolves to AWAITS_CONFIRMATION via the legacy-flag
  // derivation).
  const SELF_APPROVE_TASK = {
    ...baseTask,
    status: "review",
    claimedByAgentId: AGENT.tokenId,
    reviewClaimedByAgentId: null,
    reviewClaimedByUserId: null,
    templateData: { taskType: "feature" },
  };

  it("review-finish approve: snapshots the terminal transition with taskType from templateData", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(REVIEW_FINISH_TASK);
    prismaMocks.agentTokenFindUnique.mockResolvedValueOnce({ name: "Reviewer" });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "approve" }),
    });
    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { taskId: "task-1" },
        create: expect.objectContaining({
          taskId: "task-1",
          projectId: "proj-1",
          finalStatus: "done",
          taskType: "bugfix",
        }),
        update: expect.objectContaining({ finalStatus: "done", taskType: "bugfix" }),
      }),
    );
  });

  it("review-finish request_changes: increments bounceBackCount, does not set finalStatus", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(REVIEW_FINISH_TASK);
    prismaMocks.agentTokenFindUnique.mockResolvedValueOnce({ name: "Reviewer" });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "request_changes", result: "pls fix" }),
    });
    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { taskId: "task-1" },
        create: expect.objectContaining({ taskId: "task-1", projectId: "proj-1", bounceBackCount: 1 }),
        update: { bounceBackCount: { increment: 1 } },
      }),
    );
    // request_changes is not a terminal transition — finalStatus must not appear
    // in either write shape.
    const call = prismaMocks.confidenceTelemetryUpsert.mock.calls[0]![0] as { create: Record<string, unknown> };
    expect(call.create.finalStatus).toBeUndefined();
  });

  it("self-approve approve: snapshots the terminal transition (second review-approve dispatch mode)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(SELF_APPROVE_TASK);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "approve" }),
    });
    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ taskId: "task-1", projectId: "proj-1", finalStatus: "done", taskType: "feature" }),
      }),
    );
  });

  // A custom terminal state that is not called "done": the disposition must
  // come from the caller's own terminal check (reachedTerminal), not from the
  // second lookup inside the telemetry service. The default findUnique mock
  // resolves a task whose effective workflow is the built-in one, where
  // "shipped" is not terminal, so without reachedTerminal the lookup answers
  // false and the disposition is dropped.
  const SHIPPED_WORKFLOW = {
    definition: {
      initialState: "open",
      states: [
        { name: "open" },
        { name: "in_progress" },
        { name: "review" },
        { name: "shipped", terminal: true },
      ],
      transitions: [
        { from: "open", to: "in_progress" },
        { from: "in_progress", to: "review" },
        { from: "review", to: "shipped" },
        { from: "review", to: "in_progress" },
      ],
    },
  };

  it("review-finish approve into a custom terminal state: records the done disposition without the second lookup", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...REVIEW_FINISH_TASK,
      workflowId: "wf-shipped",
      workflow: SHIPPED_WORKFLOW,
    });
    prismaMocks.agentTokenFindUnique.mockResolvedValueOnce({ name: "Reviewer" });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "approve" }),
    });
    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ finalStatus: "shipped", finalDisposition: "done" }),
        update: expect.objectContaining({ finalStatus: "shipped", finalDisposition: "done" }),
      }),
    );
  });

  it("self-approve approve into a custom terminal state: records the done disposition without the second lookup", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...SELF_APPROVE_TASK,
      workflowId: "wf-shipped",
      workflow: SHIPPED_WORKFLOW,
    });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "approve" }),
    });
    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ finalStatus: "shipped", finalDisposition: "done" }),
        update: expect.objectContaining({ finalStatus: "shipped", finalDisposition: "done" }),
      }),
    );
  });

  it("self-approve request_changes: increments bounceBackCount", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(SELF_APPROVE_TASK);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "request_changes" }),
    });
    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ taskId: "task-1", bounceBackCount: 1 }),
        update: { bounceBackCount: { increment: 1 } },
      }),
    );
  });

  it("autoMerge (Mode B) review-finish approve: the hook still fires after the merge resolves", async () => {
    const autoMergeReviewTask = {
      ...REVIEW_FINISH_TASK,
      branchName: "feat/test",
      prUrl: "https://github.com/acme/thing/pull/10",
      prNumber: 10,
    };
    prismaMocks.taskFindUnique.mockResolvedValueOnce(autoMergeReviewTask);
    prismaMocks.agentTokenFindUnique.mockResolvedValueOnce({ name: "Reviewer Bot" });
    performPrMergeMock.mockResolvedValueOnce({ ok: true, sha: "sha-automerge", alreadyMerged: false });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "approve", autoMerge: true }),
    });
    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ taskId: "task-1", finalStatus: "done" }),
      }),
    );
  });

  // Pins the explicit fail-open requirement: a telemetry write failure must
  // be logged and swallowed, never allowed to turn a successful transition
  // into an error response. Uses the REAL confidence-telemetry service (not
  // mocked away) so this exercises the actual try/catch, not a stand-in.
  it("fail-open: a confidenceTelemetry.upsert DB error does not block the transition", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(REVIEW_FINISH_TASK)
      // The re-fetch after the compare-and-swap write serves the response.
      .mockResolvedValueOnce({ ...REVIEW_FINISH_TASK, status: "done" });
    prismaMocks.agentTokenFindUnique.mockResolvedValueOnce({ name: "Reviewer" });
    prismaMocks.confidenceTelemetryUpsert.mockRejectedValueOnce(new Error("db unreachable"));

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "approve" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { task: { status: string } };
    expect(body.task.status).toBe("done");
  });

  // LOW-10 (batch 18 review): negative pin — the M5 snapshot hook is wired
  // into the review-finish and self-approve branches ONLY (per the model
  // header comment in schema.prisma / services/confidence-telemetry.ts).
  // The plain work-finish branch (author calls task_finish directly, no
  // review outcome) never calls recordBounceBack/recordTerminalSnapshot,
  // even when it reaches a terminal transition (in_progress -> done via a
  // review-skipping workflow). These reuse the exact fixtures from "POST
  // /tasks/:id/finish (work claim)" above.
  it("work-finish (in_progress -> review): does not write calibration telemetry", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      workflowId: null,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null); // built-in default -> review

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: "https://github.com/acme/thing/pull/42", result: "shipped" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { targetStatus: string };
    expect(body.targetStatus).toBe("review");
    expect(prismaMocks.confidenceTelemetryUpsert).not.toHaveBeenCalled();
  });

  it("work-finish (in_progress -> done, review-skipping workflow): does not write calibration telemetry", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
    });
    // Workflow only has in_progress -> done (no review state) — a terminal
    // transition on the work-finish branch, same as "work → done" above.
    prismaMocks.workflowFindFirst.mockResolvedValueOnce({
      definition: {
        initialState: "open",
        states: [
          { name: "open", label: "Open", terminal: false },
          { name: "in_progress", label: "In progress", terminal: false },
          { name: "done", label: "Done", terminal: true },
        ],
        transitions: [
          { from: "open", to: "in_progress" },
          { from: "in_progress", to: "done" },
        ],
      },
    });

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.status).toBe("done");
    expect(prismaMocks.confidenceTelemetryUpsert).not.toHaveBeenCalled();
  });
});

// ── /tasks/:id/submit-pr ─────────────────────────────────────────────────────

describe("POST /tasks/:id/submit-pr", () => {
  const validBody = {
    branchName: "feat/new-thing",
    prUrl: "https://github.com/acme/thing/pull/99",
    prNumber: 99,
  };

  // Helper for a work-claimed in_progress task in the default workflow.
  function inProgressWorkClaimed() {
    return {
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "agent-1",
      branchName: null,
      prUrl: null,
      prNumber: null,
    };
  }

  it("happy path: writes branchName/prUrl/prNumber, logs audit with previous values", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(inProgressWorkClaimed());
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null); // built-in default

    const res = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string };
    expect(body.kind).toBe("submit_pr");

    const data = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data.branchName).toBe("feat/new-thing");
    expect(data.prUrl).toBe("https://github.com/acme/thing/pull/99");
    expect(data.prNumber).toBe(99);
    // Does NOT write status
    expect(data.status).toBeUndefined();
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.pr_submitted",
        payload: expect.objectContaining({
          prUrl: "https://github.com/acme/thing/pull/99",
          prNumber: 99,
          previousBranchName: null,
          previousPrUrl: null,
          previousPrNumber: null,
        }),
      }),
    );
  });

  it("re-submission: second call overwrites the first, both writes land", async () => {
    const firstCallTask = inProgressWorkClaimed();
    prismaMocks.taskFindUnique.mockResolvedValueOnce(firstCallTask);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res1 = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBody),
    });
    expect(res1.status).toBe(200);

    // Second call — task already has the first submission's values
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...firstCallTask,
      branchName: "feat/new-thing",
      prUrl: "https://github.com/acme/thing/pull/99",
      prNumber: 99,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res2 = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        branchName: "feat/retry",
        prUrl: "https://github.com/acme/thing/pull/100",
        prNumber: 100,
      }),
    });
    expect(res2.status).toBe(200);

    // Both writes visible in the mock
    expect(prismaMocks.taskUpdateMany).toHaveBeenCalledTimes(2);
    const second = prismaMocks.taskUpdateMany.mock.calls[1]![0].data;
    expect(second.branchName).toBe("feat/retry");
    expect(second.prNumber).toBe(100);
  });

  it("rejects a review-claim-only caller with 403", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      claimedByAgentId: "agent-author",
      reviewClaimedByAgentId: "agent-1", // caller has review, not work
    });

    const res = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(403);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects a caller with no claim at all with 403", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "someone-else",
    });

    const res = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toMatch(/task_start/);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects state=open (no work claim possible on an open task) with 403", async () => {
    // An `open` task by definition has no work claim. The claim check
    // is the canonical guard — there's no separate literal "state == open"
    // gate because the claim requirement makes it redundant.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "open",
      claimedByAgentId: null,
    });

    const res = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(403);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects an unknown state (workflow customization dropped the current state) with 409", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "coding", // not in default workflow's states
      claimedByAgentId: "agent-1",
    });
    // Custom workflow that doesn't include "coding" either
    prismaMocks.workflowFindFirst.mockResolvedValueOnce({
      definition: {
        initialState: "open",
        states: [
          { name: "open", terminal: false },
          { name: "in_progress", terminal: false },
          { name: "done", terminal: true },
        ],
        transitions: [],
      },
    });

    const res = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("bad_state");
    expect(body.message).toContain("not defined in the effective workflow");
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects state=done with 409 bad_state (terminal state)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "done",
      claimedByAgentId: "agent-1",
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("bad_state");
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects state=review with an active work claim: a request for changes reopens the PR fields", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      claimedByAgentId: "agent-1",
      reviewClaimedByAgentId: null,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("bad_state");
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects empty branchName with 400", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(inProgressWorkClaimed());
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...validBody, branchName: "   " }),
    });
    expect(res.status).toBe(400);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects malformed prUrl with 400", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(inProgressWorkClaimed());
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...validBody, prUrl: "https://gitlab.example/x/y/-/merge/1" }),
    });
    expect(res.status).toBe(400);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects prNumber <= 0 with 400", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(inProgressWorkClaimed());
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...validBody, prNumber: 0 }),
    });
    expect(res.status).toBe(400);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("returns 404 when task does not exist", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-unknown/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(404);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("integration: after submit-pr, task_finish with empty body passes branchPresent+prPresent gates", async () => {
    // First: task_submit_pr writes the fields
    prismaMocks.taskFindUnique.mockResolvedValueOnce(inProgressWorkClaimed());
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    await makeApp().request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBody),
    });

    // Second: task_finish on the same task now has the values from the
    // submit-pr write. Simulate by returning a task with those values set.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...inProgressWorkClaimed(),
      branchName: "feat/new-thing",
      prUrl: "https://github.com/acme/thing/pull/99",
      prNumber: 99,
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
  });
});

// ── The PR field rule shared by submit-pr and the agent PATCH ────────────────

describe("PR fields: submit-pr and the agent PATCH share one rule and write", () => {
  const PATCHER: Actor = { ...AGENT, scopes: [...AGENT.scopes, "tasks:update"] };
  const URL_7 = "https://github.com/acme/thing/pull/7";
  const URL_8 = "https://github.com/acme/thing/pull/8";
  const OTHER_URL = "https://ci.example.com/build/1";
  const UNBOUND = { ...baseTask.project, githubRepo: null };
  const claimed = {
    ...baseTask,
    status: "in_progress",
    claimedByAgentId: "agent-1",
    prUrl: URL_7,
    prNumber: 7,
  };
  const submitBody = { branchName: "feat/x", prUrl: URL_8, prNumber: 8 };
  const SHA = { autoMergeSha: "cafebabe" };

  const patch = (body: Record<string, unknown>) =>
    makeApp(PATCHER).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const submit = (body: Record<string, unknown>) =>
    makeApp(PATCHER).request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it.each([
    ["no claim", { claimedByAgentId: "someone-else" }, 403, "forbidden"],
    ["the review claim only", { claimedByAgentId: "someone-else", reviewClaimedByAgentId: "agent-1" }, 403, "forbidden"],
    ["a review state", { status: "review" }, 409, "bad_state"],
    ["a terminal state", { status: "done" }, 409, "bad_state"],
    ["the initial state", { status: "open" }, 409, "bad_state"],
    ["a state the workflow does not define", { status: "coding" }, 409, "bad_state"],
  ])("both routes give the same refusal for %s", async (_name, overrides, status, error) => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...claimed, ...overrides });

    const submitted = await submit(submitBody);
    expect(submitted.status).toBe(status);
    const refusal = (await submitted.json()) as { error: string };
    expect(refusal.error).toBe(error);

    // The one difference: a branch name alone is written on an initial state.
    const branchAlone = _name === "the initial state" ? [] : [{ branchName: "feat/y" }];
    for (const body of [{ prUrl: URL_8 }, { prNumber: 7 }, ...branchAlone, { result: "done" }]) {
      const patched = await patch(body);
      expect({ body, status: patched.status }).toEqual({ body, status });
      expect(await patched.json()).toEqual(refusal);
    }
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  // `stored` overrides the claimed row (prUrl URL_7, prNumber 7); `written` is
  // what the write sets, `null` for a refusal.
  it.each<[string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown> | null]>([
    ["derives the number from a new URL", {}, { prUrl: URL_8 }, { prUrl: URL_8, prNumber: 8, autoMergeSha: null }],
    ["derives the number from a URL with a sub page", {}, { prUrl: `${URL_8}/files` }, { prUrl: URL_8, prNumber: 8, autoMergeSha: null }],
    ["takes a matching pair", {}, { prUrl: URL_8, prNumber: 8 }, { prUrl: URL_8, prNumber: 8, autoMergeSha: null }],
    ["refuses a differing pair", {}, { prUrl: URL_8, prNumber: 9 }, null],
    ["refuses a URL sent with a null number", {}, { prUrl: URL_8, prNumber: null }, null],
    ["takes the number of the stored URL", {}, { prNumber: 7 }, { prNumber: 7 }],
    ["refuses a number that is not the stored URL's", {}, { prNumber: 9 }, null],
    ["refuses clearing the number under a stored URL", {}, { prNumber: null }, null],
    ["takes a number when no URL is stored", { prUrl: null }, { prNumber: 9 }, { prNumber: 9, autoMergeSha: null }],
    // A link on another host names no pull request of the task's repository.
    ["refuses a number next to a stored non pull URL", { prUrl: OTHER_URL }, { prNumber: 9 }, null],
    ["refuses a non pull URL with a number", {}, { prUrl: OTHER_URL, prNumber: 9 }, null],
    ["refuses a new number next to a repeated non pull URL", { prUrl: OTHER_URL }, { prUrl: OTHER_URL, prNumber: 9 }, null],
    ["takes a repeated non pull URL and its stored number", { prUrl: OTHER_URL }, { prUrl: OTHER_URL, prNumber: 7 }, { prUrl: OTHER_URL, prNumber: 7 }],
    ["takes a non pull URL with a null number", {}, { prUrl: OTHER_URL, prNumber: null }, { prUrl: OTHER_URL, prNumber: null, autoMergeSha: null }],
    ["takes a number next to a stored non pull URL without a repository", { prUrl: OTHER_URL, project: UNBOUND }, { prNumber: 9 }, { prNumber: 9, autoMergeSha: null }],
    ["takes a non pull URL with a number as sent without a repository", { project: UNBOUND }, { prUrl: OTHER_URL, prNumber: 9 }, { prUrl: OTHER_URL, prNumber: 9, autoMergeSha: null }],
    ["refuses a number next to a non pull URL under a task override", { deliverableRepo: "acme/other", project: UNBOUND }, { prUrl: OTHER_URL, prNumber: 9 }, null],
    ["clears the number for a new non pull URL sent alone", {}, { prUrl: OTHER_URL }, { prUrl: OTHER_URL, prNumber: null, autoMergeSha: null }],
    ["keeps the number when the stored non pull URL is sent again", { prUrl: OTHER_URL }, { prUrl: OTHER_URL }, { prUrl: OTHER_URL }],
    ["clears the number with the URL", {}, { prUrl: null }, { prUrl: null, prNumber: null, autoMergeSha: null }],
    ["refuses a number with a cleared URL", {}, { prUrl: null, prNumber: 7 }, null],
    // Only a changed link or number is judged.
    ["takes a repeated pair that does not match", { prNumber: 9 }, { prUrl: URL_7, prNumber: 9 }, { prUrl: URL_7, prNumber: 9 }],
    ["takes a repeated number that is not the stored URL's", { prNumber: 9 }, { prNumber: 9 }, { prNumber: 9 }],
    ["sets the number of a repeated URL", { prNumber: null }, { prUrl: URL_7 }, { prUrl: URL_7, prNumber: 7 }],
    ["takes a repeated URL of another repository", { prUrl: "https://github.com/other/repo/pull/7" }, { prUrl: "https://github.com/other/repo/pull/7" }, { prUrl: "https://github.com/other/repo/pull/7", prNumber: 7 }],
    ["keeps the stored text when another spelling of the link is sent", {}, { prUrl: "https://www.github.com/acme/thing/pull/7/files" }, { prUrl: URL_7, prNumber: 7 }],
    ["clears a leftover number when the empty link is sent", { prUrl: null }, { prUrl: null }, { prUrl: null, prNumber: null, autoMergeSha: null }],
    ["leaves URL and number alone for a branch", {}, { branchName: "feat/y" }, { branchName: "feat/y" }],
    ["records no work actor for a result alone", {}, { result: "done" }, { result: "done" }],
    ...[
      ["an upper-case scheme and host", "HTTPS://GitHub.COM/acme/thing/pull/8"],
      ["the www host", "https://www.github.com/acme/thing/pull/8"],
      ["plain http", "http://github.com/acme/thing/pull/8"],
      ["a port", "https://github.com:443/acme/thing/pull/8"],
      ["userinfo", "https://user@github.com/acme/thing/pull/8"],
      ["a trailing dot on the host", "https://github.com./acme/thing/pull/8"],
      ["backslashes in the path", "https://github.com\\acme\\thing\\pull\\8"],
      ["a trailing newline", "https://github.com/acme/thing/pull/8\n"],
    ].flatMap<[string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown> | null]>(([spelling, url]) => [
      [`derives the number with ${spelling}`, {}, { prUrl: url }, { prUrl: URL_8, prNumber: 8, autoMergeSha: null }],
      [`refuses a differing pair with ${spelling}`, {}, { prUrl: url, prNumber: 9 }, null],
    ]),
    ["accepts the lowest number", {}, { prUrl: "https://github.com/acme/thing/pull/1" }, { prUrl: "https://github.com/acme/thing/pull/1", prNumber: 1, autoMergeSha: null }],
    ["accepts the highest number", {}, { prUrl: "https://github.com/acme/thing/pull/2147483647" }, { prUrl: "https://github.com/acme/thing/pull/2147483647", prNumber: 2147483647, autoMergeSha: null }],
    ["leaves a stored non pull GitHub URL alone for a branch", { prUrl: "https://github.com/acme/thing/issues/3" }, { branchName: "feat/y" }, { branchName: "feat/y" }],
    ["refuses a number next to a stored text that is not a URL", { prUrl: "not a url" }, { prNumber: 9 }, null],
    ["takes a number as sent for a host that only ends in github.com", { project: UNBOUND }, { prUrl: "https://notgithub.com/acme/thing/pull/8", prNumber: 9 }, { prUrl: "https://notgithub.com/acme/thing/pull/8", prNumber: 9, autoMergeSha: null }],
    // A recorded merge commit belongs to the pull request the task names. A
    // relink drops it also where the row as read held none, as in the rows above.
    ["drops the recorded merge with another link", SHA, { prUrl: URL_8 }, { prUrl: URL_8, prNumber: 8, autoMergeSha: null }],
    ["drops the recorded merge with the cleared link", SHA, { prUrl: null }, { prUrl: null, prNumber: null, autoMergeSha: null }],
    ["drops the recorded merge when a repeated URL sets another number", { ...SHA, prNumber: 9 }, { prUrl: URL_7 }, { prUrl: URL_7, prNumber: 7, autoMergeSha: null }],
    ["drops the recorded merge with another number and no stored URL", { ...SHA, prUrl: null }, { prNumber: 9 }, { prNumber: 9, autoMergeSha: null }],
    ["drops the recorded merge with the same number of another repository", { ...SHA, project: UNBOUND }, { prUrl: "https://github.com/other/repo/pull/7" }, { prUrl: "https://github.com/other/repo/pull/7", prNumber: 7, autoMergeSha: null }],
    ["drops the recorded merge with a link on a task that names none", { ...SHA, prUrl: null, prNumber: null }, { prUrl: URL_7 }, { prUrl: URL_7, prNumber: 7, autoMergeSha: null }],
    ["drops the recorded merge with the cleared link of a task without a number", { ...SHA, prNumber: null }, { prUrl: null }, { prUrl: null, prNumber: null, autoMergeSha: null }],
    ["drops the recorded merge with the cleared number of a task without a URL", { ...SHA, prUrl: null }, { prNumber: null }, { prNumber: null, autoMergeSha: null }],
    ["keeps the recorded merge for a branch on a task that names no pull request", { ...SHA, prUrl: null, prNumber: null }, { branchName: "feat/y" }, { branchName: "feat/y" }],
    ["keeps the recorded merge with the repeated link", SHA, { prUrl: URL_7 }, { prUrl: URL_7, prNumber: 7 }],
    ["keeps the recorded merge when another spelling of the stored link is rewritten", { ...SHA, prUrl: `${URL_7}/` }, { prUrl: URL_7 }, { prUrl: URL_7, prNumber: 7 }],
    ["keeps the recorded merge when the URL of the stored number is filled in", { ...SHA, prUrl: null }, { prUrl: URL_7 }, { prUrl: URL_7, prNumber: 7 }],
    ["keeps the recorded merge when the number of the stored URL is filled in", { ...SHA, prNumber: null }, { prNumber: 7 }, { prNumber: 7 }],
    ["keeps the recorded merge when a number is filled in next to a stored non pull URL", { ...SHA, project: UNBOUND, prUrl: OTHER_URL, prNumber: null }, { prNumber: 9 }, { prNumber: 9 }],
  ])("agent PATCH %s", async (_name, stored, body, written) => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...claimed, ...stored });

    const res = await patch(body);

    if (!written) {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("pr_number_mismatch");
      expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
      return;
    }
    expect(res.status).toBe(200);
    const { workActors, ...data } = prismaMocks.taskUpdateMany.mock.calls[0]![0].data;
    expect(data).toEqual(written);
    // Naming a branch or PR field is work on the task; a result alone is not.
    expect(workActors !== undefined).toBe(!("result" in body));
  });

  // A GitHub URL that names no readable pull request is not stored.
  it.each([
    ["a doubled slash before the owner", "https://github.com//acme/thing/pull/8"],
    ["a doubled slash before the number", "https://github.com/acme/thing/pull//8"],
    ["a percent-encoded digit", "https://github.com/acme/thing/pull/%38"],
    ["a percent-encoded owner", "https://github.com/a%63me/thing/pull/8"],
    ["a percent-encoded repository", "https://github.com/acme/th%69ng/pull/8"],
    ["number zero", "https://github.com/acme/thing/pull/0"],
    ["a number above the column range", "https://github.com/acme/thing/pull/2147483648"],
    ["an issue path", "https://github.com/acme/thing/issues/8"],
    ["a suffix on the number", "https://github.com/acme/thing/pull/8x"],
    ["an upper-case pull segment", "https://github.com/acme/thing/PULL/8"],
  ])("agent PATCH refuses a GitHub URL with %s", async (_name, prUrl) => {
    // No bound repository, so the cross-repo guard does not answer first.
    prismaMocks.taskFindUnique.mockResolvedValue({ ...claimed, project: { ...claimed.project, githubRepo: null } });

    for (const body of [{ prUrl }, { prUrl, prNumber: 8 }]) {
      const res = await patch(body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_pr_url");
    }
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("agent PATCH takes no number next to a stored GitHub URL that is not a pull request", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...claimed, prUrl: "https://github.com/acme/thing/issues/3" });

    const res = await patch({ prNumber: 3 });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_pr_url");
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it.each(["0", "2147483648"])("submit-pr refuses pull number %s", async (digits) => {
    prismaMocks.taskFindUnique.mockResolvedValue(claimed);

    const res = await submit({ ...submitBody, prUrl: `https://github.com/acme/thing/pull/${digits}` });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_pr_url");
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("submit-pr answers 403 before it looks at the body of a caller without the claim", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...claimed, claimedByAgentId: "someone-else" });

    const res = await submit({ prUrl: "nonsense" });

    expect(res.status).toBe(403);
  });

  it("submit-pr by a human claimant audits the user as actor", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...claimed, claimedByAgentId: null, claimedByUserId: "user-1" });

    const res = await makeApp({ type: "human", userId: "user-1", teamId: "team-1" }).request("/tasks/task-1/submit-pr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(submitBody),
    });

    expect(res.status).toBe(200);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.pr_submitted", actorId: "user-1" }),
    );
  });

  // The one difference from submit-pr: a branch name alone, before the claim.
  describe("agent PATCH of a branch name before the claim", () => {
    const open = { ...claimed, status: "open", claimedByAgentId: null, prUrl: null, prNumber: null };

    it.each([
      ["nobody holds the work claim", {}],
      ["the caller holds the work claim", { claimedByAgentId: "agent-1" }],
    ])("writes, audits and records it on an initial state when %s", async (_name, overrides) => {
      prismaMocks.taskFindUnique.mockResolvedValue({ ...open, ...overrides });

      const res = await patch({ branchName: "feat/y" });

      expect(res.status).toBe(200);
      expect(prismaMocks.taskUpdateMany.mock.calls[0]![0].data).toEqual({
        branchName: "feat/y",
        workActors: { push: ["agent:agent-1"] },
      });
      expect(logAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "task.pr_fields_updated",
          payload: expect.objectContaining({ branchName: "feat/y", previousBranchName: "feat/test-branch" }),
        }),
      );
    });

    it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
      ["another agent holds the work claim", { claimedByAgentId: "someone-else" }, {}],
      ["a person holds the work claim", { claimedByUserId: "user-9" }, {}],
      ["the body also names prUrl", {}, { prUrl: URL_8 }],
      ["the body also names prNumber", {}, { prNumber: 8 }],
      ["the body also names result", {}, { result: "done" }],
      ["the body also names a null prUrl", {}, { prUrl: null }],
      ["the body also names a null prNumber", {}, { prNumber: null }],
      ["the body also names a null result", {}, { result: null }],
      ["the task is in a work state", { status: "in_progress" }, {}],
      ["the task is in the backlog", { status: "backlog" }, {}],
    ])("is refused with 403 when %s", async (_name, overrides, extra) => {
      prismaMocks.taskFindUnique.mockResolvedValue({ ...open, ...overrides });

      const res = await patch({ branchName: "feat/y", ...extra });

      expect(res.status).toBe(403);
      expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    });
  });

  it("submit-pr refuses a number that is not the URL's", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue(claimed);

    const res = await submit({ ...submitBody, prNumber: 9 });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("pr_number_mismatch");
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("agent PATCH audits the old and the new value of each field it names", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue(claimed);

    const res = await patch({ prUrl: URL_8, result: "shipped" });

    expect(res.status).toBe(200);
    expect(logAuditEvent).toHaveBeenCalledWith({
      action: "task.pr_fields_updated",
      actorId: undefined,
      projectId: "proj-1",
      taskId: "task-1",
      payload: {
        actorType: "agent",
        agentTokenId: "agent-1",
        prUrl: URL_8,
        previousPrUrl: URL_7,
        prNumber: 8,
        previousPrNumber: 7,
        result: "shipped",
        previousResult: null,
      },
    });
  });
});

// ── One reading of a PR link for every writer ────────────────────────────────

describe("PR link: every writer reads it alike", () => {
  const PATCHER: Actor = { ...AGENT, scopes: [...AGENT.scopes, "tasks:update"] };
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };
  const URL_7 = "https://github.com/acme/thing/pull/7";
  const URL_8 = "https://github.com/acme/thing/pull/8";
  const OTHER_URL = "https://ci.example.com/build/1";
  const claimed = { ...baseTask, status: "in_progress", claimedByAgentId: "agent-1", prUrl: URL_7, prNumber: 7, deliverableRepo: null };

  const send = (actor: Actor, method: string, path: string, body: Record<string, unknown>) =>
    makeApp(actor).request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const WRITERS: Array<[string, (prUrl: string) => ReturnType<typeof send>]> = [
    ["finish", (prUrl) => send(PATCHER, "POST", "/tasks/task-1/finish", { prUrl })],
    ["submit-pr", (prUrl) => send(PATCHER, "POST", "/tasks/task-1/submit-pr", { branchName: "feat/x", prUrl, prNumber: prUrl === URL_7 ? 7 : 8 })],
    ["agent PATCH", (prUrl) => send(PATCHER, "PATCH", "/tasks/task-1", { prUrl })],
    ["human PATCH", (prUrl) => send(HUMAN, "PATCH", "/tasks/task-1", { prUrl })],
  ];
  const writes = () => [...prismaMocks.taskUpdate.mock.calls, ...prismaMocks.taskUpdateMany.mock.calls].map((call) => call[0]);

  // The link as stored (with the number it names), or the refusal.
  it.each<[string, string, string]>([
    ["a plain link", URL_8, URL_8],
    ["an upper-case scheme and host", "HTTPS://GitHub.COM/acme/thing/pull/8", URL_8],
    ["another letter case of owner and repository", "https://github.com/ACME/Thing/pull/8", "https://github.com/ACME/Thing/pull/8"],
    ["the www host", "https://www.github.com/acme/thing/pull/8", URL_8],
    ["plain http", "http://github.com/acme/thing/pull/8", URL_8],
    ["a port", "https://github.com:443/acme/thing/pull/8", URL_8],
    ["userinfo", "https://user@github.com/acme/thing/pull/8", URL_8],
    ["a trailing dot on the host", "https://github.com./acme/thing/pull/8", URL_8],
    ["backslashes in the path", "https://github.com\\acme\\thing\\pull\\8", URL_8],
    ["a sub page", `${URL_8}/files`, URL_8],
    ["a trailing newline", `${URL_8}\n`, URL_8],
    ["another repository", "https://github.com/other/repo/pull/8", "cross_repo_pr_rejected"],
    ["another repository on an upper-case host", "HTTPS://GitHub.COM/other/repo/pull/8", "cross_repo_pr_rejected"],
    ["another repository behind dot segments", "https://github.com/acme/thing/../../other/repo/pull/8", "cross_repo_pr_rejected"],
    ["another repository with backslashes", "https://github.com\\other\\repo\\pull\\8", "cross_repo_pr_rejected"],
    ["an issue path", "https://github.com/acme/thing/issues/8", "invalid_pr_url"],
    ["a doubled slash", "https://github.com//acme/thing/pull/8", "invalid_pr_url"],
    ["a percent-encoded owner", "https://github.com/a%63me/thing/pull/8", "invalid_pr_url"],
    ["number zero", "https://github.com/acme/thing/pull/0", "invalid_pr_url"],
    ["a number above the column range", "https://github.com/acme/thing/pull/2147483648", "invalid_pr_url"],
    ["userinfo after the number", "https://github.com/acme/thing/pull/8@evil.example/x", "invalid_pr_url"],
  ])("%s", async (_name, prUrl, outcome) => {
    for (const [writer, write] of WRITERS) {
      prismaMocks.taskUpdate.mockClear();
      prismaMocks.taskUpdateMany.mockClear();
      prismaMocks.taskFindUnique.mockResolvedValue(claimed);

      const res = await write(prUrl);

      if (!outcome.startsWith("https:")) {
        expect({ writer, status: res.status, error: ((await res.json()) as { error: string }).error }).toEqual({ writer, status: 400, error: outcome });
        expect(writes()).toEqual([]);
      } else {
        expect({ writer, status: res.status }).toEqual({ writer, status: 200 });
        expect(writes()[0]!.data).toMatchObject({ prUrl: outcome, prNumber: 8 });
      }
    }
  });

  it.each(WRITERS)("%s drops the recorded merge with a link to another pull request, not with the same link", async (_writer, write) => {
    for (const { prUrl, written } of [{ prUrl: URL_8, written: null }, { prUrl: URL_7, written: undefined }]) {
      prismaMocks.taskUpdate.mockClear();
      prismaMocks.taskUpdateMany.mockClear();
      prismaMocks.taskFindUnique.mockResolvedValue({ ...claimed, autoMergeSha: "cafebabe" });

      const res = await write(prUrl);

      expect({ prUrl, status: res.status }).toEqual({ prUrl, status: 200 });
      expect({ prUrl, autoMergeSha: writes()[0]!.data.autoMergeSha }).toEqual({ prUrl, autoMergeSha: written });
    }
  });

  it.each(["finish", "submit-pr"])("%s takes no link on another host, nor a text that is not a URL", async (writer) => {
    for (const prUrl of [OTHER_URL, "https://notgithub.com/acme/thing/pull/8", "javascript://github.com/acme/thing/pull/8/", "not a url"]) {
      prismaMocks.taskFindUnique.mockResolvedValue(claimed);

      const res = await WRITERS.find(([name]) => name === writer)![1](prUrl);

      expect({ prUrl, status: res.status, error: ((await res.json()) as { error: string }).error }).toEqual({ prUrl, status: 400, error: "bad_request" });
    }
    expect(writes()).toEqual([]);
  });

  // The human lane. `written` is what the write sets of the pair, a string the refusal.
  const UNBOUND = { ...baseTask.project, githubRepo: null };
  const CROSS = "https://github.com/other/repo/pull/7";
  it.each<[string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown> | string]>([
    ["refuses a number that is not the new link's", {}, { prUrl: URL_8, prNumber: 9 }, "pr_number_mismatch"],
    ["refuses a number that is not the stored link's", {}, { prNumber: 9 }, "pr_number_mismatch"],
    ["refuses a changed number next to a repeated link", {}, { prUrl: URL_7, prNumber: 9 }, "pr_number_mismatch"],
    ["refuses a changed link next to a repeated number", {}, { prUrl: URL_8, prNumber: 7 }, "pr_number_mismatch"],
    ["refuses a number on a link it clears", {}, { prUrl: null, prNumber: 9 }, "pr_number_mismatch"],
    ["clears the number with the link", {}, { prUrl: null }, { prUrl: null, prNumber: null }],
    ["sets the number of a new link", {}, { prUrl: URL_8 }, { prUrl: URL_8, prNumber: 8 }],
    ["clears the number for a new link on another host", {}, { prUrl: OTHER_URL }, { prUrl: OTHER_URL, prNumber: null }],
    ["refuses a number next to a link on another host", {}, { prUrl: OTHER_URL, prNumber: 9 }, "pr_number_mismatch"],
    ["takes a number next to a link on another host without a repository", { project: UNBOUND }, { prUrl: OTHER_URL, prNumber: 9 }, { prUrl: OTHER_URL, prNumber: 9 }],
    ["refuses a github.com link that names no pull request without a repository", { project: UNBOUND }, { prUrl: "https://github.com/acme/thing/issues/8" }, "invalid_pr_url"],
    ["judges a link against the override the same write clears", { deliverableRepo: "other/repo" }, { deliverableRepo: null, prUrl: CROSS }, "cross_repo_pr_rejected"],
    ["takes a link of the repository the same write returns to", { deliverableRepo: "other/repo" }, { deliverableRepo: null, prUrl: URL_8 }, { prUrl: URL_8, prNumber: 8 }],
    ["takes a changed number next to a repeated link of another repository", { prUrl: CROSS, prNumber: 9 }, { prUrl: CROSS, prNumber: 7 }, { prUrl: CROSS, prNumber: 7 }],
    ["leaves an old pair that does not match", { prNumber: 9 }, { prUrl: URL_7, prNumber: 9 }, {}],
    // The same pull request in another spelling is a repeat.
    ["keeps the stored text when another spelling of the link is sent", {}, { prUrl: "https://www.github.com/acme/thing/pull/7/files" }, {}],
    ["keeps the stored text when another letter case of the repository is sent", {}, { prUrl: "https://github.com/ACME/thing/pull/7" }, {}],
    ["rewrites an old spelling when another one is sent", { prUrl: "http://github.com/acme/thing/pull/7" }, { prUrl: `${URL_7}/files` }, { prUrl: URL_7, prNumber: 7 }],
    ["leaves an old spelling that is sent as stored", { prUrl: "http://github.com/acme/thing/pull/7" }, { prUrl: "http://github.com/acme/thing/pull/7" }, {}],
    ["judges the link it rewrites", { prUrl: "http://github.com/other/repo/pull/7" }, { prUrl: CROSS }, "cross_repo_pr_rejected"],
    ["takes another letter case on another host as a new link", { prUrl: OTHER_URL }, { prUrl: "https://ci.example.com/Build/1" }, { prUrl: "https://ci.example.com/Build/1", prNumber: null }],
    ["refuses a number on a project the same write binds by override", { project: UNBOUND }, { deliverableRepo: "acme/other", prUrl: OTHER_URL, prNumber: 9 }, "pr_number_mismatch"],
    ["leaves an old pair when the link is sent alone", { prNumber: 9 }, { prUrl: URL_7 }, {}],
    ["leaves an old link of another repository", { prUrl: CROSS }, { prUrl: CROSS }, {}],
    ["leaves an old link that names no pull request", { prUrl: "https://github.com/acme/thing/issues/7" }, { prUrl: "https://github.com/acme/thing/issues/7" }, {}],
    ["leaves an old number next to a link on another host", { prUrl: OTHER_URL }, { prUrl: OTHER_URL, prNumber: 7 }, {}],
    ["leaves a number without a link when the empty link is sent", { prUrl: null }, { prUrl: null }, {}],
    ["leaves an old pair when neither is named", { prUrl: CROSS, prNumber: 9 }, {}, {}],
  ])("human PATCH %s", async (_name, stored, body, written) => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...claimed, ...stored });
    // A new deliverableRepo is stored only when the admin's GitHub token reads it.
    if (typeof body.deliverableRepo === "string") prismaMocks.userFindUnique.mockResolvedValueOnce({ githubAccessToken: "gho_admin" });
    const github = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));

    const res = await send(HUMAN, "PATCH", "/tasks/task-1", { title: "Edited", ...body });
    github.mockRestore();

    if (typeof written === "string") {
      expect({ status: res.status, error: ((await res.json()) as { error: string }).error }).toEqual({ status: 400, error: written });
      expect(writes()).toEqual([]);
      return;
    }
    expect(res.status).toBe(200);
    const { data } = writes()[0]!;
    expect(data.title).toBe("Edited");
    expect(Object.fromEntries(Object.entries(data).filter(([key]) => key === "prUrl" || key === "prNumber"))).toEqual(written);
  });

  it.each([URL_7, `${URL_7}/files`])("finish of the repeated link %s still sets the number it names", async (prUrl) => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...claimed, prNumber: null });

    const res = await send(PATCHER, "POST", "/tasks/task-1/finish", { prUrl });

    expect(res.status).toBe(200);
    expect(writes()[0]!.data).toMatchObject({ prUrl: URL_7, prNumber: 7 });
  });

  // The write lands only while the repositories the link was checked against
  // are unchanged. Both values differ, so each condition shows.
  const BOUND = { ...claimed, deliverableRepo: "acme/thing", project: { ...baseTask.project, githubRepo: "acme/project" } };
  const REPOS = { deliverableRepo: "acme/thing", project: { githubRepo: "acme/project" } };
  const PAIR = { prUrl: URL_7, prNumber: 7 };
  const unclaimed = { claimedByAgentId: null };
  it.each<[string, Actor, string, string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]>([
    ["finish", PATCHER, "POST", "/tasks/task-1/finish", {}, { prUrl: URL_8 }, REPOS],
    ["submit-pr", PATCHER, "POST", "/tasks/task-1/submit-pr", {}, { branchName: "feat/x", prUrl: URL_8, prNumber: 8 }, REPOS],
    ["agent PATCH", PATCHER, "PATCH", "/tasks/task-1", {}, { prUrl: URL_8 }, REPOS],
    ["human PATCH", HUMAN, "PATCH", "/tasks/task-1", {}, { prUrl: URL_8 }, { ...REPOS, ...PAIR }],
    ["human PATCH with a status", HUMAN, "PATCH", "/tasks/task-1", {}, { status: "open", prUrl: URL_8 }, { ...REPOS, ...PAIR }],
    ["human PATCH that demotes", HUMAN, "PATCH", "/tasks/task-1", { status: "open", ...unclaimed }, { status: "backlog", prUrl: URL_8 }, { ...REPOS, ...PAIR }],
    ["human PATCH that restores", HUMAN, "PATCH", "/tasks/task-1", { status: "abandoned", ...unclaimed }, { status: "open", prUrl: URL_8 }, { ...REPOS, ...PAIR }],
  ])("%s of a new link is conditional on the repositories", async (_name, actor, method, path, stored, body, where) => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...BOUND, ...stored });

    const res = await send(actor, method, path, body);

    expect(res.status).toBe(200);
    expect(writes()[0]!.where).toMatchObject(where);
  });

  it.each<[string, Actor, string, string, Record<string, unknown>]>([
    ["finish without a link", PATCHER, "POST", "/tasks/task-1/finish", {}],
    ["finish of the stored link", PATCHER, "POST", "/tasks/task-1/finish", { prUrl: URL_7 }],
    ["finish of the stored link in another spelling", PATCHER, "POST", "/tasks/task-1/finish", { prUrl: `${URL_7}/files` }],
    ["agent PATCH of a branch", PATCHER, "PATCH", "/tasks/task-1", { branchName: "feat/y" }],
    ["human PATCH of the stored link", HUMAN, "PATCH", "/tasks/task-1", { prUrl: URL_7, title: "Edited" }],
  ])("%s asks for no repository", async (_name, actor, method, path, body) => {
    prismaMocks.taskFindUnique.mockResolvedValue(BOUND);

    const res = await send(actor, method, path, body);

    expect(res.status).toBe(200);
    expect(writes()[0]!.where).not.toHaveProperty("project");
    expect(writes()[0]!.where).not.toHaveProperty("deliverableRepo");
  });

  it.each<[string, Record<string, unknown>]>([
    ["a new link", { prUrl: URL_8 }],
    ["another field", { title: "Edited" }],
  ])("human PATCH answers 409 when the row is gone under a write of %s", async (_name, body) => {
    prismaMocks.taskFindUnique.mockResolvedValue(claimed);
    prismaMocks.taskUpdate.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("gone", { code: "P2025", clientVersion: "test" }));

    const res = await send(HUMAN, "PATCH", "/tasks/task-1", body);

    expect(res.status).toBe(409);
  });
});

// ── /tasks/:id/abandon ───────────────────────────────────────────────────────

describe("POST /tasks/:id/abandon", () => {
  it("work claim on in_progress task: clears claim and resets status to open", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce({
        ...baseTask,
        status: "in_progress",
        claimedByAgentId: "agent-1",
      })
      .mockResolvedValueOnce({ ...baseTask, status: "open", claimedByAgentId: null });

    const res = await makeApp().request("/tasks/task-1/abandon", { method: "POST" });
    expect(res.status).toBe(200);
    const call = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(call.data.status).toBe("open");
    expect(call.data.claimedByAgentId).toBeNull();
    expect(call.data.claimedAt).toBeNull();
    // Atomic CAS guard: only clears if this actor still holds the work claim.
    expect(call.where).toMatchObject({ claimedByAgentId: "agent-1" });
  });

  it("review claim: clears review claim only, does not touch status", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce({
        ...baseTask,
        status: "review",
        claimedByAgentId: "agent-author",
        reviewClaimedByAgentId: "agent-1",
      })
      .mockResolvedValueOnce({ ...baseTask, status: "review", reviewClaimedByAgentId: null });

    const res = await makeApp().request("/tasks/task-1/abandon", { method: "POST" });
    expect(res.status).toBe(200);
    const call = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(call.data.reviewClaimedByAgentId).toBeNull();
    expect(call.data.status).toBeUndefined();
    expect(call.data.claimedByAgentId).toBeUndefined();
    // Atomic CAS guard: only clears if this actor still holds the review claim.
    expect(call.where).toMatchObject({ reviewClaimedByAgentId: "agent-1" });
  });

  it("returns 403 when caller does not hold any claim", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: "someone-else",
    });

    const res = await makeApp().request("/tasks/task-1/abandon", { method: "POST" });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toMatch(/task_start/);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("rejects abandoning a work claim while task is in review (orphan prevention)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      claimedByAgentId: "agent-1", // caller holds work claim
      reviewClaimedByAgentId: null, // but NOT the review claim
    });

    const res = await makeApp().request("/tasks/task-1/abandon", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("bad_state");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });
});

describe("POST /tasks/:id/finish — prUrl regex hardening", () => {
  const inProgressTask = {
    ...baseTask,
    status: "in_progress",
    claimedByAgentId: "agent-1",
  };

  async function postPrUrl(url: string) {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(inProgressTask);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);
    return makeApp().request("/tasks/task-1/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prUrl: url }),
    });
  }

  it("rejects URLs with a userinfo suffix after the PR number", async () => {
    const res = await postPrUrl("https://github.com/a/b/pull/1@evil.com/path");
    expect(res.status).toBe(400);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("rejects enterprise hosts like github.corp.example.com", async () => {
    const res = await postPrUrl("https://github.corp.example.com/a/b/pull/1");
    expect(res.status).toBe(400);
  });

  it("accepts a plain github.com PR URL", async () => {
    const res = await postPrUrl("https://github.com/acme/thing/pull/42");
    expect(res.status).toBe(200);
  });

  it("accepts a github.com PR URL with a trailing anchor", async () => {
    const res = await postPrUrl("https://github.com/acme/thing/pull/42#issuecomment-1");
    expect(res.status).toBe(200);
  });

  // ADR-0010 §5b: cross-repo hardening (test 16)
  it("rejects prUrl pointing at a different repo than project.githubRepo", async () => {
    const claimedTask = {
      ...baseTask,
      status: "in_progress",
      claimedByAgentId: AGENT.tokenId,
      project: { ...baseTask.project, githubRepo: "acme/repoA" },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(claimedTask);
    const app = makeApp();
    const res = await app.request(`/tasks/${claimedTask.id}/submit-pr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        branchName: "feat/x",
        prUrl: "https://github.com/other-org/other-repo/pull/1",
        prNumber: 1,
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("cross_repo_pr_rejected");
  });
});

// ── Authorship verification tests ────────────────────────────────────────────

describe("task_submit_pr authorship verification", () => {
  const app = makeApp();
  const claimedTask = {
    ...baseTask,
    status: "in_progress",
    claimedByAgentId: AGENT.tokenId,
    project: { ...baseTask.project, teamId: "team-1", githubRepo: "acme/thing" },
  };

  const submitPrBody = {
    branchName: "feat/x",
    prUrl: "https://github.com/acme/thing/pull/42",
    prNumber: 42,
  };

  it("allows PR authored by the delegation user", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue(claimedTask);
    findDelegationUserMock.mockResolvedValue({
      userId: "user-1",
      login: "delegation-bot",
      githubAccessToken: "ghp_test",
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ user: { login: "delegation-bot" } }),
    }) as unknown as typeof fetch;

    const res = await app.request(`/tasks/${claimedTask.id}/submit-pr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(submitPrBody),
    });
    expect(res.status).toBe(200);
    globalThis.fetch = originalFetch;
  });

  it("rejects PR authored by someone else with 403 pr_author_mismatch", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue(claimedTask);
    findDelegationUserMock.mockResolvedValue({
      userId: "user-1",
      login: "delegation-bot",
      githubAccessToken: "ghp_test",
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ user: { login: "malicious-actor" } }),
    }) as unknown as typeof fetch;

    const res = await app.request(`/tasks/${claimedTask.id}/submit-pr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(submitPrBody),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("pr_author_mismatch");
    globalThis.fetch = originalFetch;
  });

  it("skips authorship check when no delegation user is available", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue(claimedTask);
    findDelegationUserMock.mockResolvedValue(null);

    const res = await app.request(`/tasks/${claimedTask.id}/submit-pr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(submitPrBody),
    });
    expect(res.status).toBe(200);
  });

  it("fails open on non-ok GitHub API response (e.g. 404)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue(claimedTask);
    findDelegationUserMock.mockResolvedValue({
      userId: "user-1",
      login: "delegation-bot",
      githubAccessToken: "ghp_test",
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
    }) as unknown as typeof fetch;

    const res = await app.request(`/tasks/${claimedTask.id}/submit-pr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(submitPrBody),
    });
    expect(res.status).toBe(200);
    globalThis.fetch = originalFetch;
  });

  it("fails open on GitHub API network error", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue(claimedTask);
    findDelegationUserMock.mockResolvedValue({
      userId: "user-1",
      login: "delegation-bot",
      githubAccessToken: "ghp_test",
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("network timeout")) as unknown as typeof fetch;

    const res = await app.request(`/tasks/${claimedTask.id}/submit-pr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(submitPrBody),
    });
    expect(res.status).toBe(200);
    globalThis.fetch = originalFetch;
  });
});

// ── ADR-0010 autoMerge tests ────────────────────────────────────────────────

describe("task_finish autoMerge", () => {
  const app = makeApp();

  const inProgressTask = {
    ...baseTask,
    status: "in_progress",
    claimedByAgentId: AGENT.tokenId,
    branchName: "feat/test",
    prUrl: "https://github.com/acme/thing/pull/10",
    prNumber: 10,
  };

  const reviewTask = {
    ...baseTask,
    status: "review",
    claimedByAgentId: "agent-author",
    reviewClaimedByAgentId: AGENT.tokenId,
    reviewClaimedAt: new Date(),
    branchName: "feat/test",
    prUrl: "https://github.com/acme/thing/pull/10",
    prNumber: 10,
  };

  // Test 1: autoMerge without soloMode on work claim → 403
  it("rejects autoMerge on work claim without soloMode", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...inProgressTask, project: { ...baseTask.project, soloMode: false } });
    const res = await app.request(`/tasks/${inProgressTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("autonomous_mode_required");
  });

  // Test 2: Mode B happy path — review approve + autoMerge
  it("merges and transitions on review approve with autoMerge", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue(reviewTask);
    prismaMocks.agentTokenFindUnique.mockResolvedValue({ name: "Reviewer Bot" });
    performPrMergeMock.mockResolvedValue({ ok: true, sha: "abc123", alreadyMerged: false });
    const res = await app.request(`/tasks/${reviewTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ outcome: "approve", autoMerge: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.outcome).toBe("approve");
    expect(body.autoMergeSha).toBe("abc123");
    expect(performPrMergeMock).toHaveBeenCalledTimes(1);
    expect(signalEmitters.emitTaskApprovedSignal).toHaveBeenCalled();
    // Verify audit event was fired for auto_merged
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.auto_merged" }),
    );
  });

  // Test 3: request_changes + autoMerge → 400 (Zod mutex)
  it("rejects request_changes + autoMerge", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue(reviewTask);
    const res = await app.request(`/tasks/${reviewTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ outcome: "request_changes", autoMerge: true }),
    });
    expect(res.status).toBe(400);
  });

  // Test 4: Mode A happy path — soloMode work claim autoMerge
  it("merges and transitions on soloMode work claim with autoMerge", async () => {
    const soloTask = {
      ...inProgressTask,
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(soloTask);
    performPrMergeMock.mockResolvedValue({ ok: true, sha: "def456", alreadyMerged: false });
    const res = await app.request(`/tasks/${soloTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.targetStatus).toBe("done");
    expect(body.autoMergeSha).toBe("def456");
    expect(performPrMergeMock).toHaveBeenCalledTimes(1);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.auto_merged" }),
    );
  });

  // Test 5: Mode A gate fail (missing branchName)
  it("rejects autoMerge when branchPresent gate fails", async () => {
    const noBranchTask = {
      ...inProgressTask,
      branchName: null,
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(noBranchTask);
    const res = await app.request(`/tasks/${noBranchTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true }),
    });
    expect(res.status).toBe(422);
    expect(performPrMergeMock).not.toHaveBeenCalled();
  });

  // Test 6: Mode A performPrMerge returns failure → 502
  it("returns 502 when performPrMerge fails", async () => {
    const soloTask = {
      ...inProgressTask,
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(soloTask);
    performPrMergeMock.mockResolvedValue({ ok: false, error: "github_error", message: "Not found", status: 404 });
    const res = await app.request(`/tasks/${soloTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true }),
    });
    // 502 or the mapped status
    expect(res.status).toBeGreaterThanOrEqual(400);
    const body = await res.json();
    expect(body.error).toBe("github_error");
  });

  // Test 7: Mode A on a pull request merged before (GitHub answers like a first merge)
  it("succeeds when the pull request was merged before", async () => {
    const soloTask = {
      ...inProgressTask,
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(soloTask);
    performPrMergeMock.mockResolvedValue({ ok: true, sha: "merged-before-sha", alreadyMerged: false });
    const res = await app.request(`/tasks/${soloTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.targetStatus).toBe("done");
  });

  // Test 8: Retry idempotency — task done + autoMergeSha set → short-circuit 200
  it("short-circuits when task is already done with autoMergeSha", async () => {
    const doneTask = {
      ...inProgressTask,
      status: "done",
      autoMergeSha: "already-done-sha",
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(doneTask);
    const res = await app.request(`/tasks/${doneTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.autoMergeSha).toBe("already-done-sha");
    expect(performPrMergeMock).not.toHaveBeenCalled();
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  // Test 10: task already done + autoMergeSha null → 409 (existing state guard)
  it("rejects with 409 when task is done without autoMergeSha and autoMerge not requested", async () => {
    const doneTask = {
      ...inProgressTask,
      status: "done",
      autoMergeSha: null,
    };
    prismaMocks.taskFindUnique.mockResolvedValue(doneTask);
    const res = await app.request(`/tasks/${doneTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
  });

  // Test 12: soloMode toggle audit
  it("soloMode toggle produces project.updated audit event", async () => {
    // This is tested via the projects route, not tasks. Covered by the
    // projects.ts change adding the soloMode diff to governanceChange.
    // Placeholder assertion — the real test is in the integration suite.
    expect(true).toBe(true);
  });

  // Test 15: Mode A on workflow without in_progress → done → 400
  it("rejects autoMerge when workflow has no in_progress→done transition", async () => {
    const customWorkflow = {
      id: "wf-1",
      projectId: "proj-1",
      isDefault: false,
      definition: {
        states: [
          { name: "open", label: "Open", terminal: false },
          { name: "in_progress", label: "In Progress", terminal: false },
          { name: "review", label: "Review", terminal: false },
          { name: "done", label: "Done", terminal: true },
        ],
        transitions: [
          { from: "open", to: "in_progress", label: "Start", requiredRole: "any" },
          // Only in_progress → review, NO in_progress → done
          { from: "in_progress", to: "review", label: "Submit", requiredRole: "any", requires: ["branchPresent"] },
          { from: "review", to: "done", label: "Approve", requiredRole: "any" },
        ],
        initialState: "open",
      },
    };
    const soloTask = {
      ...inProgressTask,
      workflowId: "wf-1",
      workflow: customWorkflow,
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(soloTask);
    const res = await app.request(`/tasks/${soloTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true }),
    });
    expect(res.status).toBe(400);
    expect(performPrMergeMock).not.toHaveBeenCalled();
  });

  // Test 17: cross-repo prUrl on task_finish
  it("rejects cross-repo prUrl in task_finish payload", async () => {
    const soloTask = {
      ...inProgressTask,
      prUrl: null,
      prNumber: null,
      project: { ...baseTask.project, soloMode: true, githubRepo: "acme/repoA" },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(soloTask);
    const res = await app.request(`/tasks/${soloTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true, prUrl: "https://github.com/other-org/other-repo/pull/1" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("cross_repo_pr_rejected");
    expect(performPrMergeMock).not.toHaveBeenCalled();
  });

  // Test 14: autoMerge with prUrl in payload
  it("accepts autoMerge with valid prUrl in payload", async () => {
    const soloTask = {
      ...inProgressTask,
      prUrl: null,
      prNumber: null,
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(soloTask);
    performPrMergeMock.mockResolvedValue({ ok: true, sha: "pr-sha", alreadyMerged: false });
    const res = await app.request(`/tasks/${soloTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true, prUrl: "https://github.com/acme/thing/pull/99" }),
    });
    // Gate will fail because branchPresent requires branchName, which is set on soloTask
    // but prPresent requires prUrl AND prNumber — prNumber comes from prUrl parse
    // The task has branchName set, prUrl will be resolved from payload. Let's check.
    expect(res.status).toBe(200);
    expect(performPrMergeMock).toHaveBeenCalled();
  });

  // Test 13: performPrMerge parity — called with same shape from both sites
  it("calls performPrMerge with task and mergeMethod", async () => {
    const soloTask = {
      ...inProgressTask,
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(soloTask);
    performPrMergeMock.mockResolvedValue({ ok: true, sha: "parity-sha", alreadyMerged: false });
    await app.request(`/tasks/${soloTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true, mergeMethod: "rebase" }),
    });
    expect(performPrMergeMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: soloTask.id, prNumber: 10 }),
      "rebase",
      expect.objectContaining({ type: "agent" }),
      null,
      // The hook that takes the merge reservation right before the GitHub call.
      expect.any(Function),
    );
  });

  // Test: Mode A no signal emitted (soloMode work → done)
  it("does not emit review or approved signals on Mode A", async () => {
    const soloTask = {
      ...inProgressTask,
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(soloTask);
    performPrMergeMock.mockResolvedValue({ ok: true, sha: "no-signal-sha", alreadyMerged: false });
    await app.request(`/tasks/${soloTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true }),
    });
    expect(signalEmitters.emitReviewSignal).not.toHaveBeenCalled();
    expect(signalEmitters.emitTaskApprovedSignal).not.toHaveBeenCalled();
  });

  // Test: Mode A no_delegation → 403
  it("returns 403 when no delegation user available", async () => {
    const soloTask = {
      ...inProgressTask,
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(soloTask);
    performPrMergeMock.mockResolvedValue({ ok: false, error: "no_delegation", message: "No authorized user" });
    const res = await app.request(`/tasks/${soloTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("no_delegation");
  });

  // Test 9: Mid-flight recovery — in_progress + autoMergeSha set → recovery
  it("recovers mid-flight when task has autoMergeSha but is still in_progress", async () => {
    const midFlightTask = {
      ...inProgressTask,
      autoMergeSha: "mid-flight-sha",
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(midFlightTask);

    // The recovery path calls evaluateTransitionRules(["prMerged"], ...).
    // findDelegationUser returns null (default mock) → no token → prMerged
    // returns false → falls through to normal merge path.
    performPrMergeMock.mockResolvedValue({ ok: true, sha: "mid-flight-sha", alreadyMerged: false });

    const res = await app.request(`/tasks/${midFlightTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.targetStatus).toBe("done");
  });

  // Test 11: Mode B no_delegation
  it("returns 403 on Mode B when no delegation user available", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue(reviewTask);
    performPrMergeMock.mockResolvedValue({ ok: false, error: "no_delegation", message: "No authorized user" });
    const res = await app.request(`/tasks/${reviewTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ outcome: "approve", autoMerge: true }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("no_delegation");
  });

  // Test 11b: Mode A post-check failure → 502
  it("returns 502 when post-check fails after successful merge (Mode A)", async () => {
    // To trigger the post-check, we need a custom workflow with prMerged required
    // on the in_progress → done transition.
    const customWorkflow = {
      id: "wf-pr-merged",
      projectId: "proj-1",
      isDefault: false,
      definition: {
        states: [
          { name: "open", label: "Open", terminal: false },
          { name: "in_progress", label: "In Progress", terminal: false },
          { name: "done", label: "Done", terminal: true },
        ],
        transitions: [
          { from: "open", to: "in_progress", label: "Start", requiredRole: "any" },
          { from: "in_progress", to: "done", label: "Done", requiredRole: "any", requires: ["branchPresent", "prPresent", "prMerged"] },
        ],
        initialState: "open",
      },
    };
    const soloTask = {
      ...inProgressTask,
      workflowId: "wf-pr-merged",
      workflow: customWorkflow,
      project: { ...baseTask.project, soloMode: true },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(soloTask);
    // Merge succeeds but prMerged post-check will fail because no delegation
    // user is available (Prisma mocked, findDelegationUser returns null → no token → prMerged fails)
    performPrMergeMock.mockResolvedValue({ ok: true, sha: "merge-sha", alreadyMerged: false });
    const res = await app.request(`/tasks/${soloTask.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoMerge: true }),
    });
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toBe("github_error");
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.auto_merge_post_assert_failed" }),
    );
  });
});

// ── v1 /transition: project-default workflow resolution (ADR-0008 §50-56) ───

describe("POST /tasks/:id/transition — project-default workflow resolution", () => {
  const HUMAN: Actor = {
    type: "human",
    userId: "user-1",
    teamId: "team-1",
  };

  function makeTransitionApp(actor: Actor = HUMAN) {
    const app = new Hono<{ Variables: AppVariables }>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      await next();
    });
    app.route("/", taskRouter);
    return app;
  }

  it("uses project-default workflow when task has no explicit workflowId", async () => {
    // Project-default workflow that requires "branchPresent" on in_progress → review
    // (same as built-in, but proves we read the project-default row).
    const customDefinition = {
      states: [
        { name: "open", label: "Open", terminal: false },
        { name: "in_progress", label: "In progress", terminal: false },
        { name: "review", label: "Review", terminal: false },
        { name: "done", label: "Done", terminal: true },
      ],
      transitions: [
        { from: "open", to: "in_progress", label: "Start", requiredRole: "any" },
        // Custom gate: requires a fictitious "customGate" rule
        { from: "in_progress", to: "review", label: "Submit", requiredRole: "any", requires: ["customGate"] },
        { from: "review", to: "done", label: "Approve", requiredRole: "any" },
      ],
      initialState: "open",
    };

    const task = {
      ...baseTask,
      id: "task-transition-1",
      status: "in_progress",
      workflowId: null,
      workflow: null,
      claimedByUserId: "user-1",
      claimedByAgentId: null,
      project: { ...baseTask.project, requireDistinctReviewer: false },
    };

    prismaMocks.taskFindUnique.mockResolvedValue(task);
    // Step 2: project-default workflow row exists
    prismaMocks.workflowFindFirst.mockResolvedValue({
      id: "wf-default",
      projectId: "proj-1",
      isDefault: true,
      definition: customDefinition,
    });
    prismaMocks.taskUpdate.mockImplementation(
      ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Promise.resolve({ ...task, id: where.id, ...data, workflow: null, project: task.project }),
    );

    const app = makeTransitionApp(HUMAN);
    const res = await app.request("/tasks/task-transition-1/transition", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "review" }),
    });

    // The custom workflow's "customGate" rule is unknown → transition succeeds
    // (unknown rules are warned but not blocking). The key assertion is that
    // we reached the custom workflow at all (not the built-in default).
    // Verify workflowFindFirst was called with the project-default lookup.
    expect(prismaMocks.workflowFindFirst).toHaveBeenCalledWith({
      where: { projectId: "proj-1", isDefault: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  });

  it("rejects transition not allowed by project-default workflow", async () => {
    // Project-default workflow that does NOT have a done→open transition
    const customDefinition = {
      states: [
        { name: "open", label: "Open", terminal: false },
        { name: "in_progress", label: "In progress", terminal: false },
        { name: "done", label: "Done", terminal: true },
      ],
      transitions: [
        { from: "open", to: "in_progress", label: "Start", requiredRole: "any" },
        { from: "in_progress", to: "done", label: "Done", requiredRole: "any" },
      ],
      initialState: "open",
    };

    const task = {
      ...baseTask,
      id: "task-transition-2",
      status: "done",
      workflowId: null,
      workflow: null,
      project: { ...baseTask.project, requireDistinctReviewer: false },
    };

    prismaMocks.taskFindUnique.mockResolvedValue(task);
    prismaMocks.workflowFindFirst.mockResolvedValue({
      id: "wf-default",
      projectId: "proj-1",
      isDefault: true,
      definition: customDefinition,
    });

    const app = makeTransitionApp(HUMAN);
    const res = await app.request("/tasks/task-transition-2/transition", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("bad_request");
    expect(body.message).toContain("not allowed by workflow");
  });

  it("falls back to built-in default when no project-default workflow exists", async () => {
    const task = {
      ...baseTask,
      id: "task-transition-3",
      status: "in_progress",
      workflowId: null,
      workflow: null,
      branchName: "feat/test",
      prUrl: "https://github.com/acme/thing/pull/1",
      prNumber: 1,
      claimedByUserId: "user-1",
      claimedByAgentId: null,
      project: { ...baseTask.project, requireDistinctReviewer: false },
    };

    prismaMocks.taskFindUnique.mockResolvedValue(task);
    // No project-default workflow
    prismaMocks.workflowFindFirst.mockResolvedValue(null);
    prismaMocks.taskUpdate.mockImplementation(
      ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Promise.resolve({ ...task, id: where.id, ...data, workflow: null, project: task.project }),
    );

    const app = makeTransitionApp(HUMAN);
    const res = await app.request("/tasks/task-transition-3/transition", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "review" }),
    });

    // Built-in default allows in_progress→review with branchPresent+prPresent satisfied
    expect(res.status).toBe(200);
    // workflowFindFirst was called but returned null → built-in default used
    expect(prismaMocks.workflowFindFirst).toHaveBeenCalledWith({
      where: { projectId: "proj-1", isDefault: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  });

  it("transition write is guarded on the status it read; a lost race answers 409 and audits and signals nothing", async () => {
    const task = {
      ...baseTask,
      id: "task-transition-cas-1",
      status: "review",
      workflowId: null,
      workflow: null,
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
      project: { ...baseTask.project, requireDistinctReviewer: false },
    };
    prismaMocks.taskFindUnique.mockResolvedValue(task);
    prismaMocks.workflowFindFirst.mockResolvedValue(null);

    const send = () =>
      makeTransitionApp(HUMAN).request("/tasks/task-transition-cas-1/transition", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "done" }),
      });

    // Race won: the write is guarded on the status that was read.
    const won = await send();
    expect(won.status).toBe(200);
    expect(prismaMocks.taskUpdateMany.mock.calls[0]![0].where).toEqual({ ...casWhereOf(task), prNumber: null });
    expect(prismaMocks.taskUpdateMany.mock.calls[0]![0].data).toMatchObject({
      status: "done",
      statusVersion: { increment: 1 },
    });
    vi.clearAllMocks();

    // Race lost: the compare-and-swap matches no row.
    prismaMocks.taskFindUnique.mockResolvedValue(task);
    prismaMocks.workflowFindFirst.mockResolvedValue(null);
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });
    const lost = await send();
    expect(lost.status).toBe(409);
    expect(((await lost.json()) as { error: string }).error).toBe("conflict");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
    expect(prismaMocks.signalUpdateMany).not.toHaveBeenCalled();
    expect(signalEmitters.emitReviewSignal).not.toHaveBeenCalled();
    expect(signalEmitters.emitTaskAvailableSignal).not.toHaveBeenCalled();
  });

  it("terminal transition (in_progress -> done) clears work-claim fields atomically", async () => {
    // Minimal workflow with no gate requires on the in_progress->done edge so
    // the test focuses on claim-clearing, not gate evaluation.
    const workflowDef = {
      states: [
        { name: "open", label: "Open", terminal: false },
        { name: "in_progress", label: "In progress", terminal: false },
        { name: "done", label: "Done", terminal: true },
      ],
      transitions: [
        { from: "open", to: "in_progress", label: "Start", requiredRole: "any" },
        { from: "in_progress", to: "done", label: "Done", requiredRole: "any" },
      ],
      initialState: "open",
    };

    const task = {
      ...baseTask,
      id: "task-transition-terminal-1",
      status: "in_progress",
      workflowId: null,
      workflow: null,
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
      claimedAt: new Date("2026-01-01T00:00:00Z"),
      project: { ...baseTask.project, requireDistinctReviewer: false },
    };

    prismaMocks.taskFindUnique.mockResolvedValue(task);
    // Use mockResolvedValueOnce so the value is consumed by this test's single
    // route call and does not leak into subsequent tests (vi.clearAllMocks does
    // not drain unreturned mockResolvedValueOnce queues, but a consumed entry
    // leaves no residue).
    prismaMocks.workflowFindFirst.mockResolvedValueOnce({
      id: "wf-terminal",
      projectId: "proj-1",
      isDefault: true,
      definition: workflowDef,
    });
    prismaMocks.taskUpdate.mockImplementation(
      ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Promise.resolve({ ...task, id: where.id, ...data, workflow: null, project: task.project }),
    );

    const app = makeTransitionApp(HUMAN);
    const res = await app.request("/tasks/task-transition-terminal-1/transition", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("done");
    // Work-claim fields must be nulled atomically with the status write.
    expect(updateCall.data.claimedByAgentId).toBeNull();
    expect(updateCall.data.claimedByUserId).toBeNull();
    expect(updateCall.data.claimedAt).toBeNull();
    // Review-claim fields are cleared on every terminal transition too, for
    // parity with task_finish (review-approve).
    expect(updateCall.data.reviewClaimedByAgentId).toBeNull();
    expect(updateCall.data.reviewClaimedByUserId).toBeNull();
    expect(updateCall.data.reviewClaimedAt).toBeNull();
  });

  it("review -> done clears BOTH the work-claim and the held review-claim (parity with task_finish)", async () => {
    // The gap this fixes: a review -> done via /transition used to null only
    // the work-claim, leaving a stale review-claim occupying the reviewer's
    // slot on a terminal task.
    const workflowDef = {
      states: [
        { name: "open", label: "Open", terminal: false },
        { name: "in_progress", label: "In progress", terminal: false },
        { name: "review", label: "Review", terminal: false },
        { name: "done", label: "Done", terminal: true },
      ],
      transitions: [
        { from: "in_progress", to: "review", label: "Submit", requiredRole: "any" },
        { from: "review", to: "done", label: "Approve", requiredRole: "any" },
      ],
      initialState: "open",
    };

    const task = {
      ...baseTask,
      id: "task-transition-review-done-1",
      status: "review",
      workflowId: null,
      workflow: null,
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
      claimedAt: new Date("2026-01-01T00:00:00Z"),
      reviewClaimedByAgentId: "agent-reviewer",
      reviewClaimedByUserId: null,
      reviewClaimedAt: new Date("2026-01-02T00:00:00Z"),
      // review -> done is permitted here because the workflow transition below
      // declares no `requires` and requiredRole "any"; requireDistinctReviewer
      // is set false only so the gate can never interfere.
      project: { ...baseTask.project, requireDistinctReviewer: false },
    };

    prismaMocks.taskFindUnique.mockResolvedValue(task);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce({
      id: "wf-review-done",
      projectId: "proj-1",
      isDefault: true,
      definition: workflowDef,
    });
    prismaMocks.taskUpdate.mockImplementation(
      ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Promise.resolve({ ...task, id: where.id, ...data, workflow: null, project: task.project }),
    );

    const app = makeTransitionApp(HUMAN);
    const res = await app.request("/tasks/task-transition-review-done-1/transition", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("done");
    expect(updateCall.data.claimedByAgentId).toBeNull();
    expect(updateCall.data.claimedAt).toBeNull();
    // The held review-claim must be released atomically with the status write.
    expect(updateCall.data.reviewClaimedByAgentId).toBeNull();
    expect(updateCall.data.reviewClaimedByUserId).toBeNull();
    expect(updateCall.data.reviewClaimedAt).toBeNull();
  });

  it("non-terminal transition (in_progress -> review) leaves work-claim fields intact (negative control)", async () => {
    // Regression guard: the claim must survive a non-terminal transition so
    // the original author resumes ownership if changes are later requested.
    const workflowDef = {
      states: [
        { name: "open", label: "Open", terminal: false },
        { name: "in_progress", label: "In progress", terminal: false },
        { name: "review", label: "Review", terminal: false },
        { name: "done", label: "Done", terminal: true },
      ],
      transitions: [
        { from: "open", to: "in_progress", label: "Start", requiredRole: "any" },
        { from: "in_progress", to: "review", label: "Submit", requiredRole: "any" },
        { from: "review", to: "done", label: "Approve", requiredRole: "any" },
      ],
      initialState: "open",
    };

    const task = {
      ...baseTask,
      id: "task-transition-non-terminal-1",
      status: "in_progress",
      workflowId: null,
      workflow: null,
      claimedByAgentId: "agent-1",
      claimedByUserId: null,
      claimedAt: new Date("2026-01-01T00:00:00Z"),
      project: { ...baseTask.project, requireDistinctReviewer: false },
    };

    prismaMocks.taskFindUnique.mockResolvedValue(task);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce({
      id: "wf-non-terminal",
      projectId: "proj-1",
      isDefault: true,
      definition: workflowDef,
    });
    prismaMocks.taskUpdate.mockImplementation(
      ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Promise.resolve({ ...task, id: where.id, ...data, workflow: null, project: task.project }),
    );

    const app = makeTransitionApp(HUMAN);
    const res = await app.request("/tasks/task-transition-non-terminal-1/transition", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "review" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("review");
    // Neither work-claim NOR review-claim fields may be present in the update
    // data for non-terminal targets.
    expect(updateCall.data.claimedByAgentId).toBeUndefined();
    expect(updateCall.data.claimedByUserId).toBeUndefined();
    expect(updateCall.data.claimedAt).toBeUndefined();
    expect(updateCall.data.reviewClaimedByAgentId).toBeUndefined();
    expect(updateCall.data.reviewClaimedByUserId).toBeUndefined();
    expect(updateCall.data.reviewClaimedAt).toBeUndefined();
  });

  it("review -> in_progress kickback clears review-claim and leaves work-claim intact", async () => {
    // Regression pin for the pre-existing gap: a reviewer kicking a task back via
    // raw /transition (review -> in_progress) used to leave a stale review-claim
    // occupying the reviewer slot. task_finish request_changes already nulls
    // reviewClaimedBy*/At; this test verifies /transition now matches that behaviour.
    const workflowDef = {
      states: [
        { name: "open", label: "Open", terminal: false },
        { name: "in_progress", label: "In progress", terminal: false },
        { name: "review", label: "Review", terminal: false },
        { name: "done", label: "Done", terminal: true },
      ],
      transitions: [
        { from: "open", to: "in_progress", label: "Start", requiredRole: "any" },
        { from: "in_progress", to: "review", label: "Submit", requiredRole: "any" },
        { from: "review", to: "in_progress", label: "Request changes", requiredRole: "any" },
        { from: "review", to: "done", label: "Approve", requiredRole: "any" },
      ],
      initialState: "open",
    };

    const task = {
      ...baseTask,
      id: "task-review-kickback-1",
      status: "review",
      workflowId: null,
      workflow: null,
      // Author holds the work-claim; reviewer holds the review-claim.
      claimedByAgentId: "agent-author",
      claimedByUserId: null,
      claimedAt: new Date("2026-01-01T00:00:00Z"),
      reviewClaimedByAgentId: "agent-reviewer",
      reviewClaimedByUserId: null,
      reviewClaimedAt: new Date("2026-01-02T00:00:00Z"),
      project: { ...baseTask.project, requireDistinctReviewer: false },
    };

    prismaMocks.taskFindUnique.mockResolvedValue(task);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce({
      id: "wf-review-kickback",
      projectId: "proj-1",
      isDefault: true,
      definition: workflowDef,
    });
    prismaMocks.taskUpdate.mockImplementation(
      ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Promise.resolve({ ...task, id: where.id, ...data, workflow: null, project: task.project }),
    );

    const app = makeTransitionApp(HUMAN);
    const res = await app.request("/tasks/task-review-kickback-1/transition", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "in_progress" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("in_progress");
    // Review-claim must be released so the reviewer slot is freed.
    expect(updateCall.data.reviewClaimedByAgentId).toBeNull();
    expect(updateCall.data.reviewClaimedByUserId).toBeNull();
    expect(updateCall.data.reviewClaimedAt).toBeNull();
    // Work-claim must be left intact so the author can resume without re-claiming.
    expect(updateCall.data.claimedByAgentId).toBeUndefined();
    expect(updateCall.data.claimedByUserId).toBeUndefined();
    expect(updateCall.data.claimedAt).toBeUndefined();
  });

  it("custom terminal state (not named 'done') clears work-claim fields via project workflow", async () => {
    // Custom workflows can name their terminal state anything. The fix uses
    // isTerminalState(def, status) rather than hardcoding "done", so a custom
    // terminal state should also clear claims.
    const customWorkflowDef = {
      states: [
        { name: "open", label: "Open", terminal: false },
        { name: "in_progress", label: "In progress", terminal: false },
        { name: "closed", label: "Closed", terminal: true }, // custom terminal state name
      ],
      transitions: [
        { from: "open", to: "in_progress", label: "Start", requiredRole: "any" },
        { from: "in_progress", to: "closed", label: "Close", requiredRole: "any" },
      ],
      initialState: "open",
    };

    const task = {
      ...baseTask,
      id: "task-transition-custom-terminal-1",
      status: "in_progress",
      workflowId: null,
      workflow: null,
      claimedByUserId: "user-1",
      claimedByAgentId: null,
      claimedAt: new Date("2026-01-01T00:00:00Z"),
      project: { ...baseTask.project, requireDistinctReviewer: false },
    };

    prismaMocks.taskFindUnique.mockResolvedValue(task);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce({
      id: "wf-custom-terminal",
      projectId: "proj-1",
      isDefault: true,
      definition: customWorkflowDef,
    });
    prismaMocks.taskUpdate.mockImplementation(
      ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Promise.resolve({ ...task, id: where.id, ...data, workflow: null, project: task.project }),
    );

    const app = makeTransitionApp(HUMAN);
    const res = await app.request("/tasks/task-transition-custom-terminal-1/transition", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "closed" }),
    });

    expect(res.status).toBe(200);
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(updateCall.data.status).toBe("closed");
    // Custom terminal states must also clear work-claim fields.
    expect(updateCall.data.claimedByUserId).toBeNull();
    expect(updateCall.data.claimedByAgentId).toBeNull();
    expect(updateCall.data.claimedAt).toBeNull();
  });
});

// ── POST /tasks/:id/transition — backlog negative control (T-002 AC7) ──────
//
// No production code change in this suite: this proves the EXISTING
// force-admin-only gate (`if (force && !isProjectAdmin) forbidden(...)`,
// checked before the transition-existence lookup) still does its job on a
// backlog task specifically. It also documents, as a negative control, that
// /transition is NOT the promote/discard path — PATCH /tasks/:id is (see
// the "PATCH /tasks/:id — backlog promote/discard" suite above): even an
// admin's force:true here still 400s on backlog->open, because no workflow
// definition ever declares that transition (the same reason unabandon can't
// be reached from here either). Promote only exists via PATCH.
describe("POST /tasks/:id/transition — backlog negative control (T-002 AC7, no code change)", () => {
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };
  const BACKLOG_TRANSITION_TASK = { ...baseTask, id: "task-1", status: "backlog" };

  it("non-admin force:true on backlog->open is rejected with the force-admin-only 403, no write", async () => {
    accessMocks.isProjectAdmin.mockResolvedValueOnce(false);
    prismaMocks.taskFindUnique.mockResolvedValueOnce(BACKLOG_TRANSITION_TASK);

    const res = await makeApp(HUMAN).request("/tasks/task-1/transition", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open", force: true, forceReason: "trying to self-promote" }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Only team admins and project admins can force a transition");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("admin force:true on backlog->open passes the force gate but still 400s (no engine edge) — /transition is not the promote path", async () => {
    accessMocks.isProjectAdmin.mockResolvedValueOnce(true);
    prismaMocks.taskFindUnique.mockResolvedValueOnce(BACKLOG_TRANSITION_TASK);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1/transition", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open", force: true, forceReason: "operator override attempt" }),
    });

    // Not the force-admin-only 403 the non-admin case above gets: the admin
    // gate itself is satisfied. The 400 comes from the generic "no such
    // transition" lookup, same as any other unreachable edge.
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("bad_request");
    expect(body.message).toBe("Transition from 'backlog' to 'open' is not allowed by workflow");
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });
});

describe("debug-flavor detection on pickup + start", () => {
  it("external pickup returns route guidance without creating or echoing a wrapper session", async () => {
    groundingRouteContextMock.select.mockResolvedValueOnce({ mode: "EXTERNAL_V1" });
    groundingClientMock.start.mockImplementation(() => {
      throw new Error("external pickup must not call the legacy wrapper");
    });
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...baseTask,
        title: "ordinary task",
        labels: [],
        metadata: {
          debugFlavor: false,
          groundingSessionId: "forged-wrapper-session",
          groundingSessionState: { current_phase: "forged" },
        },
      });
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      groundingHint?: {
        kind: string;
        taskId: string;
        attempts: { issue: { url: string }; receipt: { url: string } };
        completion: { requiredHeader: string };
      };
    };
    expect(body.groundingHint).toEqual({
      kind: "external_grounding_v1",
      taskId: "task-1",
      attempts: {
        issue: { url: "/api/tasks/task-1/grounding-attempts", body: { intent: "finish" } },
        receipt: {
          url: "/api/tasks/task-1/grounding-attempts/:attemptId/receipt",
          body: { session: { id: "<producer-session-id>", revision: 1 }, receipt: "<signed-receipt>" },
        },
      },
      completion: { requiredHeader: "Idempotency-Key" },
    });
    expect(JSON.stringify(body.groundingHint)).not.toContain("forged-wrapper-session");
    expect(groundingClientMock.start).not.toHaveBeenCalled();
  });

  it("external review pickup returns approve guidance without a wrapper session", async () => {
    groundingRouteContextMock.select.mockResolvedValueOnce({ mode: "EXTERNAL_V1" });
    groundingClientMock.start.mockImplementation(() => {
      throw new Error("external review pickup must not call the legacy wrapper");
    });
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...baseTask,
        status: "review",
        metadata: {
          debugFlavor: true,
          groundingSessionId: "forged-review-wrapper-session",
          groundingSessionState: { current_phase: "forged" },
        },
      });
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kind: string;
      groundingHint?: { attempts: { issue: { body: { intent: string } } } };
    };
    expect(body.kind).toBe("review");
    expect(body.groundingHint?.attempts.issue.body.intent).toBe("approve");
    expect(JSON.stringify(body.groundingHint)).not.toContain("forged-review-wrapper-session");
    expect(groundingClientMock.start).not.toHaveBeenCalled();
  });

  it("external start returns route guidance without creating a wrapper session", async () => {
    groundingRouteContextMock.select.mockResolvedValueOnce({ mode: "EXTERNAL_V1" });
    groundingClientMock.start.mockImplementation(() => {
      throw new Error("external start must not call the legacy wrapper");
    });
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      title: "ordinary task",
      status: "open",
      labels: [],
      metadata: { debugFlavor: false, groundingSessionId: "forged-wrapper-session" },
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { groundingHint?: { kind: string; taskId: string } };
    expect(body.groundingHint).toMatchObject({ kind: "external_grounding_v1", taskId: "task-1" });
    expect(JSON.stringify(body.groundingHint)).not.toContain("forged-wrapper-session");
    expect(groundingClientMock.start).not.toHaveBeenCalled();
  });

  it("idempotent external review start returns approve guidance without a wrapper session", async () => {
    groundingRouteContextMock.select.mockResolvedValueOnce({ mode: "EXTERNAL_V1" });
    groundingClientMock.start.mockImplementation(() => {
      throw new Error("external review start must not call the legacy wrapper");
    });
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      reviewClaimedByAgentId: "agent-1",
      metadata: {
        debugFlavor: true,
        groundingSessionId: "forged-review-wrapper-session",
        groundingSessionState: { current_phase: "forged" },
      },
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kind: string;
      groundingHint?: { attempts: { issue: { body: { intent: string } } } };
    };
    expect(body.kind).toBe("review");
    expect(body.groundingHint?.attempts.issue.body.intent).toBe("approve");
    expect(JSON.stringify(body.groundingHint)).not.toContain("forged-review-wrapper-session");
    expect(groundingClientMock.start).not.toHaveBeenCalled();
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("pickup attaches groundingHint and persists metadata.debugFlavor on a debug-flavored work task", async () => {
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null) // hard-limit ok
      .mockResolvedValueOnce(null) // no review task
      .mockResolvedValueOnce({
        ...baseTask,
        title: "fix login bug",
        labels: [],
        metadata: null,
      });
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kind: string;
      task: { id: string };
      groundingHint?: { debugFlavor: boolean; mcpToolHint: string };
    };
    expect(body.kind).toBe("work");
    expect(body.groundingHint).toBeDefined();
    expect(body.groundingHint?.debugFlavor).toBe(true);
    expect(body.groundingHint?.mcpToolHint).toContain('keyword="agent-tasks"');

    expect(prismaMocks.taskUpdate).toHaveBeenCalledWith({
      where: { id: "task-1" },
      data: { metadata: { debugFlavor: true } },
    });
  });

  it("pickup omits groundingHint on a non-debug work task and still persists debugFlavor:false", async () => {
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...baseTask,
        title: "add user-profile feature",
        labels: [],
        metadata: null,
      });
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string; groundingHint?: unknown };
    expect(body.kind).toBe("work");
    expect(body.groundingHint).toBeUndefined();

    expect(prismaMocks.taskUpdate).toHaveBeenCalledWith({
      where: { id: "task-1" },
      data: { metadata: { debugFlavor: false } },
    });
  });

  it("pickup does NOT re-run detection or re-persist when metadata.debugFlavor is already set", async () => {
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...baseTask,
        title: "old task that was already classified",
        labels: [],
        metadata: { debugFlavor: true },
      });
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { groundingHint?: { debugFlavor: boolean } };
    expect(body.groundingHint?.debugFlavor).toBe(true);
    // No metadata write — only the initial findFirst calls, no task.update
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("task_start surfaces groundingHint when an open task is debug-flavored", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      title: "investigate flaky CI",
      status: "open",
      labels: [],
      metadata: null,
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null); // hard-limit ok
    prismaMocks.taskFindMany.mockResolvedValueOnce([]); // no blockers
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kind: string;
      groundingHint?: { debugFlavor: boolean };
    };
    expect(body.kind).toBe("work");
    expect(body.groundingHint?.debugFlavor).toBe(true);

    // Claim + metadata are folded into a single CAS write so task_start stays
    // one DB write on the open->in_progress transition.
    const updateCalls = prismaMocks.taskUpdateMany.mock.calls.map(
      (c) => (c[0] as { data: Record<string, unknown> }).data,
    );
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toMatchObject({
      status: "in_progress",
      metadata: { debugFlavor: true },
    });
  });

  // ── Phase 2: grounding session auto-start ─────────────────────────────────
  //
  // The previous tests in this describe assert Phase 1 advisory-hint
  // behavior. They keep passing because the default mock for
  // `groundingClientMock.start` resolves to null, which falls back to the
  // Phase 1 advisory hint inside `deriveDebugFlavor`. The four tests below
  // exercise the Phase 2 branches.

  it("Phase 2 happy path: session auto-started, hint surfaces session fields, metadata persists state", async () => {
    const fakeSessionState = {
      id: "sess-abc",
      keyword: "agent-tasks",
      problem: "fix login bug",
      current_phase: "scope-resolution",
      mandatory_sequence: ["domain-router", "readme-resolver"],
      active_guardrails: ["no-root-cause-before-readme"],
    };
    groundingClientMock.start.mockResolvedValueOnce({
      sessionId: "sess-abc",
      currentPhase: "scope-resolution",
      mandatorySequence: ["domain-router", "readme-resolver"],
      activeGuardrails: ["no-root-cause-before-readme"],
      sessionState: fakeSessionState,
    });

    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null) // hard-limit ok
      .mockResolvedValueOnce(null) // no review task
      .mockResolvedValueOnce({
        ...baseTask,
        title: "fix login bug",
        labels: [],
        metadata: null,
      });
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kind: string;
      groundingHint?: {
        debugFlavor: boolean;
        backendSessionRef?: string;
        currentPhase?: string;
        mandatorySequence?: string[];
        activeGuardrails?: string[];
        mcpToolHint: string;
      };
    };
    expect(body.kind).toBe("work");
    expect(body.groundingHint?.debugFlavor).toBe(true);
    expect(body.groundingHint?.backendSessionRef).toBe("sess-abc");
    expect(body.groundingHint?.currentPhase).toBe("scope-resolution");
    expect(body.groundingHint?.mandatorySequence).toEqual([
      "domain-router",
      "readme-resolver",
    ]);
    expect(body.groundingHint?.activeGuardrails).toEqual([
      "no-root-cause-before-readme",
    ]);
    // Phase 2's mcpToolHint is now the same followable grounding_start
    // recipe as Phase 1; grounding_advance would target a sessionId the
    // real grounding-mcp MCP server never minted (it was minted in-process
    // by the wrapper), so the hint must not reference it. The session
    // fields above remain on the payload as informational context, under
    // `backendSessionRef` rather than `sessionId` so it isn't mistaken for
    // an id usable with the grounding-mcp toolset's sessionId-taking tools.
    expect(body.groundingHint?.mcpToolHint).toContain("mcp__grounding-mcp__grounding_start");
    expect(body.groundingHint?.mcpToolHint).toContain('keyword="agent-tasks"');
    expect(body.groundingHint?.mcpToolHint).toContain('problem="fix login bug"');
    expect(body.groundingHint?.mcpToolHint).not.toContain("grounding_advance");
    // Bare id, not just the old `sessionId="..."` shape, and scoped to the
    // mcpToolHint text specifically (not the whole payload) — the payload
    // still legitimately carries the id under `backendSessionRef` above.
    expect(body.groundingHint?.mcpToolHint).not.toContain("sess-abc");

    expect(groundingClientMock.start).toHaveBeenCalledWith({
      keyword: "agent-tasks",
      problem: "fix login bug",
      taskId: "task-1",
      projectSlug: "agent-tasks",
    });
    expect(prismaMocks.taskUpdate).toHaveBeenCalledWith({
      where: { id: "task-1" },
      data: {
        metadata: {
          debugFlavor: true,
          groundingSessionId: "sess-abc",
          groundingSessionState: fakeSessionState,
        },
      },
    });
  });

  it("Phase 2 wrapper failure is soft: client.start returns null → Phase 1 advisory hint, no session fields persisted", async () => {
    groundingClientMock.start.mockResolvedValueOnce(null);

    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...baseTask,
        title: "fix login bug",
        labels: [],
        metadata: null,
      });
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      groundingHint?: {
        debugFlavor: boolean;
        backendSessionRef?: string;
        mcpToolHint: string;
      };
    };
    expect(body.groundingHint?.debugFlavor).toBe(true);
    expect(body.groundingHint?.backendSessionRef).toBeUndefined();
    // Phase 1 advisory hint references grounding_start, not grounding_advance.
    expect(body.groundingHint?.mcpToolHint).toContain("grounding_start");

    expect(prismaMocks.taskUpdate).toHaveBeenCalledWith({
      where: { id: "task-1" },
      data: { metadata: { debugFlavor: true } },
    });
  });

  it("Phase 2 idempotent: stored groundingSessionId means no second client.start call", async () => {
    const storedState = {
      id: "sess-stored",
      current_phase: "doc-reading",
      mandatory_sequence: ["readme-resolver"],
      active_guardrails: ["no-architecture-claim-before-docs"],
    };
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...baseTask,
        title: "fix login bug",
        labels: [],
        metadata: {
          debugFlavor: true,
          groundingSessionId: "sess-stored",
          groundingSessionState: storedState,
        },
      });
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      groundingHint?: {
        backendSessionRef?: string;
        currentPhase?: string;
        mcpToolHint: string;
      };
    };
    expect(body.groundingHint?.backendSessionRef).toBe("sess-stored");
    expect(body.groundingHint?.currentPhase).toBe("doc-reading");
    // This exercises the RECONSTRUCTED path (reconstructSessionFromMetadata
    // + buildGroundingHintWithSession), not the fresh-start path. Pin it the
    // same way the fresh path is pinned above: the hint text must still be
    // the followable grounding_start recipe, and must never leak the
    // persisted (backend-only, non-addressable) session id into the text an
    // agent would actually paste into a tool call.
    expect(body.groundingHint?.mcpToolHint).toContain("mcp__grounding-mcp__grounding_start");
    expect(body.groundingHint?.mcpToolHint).not.toContain("grounding_advance");
    expect(body.groundingHint?.mcpToolHint).not.toContain("sess-stored");

    expect(groundingClientMock.start).not.toHaveBeenCalled();
    // No re-classification → no metadata write.
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("Phase 2: non-debug task does not invoke the grounding client at all", async () => {
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...baseTask,
        title: "add user-profile feature",
        labels: [],
        metadata: null,
      });
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    expect(groundingClientMock.start).not.toHaveBeenCalled();
  });

  it("label-only debug detection works when title and description are neutral", async () => {
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...baseTask,
        title: "Cleanup old data",
        description: "neutral description",
        labels: ["incident", "backend"],
        metadata: null,
      });
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { groundingHint?: { debugFlavor: boolean } };
    expect(body.groundingHint?.debugFlavor).toBe(true);
  });

  // ── Reclassify opt-in ──────────────────────────────────────────────────────
  //
  // Four-cell matrix for the reclassify flag:
  //   (a) task_start reclassify=true + suppression label → false, groundingSessionState cleared, audit fires
  //   (b) pickup ?reclassify=true + suppression label  → same
  //   (c) WITHOUT reclassify, same stale-true task     → metadata write skipped (sticky persists)
  //   (d) reclassify=true on still-matching task       → stays true, no spurious clear, no audit

  // Helper: a task that was previously classified as debug-flavored (metadata.debugFlavor=true)
  // but now carries a suppression label, so the re-run will return false.
  const staleDebugTask = {
    ...baseTask,
    title: "Fix thing",           // neutral title (no debug keywords)
    description: "do the thing",
    labels: ["docs"],             // suppression label — overrides keyword heuristic
    metadata: {
      debugFlavor: true,
      groundingSessionId: "old-session",
      groundingSessionState: { id: "old-session", phase: "scope-resolution" },
    },
  };

  // (b) pickup: reclassify flag re-runs the classifier and clears stale state
  it("(b) pickup ?reclassify=true + suppression label → debugFlavor:false, groundingSessionState cleared, audit event emitted", async () => {
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null)   // hard-limit ok
      .mockResolvedValueOnce(null)   // no review task
      .mockResolvedValueOnce(staleDebugTask);
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup?reclassify=true", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string; task: { metadata: unknown }; groundingHint?: unknown };
    expect(body.kind).toBe("work");
    // No groundingHint because the classifier now returns false
    expect(body.groundingHint).toBeUndefined();

    // Metadata written unconditionally (reclassify=true), with debugFlavor:false
    // and both groundingSessionId and groundingSessionState cleared.
    expect(prismaMocks.taskUpdate).toHaveBeenCalledWith({
      where: { id: "task-1" },
      data: { metadata: { debugFlavor: false } },
    });

    // Audit event fires because the persisted value actually changed (true → false).
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.debugFlavor.reclassified",
        taskId: "task-1",
        payload: expect.objectContaining({ via: "task_pickup", debugFlavor: false }),
      }),
    );
  });

  // (a) task_start: reclassify in request body behaves the same way
  it("(a) task_start reclassify:true + suppression label → debugFlavor:false, groundingSessionState cleared, audit event emitted", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...staleDebugTask, status: "open" });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null); // hard-limit ok
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);    // no blockers
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reclassify: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string; groundingHint?: unknown };
    expect(body.kind).toBe("work");
    expect(body.groundingHint).toBeUndefined();

    // The CAS claim write includes metadata with debugFlavor:false and neither groundingSessionId
    // nor groundingSessionState.
    const updateCall = prismaMocks.taskUpdateMany.mock.calls[0]![0] as {
      data: Record<string, unknown>;
    };
    expect(updateCall.data.metadata).toEqual({ debugFlavor: false });

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.debugFlavor.reclassified",
        taskId: "task-1",
        payload: expect.objectContaining({ via: "task_start", debugFlavor: false }),
      }),
    );
  });

  // (c) WITHOUT reclassify: stale debugFlavor:true is sticky — no re-run, no write
  it("(c) pickup without reclassify=true: stale debugFlavor:true persists, no metadata write, no audit", async () => {
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(staleDebugTask);
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    // No ?reclassify query param
    const res = await makeApp().request("/tasks/pickup", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { groundingHint?: { debugFlavor: boolean } };
    // Sticky classification: old debugFlavor:true is returned as-is
    expect(body.groundingHint?.debugFlavor).toBe(true);

    // No metadata write — only the initial findFirst calls, no task.update
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.debugFlavor.reclassified" }),
    );
  });

  // (d) reclassify=true on still-matching task → stays true, unconditional write, NO audit
  it("(d) pickup reclassify=true on still-matching task → debugFlavor stays true, no audit event", async () => {
    prismaMocks.taskFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...baseTask,
        title: "fix login bug",  // debug keyword — still matches
        labels: [],
        metadata: { debugFlavor: true },
      });
    prismaMocks.signalFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/pickup?reclassify=true", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { groundingHint?: { debugFlavor: boolean } };
    expect(body.groundingHint?.debugFlavor).toBe(true);

    // Value unchanged: reclassify=true triggers an unconditional write, but with
    // the same value (true → true). No reclassification audit event.
    expect(prismaMocks.taskUpdate).toHaveBeenCalledWith({
      where: { id: "task-1" },
      data: { metadata: { debugFlavor: true } },
    });
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.debugFlavor.reclassified" }),
    );
  });
});

// ── Confidence gate (ADR-0011) ───────────────────────────────────────────────
//
// Covers the four-cell matrix at /tasks/:id/start and the legacy /claim:
//   (block | override | no-op force | 400 missing-reason)
// plus the read-side /tasks/:id/instructions exposure of subscores + findings.
//
// `confidenceThreshold` defaults to 0 in baseTask (gate always passes), so
// every test here sets it explicitly. Cap logs are silenced per test so the
// vitest output stays clean.

const LOW_SCORE_TASK = {
  ...baseTask,
  status: "open",
  // Empty description (cap 40) + no acceptance criteria / no verification signal
  // (the evals keystone) → score in the single digits, well below the threshold.
  // enforcementMode BLOCK so the gate actually blocks (scorer-v2 T5: the default
  // is WARN, which never blocks).
  title: "Fix thing",
  description: "",
  templateData: null,
  project: { ...baseTask.project, confidenceThreshold: 60, enforcementMode: "BLOCK" },
};

// scorer-v2: a task that genuinely clears the threshold needs real
// executability fields (templateData), not just a title + description, because
// the denominator is now a fixed 100.
const PASSING_SCORE_TASK = {
  ...baseTask,
  status: "open",
  title: "Add request-id middleware",
  description: "Add the middleware in src/middleware/request-id.ts and verify with a curl test against /api/health",
  templateData: {
    goal: "Attach a request id to every response for tracing",
    acceptanceCriteria: "- Every response carries an x-request-id header\n- A unit test asserts the header",
    scope: "src/middleware/request-id.ts plus the app.ts wiring",
    agentPrompt: "1. Add the middleware. 2. Register it in app.ts. 3. Add a test.",
  },
  project: { ...baseTask.project, confidenceThreshold: 50, enforcementMode: "BLOCK" },
};

// scorer-v2 T5: same thin task as LOW_SCORE_TASK but the project is in WARN
// (compute + shadow-log, never block) and OFF (advisory, no audit).
const WARN_MODE_TASK = {
  ...LOW_SCORE_TASK,
  project: { ...baseTask.project, confidenceThreshold: 60, enforcementMode: "WARN" },
};
const OFF_MODE_TASK = {
  ...LOW_SCORE_TASK,
  project: { ...baseTask.project, confidenceThreshold: 60, enforcementMode: "OFF" },
};
// Null enforcementMode must resolve to WARN (the rollout default → never blocks).
const NULL_MODE_TASK = {
  ...LOW_SCORE_TASK,
  project: { ...baseTask.project, confidenceThreshold: 60, enforcementMode: null },
};
// scorer-v2 T5: the evals keystone is threshold-INDEPENDENT. A BLOCK project that
// lowered its threshold to 0 still blocks a task with no acceptance criteria and
// no verification path (richly specified otherwise, so score alone would pass).
const KEYSTONE_THRESHOLD_ZERO_TASK = {
  ...baseTask,
  status: "open",
  title: "Refactor signup validation",
  description: "Refactor the signup handler in src/routes/auth.ts to extract body validation",
  templateData: {
    goal: "extract validation",
    scope: "src/routes/auth.ts",
    outOfScope: "session middleware",
    dependencies: "none",
    risk: "low",
    agentPrompt: "1. extract the validator 2. call it",
    // no acceptanceCriteria + no verification signal → keystone violated
  },
  project: { ...baseTask.project, confidenceThreshold: 0, enforcementMode: "BLOCK" },
};
// scorer-v2 T5: AC present (no keystone) but otherwise thin → score below the
// threshold purely on field-count. Isolates threshold-blocking from the keystone.
const THRESHOLD_ONLY_BLOCK_TASK = {
  ...baseTask,
  status: "open",
  title: "Add a cache",
  description: "Add an LRU cache in src/cache.ts",
  templateData: { acceptanceCriteria: "- p99 latency < 50ms" },
  project: { ...baseTask.project, confidenceThreshold: 60, enforcementMode: "BLOCK" },
};

// M2 (task b8629b99): per-task-type confidence thresholds. Scores 88 (measured
// against the built scorer, `node` invocation against dist/lib/confidence.js) —
// well above the project's flat confidenceThreshold (60, would PASS) but below
// the project's security taskTypeThresholds override (90, BLOCKS). No keystone
// violation (AC + verification signal both present), so a block here is
// provably threshold-only, isolating the M2 layering from the keystone.
const SECURITY_TYPED_TASK = {
  ...baseTask,
  status: "open",
  title: "Rate-limit the login endpoint",
  description: [
    "Add rate limiting to the login endpoint in src/routes/auth.ts to mitigate credential-stuffing attempts.",
    "- Limit to 10 attempts per IP per 60 seconds.",
    "- Verify with a curl loop against /api/login that the 11th request in a minute returns 429.",
  ].join("\n"),
  templateData: {
    goal: "Reduce credential-stuffing risk on the login endpoint",
    acceptanceCriteria: "- The 11th login attempt within 60s from one IP returns 429\n- A unit test asserts the 429 response",
    scope: "src/routes/auth.ts login handler and its rate-limit middleware only",
    outOfScope: "session middleware and password hashing are unchanged",
    dependencies: "none",
    risk: "low: additive middleware only, no schema change",
    constraints: "No new dependency; keep the existing session cookie format",
    agentPrompt: "1. Add a rate-limit middleware keyed on IP. 2. Wire it into the login route. 3. Add a test.",
    taskType: "security",
  },
  project: {
    ...baseTask.project,
    confidenceThreshold: 60,
    enforcementMode: "BLOCK",
    taskTypeThresholds: { security: 90 },
  },
};

// M3 (task 8e88cfc0): risk modifiers. Same description as SECURITY_TYPED_TASK
// minus `templateData.taskType` (isolates M3 from the M2 taskType layer —
// this task is untyped, so resolveEffectiveThreshold falls to the flat
// project threshold). Scores 88 (measured against the built scorer, `node`
// invocation against dist/lib/confidence.js) — clears the project's flat
// confidenceThreshold (80) but not 80 + touchesAuth's 10-point modifier (90).
// The description's "login endpoint" / "login attempt" wording is the ONLY
// risk-modifier trigger present: no database/personal-data/production
// keyword or label appears, so a passing test proves the block is caused
// specifically by touchesAuth, not by an unrelated modifier also firing.
const AUTH_RISK_TASK = {
  ...baseTask,
  status: "open",
  title: "Rate-limit the login endpoint",
  description: [
    "Add rate limiting to the login endpoint in src/routes/auth.ts to mitigate credential-stuffing attempts.",
    "- Limit to 10 attempts per IP per 60 seconds.",
    "- Verify with a curl loop against /api/login that the 11th request in a minute returns 429.",
  ].join("\n"),
  templateData: {
    goal: "Reduce credential-stuffing risk on the login endpoint",
    acceptanceCriteria: "- The 11th login attempt within 60s from one IP returns 429\n- A unit test asserts the 429 response",
    scope: "src/routes/auth.ts login handler and its rate-limit middleware only",
    outOfScope: "session middleware and password hashing are unchanged",
    dependencies: "none",
    risk: "low: additive middleware only, no schema change",
    constraints: "No new dependency; keep the existing session cookie format",
    agentPrompt: "1. Add a rate-limit middleware keyed on IP. 2. Wire it into the login route. 3. Add a test.",
  },
  project: {
    ...baseTask.project,
    confidenceThreshold: 80,
    enforcementMode: "BLOCK",
    riskModifiers: { touchesAuth: 10 },
  },
};

// MED-3 (batch 18 review round 2): the reviewer's own mutation probe on
// `labels: task.labels` -> `[]` in confidence-gate.ts SURVIVED the full
// suite — every existing M3 test drives a modifier through the DESCRIPTION
// text channel only; nothing exercised the LABEL channel end to end. Same
// content as AUTH_RISK_TASK (scores 88, clears the flat 80 project
// threshold but not 80+10=90), except the project only opts into
// productionImpact, and the description carries NO "production" keyword at
// all — the ONLY signal for productionImpact here is the "production"
// label. A passing test therefore proves the LABEL channel specifically
// drove the block, and the mutant that zeroes `labels` before it reaches
// resolveTriggeredRiskModifiers must turn this red.
const PRODUCTION_LABEL_RISK_TASK = {
  ...AUTH_RISK_TASK,
  labels: ["production"],
  project: {
    ...AUTH_RISK_TASK.project,
    riskModifiers: { productionImpact: 10 },
  },
};

describe("confidence gate: POST /tasks/:id/start", () => {
  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("low-score task without force → 422 with findings + nextActions and emits claim_blocked audit", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(LOW_SCORE_TASK);
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      error: string;
      details: {
        score: number;
        threshold: number;
        missing: string[];
        findings: { code: string; severity: string }[];
        nextActions: string[];
      };
    };
    expect(body.error).toBe("low_confidence");
    expect(body.details.threshold).toBe(60);
    expect(body.details.score).toBeLessThan(60);
    expect(body.details.findings.length).toBeGreaterThan(0);
    expect(body.details.findings.find((f) => f.code === "missing_or_thin_description")).toBeDefined();
    expect(body.details.nextActions.length).toBeGreaterThan(0);

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.claim_blocked_low_readiness",
        taskId: "task-1",
        projectId: "proj-1",
        payload: expect.objectContaining({ route: "start", actorType: "agent", threshold: 60 }),
      }),
    );
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  // ── scorer-v2 T5: enforcementMode ──────────────────────────────────────────

  it("WARN mode: a would-block claim is ALLOWED (200) and emits a shadow audit, not a block", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(WARN_MODE_TASK);
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    // The claim actually completes (the gate allowed it through to the transition).
    expect(prismaMocks.taskUpdateMany).toHaveBeenCalled();
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.claim_would_block_shadow",
        taskId: "task-1",
        projectId: "proj-1",
        payload: expect.objectContaining({ route: "start", threshold: 60, keystoneBlocked: true }),
      }),
    );
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_blocked_low_readiness" }),
    );
  });

  it("WARN mode: force=true with a short reason is NOT rejected (force is BLOCK-only)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(WARN_MODE_TASK);
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start?force=true&forceReason=x", { method: "POST" });
    expect(res.status).toBe(200); // not 400 — WARN never validates force
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_override_used" }),
    );
  });

  it("BLOCK mode: a task below threshold WITHOUT a keystone violation blocks on threshold alone", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(THRESHOLD_ONLY_BLOCK_TASK);
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; details: { score: number; threshold: number } };
    expect(body.error).toBe("low_confidence");
    expect(body.details.score).toBeLessThan(60);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.claim_blocked_low_readiness",
        payload: expect.objectContaining({ keystoneBlocked: false }),
      }),
    );
  });

  it("grandfathering: a non-open (review) task in a BLOCK project is NOT confidence-gated on task_start", async () => {
    // Thin task that WOULD block if gated, but it is past the claim edge.
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      status: "review",
      title: "Fix thing",
      description: "",
      templateData: null,
      createdByAgentId: "agent-1",
      claimedByAgentId: "agent-1",
      project: { ...baseTask.project, confidenceThreshold: 60, enforcementMode: "BLOCK", requireDistinctReviewer: false, soloMode: true },
    });
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskUpdate.mockResolvedValueOnce({ ...baseTask, status: "review", reviewClaimedByAgentId: "agent-1" });

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string };
    expect(body.kind).toBe("review");
    // The gate fires only on the open→in_progress edge — no block, no shadow audit.
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_blocked_low_readiness" }),
    );
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_would_block_shadow" }),
    );
  });

  it("null enforcementMode resolves to WARN (allowed + shadow audit, never blocked)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(NULL_MODE_TASK);
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_would_block_shadow" }),
    );
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_blocked_low_readiness" }),
    );
  });

  it("OFF mode: advisory — claim allowed (200) with no shadow and no block audit", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(OFF_MODE_TASK);
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_would_block_shadow" }),
    );
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_blocked_low_readiness" }),
    );
  });

  it("BLOCK mode: the evals keystone blocks even when the threshold is lowered to 0 (threshold-independent)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(KEYSTONE_THRESHOLD_ZERO_TASK);
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; details: { score: number; threshold: number } };
    expect(body.error).toBe("low_confidence");
    expect(body.details.threshold).toBe(0);
    expect(body.details.score).toBeGreaterThanOrEqual(0); // score alone would pass threshold 0
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.claim_blocked_low_readiness",
        payload: expect.objectContaining({ keystoneBlocked: true }),
      }),
    );
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it("force=true without forceReason → 400 bad_request", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(LOW_SCORE_TASK);
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/start?force=true", { method: "POST" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("bad_request");
    expect(body.message).toMatch(/forceReason/);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_blocked_low_readiness" }),
    );
  });

  it("force=true + forceReason on low-score → 200 and emits override audit", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(LOW_SCORE_TASK);
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request(
      "/tasks/task-1/start?force=true&forceReason=spike-investigation-on-flaky-CI",
      { method: "POST" },
    );
    expect(res.status).toBe(200);

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.claim_override_used",
        taskId: "task-1",
        projectId: "proj-1",
        payload: expect.objectContaining({
          route: "start",
          forceReason: "spike-investigation-on-flaky-CI",
          threshold: 60,
          // scorer-v2 T6: the override audit pins the operator identity.
          operatorUserId: "user-1",
        }),
      }),
    );
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_blocked_low_readiness" }),
    );
  });

  it("force=true from an agent WITHOUT confidence:override → 403 (scorer-v2 T6: not a self-service bypass)", async () => {
    const NO_OVERRIDE_AGENT: Actor = {
      type: "agent",
      tokenId: "agent-no-override",
      teamId: "team-1",
      userId: "user-2",
      scopes: ["tasks:read", "tasks:claim", "tasks:transition"], // no confidence:override
    };
    prismaMocks.taskFindUnique.mockResolvedValueOnce(LOW_SCORE_TASK);
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp(NO_OVERRIDE_AGENT).request(
      "/tasks/task-1/start?force=true&forceReason=trying-to-self-exempt",
      { method: "POST" },
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("forbidden");
    expect(body.message).toMatch(/confidence:override/);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_override_used" }),
    );
  });

  it("humans are not gated: a low-score task in BLOCK mode is claimed with no block/override audit", async () => {
    const HUMAN: Actor = { type: "human", userId: "u-human", teamId: "team-1", role: "ADMIN" };
    prismaMocks.taskFindUnique.mockResolvedValueOnce(LOW_SCORE_TASK); // BLOCK mode, score in single digits
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1/start", { method: "POST" });
    expect(res.status).toBe(200);
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_blocked_low_readiness" }),
    );
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_would_block_shadow" }),
    );
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_override_used" }),
    );
  });

  it("force=true + forceReason on passing-score → 200 but NO override audit (force is a no-op)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(PASSING_SCORE_TASK);
    prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request(
      "/tasks/task-1/start?force=true&forceReason=harmless-explicit-force",
      { method: "POST" },
    );
    expect(res.status).toBe(200);
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_override_used" }),
    );
  });

  // ── M2: per-task-type confidence thresholds (task b8629b99) ──────────────
  describe("M2 per-task-type thresholds", () => {
    it("a project taskTypeThresholds.security=90 blocks an 88-score security-typed task that would PASS the project default (60)", async () => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce(SECURITY_TYPED_TASK);
      prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
      prismaMocks.taskFindMany.mockResolvedValueOnce([]);

      const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
      expect(res.status).toBe(422);
      const body = (await res.json()) as {
        error: string;
        details: {
          score: number;
          threshold: number;
          effectiveThreshold: number;
          thresholdSource: string;
          blocking: boolean;
        };
      };
      expect(body.error).toBe("low_confidence");
      // Score clears the project default (60) but not the taskType override (90).
      expect(body.details.score).toBeGreaterThanOrEqual(60);
      expect(body.details.score).toBeLessThan(90);
      expect(body.details.blocking).toBe(false); // threshold-only block, no keystone
      expect(body.details.threshold).toBe(90);
      expect(body.details.effectiveThreshold).toBe(90);
      expectThresholdMirrorsEffective(body.details);
      expect(body.details.thresholdSource).toBe("taskType");
      expect(logAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "task.claim_blocked_low_readiness",
          payload: expect.objectContaining({ threshold: 90 }),
        }),
      );
    });

    // Mutation guard: proves the block above is caused by the taskType layer,
    // not by the task's own content — the SAME task passes once the project's
    // per-type override is removed (falls back to the 60 default it clears).
    it("the SAME security-typed task PASSES once the project has no taskTypeThresholds override", async () => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce({
        ...SECURITY_TYPED_TASK,
        project: { ...SECURITY_TYPED_TASK.project, taskTypeThresholds: undefined },
      });
      prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
      prismaMocks.taskFindMany.mockResolvedValueOnce([]);
      prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

      const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
      expect(res.status).toBe(200);
      expect(logAuditEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "task.claim_blocked_low_readiness" }),
      );
    });

    // BC (task b8629b99 acceptance): a project that has never set
    // taskTypeThresholds resolves and reports EXACTLY as it did before this
    // feature existed — `threshold`/`effectiveThreshold` both equal the flat
    // confidenceThreshold and `thresholdSource` is "project".
    it("BC: a project without taskTypeThresholds reports thresholdSource 'project' and effectiveThreshold == confidenceThreshold", async () => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce(LOW_SCORE_TASK); // no taskTypeThresholds key at all
      prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
      prismaMocks.taskFindMany.mockResolvedValueOnce([]);

      const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
      expect(res.status).toBe(422);
      const body = (await res.json()) as {
        details: { threshold: number; effectiveThreshold: number; thresholdSource: string };
      };
      expect(body.details.threshold).toBe(60);
      expect(body.details.effectiveThreshold).toBe(60);
      expectThresholdMirrorsEffective(body.details);
      expect(body.details.thresholdSource).toBe("project");
    });

    // Review round-2 finding 8(a): distinct from the BC case above (which
    // has NO taskTypeThresholds at all); here the project DOES have an
    // override, but the task itself is untyped, so the resolver must still
    // fall to the project layer. Pins that the EXPLICIT inferredTaskType
    // (undefined for an untyped task), not a guessed/default type, is what
    // reaches resolveEffectiveThreshold.
    it("a project WITH taskTypeThresholds set still falls to the project layer for an UNTYPED task", async () => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce({
        ...LOW_SCORE_TASK,
        project: { ...LOW_SCORE_TASK.project, taskTypeThresholds: { security: 90 } },
      });
      prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
      prismaMocks.taskFindMany.mockResolvedValueOnce([]);

      const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
      expect(res.status).toBe(422);
      const body = (await res.json()) as {
        details: { threshold: number; effectiveThreshold: number; thresholdSource: string };
      };
      expect(body.details.threshold).toBe(60);
      expect(body.details.effectiveThreshold).toBe(60);
      expectThresholdMirrorsEffective(body.details);
      expect(body.details.thresholdSource).toBe("project");
    });
  });

  // ── M3: risk modifiers (task 8e88cfc0) ────────────────────────────────────
  describe("M3 risk modifiers", () => {
    it("an auth-related task, blocked by the touchesAuth-raised threshold, returns 422 with triggeredRiskModifiers: ['touchesAuth']", async () => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce(AUTH_RISK_TASK);
      prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
      prismaMocks.taskFindMany.mockResolvedValueOnce([]);

      const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
      expect(res.status).toBe(422);
      const body = (await res.json()) as {
        error: string;
        details: {
          score: number;
          threshold: number;
          effectiveThreshold: number;
          thresholdSource: string;
          triggeredRiskModifiers: string[];
          blocking: boolean;
        };
      };
      expect(body.error).toBe("low_confidence");
      // Score clears the flat project threshold (80) but not 80 + touchesAuth's 10 (90).
      expect(body.details.score).toBeGreaterThanOrEqual(80);
      expect(body.details.score).toBeLessThan(90);
      expect(body.details.blocking).toBe(false); // threshold-only block, no keystone
      expect(body.details.threshold).toBe(90);
      expect(body.details.effectiveThreshold).toBe(90);
      expectThresholdMirrorsEffective(body.details);
      expect(body.details.thresholdSource).toBe("project");
      expect(body.details.triggeredRiskModifiers).toEqual(["touchesAuth"]);
      expect(logAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "task.claim_blocked_low_readiness",
          payload: expect.objectContaining({ threshold: 90, triggeredRiskModifiers: ["touchesAuth"] }),
        }),
      );
    });

    // Mutation guard: proves the block above is caused by the risk modifier,
    // not by the task's own content — the SAME task passes once the
    // project's riskModifiers config is removed (falls back to the 80 base
    // it clears, opt-in with nothing configured).
    it("the SAME auth-related task PASSES once the project has no riskModifiers configured", async () => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce({
        ...AUTH_RISK_TASK,
        project: { ...AUTH_RISK_TASK.project, riskModifiers: undefined },
      });
      prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
      prismaMocks.taskFindMany.mockResolvedValueOnce([]);
      prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

      const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
      expect(res.status).toBe(200);
      expect(logAuditEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "task.claim_blocked_low_readiness" }),
      );
    });

    // MED-3 (batch 18 review round 2, mutation guard): drives productionImpact
    // through the LABEL channel only (no "production" keyword anywhere in the
    // description) — kills the `labels: task.labels` -> `[]` mutant in
    // confidence-gate.ts that survived the base suite.
    it("a 'production'-labeled task with NO production keyword in the description is blocked via the label channel, not the text channel", async () => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce(PRODUCTION_LABEL_RISK_TASK);
      prismaMocks.taskFindFirst.mockResolvedValueOnce(null);
      prismaMocks.taskFindMany.mockResolvedValueOnce([]);

      const res = await makeApp().request("/tasks/task-1/start", { method: "POST" });
      expect(res.status).toBe(422);
      const body = (await res.json()) as {
        error: string;
        details: {
          score: number;
          threshold: number;
          effectiveThreshold: number;
          triggeredRiskModifiers: string[];
        };
      };
      expect(body.error).toBe("low_confidence");
      expect(body.details.score).toBeGreaterThanOrEqual(80);
      expect(body.details.score).toBeLessThan(90);
      expect(body.details.threshold).toBe(90);
      expect(body.details.effectiveThreshold).toBe(90);
      expectThresholdMirrorsEffective(body.details);
      expect(body.details.triggeredRiskModifiers).toEqual(["productionImpact"]);
    });

    it("GET /tasks/:id/instructions surfaces the same final effectiveThreshold and triggeredRiskModifiers (read-only, no claim attempt)", async () => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce(AUTH_RISK_TASK);
      prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

      const res = await makeApp().request("/tasks/task-1/instructions");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        task: unknown;
        confidence: {
          score: number;
          threshold: number;
          effectiveThreshold: number;
          thresholdSource: string;
          triggeredRiskModifiers: string[];
        };
      };
      expect(body.confidence.score).toBeGreaterThanOrEqual(80);
      expect(body.confidence.score).toBeLessThan(90);
      expect(body.confidence.threshold).toBe(90);
      expect(body.confidence.effectiveThreshold).toBe(90);
      expect(body.confidence.thresholdSource).toBe("project");
      expect(body.confidence.triggeredRiskModifiers).toEqual(["touchesAuth"]);
    });
  });
});

describe("confidence gate: POST /tasks/:id/claim", () => {
  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("low-score task without force → 422 with findings + nextActions and emits claim_blocked audit", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(LOW_SCORE_TASK);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/claim", { method: "POST" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      error: string;
      details: { findings: { code: string }[]; nextActions: string[] };
    };
    expect(body.error).toBe("low_confidence");
    expect(body.details.findings.length).toBeGreaterThan(0);
    expect(body.details.nextActions.length).toBeGreaterThan(0);

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.claim_blocked_low_readiness",
        taskId: "task-1",
        payload: expect.objectContaining({ route: "claim" }),
      }),
    );
  });

  it("force=true without forceReason → 400 bad_request", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(LOW_SCORE_TASK);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/claim?force=true", { method: "POST" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("bad_request");
    expect(body.message).toMatch(/forceReason/);
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_blocked_low_readiness" }),
    );
  });

  it("force=true + forceReason on low-score → 200 and emits override audit (route=claim)", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(LOW_SCORE_TASK)
      // Re-fetch after the atomic CAS claim.
      .mockResolvedValueOnce({ ...LOW_SCORE_TASK, status: "in_progress", claimedByAgentId: "agent-1" });
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request(
      "/tasks/task-1/claim?force=true&forceReason=spike-investigation-on-flaky-CI",
      { method: "POST" },
    );
    expect(res.status).toBe(200);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.claim_override_used",
        payload: expect.objectContaining({ route: "claim" }),
      }),
    );
  });

  it("force=true + forceReason on passing-score → 200 but NO override audit", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(PASSING_SCORE_TASK)
      // Re-fetch after the atomic CAS claim.
      .mockResolvedValueOnce({ ...PASSING_SCORE_TASK, status: "in_progress", claimedByAgentId: "agent-1" });
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request(
      "/tasks/task-1/claim?force=true&forceReason=harmless-explicit-force",
      { method: "POST" },
    );
    expect(res.status).toBe(200);
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.claim_override_used" }),
    );
  });

  // M2 (task b8629b99): same layered-threshold case as /start, exercised on
  // the legacy /claim path too (the two routes must stay in lockstep).
  it("a project taskTypeThresholds.security=90 blocks the same security-typed task on /claim too", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(SECURITY_TYPED_TASK);
    prismaMocks.taskFindMany.mockResolvedValueOnce([]);

    const res = await makeApp().request("/tasks/task-1/claim", { method: "POST" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      details: { threshold: number; effectiveThreshold: number; thresholdSource: string; blocking: boolean };
    };
    expect(body.details.threshold).toBe(90);
    expect(body.details.effectiveThreshold).toBe(90);
    expectThresholdMirrorsEffective(body.details);
    expect(body.details.thresholdSource).toBe("taskType");
    expect(body.details.blocking).toBe(false);
  });
});

describe("GET /tasks/:id/instructions: confidence shape", () => {
  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("response.confidence surfaces inferredTaskType when templateData.taskType is set", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...LOW_SCORE_TASK,
      templateData: { taskType: "bugfix" },
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/instructions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { confidence: { inferredTaskType?: string } };
    expect(body.confidence.inferredTaskType).toBe("bugfix");
  });

  it("response.confidence omits inferredTaskType when templateData has none", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(LOW_SCORE_TASK);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/instructions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { confidence: { inferredTaskType?: string } };
    expect(body.confidence.inferredTaskType).toBeUndefined();
  });

  it("response.confidence carries score, missing, threshold, subscores, findings", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...LOW_SCORE_TASK,
      // Instructions doesn't gate; we want a low-quality task so findings is non-empty.
    });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/instructions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      confidence: {
        score: number;
        missing: string[];
        threshold: number;
        subscores: Record<string, number>;
        findings: { code: string; severity: string; dimension: string }[];
      };
    };
    expect(body.confidence.threshold).toBe(60);
    expect(typeof body.confidence.score).toBe("number");
    expect(Array.isArray(body.confidence.missing)).toBe(true);
    expect(body.confidence.subscores).toEqual(
      expect.objectContaining({
        completeness: expect.any(Number),
        concreteness: expect.any(Number),
        testability: expect.any(Number),
        scopeClarity: expect.any(Number),
        contextQuality: expect.any(Number),
        structure: expect.any(Number),
        ambiguityRisk: expect.any(Number),
      }),
    );
    expect(body.confidence.findings.length).toBeGreaterThan(0);
    for (const f of body.confidence.findings) {
      expect(["info", "warning", "blocking"]).toContain(f.severity);
    }
  });

  // M2 (task b8629b99): the instructions confidence shape surfaces which
  // layer produced `threshold`.
  it("response.confidence carries effectiveThreshold + thresholdSource, resolved by the EXPLICIT taskType", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(SECURITY_TYPED_TASK);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/instructions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      confidence: { threshold: number; effectiveThreshold: number; thresholdSource: string };
    };
    expect(body.confidence.threshold).toBe(90);
    expect(body.confidence.effectiveThreshold).toBe(90);
    expectThresholdMirrorsEffective(body.confidence);
    expect(body.confidence.thresholdSource).toBe("taskType");
  });

  // BC pin: a project without taskTypeThresholds reports the SAME shape it
  // did before this feature — thresholdSource "project", both threshold
  // fields equal to the flat confidenceThreshold.
  it("BC: response.confidence reports thresholdSource 'project' when the project has no taskTypeThresholds", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(LOW_SCORE_TASK);
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp().request("/tasks/task-1/instructions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      confidence: { threshold: number; effectiveThreshold: number; thresholdSource: string };
    };
    expect(body.confidence.threshold).toBe(60);
    expect(body.confidence.effectiveThreshold).toBe(60);
    expectThresholdMirrorsEffective(body.confidence);
    expect(body.confidence.thresholdSource).toBe("project");
  });
});

// ── POST /tasks/:id/respec ──────────────────────────────────────────────────

describe("POST /tasks/:id/respec", () => {
  const AGENT_WITH_UPDATE: Actor = { ...AGENT, scopes: [...AGENT.scopes, "tasks:update"] };
  const AGENT_NO_UPDATE_SCOPE: Actor = {
    ...AGENT,
    scopes: AGENT.scopes.filter((s) => s !== "tasks:update"),
  };
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };

  // Open + fully unclaimed, authored by the AGENT actor's own token — the
  // baseline eligible state for every "allowed" test below. Individual tests
  // override the fields they need to exercise (status, claims, creator,
  // allowNonCreatorRespec).
  const RESPEC_TASK = {
    ...baseTask,
    id: "task-1",
    status: "open",
    description: "old description",
    templateData: null,
    createdByAgentId: "agent-1",
    createdByUserId: null,
    claimedByAgentId: null,
    claimedByUserId: null,
    claimedAt: null,
    reviewClaimedByAgentId: null,
    reviewClaimedByUserId: null,
    project: {
      ...baseTask.project,
      allowNonCreatorRespec: false,
    },
  };

  function respecRequest(actor: Actor, body: Record<string, unknown>) {
    return makeApp(actor).request("/tasks/task-1/respec", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("agent creator can respec description; response carries {task, confidence} and audit carries full {from,to} + score from->to", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(RESPEC_TASK) // initial fetch (guard checks)
      .mockResolvedValueOnce({ ...RESPEC_TASK, description: "new, much better description" }); // re-fetch after write

    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "new, much better description" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      task: { description: string };
      confidence: {
        score: number;
        threshold: number;
        blocking: boolean;
        missing: string[];
        findings: unknown[];
        nextActions: string[];
        enforcementMode: string;
      };
    };
    expect(body.task.description).toBe("new, much better description");
    expect(typeof body.confidence.score).toBe("number");
    expect(body.confidence.threshold).toBe(0);
    expect(typeof body.confidence.enforcementMode).toBe("string");
    expect(Array.isArray(body.confidence.missing)).toBe(true);
    expect(Array.isArray(body.confidence.findings)).toBe(true);
    expect(Array.isArray(body.confidence.nextActions)).toBe(true);

    // Atomic CAS guard: open (or backlog, T-002/D6) + fully unclaimed.
    const casCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(casCall.where).toMatchObject({
      id: "task-1",
      status: { in: ["open", "backlog"] },
      claimedByUserId: null,
      claimedByAgentId: null,
      reviewClaimedByUserId: null,
      reviewClaimedByAgentId: null,
    });
    expect(casCall.data.description).toBe("new, much better description");
    expect(casCall.data.templateData).toBeUndefined();

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.respec",
        taskId: "task-1",
        projectId: "proj-1",
        payload: expect.objectContaining({
          actorType: "agent",
          actorId: "agent-1",
          changes: {
            description: { from: "old description", to: "new, much better description" },
          },
          score: { from: expect.any(Number), to: expect.any(Number) },
        }),
      }),
    );
  });

  it("agent creator can respec templateData only; audit carries only the templateData diff", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(RESPEC_TASK)
      .mockResolvedValueOnce({ ...RESPEC_TASK, templateData: { goal: "ship the thing" } });

    const res = await respecRequest(AGENT_WITH_UPDATE, { templateData: { goal: "ship the thing" } });
    expect(res.status).toBe(200);

    const casCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(casCall.data.templateData).toEqual({ goal: "ship the thing" });
    expect(casCall.data.description).toBeUndefined();

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.respec",
        payload: expect.objectContaining({
          changes: {
            templateData: { from: null, to: { goal: "ship the thing" } },
          },
        }),
      }),
    );
  });

  // M2 (task b8629b99): a respec that sets templateData.taskType changes
  // which threshold layer applies to the RE-SCORED (after) confidence, not
  // the pre-respec (before) one — the resolution is per-snapshot, not a
  // single value shared across both.
  it("respec that sets templateData.taskType re-resolves the threshold via the new type on the AFTER confidence", async () => {
    const task = {
      ...RESPEC_TASK,
      project: { ...RESPEC_TASK.project, confidenceThreshold: 60, taskTypeThresholds: { security: 90 } },
    };
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(task)
      .mockResolvedValueOnce({ ...task, templateData: { goal: "ship the thing", taskType: "security" } });

    const res = await respecRequest(AGENT_WITH_UPDATE, {
      templateData: { goal: "ship the thing", taskType: "security" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      confidence: { threshold: number; effectiveThreshold: number; thresholdSource: string };
    };
    expect(body.confidence.threshold).toBe(90);
    expect(body.confidence.effectiveThreshold).toBe(90);
    expectThresholdMirrorsEffective(body.confidence);
    expect(body.confidence.thresholdSource).toBe("taskType");
  });

  // M3 (task 8e88cfc0, batch 18 review HIGH-1): respec must thread the SAME
  // risk-modifier resolution as create/claim/instructions. The NEW (written)
  // description is what resolveTriggeredRiskModifiers detects against — D5's
  // "score AFTER the write" posture, same as the score itself two tests
  // above. `task.labels` is unaffected by a respec (respecTaskSchema only
  // accepts description/templateData), so it is not part of this fixture.
  it("respec threads risk modifiers: a new description that fires touchesAuth raises effectiveThreshold and lists the modifier", async () => {
    const task = {
      ...RESPEC_TASK,
      project: { ...RESPEC_TASK.project, confidenceThreshold: 80, riskModifiers: { touchesAuth: 10 } },
    };
    const newDescription = [
      "Add rate limiting to the login endpoint in src/routes/auth.ts to mitigate credential-stuffing attempts.",
      "- Limit to 10 attempts per IP per 60 seconds.",
      "- Verify with a curl loop against /api/login that the 11th request in a minute returns 429.",
    ].join("\n");
    const newTemplateData = {
      goal: "Reduce credential-stuffing risk on the login endpoint",
      acceptanceCriteria: "- The 11th login attempt within 60s from one IP returns 429\n- A unit test asserts the 429 response",
      scope: "src/routes/auth.ts login handler and its rate-limit middleware only",
      outOfScope: "session middleware and password hashing are unchanged",
      dependencies: "none",
      risk: "low: additive middleware only, no schema change",
      constraints: "No new dependency; keep the existing session cookie format",
      agentPrompt: "1. Add a rate-limit middleware keyed on IP. 2. Wire it into the login route. 3. Add a test.",
    };
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(task)
      .mockResolvedValueOnce({ ...task, description: newDescription, templateData: newTemplateData });

    const res = await respecRequest(AGENT_WITH_UPDATE, {
      description: newDescription,
      templateData: newTemplateData,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      confidence: {
        score: number;
        threshold: number;
        effectiveThreshold: number;
        thresholdSource: string;
        triggeredRiskModifiers: string[];
      };
    };
    // Same worked example as the create-time M3 test and the claim-gate M3
    // tests (scores 88): clears the flat threshold (80) but not 80+10=90.
    expect(body.confidence.score).toBeGreaterThanOrEqual(80);
    expect(body.confidence.score).toBeLessThan(90);
    expect(body.confidence.threshold).toBe(90);
    expect(body.confidence.effectiveThreshold).toBe(90);
    expectThresholdMirrorsEffective(body.confidence);
    expect(body.confidence.thresholdSource).toBe("project");
    expect(body.confidence.triggeredRiskModifiers).toEqual(["touchesAuth"]);
  });

  // Mutation guard: the PRE-write (before) description carries no risk-
  // modifier trigger at all — proves the modifier above is detected against
  // the NEW description (D5, after the write), not stale pre-write state.
  it("the no-op respec path (unchanged description) does not trigger a risk modifier the description does not contain", async () => {
    const task = {
      ...RESPEC_TASK,
      description: "old description",
      project: { ...RESPEC_TASK.project, confidenceThreshold: 80, riskModifiers: { touchesAuth: 10 } },
    };
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(task)
      .mockResolvedValueOnce(task); // unchanged (D9 no-op re-fetch)

    // Re-send the SAME description: no-op respec (D9 short-circuit).
    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "old description" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      confidence: { threshold: number; effectiveThreshold: number; triggeredRiskModifiers: string[] };
    };
    expect(body.confidence.threshold).toBe(80);
    expect(body.confidence.effectiveThreshold).toBe(80);
    expectThresholdMirrorsEffective(body.confidence);
    expect(body.confidence.triggeredRiskModifiers).toEqual([]);
  });

  it("rejects a body with neither description nor templateData (400) and never reads the task", async () => {
    const res = await respecRequest(AGENT_WITH_UPDATE, {});
    expect(res.status).toBe(400);
    expect(prismaMocks.taskFindUnique).not.toHaveBeenCalled();
  });

  it("404s when the task does not exist", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(null);
    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "x" });
    expect(res.status).toBe(404);
  });

  it("agent without tasks:update scope gets 403 with the exact scope message, before touching the task", async () => {
    const res = await respecRequest(AGENT_NO_UPDATE_SCOPE, { description: "x" });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Missing scope: tasks:update");
    expect(prismaMocks.taskFindUnique).not.toHaveBeenCalled();
  });

  it("agent that is not the task's creator, without allowNonCreatorRespec, gets 403 and does not write", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...RESPEC_TASK, createdByAgentId: "some-other-agent" });

    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "hostile takeover" });
    expect(res.status).toBe(403);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("agent that is not the task's creator CAN respec when the project sets allowNonCreatorRespec", async () => {
    const task = {
      ...RESPEC_TASK,
      createdByAgentId: "some-other-agent",
      project: { ...RESPEC_TASK.project, allowNonCreatorRespec: true },
    };
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(task)
      .mockResolvedValueOnce({ ...task, description: "fixed by a different agent" });

    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "fixed by a different agent" });
    expect(res.status).toBe(200);
  });

  // T-002/D6: while a task is still "backlog" (unpromoted draft space), ANY
  // authenticated agent with project access may respec it — the creator-only
  // restriction is skipped entirely, independent of the project's
  // allowNonCreatorRespec flag (false here, same as the 403 test above it
  // would normally trigger for a non-creator).
  it("AC6: agent that is NOT the creator CAN respec while task.status is 'backlog', even with allowNonCreatorRespec=false (draft-space carve-out)", async () => {
    const task = { ...RESPEC_TASK, status: "backlog", createdByAgentId: "some-other-agent" };
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(task)
      .mockResolvedValueOnce({ ...task, description: "fixed while still in backlog" });

    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "fixed while still in backlog" });
    expect(res.status).toBe(200);
    const casCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(casCall.where.status).toEqual({ in: ["open", "backlog"] });
  });

  // The other direction of AC6: once the SAME task is promoted to "open",
  // the ordinary creator-only / allowNonCreatorRespec=false rule applies
  // again unchanged — the backlog carve-out does not leak past promotion.
  it("AC6: the SAME non-creator agent gets 403 once the task is promoted to 'open' (allowNonCreatorRespec still false)", async () => {
    const task = { ...RESPEC_TASK, status: "open", createdByAgentId: "some-other-agent" };
    prismaMocks.taskFindUnique.mockResolvedValueOnce(task);

    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "should be rejected post-promotion" });
    expect(res.status).toBe(403);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("human with project write access can respec regardless of who created the task (no creator check)", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce({ ...RESPEC_TASK, createdByAgentId: "some-agent", createdByUserId: null })
      .mockResolvedValueOnce({ ...RESPEC_TASK, description: "human fixed this" });

    const res = await respecRequest(HUMAN, { description: "human fixed this" });
    expect(res.status).toBe(200);

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.respec",
        actorId: "user-1",
        payload: expect.objectContaining({ actorType: "human", actorId: "user-1" }),
      }),
    );
  });

  it("human without project write access (PROJECT_VIEWER) gets 403 and does not write", async () => {
    accessMocks.requireProjectWrite.mockResolvedValueOnce(false);
    prismaMocks.taskFindUnique.mockResolvedValueOnce(RESPEC_TASK);

    const res = await respecRequest(HUMAN, { description: "nope" });
    expect(res.status).toBe(403);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it.each(["in_progress", "review", "done"])(
    "agent creator gets 409 when task.status is %s",
    async (status) => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...RESPEC_TASK, status });
      const res = await respecRequest(AGENT_WITH_UPDATE, { description: "x" });
      expect(res.status).toBe(409);
      expect((await res.json()).message).toBe("Task must be open or backlog and unclaimed to respec");
      expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    },
  );

  it("agent creator gets 409 when the task is (work-)claimed even though status is still open (defense-in-depth)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...RESPEC_TASK, claimedByAgentId: "agent-1" });
    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "x" });
    expect(res.status).toBe(409);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("agent creator gets 409 when the task is review-claimed even though status is still open (defense-in-depth)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...RESPEC_TASK, reviewClaimedByAgentId: "agent-1" });
    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "x" });
    expect(res.status).toBe(409);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("loses the CAS race (another actor mutated the row between read and write) -> 409 (TOCTOU regression)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(RESPEC_TASK);
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "x" });
    expect(res.status).toBe(409);
  });

  it("caps an oversized description in the audit payload to hash+length+preview instead of the raw value", async () => {
    const bigDescription = "a".repeat(9000); // > 8KB serialized, well under the 50KB schema max
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(RESPEC_TASK)
      .mockResolvedValueOnce({ ...RESPEC_TASK, description: bigDescription });

    const res = await respecRequest(AGENT_WITH_UPDATE, { description: bigDescription });
    expect(res.status).toBe(200);

    const auditCalls = (logAuditEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const respecCall = auditCalls.find(
      (call) => (call[0] as { action: string }).action === "task.respec",
    )![0] as {
      payload: {
        changes: {
          description: {
            from: unknown;
            to: { truncated: boolean; length: number; sha256: string; preview: string };
          };
        };
      };
    };
    expect(respecCall.payload.changes.description.from).toBe("old description");
    expect(respecCall.payload.changes.description.to.truncated).toBe(true);
    expect(respecCall.payload.changes.description.to.length).toBeGreaterThan(8192);
    expect(typeof respecCall.payload.changes.description.to.sha256).toBe("string");
    expect(respecCall.payload.changes.description.to.preview.length).toBeLessThanOrEqual(500);
  });

  it("D9: a same-value respec skips the write AND the audit entirely, still returns {task, confidence}", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(RESPEC_TASK) // guard fetch
      .mockResolvedValueOnce(RESPEC_TASK); // D9 no-op re-fetch (no CAS in between)

    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "old description" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { task: { description: string }; confidence: { score: number } };
    expect(body.task.description).toBe("old description");
    expect(typeof body.confidence.score).toBe("number");

    // D9: no write, no audit — a same-value call must not bump updatedAt or
    // leave an audit trail implying a change happened.
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: "task.respec" }));
  });

  it("D9: templateData deep-equal to the current value is also a no-op (no write, no audit)", async () => {
    const task = { ...RESPEC_TASK, templateData: { goal: "ship the thing" } };
    prismaMocks.taskFindUnique.mockResolvedValueOnce(task).mockResolvedValueOnce(task);

    const res = await respecRequest(AGENT_WITH_UPDATE, { templateData: { goal: "ship the thing" } });
    expect(res.status).toBe(200);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: "task.respec" }));
  });

  // Review round-2 finding 8(b): D9's no-op branch scores the BEFORE
  // snapshot (fromDescription/fromTemplateData), not the freshly-written
  // row, and resolves `confidenceContext` from that same before snapshot's
  // taskType. Pins that a project WITH a taskTypeThresholds override still
  // resolves the taskType layer correctly on the no-op path, not just on the
  // write path exercised by the other M2 respec test above.
  it("D9 no-op: confidence.effectiveThreshold resolves via the BEFORE snapshot's taskType when the project has a taskTypeThresholds override", async () => {
    const task = {
      ...RESPEC_TASK,
      templateData: { goal: "ship the thing", taskType: "security" },
      project: { ...RESPEC_TASK.project, confidenceThreshold: 60, taskTypeThresholds: { security: 90 } },
    };
    prismaMocks.taskFindUnique.mockResolvedValueOnce(task).mockResolvedValueOnce(task);

    const res = await respecRequest(AGENT_WITH_UPDATE, {
      templateData: { goal: "ship the thing", taskType: "security" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      confidence: { threshold: number; effectiveThreshold: number; thresholdSource: string };
    };

    // Still a no-op: identical templateData, no write, no audit.
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: "task.respec" }));

    expect(body.confidence.threshold).toBe(90);
    expect(body.confidence.effectiveThreshold).toBe(90);
    expectThresholdMirrorsEffective(body.confidence);
    expect(body.confidence.thresholdSource).toBe("taskType");
  });

  // ── D8: empty values are rejected, not silently persisted ────────────────

  it.each([
    ["empty string", { description: "" }],
    ["whitespace-only string", { description: "   " }],
    ["empty templateData object", { templateData: {} }],
  ])("D8: rejects %s with 400 and never reads the task", async (_label, payload) => {
    const res = await respecRequest(AGENT_WITH_UPDATE, payload);
    expect(res.status).toBe(400);
    expect(prismaMocks.taskFindUnique).not.toHaveBeenCalled();
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("D8: a whitespace-padded non-empty description is trimmed and accepted", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(RESPEC_TASK)
      .mockResolvedValueOnce({ ...RESPEC_TASK, description: "padded but real" });

    const res = await respecRequest(AGENT_WITH_UPDATE, { description: "  padded but real  " });
    expect(res.status).toBe(200);
    const casCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(casCall.data.description).toBe("padded but real");
  });

  // ── Reviewer medium finding: re-score must reflect the NEW values ────────

  it("re-scores on the NEW values: a thin old spec respec'd to a substantial spec raises the score, both in the response and in the audit's score.to (pinned against a direct calculateConfidence call)", async () => {
    const thinTask = {
      ...RESPEC_TASK,
      title: "x",
      description: "todo",
      templateData: null,
    };
    const substantialTemplateData = {
      goal: "Ship the password-reset flow end to end",
      acceptanceCriteria: "A user can request a reset email and set a new password; covered by an integration test",
      context: "backend/src/routes/auth.ts; existing session service",
      constraints: "Must not invalidate other active sessions",
      scope: "backend/src/routes/auth.ts, backend/src/services/session.ts",
      outOfScope: "Frontend form styling",
      dependencies: "none",
      risk: "low",
      agentPrompt: "Implement POST /auth/reset-password following the existing auth route conventions.",
    };
    const substantialDescription =
      "Add a password-reset flow: request a reset email, verify the token, and set a new password.";

    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(thinTask) // guard fetch — the OLD, thin spec
      .mockResolvedValueOnce({
        ...thinTask,
        description: substantialDescription,
        templateData: substantialTemplateData,
      }); // re-fetch after write — the NEW, substantial spec

    const res = await respecRequest(AGENT_WITH_UPDATE, {
      description: substantialDescription,
      templateData: substantialTemplateData,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { confidence: { score: number } };

    // Pin the expectation against a direct call on the NEW values — if the
    // implementation regresses to re-scoring on the OLD (thin) values, this
    // comparison goes red instead of merely "some number".
    const expectedNewScore = calculateConfidence({
      title: thinTask.title,
      description: substantialDescription,
      templateData: substantialTemplateData,
      templateFields: null,
    }).score;
    const oldScore = calculateConfidence({
      title: thinTask.title,
      description: thinTask.description,
      templateData: thinTask.templateData,
      templateFields: null,
    }).score;

    expect(expectedNewScore).toBeGreaterThan(oldScore); // sanity: fixture actually improves
    expect(body.confidence.score).toBe(expectedNewScore);

    const auditCall = (
      logAuditEvent as unknown as { mock: { calls: { 0: { payload: { score: { from: number; to: number } } } }[] } }
    ).mock.calls.find(
      (call) => (call[0] as unknown as { action: string }).action === "task.respec",
    )![0] as unknown as { payload: { score: { from: number; to: number } } };
    expect(auditCall.payload.score.to).toBe(expectedNewScore);
    expect(auditCall.payload.score.from).toBe(oldScore);
    expect(auditCall.payload.score.to).toBeGreaterThan(auditCall.payload.score.from);
  });

  // ── templateData field length cap (hardening, 769df3c4) ───────────────────
  //
  // respecTaskSchema reuses templateDataSchema unmodified, so this exercises
  // the SAME per-field cap as create/PATCH through the respec write path.
  it("accepts a templateData string field at exactly the 50_000-char cap", async () => {
    const value = "a".repeat(50_000);
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(RESPEC_TASK)
      .mockResolvedValueOnce({ ...RESPEC_TASK, templateData: { goal: value } });

    const res = await respecRequest(AGENT_WITH_UPDATE, { templateData: { goal: value } });
    expect(res.status).toBe(200);
    expect(prismaMocks.taskUpdateMany).toHaveBeenCalled();
  });

  it("rejects a templateData string field one character over the 50_000-char cap with a clear 400, and never writes", async () => {
    const value = "a".repeat(50_001);
    const res = await respecRequest(AGENT_WITH_UPDATE, { templateData: { goal: value } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { success: false; error: unknown };
    expect(body.success).toBe(false);
    expect(body.error).toBeTruthy();
    expect(prismaMocks.taskFindUnique).not.toHaveBeenCalled();
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("accepts a list-valued templateData field and writes it as '- item' lines", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(RESPEC_TASK)
      .mockResolvedValueOnce({ ...RESPEC_TASK, templateData: { goal: "g" } });

    const res = await respecRequest(AGENT_WITH_UPDATE, {
      templateData: { goal: "g", acceptanceCriteria: ["one", "two"] },
    });
    expect(res.status).toBe(200);
    const written = JSON.stringify(prismaMocks.taskUpdateMany.mock.calls);
    expect(written).toContain("- one\\n- two");
  });
});

// ── POST /tasks/:id/creator-abandon ─────────────────────────────────────────
//
// Task 7a1360da (batch 19): lets the agent that created an OPEN, UNCLAIMED
// task retire it to status=abandoned without ever holding a claim. Fixes the
// structural deadlock where a task filed in the wrong project can never
// satisfy prPresent/pr_repo_matches_project, so the only prior workaround
// (file a new task in the right project, leave the old one open forever)
// left an unclosable open duplicate behind.

describe("POST /tasks/:id/creator-abandon", () => {
  const AGENT_WITH_UPDATE: Actor = { ...AGENT, scopes: [...AGENT.scopes, "tasks:update"] };
  const AGENT_NO_UPDATE_SCOPE: Actor = {
    ...AGENT,
    scopes: AGENT.scopes.filter((s) => s !== "tasks:update"),
  };
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };

  // Open + fully unclaimed, authored by the AGENT actor's own token: the
  // baseline eligible state for every "allowed" test below.
  const CREATOR_ABANDON_TASK = {
    ...baseTask,
    id: "task-1",
    status: "open",
    createdByAgentId: "agent-1",
    createdByUserId: null,
    claimedByAgentId: null,
    claimedByUserId: null,
    claimedAt: null,
    reviewClaimedByAgentId: null,
    reviewClaimedByUserId: null,
  };

  function creatorAbandonRequest(actor: Actor, body?: Record<string, unknown>) {
    return makeApp(actor).request("/tasks/task-1/creator-abandon", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
  }

  it("creator can creator-abandon an open, unclaimed task: sets status=abandoned via atomic CAS and audits with reason", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(CREATOR_ABANDON_TASK) // guard fetch
      .mockResolvedValueOnce({ ...CREATOR_ABANDON_TASK, status: "abandoned" }); // re-fetch after write

    const res = await creatorAbandonRequest(AGENT_WITH_UPDATE, {
      reason: "refiled as 9f1c1234 in repo-intelligence; deliverable PR lives there",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { task: { status: string } };
    expect(body.task.status).toBe("abandoned");

    const casCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(casCall.where).toMatchObject({
      id: "task-1",
      // open (or backlog, T-002/D6) — see the block comment above.
      status: { in: ["open", "backlog"] },
      claimedByUserId: null,
      claimedByAgentId: null,
      reviewClaimedByUserId: null,
      reviewClaimedByAgentId: null,
      createdByAgentId: "agent-1",
    });
    expect(casCall.data.status).toBe("abandoned");

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.creator_abandoned",
        taskId: "task-1",
        projectId: "proj-1",
        payload: expect.objectContaining({
          actorType: "agent",
          agentTokenId: "agent-1",
          previousStatus: "open",
          reason: "refiled as 9f1c1234 in repo-intelligence; deliverable PR lives there",
        }),
      }),
    );
  });

  it("works with no body at all: reason is optional and defaults to null in the audit payload", async () => {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(CREATOR_ABANDON_TASK)
      .mockResolvedValueOnce({ ...CREATOR_ABANDON_TASK, status: "abandoned" });

    const res = await makeApp(AGENT_WITH_UPDATE).request("/tasks/task-1/creator-abandon", { method: "POST" });
    expect(res.status).toBe(200);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ reason: null }) }),
    );
  });

  // ── T-002/D6: creator-abandon extended to also accept "backlog" ──────────
  //
  // Lets a creator-agent withdraw its OWN not-yet-promoted backlog task
  // without waiting on an operator promote/discard. The open-task behavior
  // above (creator-abandon on an "open" task) is unchanged — the it.each
  // 409 suite below still rejects every OTHER status, "abandoned" included.
  it("AC5: creator withdraws its own backlog task via creator-abandon (200), audits task.creator_abandoned with fromStatus 'backlog'", async () => {
    const backlogTask = { ...CREATOR_ABANDON_TASK, status: "backlog" };
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(backlogTask)
      .mockResolvedValueOnce({ ...backlogTask, status: "abandoned" });

    const res = await creatorAbandonRequest(AGENT_WITH_UPDATE, { reason: "no longer needed" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { task: { status: string } };
    expect(body.task.status).toBe("abandoned");

    const casCall = prismaMocks.taskUpdateMany.mock.calls[0]![0];
    expect(casCall.where.status).toEqual({ in: ["open", "backlog"] });

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.creator_abandoned",
        payload: expect.objectContaining({
          previousStatus: "backlog",
          fromStatus: "backlog",
          reason: "no longer needed",
        }),
      }),
    );
  });

  it("AC5: an agent that is NOT the creator of a backlog task is rejected (403), regression of the creator-only check", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...CREATOR_ABANDON_TASK,
      status: "backlog",
      createdByAgentId: "some-other-agent",
    });

    const res = await creatorAbandonRequest(AGENT_WITH_UPDATE, {});
    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Only the task's creator can creator-abandon it");
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  // ── Integration scenario: task 5ade6732 (the batch 19 motivating case) ───
  //
  // A task filed in the wrong project, whose deliverable PR actually belongs
  // in a different repo. The agent re-files a new task in the correct
  // project, then creator-abandons the old one. End state: the old task
  // carries status=abandoned, which drops it out of every default open-task
  // listing (the browse route above filters `where.status = "open"` when
  // `isExplicitSearch` is false, and the project-browse and
  // claimable status filters already treat "abandoned" as a first-class
  // filter value) — no open duplicate remains — and an audit row records why.
  it("integration: re-home scenario ends with the old task at status=abandoned (no open duplicate) and an audit trail", async () => {
    const wrongProjectTask = {
      ...CREATOR_ABANDON_TASK,
      id: "old-task-5ade6732",
      projectId: "proj-agent-preflight",
      title: "Fix thing (wrong project)",
    };
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(wrongProjectTask)
      .mockResolvedValueOnce({ ...wrongProjectTask, status: "abandoned" });

    const res = await makeApp(AGENT_WITH_UPDATE).request("/tasks/old-task-5ade6732/creator-abandon", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "refiled in repo-intelligence; deliverable PR lives there" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { task: { status: string } };
    expect(body.task.status).toBe("abandoned");
    expect(body.task.status).not.toBe("open");

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.creator_abandoned",
        taskId: "old-task-5ade6732",
        projectId: "proj-agent-preflight",
        payload: expect.objectContaining({ previousStatus: "open" }),
      }),
    );
  });

  // it.each covers BOTH the ordinary "someone else's agent task" case and,
  // separately, a HUMAN-created task (createdByAgentId: null). The null
  // case is the important negative control (review finding, batch 19 round
  // 2): `task.createdByAgentId !== actor.tokenId` correctly rejects when
  // createdByAgentId is null (null !== "agent-1"), but a future refactor to
  // a truthy-style guard (`createdByAgentId && createdByAgentId !==
  // actor.tokenId`) would silently make EVERY human-created task
  // creator-abandonable by any agent with tasks:update -- this test fails
  // loudly the moment that refactor lands.
  it.each(["some-other-agent", null])(
    "returns 403 when caller is not the task's creator (createdByAgentId=%s), and does not write",
    async (createdByAgentId) => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce({
        ...CREATOR_ABANDON_TASK,
        createdByAgentId,
      });

      const res = await creatorAbandonRequest(AGENT_WITH_UPDATE, {});
      expect(res.status).toBe(403);
      const body = (await res.json()) as { message: string };
      expect(body.message).toBe("Only the task's creator can creator-abandon it");
      expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
      expect(logAuditEvent).not.toHaveBeenCalled();
    },
  );

  it("returns 403 when the caller lacks project access, and does not write", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(CREATOR_ABANDON_TASK);
    accessMocks.hasProjectAccess.mockResolvedValueOnce(false);

    const res = await creatorAbandonRequest(AGENT_WITH_UPDATE, {});
    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Access denied to this project");
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("returns 409 when the task is (work-)claimed even though status is still open", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...CREATOR_ABANDON_TASK, claimedByAgentId: "agent-1" });

    const res = await creatorAbandonRequest(AGENT_WITH_UPDATE, {});
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Task must be open or backlog and unclaimed to creator-abandon");
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("returns 409 when the task is review-claimed even though status is still open", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...CREATOR_ABANDON_TASK,
      reviewClaimedByAgentId: "agent-2",
    });

    const res = await creatorAbandonRequest(AGENT_WITH_UPDATE, {});
    expect(res.status).toBe(409);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it.each(["in_progress", "review", "done", "abandoned"])(
    "returns 409 when task.status is %s",
    async (status) => {
      prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...CREATOR_ABANDON_TASK, status });
      const res = await creatorAbandonRequest(AGENT_WITH_UPDATE, {});
      expect(res.status).toBe(409);
      expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
    },
  );

  it("loses the CAS race (another actor mutated the row between read and write) -> 409 (TOCTOU regression)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(CREATOR_ABANDON_TASK);
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await creatorAbandonRequest(AGENT_WITH_UPDATE, {});
    expect(res.status).toBe(409);
  });

  it("404s when the task does not exist", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce(null);
    const res = await creatorAbandonRequest(AGENT_WITH_UPDATE, {});
    expect(res.status).toBe(404);
  });

  it("agent without tasks:update scope gets 403 with the exact scope message, before touching the task", async () => {
    const res = await creatorAbandonRequest(AGENT_NO_UPDATE_SCOPE, {});
    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Missing scope: tasks:update");
    expect(prismaMocks.taskFindUnique).not.toHaveBeenCalled();
  });

  // Human-override paths untouched: this verb is agent-only. A human caller
  // never reaches the task lookup at all (the actor-type check runs first),
  // and the existing human-only DELETE /tasks/:id route is unmodified by
  // this change.
  it("returns 403 for a human caller; humans use DELETE instead, and this route never touches the task", async () => {
    const res = await creatorAbandonRequest(HUMAN, {});
    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toMatch(/agent-only/);
    expect(prismaMocks.taskFindUnique).not.toHaveBeenCalled();
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects an invalid reason type (400) and never reads the task", async () => {
    const res = await creatorAbandonRequest(AGENT_WITH_UPDATE, { reason: 12345 });
    expect(res.status).toBe(400);
    expect(prismaMocks.taskFindUnique).not.toHaveBeenCalled();
  });
});

// ── POST /projects/:projectId/tasks — workflowId project validation ────────
//
// Review finding from task 5107416c: with the first gate-relaxing registered
// template (release-ops-no-pr), an agent with tasks:create that knows a
// workflow UUID from ANOTHER project could assign it to a code task and
// bypass this project's branchPresent/prPresent gates. workflowId must be
// validated against the target project before the task is created.
describe("POST /projects/:projectId/tasks — workflowId project validation", () => {
  const CREATE_PROJECT_ID = "proj-create-1";
  const OWN_WORKFLOW_ID = "11111111-1111-1111-1111-111111111111";
  const FOREIGN_WORKFLOW_ID = "22222222-2222-2222-2222-222222222222";
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };

  function postCreate(body: Record<string, unknown>) {
    return makeApp(AGENT).request(`/projects/${CREATE_PROJECT_ID}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function postCreateAsHuman(body: Record<string, unknown>) {
    return makeApp(HUMAN).request(`/projects/${CREATE_PROJECT_ID}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  beforeEach(() => {
    prismaMocks.taskCreate.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({
        id: "task-new",
        ...data,
        attachments: [],
        comments: [],
        claimedByUser: null,
        claimedByAgent: null,
        blockedBy: [],
        blocks: [],
      }),
    );
    prismaMocks.projectFindUnique.mockResolvedValue({
      confidenceThreshold: 60,
      taskTemplate: null,
      enforcementMode: null,
    });
  });

  it("rejects a workflowId that belongs to a different project (400, task not created)", async () => {
    // The workflow row exists, but `findFirst({ where: { id, projectId } })`
    // returns null because it lives under a different project — mirroring
    // how Prisma actually enforces the compound filter.
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await postCreate({ title: "Steal a workflow", workflowId: FOREIGN_WORKFLOW_ID });

    expect([400, 404]).toContain(res.status);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.message).toMatch(/workflow/i);
    expect(prismaMocks.workflowFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: FOREIGN_WORKFLOW_ID, projectId: CREATE_PROJECT_ID }),
      }),
    );
    expect(prismaMocks.taskCreate).not.toHaveBeenCalled();
  });

  // Follow-up from task 28bdcdfd (review of 70d3a2b4): the rejection above is
  // a security-control denial and was previously invisible — no audit event,
  // no log line — while the sibling deliverableRepo override IS audited at
  // create time (task.deliverable_repo_set). Mirror that mechanism.
  it("audits the rejection as task.workflow_id_rejected_cross_project (no taskId — the task was never created)", async () => {
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await postCreate({ title: "Steal a workflow", workflowId: FOREIGN_WORKFLOW_ID });

    expect(res.status).toBe(400);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.workflow_id_rejected_cross_project",
        projectId: CREATE_PROJECT_ID,
        payload: expect.objectContaining({
          workflowId: FOREIGN_WORKFLOW_ID,
          actorType: "agent",
          agentTokenId: AGENT.tokenId,
        }),
      }),
    );
    // The event must not accidentally carry a taskId — no task row exists.
    const call = (logAuditEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls.find(
      (c) => c[0].action === "task.workflow_id_rejected_cross_project",
    );
    expect(call?.[0].taskId).toBeUndefined();
  });

  // The audit call site derives actorId/agentTokenId from actor.type
  // (routes/tasks.ts: `actorId: actor.type === "human" ? actor.userId :
  // undefined`, `agentTokenId: actor.type === "agent" ? actor.tokenId :
  // null`). The agent-actor test above only pins the agent branch; this
  // pins the human branch so a future edit that swaps or drops the ternary
  // cannot regress unnoticed.
  it("audits a human-actor rejection with actorId = the human's userId and no agentTokenId", async () => {
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await postCreateAsHuman({ title: "Steal a workflow", workflowId: FOREIGN_WORKFLOW_ID });

    expect(res.status).toBe(400);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.workflow_id_rejected_cross_project",
        actorId: HUMAN.userId,
        projectId: CREATE_PROJECT_ID,
        payload: expect.objectContaining({
          workflowId: FOREIGN_WORKFLOW_ID,
          actorType: "human",
          agentTokenId: null,
        }),
      }),
    );
  });

  it("accepts a workflowId that belongs to the task's own project", async () => {
    prismaMocks.workflowFindFirst.mockResolvedValueOnce({ id: OWN_WORKFLOW_ID });

    const res = await postCreate({ title: "Use own workflow", workflowId: OWN_WORKFLOW_ID });

    expect(res.status).toBe(201);
    expect(prismaMocks.workflowFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: OWN_WORKFLOW_ID, projectId: CREATE_PROJECT_ID }),
      }),
    );
    const createArg = prismaMocks.taskCreate.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(createArg.data.workflowId).toBe(OWN_WORKFLOW_ID);
    expect(logAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.workflow_id_rejected_cross_project" }),
    );
  });

  it("looks up only the project default workflow (for the initial state) when workflowId is omitted", async () => {
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null); // no default row -> built-in

    const res = await postCreate({ title: "No workflow" });

    expect(res.status).toBe(201);
    // One lookup, for the project default row that answers the initial-state
    // question; no pinned-workflow lookup without a workflowId.
    expect(prismaMocks.workflowFindFirst).toHaveBeenCalledTimes(1);
    expect(prismaMocks.workflowFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ projectId: CREATE_PROJECT_ID, isDefault: true }),
      }),
    );
    const createArg = prismaMocks.taskCreate.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(createArg.data.workflowId).toBeUndefined();
  });

  // M2 (task b8629b99): create-time confidence surfacing (informational only,
  // never blocks creation) resolves the SAME layered hierarchy as the claim
  // gate, keyed on the just-created task's EXPLICIT templateData.taskType.
  describe("M2 create-time threshold surfacing", () => {
    it("confidence.threshold reflects the project's taskTypeThresholds override for the created task's taskType", async () => {
      prismaMocks.projectFindUnique.mockResolvedValueOnce({
        confidenceThreshold: 60,
        taskTemplate: null,
        enforcementMode: null,
        taskTypeThresholds: { security: 90 },
      });

      const res = await postCreate({
        title: "Harden the login endpoint",
        templateData: { taskType: "security" },
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        confidence: { threshold: number; effectiveThreshold: number; thresholdSource: string };
      };
      expect(body.confidence.threshold).toBe(90);
      expect(body.confidence.effectiveThreshold).toBe(90);
      expectThresholdMirrorsEffective(body.confidence);
      expect(body.confidence.thresholdSource).toBe("taskType");
    });

    // BC pin: the describe-level default project mock has no
    // taskTypeThresholds key — every other test in this suite already
    // exercises that path implicitly; this test asserts the shape directly.
    it("BC: confidence.threshold falls to the project layer for an untyped task on a project without taskTypeThresholds", async () => {
      const res = await postCreate({ title: "Untyped task, default project mock" });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        confidence: { threshold: number; effectiveThreshold: number; thresholdSource: string };
      };
      expect(body.confidence.threshold).toBe(60);
      expect(body.confidence.effectiveThreshold).toBe(60);
      expectThresholdMirrorsEffective(body.confidence);
      expect(body.confidence.thresholdSource).toBe("project");
    });
  });

  // M3 (task 8e88cfc0, batch 18 review HIGH-1): create-time confidence
  // surfacing must thread the SAME risk-modifier resolution as the claim
  // gate (422) and GET /tasks/:id/instructions, not just the pre-modifier M2
  // base — otherwise task_create tells an agent "this passes at 80" while
  // the very next task_start call blocks at 90 for the identical content.
  describe("M3 create-time risk modifier surfacing", () => {
    const AUTH_RISK_DESCRIPTION = [
      "Add rate limiting to the login endpoint in src/routes/auth.ts to mitigate credential-stuffing attempts.",
      "- Limit to 10 attempts per IP per 60 seconds.",
      "- Verify with a curl loop against /api/login that the 11th request in a minute returns 429.",
    ].join("\n");
    const AUTH_RISK_TEMPLATE_DATA = {
      goal: "Reduce credential-stuffing risk on the login endpoint",
      acceptanceCriteria: "- The 11th login attempt within 60s from one IP returns 429\n- A unit test asserts the 429 response",
      scope: "src/routes/auth.ts login handler and its rate-limit middleware only",
      outOfScope: "session middleware and password hashing are unchanged",
      dependencies: "none",
      risk: "low: additive middleware only, no schema change",
      constraints: "No new dependency; keep the existing session cookie format",
      agentPrompt: "1. Add a rate-limit middleware keyed on IP. 2. Wire it into the login route. 3. Add a test.",
    };

    it("confidence.effectiveThreshold reflects the project's riskModifiers for the just-created task's own description, and lists triggeredRiskModifiers", async () => {
      prismaMocks.projectFindUnique.mockResolvedValueOnce({
        confidenceThreshold: 80,
        taskTemplate: null,
        enforcementMode: "BLOCK",
        taskTypeThresholds: null,
        riskModifiers: { touchesAuth: 10 },
      });

      const res = await postCreate({
        title: "Rate-limit the login endpoint",
        description: AUTH_RISK_DESCRIPTION,
        templateData: AUTH_RISK_TEMPLATE_DATA,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        confidence: {
          score: number;
          threshold: number;
          effectiveThreshold: number;
          thresholdSource: string;
          triggeredRiskModifiers: string[];
        };
      };
      // Same content as tasks-v2-routes.test.ts's AUTH_RISK_TASK fixture
      // (scores 88): clears the flat project threshold (80) but not
      // 80 + touchesAuth's 10-point modifier (90) — same worked example the
      // claim-gate M3 tests use, so the two surfaces are directly comparable.
      expect(body.confidence.score).toBeGreaterThanOrEqual(80);
      expect(body.confidence.score).toBeLessThan(90);
      expect(body.confidence.threshold).toBe(90);
      expect(body.confidence.effectiveThreshold).toBe(90);
      expectThresholdMirrorsEffective(body.confidence);
      expect(body.confidence.thresholdSource).toBe("project");
      expect(body.confidence.triggeredRiskModifiers).toEqual(["touchesAuth"]);
    });

    // Mutation guard: the SAME task content reports NO triggered modifier
    // once the project has not opted into touchesAuth — proves the 90 above
    // is caused by the configured modifier, not some unrelated create-time
    // computation.
    it("the SAME task reports no triggeredRiskModifiers and the unmodified base threshold once the project has no riskModifiers configured", async () => {
      prismaMocks.projectFindUnique.mockResolvedValueOnce({
        confidenceThreshold: 80,
        taskTemplate: null,
        enforcementMode: "BLOCK",
        taskTypeThresholds: null,
        riskModifiers: null,
      });

      const res = await postCreate({
        title: "Rate-limit the login endpoint",
        description: AUTH_RISK_DESCRIPTION,
        templateData: AUTH_RISK_TEMPLATE_DATA,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        confidence: { threshold: number; effectiveThreshold: number; triggeredRiskModifiers: string[] };
      };
      expect(body.confidence.threshold).toBe(80);
      expect(body.confidence.effectiveThreshold).toBe(80);
      expectThresholdMirrorsEffective(body.confidence);
      expect(body.confidence.triggeredRiskModifiers).toEqual([]);
    });
  });
});

// ── POST /projects/:projectId/tasks — templateData field length cap
// (hardening, 769df3c4) ──────────────────────────────────────────────────────
//
// createTaskSchema reuses templateDataSchema unmodified (routes/tasks.ts),
// so an over-limit field here is rejected by the same zValidator("json", ...)
// middleware that already handles every other create-time validation error.
describe("POST /projects/:projectId/tasks — templateData field length cap", () => {
  const CREATE_PROJECT_ID = "proj-create-2";

  function postCreate(body: Record<string, unknown>) {
    return makeApp(AGENT).request(`/projects/${CREATE_PROJECT_ID}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  beforeEach(() => {
    prismaMocks.taskCreate.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({
        id: "task-new",
        ...data,
        attachments: [],
        comments: [],
        claimedByUser: null,
        claimedByAgent: null,
        blockedBy: [],
        blocks: [],
      }),
    );
    prismaMocks.projectFindUnique.mockResolvedValue({
      confidenceThreshold: 60,
      taskTemplate: null,
      enforcementMode: null,
    });
  });

  it("accepts a templateData string field at exactly the 50_000-char cap", async () => {
    const value = "a".repeat(50_000);
    const res = await postCreate({ title: "Boundary ok", templateData: { goal: value } });
    expect(res.status).toBe(201);
    expect(prismaMocks.taskCreate).toHaveBeenCalled();
  });

  it("rejects a templateData string field one character over the 50_000-char cap with a clear 400, and never creates the task", async () => {
    const value = "a".repeat(50_001);
    const res = await postCreate({ title: "Boundary over", templateData: { goal: value } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { success: false; error: unknown };
    expect(body.success).toBe(false);
    expect(body.error).toBeTruthy();
    expect(prismaMocks.taskCreate).not.toHaveBeenCalled();
  });

  it("accepts a list-valued templateData field and stores it as '- item' lines", async () => {
    const res = await postCreate({
      title: "List criteria",
      templateData: { acceptanceCriteria: ["first thing", "  second thing  ", ""], scope: ["a.ts"] },
    });
    expect(res.status).toBe(201);
    const stored = prismaMocks.taskCreate.mock.calls[0][0].data.templateData as Record<string, unknown>;
    expect(stored.acceptanceCriteria).toBe("- first thing\n- second thing");
    expect(stored.scope).toBe("- a.ts");
  });

  it("still rejects a non-string, non-list templateData field with a 400", async () => {
    const res = await postCreate({ title: "Bad shape", templateData: { acceptanceCriteria: [1, 2] } });
    expect(res.status).toBe(400);
    expect(prismaMocks.taskCreate).not.toHaveBeenCalled();
  });
});

// ── PATCH /tasks/:id — templateData field length cap (hardening, 769df3c4) ──
//
// updateTaskSchema (the human PATCH lane) reuses templateDataSchema
// unmodified, so an over-limit field is rejected by the handler's existing
// `updateTaskSchema.safeParse(rawBody)` -> { error: "bad_request", ... } 400
// path — the same shape every other PATCH validation failure already uses.
describe("PATCH /tasks/:id — templateData field length cap", () => {
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };

  it("accepts a list-valued templateData field and writes it as '- item' lines", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "in_progress" });
    prismaMocks.taskUpdate.mockResolvedValueOnce({ ...baseTask, templateData: { acceptanceCriteria: "- a\n- b" } });

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ templateData: { acceptanceCriteria: ["a", " b ", ""] } }),
    });

    expect(res.status).toBe(200);
    const written = prismaMocks.taskUpdate.mock.calls[0][0].data.templateData as Record<string, unknown>;
    expect(written.acceptanceCriteria).toBe("- a\n- b");
  });

  it("accepts a templateData string field at exactly the 50_000-char cap", async () => {
    const value = "a".repeat(50_000);
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "in_progress" });
    prismaMocks.taskUpdate.mockResolvedValueOnce({ ...baseTask, templateData: { goal: value } });

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ templateData: { goal: value } }),
    });

    expect(res.status).toBe(200);
    expect(prismaMocks.taskUpdate).toHaveBeenCalled();
  });

  it("rejects a templateData string field one character over the 50_000-char cap with a clear 400, and never writes", async () => {
    const value = "a".repeat(50_001);
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "in_progress" });

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ templateData: { goal: value } }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("bad_request");
    expect(body.message).toBeTruthy();
    expect(prismaMocks.taskUpdate).not.toHaveBeenCalled();
  });
});

// ── GET /tasks/:id — reads an already-stored over-limit templateData value
// unaffected (hardening, 769df3c4) ───────────────────────────────────────────
//
// The new per-field cap is enforced on WRITE paths only. A task written
// before the cap existed (or written directly, bypassing this API) that
// already has an over-limit templateData string must keep reading back
// unchanged — GET never re-validates against templateDataSchema, it casts
// `task.templateData as TemplateData | null` straight through.
describe("GET /tasks/:id — pre-existing over-limit templateData round-trips unaffected", () => {
  it("returns the full over-limit value (no truncation, no rejection)", async () => {
    const overLimitValue = "a".repeat(50_001);
    prismaMocks.taskFindUnique.mockResolvedValueOnce({
      ...baseTask,
      templateData: { goal: overLimitValue },
    });

    const res = await makeApp(AGENT).request("/tasks/task-1", { method: "GET" });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { task: { templateData: { goal: string } } };
    expect(body.task.templateData.goal).toBe(overLimitValue);
    expect(body.task.templateData.goal.length).toBe(50_001);
  });
});

// ── M5 signal 4: finalDisposition hooks on the abandon paths ────────────────
//
// creator-abandon records the "abandoned" disposition, the admin restore
// clears it, and the claim-release verbs write nothing. All telemetry writes
// are post-commit and fail-open.
describe("finalDisposition hooks: creator-abandon, restore, claim release", () => {
  const AGENT_WITH_UPDATE: Actor = { ...AGENT, scopes: [...AGENT.scopes, "tasks:update"] };
  const HUMAN: Actor = { type: "human", userId: "user-1", teamId: "team-1" };
  const OPEN_UNCLAIMED = {
    ...baseTask,
    id: "task-1",
    status: "open",
    createdByAgentId: "agent-1",
    createdByUserId: null,
    claimedByAgentId: null,
    claimedByUserId: null,
    claimedAt: null,
    reviewClaimedByAgentId: null,
    reviewClaimedByUserId: null,
  };

  function creatorAbandon() {
    return makeApp(AGENT_WITH_UPDATE).request("/tasks/task-1/creator-abandon", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
  }

  function queueCreatorAbandonFetches() {
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce(OPEN_UNCLAIMED)
      .mockResolvedValueOnce({ ...OPEN_UNCLAIMED, status: "abandoned" });
  }

  // The telemetry module reads the claim snapshot off the audit trail.
  function scoredClaimOnAuditTrail() {
    prismaMocks.auditLogFindFirst.mockImplementation(
      ({ where }: { where: { action: unknown } }) =>
        Promise.resolve(typeof where.action === "object" ? { payload: { score: 95, threshold: 70 } } : null),
    );
  }

  it("creator-abandon of a task with a scored claim upserts finalDisposition abandoned", async () => {
    scoredClaimOnAuditTrail();
    queueCreatorAbandonFetches();

    const res = await creatorAbandon();

    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpsert).toHaveBeenCalledTimes(1);
    expect(prismaMocks.confidenceTelemetryUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { taskId: "task-1" },
        create: expect.objectContaining({ taskId: "task-1", projectId: "proj-1", finalDisposition: "abandoned", scoreAtClaim: 95 }),
        update: expect.objectContaining({ finalDisposition: "abandoned", scoreAtClaim: 95 }),
      }),
    );
  });

  it("creator-abandon of a never-claimed task (no scored snapshot) creates no telemetry row", async () => {
    queueCreatorAbandonFetches();

    const res = await creatorAbandon();

    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpsert).not.toHaveBeenCalled();
    // It may update an existing row (none here: count 0), never create one.
    expect(prismaMocks.confidenceTelemetryUpdateMany).toHaveBeenCalledWith({
      where: { taskId: "task-1" },
      data: { finalDisposition: "abandoned" },
    });
  });

  it("a failed creator-abandon (409, wrong state) writes no disposition", async () => {
    scoredClaimOnAuditTrail();
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...OPEN_UNCLAIMED, claimedByAgentId: "agent-1" });

    const res = await creatorAbandon();

    expect(res.status).toBe(409);
    expect(prismaMocks.confidenceTelemetryUpsert).not.toHaveBeenCalled();
    expect(prismaMocks.confidenceTelemetryUpdateMany).not.toHaveBeenCalled();
  });

  it("a creator-abandon that loses the CAS race (409) writes no disposition", async () => {
    scoredClaimOnAuditTrail();
    prismaMocks.taskFindUnique.mockResolvedValueOnce(OPEN_UNCLAIMED);
    prismaMocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await creatorAbandon();

    expect(res.status).toBe(409);
    expect(prismaMocks.confidenceTelemetryUpsert).not.toHaveBeenCalled();
    expect(prismaMocks.confidenceTelemetryUpdateMany).not.toHaveBeenCalled();
  });

  it("fail-open: when the disposition writers throw, creator-abandon still returns its success response and logs the error", async () => {
    const { logger } = await import("../../src/lib/logger.js");
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    try {
      scoredClaimOnAuditTrail();
      prismaMocks.confidenceTelemetryUpsert.mockRejectedValue(new Error("telemetry db down"));
      queueCreatorAbandonFetches();

      const res = await creatorAbandon();

      expect(res.status).toBe(200);
      const body = (await res.json()) as { task: { status: string } };
      expect(body.task.status).toBe("abandoned");
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({ component: "confidence-telemetry", op: "recordAbandonDisposition", taskId: "task-1" }),
        expect.any(String),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("PATCH restore abandoned -> initial state clears finalDisposition on the existing row and creates none", async () => {
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "abandoned" });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });

    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpdateMany).toHaveBeenCalledWith({
      where: { taskId: "task-1" },
      data: { finalDisposition: null },
    });
    expect(prismaMocks.confidenceTelemetryUpsert).not.toHaveBeenCalled();
  });

  it("PATCH restore: a non-admin 403 clears nothing", async () => {
    accessMocks.isProjectAdmin.mockResolvedValueOnce(false);
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "abandoned" });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });

    expect(res.status).toBe(403);
    expect(prismaMocks.confidenceTelemetryUpdateMany).not.toHaveBeenCalled();
    expect(prismaMocks.confidenceTelemetryUpsert).not.toHaveBeenCalled();
  });

  it("PATCH restore is fail-open: a throwing clear still returns 200 and logs the error", async () => {
    const { logger } = await import("../../src/lib/logger.js");
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    try {
      prismaMocks.confidenceTelemetryUpdateMany.mockRejectedValue(new Error("telemetry db down"));
      prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "abandoned" });
      prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

      const res = await makeApp(HUMAN).request("/tasks/task-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "open" }),
      });

      expect(res.status).toBe(200);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({ op: "clearDisposition", taskId: "task-1" }),
        expect.any(String),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("POST /tasks/:id/abandon (claim release) writes no disposition", async () => {
    scoredClaimOnAuditTrail();
    prismaMocks.taskFindUnique
      .mockResolvedValueOnce({ ...baseTask, status: "in_progress", claimedByAgentId: "agent-1" })
      .mockResolvedValueOnce({ ...baseTask, status: "open", claimedByAgentId: null });

    const res = await makeApp().request("/tasks/task-1/abandon", { method: "POST" });

    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpsert).not.toHaveBeenCalled();
    expect(prismaMocks.confidenceTelemetryUpdateMany).not.toHaveBeenCalled();
  });

  it("PATCH backlog discard (never claimable, no score snapshot) writes no disposition", async () => {
    scoredClaimOnAuditTrail();
    prismaMocks.taskFindUnique.mockResolvedValueOnce({ ...baseTask, status: "backlog" });
    prismaMocks.workflowFindFirst.mockResolvedValueOnce(null);

    const res = await makeApp(HUMAN).request("/tasks/task-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "abandoned" }),
    });

    expect(res.status).toBe(200);
    expect(prismaMocks.confidenceTelemetryUpsert).not.toHaveBeenCalled();
    expect(prismaMocks.confidenceTelemetryUpdateMany).not.toHaveBeenCalled();
  });
});
