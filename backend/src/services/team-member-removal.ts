/**
 * Removing a person from a team (`DELETE /api/teams/:id/members/:userId`).
 *
 * Removing ends all access the membership gave, in one transaction: the
 * `TeamMember` row, the person's per-project grants in this team's projects,
 * their work and review claims on tasks of those projects (the rule of
 * `DELETE /projects/:id/members/:userId`, services/member-claims.ts), the
 * agent tokens they created for this team (revoked, and the claims those
 * tokens hold released: a revoked token can never release them itself), and
 * the invitations and project links they sent or were sent in this team.
 * Signals addressed to them in this team's projects are deleted, read or not.
 * Grants and invitations in other teams stay.
 *
 * LOCK ORDER. Every writer that decides from a person's access locks what it
 * decides from in this one order, and takes only the part it needs:
 *
 *   0. the team's set of projects (an advisory lock, see
 *      services/team-project-set.ts: exclusive for this removal, shared for a
 *      project that is being created)
 *   1. projects, sorted by id (FOR UPDATE; a link redemption takes FOR KEY
 *      SHARE, which a FOR UPDATE still excludes, and which does not exclude
 *      other redemptions)
 *   2. team_members, in one statement ordered by id
 *   3. project_members
 *   4. agent_tokens, sorted by id
 *   5. tasks, sorted by id (with their grounding binding and cohort rows)
 *
 * Writers: this removal (0 to 5), `POST /projects` and the GitHub sync of
 * `POST /teams/:id/sync` (0, then only the insert),
 * `DELETE /projects/:id/members/:userId` (1, 2, 3, 5 through
 * mutateGroundingContext and lockGroundingAuthority), `POST /invites/accept`
 * (1, 2, 3), the role change in services/team-invites.ts (2) and the creation
 * of an agent token in repositories/agent-token-repository.ts (2, in share
 * mode). Code that locks in this order cannot deadlock with the others; it
 * only waits.
 *
 * Two writers do not keep the order:
 *
 *   - This removal locks a project of another team after step 4 when one of
 *     the person's tokens got a claim there between the removal's first read
 *     and its token lock (see `lockParents`). The other choice would leave
 *     that claim with a revoked token.
 *   - A plain write to a task (an edit, a claim made without the grounding
 *     transaction) locks the task and then, through the trigger in
 *     prisma/grounding-github-fence.sql, its project in share mode: step 5
 *     before step 1. Against a removal that holds the project and wants the
 *     task this is a deadlock. The database ends one of the two after its
 *     deadlock timeout; the task write then fails, or the removal runs again.
 *
 * WHAT THE REMOVAL ACTS ON is read inside its transaction, under the locks,
 * and never before it. Nothing makes it start over.
 *
 *   - The team's projects are read under lock 0. A project cannot be added
 *     while the removal runs: its creator waits, then reads that the person is
 *     gone and is refused, or (anyone else) creates it afterwards.
 *   - The person's tokens are read from the statement that locks them, so a
 *     token made a moment ago is among them.
 *   - Claims are read after the project rows are locked. A task write takes
 *     its project row in share mode, so none is made in those projects while
 *     the removal holds them.
 *
 * The removal runs in read committed, not serializable: each statement reads
 * what the writer it waited for left behind (a token being created, an admin
 * demoted, a claim made), instead of failing against it. A serializable
 * writer on the other side would do the opposite when it waited for the
 * removal: go on with the snapshot it took before the wait, in which the
 * person still has access (an admin reassign that found the person eligible).
 * So the removal writes every project row it locked back unchanged
 * (`writeBackUnchanged`); such a writer then fails on the new row version,
 * runs again and reads the removal.
 *
 * Limits. Row locks in share mode (a task write on its project, a token
 * creation on its creator's admin row) are granted next to each other without
 * a look at a waiting FOR UPDATE, so a dense stream of them can make the
 * removal wait longer; they cannot change what it does. Its transaction ends
 * after 20 s, as a logged fault and not as a conflict. `409 conflict` is left
 * for a deadlock that the database resolved against the removal in each of
 * its three attempts.
 *
 * The team never loses its last admin: the statement of step 2 locks the
 * admin rows of the team plus the rows of the two people involved, so a
 * second writer that can take an admin away waits there, then counts the
 * admins that are really left.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import type { Actor } from "../types/auth.js";
import { logAuditEvent } from "./audit.js";
import { GroundingAccessError } from "./grounding-context.js";
import { mutateGroundingContext } from "./grounding-context-mutation.js";
import { isTransactionConflict } from "./grounding-transaction.js";
import { logger } from "../lib/logger.js";
import { releaseHeldClaims, selectHeldClaimTaskIds } from "./member-claims.js";
import { GroundingReceiptVerificationError } from "./grounding-receipt.js";
import { withNoLiveMergeReservation } from "./task-merge-reservation.js";
import { lockTeamProjectSet } from "./team-project-set.js";

type Db = Prisma.TransactionClient;

export type RemoveTeamMemberResult =
  | {
      ok: true;
      role: string;
      selfRemoval: boolean;
      projectMembershipsRemoved: number;
      claimsReleased: number;
      agentTokensRevoked: number;
      agentClaimsReleased: number;
    }
  | { ok: false; reason: "not_found" | "forbidden" | "last_admin" | "conflict" | "grounding_finalization_pending" }
  /** `taskTitle` names one task a running merge holds. */
  | { ok: false; reason: "merge_in_progress"; taskTitle: string | null };

/** Projects, of any team, with a task that one of `tokenIds` has a claim on. */
async function claimProjectIds(db: Db, tokenIds: readonly string[]): Promise<string[]> {
  if (tokenIds.length === 0) return [];
  const claimed = await db.task.findMany({
    where: { OR: [{ claimedByAgentId: { in: [...tokenIds] } }, { reviewClaimedByAgentId: { in: [...tokenIds] } }] },
    select: { projectId: true },
    distinct: ["projectId"],
  });
  return claimed.map((t) => t.projectId);
}

/**
 * Locks the projects of `where` in id order (the byte order that
 * lockGroundingProjects sorts by) and returns the ones that exist. One that
 * was deleted while the statement waited for it is simply not among them.
 */
function lockProjects(db: Db, where: Prisma.Sql): Promise<{ id: string; teamId: string }[]> {
  return db.$queryRaw<{ id: string; teamId: string }[]>`
    SELECT id, "teamId" FROM projects WHERE ${where} ORDER BY id COLLATE "C" FOR UPDATE`;
}

/**
 * Gives each of these (locked) project rows a new version without changing a
 * column, `updatedAt` included. The project trigger of
 * prisma/grounding-github-fence.sql compares the fenced columns, finds them
 * equal and returns before it asks a repository fence. What the new version
 * is for is in the head comment.
 */
async function writeBackUnchanged(db: Db, projectIds: readonly string[]) {
  if (projectIds.length === 0) return;
  await db.$executeRaw`UPDATE projects SET "updatedAt" = "updatedAt" WHERE id IN (${Prisma.join(projectIds)})`;
}

const refuse = (code: ConstructorParameters<typeof GroundingAccessError>[0], status: 403 | 404 | 409, detail?: string) =>
  new GroundingAccessError(code, status, detail);

export async function removeTeamMember(opts: {
  teamId: string;
  actor: Extract<Actor, { type: "human" }>;
  targetUserId: string;
}): Promise<RemoveTeamMemberResult> {
  try {
    return await remove(opts);
  } catch (err) {
    if (err instanceof GroundingAccessError) {
      if (err.code === "forbidden") return { ok: false, reason: "forbidden" };
      if (err.code === "merge_in_progress") return { ok: false, reason: "merge_in_progress", taskTitle: err.detail ?? null };
      // A task of the person has a grounding reservation that is being finalized.
      if (err.code === "grounding_finalization_pending") return { ok: false, reason: "grounding_finalization_pending" };
      if (err.code === "precondition_failed" && err.detail === "last_admin") return { ok: false, reason: "last_admin" };
      if (err.code === "not_found" && err.detail === "member") return { ok: false, reason: "not_found" };
    }
    // A deadlock that the database resolved against the removal in every
    // attempt of the grounding transaction: the caller may try again. Any
    // other database error is a fault, not a conflict.
    if (err instanceof GroundingReceiptVerificationError && err.code === "grounding_verification_unavailable") {
      if (isTransactionConflict(err.cause)) return { ok: false, reason: "conflict" };
      logger.error({ err: err.cause ?? err, teamId: opts.teamId, targetUserId: opts.targetUserId }, "team member removal failed");
    }
    throw err;
  }
}

async function remove(input: {
  teamId: string;
  actor: Extract<Actor, { type: "human" }>;
  targetUserId: string;
}): Promise<RemoveTeamMemberResult> {
  const { teamId, actor, targetUserId } = input;
  const selfRemoval = actor.userId === targetUserId;

  // Filled by the lock step, read by the later steps of the same transaction.
  let teamProjectIds: string[] = [];
  let locked: string[] = [];
  let tokenIds: string[] = [];
  let userClaimIds: string[] = [];
  let agentClaimIds: string[] = [];

  /** Steps 0 to 4 of the lock order; returns the projects it locked. */
  const lockParents = async (db: Db): Promise<string[]> => {
    await lockTeamProjectSet(db, teamId, "exclusive");

    // Step 1. The team's projects cannot grow from here on. Projects of other
    // teams where a token of the person holds a claim are read without a lock
    // first, so that they are locked in id order with the rest.
    const liveTokens = await db.agentToken.findMany({
      where: { teamId, createdById: targetUserId, revokedAt: null },
      select: { id: true },
    });
    const claimedIn = await claimProjectIds(db, liveTokens.map((t) => t.id));
    const projects = await lockProjects(
      db,
      claimedIn.length > 0
        ? Prisma.sql`"teamId" = ${teamId} OR id IN (${Prisma.join(claimedIn)})`
        : Prisma.sql`"teamId" = ${teamId}`,
    );
    teamProjectIds = projects.filter((p) => p.teamId === teamId).map((p) => p.id);
    locked = projects.map((p) => p.id);

    // Step 2, and who may do this.
    const rows = await db.$queryRaw<{ id: string; userId: string; role: string }[]>`
      SELECT id, "userId", role::text AS role FROM team_members
      WHERE "teamId" = ${teamId} AND (role = 'ADMIN' OR "userId" IN (${actor.userId}, ${targetUserId}))
      ORDER BY id FOR UPDATE`;
    const actorRow = rows.find((r) => r.userId === actor.userId);
    if (!actorRow || (!selfRemoval && actorRow.role !== "ADMIN")) throw refuse("forbidden", 403);
    const target = rows.find((r) => r.userId === targetUserId);
    if (!target) throw refuse("not_found", 404, "member");
    if (target.role === "ADMIN" && rows.filter((r) => r.role === "ADMIN").length === 1) {
      throw refuse("precondition_failed", 409, "last_admin");
    }
    await writeBackUnchanged(db, locked);

    // Steps 3 and 4: the person's project grants, then the tokens they made.
    // The tokens are read from the locking statement, so exactly these are
    // revoked, and a token made a moment ago is among them.
    if (teamProjectIds.length > 0) {
      await db.$queryRaw`
        SELECT id FROM project_members
        WHERE "userId" = ${targetUserId} AND "projectId" IN (${Prisma.join(teamProjectIds)})
        ORDER BY id FOR UPDATE`;
    }
    const tokens = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM agent_tokens
      WHERE "teamId" = ${teamId} AND "createdById" = ${targetUserId} AND "revokedAt" IS NULL
      ORDER BY id FOR UPDATE`;
    tokenIds = tokens.map((t) => t.id);

    // A token of the person may have got a claim in a project of another team
    // since the read of step 1 (the token lock above ends that: a claim checks
    // its token under a share lock). Such a project is locked now, after the
    // rows of steps 2 to 4: the exception to the order named in the head
    // comment. Without it the claim would stay with a revoked token.
    const late = (await claimProjectIds(db, tokenIds)).filter((id) => !locked.includes(id));
    if (late.length > 0) {
      const added = (await lockProjects(db, Prisma.sql`id IN (${Prisma.join(late)})`)).map((p) => p.id);
      await writeBackUnchanged(db, added);
      locked = [...locked, ...added].sort();
    }
    return locked;
  };

  const select = async (db: Db): Promise<string[]> => {
    userClaimIds = await selectHeldClaimTaskIds(db, teamProjectIds, { userId: targetUserId });
    agentClaimIds = await selectHeldClaimTaskIds(db, locked, { agentIds: tokenIds });
    return [...userClaimIds, ...agentClaimIds];
  };

  const write = async (db: Db) => {
    const userReleased = await releaseHeldClaims(db, userClaimIds, { userId: targetUserId });
    const agentReleased = await releaseHeldClaims(db, agentClaimIds, { agentIds: tokenIds });
    // A task a merge holds keeps its claims; then nothing of this removal stands.
    if (userReleased !== userClaimIds.length || agentReleased !== agentClaimIds.length) {
      const all = [...userClaimIds, ...agentClaimIds];
      const writable = await db.task.findMany({ where: withNoLiveMergeReservation({ id: { in: all } }), select: { id: true } });
      const writableIds = new Set(writable.map((t) => t.id));
      const held = all.find((id) => !writableIds.has(id));
      const blocking = held ? await db.task.findUnique({ where: { id: held }, select: { title: true } }) : null;
      throw refuse("merge_in_progress", 409, blocking?.title);
    }

    const grants = await db.projectMember.findMany({
      where: { userId: targetUserId, project: { teamId } },
      select: { projectId: true },
    });
    await db.projectMember.deleteMany({ where: { userId: targetUserId, project: { teamId } } });
    const revoked = tokenIds.length
      ? await db.agentToken.updateMany({ where: { id: { in: tokenIds }, revokedAt: null }, data: { revokedAt: new Date() } })
      : { count: 0 };
    // The person's open invitations in this team: the one for them, and the
    // ones they sent (the accept route already refuses those, this takes them
    // out of the admins' list too). Open project links they made in this
    // team's projects end now; a link also dies at redemption once its creator
    // lost the right to make it.
    await db.teamInvite.deleteMany({ where: { teamId, OR: [{ userId: targetUserId }, { invitedById: targetUserId }] } });
    const endedLinks = await db.projectInvite.updateMany({
      where: { createdById: targetUserId, project: { teamId }, consumedAt: null, expiresAt: { gt: new Date() } },
      data: { expiresAt: new Date() },
    });
    // Every signal addressed to the person in this team's projects goes, read
    // or not: the unread ones would be handed out by the next pickup, the read
    // ones still carry task titles that the signal list returns on request.
    const signals = await db.signal.deleteMany({
      where: { recipientUserId: targetUserId, project: { teamId } },
    });
    const row = await db.teamMember.findUnique({ where: { teamId_userId: { teamId, userId: targetUserId } }, select: { role: true } });
    const gone = await db.teamMember.deleteMany({ where: { teamId, userId: targetUserId } });
    if (!row || gone.count !== 1) throw refuse("not_found", 404, "member");
    return {
      role: row.role,
      userClaims: userClaimIds.length,
      agentClaims: agentClaimIds.length,
      projectIds: grants.map((g) => g.projectId),
      tokensRevoked: revoked.count,
      tokenIds,
      projectLinksEnded: endedLinks.count,
      signalsRemoved: signals.count,
    };
  };

  const result = await mutateGroundingContext(prisma, {
    projectIds: lockParents,
    audit: { actor, reason: "team_member_remove_grounding_context" },
    selectAndAuthorize: select,
    mutate: (db) => write(db),
    didMutate: (r) => r.userClaims + r.agentClaims > 0,
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  });

  await logAuditEvent({
    action: "team.member_removed",
    actorId: actor.userId,
    payload: {
      teamId,
      userId: targetUserId,
      role: result.role,
      selfRemoval,
      projectMembershipsRemoved: result.projectIds.length,
      projectIds: result.projectIds,
      claimsReleased: result.userClaims,
      agentTokensRevoked: result.tokensRevoked,
      agentTokenIds: result.tokenIds,
      agentClaimsReleased: result.agentClaims,
      projectLinksEnded: result.projectLinksEnded,
      signalsRemoved: result.signalsRemoved,
    },
  });
  return {
    ok: true,
    role: result.role,
    selfRemoval,
    projectMembershipsRemoved: result.projectIds.length,
    claimsReleased: result.userClaims,
    agentTokensRevoked: result.tokensRevoked,
    agentClaimsReleased: result.agentClaims,
  };
}
