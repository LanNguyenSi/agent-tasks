/**
 * Removing a person from a team (`DELETE /api/teams/:id/members/:userId`).
 *
 * The removal has two steps, each with its own transactions.
 *
 * STEP 1 ends the access, in one short transaction that locks only the rows
 * access is read from, in the order of lockGroundingAuthority
 * (services/grounding-direct-authority.ts):
 *
 *   1. team_members: the team's admin rows plus the rows of the two people
 *      involved, locked for update in one statement ordered by id
 *   2. project_members: the person's grants in this team's projects, locked
 *      by the statement that deletes them
 *   3. agent_tokens: the live tokens the person created for this team, locked
 *      by the statement that revokes them
 *
 * Only the first is a lock statement of its own: it decides who may do this
 * and that the team keeps an admin, and it fixes the set of the person's
 * tokens (a token is created under a share lock on its creator's team row).
 * The grants and the tokens need no lock before their write, the write takes
 * the row locks itself. Then the invitations the person got or sent in this
 * team are deleted, the open project links they made are ended, the signals
 * addressed to them in this team's projects are deleted, and the membership
 * goes. Before it commits, the transaction reads the claims this leaves
 * without a holder who has access; step 2 works from that list. Step 1 takes
 * no project, task or advisory lock, so no write to a task or a project can
 * make it wait or deadlock on those rows. What can make it wait is another
 * holder of the three kinds of rows above (a claim, a token creation or a
 * project creation of one of these people holds a share lock on a row for the
 * length of its own transaction) and a database connection pool with no free
 * connection. Step 1 has STEP1_WAIT_MS in all for both; a wait over that
 * limit or a deadlock is tried again while attempts and time are left, and
 * only then answered as `conflict` with nothing changed.
 *
 * Why this is enough to end the claims too: every transaction that writes a
 * claim holder reads that holder's access rows in share mode first (the four
 * own-claim writers through lockGroundingAuthority, the admin reassign for
 * its target in routes/tasks.ts). Such a writer either commits before step 1
 * gets its locks, and step 2 finds the claim, or it reads after step 1 and
 * finds the access gone. A token the person created for another team reaches
 * this team's projects only through the person's grant there, and its claim
 * writer reads the same rows of the person. So after the commit of step 1 no
 * new claim of the person or of any token they created in this team's
 * projects and no new claim of the revoked tokens is written, unless the
 * person is let in again.
 *
 * STEP 2 releases those claims and can be repeated. It starts after the commit
 * of step 1. The list read in step 1 only says which projects to visit: each
 * of them gets one small grounding transaction (project, then tasks,
 * services/grounding-context-mutation.ts) that selects the claims again by
 * the predicate of services/member-claims.ts (the person's claims on tasks of
 * this team's projects while they have neither a team row nor a grant in that
 * project, the claims there of the tokens they created for other teams on the
 * same condition, and the claims of the revoked tokens they created for this
 * team, in any project) and clears them with the same predicate in the write. A
 * task that a merge or a grounding finalization holds is left out and keeps
 * its claim; the rest of the project is released. Such a transaction waits
 * in line for its project row, holding nothing; with that row it takes the
 * task rows that are free at that moment and skips the others. A task write
 * that already has its task row asks for the project row next, so waiting
 * for that task row would be a deadlock. A project with a skipped task, or
 * whose transaction fails (a lock wait over its limit), is tried again while
 * there is time.
 *
 * The time is REQUEST_BUDGET_MS from the start of the call, and it is a hard
 * limit: when it is reached step 2 stops waiting for whatever it has under
 * way (a transaction or a read that waits for a database connection or a
 * lock) and the call answers. A transaction that was only waiting for a lock
 * is over by then, its lock wait is set to end before. One that was still
 * waiting for a database connection goes on by itself and either releases its
 * claims a moment later or fails; the answer does not know which and lists
 * those claims as pending.
 *
 * AFTER THE ANSWER the claims it listed as pending keep being tried, in this
 * process, for FOLLOW_UP_BUDGET_MS at most (releaseAfterAnswer). That is
 * step 2 again and nothing else. It is not durable: a restart ends it. What
 * it leaves is picked up by the periodic sweep (services/orphaned-claim-sweep.ts),
 * which runs the same predicate and the same project transaction for every
 * person with claims, whether or not a removal ever named them.
 *
 * Once step 1 has committed the caller always gets the removal as done.
 * Claims that are still there are returned as `claimsPending`, each with the
 * reason and a hint when to try again. They are read once more at the end;
 * when that read does not come back in time they are named from the list of
 * step 1 without the tasks step 2 wrote. Calling the removal again for a person
 * who is no longer a member runs step 2 alone and reports `alreadyRemoved`;
 * when it finds nothing to release and nothing pending the person is simply
 * not a member (`not_found`).
 *
 * Limits.
 *   - A plain write to a task (a field, a comment, an artifact) checks access
 *     before its own write and takes no access row lock. One that was let in
 *     before step 1 can still commit after it, as after any token revocation.
 *     It cannot set a claim.
 *   - Between step 1 and a complete step 2 a task can carry a claim of
 *     someone without access. A grounding finalization has no deadline here,
 *     so such a claim can stay until the removal is called again after it or the
 *     periodic sweep reaches it.
 *     So can the claim on a task that several writers change at once without
 *     a pause: its row is never free when step 2 has the project row.
 *   - A token the person created for another team keeps its claims in this
 *     team's projects while the person has a team row or a grant in that
 *     project, the same rule as for the person's own claims, although such a
 *     token reaches the project only through the grant.
 *   - A claim in a project whose id is not a GUID is never released here: the
 *     grounding path refuses such a project. It is reported as pending.
 *   - The limits above are those of this service. The route reads the team
 *     and the caller's row before it, and the session is read before that;
 *     with no free database connection those reads wait on their own.
 *
 * The team never loses its last admin: the statement of lock 1 takes the admin
 * rows of the team, so a second writer that can take an admin away waits
 * there, then counts the admins that are really left.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import type { Actor } from "../types/auth.js";
import { logAuditEvent } from "./audit.js";
import { GroundingAccessError } from "./grounding-context.js";
import { mutateGroundingContext, type SystemActor } from "./grounding-context-mutation.js";
import {
  orphanedClaimProjectIds,
  releaseOrphanedClaims,
  selectOrphanedClaims,
  type FormerMember,
  type OrphanedClaim,
} from "./member-claims.js";
import { isMergeReservationLive, mergeReservationRetryAfterSeconds } from "./task-merge-reservation.js";

type Db = Prisma.TransactionClient;
type HumanActor = Extract<Actor, { type: "human" }>;

/**
 * Time step 1 has in all, over all its attempts, for a database connection
 * and for its lock waits, and the number of attempts.
 */
const STEP1_WAIT_MS = 2000;
const STEP1_ATTEMPTS = 3;
/**
 * The longest lock wait of one transaction of step 2 once it has its project
 * row. It is kept well under the database's deadlock_timeout (1 s unless
 * configured otherwise): a task write holds its task row and then asks for
 * the project row (the trigger grounding_github_task_guard). Step 2 does not
 * wait for a task row at all, and for whatever else it meets while it holds
 * the project row it gives up its wait and its locks before the database
 * looks for a deadlock, so a task write is never picked as the victim.
 */
const STEP2_LOCK_TIMEOUT_MS = 250;
/**
 * The longest wait of one transaction of step 2 for its project row, the
 * first lock it takes. It holds nothing while it waits there, so no deadlock
 * can form, and the wait may be much longer than the one above: it stands in
 * line there behind the task writes of the project. In the call it is cut to
 * what is left of the call's time.
 */
const STEP2_PROJECT_WAIT_MS = 5000;
/**
 * What a transaction of step 2 needs besides its lock wait. Its lock wait is
 * set to end this long before the time of the call is up, and none is started
 * with less than twice this left: a transaction that only waits for a lock is
 * over, one way or the other, when the call answers.
 */
const STEP2_SETTLE_MS = 100;
/** The call answers no later than this after it began: step 2 is cut off here, whatever it waits for. */
const REQUEST_BUDGET_MS = 3500;
/**
 * After the answer the claims that were still there keep being tried, in this
 * process: in rounds of at most FOLLOW_UP_ROUND_MS, with a pause between two
 * rounds that doubles from the first to the longest, until none is left or
 * FOLLOW_UP_BUDGET_MS have passed since the answer. Nothing carries this over
 * a restart of the process.
 */
const FOLLOW_UP_BUDGET_MS = 60_000;
const FOLLOW_UP_ROUND_MS = 6000;
const FOLLOW_UP_FIRST_PAUSE_MS = 250;
const FOLLOW_UP_LONGEST_PAUSE_MS = 4000;
/** Hints for a claim that is still there: no deadline is known for these two reasons. */
const RETRY_AFTER_GROUNDING_SECONDS = 30;
const RETRY_AFTER_BUSY_SECONDS = 5;

export interface PendingClaim {
  taskId: string;
  title: string;
  /** Why the claim is still there: a merge or a grounding finalization holds the task, or its release did not get through in time. */
  reason: "merge_in_progress" | "grounding_finalization_pending" | "retry";
  retryAfterSeconds: number;
}

export type RemoveTeamMemberResult =
  | {
      ok: true;
      /** The person was not a member any more; only claims left from an earlier removal were handled. */
      alreadyRemoved: boolean;
      selfRemoval: boolean;
      projectMembershipsRemoved: number;
      claimsReleased: number;
      agentTokensRevoked: number;
      agentClaimsReleased: number;
      claimsPending: PendingClaim[];
    }
  | { ok: false; reason: "not_found" | "forbidden" | "last_admin" | "conflict" };

class Refused extends Error {
  constructor(readonly reason: "forbidden" | "last_admin") {
    super(reason);
  }
}

/** The database's code of a failed statement, through either of Prisma's two error shapes. */
function databaseErrorCode(error: unknown): string | null {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === "P2034") return "40P01";
    if (error.code === "P2010") return String(error.meta?.code ?? "");
  }
  const text = error instanceof Error ? error.message : "";
  return /\b(40P01|55P03|40001)\b/.exec(text)?.[1] ?? null;
}

/** A deadlock or a lock wait over its limit: the same statements can get through a moment later. */
const isLockFailure = (error: unknown) => ["40P01", "55P03"].includes(databaseErrorCode(error) ?? "");

/** No database connection came free in the time the transaction was given to start. */
const isNoConnection = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2028" && error.message.includes("Unable to start a transaction");

const TIME_UP = Symbol("time up");

/**
 * The outcome of `work`, or TIME_UP when `deadline` comes first. The work is
 * not stopped by that: it goes on, and its outcome is dropped.
 */
async function before<T>(deadline: number, work: Promise<T>): Promise<T | typeof TIME_UP> {
  work.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<typeof TIME_UP>((resolve) => {
    timer = setTimeout(() => resolve(TIME_UP), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([work, timeUp]);
  } finally {
    clearTimeout(timer);
  }
}

const setLockTimeout = (db: Db, ms: number) =>
  db.$executeRaw`SELECT set_config('lock_timeout', ${String(Math.max(1, Math.floor(ms)))}, true)`;

interface AccessEnded {
  role: string;
  projectIds: string[];
  tokenIds: string[];
  tokensRevoked: number;
  projectLinksEnded: number;
  signalsRemoved: number;
}

/**
 * Step 1. `ended` is null when the person is not a member of the team; `claims`
 * are the claims without a holder who has access, as this transaction leaves them.
 */
async function endAccess(
  teamId: string,
  actor: HumanActor,
  targetUserId: string,
  deadline: number,
): Promise<{ ended: AccessEnded | null; claims: OrphanedClaim[] }> {
  const selfRemoval = actor.userId === targetUserId;
  const scope: FormerMember = { teamId, userId: targetUserId };
  return prisma.$transaction(
    async (db) => {
      const claimsLeft = async () => selectOrphanedClaims(db, scope, await orphanedClaimProjectIds(db, scope));
      // Each statement that can wait for a lock gets what is left of the time.
      const limitWait = () => setLockTimeout(db, deadline - Date.now());
      await limitWait();

      // Lock 1, and who may do this.
      const rows = await db.$queryRaw<{ id: string; userId: string; role: string }[]>`
        SELECT id, "userId", role::text AS role FROM team_members
        WHERE "teamId" = ${teamId} AND (role = 'ADMIN' OR "userId" IN (${actor.userId}, ${targetUserId}))
        ORDER BY id FOR UPDATE`;
      const actorRow = rows.find((r) => r.userId === actor.userId);
      if (!actorRow || (!selfRemoval && actorRow.role !== "ADMIN")) throw new Refused("forbidden");
      const target = rows.find((r) => r.userId === targetUserId);
      if (!target) return { ended: null, claims: await claimsLeft() };
      if (target.role === "ADMIN" && rows.filter((r) => r.role === "ADMIN").length === 1) throw new Refused("last_admin");

      // The grants and the tokens: each statement locks the rows it writes and
      // reports exactly those. No token of the person can be added meanwhile,
      // a token is created under a share lock on the row lock 1 holds.
      await limitWait();
      const grants = await db.$queryRaw<{ projectId: string }[]>`
        DELETE FROM project_members pm
        WHERE pm."userId" = ${targetUserId}
          AND pm."projectId" IN (SELECT p.id FROM projects p WHERE p."teamId" = ${teamId})
        RETURNING pm."projectId"`;
      await limitWait();
      const revokedAt = new Date();
      const revoked = await db.agentToken.updateMany({ where: { teamId, createdById: targetUserId, revokedAt: null }, data: { revokedAt } });
      const tokens = revoked.count
        ? await db.agentToken.findMany({ where: { teamId, createdById: targetUserId, revokedAt }, select: { id: true }, orderBy: { id: "asc" } })
        : [];
      const tokenIds = tokens.map((t) => t.id);

      await limitWait();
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
      const signals = await db.signal.deleteMany({ where: { recipientUserId: targetUserId, project: { teamId } } });
      await db.teamMember.deleteMany({ where: { teamId, userId: targetUserId } });
      const ended: AccessEnded = {
        role: target.role,
        projectIds: grants.map((g) => g.projectId).sort(),
        tokenIds,
        tokensRevoked: revoked.count,
        projectLinksEnded: endedLinks.count,
        signalsRemoved: signals.count,
      };
      return { ended, claims: await claimsLeft() };
    },
    { maxWait: Math.max(1, deadline - Date.now()), timeout: 20000 },
  );
}

/**
 * One project of step 2: releases what the predicate selects, no merge or
 * grounding finalization holds and no task write has locked at this moment.
 * `skipped` counts the tasks left out for the last reason. The periodic sweep
 * (services/orphaned-claim-sweep.ts) releases through this same transaction,
 * with the system as `actor` and a reason of its own; a failure of the
 * transaction (a lock wait over its limit, a project the grounding path
 * refuses) is thrown to the caller.
 */
export async function releaseInProject(
  scope: FormerMember,
  actor: HumanActor | SystemActor,
  projectId: string,
  deadline: number,
  reason = "team_member_remove_grounding_context",
) {
  let free: OrphanedClaim[] = [];
  let skipped = 0;
  const written = await mutateGroundingContext(prisma, {
    projectIds: [projectId],
    lockTimeoutMs: Math.min(deadline - Date.now() - STEP2_SETTLE_MS, STEP2_PROJECT_WAIT_MS),
    audit: { actor, reason },
    selectAndAuthorize: async (db) => {
      // The project row is locked now. A task write that already has its task
      // row waits for the project row from here on, and would never give its
      // row up to this transaction: such a task is left out, not waited for.
      await setLockTimeout(db, Math.min(deadline - Date.now() - STEP2_SETTLE_MS, STEP2_LOCK_TIMEOUT_MS));
      const wanted = (await selectOrphanedClaims(db, scope, [projectId])).filter((claim) => held(claim) === null);
      const locked = wanted.length
        ? await db.$queryRaw<{ id: string }[]>`
            SELECT id FROM tasks WHERE id IN (${Prisma.join(wanted.map((claim) => claim.id))})
            ORDER BY id FOR UPDATE SKIP LOCKED`
        : [];
      const got = new Set(locked.map((row) => row.id));
      free = wanted.filter((claim) => got.has(claim.id));
      skipped = wanted.length - free.length;
      return free.map((claim) => claim.id);
    },
    // The counts are the rows written: a merge may have taken a task, or the
    // person may have been let in again, between the selection and the lock.
    mutate: (db) => releaseOrphanedClaims(db, scope, free.map((claim) => claim.id)),
    didMutate: (r) => r.user + r.agent > 0,
    // The write carries the holder condition itself and decides from the rows
    // it locks, so the outcome is the same at either level; this one only
    // spares the transaction the serialization failures and their retries.
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  });
  return { ...written, taskIds: free.map((claim) => claim.id), skipped };
}

/** What holds a task's claims in place, if anything. */
function held(claim: OrphanedClaim, now = new Date()): "merge_in_progress" | "grounding_finalization_pending" | null {
  if (claim.mergeReservedAt && isMergeReservationLive({ mergeReservedAt: claim.mergeReservedAt }, now)) return "merge_in_progress";
  return claim.groundingReserved ? "grounding_finalization_pending" : null;
}

function pendingOf(claim: OrphanedClaim, now = new Date()): PendingClaim {
  const reason = held(claim, now) ?? "retry";
  const retryAfterSeconds =
    reason === "merge_in_progress" && claim.mergeReservedAt
      ? mergeReservationRetryAfterSeconds({ mergeReservedAt: claim.mergeReservedAt }, now)
      : reason === "grounding_finalization_pending"
        ? RETRY_AFTER_GROUNDING_SECONDS
        : RETRY_AFTER_BUSY_SECONDS;
  return { taskId: claim.id, title: claim.title, reason, retryAfterSeconds };
}

/**
 * The claims of the former member that are still on their tasks, read now.
 * A read the database fails is logged and gives null: step 2 and the tries
 * after the answer both go on with what they have.
 */
const claimsStillThere = (scope: FormerMember) =>
  (async () => selectOrphanedClaims(prisma, scope, await orphanedClaimProjectIds(prisma, scope)))().catch((err: unknown) => {
    logger.error({ err, teamId: scope.teamId, targetUserId: scope.userId }, "team member removal: claims could not be read");
    return null;
  });

/**
 * Step 2, over the claims step 1 read. Never throws and never runs past
 * `deadline`: what it could not do by then is in `pending`.
 */
async function releaseClaims(scope: FormerMember, actor: HumanActor, claims: readonly OrphanedClaim[], deadline: number) {
  let user = 0;
  let agent = 0;
  if (claims.length === 0) return { user, agent, pending: [] as PendingClaim[] };
  const written = new Set<string>();
  let todo = [...new Set(claims.map((claim) => claim.projectId))].sort();
  while (todo.length > 0 && deadline - Date.now() >= 2 * STEP2_SETTLE_MS) {
    const failed: string[] = [];
    for (const projectId of todo) {
      const left = deadline - Date.now();
      if (left < 2 * STEP2_SETTLE_MS) {
        failed.push(projectId);
        continue;
      }
      const attempt = releaseInProject(scope, actor, projectId, deadline).then(
        (released) => ({ released }),
        (error: unknown) => ({ error }),
      );
      const outcome = await before(deadline, attempt);
      if (outcome === TIME_UP) {
        failed.push(projectId);
      } else if ("released" in outcome) {
        user += outcome.released.user;
        agent += outcome.released.agent;
        for (const id of outcome.released.taskIds) written.add(id);
        if (outcome.released.skipped > 0) failed.push(projectId);
      } else if (!(outcome.error instanceof GroundingAccessError)) {
        // A project the grounding path refuses (gone meanwhile, or an id it
        // does not take) fails the same way every time: not tried again.
        failed.push(projectId);
      }
    }
    todo = failed;
    if (todo.length > 0) await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(50, deadline - Date.now()))));
  }
  // What is still there, read now; without an answer in time, what step 1 read less what was written.
  const rest = await before(deadline, claimsStillThere(scope));
  const left = rest === TIME_UP || rest === null ? claims.filter((claim) => !written.has(claim.id)) : rest;
  return { user, agent, pending: left.map((claim) => pendingOf(claim)) };
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/** The former members whose claims are being tried after an answer, as `teamId:userId`: one run each at a time. */
const followUps = new Set<string>();

/**
 * Step 2 again, after the answer, for the claims the answer listed as pending.
 * Each round reads what is still there by the predicate, so a person who was
 * let in again ends it. The rounds release through the same transactions as
 * step 2 (one grounding context audit row per project written); when all of
 * them together released something, one `team.member_removed` event says so,
 * as for a repeated call.
 */
async function releaseAfterAnswer(scope: FormerMember, actor: HumanActor): Promise<void> {
  const key = `${scope.teamId}:${scope.userId}`;
  if (followUps.has(key)) return;
  followUps.add(key);
  const until = Date.now() + FOLLOW_UP_BUDGET_MS;
  let user = 0;
  let agent = 0;
  let pending = 0;
  try {
    for (let wait = FOLLOW_UP_FIRST_PAUSE_MS; Date.now() + wait < until; wait = Math.min(2 * wait, FOLLOW_UP_LONGEST_PAUSE_MS)) {
      await pause(wait);
      const claims = await claimsStillThere(scope);
      // A round that could not read is over (and logged); the next one reads again.
      if (claims === null) continue;
      pending = claims.length;
      if (pending === 0) break;
      const round = await releaseClaims(scope, actor, claims, Math.min(until, Date.now() + FOLLOW_UP_ROUND_MS));
      user += round.user;
      agent += round.agent;
      pending = round.pending.length;
      if (pending === 0) break;
    }
    if (user + agent > 0) await logAuditEvent({
      action: "team.member_removed",
      actorId: actor.userId,
      payload: {
        teamId: scope.teamId,
        userId: scope.userId,
        role: null,
        selfRemoval: actor.userId === scope.userId,
        alreadyRemoved: true,
        afterAnswer: true,
        projectMembershipsRemoved: 0,
        projectIds: [],
        claimsReleased: user,
        agentTokensRevoked: 0,
        agentTokenIds: [],
        agentClaimsReleased: agent,
        claimsPending: pending,
        projectLinksEnded: 0,
        signalsRemoved: 0,
      },
    });
  } catch (err) {
    // Nothing above is known to throw (reads, releases and the event catch
    // their own faults). This keeps a fault nobody foresaw from ending as an
    // unhandled rejection of a promise no caller waits for.
    logger.error({ err, teamId: scope.teamId, targetUserId: scope.userId }, "team member removal: release after the answer failed");
  } finally {
    followUps.delete(key);
  }
}

export async function removeTeamMember(opts: {
  teamId: string;
  actor: HumanActor;
  targetUserId: string;
}): Promise<RemoveTeamMemberResult> {
  const { teamId, actor, targetUserId } = opts;
  const selfRemoval = actor.userId === targetUserId;
  const scope: FormerMember = { teamId, userId: targetUserId };

  let step1: Awaited<ReturnType<typeof endAccess>>;
  const started = Date.now();
  const deadline = started + REQUEST_BUDGET_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      step1 = await endAccess(teamId, actor, targetUserId, started + STEP1_WAIT_MS);
      break;
    } catch (err) {
      if (err instanceof Refused) return { ok: false, reason: err.reason };
      if (!isLockFailure(err) && !isNoConnection(err)) {
        logger.error({ err, teamId, targetUserId }, "team member removal failed");
        throw err;
      }
      if (attempt >= STEP1_ATTEMPTS || Date.now() - started >= STEP1_WAIT_MS) return { ok: false, reason: "conflict" };
    }
  }

  // From here on the answer is the removal, whatever step 2 meets.
  const { ended } = step1;
  const claims = await releaseClaims(scope, actor, step1.claims, deadline);
  const alreadyRemoved = ended === null;
  if (alreadyRemoved && claims.user + claims.agent + claims.pending.length === 0) return { ok: false, reason: "not_found" };

  // One event for the removal, and one for each later call that released
  // something; a later call that only finds the same claims pending writes
  // none. The event is written whether or not the call still waits for it.
  if (!alreadyRemoved || claims.user + claims.agent > 0) await before(deadline, logAuditEvent({
    action: "team.member_removed",
    actorId: actor.userId,
    payload: {
      teamId,
      userId: targetUserId,
      role: ended?.role ?? null,
      selfRemoval,
      alreadyRemoved,
      projectMembershipsRemoved: ended?.projectIds.length ?? 0,
      projectIds: ended?.projectIds ?? [],
      claimsReleased: claims.user,
      agentTokensRevoked: ended?.tokensRevoked ?? 0,
      agentTokenIds: ended?.tokenIds ?? [],
      agentClaimsReleased: claims.agent,
      claimsPending: claims.pending.length,
      projectLinksEnded: ended?.projectLinksEnded ?? 0,
      signalsRemoved: ended?.signalsRemoved ?? 0,
    },
  }));
  if (claims.pending.length > 0) void releaseAfterAnswer(scope, actor);
  return {
    ok: true,
    alreadyRemoved,
    selfRemoval,
    projectMembershipsRemoved: ended?.projectIds.length ?? 0,
    claimsReleased: claims.user,
    agentTokensRevoked: ended?.tokensRevoked ?? 0,
    agentClaimsReleased: claims.agent,
    claimsPending: claims.pending,
  };
}
