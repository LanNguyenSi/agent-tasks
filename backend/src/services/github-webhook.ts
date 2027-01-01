/**
 * GitHub Webhook Handler
 *
 * Processes incoming GitHub webhook events to sync repo data:
 * - push: update last sync timestamp
 * - issues.opened → create task
 * - issues.closed → transition task to done
 * - pull_request.opened → backfill PR fields on matching tasks
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { logAuditEvent } from "./audit.js";
import { acknowledgeSignalsForTask } from "./signal.js";
import { emitTaskAvailableSignal } from "./task-signal.js";
import { createInitialStatus } from "./task-status-input.js";
import { STATUS_VERSION_BUMP, taskStatusVersionWhere } from "./task-status-cas.js";
import { logger } from "../lib/logger.js";
import { githubRepoEqualsInsensitive } from "../lib/github-repo-match.js";
import {
  GovernanceMode,
  resolveGovernanceMode,
  type GovernanceFlagsLike,
} from "../lib/governance-mode.js";
import {
  BACKLOG_STATE,
  defaultWorkflowDefinition,
  isReviewState,
  isTerminalState,
  reachableReviewState,
  requestChangesTarget,
  resolveEffectiveDefinition,
  reviewStates,
  terminalStates,
  type WorkflowDefinitionShape,
} from "./default-workflow.js";
import { taskStatusByWorkflow } from "./workflow-status-filter.js";
import { clearAllClaims, clearReview, reviewReturnRelease, workReleasedPayload, type WorkClaim } from "./task-claim-fields.js";
import { clearPinOnReopen, clearReviewPin } from "./review-pin.js";
import { isTrustedReviewer, ownRepoHeadBranch } from "./github-webhook-trust.js";
import { judgePrLink, prLinkReposWhere } from "./pr-fields.js";
import { samePullRequest } from "./gates/pr-url.js";

export type GitHubWebhookEvent = "push" | "issues" | "pull_request" | "pull_request_review" | "ping";

export interface GitHubIssuePayload {
  action: "opened" | "closed" | "reopened" | "edited";
  issue: {
    number: number;
    title: string;
    body: string | null;
    html_url: string;
    state: "open" | "closed";
  };
  repository: { full_name: string };
}

export interface GitHubPullRequestPayload {
  action: "opened" | "closed" | "reopened";
  pull_request: {
    number: number;
    title: string;
    body: string | null;
    html_url: string;
    state: "open" | "closed";
    merged: boolean;
    merged_by?: { login: string } | null;
    head?: GitHubPullRequestHead;
  };
  repository: { full_name: string };
}

/** The head of a pull request; `repo` is null when the source repository was deleted. */
export interface GitHubPullRequestHead {
  ref?: string;
  repo?: { full_name?: string } | null;
}

export interface GitHubPullRequestReviewPayload {
  action: "submitted" | "edited" | "dismissed";
  review: {
    state: "approved" | "changes_requested" | "commented" | "dismissed";
    user: { login: string; id?: number };
    author_association?: string;
    html_url: string;
  };
  pull_request: {
    number: number;
    title: string;
    html_url: string;
    head?: GitHubPullRequestHead;
  };
  repository: { full_name: string };
}

/**
 * Find tasks bound to a PR within a project.
 *
 * Matching strategy (priority order per ADR 0014):
 *   1. prNumber field  — strongest, set by agents or webhook; counted only
 *      for tasks whose PR is in the delivery's repo (`taskPrRepoScope`)
 *   2. prUrl field     — set by agents or webhook
 *   3. branchName      — matches head branch from PR payload
 *   4. title pattern   — legacy fallback ([PR #N]); never a task the issue
 *      handler titled (`[GH #N] ...`)
 *
 * Results are deduplicated and ordered by match strength.
 * Only non-done, non-backlog tasks are returned (idempotency, and — v1
 * backlog gate — an unpromoted backlog task must never be moved by a webhook
 * event; only an operator promotion (PATCH backlog->open) takes it out of
 * backlog).
 */
export interface PrBindingHint {
  prNumber: number;
  prUrl?: string;
  headBranch?: string;
}

/**
 * Where-fragment for the tasks of one project that a webhook event may still
 * move: not in a terminal state of the task's own workflow, and never in
 * `backlog`.
 */
async function openTaskStatusFilter(projectId: string): Promise<Prisma.TaskWhereInput> {
  const notTerminal = await taskStatusByWorkflow(prisma, {
    kind: "terminal",
    match: "notIn",
    scope: { projectId },
  });
  return { status: { not: BACKLOG_STATE }, AND: [notTerminal] };
}

/**
 * Where-fragment for the tasks whose PR lives in `repoFullName`: the task's
 * `deliverableRepo` when set, otherwise the project's own repo (the repo the
 * webhook delivery was matched to the project by, so `deliverableRepo: null`
 * always qualifies). PR numbers repeat across repos and one project can hold
 * tasks delivering into several of them, so a bare `prNumber` match would let
 * a delivery from repo A move the task bound to PR #N in repo B. The compare is
 * case-insensitive and literal (see `githubRepoEqualsInsensitive`).
 */
function taskPrRepoScope(repoFullName: string): Prisma.TaskWhereInput {
  return { OR: [{ deliverableRepo: null }, { deliverableRepo: githubRepoEqualsInsensitive(repoFullName) }] };
}

export async function findTasksByPr(projectId: string, hint: PrBindingHint, repoFullName: string) {
  const { prNumber, prUrl, headBranch } = hint;

  // The task's own workflow decides which statuses are terminal, so the
  // filter is built per workflow (see workflow-status-filter.ts); `backlog`
  // stays excluded for every workflow. The decide functions that run on the
  // fresh row (`writeWebhookStatus`) remain the safety net.
  const open = await openTaskStatusFilter(projectId);

  // Run all matching strategies in parallel
  const queries = [
    // 1. prNumber (strongest), only for tasks whose PR is in the delivery's repo
    prisma.task.findMany({
      where: { projectId, prNumber, ...taskPrRepoScope(repoFullName), ...open },
    }),
    // 2. prUrl
    prUrl
      ? prisma.task.findMany({
          where: { projectId, prUrl, ...open },
        })
      : Promise.resolve([]),
    // 3. branchName, scoped to the delivery's repo like the prNumber arm: a
    // branch name is reusable across repos
    headBranch
      ? prisma.task.findMany({
          where: { projectId, branchName: headBranch, ...taskPrRepoScope(repoFullName), ...open },
        })
      : Promise.resolve([]),
    // 4. title pattern (legacy fallback), repo-scoped for the same reason. A
    // title the issue handler built carries the issue's own text, which never
    // binds a task to a pull request.
    prisma.task.findMany({
      where: {
        projectId,
        title: { contains: `[PR #${prNumber}]` },
        NOT: { title: { startsWith: "[GH #" } },
        ...taskPrRepoScope(repoFullName),
        ...open,
      },
    }),
  ];

  const [byNumber, byUrl, byBranch, byTitle] = await Promise.all(queries);

  // Deduplicate, preserving priority order
  const seen = new Set<string>();
  return [...byNumber, ...byUrl, ...byBranch, ...byTitle].filter((t) => {
    if (seen.has(t.id)) return false;
    seen.add(t.id);
    return true;
  });
}

/**
 * True when the project has a task bound to the PR that `findTasksByPr` leaves
 * out because it is already terminal or still in `backlog`. A merged-PR
 * delivery for such a task is the normal echo of a merge agent-tasks did
 * itself (or of a task that was closed by hand), not a delivery that matched
 * nothing, so the unmatched-merge diagnostics must not fire for it.
 *
 * Only the strong bindings count: the exact PR URL, and the PR number when
 * the task's PR lives in the delivery's repo. A project can hold a task whose
 * PR belongs to another repo (`deliverableRepo`), and PR numbers repeat across
 * repos, so the number arm needs `deliverableRepo` unset (the PR is then in the
 * project's own repo) or equal to the delivery's repo, case-insensitively. A
 * branch name or a `[PR #N]` title is reusable (a later PR can reuse a branch
 * name that an earlier, finished task carried), so those would hide a real
 * `no_task`.
 */
async function hasUnopenedTaskForPr(projectId: string, hint: PrBindingHint, repoFullName: string): Promise<boolean> {
  const { prNumber, prUrl } = hint;
  const rows = await prisma.task.findMany({
    where: {
      projectId,
      OR: [
        { prNumber, ...taskPrRepoScope(repoFullName) },
        ...(prUrl ? [{ prUrl }] : []),
      ],
    },
    select: { id: true },
    take: 1,
  });
  return rows.length > 0;
}

/**
 * A merged-PR delivery that moved nothing because no project or no task
 * matched it. The delivery is acknowledged with 200 before dispatch, so
 * without this line (and the audit row) an operator sees a green delivery and
 * a task that did not move, with no trace of why. `reason` says which
 * lookup came up empty: `no_project` (the repo is bound to no project, often
 * an App installation or `githubRepo` that does not cover the repo) or
 * `no_task` (a project is bound but no open task carries the PR).
 */
async function reportUnmatchedMerge(input: {
  repo: string;
  prNumber: number;
  reason: "no_project" | "no_task";
  projectId?: string;
}): Promise<void> {
  logger.warn(
    {
      component: "github-webhook",
      event: "pr_merged_unmatched",
      repo: input.repo,
      prNumber: input.prNumber,
      reason: input.reason,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    },
    input.reason === "no_project"
      ? "merged pull request matched no project: the repo is not bound to any project's githubRepo"
      : "merged pull request matched no open task of the bound project",
  );
  await logAuditEvent({
    action: "task.reviewed",
    ...(input.projectId ? { projectId: input.projectId } : {}),
    payload: {
      source: "github_webhook",
      event: "pr_merged_unmatched",
      pr_number: input.prNumber,
      repo: input.repo,
      reason: input.reason,
    },
  });
}

/** How many times a webhook write re-reads and re-decides after losing a race. */
const WEBHOOK_WRITE_ATTEMPTS = 3;

interface WebhookStatusRow extends WorkClaim {
  id: string;
  projectId: string;
  status: string;
  statusVersion: number;
}

/**
 * The outcome of `writeWebhookStatus`: `written` is true when this call moved
 * the task; `from` is the status the row had when the decision was taken (the
 * one that was written over when `written`, otherwise the last one seen);
 * `to` is the status written, or null when nothing was written.
 */
interface WebhookStatusWrite {
  written: boolean;
  from: string;
  to: string | null;
}

/**
 * Compare-and-swap status write for the legacy webhook handlers. A handler
 * decides a target from the status of the row it read (`decide`, null for
 * "no transition") and the write lands only while the row still has that
 * status and status version, so a concurrent writer (an approval, a finish, an
 * admin write) between the read and the write is not written over.
 *
 * A webhook delivery is at-most-once and reports a fact that already happened
 * on GitHub, so a lost write is not answered with an error: the row is read
 * again and the decision is taken again against it (a task another writer
 * already moved to the target simply needs no transition). After
 * `WEBHOOK_WRITE_ATTEMPTS` lost races the write is given up with a
 * warning and `written: false`.
 *
 * A write into a terminal state of `definition` (the task's effective
 * workflow) also clears the work claim and the review claim, like the finish
 * and approve paths: the task is over, and a claim left on it would count as
 * an active claim again once its workflow stops treating that status as
 * terminal. A write out of a review-like state into a non-terminal one clears
 * the review claim and the record of the reviewed head, like request_changes:
 * the work claim stays, except on the way back to the initial state, where it
 * is released (`reviewReturnRelease`) on the condition that it is still the one
 * the row was read with, and audited as `task.released`. A write that reopens
 * an abandoned task drops that record and the recorded merge.
 */
async function writeWebhookStatus(
  task: WebhookStatusRow,
  definition: WorkflowDefinitionShape,
  decide: (status: string) => string | null,
): Promise<WebhookStatusWrite> {
  let current: WebhookStatusRow = task;
  for (let attempt = 0; attempt < WEBHOOK_WRITE_ATTEMPTS; attempt++) {
    const target = decide(current.status);
    if (target === null || target === current.status) {
      return { written: false, from: current.status, to: null };
    }
    const returned = reviewReturnRelease(definition, current.status, target, current);
    const released = isTerminalState(definition, target)
      ? clearAllClaims
      : isReviewState(definition, current.status)
        ? { ...clearReview, ...clearReviewPin, ...returned?.data }
        : clearPinOnReopen(definition, current.status, target);
    const result = await prisma.task.updateMany({
      where: { id: current.id, ...taskStatusVersionWhere(current), ...returned?.where },
      data: { status: target, ...STATUS_VERSION_BUMP, ...released },
    });
    if (result.count === 1) {
      const payload = returned && workReleasedPayload(current, "webhook", "github_webhook");
      if (payload) {
        await logAuditEvent({ action: "task.released", projectId: current.projectId, taskId: current.id, payload });
      }
      return { written: true, from: current.status, to: target };
    }
    const fresh = await prisma.task.findUnique({
      where: { id: task.id },
      select: { id: true, projectId: true, status: true, statusVersion: true, claimedByUserId: true, claimedByAgentId: true },
    });
    if (!fresh) return { written: false, from: current.status, to: null };
    current = fresh;
  }
  logger.warn(
    { component: "github-webhook", taskId: task.id, status: current.status },
    "webhook status write lost its compare-and-swap repeatedly; task left as is",
  );
  return { written: false, from: current.status, to: null };
}

type MatchedTask = Awaited<ReturnType<typeof findTasksByPr>>[number];

/**
 * The empty PR fields of `task` that an opened pull request fills. A URL is
 * filled only when the pair it leaves passes the link rule (`judgePrLink`), so
 * not next to the stored number of another pull request; a number is filled on
 * its own only when the stored URL names this pull request, and a branch name
 * only when the stored link and number are empty or name it too.
 */
function prBackfill(
  task: MatchedTask,
  project: { githubRepo: string | null },
  pr: { prNumber: number; prUrl: string; headBranch?: string },
): { prNumber?: number; prUrl?: string; branchName?: string } {
  const updates: { prNumber?: number; prUrl?: string; branchName?: string } = {};
  if (!task.prUrl) {
    const link = judgePrLink(
      { ...task, project },
      { prUrl: pr.prUrl, prNumber: task.prNumber || pr.prNumber },
      { repeated: "derive" },
    );
    if (link.ok) Object.assign(updates, link.fields);
  } else if (!task.prNumber && samePullRequest(task.prUrl, pr.prUrl)) {
    updates.prNumber = pr.prNumber;
  }
  const namesThisPr =
    (!task.prUrl || samePullRequest(task.prUrl, pr.prUrl)) && (!task.prNumber || task.prNumber === pr.prNumber);
  if (!task.branchName && pr.headBranch && namesThisPr) updates.branchName = pr.headBranch;
  return updates;
}

/**
 * Backfills the PR fields of one matched task. The write lands only while the
 * fields and the repositories are still as read; after a lost race the project
 * and the task are looked up again, with the same match rules, and the fields
 * are decided again, so the audit row names the values the write really
 * replaced. A project that no longer names the delivery's repository ends it.
 */
async function backfillPrFields(
  project: { id: string; githubRepo: string | null },
  matched: MatchedTask,
  pr: { prNumber: number; prUrl: string; headBranch?: string },
  repoFullName: string,
): Promise<void> {
  let bound = project;
  let task: MatchedTask | undefined = matched;
  for (let attempt = 0; attempt < WEBHOOK_WRITE_ATTEMPTS && task; attempt++) {
    const updates = prBackfill(task, bound, pr);
    if (Object.keys(updates).length === 0) return;
    const written = await prisma.task.updateMany({
      where: {
        id: task.id,
        branchName: task.branchName,
        prUrl: task.prUrl,
        prNumber: task.prNumber,
        ...prLinkReposWhere({ deliverableRepo: task.deliverableRepo, project: bound }),
      },
      data: updates,
    });
    if (written.count === 1) {
      // Same field names as the submit-pr route's audit row.
      const filled = { ...task, ...updates };
      await logAuditEvent({
        action: "task.pr_submitted",
        projectId: project.id,
        taskId: task.id,
        payload: {
          source: "github_webhook",
          event: "pr_opened",
          branchName: filled.branchName,
          prUrl: filled.prUrl,
          prNumber: filled.prNumber,
          previousBranchName: task.branchName,
          previousPrUrl: task.prUrl,
          previousPrNumber: task.prNumber,
        },
      });
      return;
    }
    const current = await prisma.project.findFirst({
      where: { id: project.id, githubRepo: githubRepoFilter(repoFullName) },
      select: { id: true, githubRepo: true },
    });
    if (!current) return;
    bound = current;
    task = (await findTasksByPr(project.id, pr, repoFullName)).find((found) => found.id === matched.id);
  }
  if (task) {
    logger.warn(
      { component: "github-webhook", taskId: task.id },
      "webhook PR field backfill lost its conditional write repeatedly; task left as is",
    );
  }
}

/** Add a webhook timeline comment to a task */
async function addTimelineComment(taskId: string, message: string) {
  await prisma.comment.create({
    data: { taskId, content: `[webhook] ${message}` },
  });
}

// Ephemeral per-process key for the length-independent constant-time compare
// below. It only needs to be unknown to the attacker (so the attacker can't
// precompute either side's digest); it does not need to persist or rotate.
const HMAC_COMPARE_KEY = randomBytes(32);

/**
 * Constant-time string equality that does not branch on length. Both inputs
 * are re-HMAC'd under an ephemeral key to a fixed 32-byte digest before
 * timingSafeEqual, so a length mismatch produces unequal digests in constant
 * time instead of an early return (which would leak whether the candidate is
 * the right length). Mirrors the double-HMAC verification pattern.
 *
 * The timing property is not unit-testable (a plain `a === b` would pass the
 * behavioral tests), so keep the timingSafeEqual call intact on any refactor.
 */
function constantTimeEqual(a: string, b: string): boolean {
  const ha = createHmac("sha256", HMAC_COMPARE_KEY).update(a).digest();
  const hb = createHmac("sha256", HMAC_COMPARE_KEY).update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Verify the GitHub webhook signature */
export function verifyWebhookSignature(
  payload: string,
  signature: string | null,
  secret: string,
): boolean {
  if (!signature) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
  return constantTimeEqual(expected, signature);
}

/**
 * The `githubRepo` filter the legacy `issues`, `pull_request` and
 * `pull_request_review` handlers select their linked projects with.
 *
 * Matched case-insensitively: GitHub sends `repository.full_name` in the case
 * of the repo's own name, while `project.githubRepo` keeps whatever case the
 * operator pasted, so an exact match silently linked the delivery to no project
 * and every merge did nothing. The value is LIKE-escaped (`_` and `%` match
 * only themselves, see lib/github-repo-match.ts), so a delivery for
 * `acme/my_repo` never selects a project bound to `acme/my-repo`. The stored
 * value must still be exactly `owner/repo` (no trimming, no clone URL), and
 * the `push` sync lookup (`updateProjectSyncAt`) keeps its exact match.
 */
function githubRepoFilter(repoFullName: string): Prisma.ProjectWhereInput["githubRepo"] {
  return githubRepoEqualsInsensitive(repoFullName);
}

/** Process a GitHub issues event — create or transition tasks */
export async function handleIssuesEvent(payload: GitHubIssuePayload): Promise<void> {
  const repoFullName = payload.repository.full_name;

  // Find all projects linked to this repo
  const projects = await prisma.project.findMany({
    where: { githubRepo: githubRepoFilter(repoFullName) },
    select: { id: true, teamId: true },
  });

  if (projects.length === 0) return;

  for (const project of projects) {
    if (payload.action === "opened") {
      // Create a new task for the opened issue, in the initial state of the
      // project's default workflow (`open` in the built-in one). Each linked
      // project resolves its own.
      const task = await prisma.task.create({
        data: {
          projectId: project.id,
          title: `[GH #${payload.issue.number}] ${payload.issue.title}`,
          description: payload.issue.body ?? undefined,
          status: await createInitialStatus(prisma, project.id, undefined),
        },
      });

      await logAuditEvent({
        action: "task.created",
        projectId: project.id,
        taskId: task.id,
        payload: { source: "github_webhook", issue_number: payload.issue.number },
      });

      // The new task is claimable from its initial state: tell the claim-eligible
      // agents of the team. Best effort, as for every other creator: a failed
      // signal must not abort the other linked projects of this delivery.
      try {
        await emitTaskAvailableSignal(task.id, project.id, "webhook", "GitHub");
      } catch (err) {
        logger.warn({ component: "github-webhook", taskId: task.id, err }, "task_available signal for a webhook-created task failed");
      }
    } else if (payload.action === "closed") {
      // Find and close tasks that match this issue. v1 backlog gate: an
      // unpromoted backlog task must never be moved by a webhook event, so
      // it is excluded here the same way findTasksByPr excludes it below.
      // The status filter follows each task's own workflow, as in findTasksByPr.
      const tasks = await prisma.task.findMany({
        where: {
          projectId: project.id,
          title: { contains: `[GH #${payload.issue.number}]` },
          ...(await openTaskStatusFilter(project.id)),
        },
      });

      for (const task of tasks) {
        const definition = await resolveEffectiveDefinition(task, prisma);
        // Re-decided against the fresh row after a lost race: a task another
        // writer already finished (or demoted to backlog) is left alone.
        const moved = await writeWebhookStatus(task, definition, (status) =>
          isTerminalState(definition, status) || status === BACKLOG_STATE
            ? null
            : (terminalStates(definition)[0] ?? null),
        );
        if (!moved.written) continue;
        await acknowledgeSignalsForTask(task.id);
        await logAuditEvent({
          action: "task.transitioned",
          projectId: project.id,
          taskId: task.id,
          payload: { source: "github_webhook", issue_number: payload.issue.number, to: moved.to },
        });
      }
    }
  }
}

/**
 * Decide the post-merge status for a task when a webhook reports its PR
 * was merged. Returns null to mean "no transition" (idempotent or explicit
 * approval still required).
 *
 * The states are read from `definition`, the task's effective workflow
 * (default: the built-in four-state workflow, where the terminal state is
 * `done` and the review state is `review`).
 *
 * - AUTONOMOUS → always target the first terminal state (preserves ADR-0010
 *   auto-merge semantics).
 * - AWAITS_CONFIRMATION / REQUIRES_DISTINCT_REVIEWER (any workflow):
 *     - a review-like or terminal state → no transition (explicit approval
 *       required).
 *     - anything else (open/in_progress) → the first review-like state with
 *       a direct edge from the current state (the same pick as a work-claim
 *       `task_finish`, `reachableReviewState`); with no such edge the
 *       workflow-wide first review-like state; null when the workflow has
 *       none.
 *
 * Custom workflows get no terminal carve-out here. A confirmation-required
 * project must keep its review gate on a webhook merge regardless of
 * workflow: the old carve-out let custom-workflow non-solo projects
 * auto-complete and silently bypass the review gate that default-workflow
 * non-solo projects get.
 *
 * `backlog` short-circuits the same way a terminal state does, regardless of
 * governance mode: an unpromoted backlog task leaves backlog only through an
 * operator's explicit PATCH promotion, never through a webhook-observed PR
 * merge. (findTasksByPr already excludes backlog tasks from its query, so in
 * practice this branch is a defense-in-depth backstop for any caller that
 * looks up currentStatus another way.)
 */
export function pickMergeTargetStatus(input: {
  project: GovernanceFlagsLike;
  currentStatus: string;
  definition?: WorkflowDefinitionShape;
}): string | null {
  const { project, currentStatus } = input;
  const definition = input.definition ?? defaultWorkflowDefinition();
  if (isTerminalState(definition, currentStatus)) return null;
  if (currentStatus === BACKLOG_STATE) return null;
  if (resolveGovernanceMode(project) === GovernanceMode.AUTONOMOUS) {
    return terminalStates(definition)[0] ?? null;
  }
  if (isReviewState(definition, currentStatus)) return null;
  // The first review-like state the task's current state has a direct edge
  // to (the state a task_finish from here would target); with no such edge
  // the workflow-wide first review-like state, as before.
  return reachableReviewState(definition, currentStatus) ?? reviewStates(definition)[0] ?? null;
}

/** Process a GitHub pull_request event — per review-automation-policy.md */
export async function handlePullRequestEvent(payload: GitHubPullRequestPayload): Promise<void> {
  const repoFullName = payload.repository.full_name;

  const projects = await prisma.project.findMany({
    where: { githubRepo: githubRepoFilter(repoFullName) },
    select: {
      id: true,
      githubRepo: true,
      soloMode: true,
      requireDistinctReviewer: true,
      governanceMode: true,
    },
  });

  if (projects.length === 0) {
    if (payload.action === "closed" && payload.pull_request.merged) {
      await reportUnmatchedMerge({
        repo: repoFullName,
        prNumber: payload.pull_request.number,
        reason: "no_project",
      });
    }
    return;
  }

  const prNumber = payload.pull_request.number;
  const hint: PrBindingHint = {
    prNumber,
    prUrl: payload.pull_request.html_url,
    headBranch: ownRepoHeadBranch(payload.pull_request.head, repoFullName),
  };

  // A merged delivery is "unmatched" only when no bound project matched it:
  // the open-task lookup (or the echo of an earlier merge) of any one project
  // accounts for the merge, so the bound projects stay silent. Same rule as
  // the grounding webhook service. The lookups are done once, up front.
  const mergedTasks = new Map<string, Awaited<ReturnType<typeof findTasksByPr>>>();
  let mergeHandled = false;
  if (payload.action === "closed" && payload.pull_request.merged) {
    for (const project of projects) {
      const found = await findTasksByPr(project.id, hint, repoFullName);
      mergedTasks.set(project.id, found);
      if (found.length > 0 || (await hasUnopenedTaskForPr(project.id, hint, repoFullName))) mergeHandled = true;
    }
  }

  for (const project of projects) {
    if (payload.action === "opened") {
      // Backfill binding fields on existing tasks; do NOT create new tasks.
      // Task creation is a deliberate agent/human action, not a webhook side effect.
      const existing = await findTasksByPr(project.id, hint, repoFullName);
      if (existing.length > 0) {
        for (const task of existing) {
          await backfillPrFields(
            project,
            task,
            { prNumber, prUrl: payload.pull_request.html_url, headBranch: hint.headBranch },
            repoFullName,
          );
          await addTimelineComment(task.id, `PR #${prNumber} opened: ${payload.pull_request.html_url}`);
        }
      } else {
        // No matching task — log but do not create a task
        await logAuditEvent({
          action: "task.reviewed",
          projectId: project.id,
          payload: { source: "github_webhook", event: "pr_opened_unmatched", pr_number: prNumber },
        });
      }
    } else if (payload.action === "closed") {
      const tasks = mergedTasks.get(project.id) ?? (await findTasksByPr(project.id, hint, repoFullName));

      if (payload.pull_request.merged) {
        // Policy: PR merged → terminal state (AUTONOMOUS) OR → review-like
        // state (confirmation-required, pre-review state), regardless of
        // workflow (custom workflows get no terminal carve-out; see
        // pickMergeTargetStatus).
        //
        // Rationale: AUTONOMOUS projects skip review by design (ADR-0010). For
        // confirmation-required projects the review state is a real gate —
        // merging the PR on GitHub should hand the task off for explicit
        // approval via task_finish({ outcome: "approve" }), not terminate it
        // silently.
        //
        // The target comes from the task's effective workflow definition, so
        // it is always a state of that workflow; a workflow without a
        // review-like state gets no confirmation-required transition.
        const mergedBy = payload.pull_request.merged_by?.login ?? "unknown";
        if (!mergeHandled) {
          await reportUnmatchedMerge({
            repo: repoFullName,
            prNumber,
            reason: "no_task",
            projectId: project.id,
          });
        }
        for (const task of tasks) {
          const definition = await resolveEffectiveDefinition(task, prisma);
          const moved = await writeWebhookStatus(task, definition, (currentStatus) =>
            pickMergeTargetStatus({ project, currentStatus, definition }),
          );
          if (moved.written && moved.to !== null && isTerminalState(definition, moved.to)) {
            await acknowledgeSignalsForTask(task.id);
          }
          await addTimelineComment(task.id, `PR #${prNumber} merged by ${mergedBy}`);
          await logAuditEvent({
            action: "task.transitioned",
            projectId: project.id,
            taskId: task.id,
            payload: {
              source: "github_webhook",
              event: "pr_merged",
              pr_number: prNumber,
              merged_by: mergedBy,
              from: moved.from,
              to: moved.to ?? moved.from,
            },
          });
        }
      } else {
        // Policy: closed without merge → no transition, timeline entry only
        for (const task of tasks) {
          await addTimelineComment(task.id, `PR #${prNumber} closed without merge`);
          await logAuditEvent({
            action: "task.reviewed",
            projectId: project.id,
            taskId: task.id,
            payload: { source: "github_webhook", event: "pr_closed", pr_number: prNumber },
          });
        }
      }
    }
  }
}

/** Process a GitHub pull_request_review event — per review-automation-policy.md */
export async function handlePullRequestReviewEvent(payload: GitHubPullRequestReviewPayload): Promise<void> {
  if (payload.action !== "submitted" && payload.action !== "dismissed") return;

  const repoFullName = payload.repository.full_name;
  const projects = await prisma.project.findMany({
    where: { githubRepo: githubRepoFilter(repoFullName) },
    select: { id: true, teamId: true },
  });
  if (projects.length === 0) return;

  const prNumber = payload.pull_request.number;
  const reviewer = payload.review.user.login;
  const reviewState = payload.action === "dismissed" ? "dismissed" : payload.review.state;
  const hint: PrBindingHint = {
    prNumber,
    prUrl: payload.pull_request.html_url,
    headBranch: ownRepoHeadBranch(payload.pull_request.head, repoFullName),
  };

  for (const project of projects) {
    const tasks = await findTasksByPr(project.id, hint, repoFullName);

    for (const task of tasks) {
      switch (reviewState) {
        case "approved": {
          // Policy: no auto-transition, timeline entry only
          await addTimelineComment(task.id, `Review approved by ${reviewer}`);
          await logAuditEvent({
            action: "task.reviewed",
            projectId: project.id,
            taskId: task.id,
            payload: { source: "github_webhook", event: "review_approved", reviewer, pr_number: prNumber },
          });
          break;
        }

        case "changes_requested": {
          // Policy: only a trusted reviewer's request moves a task; any other
          // is recorded on the timeline and changes nothing.
          if (!(await isTrustedReviewer(payload.review, project.teamId, prisma))) {
            await addTimelineComment(
              task.id,
              `Changes requested by ${reviewer} (not a counted reviewer, task not changed)`,
            );
            await logAuditEvent({
              action: "task.reviewed",
              projectId: project.id,
              taskId: task.id,
              payload: { source: "github_webhook", event: "changes_requested_not_counted", reviewer, pr_number: prNumber },
            });
            break;
          }

          // Policy: review-like state → the workflow's request-changes target
          const definition = await resolveEffectiveDefinition(task, prisma);
          const moved = await writeWebhookStatus(task, definition, (status) =>
            isReviewState(definition, status)
              ? (requestChangesTarget(definition, status) ?? null)
              : null,
          );
          await addTimelineComment(task.id, `Changes requested by ${reviewer}`);
          await logAuditEvent({
            action: "task.reviewed",
            projectId: project.id,
            taskId: task.id,
            payload: {
              source: "github_webhook",
              event: "changes_requested",
              reviewer,
              pr_number: prNumber,
              ...(moved.written ? { from: moved.from, to: moved.to } : {}),
            },
          });
          break;
        }

        case "commented": {
          await addTimelineComment(task.id, `Review comment by ${reviewer}`);
          await logAuditEvent({
            action: "task.reviewed",
            projectId: project.id,
            taskId: task.id,
            payload: { source: "github_webhook", event: "review_commented", reviewer, pr_number: prNumber },
          });
          break;
        }

        case "dismissed": {
          await addTimelineComment(task.id, `Review dismissed for ${reviewer}`);
          await logAuditEvent({
            action: "task.reviewed",
            projectId: project.id,
            taskId: task.id,
            payload: { source: "github_webhook", event: "review_dismissed", reviewer, pr_number: prNumber },
          });
          break;
        }
      }
    }
  }
}

/**
 * Claim a GitHub webhook delivery by its X-GitHub-Delivery id.
 *
 * Returns true if the delivery is new and the caller should process it.
 * Returns false if the row already exists (P2002 unique violation), meaning
 * this is a duplicate redelivery and the caller should skip processing.
 * Any other error propagates — the route fails closed (5xx) so the delivery
 * is not dispatched without a dedup guarantee.
 *
 * Semantics are at-most-once: a claimed delivery is never released, so a
 * delivery whose dispatch fails is NOT auto-reprocessed. This is deliberate —
 * the webhook handlers (addTimelineComment, transitions, audit writes) are not
 * idempotent, so re-running a partially-applied handler would double-apply the
 * side effects this dedup exists to prevent. A failed dispatch is logged for
 * operator follow-up instead.
 */
export async function claimWebhookDelivery(deliveryId: string, event: string): Promise<boolean> {
  try {
    await prisma.webhookDelivery.create({ data: { deliveryId, event } });
    return true;
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return false;
    }
    throw e;
  }
}

/** Update project sync timestamp */
export async function updateProjectSyncAt(githubRepo: string): Promise<void> {
  await prisma.project.updateMany({
    where: { githubRepo },
    data: { githubSyncAt: new Date() },
  });
}
