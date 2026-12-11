/**
 * Team invitations (membership by consent).
 *
 *   - `teamInviteAdminRouter` mounts under `/api` and carries the team-admin
 *     routes: list and withdraw the open invites of a team. Creating one is
 *     `POST /teams/:id/members` (routes/teams.ts). The `/api/teams/*`
 *     authMiddleware mount in app.ts already covers these paths.
 *
 *   - `teamInviteRouter` mounts under `/api/team-invites` and carries the
 *     invited user's own routes: list, accept, decline. Only a human can use
 *     them, and only for an invite addressed to them. An invite that is
 *     unknown, someone else's, expired, withdrawn or already used answers the
 *     same 404 on accept and decline; accept also answers it when the inviter
 *     has lost the admin role (decline has no such check, the invite is just
 *     deleted). Accept and decline are bodyless POSTs, so app.ts refuses a
 *     foreign Origin before the session is read.
 */
import { Hono } from "hono";
import { prisma } from "../lib/prisma.js";
import type { Actor } from "../types/auth.js";
import type { AppVariables } from "../types/hono.js";
import { forbidden, notFound } from "../middleware/error.js";
import {
  acceptTeamInvite,
  declineTeamInvite,
  listMyTeamInvites,
  listTeamInvites,
  withdrawTeamInvite,
} from "../services/team-invites.js";

export const teamInviteAdminRouter = new Hono<{ Variables: AppVariables }>();
export const teamInviteRouter = new Hono<{ Variables: AppVariables }>();

// ── Team-admin routes ────────────────────────────────────────────────────────

/** 404 for an unknown team, 403 unless the human actor is an admin of it. */
async function requireTeamAdmin(
  actor: Actor,
  teamId: string,
): Promise<{ ok: true; userId: string } | { ok: false; status: 403 | 404; message?: string }> {
  if (actor.type !== "human") return { ok: false, status: 403 };
  const team = await prisma.team.findUnique({ where: { id: teamId }, select: { id: true } });
  if (!team) return { ok: false, status: 404 };
  const membership = await prisma.teamMember.findUnique({
    where: { teamId_userId: { teamId, userId: actor.userId } },
    select: { role: true },
  });
  if (!membership || membership.role !== "ADMIN") {
    return { ok: false, status: 403, message: "Only team admins can manage invites" };
  }
  return { ok: true, userId: actor.userId };
}

teamInviteAdminRouter.get("/teams/:id/invites", async (c) => {
  const gate = await requireTeamAdmin(c.get("actor") as Actor, c.req.param("id"));
  if (!gate.ok) return gate.status === 404 ? notFound(c) : forbidden(c, gate.message);

  const invites = await listTeamInvites(c.req.param("id"));
  return c.json({ invites });
});

teamInviteAdminRouter.delete("/teams/:id/invites/:inviteId", async (c) => {
  const teamId = c.req.param("id");
  const gate = await requireTeamAdmin(c.get("actor") as Actor, teamId);
  if (!gate.ok) return gate.status === 404 ? notFound(c) : forbidden(c, gate.message);

  const withdrawn = await withdrawTeamInvite({
    teamId,
    inviteId: c.req.param("inviteId"),
    actorUserId: gate.userId,
  });
  if (!withdrawn) return notFound(c);
  return c.json({ success: true });
});

// ── Invited user's routes ────────────────────────────────────────────────────

teamInviteRouter.get("/", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type !== "human") return forbidden(c, "Only people can hold team invites");

  return c.json({ invites: await listMyTeamInvites(actor.userId) });
});

teamInviteRouter.post("/:id/accept", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type !== "human") return forbidden(c, "Only people can accept team invites");

  const member = await acceptTeamInvite({ inviteId: c.req.param("id"), userId: actor.userId });
  if (!member) return notFound(c);
  return c.json({ member });
});

teamInviteRouter.post("/:id/decline", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type !== "human") return forbidden(c, "Only people can decline team invites");

  const declined = await declineTeamInvite({ inviteId: c.req.param("id"), userId: actor.userId });
  if (!declined) return notFound(c);
  return c.json({ success: true });
});
