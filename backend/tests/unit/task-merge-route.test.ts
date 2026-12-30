/**
 * Route tests for POST /tasks/:id/merge. Focused on wiring:
 * - scope gating (`github:pr_merge`)
 * - the bad-status rejection (open/in_progress → 409)
 * - the distinct-reviewer gate (review→done path)
 * - the self-merge gate (fires on both review→done and done→done)
 * - the task update + audit payload on success
 *
 * The rule logic itself is covered by self-merge-gate.test.ts; this file
 * asserts that the route calls the shared gates correctly and maps the
 * results to the right HTTP responses.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor, AgentActor } from "../../src/types/auth.js";

const prismaMocks = vi.hoisted(() => ({
  taskFindUnique: vi.fn(),
  taskFindFirst: vi.fn(),
  taskFindMany: vi.fn(),
  taskUpdateMany: vi.fn(),
  signalFindFirst: vi.fn(),
  signalUpdate: vi.fn(),
  signalUpdateMany: vi.fn().mockResolvedValue({ count: 0 }),
  workflowFindFirst: vi.fn(),
  agentTokenFindUnique: vi.fn(),
  userFindUnique: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    task: {
      findUnique: prismaMocks.taskFindUnique,
      findFirst: prismaMocks.taskFindFirst,
      findMany: prismaMocks.taskFindMany,
      updateMany: prismaMocks.taskUpdateMany,
    },
    signal: {
      findFirst: prismaMocks.signalFindFirst,
      update: prismaMocks.signalUpdate,
      updateMany: prismaMocks.signalUpdateMany,
    },
    workflow: { findFirst: prismaMocks.workflowFindFirst },
    agentToken: { findUnique: prismaMocks.agentTokenFindUnique },
    user: { findUnique: prismaMocks.userFindUnique },
  },
}));

const accessMocks = vi.hoisted(() => ({
  hasProjectAccess: vi.fn().mockResolvedValue(true),
  hasProjectRole: vi.fn().mockResolvedValue(true),
  isProjectAdmin: vi.fn().mockResolvedValue(true),
  requireProjectWrite: vi.fn().mockResolvedValue(true),
}));
vi.mock("../../src/services/team-access.js", () => accessMocks);

vi.mock("../../src/services/audit.js", () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/services/review-signal.js", () => ({
  emitReviewSignal: vi.fn(),
  emitChangesRequestedSignal: vi.fn(),
  emitTaskApprovedSignal: vi.fn(),
}));
vi.mock("../../src/services/task-signal.js", () => ({ emitTaskAvailableSignal: vi.fn() }));
vi.mock("../../src/services/force-transition-signal.js", () => ({
  emitForceTransitionedSignal: vi.fn(),
}));
vi.mock("../../src/services/self-merge-notice.js", () => ({
  emitSelfMergeNoticeIfApplicable: vi.fn().mockResolvedValue(0),
}));
vi.mock("../../src/services/github-delegation.js", () => ({
  findDelegationUser: vi.fn().mockResolvedValue(null),
}));

const mergeMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/github-merge.js", () => ({
  performPrMerge: mergeMock,
}));

import { taskRouter } from "../../src/routes/tasks.js";
import { logAuditEvent } from "../../src/services/audit.js";

const AGENT_WITH_SCOPE: AgentActor = {
  type: "agent",
  tokenId: "agent-reviewer",
  teamId: "team-1",
  scopes: ["tasks:read", "github:pr_merge"],
  userId: "agent-reviewer",
};

const AGENT_CLAIMANT: AgentActor = {
  type: "agent",
  tokenId: "agent-claimant",
  teamId: "team-1",
  scopes: ["tasks:read", "github:pr_merge"],
  userId: "agent-claimant",
};

function makeApp(actor: Actor) {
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

const baseTask = {
  id: "task-1",
  projectId: "proj-1",
  status: "review",
  statusVersion: 3,
  claimedByUserId: null,
  claimedByAgentId: "agent-claimant",
  workActors: [] as string[],
  autoMergeSha: null as string | null,
  reviewClaimedByUserId: null,
  reviewClaimedByAgentId: "agent-reviewer",
  prNumber: 42,
  branchName: "feat/x",
  prUrl: "https://github.com/acme/thing/pull/42",
  project: {
    id: "proj-1",
    teamId: "team-1",
    githubRepo: "acme/thing",
    requireDistinctReviewer: true,
    soloMode: false,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  accessMocks.hasProjectAccess.mockResolvedValue(true);
  mergeMock.mockResolvedValue({ ok: true, sha: "deadbeef", alreadyMerged: false });
  prismaMocks.taskUpdateMany.mockResolvedValue({ count: 1 });
});

describe("POST /tasks/:id/merge", () => {
  it("rejects agents missing github:pr_merge scope", async () => {
    const weak: Actor = { ...AGENT_WITH_SCOPE, scopes: ["tasks:read"] };
    const res = await makeApp(weak).request("/tasks/task-1/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    expect(prismaMocks.taskFindUnique).not.toHaveBeenCalled();
    expect(mergeMock).not.toHaveBeenCalled();
  });

  it("rejects a task that is still in open/in_progress with 409 bad_state", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...baseTask, status: "in_progress" });
    const res = await makeApp(AGENT_WITH_SCOPE).request("/tasks/task-1/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    expect(mergeMock).not.toHaveBeenCalled();
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.merge_rejected_bad_status" }),
    );
  });

  it("blocks self-merge when actor is the work claimant (DR on, not solo)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...baseTask });
    const res = await makeApp(AGENT_CLAIMANT).request("/tasks/task-1/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("self_merge_blocked");
    expect(mergeMock).not.toHaveBeenCalled();
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.pr_merged.blocked_self_merge",
        payload: expect.objectContaining({ via: "task_merge" }),
      }),
    );
  });

  it("allows self-merge when the project is in soloMode", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue({
      ...baseTask,
      project: { ...baseTask.project, soloMode: true, requireDistinctReviewer: false },
    });
    const res = await makeApp(AGENT_CLAIMANT).request("/tasks/task-1/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mergeMethod: "squash" }),
    });
    expect(res.status).toBe(200);
    expect(mergeMock).toHaveBeenCalledTimes(1);
    expect(prismaMocks.taskUpdateMany).toHaveBeenCalledWith({
      // Compare-and-swap on the state the gates validated against.
      where: {
        id: "task-1",
        status: "review",
        statusVersion: 3,
        claimedByUserId: null,
        claimedByAgentId: "agent-claimant",
        reviewClaimedByUserId: null,
        reviewClaimedByAgentId: "agent-reviewer",
        // ... while the task names the merged pull request, and while no other merge holds it.
        AND: [
          { OR: [{ prUrl: baseTask.prUrl, prNumber: 42 }, expect.objectContaining({ prNumber: 42 })] },
          { OR: [{ mergeReservedAt: null }, { mergeReservedAt: { lte: expect.any(Date) } }] },
        ],
      },
      data: expect.objectContaining({
        status: "done",
        statusVersion: { increment: 1 },
        claimedByAgentId: null,
        reviewClaimedByAgentId: null,
        autoMergeSha: "deadbeef",
        // The write that records the merge releases the reservation.
        mergeReservedAt: null,
        mergeReservedByUserId: null,
        mergeReservedByAgentId: null,
      }),
    });
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.merged",
        payload: expect.objectContaining({ via: "task_merge", mergeMethod: "squash" }),
      }),
    );
  });

  it("lets a distinct reviewer merge (happy path)", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...baseTask });
    const res = await makeApp(AGENT_WITH_SCOPE).request("/tasks/task-1/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mergeMethod: "merge" }),
    });
    expect(res.status).toBe(200);
    expect(mergeMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "task-1" }),
      "merge",
      AGENT_WITH_SCOPE,
      null,
      // The hook that takes the merge reservation right before the GitHub call.
      expect.any(Function),
    );
    const body = (await res.json()) as { merged: boolean; sha: string };
    expect(body.merged).toBe(true);
    expect(body.sha).toBe("deadbeef");
  });

  it("enforces distinct-reviewer gate when no review lock is present", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue({
      ...baseTask,
      reviewClaimedByAgentId: null,
      reviewClaimedByUserId: null,
    });
    const res = await makeApp(AGENT_WITH_SCOPE).request("/tasks/task-1/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    expect(mergeMock).not.toHaveBeenCalled();
  });

  it.each([
    { name: "someone who worked on it", caller: AGENT_CLAIMANT, workActors: ["agent:agent-claimant"], autoMergeSha: "deadbeef", refused: "self_merge_blocked" },
    { name: "someone else", caller: AGENT_WITH_SCOPE, workActors: ["agent:agent-claimant"], autoMergeSha: null, refused: null },
    { name: "a caller nobody can tell from the author", caller: AGENT_WITH_SCOPE, workActors: [], autoMergeSha: null, refused: "no_work_actor" },
    { name: "a caller that replays the recorded merge", caller: AGENT_WITH_SCOPE, workActors: [], autoMergeSha: "deadbeef", refused: null },
  ])("a finished task without claims, merged by $name", async ({ caller, workActors, autoMergeSha, refused }) => {
    prismaMocks.taskFindUnique.mockResolvedValue({
      ...baseTask, status: "done", claimedByAgentId: null, reviewClaimedByAgentId: null, workActors, autoMergeSha,
    });
    const res = await makeApp(caller).request("/tasks/task-1/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(refused ? 403 : 200);
    expect(mergeMock).toHaveBeenCalledTimes(refused ? 0 : 1);
    if (refused) {
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("self_merge_blocked");
      expect(body.message.includes("Nobody is recorded")).toBe(refused === "no_work_actor");
      expect(logAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: "task.pr_merged.blocked_self_merge", payload: expect.objectContaining({ reason: refused }) }),
      );
    }
  });

  it("surfaces performPrMerge failure with its own status code", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...baseTask });
    mergeMock.mockResolvedValue({
      ok: false,
      error: "github_error",
      message: "409 conflict",
      status: 409,
    });
    const res = await makeApp(AGENT_WITH_SCOPE).request("/tasks/task-1/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    expect(prismaMocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("a lost compare-and-swap after the merge answers 409 merged_but_status_changed and records nothing", async () => {
    prismaMocks.taskFindUnique.mockResolvedValue({ ...baseTask });
    prismaMocks.taskUpdateMany.mockResolvedValue({ count: 0 });
    const res = await makeApp(AGENT_WITH_SCOPE).request("/tasks/task-1/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("merged_but_status_changed");
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: "task.merged" }));
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "task.merged_status_conflict" }));
  });
});
