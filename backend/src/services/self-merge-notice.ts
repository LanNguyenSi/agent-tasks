/**
 * Self-Merge Notice Signal
 *
 * When a project opts out of `requireDistinctReviewer` but is NOT soloMode,
 * the intended governance model is "async human-in-the-loop": agents may
 * end their own work, but every human team member gets a signal so it is
 * visible without blocking the flow. Without this notification, the middle
 * tier `(soloMode: false, requireDistinctReviewer: false)` is behaviorally
 * indistinguishable from `soloMode: true` — which defeats the point of
 * having a flag for it.
 *
 * The task routes that can move a task into a final state call this module
 * with the task as it was before the write (the write clears the claims);
 * whether the step is reported is decided here (`selfMergeNoticeFor`). The
 * GitHub webhook handlers end tasks without a notice.
 *
 * A notice is reported:
 *
 *   - only in `AWAITS_CONFIRMATION` (`soloMode` projects emit nothing by
 *     design, and `REQUIRES_DISTINCT_REVIEWER` blocks self-approval and
 *     self-merge upstream),
 *   - only when the task ends in a final state other than `abandoned`,
 *   - a merge of the task's pull request is reported whoever ran it,
 *   - any other step is reported when it moves a task from a non-final state
 *     and either it is an unforced move out of the initial state or a work
 *     state (work on the task, which records its actor as a worker), or the
 *     actor is not shown to be someone who did not work on it.
 *
 * Recipients: every human team member (ADMIN, HUMAN_MEMBER, REVIEWER).
 * We don't narrow to reviewer/admin here because the whole point is broad
 * visibility — anyone on the team should be able to see what their agents
 * are doing. Agents are excluded: they already saw the step, and this
 * signal is specifically a human-notification channel.
 */
import { prisma } from "../lib/prisma.js";
import { logAuditEvent } from "./audit.js";
import { createSignals, type SignalContext } from "./signal.js";
import { isReviewState, isTerminalState, type WorkflowDefinitionShape } from "./default-workflow.js";
import { isShownDistinctFromWorkers, type WorkActorsTask } from "./review-gate.js";
import type { Actor } from "../types/auth.js";
import { logger } from "../lib/logger.js";
import {
  GovernanceMode,
  resolveGovernanceMode,
  type GovernanceFlagsLike,
} from "../lib/governance-mode.js";

/** Which code path ended the task. */
export type SelfMergeNoticeVia =
  | "task_merge"
  | "github_pr_merge"
  | "webhook_pr_merged"
  | "task_finish_auto_merge"
  | "task_finish"
  | "task_review"
  | "task_transition"
  | "task_patch";

/** The paths on which the step merged the task's pull request. */
const MERGE_PATHS: ReadonlySet<SelfMergeNoticeVia> = new Set([
  "task_merge",
  "github_pr_merge",
  "webhook_pr_merged",
  "task_finish_auto_merge",
]);

/** One write of a task's status, as far as the notice depends on it. */
export interface CompletionStep {
  /** The task as it was read before the write. */
  before: WorkActorsTask & { status: string };
  /** The state the write leaves the task in. */
  to: string;
  /** The task's effective workflow. */
  definition: WorkflowDefinitionShape;
  actor: Actor;
  /** An admin's forced move, which records nobody as a worker. */
  forced?: boolean;
  /**
   * Governance mode for the project (new) or the legacy flags (old). Either
   * shape is accepted — `resolveGovernanceMode` picks the new column when
   * available and falls back to the legacy flags otherwise.
   */
  project: GovernanceFlagsLike;
  via: SelfMergeNoticeVia;
}

/**
 * Whether a step is reported: `null` when it is not. `followUp` marks a step
 * on a task that had already ended, where a human who has not yet
 * acknowledged a notice of the task gets no second one.
 */
export function selfMergeNoticeFor(step: CompletionStep): { followUp: boolean } | null {
  if (resolveGovernanceMode(step.project) !== GovernanceMode.AWAITS_CONFIRMATION) return null;
  if (step.to === "abandoned" || !isTerminalState(step.definition, step.to)) return null;
  const followUp = isTerminalState(step.definition, step.before.status);
  if (MERGE_PATHS.has(step.via)) return { followUp };
  if (followUp) return null;
  // The write of such a step records the actor in `workActors`; the task as it
  // was read before it does not show that yet.
  const isWork = !step.forced && !isReviewState(step.definition, step.before.status);
  if (!isWork && isShownDistinctFromWorkers(step.before, step.actor)) return null;
  return { followUp };
}

/** The humans who have a notice of this task they have not acknowledged. */
async function unreadNoticeRecipients(taskId: string): Promise<Set<string | null>> {
  const rows = await prisma.signal.findMany({
    where: { taskId, type: "self_merge_notice", acknowledgedAt: null },
    select: { recipientUserId: true },
  });
  return new Set(rows.map((row) => row.recipientUserId));
}

export interface SelfMergeNoticeInput extends CompletionStep {
  taskId: string;
  projectId: string;
  /** SHA returned by the merge (for traceability). Omit if unavailable. */
  mergeSha?: string | null;
}

/**
 * Emit a `self_merge_notice` signal to every human team member when the
 * step is one the "async HITL" tier reports. Safe to call after any status
 * write: the guard is inside.
 *
 * Best-effort: never throws. A DB blip inside recipient lookup or signal
 * creation must NOT roll back a step that already landed on the task row (or
 * a merge that already succeeded on GitHub). Callers await it, so that a
 * following merge of the same task finds the notice this call wrote.
 */
export async function emitSelfMergeNoticeIfApplicable(
  input: SelfMergeNoticeInput,
): Promise<number> {
  try {
    return await emitSelfMergeNoticeInner(input);
  } catch (err) {
    // Swallow — best-effort contract. Log so the failure is still grep-able
    // in production logs; the audit system is intentionally not used here
    // because writing to it could itself be the failure mode.
    logger.error(
      {
        component: "self-merge-notice",
        taskId: input.taskId,
        err,
        errMessage: err instanceof Error ? err.message : String(err),
      },
      "self-merge-notice emission failed",
    );
    return 0;
  }
}

async function emitSelfMergeNoticeInner(
  input: SelfMergeNoticeInput,
): Promise<number> {
  const notice = selfMergeNoticeFor(input);
  if (!notice) return 0;

  const task = await prisma.task.findUnique({
    where: { id: input.taskId },
    include: {
      project: { select: { teamId: true, slug: true, name: true } },
    },
  });
  if (!task) return 0;

  // Notify every human on the team EXCEPT the acting human, if the actor is
  // human. If the actor is an agent, every human is notified (the agent can't
  // self-notify). This keeps the notice from spamming a human with a message
  // about their own click.
  const excludeUserId = input.actor.type === "human" ? input.actor.userId : null;
  const team = await prisma.teamMember.findMany({
    where: {
      teamId: task.project.teamId,
      ...(excludeUserId ? { userId: { not: excludeUserId } } : {}),
    },
    select: { userId: true },
  });
  const unread = notice.followUp
    ? await unreadNoticeRecipients(input.taskId)
    : null;
  const humans = unread ? team.filter((h) => !unread.has(h.userId)) : team;
  if (humans.length === 0) return 0;

  const actorName = await resolveActorName(input.actor);

  const context: SignalContext = {
    taskTitle: task.title,
    taskStatus: input.to,
    projectSlug: task.project.slug,
    projectName: task.project.name,
    branchName: task.branchName,
    prUrl: task.prUrl,
    prNumber: task.prNumber,
    actor: { type: input.actor.type, name: actorName },
    via: input.via,
  };

  // One signal row per human, one webhook delivery for the event.
  await createSignals(
    humans.map((h) => ({
      type: "self_merge_notice" as const,
      taskId: input.taskId,
      projectId: input.projectId,
      recipientUserId: h.userId,
      context,
    })),
  );

  void logAuditEvent({
    action: "task.self_merge_notice_emitted",
    projectId: input.projectId,
    taskId: input.taskId,
    payload: {
      via: input.via,
      actorType: input.actor.type,
      agentTokenId: input.actor.type === "agent" ? input.actor.tokenId : undefined,
      userId: input.actor.type === "human" ? input.actor.userId : undefined,
      mergeSha: input.mergeSha ?? null,
      recipientCount: humans.length,
    },
  });

  return humans.length;
}

async function resolveActorName(actor: Actor): Promise<string> {
  if (actor.type === "agent") {
    const row = await prisma.agentToken.findUnique({
      where: { id: actor.tokenId },
      select: { name: true },
    });
    return row?.name ?? "Agent";
  }
  const row = await prisma.user.findUnique({
    where: { id: actor.userId },
    select: { name: true, login: true },
  });
  return row?.name ?? row?.login ?? "Human";
}
