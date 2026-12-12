import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { GroundingAccessError, mismatch, type GroundingTask } from "./grounding-context.js";
import { GroundingReceiptVerificationError } from "./grounding-receipt.js";

/** The edge a refused completion gate was evaluated on and the rules that blocked it, in the edge's configured order. */
export interface GroundingGateRefusal {
  from: string;
  to: string;
  failed: string[];
}
export class GroundingDecisionError extends GroundingAccessError {
  constructor(readonly code: "grounding_finalization_pending" | "grounding_operation_conflict" | "precondition_failed", readonly gate?: GroundingGateRefusal) { super(code, 409); }
}
/**
 * A database failure that a fresh attempt can get past: a serialization
 * failure or a deadlock the database resolved against this transaction.
 */
export function isTransactionConflict(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2034" || (error.code === "P2010" && ["40001", "40P01"].includes(String(error.meta?.code))));
}

/**
 * Whether `error` is a `groundingTransaction` that gave up after its
 * conflict retries: a competing writer beat every attempt, nothing was
 * written, and the same request can succeed once the writers have drained.
 */
export function isConflictRetriesExhausted(error: unknown): boolean {
  return error instanceof GroundingReceiptVerificationError && error.code === "grounding_verification_unavailable" && isTransactionConflict(error.cause);
}

/**
 * Runs `run` in one transaction, serializable unless the caller names another
 * isolation level (a caller that locks every row it decides from may run in
 * read committed and so wait for a competing writer instead of failing
 * against it). A conflict is retried up to three times; when all attempts
 * lose, and for any other database error, it ends as
 * `grounding_verification_unavailable` with the database error as its `cause`
 * (`isConflictRetriesExhausted` tells the first from the second).
 */
export async function groundingTransaction<T>(
  client: PrismaClient,
  run: (db: Prisma.TransactionClient) => Promise<T>,
  isolationLevel: Prisma.TransactionIsolationLevel = Prisma.TransactionIsolationLevel.Serializable,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    try { return await client.$transaction(run, { isolationLevel, maxWait: 10000, timeout: 20000 }); }
    catch (error) {
      if (error instanceof GroundingAccessError || error instanceof GroundingReceiptVerificationError || error instanceof GroundingDecisionError) throw error;
      if (isTransactionConflict(error) && retry < 2) continue;
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") mismatch();
      throw new GroundingReceiptVerificationError("grounding_verification_unavailable", undefined, { cause: error });
    }
  }
}

/** Participating writers lock every parent first, then tasks in stable order. */
export async function lockGroundingProjects(db: Prisma.TransactionClient, projectIds: readonly string[]) {
  for (const id of [...new Set(projectIds)].sort()) {
    if (!z.guid().safeParse(id).success) throw new GroundingAccessError("not_found", 404);
    const rows = await db.$queryRaw<{ id: string }[]>`SELECT id FROM projects WHERE id = ${id} FOR UPDATE`;
    if (!rows.length) throw new GroundingAccessError("not_found", 404);
  }
}
export async function lockGroundingTask(db: Prisma.TransactionClient, taskId: string): Promise<GroundingTask> {
  if (!z.guid().safeParse(taskId).success) throw new GroundingAccessError("not_found", 404);
  const before = await db.task.findUnique({ where: { id: taskId }, include: { project: true } });
  if (!before) throw new GroundingAccessError("not_found", 404);
  await lockGroundingProjects(db, [before.projectId]);
  return lockGroundingTaskUnderProject(db, taskId, [before.projectId]);
}
export async function lockGroundingTaskUnderProject(db: Prisma.TransactionClient, taskId: string, projectIds: readonly string[]): Promise<GroundingTask> {
  await db.$queryRaw`SELECT id FROM tasks WHERE id = ${taskId} FOR UPDATE`;
  const task = await db.task.findUnique({ where: { id: taskId }, include: { project: true } });
  if (!task || !projectIds.includes(task.projectId)) mismatch();
  await db.$queryRaw`SELECT "taskId" FROM grounding_bindings WHERE "taskId" = ${taskId} FOR UPDATE`;
  await db.$queryRaw`SELECT "taskId" FROM grounding_cohorts WHERE "taskId" = ${taskId} FOR UPDATE`;
  return task;
}
export async function assertNoGroundingReservation(db: Prisma.TransactionClient, taskId: string) {
  const cohort = await db.groundingCohort.findUnique({ where: { taskId } });
  if (cohort?.reservationId) throw new GroundingDecisionError("grounding_finalization_pending");
}
export async function invalidateGroundingContext(db: Prisma.TransactionClient, taskId: string) {
  await db.groundingAttempt.updateMany({ where: { taskId, state: "ACTIVE" }, data: { state: "SUPERSEDED" } });
  await db.groundingBinding.updateMany({ where: { taskId }, data: { activeAttemptId: null, contextDigest: null, contextRevision: { increment: 1 } } });
}
