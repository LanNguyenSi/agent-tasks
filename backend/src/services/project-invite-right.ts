/**
 * Who may hand out a project invite link, as one rule for both ends of the
 * link: the route that creates it and the route that redeems it. A link is
 * only as good as the right of the person who made it, so a link whose
 * creator lost that right (removed from the team, demoted) stops working
 * even though it was valid when it was made.
 */
import { getUserRoleInTeam, type ProjectAccessDatabase } from "../repositories/team-repository.js";
import { hasProjectRole } from "./team-access.js";

export type ProjectInviteRight = "ok" | "not_project_admin" | "not_team_admin";

export async function projectInviteRight(
  db: ProjectAccessDatabase,
  who: { userId: string; projectId: string; teamId: string; role: string },
): Promise<ProjectInviteRight> {
  if (!(await hasProjectRole({ type: "human", userId: who.userId }, who.projectId, "ADMIN", db))) {
    return "not_project_admin";
  }
  // Handing out PROJECT_ADMIN needs team-admin authority, not only project
  // admin: otherwise a project admin who got there through a link could mint
  // more admin links outside team oversight.
  if (who.role === "PROJECT_ADMIN" && (await getUserRoleInTeam(who.teamId, who.userId, db)) !== "ADMIN") {
    return "not_team_admin";
  }
  return "ok";
}

/**
 * The same rule over roles that are already known, for a list of links where
 * one query per link would be too many. `teamRole` and `projectRole` are the
 * creator's roles in the project's team and in the project (null: none).
 */
export function projectInviteRightFromRoles(roles: {
  teamRole: string | null;
  projectRole: string | null;
  linkRole: string;
}): ProjectInviteRight {
  if (roles.teamRole !== "ADMIN" && roles.projectRole !== "PROJECT_ADMIN") return "not_project_admin";
  if (roles.linkRole === "PROJECT_ADMIN" && roles.teamRole !== "ADMIN") return "not_team_admin";
  return "ok";
}

/**
 * Ids of the open links among `links` whose creator no longer has the right to
 * have made them, in two queries however many links there are. A link like
 * that reads as expired (see `projectInviteRight`).
 */
export async function linksWithoutRight(
  db: Pick<ProjectAccessDatabase, "teamMember" | "projectMember">,
  links: readonly { id: string; projectId: string; teamId: string; createdById: string; role: string }[],
): Promise<Set<string>> {
  const dead = new Set<string>();
  if (links.length === 0) return dead;
  const creators = [...new Set(links.map((l) => l.createdById))];
  const [teamRows, projectRows] = await Promise.all([
    db.teamMember.findMany({
      where: { userId: { in: creators }, teamId: { in: [...new Set(links.map((l) => l.teamId))] } },
      select: { teamId: true, userId: true, role: true },
    }),
    db.projectMember.findMany({
      where: { userId: { in: creators }, projectId: { in: [...new Set(links.map((l) => l.projectId))] } },
      select: { projectId: true, userId: true, role: true },
    }),
  ]);
  const teamRole = new Map(teamRows.map((r) => [`${r.teamId}:${r.userId}`, r.role]));
  const projectRole = new Map(projectRows.map((r) => [`${r.projectId}:${r.userId}`, r.role]));
  for (const l of links) {
    const right = projectInviteRightFromRoles({
      teamRole: teamRole.get(`${l.teamId}:${l.createdById}`) ?? null,
      projectRole: projectRole.get(`${l.projectId}:${l.createdById}`) ?? null,
      linkRole: l.role,
    });
    if (right !== "ok") dead.add(l.id);
  }
  return dead;
}
