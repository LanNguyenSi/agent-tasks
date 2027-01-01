import type { Prisma } from "@prisma/client";
import { mismatch, type GroundingTask } from "./grounding-context.js";
import { STATUS_VERSION_BUMP } from "./task-status-cas.js";
import { clearAllClaims, clearReview, workReleasedPayload, type reviewReturnRelease } from "./task-claim-fields.js";
import { clearOnReopen, clearReviewPin } from "./review-pin.js";
import { assertNoGroundingReservation, invalidateGroundingContext } from "./grounding-transaction.js";
import type { AuditAction } from "./audit.js";

export type GithubObservedContextChange = {
  task: GroundingTask;
  patch: Partial<Pick<GroundingTask, "status" | "prNumber" | "prUrl" | "branchName">>;
  headChanged?: boolean;
  /** The patched status is a terminal state of the task's workflow: the same write clears the work and review claims. */
  terminalStatus?: boolean;
  /** The patched status takes the task out of a review state on a requested change: the same write clears the review claim and the record of the reviewed head; the work claim stays unless `release` is set. */
  endsReview?: boolean;
  /** The patched status is a return from review to the initial state: the same write releases the work claim it read (`reviewReturnRelease`). */
  release?: ReturnType<typeof reviewReturnRelease>;
};

/** Internal DB-only observation adapter. The caller holds sorted project/task locks.
 * This identity attributes an external observation; it grants no Actor authority.
 */
export async function applyGithubObservedContext(tx: Prisma.TransactionClient, changes: GithubObservedContextChange[], event: { deliveryId: string; reason: string }) {
  const actual = changes.filter(({ task, patch, headChanged }) => headChanged || Object.entries(patch).some(([key, value]) => task[key as keyof typeof patch] !== value));
  for (const change of actual) await assertNoGroundingReservation(tx, change.task.id);
  for (const { task, patch, terminalStatus, endsReview, release } of actual) {
    if (Object.keys(patch).length) {
      const updated = await tx.task.updateMany({ where: { id: task.id, status: task.status, prNumber: task.prNumber, prUrl: task.prUrl, branchName: task.branchName, ...release?.where }, data: { ...patch, ...(patch.status !== undefined ? STATUS_VERSION_BUMP : {}), ...(patch.status !== undefined && terminalStatus ? clearAllClaims : {}), ...(patch.status !== undefined && endsReview ? { ...clearReview, ...clearReviewPin } : {}), ...release?.data, ...(patch.status !== undefined && task.status === "abandoned" && !terminalStatus ? clearOnReopen : {}) } });
      if (updated.count !== 1) mismatch();
    }
    const released = release && workReleasedPayload(task, "webhook", "github_webhook");
    if (released) await tx.auditLog.create({ data: { taskId: task.id, projectId: task.projectId, actorId: null, action: "task.released" satisfies AuditAction, payload: released } });
    await invalidateGroundingContext(tx, task.id);
    await tx.auditLog.create({ data: { taskId: task.id, projectId: task.projectId, actorId: null, action: "task.grounding.context_observed" satisfies AuditAction, payload: { source: "github_webhook", actorType: "system_observation", deliveryId: event.deliveryId, reason: event.reason, changedFields: Object.keys(patch) } } });
  }
  return actual.length;
}
