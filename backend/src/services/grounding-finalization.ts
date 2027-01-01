import type { Prisma } from "@prisma/client";
import { readGroundingRoutePlan } from "./grounding-route-effects.js";
import { logGroundingDecision } from "./audit.js";
import type { Actor } from "../types/auth.js";
import { GroundingCompletionService, groundingDecisionDigest, ReviewedMergeRefused, type GroundingCompletionDependencies, type GroundingAfterCommit, type GroundingDecision } from "./grounding-completion.js";
import { operationAccess, findOperation, checkOperationActor, operationRequest, type OperationInput } from "./grounding-operations.js";
import { lockGroundingTask, invalidateGroundingContext, GroundingDecisionError } from "./grounding-transaction.js";
import { canonicalGroundingJson, groundingWorkflow, projectGroundingContext, GroundingAccessError, mismatch } from "./grounding-context.js";
import { GroundingReceiptVerificationError } from "./grounding-receipt.js";
import { logger } from "../lib/logger.js";
import { githubPrUrlMatches } from "./grounding-github-fence.js";
import { groundingMergeConsent, githubGroundingMergeProvider, matchesGroundingMerge, mergeIdentitySchema, type GroundingMergeProvider, type MergeIdentity } from "./grounding-merge-provider.js";

/** Remote effects happen only after the durable dispatch claim commits. */
export class GroundingFinalizationService extends GroundingCompletionService {
  private readonly provider: GroundingMergeProvider;
  constructor(deps: GroundingCompletionDependencies & { mergeProvider?: GroundingMergeProvider }) {
    super(deps); this.provider = deps.mergeProvider ?? githubGroundingMergeProvider;
  }
  protected override async mergedOnGithub(remote: MergeIdentity, token: string) {
    // A read that fails proves nothing, so the head stays refused.
    try { return matchesGroundingMerge(remote, await this.provider.read(remote, token)); }
    catch { return false; }
  }
  /**
   * The one place that gives up a reservation because its pull request was
   * merged on GitHub without it. Only while the reservation is still RESERVED
   * under the task lock, so no merge call has gone out, for the actor who made
   * it, and only when GitHub reports the pull request as merged, at whatever
   * head. Otherwise it stays, also when GitHub cannot be read. It never throws:
   * the request that asked answers as it would without it. `cancelMerge` checks
   * the state and the actor again under the lock. A caller keeps what its own
   * request can still record: the reservation of `ownKey`, and with
   * `keepReservedHead` a merge of the reserved head.
   */
  protected async cancelMergedOutside(taskId: string, actor: Actor, keep: { ownKey?: string; keepReservedHead?: boolean } = {}): Promise<void> {
    try {
      // A task that holds nothing, the ordinary case, takes no lock here.
      if (!(await this.deps.db.groundingCohort.findUnique({ where: { taskId }, select: { reservationId: true } }))?.reservationId) return;
      const held = await this.transaction(async db => {
        const task = await lockGroundingTask(db, taskId); await operationAccess(db, task, actor, this.authority);
        const operation = (await db.groundingCohort.findUnique({ where: { taskId }, include: { reservation: true } }))?.reservation;
        if (!operation || operation.state !== "RESERVED" || operation.key === keep.ownKey) return null;
        checkOperationActor(operation, actor);
        const token = await groundingMergeConsent(db, actor, task.project.teamId);
        const identity = mergeIdentitySchema.parse({ repo: operation.repo, prNumber: operation.prNumber, headSha: operation.headSha, method: operation.mergeMethod });
        // A group is cancelled as a whole, under its seed: a guard member's own key names no group.
        const group = (await db.groundingGithubMergeMember.findUnique({ where: { operationId: operation.id }, include: { group: true } }))?.group;
        return { identity, token, seedTaskId: group?.seedTaskId ?? taskId, key: group?.key ?? operation.key };
      });
      if (!held) return;
      const proof = await this.provider.read(held.identity, held.token);
      // The full proof of a merge, at whatever head it has.
      if (!matchesGroundingMerge({ ...held.identity, headSha: proof.headSha }, proof)) return;
      if (keep.keepReservedHead && proof.headSha === held.identity.headSha) return;
      await this.cancelMerge(held.seedTaskId, actor, held.key, "merged_outside");
    } catch (error) {
      // The reservation stays. A refusal of this actor is expected; of anything
      // else only the code is logged, since a message can carry the token.
      if (error instanceof GroundingAccessError) return;
      logger.warn({ component: "grounding-finalization", taskId, code: error instanceof GroundingReceiptVerificationError ? error.code : (error as Error).name }, "could not check a reservation for a merge made outside");
    }
  }
  /**
   * A reservation whose dispatch was refused over the review is cancelled:
   * while it stands, the review lock can be neither released nor taken, which
   * is the way out the refusal names. Nothing was sent for it. After any other
   * refusal it is given up only when the pull request is merged already, and
   * never after a failed read or write: the same key can still record the merge
   * then. A failed precondition can pass on a repeat too (a CI run that could
   * not be read), but only for the reserved head.
   */
  protected async refuseDispatch(error: unknown, taskId: string, actor: Actor, key: string): Promise<never> {
    if (error instanceof ReviewedMergeRefused) await this.cancelMerge(taskId, actor, key, error.code).catch(() => undefined);
    if (!(error instanceof GroundingReceiptVerificationError && error.code === "grounding_verification_unavailable"))
      await this.cancelMergedOutside(taskId, actor, { keepReservedHead: error instanceof GroundingDecisionError && error.code === "precondition_failed" });
    throw error;
  }
  override async complete(taskId: string, actor: Actor, key: string, input: OperationInput, afterCommit?: GroundingAfterCommit) {
    await this.cancelMergedOutside(taskId, actor, { ownKey: key });
    return super.complete(taskId, actor, key, input, afterCommit);
  }
  override async dispose(taskId: string, actor: Actor, key: string, input: OperationInput, afterCommit?: GroundingAfterCommit) {
    // Of the dispositions only this one is a finish request.
    if (input.action === "request_changes") await this.cancelMergedOutside(taskId, actor, { ownKey: key });
    return super.dispose(taskId, actor, key, input, afterCommit);
  }
  override async reserveMerge(taskId: string, actor: Actor, key: string, input: Omit<OperationInput, "action"> & { action?: "finish" | "approve" | "merge" } = {}) {
    await this.cancelMergedOutside(taskId, actor, { ownKey: key });
    return super.reserveMerge(taskId, actor, key, input);
  }
  async dispatchMerge(taskId: string, actor: Actor, key: string, afterCommit?: GroundingAfterCommit) {
    const dispatch = await this.transaction(async db => {
      const task = await lockGroundingTask(db, taskId); await operationAccess(db, task, actor, this.authority);
      const operation = await findOperation(db, taskId, key, actor);
      if (!operation || operation.mergeMethod === null) mismatch();
      const request = operationRequest(operation.request as OperationInput);
      await this.requestAccess(db, task, actor, request);
      if (operation.state === "COMPLETED" || operation.state === "CANCELLED") return { historical: operation.result };
      const cohort = await db.groundingCohort.findUnique({ where: { taskId } });
      if (cohort?.reservationId !== operation.id) mismatch();
      if (operation.state === "DISPATCHED") return { pending: true };
      const decision = await this.decide(db, task, actor, request, true);
      const { routePlan: _routePlan, ...reservedDecision } = operation.decision as unknown as GroundingDecision;
      if (canonicalGroundingJson(decision) !== canonicalGroundingJson(reservedDecision)) mismatch();
      const token = await groundingMergeConsent(db, actor, task.project.teamId);
      const identity = mergeIdentitySchema.parse({ repo: operation.repo, prNumber: operation.prNumber, headSha: operation.headSha, method: operation.mergeMethod });
      const currentHead = await this.requestHead(request)({ actor, teamId: task.project.teamId, repo: identity.repo, prNumber: identity.prNumber, db });
      await this.assertReviewedHead(db, task, actor, request, currentHead);
      if (currentHead !== identity.headSha || (decision.ciHeadSha !== null && decision.ciHeadSha !== currentHead)) mismatch();
      let alreadyMerged = false;
      let dispatchDecision: Prisma.InputJsonValue | undefined;
      if (_routePlan?.kind === "task_merge") {
        const routePlan = readGroundingRoutePlan(_routePlan);
        // Observe the exact PR before committing dispatch; an unavailable or mismatching read cannot authorize a write.
        const before = await this.provider.read(identity, token);
        if (before.repo !== identity.repo || before.prNumber !== identity.prNumber || before.headSha !== identity.headSha) mismatch();
        alreadyMerged = matchesGroundingMerge(identity, before);
        if (before.merged && !alreadyMerged) mismatch();
        dispatchDecision = { ...reservedDecision, routePlan: { ...routePlan, alreadyMerged } } as unknown as Prisma.InputJsonValue;
      }
      const changed = await db.groundingOperation.updateMany({ where: { id: operation.id, state: "RESERVED" }, data: { state: "DISPATCHED", dispatchedAt: new Date(this.time() * 1000), ...(dispatchDecision ? { decision: dispatchDecision } : {}) } });
      if (changed.count !== 1) mismatch();
      await db.groundingFinalization.updateMany({ where: { operationId: operation.id }, data: { state: "DISPATCHED" } });
      // The authorization sample is fresh through the last awaited dispatch write.
      if (decision.expiresAt !== null && this.time() >= decision.expiresAt) throw new GroundingDecisionError("grounding_finalization_pending");
      return { identity, token, alreadyMerged };
    }).catch(error => this.refuseDispatch(error, taskId, actor, key));
    if ("historical" in dispatch) return dispatch.historical;
    if (!dispatch.identity) return this.recoverMerge(taskId, actor, key, afterCommit);
    try { if (!dispatch.alreadyMerged) await this.provider.merge(dispatch.identity, dispatch.token); }
    catch { return { state: "DISPATCHED", pending: true }; }
    // Any DB/read failure leaves the durable reservation available to read-only recovery.
    return this.recoverMerge(taskId, actor, key, afterCommit);
  }

  /** Cancel only a provably undispatched decision; uncertain dispatch is never unlocked. */
  async cancelMerge(taskId: string, actor: Actor, key: string, reason: string) {
    const normalized = operationRequest({ action: "merge", reason }).reason;
    if (normalized === null) throw new GroundingAccessError("bad_state", 409);
    return this.transaction(async db => {
      const task = await lockGroundingTask(db, taskId); await operationAccess(db, task, actor, this.authority);
      const operation = await findOperation(db, taskId, key, actor);
      if (!operation || operation.mergeMethod === null) mismatch();
      await this.requestAccess(db, task, actor, operationRequest(operation.request as OperationInput));
      if (operation.state === "CANCELLED") {
        const result = operation.result as { reason?: unknown };
        if (result.reason !== normalized) throw new GroundingDecisionError("grounding_operation_conflict");
        return operation.result;
      }
      if (operation.state !== "RESERVED") throw new GroundingDecisionError("grounding_finalization_pending");
      const cohort = await db.groundingCohort.findUnique({ where: { taskId } });
      if (cohort?.reservationId !== operation.id) mismatch();
      const result = { operationId: operation.id, taskId, state: "CANCELLED", reason: normalized };
      const changed = await db.groundingOperation.updateMany({ where: { id: operation.id, state: "RESERVED", dispatchedAt: null }, data: { state: "CANCELLED", completedAt: new Date(this.time() * 1000), result } });
      if (changed.count !== 1) mismatch();
      await invalidateGroundingContext(db, taskId);
      await db.groundingFinalization.updateMany({ where: { operationId: operation.id }, data: { state: "CANCELLED", completedAt: new Date(this.time() * 1000), result } });
      await db.groundingCohort.update({ where: { taskId }, data: { reservationId: null } });
      await logGroundingDecision(db, { taskId, projectId: task.projectId, actorType: operation.actorType, actorId: operation.actorId, operationId: operation.id, action: "task.grounding.cancelled", decision: result });
      return result;
    });
  }

  async recoverMerge(taskId: string, actor: Actor, key: string, afterCommit?: GroundingAfterCommit) {
    const recovery = await this.transaction(async db => {
      const task = await lockGroundingTask(db, taskId); await operationAccess(db, task, actor, this.authority);
      const operation = await findOperation(db, taskId, key, actor);
      if (!operation || operation.mergeMethod === null) mismatch();
      await this.requestAccess(db, task, actor, operationRequest(operation.request as OperationInput));
      if (operation.state === "COMPLETED" || operation.state === "CANCELLED") return { historical: operation.result };
      if (operation.state !== "DISPATCHED") throw new GroundingDecisionError("grounding_finalization_pending");
      const cohort = await db.groundingCohort.findUnique({ where: { taskId } });
      if (cohort?.reservationId !== operation.id) mismatch();
      const token = await groundingMergeConsent(db, actor, task.project.teamId);
      const identity = mergeIdentitySchema.parse({ repo: operation.repo, prNumber: operation.prNumber, headSha: operation.headSha, method: operation.mergeMethod });
      return { operationId: operation.id, identity, token };
    });
    if ("historical" in recovery) return recovery.historical;
    let proof;
    try { proof = await this.provider.read(recovery.identity, recovery.token); }
    catch { return { state: "DISPATCHED", pending: true }; }
    if (!matchesGroundingMerge(recovery.identity, proof)) return { state: "DISPATCHED", pending: true };
    const commit = await this.transaction(async db => {
      const task = await lockGroundingTask(db, taskId); await operationAccess(db, task, actor, this.authority);
      const operation = await findOperation(db, taskId, key, actor);
      if (!operation || operation.id !== recovery.operationId) mismatch();
      await this.requestAccess(db, task, actor, operationRequest(operation.request as OperationInput));
      if (operation.state === "COMPLETED" || operation.state === "CANCELLED") return { result: operation.result, signals: [], fresh: false };
      const cohort = await db.groundingCohort.findUnique({ where: { taskId } });
      if (operation.state !== "DISPATCHED" || cohort?.reservationId !== operation.id) mismatch();
      const decision = operation.decision as unknown as GroundingDecision;
      // Participating writers cannot alter this snapshot while it is reserved.
      // State disagreement from an old/nonparticipating writer stays unresolved.
      if (task.status !== decision.from || (task.deliverableRepo ?? task.project.githubRepo) !== recovery.identity.repo || task.prNumber !== recovery.identity.prNumber || !githubPrUrlMatches(task.prUrl, recovery.identity.repo, recovery.identity.prNumber)) mismatch();
      const { definition } = await groundingWorkflow(db, task);
      if (groundingDecisionDigest(task, cohort, definition, decision.target) !== decision.localDigest) mismatch();
      if (decision.attemptId && decision.target) {
        const binding = await db.groundingBinding.findUnique({ where: { taskId } });
        const attempt = await db.groundingAttempt.findUnique({ where: { id: decision.attemptId } });
        if (!binding || !attempt || binding.activeAttemptId !== attempt.id || binding.contextRevision !== decision.contextRevision) mismatch();
        const projected = await projectGroundingContext(task, binding, decision.target, definition, actor, async () => recovery.identity.headSha, db);
        if (projected.digest !== decision.contextDigest || !projected.bytes.equals(attempt.contextBytes)) mismatch();
      }
      return this.applyDecision(db, task, operation, proof.mergeCommitSha!);
    });
    return this.committed(commit, afterCommit);
  }
}
