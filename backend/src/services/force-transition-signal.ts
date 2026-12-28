/**
 * Force-transition signal service.
 *
 * Emitted when an admin bypasses one or more gates (`requires` rules, the
 * distinct-reviewer gate) on a task transition (`POST /tasks/:id/transition {force: true}`). Without this,
 * the only trail is an audit-log row nobody reads — and gates are
 * meant to be explicit, not advisory.
 *
 * Recipients, as the task had them before the transition was written:
 *  - the claimant (human OR agent, whichever is set)
 *  - the reviewer (human OR agent, whichever is set, if any)
 *
 * Explicitly NOT notified:
 *  - team admins other than the forcing admin — would be noisy for
 *    teams with many admins; audit log already covers the "compliance"
 *    use case
 *  - anyone if the forced transition has no claimant and no reviewer
 *    (the signal would have nobody to go to)
 *
 * The forcing admin is NEVER a recipient of their own signal — even if
 * they happen to also be the claimant or reviewer — to avoid self-noise.
 */

import type { Signal, Task } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import {
  insertSignalRow,
  maybeDeliverSignalWebhooks,
  type SignalContext,
} from "./signal.js";
import { logger } from "../lib/logger.js";

export interface ForceTransitionSignalInput {
  taskId: string;
  projectId: string;
  from: string;
  to: string;
  forcedRules: string[];
  forceReason?: string | null;
  /**
   * The claim columns as they were before the transition: the write clears
   * them on a terminal target, so the row read afterwards names nobody.
   */
  claimsBeforeWrite: Pick<
    Task,
    "claimedByUserId" | "claimedByAgentId" | "reviewClaimedByUserId" | "reviewClaimedByAgentId"
  >;
  /** User who forced the transition (always a human — agents can't force). */
  forcedByUserId: string;
}

/**
 * Emit force-transition signals. Does not throw — all side effects are
 * wrapped so a signal-write failure never prevents the transition from
 * persisting. Returns the number of signals written for observability.
 */
export async function emitForceTransitionedSignal(
  input: ForceTransitionSignalInput,
): Promise<number> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: input.taskId },
      include: { project: { select: { slug: true, name: true } } },
    });
    if (!task) return 0;

    const forcingUser = await prisma.user.findUnique({
      where: { id: input.forcedByUserId },
      select: { login: true, name: true },
    });
    const forcingName = forcingUser?.name ?? forcingUser?.login ?? "admin";

    const context: SignalContext = {
      taskTitle: task.title,
      taskStatus: task.status,
      projectSlug: task.project.slug,
      projectName: task.project.name,
      branchName: task.branchName,
      prUrl: task.prUrl,
      prNumber: task.prNumber,
      actor: { type: "human", name: forcingName },
      forceTransition: {
        from: input.from,
        to: input.to,
        forcedRules: input.forcedRules,
        forceReason: input.forceReason ?? null,
      },
    };

    // Build the recipient set. Each entry is at most one person/agent so
    // we can safely dedupe by a synthetic key.
    const targets = new Map<
      string,
      { recipientUserId?: string; recipientAgentId?: string }
    >();

    const claims = input.claimsBeforeWrite;
    if (claims.claimedByUserId && claims.claimedByUserId !== input.forcedByUserId) {
      targets.set(`u:${claims.claimedByUserId}`, { recipientUserId: claims.claimedByUserId });
    }
    if (claims.claimedByAgentId) {
      targets.set(`a:${claims.claimedByAgentId}`, { recipientAgentId: claims.claimedByAgentId });
    }
    if (
      claims.reviewClaimedByUserId &&
      claims.reviewClaimedByUserId !== input.forcedByUserId
    ) {
      targets.set(`u:${claims.reviewClaimedByUserId}`, {
        recipientUserId: claims.reviewClaimedByUserId,
      });
    }
    if (claims.reviewClaimedByAgentId) {
      targets.set(`a:${claims.reviewClaimedByAgentId}`, {
        recipientAgentId: claims.reviewClaimedByAgentId,
      });
    }

    // One row per recipient, written one by one so a failing recipient is
    // logged and skipped; the rows that were written go out as ONE webhook
    // delivery for the forced transition.
    const written: Signal[] = [];
    for (const [key, target] of targets.entries()) {
      try {
        written.push(await insertSignalRow({
          type: "task_force_transitioned",
          taskId: input.taskId,
          projectId: input.projectId,
          recipientAgentId: target.recipientAgentId ?? null,
          recipientUserId: target.recipientUserId ?? null,
          context,
        }));
      } catch (err) {
        logger.error(
          {
            component: "force-signal",
            taskId: input.taskId,
            recipient: key,
            errMessage: (err as Error).message,
          },
          "force-signal recipient write failed",
        );
      }
    }

    void maybeDeliverSignalWebhooks(written);
    return written.length;
  } catch (err) {
    // Signal emission is supplementary. A failure must not prevent the
    // transition from landing — match the audit-log error posture.
    logger.error(
      {
        component: "force-signal",
        taskId: input.taskId,
        errMessage: (err as Error).message,
      },
      "failed to emit force-transition signal",
    );
    return 0;
  }
}
