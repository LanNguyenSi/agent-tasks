import { GroundingPrLinkRefused, judgePrLink, keepStoredLink } from "./pr-fields.js";
import { clearWork, clearReview, reviewReturnRelease, workReleasedPayload } from "./task-claim-fields.js";
import { checkReviewedHeadKnown, checkReviewedPr, clearPinOnReopen, clearReviewPin, reviewedHeadChanged, type ReviewPinRefusal } from "./review-pin.js";
import { readDirectDescriptor, requireDirectActor, resolveDirectGroundingTarget } from "./grounding-direct-context.js";
import { changesDirectContext, readDirectOperation } from "./grounding-direct-input.js";
import { createHash } from "node:crypto";
import { Prisma, type GroundingCohort, type GroundingOperation, type PrismaClient, type Signal } from "@prisma/client";
import type { Actor } from "../types/auth.js";
import { GroundingReceiptVerificationError, verifyGroundingReceipt } from "./grounding-receipt.js";
import { ATTEMPT_OTHER_ACTOR_REFUSAL, NO_CLAIM_REFUSAL, REVIEW_CLAIM_REFUSAL, reviewApprovalRefusal, canonicalGroundingJson, fetchGroundingHead, groundingAuthority, groundingWorkflow, resolveGroundingTarget, projectGroundingContext, selfMergeRefusal, tokenScopeMessage, GroundingAccessError, mismatch, unavailable, type GroundingAuthority, type GroundingHeadProvider, type GroundingTask, type GroundingTarget } from "./grounding-context.js";
import { groundingSettings, groundingTime } from "./grounding-verification.js";
import type { GroundingAttemptsConfig } from "./grounding-attempts.js";
import { requireGroundingCohort } from "./grounding-cohort.js";
import { groundingTransaction, lockGroundingTask, assertNoGroundingReservation, invalidateGroundingContext, GroundingDecisionError } from "./grounding-transaction.js";
import { operationRequest, operationFingerprint, groundingActorId, operationAccess, findOperation, type OperationInput, type OperationRequest, type GroundingRouteTransport, routeTransportFingerprint } from "./grounding-operations.js";
import { completionGates, refuseForeignMerge, taskMergeCompletionGates } from "./grounding-completion-gates.js";
import { fetchTaskMergeHead, requireTaskMergeActor, resolveTaskMergeTarget } from "./grounding-context.js";
import { evaluateGroundingGate } from "./gates/grounding-gate.js";
import { getGroundingClient, type GroundingClient } from "./grounding-client.js";
import { isReviewState, isWorkState, isTerminalState, requestChangesTarget } from "./default-workflow.js";
import { groundingMergeConsent, mergeIdentitySchema, type MergeIdentity } from "./grounding-merge-provider.js";
import { githubPrUrlMatches } from "./grounding-github-fence.js";
import { logGroundingDecision } from "./audit.js";
import { checkReviewApprovalGate, checkSelfMergeGate, recordWorkActors, terminalWithoutReviewMessage } from "./review-gate.js";
import { decideAdvance, GroundingAdvanceRefused } from "./task-advance.js";
import { buildGroundingRoutePlan, applyGroundingRoutePlan, type GroundingRoutePlan } from "./grounding-route-effects.js";
import { maybeDeliverSignalWebhooks } from "./signal.js";
import { logger } from "../lib/logger.js";
import { GovernanceMode, resolveGovernanceMode } from "../lib/governance-mode.js";
import { STATUS_VERSION_BUMP } from "./task-status-cas.js";
import { isMergeReservationLive, withNoLiveMergeReservation } from "./task-merge-reservation.js";

export type GroundingAfterCommit = (result: unknown) => Promise<void>;

export interface GroundingCompletionDependencies {
  db: PrismaClient; config: GroundingAttemptsConfig; now?: () => number;
  headProvider?: GroundingHeadProvider; authority?: GroundingAuthority;
  legacyClient?: Pick<GroundingClient, "getLedgerSummary">;
  /** Webhook delivery for the signals one commit wrote; called once per commit, with all of them (the default groups them per event). */
  deliverSignals?: (signals: Signal[]) => Promise<void>;
}
export interface GroundingDecision {
  routePlan?: GroundingRoutePlan;
  action: OperationRequest["action"]; mode: string; protected: boolean; from: string; to: string;
  target: GroundingTarget | null; data: { status: string; result?: string | null; claimedByUserId?: null; claimedByAgentId?: null; claimedAt?: null; reviewClaimedByUserId?: null; reviewClaimedByAgentId?: null; reviewClaimedAt?: null; priority?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL"; dueAt?: string | null; externalRef?: string | null; title?: string; description?: string | null; templateData?: Prisma.JsonValue; branchName?: string | null; prUrl?: string | null; prNumber?: number | null; deliverableRepo?: string | null; labels?: string[]; autoMergeSha?: null };
  /** An agent's return of its claimed task to the initial state, which gives up the work claim. */
  releasesWork?: true;
  /** Actors the status write appends to the task's recorded work actors. */
  workActors?: { push: string[] };
  localDigest: string; contextDigest: string; receiptId: string | null; attemptId: string | null; contextRevision: number | null;
  expiresAt: number | null; overrideReason: string | null; reason: string | null; skippedRules: string[]; ciHeadSha: string | null;
}
export { clearWork, clearReview };
function stale(): never { throw new GroundingReceiptVerificationError("grounding_receipt_stale"); }
function forbidden(detail?: string): never { throw new GroundingAccessError("forbidden", 403, detail); }
function badState(): never { throw new GroundingAccessError("bad_state", 409); }

/** A merge refused because it is not of the pull request and head recorded with the review lock. */
export class ReviewedMergeRefused extends GroundingAccessError {
  constructor(refusal: ReviewPinRefusal) { super(refusal.error, refusal.status, refusal.message); }
}
/** A work finish and a self-approved finish merge without a review under a lock, so no record binds them. */
const UNREVIEWED_MERGES = ["work_finish", "self_approve_finish"];

/** Shared service boundary only; existing HTTP callers are not enrolled or wired here. */
export class GroundingCompletionService {
  protected readonly now: () => number;
  protected readonly head: GroundingHeadProvider;
  private readonly taskMergeHead: GroundingHeadProvider;
  protected readonly authority: GroundingAuthority;
  private legacy?: Pick<GroundingClient, "getLedgerSummary">;
  constructor(protected readonly deps: GroundingCompletionDependencies) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.head = deps.headProvider ?? fetchGroundingHead;
    this.taskMergeHead = deps.headProvider ?? fetchTaskMergeHead;
    this.authority = deps.authority ?? groundingAuthority;
    this.legacy = deps.legacyClient;
  }
  protected time() { return groundingTime(this.now); }
  protected transaction<T>(run: (db: Prisma.TransactionClient) => Promise<T>) { return groundingTransaction(this.deps.db, run); }

  protected isTaskMerge(request: OperationRequest) {
    return request.action === "merge" && ((request.route?.kind === "task_merge" && request.route.transport.endpoint === "merge") || (request.route?.kind === "github_merge" && request.route.transport.endpoint === "github_merge"));
  }
  protected requestHead(request: OperationRequest) { return this.isTaskMerge(request) ? this.taskMergeHead : this.head; }
  /** Whether GitHub already merged exactly this pull request at this head. The base service has no merge provider to ask. */
  protected async mergedOnGithub(_remote: MergeIdentity, _token: string): Promise<boolean> { return false; }

  /**
   * Binds the merge of an enrolled task to its review (services/review-pin.ts):
   * the task's PR number and `head` have to be the recorded ones. `decide` asks
   * it for every merge, single or grouped, at the reservation and again at the
   * dispatch, before the transition's gates and the receipt are judged; each of those also asks it for the
   * head it reserves or sends, which it reads separately. A pull request GitHub
   * already merged at `head` is not refused over the head: nothing is merged
   * any more, the task only records it.
   */
  protected async assertReviewedHead(db: Prisma.TransactionClient, task: GroundingTask, actor: Actor, request: OperationRequest, head: string | GroundingHeadProvider) {
    if (!task.reviewPinnedAt || UNREVIEWED_MERGES.includes(request.route?.kind ?? "")) return;
    const refusal = checkReviewedPr(task) ?? checkReviewedHeadKnown(task);
    if (refusal) throw new ReviewedMergeRefused(refusal);
    const repo = task.deliverableRepo ?? task.project.githubRepo;
    if (!repo || task.prNumber === null) return;
    const headSha = typeof head === "string" ? head : await head({ actor, teamId: task.project.teamId, repo, prNumber: task.prNumber, db });
    if (headSha === task.reviewedHeadSha) return;
    const token = await groundingMergeConsent(db, actor, task.project.teamId);
    if (!await this.mergedOnGithub(mergeIdentitySchema.parse({ repo, prNumber: task.prNumber, headSha, method: request.method }), token)) throw new ReviewedMergeRefused(reviewedHeadChanged(task.prNumber));
  }

  protected async requestAccess(db: Prisma.TransactionClient, task: GroundingTask, actor: Actor, request: OperationRequest) {
    await operationAccess(db, task, actor, this.authority);
    if (this.isTaskMerge(request)) await requireTaskMergeActor(db, task, actor, this.authority);
    const direct = readDirectOperation(request);
    if (direct) {
      await requireDirectActor(db, task, actor, direct.descriptor.endpoint, this.authority);
      if (direct.force && (actor.type !== "human" || !await this.authority.hasRole(actor, task.projectId, "ADMIN", db))) forbidden();
    }
  }

  protected async decide(db: Prisma.TransactionClient, task: GroundingTask, actor: Actor, request: OperationRequest, remote = request.action === "merge"): Promise<GroundingDecision> {
    const cohort = await requireGroundingCohort(db, task.id, task.projectId);
    const direct = readDirectOperation(request);
    // A task_advance has its own claim rule (the work claim, worded for advance); it is asked on the locked row first.
    if (direct?.advance) {
      const again = decideAdvance((await groundingWorkflow(db, task)).def, task, actor, direct.advance.to ?? undefined);
      if (!again.ok) throw new GroundingAdvanceRefused(again);
    }
    const directResolved = direct ? await resolveDirectGroundingTarget(db, task, actor, direct.descriptor, this.authority, direct.force) : null;
    if (directResolved && request.action !== directResolved.action) badState();
    const success = directResolved ? directResolved.success : ["finish", "approve", "merge"].includes(request.action);
    const standalone = this.isTaskMerge(request);
    const head = this.requestHead(request);
    const scope = standalone ? "github:pr_merge" : request.action === "creator_abandon" ? "tasks:update" : ["abandon", "release"].includes(request.action) ? "tasks:claim" : "tasks:transition";
    if (actor.type === "agent" && !actor.scopes.includes(scope)) forbidden(tokenScopeMessage(actor, [scope]));
    await operationAccess(db, task, actor, this.authority);
    if (request.overrideReason !== null && (actor.type !== "human" || !request.overrideReason.trim() || !await this.authority.hasRole(actor, task.projectId, "ADMIN", db))) forbidden();
    const holdsWork = actor.type === "human" ? task.claimedByUserId === actor.userId : task.claimedByAgentId === actor.tokenId;
    const holdsReview = actor.type === "human" ? task.reviewClaimedByUserId === actor.userId : task.reviewClaimedByAgentId === actor.tokenId;
    const { definition, def, workflowId } = await groundingWorkflow(db, task);
    let target: GroundingTarget | null = null;
    let data: GroundingDecision["data"];
    let skippedRules: string[] = [];
    let ciHeadSha: string | null = null;
    // A return from review to the initial state, by a direct move or a request for changes.
    let returned: ReturnType<typeof reviewReturnRelease> = null;
    if (direct && directResolved) {
      if (remote) badState();
      if (direct.descriptor.endpoint === "patch" && "deliverableRepo" in direct.body && direct.body.deliverableRepo !== undefined && !await this.authority.hasRole(actor, task.projectId, "ADMIN", db)) forbidden();
      if (success && changesDirectContext(task, keepStoredLink(task, direct.body as Record<string, unknown>))) mismatch();
      let pendingTask = direct.descriptor.endpoint === "patch" ? { ...task, ...direct.body } as GroundingTask : task;
      // The link and number rule of the REST PATCH; `patched` carries the number it sets.
      let patched: object = direct.body;
      if (direct.descriptor.endpoint === "patch") {
        const link = judgePrLink(task, direct.body as Parameters<typeof judgePrLink>[1], { repeated: "leave", deliverableRepo: pendingTask.deliverableRepo });
        if (!link.ok) throw new GroundingPrLinkRefused(link);
        patched = link.fields;
        pendingTask = { ...pendingTask, ...patched } as GroundingTask;
      }
      if (direct.descriptor.endpoint === "review" && (direct.body as { action: string }).action !== (success ? "approve" : "request_changes")) badState();
      target = success ? directResolved.target : null;
      if (!direct.force && !directResolved.special) ({ skippedRules, ciHeadSha } = await completionGates(db, pendingTask, actor, directResolved.target, definition, this.authority, false, head));
      returned = reviewReturnRelease(def, task.status, directResolved.target.to, task);
      data = { ...(!success && direct.descriptor.endpoint === "patch" ? patched : {}), status: directResolved.target.to,
        ...(directResolved.releasesWork ? clearWork : {}),
        ...returned?.data,
        ...(direct.descriptor.endpoint === "review" ? clearReview : directResolved.terminal ? { ...clearWork, ...clearReview } : isReviewState(def, task.status) && task.status !== directResolved.target.to ? clearReview : {}),
      };
      if (direct.descriptor.endpoint === "patch") {
        const body = direct.body as { result?: string | null; priority?: GroundingDecision["data"]["priority"]; dueAt?: string | null; externalRef?: string | null; title?: string; description?: string | null; templateData?: Prisma.JsonValue; branchName?: string | null; prUrl?: string | null; prNumber?: number | null; deliverableRepo?: string | null; labels?: string[] };
        if (body.result !== undefined) Object.assign(data, { result: body.result });
        if (body.priority !== undefined) data.priority = body.priority;
        if (body.dueAt !== undefined) data.dueAt = body.dueAt;
        if (body.externalRef !== undefined) data.externalRef = body.externalRef;
      }
    } else if (success) {
      if (remote && request.action === "finish" && resolveGovernanceMode(task.project) !== GovernanceMode.AUTONOMOUS) badState();
      const selfMerge = checkSelfMergeGate(task, actor, task.project);
      if (remote && !selfMerge.allowed) forbidden(selfMergeRefusal(selfMerge.reason));
      const resolved = standalone ? await resolveTaskMergeTarget(db, task, actor, this.authority) : await resolveGroundingTarget(db, task, actor, request.action as "finish" | "approve" | "merge", this.authority);
      target = resolved.target;
      // A finish into a terminal state (a workflow without a review state) is an approval too.
      if (request.action === "finish" && isTerminalState(def, target.to)) {
        const approval = checkReviewApprovalGate(task, actor, task.project);
        if (!approval.allowed) forbidden(terminalWithoutReviewMessage());
      }
      if (remote) {
        refuseForeignMerge(task);
        await this.assertReviewedHead(db, task, actor, request, head);
      }
      ({ skippedRules, ciHeadSha } = await (standalone ? taskMergeCompletionGates : completionGates)(db, task, actor, target, definition, this.authority, remote, head));
      data = { status: target.to, ...clearReview, ...(isTerminalState(def, target.to) ? clearWork : {}), ...(request.result !== null ? { result: request.result } : {}) };
    } else if (request.action === "request_changes") {
      if (!isReviewState(def, task.status)) badState();
      if (!holdsReview) {
        const selfApprove = request.route?.kind === "self_approve_finish" && holdsWork && !task.reviewClaimedByUserId && !task.reviewClaimedByAgentId;
        if (!selfApprove) forbidden(REVIEW_CLAIM_REFUSAL);
        const approval = checkReviewApprovalGate(task, actor, task.project);
        if (!approval.allowed) forbidden(reviewApprovalRefusal(approval.reason));
      }
      const to = requestChangesTarget(def, task.status);
      if (!to || isTerminalState(def, to) || isReviewState(def, to)) badState();
      const edge = { workflowId, from: task.status, to, action: "approve" as const };
      ({ skippedRules, ciHeadSha } = await completionGates(db, task, actor, edge, definition, this.authority, false, this.head));
      returned = reviewReturnRelease(def, task.status, to, task);
      data = { status: to, ...clearReview, ...returned?.data, ...(request.route && request.result !== null ? { result: request.result } : {}) };
    } else if (request.action === "creator_abandon") {
      // No route builds this action (callers exist only in tests), so no
      // finalDisposition write is wired here. A real creator-abandon goes
      // through POST /tasks/:id/creator-abandon in routes/tasks.ts, which
      // records the disposition post-commit. Wire the same write here if a
      // caller is ever added (task 170bd23b).
      if (actor.type !== "agent" || task.createdByAgentId !== actor.tokenId) forbidden();
      if (!["open", "backlog"].includes(task.status) || task.claimedByUserId || task.claimedByAgentId || task.reviewClaimedByUserId || task.reviewClaimedByAgentId) badState();
      data = { status: "abandoned" };
    } else if (request.action === "reopen") {
      // No route builds this action either. An admin restore arrives as PATCH
      // abandoned -> initial state, which the direct middleware hands to the
      // REST handler in routes/tasks.ts (it clears the disposition post-commit).
      // The same restore also lands in the direct branch above when the task
      // turns abandoned after the middleware's pre-lock read; the route's
      // after-commit observer clears the disposition there (task 170bd23b).
      if (actor.type !== "human" || !await this.authority.hasRole(actor, task.projectId, "ADMIN", db)) forbidden();
      if (task.status !== "abandoned" || task.claimedByUserId || task.claimedByAgentId || task.reviewClaimedByUserId || task.reviewClaimedByAgentId) badState();
      data = { status: def.initialState };
    } else if (request.action === "release") {
      if (!holdsWork) forbidden();
      // A release cannot orphan a live reviewer; the review disposition owns that edge.
      if (isReviewState(def, task.status) || task.reviewClaimedByUserId || task.reviewClaimedByAgentId) badState();
      data = { status: def.initialState, ...clearWork };
    } else {
      if (!holdsWork && !holdsReview) forbidden(NO_CLAIM_REFUSAL);
      if (holdsWork && !holdsReview && isReviewState(def, task.status)) badState();
      data = { status: holdsWork && isWorkState(def, task.status) ? def.initialState : task.status, ...(holdsWork ? clearWork : {}), ...(holdsReview ? clearReview : {}) };
    }
    // A move out of the initial state or a work state is work; a backlog move, a restore, a forced move and a review decision are not.
    const isWorkMove = (success || request.action === "transition") && !isReviewState(def, task.status) && !isTerminalState(def, task.status) && !directResolved?.special && !direct?.force;
    const decision: GroundingDecision = { ...(isWorkMove ? recordWorkActors(task, actor) : {}), ...(returned || directResolved?.releasesWork ? { releasesWork: true as const } : {}), action: request.action, mode: cohort.mode, protected: cohort.protected, from: task.status, to: data.status,
      target, data, localDigest: groundingDecisionDigest(task, cohort, definition, target), contextDigest: groundingDecisionDigest(task, cohort, definition, target),
      receiptId: null, attemptId: null, contextRevision: null, expiresAt: null, overrideReason: request.overrideReason, reason: request.reason, skippedRules, ciHeadSha };
    if (!success || request.overrideReason !== null || !cohort.protected) return decision;
    if (cohort.mode === "LEGACY_LOCAL") {
      this.legacy ??= getGroundingClient();
      const summary = await this.legacy.getLedgerSummary(cohort.legacySessionId!);
      const gate = evaluateGroundingGate({ metadata: { debugFlavor: true, groundingSessionId: cohort.legacySessionId! }, project: { requireGroundingForDebug: true }, ledgerSummary: summary, currentPhase: cohort.legacyPhase });
      if (!Number.isSafeInteger(summary.entryCount) || summary.entryCount < 1 || !gate.allowed) throw new GroundingReceiptVerificationError("grounding_required");
      return decision;
    }
    if (cohort.mode !== "EXTERNAL_V1" || !target) unavailable();
    const settings = groundingSettings(this.deps.config, task.projectId);
    const binding = await db.groundingBinding.findUnique({ where: { taskId: task.id } });
    if (!binding || binding.audience !== settings.audience) unavailable();
    if (!binding.activeAttemptId) throw new GroundingReceiptVerificationError("grounding_required");
    const attempt = await db.groundingAttempt.findUnique({ where: { id: binding.activeAttemptId }, include: { receipt: true } });
    if (!attempt || attempt.state !== "ACTIVE") stale();
    if (!attempt.receipt) throw new GroundingReceiptVerificationError("grounding_required");
    if (attempt.actorType !== actor.type || attempt.actorId !== groundingActorId(actor)) forbidden(ATTEMPT_OTHER_ACTOR_REFUSAL);
    const persistedDirect = readDirectDescriptor(attempt.directRoute);
    if (canonicalGroundingJson(persistedDirect) !== canonicalGroundingJson(direct?.descriptor ?? null)) mismatch();
    const projected = await projectGroundingContext(task, binding, target, definition, actor, head, db);
    if (binding.contextRevision !== attempt.contextRevision || projected.digest !== attempt.contextDigest || !projected.bytes.equals(attempt.contextBytes)) mismatch();
    if (ciHeadSha !== null && binding.subjectMode === "CODE_HEAD" && JSON.parse(projected.bytes.toString("utf8")).deliverable.headSha !== ciHeadSha)
      throw new GroundingDecisionError("precondition_failed");
    if (!attempt.sessionId || !attempt.sessionRevision) unavailable();
    const evidence = verifyGroundingReceipt(attempt.receipt.wireBytes, { trust: settings.trust, now: this.time(), expected: {
      audience: binding.audience, projectId: task.projectId, taskId: task.id, attemptId: attempt.id, nonce: attempt.nonce,
      contextRevision: attempt.contextRevision, target, subjectDigest: projected.digest,
      session: { id: attempt.sessionId, revision: attempt.sessionRevision }, attemptCreatedAt: attempt.createdAt.getTime() / 1000, attemptExpiresAt: attempt.expiresAt.getTime() / 1000,
    } });
    if (evidence.receiptId !== attempt.receipt.id || createHash("sha256").update(attempt.receipt.wireBytes).digest("hex") !== attempt.receipt.wireSha256) mismatch();
    return { ...decision, contextDigest: projected.digest, receiptId: evidence.receiptId, attemptId: attempt.id, contextRevision: attempt.contextRevision, expiresAt: Math.min(attempt.expiresAt.getTime() / 1000, evidence.expiresAt) };
  }

  protected async record(db: Prisma.TransactionClient, task: GroundingTask, actor: Actor, key: string, request: OperationRequest, decision: GroundingDecision, remote?: MergeIdentity, guardOnly = false) {
    const routePlan = guardOnly ? undefined : await buildGroundingRoutePlan(db, task, actor, request, decision, Boolean(remote));
    // The audit row the task router writes for the same release.
    const released = decision.releasesWork ? workReleasedPayload(task, actor.type, releaseVia(request)) : null;
    if (routePlan && released) routePlan.audits.push({ action: "task.released", payload: released });
    if (routePlan) decision = { ...decision, routePlan };
    const operation = await db.groundingOperation.create({ data: { taskId: task.id, key, actorType: actor.type, actorId: groundingActorId(actor), fingerprint: operationFingerprint(request), request: request as Prisma.InputJsonObject,
      decision: decision as unknown as Prisma.InputJsonValue, state: remote ? "RESERVED" : "COMPLETED", ...(remote ? { repo: remote.repo, prNumber: remote.prNumber, headSha: remote.headSha, mergeMethod: remote.method } : {}) } });
    if (decision.receiptId && decision.attemptId && decision.target && decision.contextRevision) await db.groundingFinalization.create({ data: {
      operationId: operation.id, taskId: task.id, attemptId: decision.attemptId, receiptId: decision.receiptId, target: decision.target,
      contextRevision: decision.contextRevision, contextDigest: decision.contextDigest, state: remote ? "RESERVED" : "CONSUMED", ...(remote ? { repo: remote.repo, prNumber: remote.prNumber, headSha: remote.headSha } : {}),
    } });
    return operation;
  }

  protected async applyDecision(db: Prisma.TransactionClient, task: GroundingTask, operation: GroundingOperation, mergeCommitSha?: string) {
    const decision = operation.decision as unknown as GroundingDecision;
    const { templateData, ...taskData } = decision.data;
    // The record of the reviewed head ends here, not in the decision's data: a
    // review that ends without an approval, and a finished task that is
    // reopened, which also drops the recorded merge. An approval and every
    // other move into a terminal state keep it.
    const { def } = await groundingWorkflow(db, task);
    const releasesLock = taskData.reviewClaimedByUserId === null && (task.reviewClaimedByUserId !== null || task.reviewClaimedByAgentId !== null);
    const leavesReview = isReviewState(def, decision.from) && decision.to !== decision.from;
    const endsUnapproved = !isTerminalState(def, decision.to) && (releasesLock || leavesReview);
    const pin = { ...(endsUnapproved ? clearReviewPin : {}), ...clearPinOnReopen(def, decision.from, decision.to) };
    const changed = await db.task.updateMany({ where: withNoLiveMergeReservation({ id: task.id, status: decision.from, claimedByUserId: task.claimedByUserId, claimedByAgentId: task.claimedByAgentId, reviewClaimedByUserId: task.reviewClaimedByUserId, reviewClaimedByAgentId: task.reviewClaimedByAgentId }), data: { ...taskData, ...pin, ...STATUS_VERSION_BUMP, ...(decision.workActors ? { workActors: decision.workActors } : {}), ...(templateData !== undefined ? { templateData: templateData === null ? Prisma.JsonNull : templateData } : {}), ...(mergeCommitSha ? { autoMergeSha: mergeCommitSha } : {}) } });
    if (changed.count !== 1) {
      // A legacy merge path holding a merge reservation on the task refuses the
      // write (the claims the merge gates decided from must not move); name it.
      const holder = await db.task.findUnique({ where: { id: task.id }, select: { mergeReservedAt: true } });
      if (holder && isMergeReservationLive(holder)) throw new GroundingAccessError("merge_in_progress", 409);
      mismatch();
    }
    if (decision.attemptId) {
      const consumed = await db.groundingAttempt.updateMany({ where: { id: decision.attemptId, taskId: task.id, state: "ACTIVE" }, data: { state: "CONSUMED" } });
      if (consumed.count !== 1) mismatch();
      await db.groundingBinding.update({ where: { taskId: task.id }, data: { activeAttemptId: null } });
    } else await invalidateGroundingContext(db, task.id);
    const routeEffects = decision.routePlan ? await applyGroundingRoutePlan(db, task, decision, operation.actorType, operation.actorId, mergeCommitSha) : null;
    const result = { ...(routeEffects ? { route: routeEffects.response } : {}), operationId: operation.id, taskId: task.id, action: decision.action, status: decision.to, mode: decision.mode, receiptId: decision.receiptId, mergeCommitSha: mergeCommitSha ?? null, overrideReason: decision.overrideReason };
    await logGroundingDecision(db, { taskId: task.id, projectId: task.projectId, actorType: operation.actorType, actorId: operation.actorId, operationId: operation.id,
      action: decision.overrideReason !== null ? "task.grounding.overridden" : ["finish", "approve", "merge"].includes(decision.action) ? "task.grounding.completed" : "task.grounding.disposed", decision: { ...result, from: decision.from, reason: decision.reason, skippedRules: decision.skippedRules, ciHeadSha: decision.ciHeadSha } });
    await db.groundingOperation.update({ where: { id: operation.id }, data: { state: "COMPLETED", result, completedAt: new Date(this.time() * 1000) } });
    await db.groundingFinalization.updateMany({ where: { operationId: operation.id }, data: { state: "CONSUMED", result, completedAt: new Date(this.time() * 1000) } });
    if (operation.state === "DISPATCHED") await db.groundingCohort.update({ where: { taskId: task.id }, data: { reservationId: null } });
    // Local acceptance stays fresh through all awaited writes; authorized remote recovery is historical.
    if (operation.state !== "DISPATCHED" && decision.expiresAt !== null && this.time() >= decision.expiresAt) stale();
    return { result, signals: routeEffects?.signals ?? [], fresh: true };
  }

  /** Delivery belongs to this committing invocation, never a historical response. */
  protected async committed<T extends { result: unknown; signals: Signal[]; fresh: boolean }>(commit: T, afterCommit?: GroundingAfterCommit): Promise<T["result"]> {
    if (commit.signals.length > 0) {
      const deliver = this.deps.deliverSignals ?? ((rows: Signal[]) => maybeDeliverSignalWebhooks(rows, this.deps.db));
      // Delivery is best effort and cannot undo the durable transaction. One call for the
      // whole commit: a fan-out event (every eligible reviewer, ...) is one delivery, not one per recipient.
      void Promise.resolve().then(() => deliver(commit.signals)).catch(() => {});
    }
    if (commit.fresh && afterCommit) {
      try { await afterCommit(commit.result); }
      catch (error) { logger.error({ component: "grounding-calibration", error }, "best-effort completion observer failed"); }
    }
    return commit.result;
  }

  /** Route replay precedes mutable claim/state dispatch and compares only canonical transport intent. */
  async lookupRouteOperation(taskId: string, actor: Actor, key: string, transport: GroundingRouteTransport) {
    const fingerprint = routeTransportFingerprint(transport);
    return this.transaction(async db => {
      const task = await lockGroundingTask(db, taskId); await operationAccess(db, task, actor, this.authority);
      const previous = await findOperation(db, taskId, key, actor);
      if (!previous) return null;
      await this.requestAccess(db, task, actor, operationRequest(previous.request as OperationInput));
      if (previous.fingerprint !== fingerprint) throw new GroundingDecisionError("grounding_operation_conflict");
      return { operationId: previous.id, state: previous.state, result: previous.result };
    });
  }

  async complete(taskId: string, actor: Actor, key: string, input: OperationInput, afterCommit?: GroundingAfterCommit) {
    const request = operationRequest(input);
    if (!["finish", "approve"].includes(request.action)) badState();
    return this.local(taskId, actor, key, request, afterCommit);
  }
  async dispose(taskId: string, actor: Actor, key: string, input: OperationInput, afterCommit?: GroundingAfterCommit) {
    const request = operationRequest(input);
    if (["finish", "approve", "merge"].includes(request.action)) badState();
    return this.local(taskId, actor, key, request, afterCommit);
  }
  private async local(taskId: string, actor: Actor, key: string, request: OperationRequest, afterCommit?: GroundingAfterCommit) {
    const commit = await this.transaction(async db => {
      const task = await lockGroundingTask(db, taskId); await this.requestAccess(db, task, actor, request);
      const previous = await findOperation(db, taskId, key, actor, request);
      if (previous?.state === "COMPLETED") return { result: previous.result, signals: [], fresh: false };
      if (previous) throw new GroundingDecisionError("grounding_finalization_pending");
      await assertNoGroundingReservation(db, taskId);
      const decision = await this.decide(db, task, actor, request);
      const operation = await this.record(db, task, actor, key, request, decision);
      return this.applyDecision(db, task, operation);
    });
    return this.committed(commit, afterCommit);
  }
  async reserveMerge(taskId: string, actor: Actor, key: string, input: Omit<OperationInput, "action"> & { action?: "finish" | "approve" | "merge" } = {}) {
    const request = operationRequest({ ...input, action: input.action ?? "merge" });
    return this.transaction(async db => {
      const task = await lockGroundingTask(db, taskId); await this.requestAccess(db, task, actor, request);
      const previous = await findOperation(db, taskId, key, actor, request);
      if (previous) return { operationId: previous.id, state: previous.state, result: previous.result };
      await assertNoGroundingReservation(db, taskId);
      const decision = await this.decide(db, task, actor, request, true);
      const { def } = await groundingWorkflow(db, task);
      if (!isTerminalState(def, decision.to)) badState();
      await groundingMergeConsent(db, actor, task.project.teamId);
      const repo = task.deliverableRepo ?? task.project.githubRepo;
      if (!repo || !githubPrUrlMatches(task.prUrl, repo, task.prNumber)) unavailable();
      const remote = mergeIdentitySchema.parse({ repo, prNumber: task.prNumber, headSha: await this.requestHead(request)({ actor, teamId: task.project.teamId, repo, prNumber: task.prNumber!, db }), method: request.method });
      await this.assertReviewedHead(db, task, actor, request, remote.headSha);
      if (decision.ciHeadSha !== null && decision.ciHeadSha !== remote.headSha) throw new GroundingDecisionError("precondition_failed");
      if (decision.attemptId) await assertAttemptMergeHead(db, task.id, decision.attemptId, remote.headSha);
      const operation = await this.record(db, task, actor, key, request, decision, remote);
      const changed = await db.groundingCohort.updateMany({ where: { taskId, reservationId: null }, data: { reservationId: operation.id } });
      if (changed.count !== 1) mismatch();
      if (decision.expiresAt !== null && this.time() >= decision.expiresAt) stale();
      return { operationId: operation.id, state: operation.state, result: operation.result };
    });
  }
}

/** The route that released a work claim, named as the task router names it in `task.released`. */
function releaseVia(request: OperationRequest): string {
  if (request.route?.kind === "direct") return `task_${request.route.transport.endpoint}`;
  return request.route?.kind === "self_approve_finish" ? "task_finish_self_approve" : "task_finish";
}

/**
 * Stores the answer of a work start the task router served for a direct route
 * request, so that the same Idempotency-Key is answered from it. Runs in the
 * transaction of the claim write: the operation exists exactly when the claim
 * does.
 */
export async function recordWorkStartOperation(db: Prisma.TransactionClient, input: {
  taskId: string; actor: Actor; key: string; transport: GroundingRouteTransport; from: string; to: string; answer: object;
}) {
  const { taskId, actor, key, from, to } = input;
  const request = operationRequest({ action: "transition", route: { kind: "direct", transport: input.transport, direct: { version: 1, endpoint: "transition", target: to } } });
  if (await findOperation(db, taskId, key, actor, request)) badState();
  await db.groundingOperation.create({ data: { taskId, key, actorType: actor.type, actorId: groundingActorId(actor), fingerprint: operationFingerprint(request), request: request as Prisma.InputJsonObject,
    decision: { action: request.action, from, to }, state: "COMPLETED", result: { route: JSON.parse(JSON.stringify(input.answer)) as Prisma.InputJsonObject }, completedAt: new Date() } });
}

/**
 * The merge head observed at reservation must be the head the receipt signed.
 * A TASK_SPEC receipt attests the task specification and signs no head
 * (`deliverable.headSha` is null), so it has nothing to compare; the observed
 * head is still recorded on the reservation and the merge dispatch sends it as
 * the expected head, so a head change before the merge fails instead of
 * merging different code. Every other binding keeps the exact comparison.
 */
export async function assertAttemptMergeHead(db: Prisma.TransactionClient, taskId: string, attemptId: string, head: string) {
  const attempt = await db.groundingAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  const context = JSON.parse(attempt.contextBytes.toString("utf8"));
  const binding = await db.groundingBinding.findUnique({ where: { taskId } });
  const specOnly = binding?.subjectMode === "TASK_SPEC" && context.protection?.subjectMode === "TASK_SPEC" && context.deliverable.headSha === null;
  if (!specOnly && context.deliverable.headSha !== head) mismatch();
}

/** Local snapshot is independent of mutable display metadata and remote receipt TTL. */
export function groundingDecisionDigest(task: GroundingTask, cohort: GroundingCohort, definition: unknown, target: GroundingTarget | null) {
  return createHash("sha256").update(canonicalGroundingJson({
    task: {
      title: task.title, description: task.description, templateData: task.templateData,
      projectId: task.projectId, status: task.status, workflowId: task.workflowId,
      claimedByUserId: task.claimedByUserId, claimedByAgentId: task.claimedByAgentId,
      reviewClaimedByUserId: task.reviewClaimedByUserId, reviewClaimedByAgentId: task.reviewClaimedByAgentId,
      branchName: task.branchName, prUrl: task.prUrl, prNumber: task.prNumber, deliverableRepo: task.deliverableRepo,
    },
    project: {
      teamId: task.project.teamId, githubRepo: task.project.githubRepo, taskTemplate: task.project.taskTemplate,
      governanceMode: task.project.governanceMode, soloMode: task.project.soloMode, requireDistinctReviewer: task.project.requireDistinctReviewer,
    },
    cohort: {
      mode: cohort.mode, protected: cohort.protected, provenance: cohort.provenance,
      legacySessionId: cohort.legacySessionId, legacyPhase: cohort.legacyPhase,
    },
    definition, target,
  })).digest("hex");
}
