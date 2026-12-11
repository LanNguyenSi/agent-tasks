/**
 * The set of projects a team has, as a lock.
 *
 * Removing a member (services/team-member-removal.ts) has to act on every
 * project of the team, so the set must not grow while it runs. The removal
 * takes this lock exclusively as the first statement of its transaction and
 * reads the team's projects under it. The two places that add a project to a
 * team (`POST /projects` and the GitHub sync of `POST /teams/:id/sync`) go
 * through `createProjectAsMember`, which takes the lock shared for one short
 * transaction, reads the caller's membership again under it and only then
 * inserts the row. So a project is either committed before the removal reads
 * the set, or its creator reads the removal and is refused.
 *
 * It is an advisory lock and not a row lock on `teams`. Postgres queues
 * advisory locks: a shared request that arrives while an exclusive one waits
 * queues behind it, so creators in a loop cannot keep the removal out. A
 * shared row lock is granted next to other shared holders without a look at
 * who waits, which would let them. And no foreign key takes an advisory lock,
 * so writers that insert rows pointing at the team are not drawn into it.
 *
 * Every transaction that takes this lock takes it before any row lock, and no
 * network call runs under it.
 */
import type { Prisma, Project } from "@prisma/client";
import { prisma } from "../lib/prisma.js";

/** Lock the project set of `teamId` until the transaction of `db` ends. */
export async function lockTeamProjectSet(db: Prisma.TransactionClient, teamId: string, mode: "exclusive" | "shared") {
  // Two-key form: the first key is a fixed namespace for this lock ("team" in
  // ASCII), the second the hashed team id. Two teams with the same hash only
  // wait for each other.
  if (mode === "exclusive") await db.$executeRaw`SELECT pg_advisory_xact_lock(1952801133, hashtext(${teamId}))`;
  else await db.$executeRaw`SELECT pg_advisory_xact_lock_shared(1952801133, hashtext(${teamId}))`;
}

/**
 * Creates a project in a team for a human who must still be a member of it
 * when the row is written. Returns null, and writes nothing, when they are no
 * longer a member. The wait for a running removal is bounded by the same
 * limits as that removal's own transaction.
 */
export async function createProjectAsMember(
  userId: string,
  data: Prisma.ProjectUncheckedCreateInput,
): Promise<Project | null> {
  return prisma.$transaction(
    async (tx) => {
      await lockTeamProjectSet(tx, data.teamId, "shared");
      const member = await tx.teamMember.findUnique({
        where: { teamId_userId: { teamId: data.teamId, userId } },
        select: { id: true },
      });
      if (!member) return null;
      return tx.project.create({ data });
    },
    { maxWait: 10000, timeout: 20000 },
  );
}
