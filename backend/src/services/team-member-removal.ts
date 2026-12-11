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
 * LOCK ORDER. Every writer that decides from a person's access locks the rows
 * it decides from in this one order, and takes only the part it needs:
 *
 *   1. projects, sorted by id (FOR UPDATE; a link redemption takes FOR KEY
 *      SHARE, which a FOR UPDATE still excludes, and which does not exclude
 *      other redemptions)
 *   2. team_members, in one statement ordered by id
 *   3. project_members
 *   4. agent_tokens, sorted by id
 *   5. tasks, sorted by id (with their grounding binding and cohort rows)
 *
 * Writers: this removal (1 to 5), `DELETE /projects/:id/members/:userId` (1,
 * 2, 3, 5 through mutateGroundingContext and lockGroundingAuthority),
 * `POST /invites/accept` (1, 2, 3), the role change in
 * services/team-invites.ts (2) and the creation of an agent token in
 * repositories/agent-token-repository.ts (2, in share mode). Code that locks
 * rows in this order cannot deadlock with the others; it only waits.
 *
 * The removal therefore runs in read committed, not serializable: each
 * statement reads what the writer it waited for left behind, so a competing
 * writer (a token being created, an admin demoted, a claim made) is waited
 * for and then seen, instead of making the removal fail and start over. A
 * task write (a claim included) takes its project row in share mode
 * (prisma/grounding-github-fence.sql), so while this removal holds the
 * project rows no claim can be made on a task between the read of the claims
 * and their release; one made before is read by the statements that follow.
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
import { groundingTransaction, isTransactionConflict } from "./grounding-transaction.js";
import { logger } from "../lib/logger.js";
import { releaseHeldClaims, selectHeldClaimTaskIds } from "./member-claims.js";
import { GroundingReceiptVerificationError } from "./grounding-receipt.js";
import { withNoLiveMergeReservation } from "./task-merge-reservation.js";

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

/** What one removal touches, read to know which projects to lock. */
interface Scope {
  teamProjectIds: string[];
  tokenIds: string[];
  /** Projects (of any team) where one of those tokens holds a claim. */
  tokenClaimProjectIds: string[];
}

async function readScope(db: Pick<Db, "project" | "agentToken" | "task">, teamId: string, userId: string): Promise<Scope> {
  const [projects, tokens] = await Promise.all([
    db.project.findMany({ where: { teamId }, select: { id: true } }),
    db.agentToken.findMany({ where: { teamId, createdById: userId, revokedAt: null }, select: { id: true } }),
  ]);
  const tokenIds = tokens.map((t) => t.id).sort();
  const claimed =
    tokenIds.length === 0
      ? []
      : await db.task.findMany({
          where: { OR: [{ claimedByAgentId: { in: tokenIds } }, { reviewClaimedByAgentId: { in: tokenIds } }] },
          select: { projectId: true },
          distinct: ["projectId"],
        });
  return {
    teamProjectIds: projects.map((p) => p.id).sort(),
    tokenIds,
    tokenClaimProjectIds: claimed.map((t) => t.projectId).sort(),
  };
}

const refuse = (code: ConstructorParameters<typeof GroundingAccessError>[0], status: 403 | 404 | 409, detail?: string) =>
  new GroundingAccessError(code, status, detail);

export async function removeTeamMember(opts: {
  teamId: string;
  actor: Extract<Actor, { type: "human" }>;
  targetUserId: string;
}): Promise<RemoveTeamMemberResult> {
  const { teamId, actor, targetUserId } = opts;
  // A project deleted between this read and the locks makes the lock step
  // answer "not found": the whole removal runs again on a fresh read.
  for (let attempt = 0; attempt < 3; attempt++) {
    const scope = await readScope(prisma, teamId, targetUserId);
    try {
      return await removeWithScope({ teamId, actor, targetUserId, scope });
    } catch (err) {
      if (err instanceof GroundingAccessError) {
        if (err.code === "forbidden") return { ok: false, reason: "forbidden" };
        if (err.code === "merge_in_progress") return { ok: false, reason: "merge_in_progress", taskTitle: err.detail ?? null };
        // A task of the person has a grounding reservation that is being finalized.
        if (err.code === "grounding_finalization_pending") return { ok: false, reason: "grounding_finalization_pending" };
        if (err.code === "precondition_failed" && err.detail === "last_admin") return { ok: false, reason: "last_admin" };
        if (err.code === "not_found" && err.detail === "member") return { ok: false, reason: "not_found" };
        // A project of the scope vanished: read the scope again.
        if (err.code === "not_found") continue;
      }
      // A conflict or deadlock that survived every retry of the grounding
      // transaction: the team kept changing under the removal, the caller may
      // try again. Any other database error is a fault, not a conflict.
      if (err instanceof GroundingReceiptVerificationError && err.code === "grounding_verification_unavailable") {
        if (isTransactionConflict(err.cause)) return { ok: false, reason: "conflict" };
        logger.error({ err: err.cause ?? err, teamId, targetUserId }, "team member removal failed");
      }
      throw err;
    }
  }
  return { ok: false, reason: "conflict" };
}

async function removeWithScope(input: {
  teamId: string;
  actor: Extract<Actor, { type: "human" }>;
  targetUserId: string;
  scope: Scope;
}): Promise<RemoveTeamMemberResult> {
  const { teamId, actor, targetUserId, scope } = input;
  const locked = [...new Set([...scope.teamProjectIds, ...scope.tokenClaimProjectIds])].sort();
  const selfRemoval = actor.userId === targetUserId;

  // Filled by the selection step, read by the write step of the same transaction.
  let userClaimIds: string[] = [];
  let agentClaimIds: string[] = [];
  let tokenIds: string[] = [];

  const select = async (db: Db): Promise<string[]> => {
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

    // A project made since the scope was read is not locked: read it again.
    const current = await db.project.findMany({ where: { teamId }, select: { id: true } });
    if (current.some((p) => !scope.teamProjectIds.includes(p.id))) throw refuse("not_found", 404);

    // Steps 3 and 4 of the lock order: the person's project grants, then the
    // tokens they made. The tokens are read from the locking statement, so
    // exactly these are revoked, and a token made a moment ago is among them.
    if (scope.teamProjectIds.length > 0) {
      await db.$queryRaw`
        SELECT id FROM project_members
        WHERE "userId" = ${targetUserId} AND "projectId" IN (${Prisma.join(scope.teamProjectIds)})
        ORDER BY id FOR UPDATE`;
    }
    const tokens = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM agent_tokens
      WHERE "teamId" = ${teamId} AND "createdById" = ${targetUserId} AND "revokedAt" IS NULL
      ORDER BY id FOR UPDATE`;
    tokenIds = tokens.map((t) => t.id);
    userClaimIds = await selectHeldClaimTaskIds(db, scope.teamProjectIds, { userId: targetUserId });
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

  const result =
    locked.length > 0
      ? await mutateGroundingContext(prisma, {
          projectIds: locked,
          audit: { actor, reason: "team_member_remove_grounding_context" },
          selectAndAuthorize: select,
          mutate: (db) => write(db),
          didMutate: (r) => r.userClaims + r.agentClaims > 0,
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        })
      : await groundingTransaction(prisma, async (db) => {
          await select(db);
          return write(db);
        }, Prisma.TransactionIsolationLevel.ReadCommitted);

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
