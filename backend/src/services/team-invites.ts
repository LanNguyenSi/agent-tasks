/**
 * Team membership by consent.
 *
 * An admin cannot put another user into a team: `inviteOrChangeRole` only
 * writes a `TeamInvite`, and the invited user turns it into a `TeamMember`
 * themselves (`acceptTeamInvite`). Every reader of `team_members` therefore
 * keeps reading "this user agreed to belong to this team", which is what the
 * SSO email-link rule (services/sso.ts, `email_link_not_member`) relies on.
 *
 * Invites are deleted when they are accepted, declined or withdrawn. The
 * single `DELETE ... RETURNING` is the compare-and-swap that makes two
 * concurrent accepts, or an accept racing a withdrawal, end in exactly one
 * winner: the loser's statement matches no row and answers "not found".
 */
import type { MemberRole, Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { logAuditEvent } from "./audit.js";

export const TEAM_INVITE_TTL_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

type Db = Prisma.TransactionClient;

const userSelect = { id: true, login: true, name: true, avatarUrl: true } as const;

export interface InviteTarget {
  teamId: string;
  actorUserId: string;
  userId: string;
  role: MemberRole;
}

export type InviteOrRoleResult =
  | { kind: "user_not_found" }
  | { kind: "member"; member: Awaited<ReturnType<typeof prisma.teamMember.update>> }
  | { kind: "invite"; invite: Awaited<ReturnType<typeof prisma.teamInvite.upsert>> };

/**
 * `POST /teams/:id/members` for an actor who is already known to be a team
 * admin. A user who is a member gets the role change right away (they agreed
 * to the team already); anyone else gets an open invite, created or renewed.
 */
export async function inviteOrChangeRole(target: InviteTarget): Promise<InviteOrRoleResult> {
  const { teamId, actorUserId, userId, role } = target;

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!user) return { kind: "user_not_found" };

  const existing = await prisma.teamMember.findUnique({
    where: { teamId_userId: { teamId, userId } },
  });
  if (existing) {
    const member = await prisma.teamMember.update({
      where: { teamId_userId: { teamId, userId } },
      data: { role },
    });
    if (existing.role !== member.role) {
      await logAuditEvent({
        action: "team.member_role_changed",
        actorId: actorUserId,
        payload: { teamId, userId, from: existing.role, to: member.role },
      });
    }
    return { kind: "member", member };
  }

  const expiresAt = new Date(Date.now() + TEAM_INVITE_TTL_DAYS * DAY_MS);
  const before = await prisma.teamInvite.findUnique({
    where: { teamId_userId: { teamId, userId } },
    select: { id: true },
  });
  const invite = await prisma.teamInvite.upsert({
    where: { teamId_userId: { teamId, userId } },
    create: { teamId, userId, role, invitedById: actorUserId, expiresAt },
    update: { role, invitedById: actorUserId, expiresAt },
  });
  await logAuditEvent({
    action: "team.invite_created",
    actorId: actorUserId,
    payload: { teamId, inviteId: invite.id, inviteeId: userId, role, refreshed: before !== null },
  });
  return { kind: "invite", invite };
}

/** The open (not expired) invites of one team, newest first. */
export async function listTeamInvites(teamId: string) {
  return prisma.teamInvite.findMany({
    where: { teamId, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      role: true,
      expiresAt: true,
      createdAt: true,
      user: { select: userSelect },
      invitedBy: { select: userSelect },
    },
  });
}

/** An admin withdraws an invite of their team. False when no such invite exists. */
export async function withdrawTeamInvite(opts: {
  teamId: string;
  inviteId: string;
  actorUserId: string;
}): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ userId: string; role: MemberRole }[]>`
    DELETE FROM team_invites
    WHERE id = ${opts.inviteId} AND "teamId" = ${opts.teamId}
    RETURNING "userId", role`;
  const gone = rows[0];
  if (!gone) return false;
  await logAuditEvent({
    action: "team.invite_revoked",
    actorId: opts.actorUserId,
    payload: { teamId: opts.teamId, inviteId: opts.inviteId, inviteeId: gone.userId, role: gone.role },
  });
  return true;
}

/**
 * The invitee's own open invites. An invite whose inviter is no longer an
 * admin of the team is not shown: accepting it would be refused.
 */
export async function listMyTeamInvites(userId: string) {
  const invites = await prisma.teamInvite.findMany({
    where: { userId, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      teamId: true,
      invitedById: true,
      role: true,
      expiresAt: true,
      createdAt: true,
      team: { select: { id: true, name: true, slug: true } },
      invitedBy: { select: userSelect },
    },
  });
  if (invites.length === 0) return [];
  const admins = await prisma.teamMember.findMany({
    where: {
      role: "ADMIN",
      OR: invites.map((i) => ({ teamId: i.teamId, userId: i.invitedById })),
    },
    select: { teamId: true, userId: true },
  });
  const adminKeys = new Set(admins.map((a) => `${a.teamId}:${a.userId}`));
  return invites
    .filter((i) => adminKeys.has(`${i.teamId}:${i.invitedById}`))
    .map(({ teamId: _teamId, invitedById: _invitedById, ...rest }) => rest);
}

/**
 * Deletes one open invite addressed to `userId` and returns what it held, or
 * null when there is none (unknown id, someone else's invite, expired, or
 * already consumed or withdrawn). One statement, so concurrent callers cannot
 * both receive the row.
 */
async function takeOwnOpenInvite(db: Db, inviteId: string, userId: string) {
  const rows = await db.$queryRaw<{ teamId: string; role: MemberRole; invitedById: string }[]>`
    DELETE FROM team_invites
    WHERE id = ${inviteId} AND "userId" = ${userId} AND "expiresAt" > ${new Date()}
    RETURNING "teamId", role, "invitedById"`;
  return rows[0] ?? null;
}

/**
 * The invitee accepts. In one transaction the invite is consumed and the
 * membership is written with the invited role. The inviter must still be an
 * admin of the team then; otherwise the invite is dead and is consumed
 * without a membership. A demotion that lands at the same moment is ordered
 * either way: accepted just before it, or refused just after it. An existing
 * membership keeps its role.
 * Returns null for every "no such open invite" case, with no hint which.
 */
export async function acceptTeamInvite(opts: { inviteId: string; userId: string }) {
  const result = await prisma.$transaction(async (tx) => {
    const invite = await takeOwnOpenInvite(tx, opts.inviteId, opts.userId);
    if (!invite) return null;

    const inviterIsAdmin = await tx.teamMember.findFirst({
      where: { teamId: invite.teamId, userId: invite.invitedById, role: "ADMIN" },
      select: { id: true },
    });
    if (!inviterIsAdmin) return null;

    const member = await tx.teamMember.upsert({
      where: { teamId_userId: { teamId: invite.teamId, userId: opts.userId } },
      create: { teamId: invite.teamId, userId: opts.userId, role: invite.role },
      update: {},
    });
    return { member, invite };
  });
  if (!result) return null;
  await logAuditEvent({
    action: "team.invite_accepted",
    actorId: opts.userId,
    payload: {
      teamId: result.invite.teamId,
      inviteId: opts.inviteId,
      inviteeId: opts.userId,
      role: result.invite.role,
      invitedById: result.invite.invitedById,
    },
  });
  return result.member;
}

/** The invitee declines: the invite is deleted and no membership is written. */
export async function declineTeamInvite(opts: { inviteId: string; userId: string }): Promise<boolean> {
  const invite = await takeOwnOpenInvite(prisma, opts.inviteId, opts.userId);
  if (!invite) return false;
  await logAuditEvent({
    action: "team.invite_declined",
    actorId: opts.userId,
    payload: {
      teamId: invite.teamId,
      inviteId: opts.inviteId,
      inviteeId: opts.userId,
      role: invite.role,
      invitedById: invite.invitedById,
    },
  });
  return true;
}
