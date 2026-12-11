/**
 * The claims a person (or the agent tokens they created) hold on tasks, and
 * how they are given back when that access ends. Shared by
 * `DELETE /projects/:id/members/:userId` and `DELETE /teams/:id/members/:userId`
 * so both end a claim by the same rule.
 *
 * Callers run inside a grounding transaction (services/grounding-context-mutation.ts)
 * that already holds the project and task locks of the tasks selected here.
 */
import type { Prisma } from "@prisma/client";
import { withNoLiveMergeReservation } from "./task-merge-reservation.js";
import { buildTaskStatusFilter, loadWorkflowRows } from "./workflow-status-filter.js";

export type ClaimHolder = { userId: string } | { agentIds: readonly string[] };

/**
 * Tasks in `projectIds` on which the holder has a claim that still counts: a
 * work claim until the task reaches a terminal state of its own workflow, a
 * review claim while it sits in a review-like state of it (`done` and `review`
 * in the built-in workflow).
 */
export async function selectHeldClaimTaskIds(
  db: Prisma.TransactionClient,
  projectIds: readonly string[],
  holder: ClaimHolder,
): Promise<string[]> {
  if ("agentIds" in holder && holder.agentIds.length === 0) return [];
  if (projectIds.length === 0) return [];
  const workflowRows = await loadWorkflowRows(db, { projectId: { in: [...projectIds] } });
  const notTerminal = buildTaskStatusFilter(workflowRows, { kind: "terminal", match: "notIn" });
  const inReview = buildTaskStatusFilter(workflowRows, { kind: "review", match: "in" });
  const claimed: Prisma.TaskWhereInput[] =
    "userId" in holder
      ? [
          { claimedByUserId: holder.userId, AND: [notTerminal] },
          { reviewClaimedByUserId: holder.userId, AND: [inReview] },
        ]
      : [
          { claimedByAgentId: { in: [...holder.agentIds] }, AND: [notTerminal] },
          { reviewClaimedByAgentId: { in: [...holder.agentIds] }, AND: [inReview] },
        ];
  const tasks = await db.task.findMany({
    where: { projectId: { in: [...projectIds] }, OR: claimed },
    select: { id: true },
  });
  return tasks.map((task) => task.id);
}

/**
 * Clears the claims of `holder` on `taskIds` and returns how many of those
 * tasks could be written. A task a merge currently holds keeps its claims: the
 * claims the merge gates decided from must not move before the merge is
 * recorded, so such a task is not written and the count falls short of
 * `taskIds.length`; the caller then refuses the whole operation.
 *
 * A release clears only the columns that name the holder: the person's work
 * claim (with its `claimedAt`) and review claim (with its `reviewClaimedAt`),
 * or the columns that name one of the agent tokens. A different person or
 * agent that holds the other claim on the same task keeps it, and so does the
 * timestamp that belongs to it.
 */
export async function releaseHeldClaims(
  db: Prisma.TransactionClient,
  taskIds: readonly string[],
  holder: ClaimHolder,
): Promise<number> {
  if (taskIds.length === 0) return 0;
  const id = { in: [...taskIds] };
  const [work, review] =
    "userId" in holder
      ? [{ claimedByUserId: holder.userId }, { reviewClaimedByUserId: holder.userId }]
      : [{ claimedByAgentId: { in: [...holder.agentIds] } }, { reviewClaimedByAgentId: { in: [...holder.agentIds] } }];
  const clearWork = "userId" in holder ? { claimedByUserId: null, claimedAt: null } : { claimedByAgentId: null, claimedAt: null };
  const clearReview =
    "userId" in holder
      ? { reviewClaimedByUserId: null, reviewClaimedAt: null }
      : { reviewClaimedByAgentId: null, reviewClaimedAt: null };
  await db.task.updateMany({ where: withNoLiveMergeReservation({ id, ...work }), data: clearWork });
  await db.task.updateMany({ where: withNoLiveMergeReservation({ id, ...review }), data: clearReview });
  return db.task.count({ where: withNoLiveMergeReservation({ id }) });
}
