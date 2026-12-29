import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const {
  mockTaskFindMany,
  mockTaskUpdate,
  mockTaskUpdateMany,
  mockTaskFindUnique,
  mockTaskCreate,
  mockProjectFindMany,
  mockCommentCreate,
  mockLogAuditEvent,
  mockSignalUpdateMany,
  mockWorkflowFindFirst,
  mockWorkflowFindUnique,
  mockWorkflowFindMany,
  mockEmitTaskAvailable,
  mockTeamMemberFindFirst,
} = vi.hoisted(() => ({
  mockTeamMemberFindFirst: vi.fn(),
  mockTaskFindMany: vi.fn(),
  mockTaskUpdate: vi.fn().mockResolvedValue({}),
  mockTaskUpdateMany: vi.fn().mockResolvedValue({ count: 1 }),
  mockTaskFindUnique: vi.fn(),
  mockTaskCreate: vi.fn().mockImplementation((args: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: "new-task-1", ...args.data }),
  ),
  mockProjectFindMany: vi.fn(),
  mockCommentCreate: vi.fn().mockResolvedValue({}),
  mockLogAuditEvent: vi.fn().mockResolvedValue(undefined),
  mockSignalUpdateMany: vi.fn().mockResolvedValue({ count: 0 }),
  mockWorkflowFindFirst: vi.fn().mockResolvedValue(null),
  mockWorkflowFindUnique: vi.fn().mockResolvedValue(null),
  mockWorkflowFindMany: vi.fn().mockResolvedValue([]),
  mockEmitTaskAvailable: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    task: {
      findMany: mockTaskFindMany,
      findUnique: mockTaskFindUnique,
      update: mockTaskUpdate,
      updateMany: mockTaskUpdateMany,
      create: mockTaskCreate,
    },
    project: { findMany: mockProjectFindMany },
    teamMember: { findFirst: mockTeamMemberFindFirst },
    comment: { create: mockCommentCreate },
    signal: { updateMany: mockSignalUpdateMany },
    workflow: { findFirst: mockWorkflowFindFirst, findUnique: mockWorkflowFindUnique, findMany: mockWorkflowFindMany },
  },
}));

vi.mock("../../src/services/task-signal.js", () => ({
  emitTaskAvailableSignal: mockEmitTaskAvailable,
}));

vi.mock("../../src/services/audit.js", () => ({
  logAuditEvent: mockLogAuditEvent,
}));

import { handlePullRequestReviewEvent, handlePullRequestEvent, handleIssuesEvent } from "../../src/services/github-webhook.js";
import { logger } from "../../src/lib/logger.js";
import { CUSTOM_VOCABULARY_DEFINITION, OPEN_TO_REVIEW_DEFINITION, TWO_REVIEW_DEFINITION } from "../helpers/custom-vocabulary-workflow.js";

const CLEARED_REVIEW_CLAIM = {
  reviewClaimedByUserId: null,
  reviewClaimedByAgentId: null,
  reviewClaimedAt: null,
};

/** A webhook write out of a review-like state clears the review claim and the record of the reviewed head. */
const CLEARED_REVIEW = {
  ...CLEARED_REVIEW_CLAIM,
  reviewedPrNumber: null,
  reviewedHeadSha: null,
  reviewPinnedAt: null,
};

/** A webhook write into a terminal state also clears the work claim and the review claim; the record of the reviewed head stays. */
const CLEARED_CLAIMS = {
  claimedByUserId: null,
  claimedByAgentId: null,
  claimedAt: null,
  ...CLEARED_REVIEW_CLAIM,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockProjectFindMany.mockResolvedValue([{ id: "proj-1", teamId: "team-1", soloMode: false }]);
  mockTeamMemberFindFirst.mockResolvedValue(null);
  mockTaskUpdateMany.mockResolvedValue({ count: 1 });
  // No custom workflow by default: every task resolves to the built-in one.
  mockWorkflowFindFirst.mockResolvedValue(null);
  mockWorkflowFindUnique.mockResolvedValue(null);
  // The status filters read the project's workflow rows in one call; the
  // query result itself is mocked, so no rows are needed here.
  mockWorkflowFindMany.mockResolvedValue([]);
});

function makeTask(overrides = {}) {
  return { id: "task-1", projectId: "proj-1", status: "review", statusVersion: 0, prNumber: 42, prUrl: "https://github.com/test/repo/pull/42", workflowId: null, ...overrides };
}

describe("handlePullRequestReviewEvent", () => {
  const basePayload = {
    repository: { full_name: "test/repo" },
    pull_request: { number: 42, title: "Fix bug", html_url: "https://github.com/test/repo/pull/42" },
  };

  it("adds timeline comment on review approved without transitioning", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask()]);

    await handlePullRequestReviewEvent({
      ...basePayload,
      action: "submitted",
      review: { state: "approved", user: { login: "alice" }, html_url: "https://review" },
    });

    // No status update
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    // Timeline comment added
    expect(mockCommentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        taskId: "task-1",
        content: expect.stringContaining("approved by alice"),
      }),
    });
    // Audit event logged
    expect(mockLogAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.reviewed", taskId: "task-1" }),
    );
  });

  it("transitions review → in_progress on changes requested", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "review" })]);

    await handlePullRequestReviewEvent({
      ...basePayload,
      action: "submitted",
      review: { state: "changes_requested", author_association: "COLLABORATOR", user: { login: "bob" }, html_url: "https://review" },
    });

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "review", statusVersion: 0 },
      data: { status: "in_progress", statusVersion: { increment: 1 }, ...CLEARED_REVIEW },
    });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockCommentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        content: expect.stringContaining("Changes requested by bob"),
      }),
    });
  });

  it("does not transition on changes_requested if task is not in review", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "in_progress" })]);

    await handlePullRequestReviewEvent({
      ...basePayload,
      action: "submitted",
      review: { state: "changes_requested", author_association: "COLLABORATOR", user: { login: "bob" }, html_url: "https://review" },
    });

    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    // But still adds timeline comment
    expect(mockCommentCreate).toHaveBeenCalled();
  });

  it("handles review commented without transition", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask()]);

    await handlePullRequestReviewEvent({
      ...basePayload,
      action: "submitted",
      review: { state: "commented", user: { login: "carol" }, html_url: "https://review" },
    });

    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(mockCommentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        content: expect.stringContaining("Review comment by carol"),
      }),
    });
  });

  it("handles review dismissed", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask()]);

    await handlePullRequestReviewEvent({
      ...basePayload,
      action: "dismissed",
      review: { state: "dismissed", user: { login: "dave" }, html_url: "https://review" },
    });

    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(mockCommentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        content: expect.stringContaining("dismissed"),
      }),
    });
  });

  it("skips processing if no projects match the repo", async () => {
    mockProjectFindMany.mockResolvedValue([]);

    await handlePullRequestReviewEvent({
      ...basePayload,
      action: "submitted",
      review: { state: "approved", user: { login: "alice" }, html_url: "https://review" },
    });

    expect(mockTaskFindMany).not.toHaveBeenCalled();
    expect(mockCommentCreate).not.toHaveBeenCalled();
  });
});

describe("handlePullRequestReviewEvent: whose changes-requested review moves a task", () => {
  const review = (overrides: Record<string, unknown>) => ({
    action: "submitted" as const,
    repository: { full_name: "test/repo" },
    pull_request: { number: 42, title: "Fix bug", html_url: "https://github.com/test/repo/pull/42" },
    review: { state: "changes_requested" as const, user: { login: "bob", id: 7 }, html_url: "https://review", ...overrides },
  });

  const moved = {
    where: { id: "task-1", status: "review", statusVersion: 0 },
    data: { status: "in_progress", statusVersion: { increment: 1 }, ...CLEARED_REVIEW },
  };

  function expectNotCounted() {
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockCommentCreate.mock.calls).toEqual([
      [{ data: { taskId: "task-1", content: "[webhook] Changes requested by bob (not a counted reviewer, task not changed)" } }],
    ]);
    expect(mockLogAuditEvent.mock.calls).toEqual([
      [
        {
          action: "task.reviewed",
          projectId: "proj-1",
          taskId: "task-1",
          payload: { source: "github_webhook", event: "changes_requested_not_counted", reviewer: "bob", pr_number: 42 },
        },
      ],
    ]);
  }

  beforeEach(() => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "review" })]);
  });

  it.each([
    ["OWNER", true, "review"],
    ["MEMBER", true, "review"],
    ["COLLABORATOR", true, "review"],
    ["CONTRIBUTOR", false, "review"],
    ["FIRST_TIME_CONTRIBUTOR", false, "review"],
    ["FIRST_TIMER", false, "review"],
    ["MANNEQUIN", false, "review"],
    ["NONE", false, "review"],
    [undefined, false, "review"],
    ["NONE", false, "in_progress"],
  ])("author_association %s counts: %s (task in %s)", async (association, counted, status) => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status })]);

    await handlePullRequestReviewEvent(review({ author_association: association }));

    if (!counted) return expectNotCounted();
    expect(mockTaskUpdateMany).toHaveBeenCalledWith(moved);
  });

  // A stand-in for the team member table: it applies the filters of the query
  // it is given and nothing else, so a filter the handler leaves out lets the row through.
  type Member = { teamId: string; githubId: string; githubConnectedAt: Date | null; login: string };
  type MemberQuery = {
    where: { teamId?: string; user?: { githubId?: string; login?: string; githubConnectedAt?: { not: null } } };
  };
  const connected: Member = { teamId: "team-1", githubId: "7", githubConnectedAt: new Date(), login: "local-name" };

  it.each([
    ["a team member who connected that GitHub account", connected, 7, true],
    ["a team member whose GitHub account is not connected", { ...connected, githubConnectedAt: null }, 7, false],
    ["a connected member of another team", { ...connected, teamId: "team-2" }, 7, false],
    ["a member whose login equals the reviewer's, with another GitHub id", { ...connected, githubId: "8", login: "bob" }, 7, false],
    ["a review without a reviewer id, next to a member stored as \"undefined\"", { ...connected, githubId: "undefined" }, undefined, false],
    ["a review with a null reviewer id, next to a member stored as \"null\"", { ...connected, githubId: "null" }, null, false],
  ])("association NONE, %s", async (_name, member, reviewerId, counted) => {
    mockTeamMemberFindFirst.mockImplementation(async ({ where }: MemberQuery) => {
      const { githubId, login, githubConnectedAt } = where.user ?? {};
      const matches =
        (where.teamId === undefined || where.teamId === member.teamId) &&
        (githubId === undefined || githubId === member.githubId) &&
        (login === undefined || login === member.login) &&
        (githubConnectedAt === undefined || member.githubConnectedAt !== null);
      return matches ? { id: "tm-1" } : null;
    });

    await handlePullRequestReviewEvent(review({ author_association: "NONE", user: { login: "bob", id: reviewerId } }));

    if (!counted) return expectNotCounted();
    expect(mockTaskUpdateMany).toHaveBeenCalledWith(moved);
  });
});

describe("webhook handlers bind by branch name only for a head in the delivery's repo", () => {
  const HEAD_REPOS: Array<[string, { full_name: string } | null | undefined, boolean]> = [
    ["the repo itself", { full_name: "test/repo" }, true],
    ["the repo itself in another letter case", { full_name: "Test/Repo" }, true],
    ["a fork", { full_name: "someone/repo" }, false],
    ["a deleted repository (null)", null, false],
    ["not named", undefined, false],
  ];
  const url = "https://github.com/test/repo/pull/42";
  const delivery = (repo: { full_name: string } | null | undefined, action: "opened" | "closed") => ({
    action,
    repository: { full_name: "test/repo" },
    pull_request: {
      number: 42,
      title: "Fix bug",
      body: null,
      html_url: url,
      state: action === "closed" ? ("closed" as const) : ("open" as const),
      merged: action === "closed",
      merged_by: { login: "merger" },
      head: { ref: "fix/bug", repo },
    },
  });
  /** The task lookups answer only the query of one match arm. */
  const taskFoundBy = (arm: "branchName" | "title", task: Record<string, unknown>) =>
    mockTaskFindMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => (where[arm] ? [task] : []));
  /** The write lands only while the three fields and the repositories are as read. */
  const stillUnset = (branchName: string | null) =>
    expect.objectContaining({ id: "task-1", branchName, prUrl: null, prNumber: null });
  const submittedAudits = () => mockLogAuditEvent.mock.calls.filter(([event]) => event.action === "task.pr_submitted");

  it.each(HEAD_REPOS)("opened, head is %s: a task with that branch name gets the PR fields", async (_name, repo, own) => {
    taskFoundBy("branchName", makeTask({ status: "in_progress", prNumber: null, prUrl: null, branchName: "fix/bug" }));

    await handlePullRequestEvent(delivery(repo, "opened"));

    expect(mockTaskUpdateMany.mock.calls).toEqual(own ? [[{ where: stillUnset("fix/bug"), data: { prNumber: 42, prUrl: url, autoMergeSha: null } }]] : []);
    expect(submittedAudits()).toEqual(
      own
        ? [
            [
              {
                action: "task.pr_submitted",
                projectId: "proj-1",
                taskId: "task-1",
                payload: {
                  source: "github_webhook",
                  event: "pr_opened",
                  branchName: "fix/bug",
                  prUrl: url,
                  prNumber: 42,
                  previousBranchName: "fix/bug",
                  previousPrUrl: null,
                  previousPrNumber: null,
                },
              },
            ],
          ]
        : [],
    );
  });

  it.each(HEAD_REPOS)("opened, head is %s: a task found by its [PR #N] title is filled, the branch name only from the own repo", async (_name, repo, own) => {
    taskFoundBy("title", makeTask({ status: "in_progress", prNumber: null, prUrl: null, branchName: null }));

    await handlePullRequestEvent(delivery(repo, "opened"));

    expect(mockTaskUpdateMany.mock.calls).toEqual([
      [{ where: stillUnset(null), data: { prNumber: 42, prUrl: url, autoMergeSha: null, ...(own ? { branchName: "fix/bug" } : {}) } }],
    ]);
    expect(submittedAudits()[0]![0].payload).toMatchObject({ branchName: own ? "fix/bug" : null, previousBranchName: null });
  });

  it("opened on a task that already has every field writes neither the task nor a submit audit row", async () => {
    taskFoundBy("title", makeTask({ status: "in_progress", branchName: "fix/bug" }));

    await handlePullRequestEvent(delivery({ full_name: "test/repo" }, "opened"));

    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(submittedAudits()).toEqual([]);
  });

  it.each(HEAD_REPOS)("merged, head is %s: a task with that branch name is moved", async (_name, repo, own) => {
    taskFoundBy("branchName", makeTask({ status: "in_progress", branchName: "fix/bug" }));

    await handlePullRequestEvent(delivery(repo, "closed"));

    expect(mockTaskUpdateMany).toHaveBeenCalledTimes(own ? 1 : 0);
  });

  it.each(HEAD_REPOS)("changes requested by a collaborator, head is %s: a task with that branch name is moved", async (_name, repo, own) => {
    taskFoundBy("branchName", makeTask({ status: "review", branchName: "fix/bug" }));

    await handlePullRequestReviewEvent({
      action: "submitted",
      repository: { full_name: "test/repo" },
      pull_request: { number: 42, title: "Fix bug", html_url: url, head: { ref: "fix/bug", repo } },
      review: { state: "changes_requested", author_association: "COLLABORATOR", user: { login: "bob" }, html_url: "https://review" },
    });

    expect(mockTaskUpdateMany).toHaveBeenCalledTimes(own ? 1 : 0);
  });
});

describe("handlePullRequestEvent", () => {
  const basePrPayload = {
    repository: { full_name: "test/repo" },
    pull_request: {
      number: 42,
      title: "Fix bug",
      body: "Fixes #123",
      html_url: "https://github.com/test/repo/pull/42",
      state: "closed" as const,
      merged: true,
      merged_by: { login: "merger" },
    },
  };

  it("transitions in_progress → review on PR merged (non-solo, default workflow)", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "in_progress" })]);

    await handlePullRequestEvent({ ...basePrPayload, action: "closed" });

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "in_progress", statusVersion: 0 },
      data: { status: "review", statusVersion: { increment: 1 } },
    });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockCommentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        content: expect.stringContaining("merged by merger"),
      }),
    });
  });

  it("leaves task in review on PR merged (non-solo — explicit approval still required)", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "review" })]);

    await handlePullRequestEvent({ ...basePrPayload, action: "closed" });

    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(mockCommentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        content: expect.stringContaining("merged by merger"),
      }),
    });
  });

  it("transitions task to done on PR merged when project is soloMode", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", soloMode: true }]);
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "in_progress" })]);

    await handlePullRequestEvent({ ...basePrPayload, action: "closed" });

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "in_progress", statusVersion: 0 },
      data: { status: "done", statusVersion: { increment: 1 }, ...CLEARED_CLAIMS },
    });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    // Pending signals for the task are auto-acked so the pickup queue drops them
    expect(mockSignalUpdateMany).toHaveBeenCalledWith({
      where: { taskId: "task-1", acknowledgedAt: null, type: { not: "self_merge_notice" } },
      data: { acknowledgedAt: expect.any(Date) },
    });
  });

  it("does not ack signals when PR-merge transition does not land on done (non-solo review)", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "in_progress" })]);

    await handlePullRequestEvent({ ...basePrPayload, action: "closed" });

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "in_progress", statusVersion: 0 },
      data: { status: "review", statusVersion: { increment: 1 } },
    });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockSignalUpdateMany).not.toHaveBeenCalled();
  });

  it("custom-workflow non-solo project hands off to review (no done carve-out)", async () => {
    // Regression: a custom workflow used to force "done" here, bypassing the
    // review gate that default-workflow non-solo projects get. A confirmation-
    // required project must keep its review gate on a webhook merge regardless
    // of workflow.
    mockTaskFindMany.mockResolvedValue([
      makeTask({ status: "in_progress", workflowId: "workflow-1" }),
    ]);

    await handlePullRequestEvent({ ...basePrPayload, action: "closed" });

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "in_progress", statusVersion: 0 },
      data: { status: "review", statusVersion: { increment: 1 } },
    });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockSignalUpdateMany).not.toHaveBeenCalled();
  });

  it("resolves the target from the governanceMode enum column (AWAITS_CONFIRMATION → review)", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", governanceMode: "AWAITS_CONFIRMATION" }]);
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "in_progress" })]);

    await handlePullRequestEvent({ ...basePrPayload, action: "closed" });

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "in_progress", statusVersion: 0 },
      data: { status: "review", statusVersion: { increment: 1 } },
    });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  it("resolves the target from the governanceMode enum column (AUTONOMOUS → done)", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", governanceMode: "AUTONOMOUS" }]);
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "in_progress" })]);

    await handlePullRequestEvent({ ...basePrPayload, action: "closed" });

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "in_progress", statusVersion: 0 },
      data: { status: "done", statusVersion: { increment: 1 }, ...CLEARED_CLAIMS },
    });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  it("does not transition already-done task on PR merged (idempotent)", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "done" })]);

    await handlePullRequestEvent({ ...basePrPayload, action: "closed" });

    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    // Still adds timeline comment
    expect(mockCommentCreate).toHaveBeenCalled();
  });

  // Backlog-escape fix, defense-in-depth: findTasksByPr's own where clause
  // already excludes status "backlog" (see pr-binding.test.ts), so in
  // production a backlog task is never returned here at all. This test
  // stubs mockTaskFindMany to return one anyway (as if that filter were
  // absent) to pin pickMergeTargetStatus's independent backlog short-circuit
  // as a second, standalone barrier — a backlog task's prNumber/prUrl/
  // branchName binding fields (set via the agent PATCH lane, which stays
  // allowed) must never let a merge event transition it, in ANY governance
  // mode including AUTONOMOUS.
  it("does not transition a backlog task on PR merged, even if it were returned by the query (backlog-escape fix)", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "backlog" })]);

    await handlePullRequestEvent({ ...basePrPayload, action: "closed" });

    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(mockSignalUpdateMany).not.toHaveBeenCalled();
  });

  it("does not transition a backlog task on PR merged under AUTONOMOUS governance, even if it were returned by the query (backlog-escape fix)", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", governanceMode: "AUTONOMOUS" }]);
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "backlog" })]);

    await handlePullRequestEvent({ ...basePrPayload, action: "closed" });

    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(mockSignalUpdateMany).not.toHaveBeenCalled();
  });

  it("does not transition on PR closed without merge", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "review" })]);

    await handlePullRequestEvent({
      ...basePrPayload,
      action: "closed",
      pull_request: { ...basePrPayload.pull_request, merged: false },
    });

    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(mockCommentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        content: expect.stringContaining("closed without merge"),
      }),
    });
  });

  it("does not create task on PR opened when no existing task", async () => {
    mockTaskFindMany.mockResolvedValue([]);

    await handlePullRequestEvent({
      ...basePrPayload,
      action: "opened",
      pull_request: { ...basePrPayload.pull_request, state: "open", merged: false },
    });

    // No task creation — task creation is a deliberate agent/human action
    expect(mockTaskCreate).not.toHaveBeenCalled();
    // But audit event is logged for the unmatched PR
    expect(mockLogAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ event: "pr_opened_unmatched" }),
      }),
    );
  });

  it("updates existing task metadata on PR opened instead of creating duplicate", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ prNumber: null, prUrl: null })]);

    await handlePullRequestEvent({
      ...basePrPayload,
      action: "opened",
      pull_request: { ...basePrPayload.pull_request, state: "open", merged: false },
    });

    expect(mockTaskCreate).not.toHaveBeenCalled();
    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "task-1", prUrl: null, prNumber: null }),
      data: expect.objectContaining({ prNumber: 42, prUrl: "https://github.com/test/repo/pull/42" }),
    });
    expect(mockCommentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        content: expect.stringContaining("PR #42 opened"),
      }),
    });
  });
});

describe("handlePullRequestEvent: merged delivery that matches no project or no task", () => {
  const delivery = (action: "closed" | "opened", merged: boolean, fullName = "test/repo", number = 42) => ({
    action,
    repository: { full_name: fullName },
    pull_request: {
      number,
      title: "Fix bug",
      body: null,
      html_url: `https://github.com/${fullName}/pull/${number}`,
      state: action === "closed" ? ("closed" as const) : ("open" as const),
      merged,
      merged_by: { login: "merger" },
      head: { ref: "fix/bug", repo: { full_name: fullName } },
    },
  });
  const unmatchedAudit = () =>
    mockLogAuditEvent.mock.calls.filter(([arg]) => (arg as { payload?: { event?: string } }).payload?.event === "pr_merged_unmatched");
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
  });
  afterEach(() => {
    warn.mockRestore();
    mockTaskFindMany.mockReset();
  });

  it("repo bound to no project: warns with repo and PR number and writes an audit row without a project", async () => {
    mockProjectFindMany.mockResolvedValue([]);

    await handlePullRequestEvent(delivery("closed", true, "acme/unbound", 77));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatchObject({ repo: "acme/unbound", prNumber: 77, reason: "no_project", event: "pr_merged_unmatched" });
    expect(unmatchedAudit()).toEqual([
      [{ action: "task.reviewed", payload: { source: "github_webhook", event: "pr_merged_unmatched", pr_number: 77, repo: "acme/unbound", reason: "no_project" } }],
    ]);
    expect(mockTaskFindMany).not.toHaveBeenCalled();
    expect(mockCommentCreate).not.toHaveBeenCalled();
  });

  it("repo bound to a project, no task carries the PR: warns and audits on that project", async () => {
    mockTaskFindMany.mockResolvedValue([]);

    await handlePullRequestEvent(delivery("closed", true));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatchObject({ repo: "test/repo", prNumber: 42, reason: "no_task", projectId: "proj-1" });
    expect(unmatchedAudit()).toEqual([
      [{ action: "task.reviewed", projectId: "proj-1", payload: { source: "github_webhook", event: "pr_merged_unmatched", pr_number: 42, repo: "test/repo", reason: "no_task" } }],
    ]);
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("two bound projects, only one has the open task: the other project writes no warn and no audit row", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", soloMode: false }, { id: "proj-2", soloMode: false }]);
    // Only the open-task lookup finds it; the echo lookup (an OR over the strong bindings) must not be what silences the other project.
    mockTaskFindMany.mockImplementation(async (args: { where: { projectId: string; OR?: unknown } }) =>
      !args.where.OR && args.where.projectId === "proj-1" ? [makeTask({ status: "in_progress" })] : [],
    );

    await handlePullRequestEvent(delivery("closed", true));

    expect(warn).not.toHaveBeenCalled();
    expect(unmatchedAudit()).toHaveLength(0);
    expect(mockCommentCreate).toHaveBeenCalledTimes(1);
  });

  it("two bound projects, the match is in the later one: the earlier one stays silent too", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", soloMode: false }, { id: "proj-2", soloMode: false }]);
    // Only the open-task lookup finds it; the echo lookup (an OR over the strong bindings) must not be what silences the other project.
    mockTaskFindMany.mockImplementation(async (args: { where: { projectId: string; OR?: unknown } }) =>
      !args.where.OR && args.where.projectId === "proj-2" ? [makeTask({ projectId: "proj-2", status: "in_progress" })] : [],
    );

    await handlePullRequestEvent(delivery("closed", true));

    expect(warn).not.toHaveBeenCalled();
    expect(unmatchedAudit()).toHaveLength(0);
  });

  it("two bound projects, only one holds the echo of an earlier merge: the other stays silent", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", soloMode: false }, { id: "proj-2", soloMode: false }]);
    mockTaskFindMany.mockImplementation(async (args: { where: { projectId: string; OR?: unknown } }) =>
      args.where.OR && args.where.projectId === "proj-2" ? [{ id: "task-9" }] : [],
    );

    await handlePullRequestEvent(delivery("closed", true));

    expect(warn).not.toHaveBeenCalled();
    expect(unmatchedAudit()).toHaveLength(0);
  });

  it("two bound projects, none matches: one warn and one audit row per bound project, each naming its project", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", soloMode: false }, { id: "proj-2", soloMode: false }]);
    mockTaskFindMany.mockResolvedValue([]);

    await handlePullRequestEvent(delivery("closed", true));

    expect(warn.mock.calls.map(([arg]: unknown[]) => (arg as { projectId?: string }).projectId)).toEqual(["proj-1", "proj-2"]);
    expect(unmatchedAudit().map(([arg]) => (arg as { projectId?: string }).projectId)).toEqual(["proj-1", "proj-2"]);
    expect(unmatchedAudit().every(([arg]) => (arg as { payload: { reason: string } }).payload.reason === "no_task")).toBe(true);
  });

  it("a matching open task: no unmatched warn and no unmatched audit row", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "in_progress" })]);

    await handlePullRequestEvent(delivery("closed", true));

    expect(warn).not.toHaveBeenCalled();
    expect(unmatchedAudit()).toHaveLength(0);
  });

  it("a task bound to the PR that is already terminal or backlog is the echo of an earlier merge: no warn, no audit row", async () => {
    // The open-task lookups come back empty; the unfiltered lookup (an OR over the same bindings) finds the done task.
    mockTaskFindMany.mockImplementation(async (args: { where: { OR?: unknown } }) => (args.where.OR ? [{ id: "task-1" }] : []));

    await handlePullRequestEvent(delivery("closed", true));

    expect(warn).not.toHaveBeenCalled();
    expect(unmatchedAudit()).toHaveLength(0);
  });

  describe("echo of an earlier merge: only the strong bindings suppress the diagnostics", () => {
    type Row = { prNumber: number | null; prUrl: string | null; branchName: string | null; title: string; deliverableRepo?: string | null };
    type OrClause = {
      prNumber?: number;
      prUrl?: string;
      branchName?: string;
      title?: { contains: string };
      OR?: Array<{ deliverableRepo: null | { equals: string; mode?: string } }>;
    };
    const repoScopeHolds = (c: OrClause, row: Row) =>
      (c.OR ?? []).some((r) =>
        r.deliverableRepo === null ? (row.deliverableRepo ?? null) === null : r.deliverableRepo.mode === "insensitive"
          ? (row.deliverableRepo ?? "").toLowerCase() === r.deliverableRepo.equals.toLowerCase()
          : row.deliverableRepo === r.deliverableRepo.equals,
      );
    // The open lookups come back empty; the unfiltered OR lookup is evaluated against one terminal task row.
    const withTerminalTask = (row: Row) =>
      mockTaskFindMany.mockImplementation(async (args: { where: { OR?: OrClause[] }; take?: number }) => {
        // Only the echo lookup (take: 1) is evaluated; the open lookups carry their own repo-scope OR.
        if (args.take !== 1 || !args.where.OR) return [];
        const hit = args.where.OR.some(
          (c) =>
            (c.prNumber !== undefined && c.prNumber === row.prNumber && repoScopeHolds(c, row)) ||
            (c.prUrl !== undefined && c.prUrl === row.prUrl) ||
            (c.branchName !== undefined && c.branchName === row.branchName) ||
            (c.title !== undefined && row.title.includes(c.title.contains)),
        );
        return hit ? [{ id: "task-1" }] : [];
      });
    const none: Row = { prNumber: null, prUrl: null, branchName: null, title: "Unrelated" };

    it("a done task with the same prNumber: no warn, no audit row", async () => {
      withTerminalTask({ ...none, prNumber: 42 });
      await handlePullRequestEvent(delivery("closed", true));
      expect(warn).not.toHaveBeenCalled();
      expect(unmatchedAudit()).toHaveLength(0);
    });

    it("a done task with the same prNumber whose deliverableRepo is another repo: warns and audits", async () => {
      withTerminalTask({ ...none, prNumber: 42, deliverableRepo: "acme/other" });
      await handlePullRequestEvent(delivery("closed", true));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(unmatchedAudit()).toHaveLength(1);
    });

    it("a done task with the same prNumber whose deliverableRepo is the repo in another letter case: no warn, no audit row", async () => {
      withTerminalTask({ ...none, prNumber: 42, deliverableRepo: "Test/Repo" });
      await handlePullRequestEvent(delivery("closed", true));
      expect(warn).not.toHaveBeenCalled();
      expect(unmatchedAudit()).toHaveLength(0);
    });

    it("a done task with the same prUrl: no warn, no audit row", async () => {
      withTerminalTask({ ...none, prUrl: "https://github.com/test/repo/pull/42" });
      await handlePullRequestEvent(delivery("closed", true));
      expect(warn).not.toHaveBeenCalled();
      expect(unmatchedAudit()).toHaveLength(0);
    });

    it("a done task that only shares the branch name (a reused branch): warns and audits", async () => {
      withTerminalTask({ ...none, branchName: "fix/bug" });
      await handlePullRequestEvent(delivery("closed", true));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(unmatchedAudit()).toHaveLength(1);
    });

    it("a done task that only carries the [PR #N] title: warns and audits", async () => {
      withTerminalTask({ ...none, title: "Old work [PR #42]" });
      await handlePullRequestEvent(delivery("closed", true));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(unmatchedAudit()).toHaveLength(1);
    });

    it("a done task with none of the bindings: warns and audits", async () => {
      withTerminalTask(none);
      await handlePullRequestEvent(delivery("closed", true));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(unmatchedAudit()).toHaveLength(1);
    });

    it("the unfiltered lookup is scoped to the project and asks for the repo-scoped prNumber and the prUrl only", async () => {
      mockTaskFindMany.mockResolvedValue([]);
      await handlePullRequestEvent(delivery("closed", true));
      const orCall = mockTaskFindMany.mock.calls.map(([arg]) => arg as { where: { OR?: unknown[] }; take?: number }).find((arg) => arg.take === 1);
      expect(orCall?.where).toEqual({ projectId: "proj-1", OR: [
          { prNumber: 42, OR: [{ deliverableRepo: null }, { deliverableRepo: { equals: "test/repo", mode: "insensitive" } }] },
          { prUrl: "https://github.com/test/repo/pull/42" },
        ],
      });
      expect(orCall?.take).toBe(1);
    });
  });

  it.each([
    ["closed without merge, no project", "closed", false, []],
    ["closed without merge, no task", "closed", false, [{ id: "proj-1", soloMode: false }]],
    ["opened, no project", "opened", false, []],
  ] as const)("%s: no unmatched-merge diagnostics", async (_name, action, merged, projects) => {
    mockProjectFindMany.mockResolvedValue([...projects]);
    mockTaskFindMany.mockResolvedValue([]);

    await handlePullRequestEvent(delivery(action, merged));

    expect(warn).not.toHaveBeenCalled();
    expect(unmatchedAudit()).toHaveLength(0);
  });

  // The payload shape of the depsight repo's merges, with fields the handler ignores left in.
  const depsightMerge = {
    ...delivery("closed", true, "LanNguyenSi/depsight", 214),
    number: 214,
    sender: { login: "LanNguyenSi" },
  };
  it.each(["review", "in_progress"])("AUTONOMOUS project: a %s task with a work claim goes to done, both claims are cleared, and a [webhook] comment is written", async (status) => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", governanceMode: "AUTONOMOUS", soloMode: true }]);
    mockTaskFindMany.mockResolvedValue([
      makeTask({ status, prNumber: 214, prUrl: "https://github.com/LanNguyenSi/depsight/pull/214", claimedByUserId: "user-1", claimedAt: new Date() }),
    ]);

    await handlePullRequestEvent(depsightMerge);

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status, statusVersion: 0 },
      data: { status: "done", statusVersion: { increment: 1 }, ...CLEARED_CLAIMS },
    });
    expect(mockCommentCreate).toHaveBeenCalledWith({ data: { taskId: "task-1", content: "[webhook] PR #214 merged by merger" } });
    expect(mockSignalUpdateMany).toHaveBeenCalledWith({ where: { taskId: "task-1", acknowledgedAt: null, type: { not: "self_merge_notice" } }, data: { acknowledgedAt: expect.any(Date) } });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("handleIssuesEvent: issue opened", () => {
  const openedPayload = {
    action: "opened" as const,
    repository: { full_name: "test/repo" },
    issue: { number: 7, title: "Something", body: "Details", html_url: "https://github.com/test/repo/issues/7", state: "open" as const },
  };
  const queuedDefinition = {
    initialState: "queued",
    states: [
      { name: "queued", label: "Queued", terminal: false },
      { name: "working", label: "Working", terminal: false },
      { name: "shipped", label: "Shipped", terminal: true },
    ],
    transitions: [{ from: "queued", to: "working" }, { from: "working", to: "shipped" }],
  };

  it("creates the task as open in a project without a stored workflow and signals it", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1" }]);

    await handleIssuesEvent(openedPayload);

    expect(mockTaskCreate).toHaveBeenCalledWith({
      data: { projectId: "proj-1", title: "[GH #7] Something", description: "Details", status: "open" },
    });
    expect(mockEmitTaskAvailable).toHaveBeenCalledWith("new-task-1", "proj-1", "webhook", "GitHub");
  });

  it("creates the task in the initial state of the project's stored default workflow", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1" }]);
    mockWorkflowFindFirst.mockResolvedValue({ definition: queuedDefinition });

    await handleIssuesEvent(openedPayload);

    expect(mockTaskCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ status: "queued" }) });
    expect(mockEmitTaskAvailable).toHaveBeenCalledWith("new-task-1", "proj-1", "webhook", "GitHub");
  });

  it("falls back to the built-in initial state when the stored definition cannot be read", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1" }]);
    mockWorkflowFindFirst.mockResolvedValue({ definition: { unreadable: true } });

    await handleIssuesEvent(openedPayload);

    expect(mockTaskCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ status: "open" }) });
  });

  it("resolves the initial state per linked project", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-a" }, { id: "proj-b" }]);
    mockWorkflowFindFirst.mockImplementation(({ where }: { where: { projectId: string } }) =>
      Promise.resolve(where.projectId === "proj-a" ? { definition: queuedDefinition } : null),
    );

    await handleIssuesEvent(openedPayload);

    expect(mockTaskCreate).toHaveBeenNthCalledWith(1, { data: expect.objectContaining({ projectId: "proj-a", status: "queued" }) });
    expect(mockTaskCreate).toHaveBeenNthCalledWith(2, { data: expect.objectContaining({ projectId: "proj-b", status: "open" }) });
    expect(mockEmitTaskAvailable).toHaveBeenCalledTimes(2);
  });

  it("a failed task_available signal does not stop the other linked projects", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-a" }, { id: "proj-b" }]);
    mockEmitTaskAvailable.mockRejectedValueOnce(new Error("signal store down"));

    await handleIssuesEvent(openedPayload);

    expect(mockTaskCreate).toHaveBeenCalledTimes(2);
    expect(mockEmitTaskAvailable).toHaveBeenCalledTimes(2);
  });

  it("does not signal for an issue event that is not an opened one", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1" }]);
    mockTaskFindMany.mockResolvedValue([]);

    await handleIssuesEvent({ ...openedPayload, action: "closed" });

    expect(mockTaskCreate).not.toHaveBeenCalled();
    expect(mockEmitTaskAvailable).not.toHaveBeenCalled();
  });
});

describe("handleIssuesEvent", () => {
  const baseIssuePayload = {
    repository: { full_name: "test/repo" },
    issue: {
      number: 7,
      title: "Something",
      body: null,
      html_url: "https://github.com/test/repo/issues/7",
      state: "closed" as const,
    },
  };

  it("acks pending signals when issue.closed transitions a task to done", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1" }]);
    mockTaskFindMany.mockResolvedValue([
      { id: "task-1", projectId: "proj-1", title: "[GH #7] Something", status: "in_progress", statusVersion: 0 },
    ]);

    await handleIssuesEvent({ ...baseIssuePayload, action: "closed" });

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "in_progress", statusVersion: 0 },
      data: { status: "done", statusVersion: { increment: 1 }, ...CLEARED_CLAIMS },
    });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockSignalUpdateMany).toHaveBeenCalledWith({
      where: { taskId: "task-1", acknowledgedAt: null, type: { not: "self_merge_notice" } },
      data: { acknowledgedAt: expect.any(Date) },
    });
  });

  // Backlog-escape fix: the query's own where clause now excludes status
  // "backlog" (not just "done"), so a backlog task's title matching `[GH
  // #N]` is never returned here and never gets written to "done" by the
  // unconditional update loop below the query. Asserted directly on the
  // where clause so a regression back to `{ not: "done" }` is caught even
  // without a matching row in the mock.
  it("issue.closed query excludes status backlog (not just done)", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1" }]);
    mockTaskFindMany.mockResolvedValue([]);

    await handleIssuesEvent({ ...baseIssuePayload, action: "closed" });

    expect(mockTaskFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { not: "backlog" },
          // No workflow row: every task resolves to the built-in workflow, whose terminal state is `done`.
          AND: [{ OR: [{ workflowId: null, status: { notIn: ["done"] } }] }],
        }),
      }),
    );
  });
});

// A webhook status write is a compare-and-swap on the status and status
// version the handler read. A lost write re-reads the row and re-decides.
describe("webhook status writes lose to a concurrent writer without writing over it", () => {
  const mergedPayload = {
    action: "closed" as const,
    repository: { full_name: "test/repo" },
    pull_request: {
      number: 42,
      title: "Fix bug",
      body: null,
      html_url: "https://github.com/test/repo/pull/42",
      state: "closed" as const,
      merged: true,
      merged_by: { login: "merger" },
    },
  };

  it("PR merged: a lost write re-reads the row and re-decides against it (in_progress -> review, then the row is already review: no second write)", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "in_progress", statusVersion: 4 })]);
    mockTaskUpdateMany.mockResolvedValueOnce({ count: 0 });
    mockTaskFindUnique.mockResolvedValueOnce({ id: "task-1", status: "review", statusVersion: 5 });

    await handlePullRequestEvent(mergedPayload);

    // One attempt against the row as read, nothing against the fresh row.
    expect(mockTaskUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "in_progress", statusVersion: 4 },
      data: { status: "review", statusVersion: { increment: 1 } },
    });
    // The audit event reports the status the decision ended on, not the stale read.
    expect(mockLogAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.transitioned",
        payload: expect.objectContaining({ event: "pr_merged", from: "review", to: "review" }),
      }),
    );
  });

  it("PR merged (solo): a lost write retries against the fresh row's status and version", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", soloMode: true }]);
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "in_progress", statusVersion: 4 })]);
    mockTaskUpdateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    mockTaskFindUnique.mockResolvedValueOnce({ id: "task-1", status: "review", statusVersion: 6 });

    await handlePullRequestEvent(mergedPayload);

    expect(mockTaskUpdateMany).toHaveBeenCalledTimes(2);
    expect(mockTaskUpdateMany).toHaveBeenLastCalledWith({
      where: { id: "task-1", status: "review", statusVersion: 6 },
      data: { status: "done", statusVersion: { increment: 1 }, ...CLEARED_CLAIMS },
    });
    expect(mockSignalUpdateMany).toHaveBeenCalledTimes(1);
  });

  it("PR merged (solo): the fresh row is already done: no further write, no signal ack", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", soloMode: true }]);
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "review", statusVersion: 4 })]);
    mockTaskUpdateMany.mockResolvedValueOnce({ count: 0 });
    mockTaskFindUnique.mockResolvedValueOnce({ id: "task-1", status: "done", statusVersion: 5 });

    await handlePullRequestEvent(mergedPayload);

    expect(mockTaskUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockSignalUpdateMany).not.toHaveBeenCalled();
  });

  it("gives up after repeated lost writes: the task is left as the other writer set it, the delivery still comments", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", soloMode: true }]);
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "in_progress", statusVersion: 0 })]);
    mockTaskUpdateMany.mockResolvedValue({ count: 0 });
    let version = 0;
    mockTaskFindUnique.mockImplementation(async () => ({
      id: "task-1",
      status: version % 2 === 0 ? "review" : "in_progress",
      statusVersion: ++version,
    }));

    await handlePullRequestEvent(mergedPayload);

    expect(mockTaskUpdateMany).toHaveBeenCalledTimes(3);
    expect(mockSignalUpdateMany).not.toHaveBeenCalled();
    expect(mockCommentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ content: expect.stringContaining("merged by merger") }),
    });
  });

  it("changes requested: a lost write on a task that left review meanwhile does not write in_progress over it", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "review", statusVersion: 2 })]);
    mockTaskUpdateMany.mockResolvedValueOnce({ count: 0 });
    mockTaskFindUnique.mockResolvedValueOnce({ id: "task-1", status: "done", statusVersion: 3 });

    await handlePullRequestReviewEvent({
      repository: { full_name: "test/repo" },
      pull_request: { number: 42, title: "Fix bug", html_url: "https://github.com/test/repo/pull/42" },
      action: "submitted",
      review: { state: "changes_requested", author_association: "COLLABORATOR", user: { login: "bob" }, html_url: "https://review" },
    });

    expect(mockTaskUpdateMany).toHaveBeenCalledTimes(1);
    // No review -> in_progress claim in the audit event: nothing was written.
    const audit = mockLogAuditEvent.mock.calls.find(([event]) => event.payload?.event === "changes_requested")![0];
    expect(audit.payload).not.toHaveProperty("from");
    expect(audit.payload).not.toHaveProperty("to");
  });

  it("issue closed: a lost write on a task another writer already finished writes nothing and acks nothing", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1" }]);
    mockTaskFindMany.mockResolvedValue([
      { id: "task-1", projectId: "proj-1", title: "[GH #7] Something", status: "in_progress", statusVersion: 0 },
    ]);
    mockTaskUpdateMany.mockResolvedValueOnce({ count: 0 });
    mockTaskFindUnique.mockResolvedValueOnce({ id: "task-1", status: "done", statusVersion: 1 });

    await handleIssuesEvent({
      action: "closed",
      repository: { full_name: "test/repo" },
      issue: { number: 7, title: "Something", body: null, html_url: "https://github.com/test/repo/issues/7", state: "closed" },
    });

    expect(mockTaskUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockSignalUpdateMany).not.toHaveBeenCalled();
    expect(mockLogAuditEvent).not.toHaveBeenCalled();
  });
});

// The decisions read review and terminal semantics from the task's effective
// workflow definition, so a workflow with its own state names is moved between
// its own states and never to a literal review/done.
describe("webhook handlers on a custom state vocabulary", () => {
  const prPayload = {
    action: "closed" as const,
    repository: { full_name: "test/repo" },
    pull_request: {
      number: 42,
      title: "Fix bug",
      body: null,
      html_url: "https://github.com/test/repo/pull/42",
      state: "closed" as const,
      merged: true,
      merged_by: { login: "merger" },
    },
  };
  const reviewPayload = (state: "changes_requested") => ({
    action: "submitted" as const,
    repository: { full_name: "test/repo" },
    pull_request: { number: 42, title: "Fix bug", html_url: "https://github.com/test/repo/pull/42" },
    review: { state, author_association: "MEMBER", user: { login: "bob" }, html_url: "https://review" },
  });
  const issuePayload = {
    action: "closed" as const,
    repository: { full_name: "test/repo" },
    issue: { number: 7, title: "Something", body: null, html_url: "https://github.com/test/repo/issues/7", state: "closed" as const },
  };
  const customTask = (status: string) => makeTask({ status, workflowId: "wf-custom" });

  beforeEach(() => {
    mockWorkflowFindUnique.mockResolvedValue({ definition: CUSTOM_VOCABULARY_DEFINITION });
  });

  it("changes requested: moves the review-like state to the request-changes target", async () => {
    mockTaskFindMany.mockResolvedValue([customTask("qa")]);

    await handlePullRequestReviewEvent(reviewPayload("changes_requested"));

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "qa", statusVersion: 0 },
      data: { status: "build", statusVersion: { increment: 1 }, ...CLEARED_REVIEW },
    });
    const audit = mockLogAuditEvent.mock.calls.find(([event]) => event.payload?.event === "changes_requested")![0];
    expect(audit.payload).toMatchObject({ from: "qa", to: "build" });
  });

  it("changes requested: leaves a task that is not in a review-like state alone", async () => {
    mockTaskFindMany.mockResolvedValue([customTask("build")]);

    await handlePullRequestReviewEvent(reviewPayload("changes_requested"));

    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    const audit = mockLogAuditEvent.mock.calls.find(([event]) => event.payload?.event === "changes_requested")![0];
    expect(audit.payload).not.toHaveProperty("from");
  });

  it("issue closed: moves a working task to the workflow's terminal state and reports it", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1" }]);
    mockTaskFindMany.mockResolvedValue([customTask("build")]);

    await handleIssuesEvent(issuePayload);

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "build", statusVersion: 0 },
      data: { status: "shipped", statusVersion: { increment: 1 }, ...CLEARED_CLAIMS },
    });
    expect(mockSignalUpdateMany).toHaveBeenCalled();
    expect(mockLogAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.transitioned",
        payload: expect.objectContaining({ to: "shipped" }),
      }),
    );
  });

  it("issue closed: leaves a task already in the terminal state alone", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1" }]);
    mockTaskFindMany.mockResolvedValue([customTask("shipped")]);

    await handleIssuesEvent(issuePayload);

    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(mockSignalUpdateMany).not.toHaveBeenCalled();
  });

  it("issue closed: leaves a task in any terminal state alone, not only the first one", async () => {
    mockWorkflowFindUnique.mockResolvedValue({
      definition: {
        initialState: "open",
        states: [
          { name: "open", label: "Open", terminal: false },
          { name: "work", label: "Work", terminal: false },
          { name: "released", label: "Released", terminal: true },
          { name: "cancelled", label: "Cancelled", terminal: true },
        ],
        transitions: [
          { from: "open", to: "work" },
          { from: "work", to: "released" },
          { from: "work", to: "cancelled" },
        ],
      },
    });
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1" }]);
    mockTaskFindMany.mockResolvedValue([customTask("cancelled")]);

    await handleIssuesEvent(issuePayload);

    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(mockSignalUpdateMany).not.toHaveBeenCalled();
  });

  it("issue closed: leaves a backlog task alone even if the query returned it", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1" }]);
    mockTaskFindMany.mockResolvedValue([customTask("backlog")]);

    await handleIssuesEvent(issuePayload);

    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("PR merged (confirmation required): hands a working task to the review-like state, without acking signals", async () => {
    mockTaskFindMany.mockResolvedValue([customTask("build")]);

    await handlePullRequestEvent(prPayload);

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "build", statusVersion: 0 },
      data: { status: "qa", statusVersion: { increment: 1 } },
    });
    expect(mockSignalUpdateMany).not.toHaveBeenCalled();
  });

  it("PR merged (confirmation required): leaves a task in the review-like state for explicit approval", async () => {
    mockTaskFindMany.mockResolvedValue([customTask("qa")]);

    await handlePullRequestEvent(prPayload);

    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("PR merged (solo): moves the task to the terminal state and acks its signals", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", soloMode: true }]);
    mockTaskFindMany.mockResolvedValue([customTask("build")]);

    await handlePullRequestEvent(prPayload);

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "build", statusVersion: 0 },
      data: { status: "shipped", statusVersion: { increment: 1 }, ...CLEARED_CLAIMS },
    });
    expect(mockSignalUpdateMany).toHaveBeenCalledWith({
      where: { taskId: "task-1", acknowledgedAt: null, type: { not: "self_merge_notice" } },
      data: { acknowledgedAt: expect.any(Date) },
    });
    expect(mockLogAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ event: "pr_merged", from: "build", to: "shipped" }),
      }),
    );
  });

  it("resolves the project default workflow for a task without its own workflow", async () => {
    mockWorkflowFindFirst.mockResolvedValue({ definition: CUSTOM_VOCABULARY_DEFINITION });
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "qa", workflowId: null })]);

    await handlePullRequestReviewEvent(reviewPayload("changes_requested"));

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "qa", statusVersion: 0 },
      data: { status: "build", statusVersion: { increment: 1 }, ...CLEARED_REVIEW },
    });
  });
});

describe("webhook handlers on a four-state workflow with a free open -> review edge", () => {
  it("changes requested: a review task is not review-like in this graph, so it is left alone", async () => {
    mockWorkflowFindUnique.mockResolvedValue({ definition: OPEN_TO_REVIEW_DEFINITION });
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "review", workflowId: "wf-open-review" })]);

    await handlePullRequestReviewEvent({
      action: "submitted",
      repository: { full_name: "test/repo" },
      pull_request: { number: 42, title: "Fix bug", html_url: "https://github.com/test/repo/pull/42" },
      review: { state: "changes_requested", author_association: "COLLABORATOR", user: { login: "bob" }, html_url: "https://review" },
    });

    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    const audit = mockLogAuditEvent.mock.calls.find(([event]) => event.payload?.event === "changes_requested")![0];
    expect(audit.payload).not.toHaveProperty("from");
  });
});

// Handler level: a merged PR hands a task to the review-like state its current
// state has an edge to (the state a task_finish from there would target), and
// the compare-and-swap write and the audit payload carry that state.
describe("webhook PR merge on a workflow with several review-like states", () => {
  const prPayload = {
    action: "closed" as const,
    repository: { full_name: "test/repo" },
    pull_request: {
      number: 42,
      title: "Fix bug",
      body: null,
      html_url: "https://github.com/test/repo/pull/42",
      state: "closed" as const,
      merged: true,
      merged_by: { login: "merger" },
    },
  };
  const twoReviewTask = (status: string) => makeTask({ status, workflowId: "wf-two-review" });

  beforeEach(() => {
    mockWorkflowFindUnique.mockResolvedValue({ definition: TWO_REVIEW_DEFINITION });
  });

  it.each([
    ["a", "r1"],
    ["b", "r2"],
    ["open", "r1"],
  ])("a task in %s is handed to %s: CAS write and audit payload agree", async (from, to) => {
    mockTaskFindMany.mockResolvedValue([twoReviewTask(from)]);

    await handlePullRequestEvent(prPayload);

    expect(mockTaskUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: from, statusVersion: 0 },
      data: { status: to, statusVersion: { increment: 1 } },
    });
    expect(mockSignalUpdateMany).not.toHaveBeenCalled();
    expect(mockLogAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "task.transitioned",
        payload: expect.objectContaining({ event: "pr_merged", from, to }),
      }),
    );
  });

  it("a task already in a review-like state of the workflow is left alone", async () => {
    mockTaskFindMany.mockResolvedValue([twoReviewTask("r2")]);

    await handlePullRequestEvent(prPayload);

    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(mockLogAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ event: "pr_merged", from: "r2", to: "r2" }) }),
    );
  });

  it("solo project (AUTONOMOUS): the terminal state wins over the reachable review state", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "proj-1", soloMode: true }]);
    mockTaskFindMany.mockResolvedValue([twoReviewTask("b")]);

    await handlePullRequestEvent(prPayload);

    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "b", statusVersion: 0 },
      data: { status: "shipped", statusVersion: { increment: 1 }, ...CLEARED_CLAIMS },
    });
  });
});

describe("legacy webhook handlers match the bound repo case-insensitively", () => {
  // GitHub sends `repository.full_name` in the repo's own case while
  // `project.githubRepo` keeps whatever case the operator bound the project with
  // (`Owner/Repo` on the project against a delivery for `owner/repo`), so a
  // project lookup that compares the two case-sensitively matches no project and
  // the whole delivery does nothing. prisma is mocked here, so the mock never
  // evaluates `mode`: each handler's own lookup is pinned on the `where` it
  // passes, together with the effect the matched project unlocks.
  const REPO = { equals: "owner/repo", mode: "insensitive" };
  const boundRepos = () =>
    mockProjectFindMany.mock.calls.map(([arg]) => (arg as { where: { githubRepo: unknown } }).where.githubRepo);

  it("issues.opened: matches the bound project case-insensitively and creates the task", async () => {
    await handleIssuesEvent({
      action: "opened",
      repository: { full_name: "owner/repo" },
      issue: { number: 7, title: "Something", body: "Details", html_url: "https://github.com/owner/repo/issues/7", state: "open" },
    });

    expect(boundRepos()).toEqual([REPO]);
    expect(mockTaskCreate).toHaveBeenCalledWith({
      data: { projectId: "proj-1", title: "[GH #7] Something", description: "Details", status: "open" },
    });
  });

  it("issues.opened: LIKE-escapes the repo name so my_repo cannot select a project bound to my-repo", async () => {
    await handleIssuesEvent({
      action: "opened",
      repository: { full_name: "acme/my_repo" },
      issue: { number: 7, title: "Something", body: "Details", html_url: "https://github.com/acme/my_repo/issues/7", state: "open" },
    });

    expect(boundRepos()).toEqual([{ equals: "acme/my\\_repo", mode: "insensitive" }]);
  });

  it("pull_request merged: matches the bound project case-insensitively and transitions the task", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "in_progress" })]);

    await handlePullRequestEvent({
      action: "closed",
      repository: { full_name: "owner/repo" },
      pull_request: {
        number: 42,
        title: "Fix bug",
        body: null,
        html_url: "https://github.com/owner/repo/pull/42",
        state: "closed",
        merged: true,
        merged_by: { login: "merger" },
        head: { ref: "fix/bug", repo: { full_name: "owner/repo" } },
      },
    });

    expect(boundRepos()).toEqual([REPO]);
    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "in_progress", statusVersion: 0 },
      data: { status: "review", statusVersion: { increment: 1 } },
    });
  });

  it("pull_request_review submitted: matches the bound project case-insensitively and runs the review path", async () => {
    mockTaskFindMany.mockResolvedValue([makeTask({ status: "review" })]);

    await handlePullRequestReviewEvent({
      action: "submitted",
      repository: { full_name: "owner/repo" },
      pull_request: { number: 42, title: "Fix bug", html_url: "https://github.com/owner/repo/pull/42" },
      review: { state: "changes_requested", author_association: "COLLABORATOR", user: { login: "bob" }, html_url: "https://review" },
    });

    expect(boundRepos()).toEqual([REPO]);
    expect(mockTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: "review", statusVersion: 0 },
      data: { status: "in_progress", statusVersion: { increment: 1 }, ...CLEARED_REVIEW },
    });
    expect(mockCommentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ content: expect.stringContaining("Changes requested by bob") }),
    });
  });
});
