import { Prisma, type PrismaClient } from "@prisma/client";
import type { Context, Env, Input } from "hono";
import { z } from "zod";
import type { AppVariables } from "../types/hono.js";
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
 * failure or a deadlock the database resolved against this transaction. A
 * deadlock on a model query reaches Prisma 5 as an unknown request error that
 * carries no code, only the database's code in its message.
 */
export function isTransactionConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return error.code === "P2034" || (error.code === "P2010" && ["40001", "40P01"].includes(String(error.meta?.code)));
  }
  return error instanceof Prisma.PrismaClientUnknownRequestError && /\b(40001|40P01)\b/.test(error.message);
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
 * The longest wait before the first retry of a conflicted transaction; before
 * the second retry it is twice as long. Writers that collided are likely to
 * meet again when they all retry at once.
 */
const CONFLICT_RETRY_WAIT_MS = 100;

/**
 * Runs `run` in one transaction, serializable unless the caller names another
 * isolation level (a caller that locks every row it decides from may run in
 * read committed and so wait for a competing writer instead of failing
 * against it). A conflicted transaction runs at most three times, each repeat
 * after a short random wait; when all attempts lose, and for any other database error, it ends as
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
      if (isTransactionConflict(error) && retry < 2) {
        // Nothing is locked while waiting: the conflicted transaction was rolled back.
        await new Promise((resolve) => setTimeout(resolve, Math.random() * CONFLICT_RETRY_WAIT_MS * (retry + 1)));
        continue;
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") mismatch();
      throw new GroundingReceiptVerificationError("grounding_verification_unavailable", undefined, { cause: error });
    }
  }
}

/** What a caller of a claim or review-lock write is told to wait before it tries again after `claim_write_conflict`. */
const CLAIM_WRITE_RETRY_AFTER_SECONDS = 1;

/**
 * The `409 claim_write_conflict` answer: the write's transaction lost to
 * competing writers, nothing was changed, and the same request can succeed
 * once they have drained.
 */
export function claimWriteConflictResponse(c: Context): Response {
  c.header("Retry-After", String(CLAIM_WRITE_RETRY_AFTER_SECONDS));
  return c.json(
    {
      error: "claim_write_conflict",
      message: "Many writers changed this task's claims at the same moment and the write did not go through. Nothing was changed; try again.",
      retryAfterSeconds: CLAIM_WRITE_RETRY_AFTER_SECONDS,
    },
    409,
  );
}

/**
 * Wraps the handler of a claim or review-lock write (`/claim`, `/release`,
 * `/review/claim`, `/review/release`, `/start`, `/transition`, and the admin
 * release and reassign). Under many parallel writers the database can resolve a
 * serialization failure or a deadlock against the write's transaction more
 * often than `groundingTransaction` retries it. The write then did not
 * happen, so the answer is `409 claim_write_conflict` with a `Retry-After`,
 * not the 500 of an unexpected error. Every other error passes on unchanged.
 * A handler that writes first and reads through a grounding transaction
 * afterwards must keep that later read from reaching this wrapper.
 */
export function answerClaimWriteConflict<E extends Env = { Variables: AppVariables }, P extends string = string, I extends Input = Input, R = Response>(
  handler: (c: Context<E, P, I>) => Promise<R>,
): (c: Context<E, P, I>) => Promise<R | Response> {
  return async (c) => {
    try {
      return await handler(c);
    } catch (error) {
      if (!isConflictRetriesExhausted(error)) throw error;
      return claimWriteConflictResponse(c);
    }
  };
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
