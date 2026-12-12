import { Hono } from "hono";
import { z } from "zod";
import { zValidate } from "../lib/z-validate.js";
import { teamNameSchema } from "../lib/team-name.js";
import { prisma } from "../lib/prisma.js";
import type { Actor } from "../types/auth.js";
import type { AppVariables } from "../types/hono.js";
import { conflict, forbidden, notFound } from "../middleware/error.js";
import { logAuditEvent } from "../services/audit.js";
import { inviteOrChangeRole } from "../services/team-invites.js";
import { removeTeamMember } from "../services/team-member-removal.js";
import { listUserRepos } from "../services/github-sync.js";
import { readGithubToken } from "../services/github-token-crypto.js";
import { ensureDefaultBoardForProject } from "../services/board-default.js";
import { githubRepoEqualsInsensitive } from "../lib/github-repo-match.js";
import { isGithubFenceConflict } from "../services/grounding-github-fence.js";
import { deleteProjectWithSafeguards, removeStoredAttachments } from "../services/project-deletion.js";
import { createProjectAsMember } from "../services/member-project-create.js";

/** Why a stale project survived the prune; the codes `DELETE /projects/:id` answers with. */
type PruneRetainedReason = "grounding_history_retained" | "grounding_finalization_pending";

export const teamRouter = new Hono<{ Variables: AppVariables }>();

const createTeamSchema = z.object({
  name: teamNameSchema,
  slug: z
    .string()
    .min(1)
    .max(50)
    .regex(/^[a-z0-9-]+$/, "Slug must be lowercase alphanumeric with dashes"),
});

// The same name rule as team creation (`teamNameSchema`, lib/team-name.ts).
// The slug is not part of the body and never changes on rename.
const renameTeamSchema = z.object({
  name: teamNameSchema,
});

function toSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug.slice(0, 100) : "project";
}

async function ensureUniqueProjectSlug(teamId: string, baseName: string): Promise<string> {
  const base = toSlug(baseName);
  let index = 0;
  while (true) {
    const slug = index === 0 ? base : `${base}-${index}`;
    const existing = await prisma.project.findUnique({
      where: { teamId_slug: { teamId, slug } },
      select: { id: true },
    });
    if (!existing) return slug;
    index += 1;
  }
}

// ── List user's teams ─────────────────────────────────────────────────────────

teamRouter.get("/teams", async (c) => {
  const actor = c.get("actor");

  if (actor.type !== "human") {
    return c.json({ teams: [] });
  }

  const memberships = await prisma.teamMember.findMany({
    where: { userId: actor.userId },
    include: {
      team: {
        include: {
          _count: { select: { members: true, projects: true } },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  const teams = memberships.map((m) => ({
    ...m.team,
    role: m.role,
    memberCount: m.team._count.members,
    projectCount: m.team._count.projects,
  }));

  return c.json({ teams });
});

// ── Create team ───────────────────────────────────────────────────────────────

teamRouter.post("/teams", zValidate("json", createTeamSchema, { message: true }), async (c) => {
  const actor = c.get("actor");

  if (actor.type !== "human") {
    return forbidden(c, "Agents cannot create teams");
  }

  const body = c.req.valid("json");

  // Check slug uniqueness
  const existing = await prisma.team.findUnique({ where: { slug: body.slug } });
  if (existing) {
    return c.json({ error: "conflict", message: "Team slug already taken" }, 409);
  }

  // Create team + add creator as ADMIN atomically
  const team = await prisma.$transaction(async (tx) => {
    const newTeam = await tx.team.create({
      data: { name: body.name, slug: body.slug },
    });
    await tx.teamMember.create({
      data: { teamId: newTeam.id, userId: actor.userId, role: "ADMIN" },
    });
    return newTeam;
  });

  await logAuditEvent({
    action: "team.created",
    actorId: actor.userId,
    payload: { teamId: team.id, teamName: team.name },
  });

  return c.json({ team }, 201);
});

// ── Get team ──────────────────────────────────────────────────────────────────

teamRouter.get("/teams/:id", async (c) => {
  const actor = c.get("actor");

  if (actor.type !== "human") {
    return forbidden(c);
  }

  const team = await prisma.team.findUnique({
    where: { id: c.req.param("id") },
    include: {
      members: {
        include: { user: { select: { id: true, login: true, name: true, avatarUrl: true } } },
      },
      _count: { select: { projects: true } },
    },
  });

  if (!team) return notFound(c);

  // Check membership
  const actorMember = team.members.find((m) => m.userId === actor.userId);
  if (!actorMember) return forbidden(c, "Not a member of this team");

  // A team admin also learns how many agent tokens each member created for the
  // team (the ones removing that member revokes, see services/team-member-removal.ts);
  // other members do not see token data.
  if (actorMember.role !== "ADMIN") return c.json({ team });
  const counts = await prisma.agentToken.groupBy({
    by: ["createdById"],
    where: { teamId: team.id, revokedAt: null },
    _count: { _all: true },
  });
  const byCreator = new Map(counts.map((row) => [row.createdById, row._count._all]));
  return c.json({
    team: { ...team, members: team.members.map((m) => ({ ...m, agentTokenCount: byCreator.get(m.userId) ?? 0 })) },
  });
});

// ── Rename team ───────────────────────────────────────────────────────────────

teamRouter.patch("/teams/:id", zValidate("json", renameTeamSchema, { message: true }), async (c) => {
  const actor = c.get("actor");

  if (actor.type !== "human") {
    return forbidden(c, "Agents cannot rename teams");
  }

  const team = await prisma.team.findUnique({ where: { id: c.req.param("id") } });
  if (!team) return notFound(c);

  const membership = await prisma.teamMember.findUnique({
    where: { teamId_userId: { teamId: team.id, userId: actor.userId } },
  });
  if (!membership) return forbidden(c, "Not a member of this team");
  if (membership.role !== "ADMIN") {
    return forbidden(c, "Only team admins can rename the team");
  }

  const { name } = c.req.valid("json");

  // Only the display name is written; the slug is an identifier and stays.
  const updated = await prisma.team.update({
    where: { id: team.id },
    data: { name },
  });

  // Team lifecycle is audited under the `team.` prefix (team.created on
  // POST, team.renamed here) with a team payload; neither write carries a
  // projectId. Rows written before the rename keep `project.created` /
  // `project.updated` and were not migrated.
  void logAuditEvent({
    action: "team.renamed",
    actorId: actor.userId,
    payload: { teamId: team.id, from: team.name, to: updated.name },
  });

  return c.json({ team: updated });
});

// ── Add a member: invite, or change the role of an existing member ───────────
//
// Nobody is put into a team without their consent: for a user who is not a
// member this creates (or renews) an open invite that the user accepts or
// declines themselves (routes/team-invites.ts). A member's role change takes
// effect at once, since they agreed to the team already. The person is named
// by `userId` or by exact `login`, one of the two.

const addMemberSchema = z
  .object({
    userId: z.guid().optional(),
    login: z.string().min(1).max(200).optional(),
    role: z.enum(["HUMAN_MEMBER", "REVIEWER", "ADMIN"]).default("HUMAN_MEMBER"),
  })
  .refine((body) => (body.userId === undefined) !== (body.login === undefined), {
    message: "Give either userId or login, not both and not neither",
  });

teamRouter.post("/teams/:id/members", zValidate("json", addMemberSchema, { message: true }), async (c) => {
  const actor = c.get("actor");

  if (actor.type !== "human") {
    return forbidden(c);
  }

  const team = await prisma.team.findUnique({ where: { id: c.req.param("id") } });
  if (!team) return notFound(c);

  // Only ADMIN can add members
  const actorMembership = await prisma.teamMember.findUnique({
    where: { teamId_userId: { teamId: team.id, userId: actor.userId } },
  });
  if (!actorMembership || actorMembership.role !== "ADMIN") {
    return forbidden(c, "Only team admins can add members");
  }

  const { userId, login, role } = c.req.valid("json");

  const result = await inviteOrChangeRole({
    teamId: team.id,
    actorUserId: actor.userId,
    who: userId !== undefined ? { userId } : { login: login! },
    role,
  });
  if (result.kind === "user_not_found") return notFound(c);
  if (result.kind === "not_admin") return forbidden(c, "Only team admins can add members");
  if (result.kind === "last_admin") {
    return c.json(
      { error: "last_admin", message: "A team needs at least one admin. Make someone else an admin first." },
      409,
    );
  }
  if (result.kind === "member") return c.json({ member: result.member }, 201);
  return c.json({ invite: result.invite }, 201);
});

// ── Remove a member, or leave the team ───────────────────────────────────────
//
// A team admin removes anyone; every member can remove themselves. Removing
// ends all access the membership gave (project grants, claims, the agent
// tokens the person created for this team), see services/team-member-removal.ts.

teamRouter.delete("/teams/:id/members/:userId", async (c) => {
  const actor = c.get("actor");
  if (actor.type !== "human") {
    return forbidden(c, "Agents cannot remove team members");
  }

  const teamId = c.req.param("id");
  const targetUserId = c.req.param("userId");

  const team = await prisma.team.findUnique({ where: { id: teamId }, select: { id: true } });
  if (!team) return notFound(c);

  const actorMembership = await prisma.teamMember.findUnique({
    where: { teamId_userId: { teamId, userId: actor.userId } },
    select: { role: true },
  });
  if (!actorMembership) return forbidden(c, "Not a member of this team");
  const selfRemoval = actor.userId === targetUserId;
  if (!selfRemoval && actorMembership.role !== "ADMIN") {
    return forbidden(c, "Only team admins can remove members");
  }

  const result = await removeTeamMember({ teamId, actor, targetUserId });
  if (result.ok) {
    return c.json({
      success: true,
      ...(result.alreadyRemoved ? { alreadyRemoved: true } : {}),
      projectMembershipsRemoved: result.projectMembershipsRemoved,
      claimsReleased: result.claimsReleased,
      agentTokensRevoked: result.agentTokensRevoked,
      agentClaimsReleased: result.agentClaimsReleased,
      claimsPending: result.claimsPending,
    });
  }
  switch (result.reason) {
    case "not_found":
      return notFound(c);
    case "forbidden":
      return forbidden(c, "Only team admins can remove members");
    case "last_admin":
      return c.json(
        {
          error: "last_admin",
          message: selfRemoval
            ? "You are the last admin of this team. Make someone else an admin before you leave."
            : "This person is the last admin of the team. Make someone else an admin first.",
        },
        409,
      );
    case "conflict":
      return conflict(c, "The team's members are being changed by someone else right now. Nothing was changed. Try again.");
  }
});

// ── Sync team projects from connected GitHub account ─────────────────────────

teamRouter.post("/teams/:id/sync", async (c) => {
  const actor = c.get("actor");
  const teamId = c.req.param("id");

  if (actor.type !== "human") {
    return forbidden(c, "Agents cannot trigger sync");
  }

  const membership = await prisma.teamMember.findUnique({
    where: { teamId_userId: { teamId, userId: actor.userId } },
  });
  if (!membership) {
    return forbidden(c, "Not a member of this team");
  }

  const user = await prisma.user.findUnique({ where: { id: actor.userId } });
  const githubToken = user ? await readGithubToken(user) : null;
  if (!githubToken) {
    return c.json(
      { error: "forbidden", message: "Connect your GitHub account in settings before syncing" },
      403,
    );
  }

  const repos = await listUserRepos(githubToken);
  const repoFullNames = repos.map((repo) => repo.full_name);
  const now = new Date();
  let created = 0;
  let updated = 0;
  let pruned = 0;

  let fenced = 0;
  let pruneDeferred = false;
  // Set when the caller's team ADMIN role is gone at the moment a project is
  // about to be deleted; the prune stops there.
  let roleLostDuringPrune = false;

  // The prune deletes every bound project (with its tasks, comments, artifacts
  // and attachments) that is missing from THIS caller's GitHub repository list,
  // so any member could wipe projects by syncing from an account that sees
  // fewer repositories. Only a team ADMIN prunes; everyone else still creates
  // and updates. There is no instance-wide admin concept in this codebase, so
  // the team role is the whole check.
  const canPrune = membership.role === "ADMIN";

  for (const repo of repos) {
    // GitHub repository names are case-insensitive, while `project.githubRepo`
    // keeps whatever case the binding was written in, so an exact match missed
    // the project and a duplicate was created (then pruned). The exact
    // spelling wins when it exists; otherwise the case-insensitive match
    // (LIKE-escaped, so `my_repo` never selects `my-repo`, see
    // lib/github-repo-match.ts), oldest first so two rows that differ only in
    // case resolve deterministically.
    const existingProject =
      (await prisma.project.findFirst({
        where: { teamId, githubRepo: repo.full_name },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })) ??
      (await prisma.project.findFirst({
        where: { teamId, githubRepo: githubRepoEqualsInsensitive(repo.full_name) },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }));

    try {
      if (existingProject) {
        await prisma.project.update({
          where: { id: existingProject.id },
          data: {
            name: repo.name,
            description: repo.description ?? undefined,
            // GitHub's own spelling keeps the binding in step with every later
            // exact comparison (the `push` sync lookup in
            // services/github-webhook.ts). Written only when it differs, so the
            // row's fenced columns stay unchanged on a plain re-sync.
            ...(existingProject.githubRepo !== repo.full_name
              ? { githubRepo: repo.full_name }
              : {}),
            githubSyncAt: now,
          },
        });
        await ensureDefaultBoardForProject(existingProject.id);
        updated += 1;
        continue;
      }

      const slug = await ensureUniqueProjectSlug(teamId, repo.name);
      // Each new project is written with the caller's team row locked and
      // read again (services/member-project-create.ts); the GitHub list above
      // was fetched before, outside any lock.
      const made = await createProjectAsMember(actor.userId, {
        teamId,
        name: repo.name,
        slug,
        description: repo.description ?? undefined,
        githubRepo: repo.full_name,
        githubSyncAt: now,
      });
      if (!made.ok) {
        // Removed from the team while the sync ran: no further project is created.
        if (made.reason === "not_member") return forbidden(c, "Not a member of this team");
        // The team's members are being changed: skip this repo like a fenced
        // one, the next sync retries it.
        fenced += 1;
        continue;
      }

      await ensureDefaultBoardForProject(made.project.id);
      created += 1;
    } catch (err) {
      // An active repository fence refuses the write. Skip this repo and keep
      // syncing the others; the next sync retries it.
      if (!isGithubFenceConflict(err)) throw err;
      fenced += 1;
    }
  }

  // Stale bindings are picked in code (lowercased) and deleted one project at
  // a time through the same service as `DELETE /projects/:id`, so a project
  // with grounding history or a pending grounding operation is kept and
  // reported instead of failing the sync. Inside each project's transaction
  // the row is checked again (still this team's, still not in the caller's
  // list, case-insensitively), which is the defense in depth the former
  // single DELETE statement carried.
  const pruneRetained: { projectId: string; reason: PruneRetainedReason }[] = [];
  const deletedProjectIds: string[] = [];
  const deferredProjectIds: string[] = [];
  const pruneNotAdmin: { projectId: string; reason: "not_admin" }[] = [];
  if (canPrune && repoFullNames.length > 0) {
    const listed = new Set(repoFullNames.map((fullName) => fullName.toLowerCase()));
    const boundProjects = await prisma.project.findMany({
      where: { teamId, githubRepo: { not: null } },
      select: { id: true, githubRepo: true },
    });
    const staleIds = boundProjects
      .filter(
        (project) =>
          project.githubRepo !== null && !listed.has(project.githubRepo.toLowerCase()),
      )
      .map((project) => project.id)
      // A fixed order keeps a prune that stops early (an unexpected error)
      // deterministic: the same projects are deleted first on a retry.
      .sort();

    try {
      for (const [index, projectId] of staleIds.entries()) {
        const result = await deleteProjectWithSafeguards(prisma, projectId, {
          admit: async (db, project) => {
            if (
              project.teamId !== teamId ||
              project.githubRepo === null ||
              listed.has(project.githubRepo.toLowerCase())
            ) {
              return false;
            }
            // The role read above was taken before the GitHub call and the
            // loop. Read it again with a share lock on the caller's
            // team_members row, so a demotion or removal either lands first
            // (and stops the prune) or waits for this delete. Team ADMIN
            // only: a project admin role never allows the prune.
            const rows = await db.$queryRaw<{ role: string }[]>`
              SELECT role::text AS role FROM team_members
              WHERE "teamId" = ${teamId} AND "userId" = ${actor.userId}
              FOR SHARE`;
            // Assigned on every call, so a retried transaction that reads
            // ADMIN again clears a verdict an earlier attempt left.
            roleLostDuringPrune = rows[0]?.role !== "ADMIN";
            return !roleLostDuringPrune;
          },
        });
        if (!result.ok && roleLostDuringPrune) {
          // The caller is no longer a team admin: this project and every
          // stale project after it stay, and are named in the response.
          for (const id of staleIds.slice(index)) pruneNotAdmin.push({ projectId: id, reason: "not_admin" });
          break;
        }
        if (result.ok) {
          deletedProjectIds.push(projectId);
          await removeStoredAttachments(result.attachmentUrls);
        } else if (result.reason === "retained") {
          pruneRetained.push({ projectId, reason: "grounding_history_retained" });
        } else if (result.reason === "reservation_pending") {
          pruneRetained.push({ projectId, reason: "grounding_finalization_pending" });
        } else if (result.reason === "fenced") {
          // An active grounding fence on this repository refuses the delete.
          // The loop above has already written, so answer 200 and let the
          // next sync retry it instead of turning the sync into a 500.
          pruneDeferred = true;
          deferredProjectIds.push(projectId);
        }
        // "not_found" and "not_eligible": the project vanished or no longer
        // qualifies since it was picked; there is nothing left to prune.
      }
    } finally {
      pruned = deletedProjectIds.length;
      if (pruned > 0 || pruneRetained.length > 0) {
        // The removal is irreversible (the tasks go with the project), so the
        // ids are kept in the audit trail, also when a later project fails
        // the request: `candidateProjectIds` are the stale ids picked,
        // `deletedProjectIds` the ones actually removed, `skippedProjects` the
        // ones kept with the reason, and `deferredProjectIds` the ones an
        // active repository fence postponed to the next sync.
        await logAuditEvent({
          action: "project.synced",
          actorId: actor.userId,
          payload: {
            teamId,
            via: "team_sync_prune",
            candidateProjectIds: staleIds,
            deletedProjectIds,
            deletedCount: pruned,
            skippedProjects: pruneRetained,
            deferredProjectIds,
          },
        });
      }
    }
  }

  // `skippedPrune` keeps its meaning (the caller's list was empty) and is set
  // whatever the role; `pruneSkipped` names the role reason. A non-admin with
  // an empty list therefore gets both, and the message carries the
  // empty-list sentence first and the admin clause after it.
  const skippedPrune = repoFullNames.length === 0;
  const pruneSkipped = canPrune && !roleLostDuringPrune ? null : ("not_admin" as const);

  return c.json({
    synced: repos.length,
    created,
    updated,
    pruned,
    fenced,
    pruneDeferred,
    pruneRetained,
    pruneNotAdmin,
    skippedPrune,
    pruneSkipped,
    message:
      (skippedPrune
        ? "GitHub sync returned 0 repositories; prune was skipped for safety."
        : `Synced ${repos.length} repositories (${created} created, ${updated} updated, ${pruned} pruned)` +
          (fenced > 0
            ? `; ${fenced} skipped because a repository operation is in flight, sync again shortly`
            : "") +
          (pruneDeferred
            ? "; removal of stale projects was postponed because a repository operation is in flight, sync again shortly"
            : "") +
          (pruneRetained.length > 0
            ? `; ${pruneRetained.length} stale project${pruneRetained.length === 1 ? " was" : "s were"} kept because of grounding history or a pending grounding operation (see pruneRetained)`
            : "")) +
      (pruneSkipped ? " Stale projects are only removed by a team admin." : ""),
  });
});
