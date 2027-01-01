import { isInitialState, isReviewState, type WorkflowDefinitionShape } from "./default-workflow.js";

/**
 * The columns a task write nulls to release a claim, in one place so every
 * writer that ends a task clears the same fields. A terminal status write
 * (finish, approve, merge, webhook) clears the work claim and the review claim
 * with their timestamps: a claim left on a finished task is read again as an
 * active claim as soon as the task's workflow stops treating its status as
 * terminal (a workflow switch), and then blocks the holder's next pickup.
 */
export const clearWork = { claimedByUserId: null, claimedByAgentId: null, claimedAt: null } as const;
export const clearReview = { reviewClaimedByUserId: null, reviewClaimedByAgentId: null, reviewClaimedAt: null } as const;
/** Work claim and review claim, as written with a terminal status. */
export const clearAllClaims = { ...clearWork, ...clearReview } as const;

/** The work claim of a task, as a writer read it. */
export interface WorkClaim {
  claimedByUserId: string | null;
  claimedByAgentId: string | null;
}

/**
 * The release of the work claim by a return from review to the initial state of
 * the task's workflow; null for every other move. A task that goes back to the
 * initial state is there to be started again, and a claim left on it makes every
 * start answer 409. Every writer of such a move, whichever request or delivery it
 * serves, spreads `data` into its write. It releases only the claim it read: a
 * writer whose condition does not already hold the claim columns spreads `where`
 * into it, so a claim that changed since the read matches no row.
 */
export function reviewReturnRelease(definition: WorkflowDefinitionShape, from: string, to: string, read: WorkClaim) {
  if (!isReviewState(definition, from) || !isInitialState(definition, to)) return null;
  const { claimedByUserId, claimedByAgentId } = read;
  return { data: clearWork, where: { claimedByUserId, claimedByAgentId } };
}

/**
 * The payload of the `task.released` event of a released work claim, naming who
 * held it; null when the task had no work claimant, so nothing was released.
 */
export function workReleasedPayload(read: WorkClaim, actorType: "human" | "agent" | "webhook", via: string) {
  const priorHolder = read.claimedByUserId
    ? { type: "human" as const, id: read.claimedByUserId }
    : read.claimedByAgentId
      ? { type: "agent" as const, id: read.claimedByAgentId }
      : null;
  return priorHolder ? { actorType, claimType: "work" as const, via, priorHolder } : null;
}
