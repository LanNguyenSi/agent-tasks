import { createHash, randomUUID } from "node:crypto";
import { Prisma, type GroundingGithubCreateOperation, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { Actor, AgentActor } from "../types/auth.js";
import { canonicalGroundingJson, CREATE_CONSENT_REFUSAL, KEY_OTHER_ACTOR_REFUSAL, tokenScopeMessage, GroundingAccessError, groundingAuthority, type GroundingTask } from "./grounding-context.js";
import { groundingTransaction, lockGroundingTask, assertNoGroundingReservation, invalidateGroundingContext, GroundingDecisionError } from "./grounding-transaction.js";
import { acquireGithubFence, assertGithubFenceOwned, releaseGithubFence, withGithubFenceWrites, canonicalGithubRepo, GithubFenceError, type GithubFenceOwner } from "./grounding-github-fence.js";
import { findDelegationUser } from "./github-delegation.js";
import { decryptGithubToken } from "./github-token-crypto.js";
import { NO_EFFECTIVE_REPO_ERROR, noEffectiveRepoMessage, requireEffectiveRepo, type EffectiveRepoRequirementResult } from "./gates/pr-repo-matches-project.js";
import { logGroundingContextMutation, type AuditAction } from "./audit.js";
import { recordWorkActors } from "./review-gate.js";
import { GroundingPrLinkRefused, judgePrLink, prClaimStateRefusal, prLinkReposWhere } from "./pr-fields.js";
import { taskStatusCasWhere } from "./task-status-cas.js";
import { isMergeReservationLive, mergeReservationRetryAfterSeconds } from "./task-merge-reservation.js";
import { mergeInProgressBody } from "../middleware/error.js";
import { normalizeGithubCreateRequest, githubCreateProof, hasGithubCreateCorrelation, githubGroundingCreateProvider, type GithubCreateRequest, type GithubCreateProof, type GroundingGithubCreateProvider } from "./grounding-github-create-provider.js";

const storedProof = z.object({ repo: z.string(), number: z.number().int().positive().max(2147483647), url: z.string(), title: z.string().max(4096), sourceRepo: z.string(), headRef: z.string(), headSha: z.string().regex(/^[0-9a-f]{40}$/), baseRef: z.string() }).strict();
function fingerprint(request: GithubCreateRequest) { return createHash("sha256").update(canonicalGroundingJson(request)).digest("hex"); }
function agent(actor: Actor): AgentActor {
  if (actor.type !== "agent" || !actor.scopes.includes("tasks:update") || !actor.scopes.includes("github:pr_create")) throw new GroundingAccessError("forbidden", 403, tokenScopeMessage(actor, ["tasks:update", "github:pr_create"]));
  return actor;
}
function conflict(): never { throw new GroundingDecisionError("grounding_operation_conflict"); }
function fence(operation: GroundingGithubCreateOperation, request: GithubCreateRequest): GithubFenceOwner { return { id: operation.id, repo: `${request.owner}/${request.repo}`, kind: "PR_CREATE", taskId: operation.taskId }; }
function sameLogical(a: GithubCreateProof, b: GithubCreateProof) {
  return a.repo === b.repo && a.number === b.number && a.url === b.url && a.sourceRepo === b.sourceRepo && a.headRef === b.headRef && a.baseRef === b.baseRef;
}
function success(taskId: string, request: GithubCreateRequest, proof: GithubCreateProof) {
  return { pullRequest: { number: proof.number, url: proof.url, title: proof.title }, task: { id: taskId, branchName: request.head, prUrl: proof.url, prNumber: proof.number } };
}
export type GithubCreateResult = { status: 201; body: ReturnType<typeof success>; replayed?: boolean } | { status: 400; body: { error: typeof NO_EFFECTIVE_REPO_ERROR; message: string }; replayed?: boolean } | { status: 409; body: ReturnType<typeof mergeInProgressBody>; replayed?: boolean } | { status: 202; body: { error: "grounding_github_create_pending"; operationId: string; state?: GroundingGithubCreateOperation["state"] } | { error: "grounding_github_create_conflict"; operationId: string }; replayed?: boolean };

/** The task has no usable effective repository (see `requireEffectiveRepo`): a first create is refused with 400, before any fence, operation row or provider call. */
// A GroundingDecisionError so that `groundingTransaction` rethrows it instead of
// reducing it to "unavailable"; `createOrResume` maps it to the 400 body.
class NoEffectiveRepoError extends GroundingDecisionError {
  constructor(readonly requirement: Extract<EffectiveRepoRequirementResult, { ok: false }>) { super("precondition_failed"); }
}

// A new operation on a task a merge holds: refused before any fence or operation
// row stays, and answered with the body every claim and status writer uses.
class MergeHoldsTaskError extends GroundingDecisionError {
  constructor(readonly retryAfterSeconds: number) { super("precondition_failed"); }
}

export class GroundingGithubCreateService {
  private readonly provider: GroundingGithubCreateProvider;
  constructor(private readonly deps: { db: PrismaClient; provider?: GroundingGithubCreateProvider }) { this.provider = deps.provider ?? githubGroundingCreateProvider; }
  private transaction<T>(run: (db: Prisma.TransactionClient) => Promise<T>) {
    return groundingTransaction(this.deps.db, async db => {
      try { return await run(db); }
      catch (error) { if (error instanceof GithubFenceError) throw new GroundingDecisionError("grounding_finalization_pending"); throw error; }
    });
  }
  private match(operation: GroundingGithubCreateOperation, actor: AgentActor, request: GithubCreateRequest) {
    if (operation.actorId !== actor.tokenId || operation.actorUserId !== actor.userId || operation.actorTeamId !== actor.teamId) throw new GroundingAccessError("forbidden", 403, KEY_OTHER_ACTOR_REFUSAL);
    if (operation.fingerprint !== fingerprint(request) || canonicalGroundingJson(operation.request) !== canonicalGroundingJson(request)) conflict();
  }
  /**
   * The one place a token is chosen: the calling actor's own delegation as it
   * holds now. The delegate stored on an operation records who sent the POST and
   * is never read here.
   */
  private async authorize(db: Prisma.TransactionClient, task: GroundingTask, actor: AgentActor, request: GithubCreateRequest) {
    if (!await groundingAuthority.canWrite(actor, task.projectId, db)) throw new GroundingAccessError("forbidden", 403);
    // Fail closed: with no usable effective repository there is nothing to
    // compare the body-supplied target against (same rule as the legacy creator).
    const requirement = requireEffectiveRepo(task, task.project);
    if (!requirement.ok) throw new NoEffectiveRepoError(requirement);
    // `requireEffectiveRepo` only splits at the first "/"; an identity GitHub cannot name
    // (`a/b/c`, a URL, `o/..`) is the same refusal as an unusable repository, not a fence failure.
    let effectiveRepo: string;
    try { effectiveRepo = canonicalGithubRepo(requirement.effectiveRepo); }
    catch (error) {
      if (error instanceof GithubFenceError) throw new NoEffectiveRepoError({ ok: false, reason: "malformed", effectiveRepo: requirement.effectiveRepo });
      throw error;
    }
    if (effectiveRepo !== `${request.owner}/${request.repo}`) throw new GroundingDecisionError("precondition_failed");
    const chosenId = (await findDelegationUser(task.project.teamId, "allowAgentPrCreate", { preferUserId: actor.userId, db }))?.userId;
    if (!chosenId) throw new GroundingAccessError("forbidden", 403, CREATE_CONSENT_REFUSAL);
    await db.$queryRaw`SELECT id FROM users WHERE id = ${chosenId} FOR SHARE`;
    await db.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${task.project.teamId} AND "userId" = ${chosenId} FOR SHARE`;
    const member = await db.teamMember.findUnique({ where: { teamId_userId: { teamId: task.project.teamId, userId: chosenId } }, include: { user: true } });
    // Decrypt only, no rewrite: this read runs inside the caller's transaction, which holds a lock on the user row.
    const token = decryptGithubToken(member?.user.githubAccessToken);
    if (!member?.user.allowAgentPrCreate || !member.user.githubConnectedAt || !token) throw new GroundingAccessError("forbidden", 403, CREATE_CONSENT_REFUSAL);
    return { id: chosenId, token };
  }
  private async load(db: Prisma.TransactionClient, taskId: string, actor: AgentActor, key: string, request: GithubCreateRequest) {
    const operation = await db.groundingGithubCreateOperation.findUnique({ where: { taskId_key: { taskId, key } } });
    if (!operation) conflict();
    this.match(operation, actor, request);
    if (operation.state !== "COMPLETED") await assertGithubFenceOwned(db, fence(operation, request));
    const task = await lockGroundingTask(db, taskId);
    if (task.projectId !== operation.projectId) conflict();
    // An existing operation whose task later lost its repository is refused like
    // a changed one (409), never answered as a no-effect 400.
    const delegate = await this.authorize(db, task, actor, request).catch(error => {
      if (error instanceof NoEffectiveRepoError) throw new GroundingDecisionError("precondition_failed");
      throw error;
    });
    return { operation, task, delegate };
  }
  private replay(operation: GroundingGithubCreateOperation, request: GithubCreateRequest): GithubCreateResult {
    if (operation.proofConflict) return this.proofConflict(operation.id);
    const proof = storedProof.parse(operation.observed);
    const body = success(operation.taskId, request, proof);
    if (canonicalGroundingJson(operation.result) !== canonicalGroundingJson(body)) conflict();
    return { status: 201, body, replayed: true };
  }
  private async pending(operationId: string, replayed = false): Promise<GithubCreateResult> {
    // Proof may be unavailable after another invocation already completed and
    // released its fence. Report stored state, never invent a new dispatch.
    const current = await this.deps.db.groundingGithubCreateOperation.findUnique({ where: { id: operationId }, select: { state: true } }).catch(() => null);
    return { status: 202, body: { error: "grounding_github_create_pending", operationId, ...(current ? { state: current.state } : {}) }, replayed };
  }

  private proofConflict(operationId: string): GithubCreateResult {
    return { status: 202, body: { error: "grounding_github_create_conflict", operationId }, replayed: true };
  }

  private async recordConflict(db: Prisma.TransactionClient, operation: GroundingGithubCreateOperation, observed: GithubCreateProof, source: "POST" | "READ") {
    if (operation.proofConflict) return operation;
    const diagnostic = { source, priorState: operation.state, original: operation.observed, conflicting: observed, observedAt: new Date().toISOString() };
    const changed = await db.groundingGithubCreateOperation.update({ where: { id: operation.id }, data: { proofConflict: diagnostic as unknown as Prisma.InputJsonObject } });
    await db.auditLog.create({ data: { taskId: operation.taskId, projectId: operation.projectId, actorId: null, action: "github.pr_create_conflict" satisfies AuditAction, payload: { actorType: "system_observation", operationId: operation.id, ...diagnostic } as unknown as Prisma.InputJsonObject } });
    await db.comment.create({ data: { taskId: operation.taskId, content: `[github] PR creation ${operation.id} has conflicting remote proof; reconciliation remains pending.` } });
    return changed;
  }

  private async remember(taskId: string, actor: AgentActor, key: string, request: GithubCreateRequest, observed: GithubCreateProof, source: "POST" | "READ") {
    return this.transaction(async db => {
      const operation = await db.groundingGithubCreateOperation.findUnique({ where: { taskId_key: { taskId, key } } });
      if (!operation) conflict();
      this.match(operation, actor, request);
      const task = await lockGroundingTask(db, taskId);
      if (task.projectId !== operation.projectId) conflict();
      // A provider fact may be recorded after access revocation, but can never
      // grant task authority. Compare before every completed-result shortcut.
      if (operation.proofConflict) return operation;
      if (operation.observed && !sameLogical(storedProof.parse(operation.observed), observed)) return this.recordConflict(db, operation, observed, source);
      await this.authorize(db, task, actor, request);
      if (operation.state === "COMPLETED") return operation;
      if (operation.state !== "DISPATCHED") conflict();
      await assertGithubFenceOwned(db, fence(operation, request));
      return operation.observed ? operation : db.groundingGithubCreateOperation.update({ where: { id: operation.id }, data: { observed: observed as unknown as Prisma.InputJsonObject } });
    });
  }

  private reserve(taskId: string, actor: AgentActor, key: string, request: GithubCreateRequest) {
    return this.transaction(async db => {
      const previous = await db.groundingGithubCreateOperation.findUnique({ where: { taskId_key: { taskId, key } } });
      if (previous) { this.match(previous, actor, request); return (await this.load(db, taskId, actor, key, request)).operation; }
      const before = await db.task.findUnique({ where: { id: taskId }, include: { project: true } });
      if (!before) throw new GroundingAccessError("not_found", 404);
      const delegate = await this.authorize(db, before, actor, request);
      const owner = await acquireGithubFence(db, { id: randomUUID(), repo: `${request.owner}/${request.repo}`, kind: "PR_CREATE", taskId });
      const task = await lockGroundingTask(db, taskId);
      await this.authorize(db, task, actor, request);
      await assertNoGroundingReservation(db, taskId);
      if (await db.groundingOperation.count({ where: { taskId, state: { in: ["RESERVED", "DISPATCHED"] } } })) throw new GroundingDecisionError("grounding_finalization_pending");
      // The claim and state rule of every write of the PR fields, asked once,
      // for a new operation: a resume or a replay of this key is not asked.
      const refused = await prClaimStateRefusal(db, task, actor);
      if (refused) throw new GroundingPrLinkRefused(refused);
      // Its finishing write would lose to a live merge reservation, after the
      // pull request exists and with the repository fence held.
      if (task.mergeReservedAt && isMergeReservationLive(task)) throw new MergeHoldsTaskError(mergeReservationRetryAfterSeconds({ mergeReservedAt: task.mergeReservedAt }));
      return db.groundingGithubCreateOperation.create({ data: { id: owner.id, taskId, projectId: task.projectId, key, actorId: actor.tokenId, actorUserId: actor.userId, actorTeamId: actor.teamId,
        fingerprint: fingerprint(request), request: request as Prisma.InputJsonObject, delegateUserId: delegate.id } });
    });
  }

  async createOrResume(taskId: string, inputActor: Actor, inputKey: string, input: unknown): Promise<GithubCreateResult> {
    const actor = agent(inputActor); const request = normalizeGithubCreateRequest(input);
    const key = z.string().trim().min(1).max(255).parse(inputKey); z.guid().parse(taskId);
    let reservation: GroundingGithubCreateOperation;
    try {
      reservation = await this.reserve(taskId, actor, key, request);
    } catch (error) {
      if (error instanceof MergeHoldsTaskError) return { status: 409, body: mergeInProgressBody(error.retryAfterSeconds) };
      if (error instanceof NoEffectiveRepoError) return { status: 400, body: { error: NO_EFFECTIVE_REPO_ERROR, message: noEffectiveRepoMessage(error.requirement) } };
      throw error;
    }
    if (reservation.proofConflict) return this.proofConflict(reservation.id);

    const dispatch = await this.transaction(async db => {
      const loaded = await this.load(db, taskId, actor, key, request);
      if (loaded.operation.proofConflict || loaded.operation.state === "COMPLETED") return { ...loaded, post: false };
      if (!["RESERVED", "DISPATCHED"].includes(loaded.operation.state)) conflict();
      const post = loaded.operation.state === "RESERVED";
      // Winning the dispatch and naming the sender are one write.
      if (post) await db.groundingGithubCreateOperation.update({ where: { id: loaded.operation.id }, data: { state: "DISPATCHED", dispatchedAt: new Date(), delegateUserId: loaded.delegate.id } });
      return { ...loaded, post };
    });
    if (dispatch.operation.proofConflict) return this.proofConflict(dispatch.operation.id);
    const replayed = !dispatch.post;
    let proof: GithubCreateProof | null = null;
    try {
      if (dispatch.post) {
        proof = githubCreateProof(request, await this.provider.create(request, dispatch.delegate.token, reservation.id), reservation.id);
      } else {
        const candidates = await this.provider.read(request, dispatch.delegate.token, reservation.id);
        if (candidates.complete === true && Array.isArray(candidates.pullRequests)) {
          const correlated = candidates.pullRequests.filter(candidate => hasGithubCreateCorrelation(candidate, reservation.id));
          if (correlated.length === 1) proof = githubCreateProof(request, correlated[0], reservation.id);
        }
      }
    } catch { return this.pending(reservation.id, replayed); }
    if (!proof) return this.pending(reservation.id, replayed);
    const observed = proof;
    try {
      // Persist the logical observation separately so a later binding failure can
      // only recover this PR. SHA is diagnostic: a branch can advance meanwhile.
      const remembered = await this.remember(taskId, actor, key, request, observed, dispatch.post ? "POST" : "READ");
      if (remembered.proofConflict) return this.proofConflict(remembered.id);
      if (remembered.state === "COMPLETED") return this.replay(remembered, request);
      return await this.transaction(async db => {
        const { operation, task } = await this.load(db, taskId, actor, key, request);
        if (operation.proofConflict) return this.proofConflict(operation.id);
        const frozen = storedProof.parse(operation.observed);
        if (!sameLogical(frozen, observed)) return this.proofConflict((await this.recordConflict(db, operation, observed, dispatch.post ? "POST" : "READ")).id);
        if (operation.state === "COMPLETED") return this.replay(operation, request);
        if (operation.state !== "DISPATCHED") conflict();
        const owner = fence(operation, request); const body = success(taskId, request, frozen);
        await withGithubFenceWrites(db, owner, taskId, async tx => {
          await assertNoGroundingReservation(tx, taskId);
          // Only while the row still has what this call read before it went to
          // GitHub. The repository fence refuses other writes meanwhile; a write
          // that got past it leaves this call pending, without a second POST. A
          // resume compares with its own fresh read, not with that of the POST.
          const read = dispatch.task;
          // The link rule says whether a recorded merge is of the pull request the task named before.
          const link = judgePrLink(read, { prUrl: frozen.url, prNumber: frozen.number }, { repeated: "derive" });
          const merge = link.ok && link.fields.autoMergeSha === null ? { autoMergeSha: null } : {};
          const written = await tx.task.updateMany({ where: taskStatusCasWhere(read, { branchName: read.branchName, prUrl: read.prUrl, prNumber: read.prNumber, ...prLinkReposWhere(read) }),
            data: { branchName: request.head, prUrl: frozen.url, prNumber: frozen.number, ...merge, ...recordWorkActors(task, actor) } });
          if (written.count !== 1) conflict();
          await invalidateGroundingContext(tx, taskId);
          await logGroundingContextMutation(tx, { projectId: task.projectId, actorType: actor.type, actorId: actor.tokenId, taskIds: [taskId], reason: "github_pr_create_binding" });
          await tx.auditLog.create({ data: { action: "github.pr_created" satisfies AuditAction, actorId: operation.delegateUserId, projectId: task.projectId, taskId,
            payload: { operationId: operation.id, agentTokenId: actor.tokenId, delegatedUserId: operation.delegateUserId, owner: request.owner, repo: request.repo, prNumber: frozen.number, prUrl: frozen.url, sourceRepo: frozen.sourceRepo, headRef: frozen.headRef, observedHeadSha: frozen.headSha, baseRef: frozen.baseRef } } });
          if (task.deliverableRepo && (!task.project.githubRepo || canonicalGithubRepo(task.deliverableRepo) !== canonicalGithubRepo(task.project.githubRepo))) await tx.auditLog.create({ data: { action: "task.foreign_pr_linked" satisfies AuditAction, actorId: operation.delegateUserId, projectId: task.projectId, taskId, payload: { operationId: operation.id, prUrl: frozen.url, deliverableRepo: task.deliverableRepo, projectRepo: task.project.githubRepo, via: "github_pr_create" } } });
          await tx.groundingGithubCreateOperation.update({ where: { id: operation.id }, data: { state: "COMPLETED", result: body, completedAt: new Date() } });
          await releaseGithubFence(tx, owner);
        });
        return { status: 201 as const, body, replayed };
      });
    } catch (error) {
      if (error instanceof GroundingAccessError && ["forbidden", "not_found"].includes(error.code)) throw error;
      // The committed dispatch may have produced a remote effect. Never report
      // a local commit failure as a safe-to-retry POST or a no-effect conflict.
      return this.pending(reservation.id, replayed);
    }
  }
}
