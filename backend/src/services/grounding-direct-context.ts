import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { Actor } from "../types/auth.js";
import { AGENT_REVIEW_LOCK_REFUSAL, GroundingAccessError, groundingAuthority, groundingWorkflow, mismatch, type GroundingAuthority, type GroundingTask } from "./grounding-context.js";
import { isInitialState, isReviewState, isTerminalState, isWorkState, approveTarget, requestChangesTarget, type WorkflowDefinitionShape } from "./default-workflow.js";
import { checkReviewApprovalGate, distinctReviewerRejectionMessage, terminalWithoutReviewMessage } from "./review-gate.js";
import { GroundingAdvanceRefused } from "./task-advance.js";
import { GovernanceMode, resolveGovernanceMode } from "../lib/governance-mode.js";
import { DEMOTE_STATE_CONFLICT_MESSAGE } from "./task-demote.js";

/** A demote refused because the task is claimed or its status changed under the lock: a bad_state 409 that carries the same message as the REST demote. */
export class GroundingDemoteRefused extends GroundingAccessError {
  constructor() { super("bad_state", 409); this.message = DEMOTE_STATE_CONFLICT_MESSAGE; }
}

/** A direct review by an agent without the review lock: a 403 whose text names the next step. */
export class GroundingReviewLockRequired extends GroundingAccessError {
  constructor() { super("forbidden", 403, AGENT_REVIEW_LOCK_REFUSAL); }
}

/** A refusal of an agent's move, with the status and body the task router answers for the same request. */
class GroundingClaimRefused extends GroundingAdvanceRefused {
  constructor(status: 403 | 409, error: string, message: string) { super({ status, body: { error, message } }); }
}
const claimRefused = (message: string) => new GroundingClaimRefused(403, "forbidden", message);

// The texts of `finishClaimRefusal` and `reviewExitRefusal` in routes/tasks.ts.
const NO_CLAIM_ON_MOVE = "You do not hold a claim on this task. Call task_start to claim it before task_finish, even if you just finished an unrelated task in the same session.";
const REVIEW_EXIT_NEEDS_DISTINCT_REVIEWER = "This task is in review state and the project requires a distinct reviewer. A separate agent or user must claim the review (task_start) and approve it.";
const REVIEW_EXIT_REVIEWER_CONFLICT = "A reviewer already holds the review claim for this task. Wait for them to finish or release their claim, then retry.";

/**
 * The claim rules of the task router for an agent that moves a task out of a
 * state outside the initial one: a work state asks for the work claim, a review
 * state for the work claim or the review lock. A work claimant without the
 * review lock does not move its own task out of review under a required
 * distinct reviewer, nor past another reviewer's lock; an approval under a
 * required distinct reviewer is left to the approval gate.
 */
function requireAgentClaim(def: WorkflowDefinitionShape, task: GroundingTask, actor: Actor & { type: "agent" }, to: string) {
  const holdsWork = task.claimedByAgentId === actor.tokenId;
  const holdsReview = task.reviewClaimedByAgentId === actor.tokenId;
  const fromReview = isReviewState(def, task.status);
  if (!holdsWork && !(holdsReview && fromReview)) throw claimRefused(NO_CLAIM_ON_MOVE);
  if (!fromReview || !holdsWork || holdsReview) return;
  if (resolveGovernanceMode(task.project) === GovernanceMode.REQUIRES_DISTINCT_REVIEWER) {
    if (isTerminalState(def, to)) return;
    throw claimRefused(REVIEW_EXIT_NEEDS_DISTINCT_REVIEWER);
  }
  if (task.reviewClaimedByUserId || task.reviewClaimedByAgentId) throw new GroundingClaimRefused(409, "reviewer_conflict", REVIEW_EXIT_REVIEWER_CONFLICT);
}

/**
 * Whether an agent's /transition is a work start, which the task router's own
 * start path serves (claim scope, single active claim, backlog, blockers,
 * confidence, gates, the claim itself): an edge from the initial state into a
 * work state, and a move out of backlog towards one, which that path refuses.
 * A move from the initial state straight into a terminal one is a completion
 * and stays on the direct route, which asks for a receipt.
 */
export function isWorkStart(def: WorkflowDefinitionShape, from: string, to: string) {
  if (!def.states.some(state => state.name === to) || isInitialState(def, to) || isTerminalState(def, to)) return false;
  return from === "backlog" || (isInitialState(def, from) && def.transitions.some(t => t.from === from && t.to === to));
}

/** What the direct route passes on with a work start it hands to the task router. */
export interface WorkStartHandOff {
  /** Stores the answer under the request's Idempotency-Key, in the transaction of the claim write; absent without a key. */
  record?: (db: Prisma.TransactionClient, answer: object) => Promise<void>;
}
const handOffs = new WeakMap<Request, WorkStartHandOff>();
export function handOffWorkStart(request: Request, handOff: WorkStartHandOff) { handOffs.set(request, handOff); }
export function handedOffWorkStart(request: Request) { return handOffs.get(request); }

export const directDescriptorSchema = z.object({
  version: z.literal(1), endpoint: z.enum(["transition", "patch", "review"]),
  target: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
}).strict();
export type GroundingDirectDescriptor = z.infer<typeof directDescriptorSchema>;
export function readDirectDescriptor(value: unknown): GroundingDirectDescriptor | null {
  if (value === null) return null;
  const parsed = directDescriptorSchema.safeParse(value);
  if (!parsed.success) mismatch();
  return parsed.data;
}
export async function requireDirectActor(db: Prisma.TransactionClient, task: GroundingTask, actor: Actor, endpoint: GroundingDirectDescriptor["endpoint"], authority: GroundingAuthority = groundingAuthority) {
  if ((endpoint === "patch" && actor.type !== "human") ||
      (actor.type === "agent" && !actor.scopes.includes("tasks:transition")) ||
      !await authority.canWrite(actor, task.projectId, db)) throw new GroundingAccessError("forbidden", 403);
}

/** Installed endpoint policy, independent of v2 claim ownership. Never selected by receipt input. */
export async function resolveDirectGroundingTarget(db: Prisma.TransactionClient, task: GroundingTask, actor: Actor, descriptor: GroundingDirectDescriptor, authority: GroundingAuthority = groundingAuthority, force = false) {
  const direct = readDirectDescriptor(descriptor)!;
  await requireDirectActor(db, task, actor, direct.endpoint, authority);
  const agentMove = actor.type === "agent" && direct.endpoint === "transition" ? actor : null;
  if (force && agentMove) throw claimRefused("Only team admins and project admins can force a transition");
  if (force && (direct.endpoint !== "transition" || actor.type !== "human" || !await authority.hasRole(actor, task.projectId, "ADMIN", db))) throw new GroundingAccessError("forbidden", 403);
  // An agent decides a review only while it holds the task's review lock, in every governance mode; a work claim does not count.
  if (direct.endpoint === "review" && actor.type === "agent" && task.reviewClaimedByAgentId !== actor.tokenId) throw new GroundingReviewLockRequired();
  const { definition, def, workflowId } = await groundingWorkflow(db, task);
  const to = direct.target;
  const fromReview = isReviewState(def, task.status);
  // Claim rules of an agent's /transition. A work start never gets here (isWorkStart).
  const holdsWork = agentMove !== null && task.claimedByAgentId === agentMove.tokenId;
  // A return to the initial state gives up the work claim, as task_abandon does.
  const releasesWork = holdsWork && !isInitialState(def, task.status) && isInitialState(def, to);
  if (releasesWork && !agentMove!.scopes.includes("tasks:claim")) throw claimRefused("Missing scope: tasks:claim");
  // Only states of the workflow: backlog and abandoned sit outside every one and have no edge.
  if (agentMove && def.states.some(state => state.name === task.status) && isWorkState(def, task.status)) requireAgentClaim(def, task, agentMove, to);
  const discard = direct.endpoint === "patch" && task.status === "backlog" && to === "abandoned";
  const promote = direct.endpoint === "patch" && task.status === "backlog" && to === "open";
  const reopen = direct.endpoint === "patch" && task.status === "abandoned" && to === def.initialState;
  // Mirrors the REST demote: only the literal "open" may move to backlog, and never while any claim is held.
  const demoteTarget = direct.endpoint === "patch" && to === "backlog";
  const demote = demoteTarget && task.status === "open";
  if (demote && (task.claimedByUserId || task.claimedByAgentId || task.reviewClaimedByUserId || task.reviewClaimedByAgentId)) throw new GroundingDemoteRefused();
  // The route already answered 400 for a non-open source and no-ops a backlog one; a non-open locked row here means a task_start or a concurrent demote won the race.
  if (demoteTarget && !demote) throw new GroundingDemoteRefused();
  if (reopen && !await authority.hasRole(actor, task.projectId, "ADMIN", db)) throw new GroundingAccessError("forbidden", 403);
  const edge = def.transitions.find(t => t.from === task.status && t.to === to);
  if (!edge && !discard && !promote && !reopen && !demote) throw new GroundingAccessError("bad_state", 409);
  // What is left to decide here out of the initial state is a completion (or a
  // move by the claim holder): without the work claim the agent starts first.
  if (agentMove && isInitialState(def, task.status) && !holdsWork) throw claimRefused(NO_CLAIM_ON_MOVE);
  if (edge?.requiredRole && !await authority.hasRole(actor, task.projectId, edge.requiredRole, db)) throw new GroundingAccessError("forbidden", 403);
  const terminal = isTerminalState(def, to);
  // A discard is a disposition even when a custom workflow includes abandoned as terminal.
  const success = !discard && !promote && !reopen && !demote && to !== "abandoned" && (terminal || isReviewState(def, to));
  if (direct.endpoint === "review") {
    if (!fromReview || ![approveTarget(def, task.status), requestChangesTarget(def, task.status)].includes(to)) throw new GroundingAccessError("bad_state", 409);
    const holdsReview = actor.type === "agent" ? task.reviewClaimedByAgentId === actor.tokenId : task.reviewClaimedByUserId === actor.userId;
    if ((task.reviewClaimedByAgentId || task.reviewClaimedByUserId) && !holdsReview) throw new GroundingAccessError("bad_state", 409);
    if (!checkReviewApprovalGate(task, actor, task.project).allowed) throw new GroundingAccessError("forbidden", 403);
  } else if (terminal && !discard && !force) {
    const gate = checkReviewApprovalGate(task, actor, task.project);
    if (!gate.allowed) throw agentMove ? claimRefused(fromReview ? distinctReviewerRejectionMessage(gate.reason) : terminalWithoutReviewMessage()) : new GroundingAccessError("forbidden", 403);
  }
  const action = success ? fromReview ? "approve" as const : "finish" as const : "transition" as const;
  return { target: { workflowId, from: task.status, to, action: action === "transition" ? "approve" as const : action }, definition, def, action, success, terminal, releasesWork, special: discard ? "task.backlog_discarded" as const : promote ? "task.backlog_promoted" as const : reopen ? "task.unabandoned" as const : demote ? "task.backlog_demoted" as const : null };
}
