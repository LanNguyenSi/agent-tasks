/**
 * Creating a project in a team for a human who must still be a member of it
 * when the row is written (`POST /projects`, the GitHub sync of
 * `POST /teams/:id/sync`).
 *
 * The creator's own team row is locked in share mode before the insert, as
 * the creation of an agent token does (repositories/agent-token-repository.ts).
 * A removal of that person takes the same row for update: it either waits the
 * moment this insert takes, or it got there first and the row is gone here.
 *
 * A creator must not hold a pooled connection behind someone else's lock: with
 * many creators at once the pool would be theirs, and every other request
 * would wait with them. So the wait for the row is short (a removal holds the
 * row for a few milliseconds, more is a stuck writer), the wait for a
 * connection is limited too, and both end as `busy`, which the routes answer
 * as a conflict to try again.
 */
import { Prisma, type Project } from "@prisma/client";
import { prisma } from "../lib/prisma.js";

/** Longest wait for the creator's team row, and for a connection to run the transaction on. */
export const PROJECT_CREATE_LOCK_TIMEOUT_MS = 100;
const PROJECT_CREATE_CONNECTION_WAIT_MS = 1000;
/** What a caller is told to wait before it tries again after `busy`. */
export const PROJECT_CREATE_RETRY_AFTER_SECONDS = 1;

export type CreateProjectAsMemberResult =
  | { ok: true; project: Project }
  /**
   * `not_member`: no team row. `busy`: the row stayed locked by another writer
   * beyond the limit. `slug_taken`: a concurrent create took the slug between
   * the caller's check and this insert.
   */
  | { ok: false; reason: "not_member" | "busy" | "slug_taken" };

export async function createProjectAsMember(
  userId: string,
  data: Prisma.ProjectUncheckedCreateInput,
): Promise<CreateProjectAsMemberResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', ${String(PROJECT_CREATE_LOCK_TIMEOUT_MS)}, true)`;
      const member = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM team_members WHERE "teamId" = ${data.teamId} AND "userId" = ${userId} FOR SHARE`;
      if (member.length === 0) return { ok: false, reason: "not_member" } as const;
      return { ok: true, project: await tx.project.create({ data }) } as const;
    }, { maxWait: PROJECT_CREATE_CONNECTION_WAIT_MS, timeout: 10000 });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      // lock_not_available: the wait for the team row ran into the limit.
      if (err.code === "P2010" && String(err.meta?.code) === "55P03") return { ok: false, reason: "busy" };
      // No connection became free in time.
      if (err.code === "P2028" && err.message.includes("Unable to start a transaction")) return { ok: false, reason: "busy" };
      // The unique index on (teamId, slug) lost against a concurrent create; any other unique index is not this.
      if (err.code === "P2002" && isTeamSlugTarget(err.meta?.target)) return { ok: false, reason: "slug_taken" };
    }
    throw err;
  }
}

/** The `meta.target` of a P2002: the column list, or the index name where the driver reports that. */
function isTeamSlugTarget(target: unknown): boolean {
  if (Array.isArray(target)) return target.includes("teamId") && target.includes("slug");
  return typeof target === "string" && target.includes("teamId") && target.includes("slug");
}
