import { z } from "zod";
import type { Actor } from "../types/auth.js";
import { logGroundingContextMutation } from "./audit.js";
import { groundingActorId } from "./grounding-operations.js";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { GroundingTask } from "./grounding-context.js";
import { mismatch } from "./grounding-context.js";
import { groundingTransaction, lockGroundingProjects, lockGroundingTaskUnderProject, assertNoGroundingReservation, invalidateGroundingContext } from "./grounding-transaction.js";

/**
 * The server itself as the writer of a context mutation, for work that no
 * person or token asked for (a periodic sweep). Its audit row carries no
 * `actorId` column value; the payload names it by `name`.
 */
export interface SystemActor { type: "system"; name: string }

/**
 * Trusted server code only. Scope selection and action-specific authorization run
 * in the transaction after all parent locks. Callbacks must use the supplied db,
 * mutate only their selected scope, and perform no remote effects. Enrollment and
 * task reassignment must join the same parent-before-task protocol.
 */
export async function mutateGroundingContext<T>(client: PrismaClient, input: {
  projectIds: readonly string[];
  audit: { actor: Actor | SystemActor; reason: string };
  selectAndAuthorize: (db: Prisma.TransactionClient) => Promise<readonly string[]>;
  mutate: (db: Prisma.TransactionClient, tasks: readonly GroundingTask[]) => Promise<T>;
  /** A CAS/no-op result must commit without superseding an active attempt. */
  didMutate?: (result: T) => boolean;
  /** Serializable unless a caller that locks what it decides from names another level. */
  isolationLevel?: Prisma.TransactionIsolationLevel;
  /**
   * Longest wait for each lock of this transaction, for a caller that would
   * rather fail and come back than wait. A wait beyond it ends the transaction
   * with the database's lock_not_available error.
   */
  lockTimeoutMs?: number;
}): Promise<T> {
  return groundingTransaction(client, async db => {
    if (!input.projectIds.length || !z.string().trim().min(1).max(2000).safeParse(input.audit.reason).success) mismatch();
    const projectIds = input.projectIds;
    if (input.lockTimeoutMs !== undefined) await db.$executeRaw`SELECT set_config('lock_timeout', ${String(Math.max(1, Math.floor(input.lockTimeoutMs)))}, true)`;
    await lockGroundingProjects(db, projectIds);
    const ids = [...new Set(await input.selectAndAuthorize(db))].sort();
    const tasks: GroundingTask[] = [];
    for (const id of ids) tasks.push(await lockGroundingTaskUnderProject(db, id, projectIds));
    for (const task of tasks) await assertNoGroundingReservation(db, task.id);
    const result = await input.mutate(db, tasks);
    if (input.didMutate?.(result) ?? true) {
      for (const task of tasks) await invalidateGroundingContext(db, task.id);
      for (const projectId of [...new Set(projectIds)].sort()) await logGroundingContextMutation(db, {
        projectId, actorType: input.audit.actor.type, actorId: input.audit.actor.type === "system" ? input.audit.actor.name : groundingActorId(input.audit.actor), reason: input.audit.reason.trim(), taskIds: tasks.filter(t => t.projectId === projectId).map(t => t.id),
      });
    }
    return result;
  }, input.isolationLevel);
}
