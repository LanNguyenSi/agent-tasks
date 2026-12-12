/**
 * The durable second half of a member's removal: a periodic run that gives
 * back the claims of people and tokens who have no access to a task's project.
 *
 * Removing a person ends their access at once and releases their claims in a
 * second step (services/team-member-removal.ts). That step is tried again
 * inside the process for a minute and then ends; a restart, a task that stayed
 * locked the whole minute or a token that was revoked on its own leave claims
 * behind that nothing looks at later. This run looks at all of them every
 * ORPHANED_CLAIM_SWEEP_INTERVAL_MS.
 *
 * It decides nothing itself. The people to look at come from
 * `orphanedClaimCandidates`, and for each of them the claims are selected by
 * `selectOrphanedClaims` and written by `releaseInProject`, which is the
 * transaction of the removal (project row first, then the free task rows,
 * merge-held and finalizing tasks left alone, the holder condition repeated in
 * each write). A person who has access again keeps their claims, here as there.
 *
 * Several instances may run it at once: the writes carry the holder condition
 * and skip locked rows, so the second one finds nothing to do.
 */
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { logAuditEvent } from "./audit.js";
import type { SystemActor } from "./grounding-context-mutation.js";
import { orphanedClaimCandidates, orphanedClaimProjectIds, selectOrphanedClaims } from "./member-claims.js";
import { releaseInProject } from "./team-member-removal.js";

export const ORPHANED_CLAIM_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
/** The time one project gets, lock waits included; a project that does not finish in it is tried at the next run. */
const PROJECT_BUDGET_MS = 15_000;
const SYSTEM: SystemActor = { type: "system", name: "orphaned-claim-sweep" };
const REASON = "orphaned_claim_sweep_grounding_context";

export interface OrphanedClaimSweepResult {
  /** (team, person) pairs that were looked at. */
  pairs: number;
  /** Projects in which a release was tried. */
  projects: number;
  /** Claims of people and claims of tokens that were cleared. */
  user: number;
  agent: number;
  /** Projects with a task that was locked at that moment and stays for the next run. */
  skipped: number;
  /** Pairs or projects whose read or release failed and stay for the next run. */
  failed: number;
}

/**
 * One run over every person with a claim that counts. A failure of one pair or
 * one project is logged and does not stop the others; a failure of the list
 * itself is thrown to the caller.
 */
export async function sweepOrphanedClaims(): Promise<OrphanedClaimSweepResult> {
  const result: OrphanedClaimSweepResult = { pairs: 0, projects: 0, user: 0, agent: 0, skipped: 0, failed: 0 };
  for (const scope of await orphanedClaimCandidates(prisma)) {
    result.pairs++;
    let projectIds: string[];
    try {
      const claims = await selectOrphanedClaims(prisma, scope, await orphanedClaimProjectIds(prisma, scope));
      projectIds = [...new Set(claims.map((claim) => claim.projectId))].sort();
    } catch (err) {
      result.failed++;
      logger.warn({ err, teamId: scope.teamId, userId: scope.userId }, "orphaned claim sweep: claims could not be read");
      continue;
    }
    for (const projectId of projectIds) {
      result.projects++;
      try {
        const released = await releaseInProject(scope, SYSTEM, projectId, Date.now() + PROJECT_BUDGET_MS, REASON);
        result.user += released.user;
        result.agent += released.agent;
        result.skipped += released.skipped > 0 ? 1 : 0;
        if (released.user + released.agent > 0) {
          // taskIds are the tasks the release locked and considered; the two counts are the rows written
          // (a person let in again between the selection and the write keeps the claim and is not counted).
          await logAuditEvent({
            action: "claims.orphan_released",
            projectId,
            payload: {
              teamId: scope.teamId,
              userId: scope.userId,
              projectId,
              taskIds: released.taskIds,
              claimsReleased: released.user,
              agentClaimsReleased: released.agent,
            },
          });
        }
      } catch (err) {
        result.failed++;
        logger.warn({ err, teamId: scope.teamId, userId: scope.userId, projectId }, "orphaned claim sweep: project not released, tried again at the next run");
      }
    }
  }
  if (result.user + result.agent + result.skipped + result.failed > 0) {
    logger.info(result, "orphaned claim sweep");
  }
  return result;
}

/**
 * ORPHANED_CLAIM_SWEEP_ENABLED: unset, empty or "true" leave the sweep on,
 * "false" (any letter case) turns it off. Any other value leaves it on and is
 * logged, so a typo does not silently stop a cleanup.
 */
export function orphanedClaimSweepEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.ORPHANED_CLAIM_SWEEP_ENABLED ?? "").trim().toLowerCase();
  if (value === "false") return false;
  if (value !== "" && value !== "true") {
    logger.warn({ value: env.ORPHANED_CLAIM_SWEEP_ENABLED }, 'ORPHANED_CLAIM_SWEEP_ENABLED is neither "true" nor "false"; the sweep stays on');
  }
  return true;
}

// Per process, like the idempotency sweep: a run that is still going when the
// next tick comes makes that tick skip. Across instances the writes are
// idempotent (see the header), so a second sweeper only costs reads.
let sweepInFlight = false;

/**
 * Start the periodic run, or return null when ORPHANED_CLAIM_SWEEP_ENABLED
 * turns it off. The timer is unref'd and registered once from the process
 * entrypoint (server.ts), never from `createApp`, so importing the app for a
 * test starts nothing.
 */
export function scheduleOrphanedClaimSweep(
  intervalMs = ORPHANED_CLAIM_SWEEP_INTERVAL_MS,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.Timeout | null {
  if (!orphanedClaimSweepEnabled(env)) {
    logger.info("orphaned claim sweep is turned off (ORPHANED_CLAIM_SWEEP_ENABLED=false)");
    return null;
  }
  const tick = async () => {
    if (sweepInFlight) return;
    sweepInFlight = true;
    try {
      await sweepOrphanedClaims();
    } catch (err) {
      logger.error({ err }, "orphaned claim sweep failed");
    } finally {
      sweepInFlight = false;
    }
  };
  return setInterval(tick, intervalMs).unref();
}
