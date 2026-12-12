/**
 * Per-project invitation endpoints.
 *
 * Two routers live in this module:
 *
 *   - `projectInviteAdminRouter` mounts under `/api`. It carries the
 *     project-admin-only routes for creating, listing, revoking invites
 *     and removing project members. Reuses the existing `/api/projects/*`
 *     auth middleware (set up in app.ts) — the path-prefix match catches
 *     these endpoints because they all live under `/projects/:id/`.
 *
 *   - `inviteAcceptRouter` mounts under `/api/invites`. It carries the
 *     token-keyed preview/accept endpoints used by an authenticated user
 *     who clicked a share link. A separate auth-middleware mount in
 *     app.ts keeps the path simple.
 *
 * Plain invite tokens are returned exactly once at creation time. The
 * persisted `tokenHash` follows the same sha256 pattern as agent_tokens
 * so the same threat model applies: token-database read does not yield
 * usable invites.
 */
import { Hono } from "hono";
import { z } from "zod";
import { zValidate } from "../lib/z-validate.js";
import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { ProjectMemberRole } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import type { Actor } from "../types/auth.js";
import type { AppVariables } from "../types/hono.js";
import { forbidden, mergeInProgressBody, notFound } from "../middleware/error.js";
import { hasProjectAccess, hasProjectRole, isProjectAdmin } from "../services/team-access.js";
import { logAuditEvent } from "../services/audit.js";
import { mutateGroundingContext } from "../services/grounding-context-mutation.js";
import { GroundingAccessError } from "../services/grounding-context.js";
import { releaseHeldClaims, selectHeldClaimTaskIds } from "../services/member-claims.js";
import { lockGroundingAuthority } from "../services/grounding-direct-authority.js";
import { linksWithoutRight, projectInviteRight } from "../services/project-invite-right.js";

export const projectInviteAdminRouter = new Hono<{ Variables: AppVariables }>();
export const inviteAcceptRouter = new Hono<{ Variables: AppVariables }>();
export const sharesAdminRouter = new Hono<{ Variables: AppVariables }>();

const PROJECT_ROLES = ["PROJECT_VIEWER", "PROJECT_CONTRIBUTOR", "PROJECT_ADMIN"] as const;
const DEFAULT_TTL_DAYS = 7;
const MAX_TTL_DAYS = 30;

const createInviteSchema = z.object({
  role: z.enum(PROJECT_ROLES),
  expiresInDays: z.number().int().min(1).max(MAX_TTL_DAYS).optional(),
});

const acceptInviteSchema = z.object({
  token: z.string().min(1),
});

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function generateInviteToken(): { raw: string; hash: string } {
  const raw = `inv_${randomBytes(24).toString("hex")}`;
  return { raw, hash: hashToken(raw) };
}

function publicInvite(invite: {
  id: string;
  projectId: string;
  role: ProjectMemberRole;
  createdById: string;
  expiresAt: Date;
  consumedAt: Date | null;
  consumedById: string | null;
  createdAt: Date;
}) {
  return {
    id: invite.id,
    projectId: invite.projectId,
    role: invite.role,
    createdById: invite.createdById,
    expiresAt: invite.expiresAt,
    consumedAt: invite.consumedAt,
    consumedById: invite.consumedById,
    createdAt: invite.createdAt,
    status:
      invite.consumedAt !== null
        ? ("consumed" as const)
        : invite.expiresAt < new Date()
          ? ("expired" as const)
          : ("pending" as const),
  };
}

// ── Project-scoped admin routes ──────────────────────────────────────────────

projectInviteAdminRouter.post(
  "/projects/:id/invites",
  zValidate("json", createInviteSchema),
  async (c) => {
    const actor = c.get("actor") as Actor;
    if (actor.type !== "human") {
      return forbidden(c, "Only human admins can create invites");
    }

    const projectId = c.req.param("id");
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true, teamId: true, name: true },
    });
    if (!project) return notFound(c);

    const body = c.req.valid("json");

    // The same rule decides at redemption (see /accept) whether the link still
    // counts: PROJECT_ADMIN links need team-admin authority, not only project
    // admin, so the role cannot multiply outside team oversight.
    const right = await projectInviteRight(prisma, {
      userId: actor.userId,
      projectId,
      teamId: project.teamId,
      role: body.role,
    });
    if (right === "not_project_admin") return forbidden(c, "Only project admins can create invites");
    if (right === "not_team_admin") return forbidden(c, "Only team admins can mint PROJECT_ADMIN invites");

    const ttlDays = body.expiresInDays ?? DEFAULT_TTL_DAYS;
    const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
    const { raw, hash } = generateInviteToken();

    const invite = await prisma.projectInvite.create({
      data: {
        projectId,
        tokenHash: hash,
        role: body.role,
        createdById: actor.userId,
        expiresAt,
      },
    });

    void logAuditEvent({
      action: "project.invite_created",
      actorId: actor.userId,
      projectId,
      payload: { inviteId: invite.id, role: body.role, expiresAt },
    });

    return c.json(
      {
        invite: publicInvite(invite),
        plainToken: raw,
      },
      201,
    );
  },
);

projectInviteAdminRouter.get("/projects/:id/invites", async (c) => {
  const actor = c.get("actor") as Actor;
  const projectId = c.req.param("id");

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true },
  });
  if (!project) return notFound(c);

  if (!(await isProjectAdmin(actor, projectId))) {
    return forbidden(c, "Only project admins can view invites");
  }

  const invites = await prisma.projectInvite.findMany({
    where: { projectId },
    orderBy: { createdAt: "desc" },
  });
  // An open link whose creator lost the right to make it answers "expired" at
  // redemption, so the list shows it that way.
  const now = new Date();
  const open = invites.filter((i) => i.consumedAt === null && i.expiresAt >= now);
  const teamId = (await prisma.project.findUnique({ where: { id: projectId }, select: { teamId: true } }))?.teamId;
  const dead = teamId ? await linksWithoutRight(prisma, open.map((i) => ({ ...i, teamId }))) : new Set<string>();

  return c.json({
    invites: invites.map((i) => (dead.has(i.id) ? { ...publicInvite(i), status: "expired" as const } : publicInvite(i))),
  });
});

projectInviteAdminRouter.delete("/projects/:id/invites/:inviteId", async (c) => {
  const actor = c.get("actor") as Actor;
  const projectId = c.req.param("id");
  const inviteId = c.req.param("inviteId");

  const invite = await prisma.projectInvite.findUnique({
    where: { id: inviteId },
    select: { id: true, projectId: true, consumedAt: true, expiresAt: true },
  });
  if (!invite || invite.projectId !== projectId) return notFound(c);

  if (!(await isProjectAdmin(actor, projectId))) {
    return forbidden(c, "Only project admins can revoke invites");
  }

  // Already consumed: nothing to revoke. Already expired: idempotent no-op.
  // Both paths still log the operator's intent for the audit trail.
  if (invite.consumedAt === null && invite.expiresAt > new Date()) {
    await prisma.projectInvite.update({
      where: { id: inviteId },
      data: { expiresAt: new Date() },
    });
  }

  void logAuditEvent({
    action: "project.invite_revoked",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId,
    payload: { inviteId, alreadyConsumed: invite.consumedAt !== null },
  });

  return c.json({ success: true });
});

projectInviteAdminRouter.delete("/projects/:id/members/:userId", async (c) => {
  const actor = c.get("actor") as Actor;
  const projectId = c.req.param("id");
  const targetUserId = c.req.param("userId");

  const member = await prisma.projectMember.findUnique({
    where: { projectId_userId: { projectId, userId: targetUserId } },
    select: { id: true, role: true, userId: true },
  });
  if (!member) return notFound(c);

  const selfRemoval = actor.type === "human" && actor.userId === targetUserId;
  if (!selfRemoval && !(await isProjectAdmin(actor, projectId))) {
    return forbidden(c, "Only project admins can remove members");
  }
  // The person's tokens of other teams reach this project only through the
  // grant that goes now, so their claims here go with it. Tokens of the
  // project's own team keep their access and their claims, live or not.
  let foreignTokenIds: string[] = [];
  let foreignTokenTaskIds: string[] = [];
  let ownTaskIds: string[] = [];
  try {
    const result = await mutateGroundingContext(prisma, {
      projectIds: [projectId],
      audit: { actor, reason: "project_member_remove_grounding_context" },
      selectAndAuthorize: async db => {
        await lockGroundingAuthority(db, actor, projectId);
        const member = await db.projectMember.findUnique({
          where: { projectId_userId: { projectId, userId: targetUserId } },
          select: { id: true, role: true, userId: true },
        });
        if (!member) throw new GroundingAccessError("not_found", 404);
        if (!selfRemoval && !await hasProjectRole(actor, projectId, "ADMIN", db)) {
          throw new GroundingAccessError("forbidden", 403);
        }
        const project = await db.project.findUniqueOrThrow({ where: { id: projectId }, select: { teamId: true } });
        const tokens = await db.agentToken.findMany({
          where: { createdById: targetUserId, teamId: { not: project.teamId } },
          select: { id: true },
        });
        foreignTokenIds = tokens.map(token => token.id);
        foreignTokenTaskIds = await selectHeldClaimTaskIds(db, [projectId], { agentIds: foreignTokenIds });
        ownTaskIds = await selectHeldClaimTaskIds(db, [projectId], { userId: targetUserId });
        return [...ownTaskIds, ...foreignTokenTaskIds];
      },
      mutate: async (db, tasks) => {
        const member = await db.projectMember.findUnique({
          where: { projectId_userId: { projectId, userId: targetUserId } },
          select: { id: true, role: true },
        });
        if (!member) throw new GroundingAccessError("not_found", 404);
        // A task a merge currently holds keeps its claims (see releaseHeldClaims).
        const writable = await releaseHeldClaims(db, tasks.map(task => task.id), { userId: targetUserId });
        // Some claim could not be released because a merge holds its task:
        // refuse the whole removal (the member stays, nothing is released).
        if (writable !== tasks.length) throw new GroundingAccessError("merge_in_progress", 409);
        await releaseHeldClaims(db, foreignTokenTaskIds, { agentIds: foreignTokenIds });
        await db.projectMember.delete({ where: { id: member.id } });
        // `tasks` holds each selected task once: those with the person's own
        // claim and those with a claim of one of their other teams' tokens.
        const tokenOnly = new Set(foreignTokenTaskIds);
        for (const id of ownTaskIds) tokenOnly.delete(id);
        return { member, releasedClaims: writable - tokenOnly.size, agentClaimsReleased: foreignTokenTaskIds.length };
      },
    });

    void logAuditEvent({
      action: "project.member_removed",
      actorId: actor.type === "human" ? actor.userId : undefined,
      projectId,
      payload: {
        removedUserId: targetUserId,
        removedRole: result.member.role,
        selfRemoval,
        claimsReleased: result.releasedClaims,
        agentClaimsReleased: result.agentClaimsReleased,
      },
    });

    return c.json({ success: true, claimsReleased: result.releasedClaims, agentClaimsReleased: result.agentClaimsReleased });
  } catch (err) {
    if (err instanceof GroundingAccessError) {
      if (err.code === "not_found") return notFound(c);
      if (err.code === "forbidden") return forbidden(c, "Only project admins can remove members");
      if (err.code === "merge_in_progress") return c.json(mergeInProgressBody(), 409);
      return c.json({ error: err.code }, 409);
    }
    throw err;
  }
});

// GET /projects/:id/members: read-only list of accepted project members.
// Gated on hasProjectAccess so any member (including shared-link members) can
// see who else has access. Intentionally lighter than the DELETE above: no
// admin guard, read-only data, no audit event needed.
projectInviteAdminRouter.get("/projects/:id/members", async (c) => {
  const actor = c.get("actor") as Actor;
  const projectId = c.req.param("id");

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true },
  });
  if (!project) return notFound(c);

  if (!(await hasProjectAccess(actor, projectId))) {
    return forbidden(c, "Access denied");
  }

  const members = await prisma.projectMember.findMany({
    where: { projectId },
    orderBy: { createdAt: "asc" },
    include: {
      user: {
        select: { id: true, login: true, name: true, avatarUrl: true },
      },
    },
  });

  return c.json({
    members: members.map((m) => ({
      id: m.id,
      userId: m.userId,
      role: m.role,
      joinedAt: m.createdAt,
      user: m.user,
    })),
  });
});

// ── Token-scoped accept routes ───────────────────────────────────────────────

inviteAcceptRouter.post(
  "/preview",
  zValidate("json", acceptInviteSchema),
  async (c) => {
    const { token } = c.req.valid("json");
    const hash = hashToken(token);
    const invite = await prisma.projectInvite.findUnique({
      where: { tokenHash: hash },
      include: {
        project: { select: { id: true, name: true, slug: true, teamId: true } },
        createdBy: { select: { login: true } },
      },
    });

    if (!invite) {
      return c.json({ error: "invalid_token", message: "Invite not found" }, 400);
    }
    if (invite.consumedAt !== null) {
      return c.json({ error: "consumed", message: "Invite already used" }, 400);
    }
    if (invite.expiresAt < new Date()) {
      return c.json({ error: "expired", message: "Invite has expired" }, 400);
    }
    // A link whose creator no longer may hand it out reads like an expired one.
    const right = await projectInviteRight(prisma, {
      userId: invite.createdById,
      projectId: invite.project.id,
      teamId: invite.project.teamId,
      role: invite.role,
    });
    if (right !== "ok") {
      return c.json({ error: "expired", message: "Invite has expired" }, 400);
    }

    return c.json({
      preview: {
        projectId: invite.project.id,
        projectName: invite.project.name,
        projectSlug: invite.project.slug,
        ownerLogin: invite.createdBy.login,
        role: invite.role,
        expiresAt: invite.expiresAt,
      },
    });
  },
);

inviteAcceptRouter.post(
  "/accept",
  zValidate("json", acceptInviteSchema),
  async (c) => {
    const actor = c.get("actor") as Actor;
    if (actor.type !== "human") {
      return forbidden(c, "Only human users can accept invites");
    }

    const { token } = c.req.valid("json");
    const hash = hashToken(token);
    const invite = await prisma.projectInvite.findUnique({
      where: { tokenHash: hash },
      include: { project: { select: { teamId: true } } },
    });

    if (!invite) {
      return c.json({ error: "invalid_token", message: "Invite not found" }, 400);
    }
    if (invite.consumedAt !== null) {
      return c.json({ error: "consumed", message: "Invite already used" }, 400);
    }
    if (invite.expiresAt < new Date()) {
      return c.json({ error: "expired", message: "Invite has expired" }, 400);
    }

    // Already a member through any path (TeamMember or ProjectMember)
    // → 409 conflict, do NOT consume the invite. Lets the operator
    // either hand the invite to someone else or revoke it.
    if (await hasProjectAccess(actor, invite.projectId)) {
      return c.json(
        { error: "already_member", message: "You already have access to this project" },
        409,
      );
    }

    // Consume + grant in a single transaction so a partial failure does
    // not leave a "consumed but no membership" or "membership but token
    // still claimable" state. The invite's tokenHash unique constraint
    // is the additional anti-replay guarantee at the DB level.
    try {
      const redeemed = await prisma.$transaction(async (tx) => {
        // The right that made the link must still stand when it is redeemed.
        // The rows it comes from are locked first, in the order described in
        // services/team-member-removal.ts (the project, the creator's team
        // row, the creator's project row), so a removal or demotion of the
        // creator at this moment is ordered either before (the link is dead)
        // or after (the link was good), and cannot deadlock with this.
        await tx.$queryRaw`SELECT id FROM projects WHERE id = ${invite.projectId} FOR KEY SHARE`;
        await tx.$queryRaw`
          SELECT id FROM team_members
          WHERE "teamId" = ${invite.project.teamId} AND "userId" = ${invite.createdById}
          FOR UPDATE`;
        await tx.$queryRaw`
          SELECT id FROM project_members
          WHERE "projectId" = ${invite.projectId} AND "userId" = ${invite.createdById}
          FOR UPDATE`;
        const right = await projectInviteRight(tx, {
          userId: invite.createdById,
          projectId: invite.projectId,
          teamId: invite.project.teamId,
          role: invite.role,
        });
        // Not consumed: the link stays as it is and reads as expired.
        if (right !== "ok") return "expired" as const;
        // One redemption per link: the first to get here takes it, a second
        // one waits for that row and then finds it taken.
        const taken = await tx.projectInvite.updateMany({
          where: { id: invite.id, consumedAt: null },
          data: { consumedAt: new Date(), consumedById: actor.userId },
        });
        if (taken.count === 0) return "consumed" as const;
        await tx.projectMember.create({
          data: {
            projectId: invite.projectId,
            userId: actor.userId,
            role: invite.role,
            invitedById: invite.createdById,
          },
        });
        return "ok" as const;
      });
      if (redeemed === "consumed") {
        return c.json({ error: "consumed", message: "Invite already used" }, 400);
      }
      if (redeemed === "expired") {
        return c.json({ error: "expired", message: "Invite has expired" }, 400);
      }
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        return c.json(
          { error: "already_member", message: "You already have access to this project" },
          409,
        );
      }
      throw err;
    }

    void logAuditEvent({
      action: "project.invite_consumed",
      actorId: actor.userId,
      projectId: invite.projectId,
      payload: { inviteId: invite.id, role: invite.role },
    });

    // soloMode auto-flip. A project marked soloMode (governanceMode
    // AUTONOMOUS) bypasses the distinct-reviewer gate; that's the right
    // default for one-person setups but wrong the moment a second human
    // joins via a per-project share. When this acceptance brings the
    // ProjectMember count from 0 to 1, flip the project to dual-control.
    // Idempotent: subsequent invitees see the already-non-solo state and
    // this branch is a no-op.
    let soloModeChanged = false;
    const projectState = await prisma.project.findUnique({
      where: { id: invite.projectId },
      select: { soloMode: true, _count: { select: { projectMembers: true } } },
    });
    if (projectState?.soloMode && projectState._count.projectMembers === 1) {
      // The just-consumed invite produced the first ProjectMember row, so
      // _count is exactly 1 here.
      await prisma.project.update({
        where: { id: invite.projectId },
        data: {
          soloMode: false,
          requireDistinctReviewer: true,
          governanceMode: "REQUIRES_DISTINCT_REVIEWER",
        },
      });
      soloModeChanged = true;
      void logAuditEvent({
        action: "project.solo_mode_disabled_by_share",
        actorId: actor.userId,
        projectId: invite.projectId,
        payload: {
          inviteId: invite.id,
          newGovernanceMode: "REQUIRES_DISTINCT_REVIEWER",
        },
      });
    }

    return c.json(
      {
        success: true,
        projectId: invite.projectId,
        role: invite.role,
        soloModeChanged,
      },
      201,
    );
  },
);

// ── Cross-team share visibility (admin) ──────────────────────────────────────
//
// GET /admin/project-shares lists ProjectMember + ProjectInvite state for
// every project where the calling user holds a team-ADMIN role. Scoped to
// the user's admin teams rather than globally because there is no
// "superadmin" concept in this system: a user's authority comes from being
// ADMIN of a specific team. Ops dashboards that need cross-team visibility
// run with a dedicated agent token whose owner is admin of every team
// being aggregated.
//
// Agents are rejected up front since they don't carry a per-user team role
// and per-team ADMIN authority is the entire authz contract here.

sharesAdminRouter.get("/project-shares", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type !== "human") {
    return forbidden(c, "Only human team admins can read share state");
  }

  const adminMemberships = await prisma.teamMember.findMany({
    where: { userId: actor.userId, role: "ADMIN" },
    select: { teamId: true },
  });
  const teamIds = adminMemberships.map((m) => m.teamId);
  if (teamIds.length === 0) {
    return c.json({ projects: [] });
  }

  const now = new Date();
  const projects = await prisma.project.findMany({
    where: {
      teamId: { in: teamIds },
      // Only surface projects with active sharing state. The
      // projectInvites arm is narrowed to pending invites so a project
      // whose only invites are consumed or expired does NOT clutter the
      // dashboard with empty rows.
      OR: [
        { projectMembers: { some: {} } },
        {
          projectInvites: {
            some: { consumedAt: null, expiresAt: { gt: now } },
          },
        },
      ],
    },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      slug: true,
      teamId: true,
      team: { select: { name: true, slug: true } },
      projectMembers: {
        select: {
          userId: true,
          role: true,
          createdAt: true,
          user: { select: { login: true } },
          invitedBy: { select: { login: true } },
        },
        orderBy: { createdAt: "asc" },
      },
      projectInvites: {
        where: { consumedAt: null, expiresAt: { gt: now } },
        select: { id: true, projectId: true, createdById: true, role: true },
      },
    },
  });
  // Links whose creator lost the right to make them read as expired at
  // redemption and are not counted as pending.
  const dead = await linksWithoutRight(
    prisma,
    projects.flatMap((p) => p.projectInvites.map((i) => ({ ...i, teamId: p.teamId }))),
  );

  return c.json({
    projects: projects.map((p) => ({
      projectId: p.id,
      projectName: p.name,
      projectSlug: p.slug,
      teamId: p.teamId,
      teamName: p.team.name,
      teamSlug: p.team.slug,
      members: p.projectMembers.map((m) => ({
        userId: m.userId,
        userLogin: m.user.login,
        role: m.role,
        addedAt: m.createdAt,
        addedByLogin: m.invitedBy.login,
      })),
      pendingInviteCount: p.projectInvites.filter((i) => !dead.has(i.id)).length,
    })),
  });
});
