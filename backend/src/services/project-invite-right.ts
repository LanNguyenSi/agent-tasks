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
