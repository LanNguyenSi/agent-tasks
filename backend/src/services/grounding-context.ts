import { canonicalGithubRepo, githubPrUrlMatches } from "./grounding-github-fence.js";
import { lockGroundingAuthority } from "./grounding-direct-authority.js";
import { prisma } from "../lib/prisma.js";
import { createHash } from "node:crypto";
import type { GroundingBinding, Prisma, Project, Task } from "@prisma/client";
import { z } from "zod";
import type { Actor, HumanActor } from "../types/auth.js";
import { approveTarget, defaultWorkflowDefinition, finishTargetFrom, isReviewState, isTerminalState, isWorkState, sanitizeStoredDefinition } from "./default-workflow.js";
import { checkReviewApprovalGate, checkSelfMergeGate, distinctReviewerRejectionMessage, selfMergeRejectionMessage, type DistinctReviewerRejection, type SelfMergeRejection } from "./review-gate.js";
import { resolveGovernanceMode } from "../lib/governance-mode.js";
import { findDelegationUser } from "./github-delegation.js";
import { readOwnGithubToken } from "./github-repo-access.js";
import { hasProjectRole, requireProjectWrite, type ProjectRole } from "./team-access.js";
import { GroundingReceiptVerificationError, type GroundingReceiptExpectedContext } from "./grounding-receipt.js";

export const GROUNDING_POLICY = Object.freeze({
  id: "debug-evidence-assessment/v1",
  revision: "1",
  sha256: "50c68e4070b5c36c2bd166f61f83377df717253f30933fe05825386d605325a4",
});
const token = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
export const groundingIntentSchema = z.enum(["finish", "approve", "merge"]);
export type GroundingIntent = z.infer<typeof groundingIntentSchema>;
export type GroundingTarget = GroundingReceiptExpectedContext["target"];
export class GroundingAccessError extends Error {
  /** Optional refusal detail naming the unmet precondition; the completion
   * routers serialise it as the response's `message`. Absent (the default),
   * the refusal body stays the bare `{ error: code }`. */
  readonly detail?: string;
  constructor(readonly code: "grounding_task_held" | "forbidden" | "not_found" | "bad_state" | "grounding_not_provisioned" | "grounding_finalization_pending" | "grounding_operation_conflict" | "precondition_failed" | "grounding_history_retained" | "merge_in_progress", readonly status: 403 | 404 | 409, message?: string) {
    super(message ?? code);
    this.detail = message;
  }
}
/** The legacy requireScope wording (backend/src/middleware/auth.ts), naming
 * every required scope the caller's agent token lacks; a non-agent caller
 * gets the legacy "Agent token required" refusal instead. */
export function tokenScopeMessage(actor: Actor | undefined, required: string[]): string {
  if (actor?.type !== "agent") return "Agent token required";
  const held = actor.scopes;
  return `Token missing scope: ${required.filter(scope => !held.includes(scope)).join(", ")}`;
}
export function unavailable(): never {
  throw new GroundingReceiptVerificationError("grounding_verification_unavailable");
}
export function mismatch(): never {
  throw new GroundingReceiptVerificationError("grounding_receipt_mismatch");
}

const definitionSchema = z.object({
  initialState: token,
  states: z.array(z.object({ name: token, label: z.string(), terminal: z.boolean() }).passthrough()).min(1),
  transitions: z.array(z.object({ from: token, to: token, requiredRole: z.enum(["any", "ADMIN", "HUMAN_MEMBER", "REVIEWER"]).optional() }).passthrough()),
}).passthrough();

export type GroundingTask = Task & { project: Project };
export interface GroundingAuthority {
  canWrite: typeof requireProjectWrite;
  hasRole: typeof hasProjectRole;
}
export const groundingAuthority: GroundingAuthority = {
  canWrite: async (actor, projectId, db = prisma) => {
    await lockGroundingAuthority(db as Prisma.TransactionClient, actor, projectId);
    return requireProjectWrite(actor, projectId, db);
  },
  hasRole: async (actor, projectId, role, db = prisma) => {
    await lockGroundingAuthority(db as Prisma.TransactionClient, actor, projectId);
    return hasProjectRole(actor, projectId, role, db);
  },
};

/** Standalone task_merge is a project write, independent of claim ownership. */
export async function requireTaskMergeActor(db: Prisma.TransactionClient, task: GroundingTask, actor: Actor, authority: GroundingAuthority = groundingAuthority) {
  if (actor.type === "agent" && !actor.scopes.includes("github:pr_merge")) throw new GroundingAccessError("forbidden", 403, "Token missing scope: github:pr_merge");
  if (!await authority.canWrite(actor, task.projectId, db)) throw new GroundingAccessError("forbidden", 403, "No write access to this project");
}

/** Shared refusal wording for the merge-path gates; the same refusal reads
 * identically from every site that enforces the precondition. */
export const SELF_MERGE_REFUSAL = "Self-merge is blocked: a distinct reviewer must merge";
export const MERGE_CONSENT_REFUSAL = "The acting user (for an agent token, its creator) is not a team member with a connected GitHub account who allows agent PR merges (allowAgentPrMerge)";
export const CREATE_CONSENT_REFUSAL = "The acting user (for an agent token, its creator) is not a team member with a connected GitHub account who allows agent PR creation (allowAgentPrCreate)";
export const NO_CLAIM_REFUSAL = "You hold neither the work claim nor the review claim on this task";
export const WORK_CLAIM_REFUSAL = "Finishing work requires the work claim on this task and no review claim";
export const REVIEW_CLAIM_REFUSAL = "Approving or requesting changes requires the review claim on this task, or the work claim while no review claim is held";
/** The refusal of an agent's approval or request for changes without the review lock, on both kinds of review route. */
export const AGENT_REVIEW_LOCK_REFUSAL = "An agent approves or requests changes only while it holds the review claim on this task. Take the review claim first (POST /tasks/:id/review/claim), then send the request again";
export const KEY_OTHER_ACTOR_REFUSAL = "This Idempotency-Key was already used on this task by a different caller";
export const ATTEMPT_OTHER_ACTOR_REFUSAL = "The active grounding attempt was issued to a different caller; issue a new one with task_grounding_attempt_create";
export function roleRefusal(to: string, role: string): string { return `The transition to ${to} requires the ${role} project role`; }
export function reviewApprovalRefusal(reason: DistinctReviewerRejection | undefined): string {
  if (reason === "no_work_actor") return distinctReviewerRejectionMessage(reason);
  if (reason === "no_review_lock") return "Review approval is blocked: no review lock is held on this task";
  if (reason === "review_lock_held_by_claimant") return "Review approval is blocked: the review lock is held by the work claimant";
  return "Review approval is blocked: the work claimant cannot approve their own work";
}

/** The merge refusal; a task nobody is recorded for gets the text the merge routes answer. */
export function selfMergeRefusal(reason: SelfMergeRejection | undefined): string {
  return reason === "no_work_actor" ? selfMergeRejectionMessage(reason) : SELF_MERGE_REFUSAL;
}

/** Installed standalone route policy; never selected by a receipt-supplied flag. */
export async function resolveTaskMergeTarget(db: Prisma.TransactionClient, task: GroundingTask, actor: Actor, authority: GroundingAuthority = groundingAuthority): Promise<{ target: GroundingTarget; definition: unknown }> {
  await requireTaskMergeActor(db, task, actor, authority);
  const { definition, def, workflowId } = await groundingWorkflow(db, task);
  if (!isReviewState(def, task.status)) throw new GroundingAccessError("bad_state", 409);
  const selfMerge = checkSelfMergeGate(task, actor, task.project);
  if (!selfMerge.allowed) throw new GroundingAccessError("forbidden", 403, selfMergeRefusal(selfMerge.reason));
  const approval = checkReviewApprovalGate(task, actor, task.project);
  if (!approval.allowed) throw new GroundingAccessError("forbidden", 403, reviewApprovalRefusal(approval.reason));
  const candidates = def.transitions.filter(t => t.from === task.status && isTerminalState(def, t.to));
  if (candidates.length !== 1) throw new GroundingAccessError("bad_state", 409);
  const edge = candidates[0]!;
  if (edge.requiredRole && !await authority.hasRole(actor, task.projectId, edge.requiredRole as ProjectRole, db)) throw new GroundingAccessError("forbidden", 403, roleRefusal(edge.to, edge.requiredRole));
  if (!await findDelegationUser(task.project.teamId, "allowAgentPrMerge", { preferUserId: actor.userId, db })) throw new GroundingAccessError("forbidden", 403, MERGE_CONSENT_REFUSAL);
  return { target: { workflowId, from: task.status, to: edge.to, action: "merge" }, definition };
}

/** Whether `task` sits in a review-like state of its own workflow: the standalone task-merge route applies to it. */
export async function isInReviewState(db: Prisma.TransactionClient, task: GroundingTask): Promise<boolean> {
  return isReviewState((await groundingWorkflow(db, task)).def, task.status);
}

export async function resolveGroundingTarget(
  db: Prisma.TransactionClient, task: GroundingTask, actor: Actor, intent: GroundingIntent,
  authority: GroundingAuthority = groundingAuthority,
): Promise<{ target: GroundingTarget; definition: unknown }> {
  if (actor.type === "agent" && !actor.scopes.includes("tasks:transition"))
    throw new GroundingAccessError("forbidden", 403);
  if (!await authority.canWrite(actor, task.projectId, db))
    throw new GroundingAccessError("forbidden", 403);
  const { definition, def, workflowId } = await groundingWorkflow(db, task);
  const holdsWork = actor.type === "human" ? task.claimedByUserId === actor.userId : task.claimedByAgentId === actor.tokenId;
  const holdsReview = actor.type === "human" ? task.reviewClaimedByUserId === actor.userId : task.reviewClaimedByAgentId === actor.tokenId;
  const review = isReviewState(def, task.status);
  if (intent === "approve" || (intent === "merge" && review)) {
    if (!review) throw new GroundingAccessError("bad_state", 409);
    if (!holdsReview && !(holdsWork && !task.reviewClaimedByUserId && !task.reviewClaimedByAgentId))
      throw new GroundingAccessError("forbidden", 403, REVIEW_CLAIM_REFUSAL);
    const approval = checkReviewApprovalGate(task, actor, task.project);
    if (!approval.allowed)
      throw new GroundingAccessError("forbidden", 403, reviewApprovalRefusal(approval.reason));
  } else {
    if (!isWorkState(def, task.status) || review) throw new GroundingAccessError("bad_state", 409);
    if (!holdsWork || holdsReview) throw new GroundingAccessError("forbidden", 403, WORK_CLAIM_REFUSAL);
  }
  const selfMerge = checkSelfMergeGate(task, actor, task.project);
  if (intent === "merge" && !selfMerge.allowed)
    throw new GroundingAccessError("forbidden", 403, selfMergeRefusal(selfMerge.reason));
  const outgoing = def.transitions.filter(t => t.from === task.status);
  const reviewEdges = outgoing.filter(t => isReviewState(def, t.to));
  const candidates = intent === "finish" && reviewEdges.length > 0
    ? reviewEdges : outgoing.filter(t => isTerminalState(def, t.to));
  if (candidates.length !== 1) throw new GroundingAccessError("bad_state", 409);
  const edge = candidates[0];
  const existingTarget = intent === "finish" ? finishTargetFrom(def, task.status) : approveTarget(def, task.status);
  if (edge.to !== existingTarget) throw new GroundingAccessError("bad_state", 409);
  if (edge.requiredRole && !await authority.hasRole(actor, task.projectId, edge.requiredRole as ProjectRole, db))
    throw new GroundingAccessError("forbidden", 403, roleRefusal(edge.to, edge.requiredRole));
  return { target: { workflowId, from: task.status, to: edge.to, action: intent }, definition };
}

export async function groundingWorkflow(db: Prisma.TransactionClient, task: GroundingTask) {
  const workflows = await db.workflow.findMany({
    where: task.workflowId ? { id: task.workflowId, projectId: task.projectId } : { projectId: task.projectId, isDefault: true },
  });
  if (workflows.length > 1 || (task.workflowId && workflows.length !== 1)) unavailable();
  const definition: unknown = workflows[0]?.definition ?? defaultWorkflowDefinition();
  const parsed = definitionSchema.safeParse(definition);
  if (!parsed.success) unavailable();
  // `definition` stays as stored: receipts and digests bind the stored JSON.
  // Every decision (edges, initial state, reopen target) reads `def`: edges
  // into backlog are dropped, edges out of backlog are remapped to leave from
  // open only for a stored initial state of backlog (dropped otherwise), and
  // that initial state is mapped to open (see sanitizeStoredDefinition).
  const def = sanitizeStoredDefinition(parsed.data, { workflowId: workflows[0]?.id ?? null, projectId: task.projectId }) as typeof parsed.data;
  if (new Set(def.states.map(s => s.name)).size !== def.states.length ||
      !def.states.some(s => s.name === def.initialState) ||
      def.transitions.some(t => !def.states.some(s => s.name === t.from) || !def.states.some(s => s.name === t.to))) unavailable();
  return { definition, def, workflowId: workflows[0]?.id ?? null };
}

/** JSON values sorted by UTF-16 code units; arrays and Unicode scalars retain their exact value. */
export function canonicalGroundingJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) unavailable();
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    // Reject lone surrogates instead of silently converting to replacement bytes.
    for (let i = 0; i < value.length; i++) {
      const unit = value.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = value.charCodeAt(++i);
        if (!(next >= 0xdc00 && next <= 0xdfff)) unavailable();
      } else if (unit >= 0xdc00 && unit <= 0xdfff) unavailable();
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalGroundingJson).join(",")}]`;
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) unavailable();
  return `{${Object.keys(value).sort().map(key => `${canonicalGroundingJson(key)}:${canonicalGroundingJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

export interface GroundingHeadInput {
  actor: Actor;
  teamId: string;
  repo: string;
  prNumber: number;
  db?: Prisma.TransactionClient;
}
export type GroundingHeadProvider = (input: GroundingHeadInput) => Promise<string>;

/** Uncached, bounded read using the same delegation consent as existing GitHub-backed gates. */
export const fetchGroundingHead: GroundingHeadProvider = input => fetchHeadWithConsent(input, "allowAgentPrCreate");
export const fetchTaskMergeHead: GroundingHeadProvider = input => fetchHeadWithConsent(input, "allowAgentPrMerge");
/** The same read with a signed-in human's own GitHub connection and no consent. The input type admits no agent token. */
export async function fetchOwnTaskHead(input: GroundingHeadInput & { actor: HumanActor }): Promise<string> {
  try {
    const ownToken = await readOwnGithubToken(input.actor.userId);
    if (!ownToken) unavailable();
    return await fetchHead(input, ownToken);
  } catch { return unavailable(); }
}
async function fetchHeadWithConsent(input: GroundingHeadInput, consent: "allowAgentPrCreate" | "allowAgentPrMerge"): Promise<string> {
  const { actor, teamId, db } = input;
  try {
    const delegate = await findDelegationUser(teamId, consent, { preferUserId: actor.userId, ...(db ? { db } : {}) });
    if (!delegate) unavailable();
    return await fetchHead(input, delegate.githubAccessToken);
  } catch { return unavailable(); }
}
async function fetchHead({ repo, prNumber }: GroundingHeadInput, githubToken: string): Promise<string> {
  const response = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
    headers: { Authorization: `Bearer ${githubToken}`, Accept: "application/vnd.github+json", "Cache-Control": "no-cache" },
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || !response.body) unavailable();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > 262144) { await reader.cancel(); unavailable(); }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  const parsed = z.object({
    number: z.literal(prNumber), html_url: z.string(),
    base: z.object({ repo: z.object({ full_name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/) }) }),
    head: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) }),
  }).safeParse(body);
  if (!parsed.success) unavailable();
  const url = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/.exec(parsed.data.html_url);
  const canonical = canonicalGithubRepo(repo);
  if (!url || Number(url[2]) !== prNumber || canonicalGithubRepo(url[1]!) !== canonical || canonicalGithubRepo(parsed.data.base.repo.full_name) !== canonical) unavailable();
  return parsed.data.head.sha;
}

export async function projectGroundingContext(
  task: GroundingTask, binding: GroundingBinding, target: GroundingTarget, definition: unknown,
  actor: Actor, headProvider: GroundingHeadProvider, db?: Prisma.TransactionClient,
): Promise<{ bytes: Buffer; digest: string }> {
  if (binding.taskId !== task.id || binding.projectId !== task.projectId) mismatch();
  if (!binding.protected || binding.policyId !== GROUNDING_POLICY.id || binding.policyRevision !== GROUNDING_POLICY.revision || binding.policySha256 !== GROUNDING_POLICY.sha256) unavailable();
  const repo = task.deliverableRepo ?? task.project.githubRepo;
  let headSha: string | null = null;
  if (binding.subjectMode === "CODE_HEAD") {
    if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !Number.isSafeInteger(task.prNumber) || (task.prNumber ?? 0) <= 0 ||
        !githubPrUrlMatches(task.prUrl, repo, task.prNumber)) unavailable();
    try { headSha = await headProvider({ actor, teamId: task.project.teamId, repo, prNumber: task.prNumber!, ...(db ? { db } : {}) }); }
    catch { unavailable(); }
    if (!/^[0-9a-f]{40}$/.test(headSha)) unavailable();
  } else if (binding.subjectMode !== "TASK_SPEC") unavailable();
  const bytes = Buffer.from(canonicalGroundingJson({
    version: "task-context/v1", audience: binding.audience, projectId: task.projectId, taskId: task.id,
    title: task.title, description: task.description, templateData: task.templateData,
    protection: { protected: binding.protected, subjectMode: binding.subjectMode },
    policy: { id: binding.policyId, revision: binding.policyRevision, sha256: binding.policySha256 },
    project: { teamId: task.project.teamId, githubRepo: task.project.githubRepo, taskTemplate: task.project.taskTemplate, governanceMode: resolveGovernanceMode(task.project) },
    workflow: { id: target.workflowId, definition }, target,
    claims: { workUserId: task.claimedByUserId, workAgentId: task.claimedByAgentId, reviewUserId: task.reviewClaimedByUserId, reviewAgentId: task.reviewClaimedByAgentId },
    deliverable: { repo, prNumber: task.prNumber, prUrl: task.prUrl, branchName: task.branchName, headSha },
  }), "utf8");
  return { bytes, digest: createHash("sha256").update(bytes).digest("hex") };
}

/** Whether `task` sits in a work state of its own workflow outside review: there only the claim and scope path can admit a grounding attempt. */
export async function isInClaimPathState(db: Prisma.TransactionClient, task: GroundingTask): Promise<boolean> {
  const { def } = await groundingWorkflow(db, task);
  return isWorkState(def, task.status) && !isReviewState(def, task.status);
}
