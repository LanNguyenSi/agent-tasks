/**
 * The claims a person (or the agent tokens they created) hold on tasks, and
 * how they are given back when that access ends. Shared by
 * `DELETE /projects/:id/members/:userId` and `DELETE /teams/:id/members/:userId`
 * so both end a claim by the same rule.
 *
 * Callers run inside a grounding transaction (services/grounding-context-mutation.ts)
 * that already holds the project and task locks of the tasks selected here.
 */
import type { Prisma } from "@prisma/client";
import { clearReviewPin } from "./review-pin.js";
import { withNoLiveMergeReservation } from "./task-merge-reservation.js";
import { buildTaskStatusFilter, loadWorkflowRows } from "./workflow-status-filter.js";

export type ClaimHolder = { userId: string } | { agentIds: readonly string[] };

/**
 * Tasks in `projectIds` on which the holder has a claim that still counts: a
 * work claim until the task reaches a terminal state of its own workflow, a
 * review claim while it sits in a review-like state of it (`done` and `review`
 * in the built-in workflow).
 */
export async function selectHeldClaimTaskIds(
  db: Prisma.TransactionClient,
  projectIds: readonly string[],
  holder: ClaimHolder,
): Promise<string[]> {
  if ("agentIds" in holder && holder.agentIds.length === 0) return [];
  if (projectIds.length === 0) return [];
  const workflowRows = await loadWorkflowRows(db, { projectId: { in: [...projectIds] } });
  const notTerminal = buildTaskStatusFilter(workflowRows, { kind: "terminal", match: "notIn" });
  const inReview = buildTaskStatusFilter(workflowRows, { kind: "review", match: "in" });
  const claimed: Prisma.TaskWhereInput[] =
    "userId" in holder
      ? [
          { claimedByUserId: holder.userId, AND: [notTerminal] },
          { reviewClaimedByUserId: holder.userId, AND: [inReview] },
        ]
      : [
          { claimedByAgentId: { in: [...holder.agentIds] }, AND: [notTerminal] },
          { reviewClaimedByAgentId: { in: [...holder.agentIds] }, AND: [inReview] },
        ];
  const tasks = await db.task.findMany({
    where: { projectId: { in: [...projectIds] }, OR: claimed },
    select: { id: true },
  });
  return tasks.map((task) => task.id);
}

/**
 * Clears the claims of `holder` on `taskIds` and returns how many of those
 * tasks could be written. A task a merge currently holds keeps its claims: the
 * claims the merge gates decided from must not move before the merge is
 * recorded, so such a task is not written and the count falls short of
 * `taskIds.length`; the caller then refuses the whole operation.
 *
 * A release clears only the columns that name the holder: the person's work
 * claim (with its `claimedAt`) and review claim (with its `reviewClaimedAt`),
 * or the columns that name one of the agent tokens. A different person or
 * agent that holds the other claim on the same task keeps it, and so does the
 * timestamp that belongs to it.
 */
export async function releaseHeldClaims(
  db: Prisma.TransactionClient,
  taskIds: readonly string[],
  holder: ClaimHolder,
): Promise<number> {
  if (taskIds.length === 0) return 0;
  const id = { in: [...taskIds] };
  const [work, review] =
    "userId" in holder
      ? [{ claimedByUserId: holder.userId }, { reviewClaimedByUserId: holder.userId }]
      : [{ claimedByAgentId: { in: [...holder.agentIds] } }, { reviewClaimedByAgentId: { in: [...holder.agentIds] } }];
  const clearWork = "userId" in holder ? { claimedByUserId: null, claimedAt: null } : { claimedByAgentId: null, claimedAt: null };
  const clearReview =
    "userId" in holder
      ? { reviewClaimedByUserId: null, reviewClaimedAt: null, ...clearReviewPin }
      : { reviewClaimedByAgentId: null, reviewClaimedAt: null, ...clearReviewPin };
  await db.task.updateMany({ where: withNoLiveMergeReservation({ id, ...work }), data: clearWork });
  await db.task.updateMany({ where: withNoLiveMergeReservation({ id, ...review }), data: clearReview });
  return db.task.count({ where: withNoLiveMergeReservation({ id }) });
}

/** A person who has been removed from a team, or is being removed. */
export type FormerMember = { teamId: string; userId: string };

/** A task with a claim that its holder can no longer give back. */
export interface OrphanedClaim {
  id: string;
  projectId: string;
  title: string;
  mergeReservedAt: Date | null;
  groundingReserved: boolean;
}

/**
 * Whose claims count as orphaned after a removal from a team, as conditions on
 * a task. Each is decided by the database in the statement that uses it, from
 * the rows as they are then, not from a list read earlier:
 *
 *   - the person, on a task of one of the team's projects, while they have
 *     neither a row in the team nor a grant in that project (someone who was
 *     let in again keeps their claims);
 *   - a revoked token the person created for the team, on a task of any
 *     project (a revoked token can never release a claim itself);
 *   - a token the person created for another team, live or revoked, on a
 *     task of one of the team's projects, on the same condition as the
 *     person's own claims there: such a token reaches the project only
 *     through its creator's grant in it (services/team-access.ts), and it
 *     keeps its claims when the person is let in again.
 */
function orphanedHolders(scope: FormerMember) {
  const lostProject: Prisma.ProjectWhereInput = {
    teamId: scope.teamId,
    projectMembers: { none: { userId: scope.userId } },
    team: { members: { none: { userId: scope.userId } } },
  };
  const revokedToken: Prisma.AgentTokenWhereInput = {
    teamId: scope.teamId,
    createdById: scope.userId,
    revokedAt: { not: null },
  };
  const foreignToken: Prisma.AgentTokenWhereInput = {
    teamId: { not: scope.teamId },
    createdById: scope.userId,
  };
  return {
    userWork: { claimedByUserId: scope.userId, project: lostProject },
    userReview: { reviewClaimedByUserId: scope.userId, project: lostProject },
    agentWork: { claimedByAgent: { is: revokedToken } },
    agentReview: { reviewClaimedByAgent: { is: revokedToken } },
    foreignWork: { claimedByAgent: { is: foreignToken }, project: lostProject },
    foreignReview: { reviewClaimedByAgent: { is: foreignToken }, project: lostProject },
  } satisfies Record<string, Prisma.TaskWhereInput>;
}

/**
 * The former members to look at when no removal names one: every
 * (team, person) that could own an orphaned claim, read from all tasks that
 * hold a claim which still counts, by the rule of `selectHeldClaimTaskIds`.
 * Each holder kind of `orphanedHolders` maps to the pair its scope would have:
 *
 *   - a person's own claim: the team of the project, the person;
 *   - a token's claim: the team of the token and its creator (a revoked token
 *     of that team), and the team of the project and the token's creator (a
 *     token made for another team).
 *
 * This is only the list of whom to ask. It does not say who has lost access:
 * a pair here may be an active member with a claim, and the decision stays in
 * `orphanedHolders` through `orphanedClaimProjectIds` and
 * `selectOrphanedClaims`, which every caller runs per pair. So the list may
 * be longer than the orphaned claims, never shorter: a claim that an orphaned
 * holder condition selects has the status condition and the holder of one of
 * the four conditions below, and its pair is among the ones returned.
 */
export async function orphanedClaimCandidates(db: Pick<Prisma.TransactionClient, "task" | "workflow">): Promise<FormerMember[]> {
  const claimed: Prisma.TaskWhereInput[] = [
    { claimedByUserId: { not: null } },
    { reviewClaimedByUserId: { not: null } },
    { claimedByAgentId: { not: null } },
    { reviewClaimedByAgentId: { not: null } },
  ];
  const workflowRows = await loadWorkflowRows(db, { project: { tasks: { some: { OR: claimed } } } });
  const notTerminal = buildTaskStatusFilter(workflowRows, { kind: "terminal", match: "notIn" });
  const inReview = buildTaskStatusFilter(workflowRows, { kind: "review", match: "in" });
  const token = { select: { teamId: true, createdById: true } } as const;
  const tasks = await db.task.findMany({
    where: {
      OR: [
        { claimedByUserId: { not: null }, AND: [notTerminal] },
        { reviewClaimedByUserId: { not: null }, AND: [inReview] },
        { claimedByAgentId: { not: null }, AND: [notTerminal] },
        { reviewClaimedByAgentId: { not: null }, AND: [inReview] },
      ],
    },
    select: {
      claimedByUserId: true,
      reviewClaimedByUserId: true,
      project: { select: { teamId: true } },
      claimedByAgent: token,
      reviewClaimedByAgent: token,
    },
    distinct: ["projectId", "claimedByUserId", "reviewClaimedByUserId", "claimedByAgentId", "reviewClaimedByAgentId"],
  });
  const pairs = new Map<string, FormerMember>();
  const add = (teamId: string, userId: string | null | undefined) => {
    if (userId) pairs.set(`${teamId}:${userId}`, { teamId, userId });
  };
  for (const task of tasks) {
    add(task.project.teamId, task.claimedByUserId);
    add(task.project.teamId, task.reviewClaimedByUserId);
    for (const agent of [task.claimedByAgent, task.reviewClaimedByAgent]) {
      if (!agent) continue;
      add(agent.teamId, agent.createdById);
      add(task.project.teamId, agent.createdById);
    }
  }
  return [...pairs.values()].sort((a, b) => (a.teamId + a.userId).localeCompare(b.teamId + b.userId));
}

/** Projects with a task that names an orphaned holder, whether or not that claim still counts. */
export async function orphanedClaimProjectIds(
  db: Pick<Prisma.TransactionClient, "task">,
  scope: FormerMember,
): Promise<string[]> {
  const holders = orphanedHolders(scope);
  const tasks = await db.task.findMany({
    where: { OR: Object.values(holders) },
    select: { projectId: true },
    distinct: ["projectId"],
    orderBy: { projectId: "asc" },
  });
  return tasks.map((task) => task.projectId);
}

/**
 * The tasks of `projectIds` with an orphaned claim that still counts, by the
 * rule of `selectHeldClaimTaskIds` (work claim until a terminal state, review
 * claim while in a review-like state). The holder condition and the claim are
 * read in one statement.
 */
export async function selectOrphanedClaims(
  db: Pick<Prisma.TransactionClient, "task" | "workflow">,
  scope: FormerMember,
  projectIds: readonly string[],
): Promise<OrphanedClaim[]> {
  if (projectIds.length === 0) return [];
  const workflowRows = await loadWorkflowRows(db, { projectId: { in: [...projectIds] } });
  const notTerminal = buildTaskStatusFilter(workflowRows, { kind: "terminal", match: "notIn" });
  const inReview = buildTaskStatusFilter(workflowRows, { kind: "review", match: "in" });
  const holders = orphanedHolders(scope);
  const userClaim = [
    { ...holders.userWork, AND: [notTerminal] },
    { ...holders.userReview, AND: [inReview] },
  ];
  const agentClaim = [
    { ...holders.agentWork, AND: [notTerminal] },
    { ...holders.agentReview, AND: [inReview] },
    { ...holders.foreignWork, AND: [notTerminal] },
    { ...holders.foreignReview, AND: [inReview] },
  ];
  const projectId = { in: [...projectIds] };
  const select = { id: true, projectId: true, title: true, mergeReservedAt: true, groundingCohort: { select: { reservationId: true } } } as const;
  const tasks = await db.task.findMany({ where: { projectId, OR: [...userClaim, ...agentClaim] }, select, orderBy: { id: "asc" } });
  return tasks.map((task) => ({
    id: task.id,
    projectId: task.projectId,
    title: task.title,
    mergeReservedAt: task.mergeReservedAt,
    groundingReserved: Boolean(task.groundingCohort?.reservationId),
  }));
}

/**
 * Clears the orphaned claims on `taskIds`. Every write carries the holder
 * condition itself, so a claim whose holder got access back in the meantime
 * stays, and so does the claim of anyone else on the same task. A task a merge
 * currently holds is not written (see `releaseHeldClaims`). Claims that no
 * longer count (a work claim on a finished task) are left as they are, as a
 * record of who did the work. Returns how many claims were cleared, the
 * person's own and those of their tokens (of this team and of other teams).
 */
export async function releaseOrphanedClaims(
  db: Prisma.TransactionClient,
  scope: FormerMember,
  taskIds: readonly string[],
): Promise<{ user: number; agent: number }> {
  if (taskIds.length === 0) return { user: 0, agent: 0 };
  const id = { in: [...taskIds] };
  const holders = orphanedHolders(scope);
  const userWork = await db.task.updateMany({ where: withNoLiveMergeReservation({ id, ...holders.userWork }), data: { claimedByUserId: null, claimedAt: null } });
  const userReview = await db.task.updateMany({ where: withNoLiveMergeReservation({ id, ...holders.userReview }), data: { reviewClaimedByUserId: null, reviewClaimedAt: null, ...clearReviewPin } });
  const agentWork = await db.task.updateMany({ where: withNoLiveMergeReservation({ id, ...holders.agentWork }), data: { claimedByAgentId: null, claimedAt: null } });
  const agentReview = await db.task.updateMany({ where: withNoLiveMergeReservation({ id, ...holders.agentReview }), data: { reviewClaimedByAgentId: null, reviewClaimedAt: null, ...clearReviewPin } });
  const foreignWork = await db.task.updateMany({ where: withNoLiveMergeReservation({ id, ...holders.foreignWork }), data: { claimedByAgentId: null, claimedAt: null } });
  const foreignReview = await db.task.updateMany({ where: withNoLiveMergeReservation({ id, ...holders.foreignReview }), data: { reviewClaimedByAgentId: null, reviewClaimedAt: null, ...clearReviewPin } });
  return {
    user: userWork.count + userReview.count,
    agent: agentWork.count + agentReview.count + foreignWork.count + foreignReview.count,
  };
}
