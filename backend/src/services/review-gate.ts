/**
 * Distinct-reviewer gate.
 *
 * Pure function so both the `/transition` handler and the PATCH `/tasks/:id`
 * human path can call the same rule — previously the logic lived inline in
 * `/transition` and the PATCH human path silently bypassed it, so a human
 * clicking Mark Done in the UI could self-approve their own task even when
 * the project required a distinct reviewer. The test suite imports this
 * module directly, so drift between the handler and the test helper is
 * structurally impossible.
 *
 * Treats humans and agents identically: the reasoning is that governance
 * should not hinge on which credential type someone authenticated with.
 * A misbehaving agent prompt and a careless admin both need the same
 * structural backstop. The admin escape hatch lives one level up
 * (`force: true` + admin check in the route handler), not in this gate.
 */
import type { Actor } from "../types/auth.js";
import {
  GovernanceMode,
  resolveGovernanceMode,
  type GovernanceFlagsLike,
} from "../lib/governance-mode.js";

export type DistinctReviewerRejection =
  | "self_review"
  | "no_work_actor"
  | "no_review_lock"
  | "review_lock_held_by_claimant";

/** The columns that say who worked on a task: the recorded list and the live work claim. */
export interface WorkActorsTask {
  workActors: readonly string[];
  claimedByUserId: string | null;
  claimedByAgentId: string | null;
}

export interface GateTask extends WorkActorsTask {
  reviewClaimedByUserId: string | null;
  reviewClaimedByAgentId: string | null;
}

// Accepts either the new governanceMode column, the legacy flags, or both.
// resolveGovernanceMode picks whichever is available.
export type GateProject = GovernanceFlagsLike;

/** A refused result always carries its reason, so a refusal text cannot lose it. */
export type GateResult =
  | { allowed: true; reason?: never }
  | { allowed: false; reason: DistinctReviewerRejection };

// ── Work actors ────────────────────────────────────────────────────────────
//
// `Task.workActors` lists everyone who worked on the task: whoever took the
// work claim, set the PR fields, or moved the task out of the initial state or
// a work state. The list is append-only and outlives the claim, so releasing or
// clearing a claim does not make a worker eligible to review or merge. A
// reviewer who requests changes and an admin who forces a move are not workers.

/** An actor as it is written in `Task.workActors`. */
export function workActorEntry(actor: Actor): string {
  return actor.type === "human" ? `user:${actor.userId}` : `agent:${actor.tokenId}`;
}

/** Everyone who worked on the task: the recorded actors and the live work claimant. */
function workActorsOf(task: WorkActorsTask): Set<string> {
  const actors = new Set(task.workActors);
  if (task.claimedByUserId !== null) actors.add(`user:${task.claimedByUserId}`);
  if (task.claimedByAgentId !== null) actors.add(`agent:${task.claimedByAgentId}`);
  return actors;
}

/**
 * Whether the actor is shown to be someone who did not work on the task: at
 * least one worker is known and the actor is none of them. With nobody known,
 * nothing shows that the actor did not do the work. It judges the row as it was
 * read: the worker a pending write records does not show in it.
 */
export function isShownDistinctFromWorkers(task: WorkActorsTask, actor: Actor): boolean {
  const workers = workActorsOf(task);
  return workers.size > 0 && !workers.has(workActorEntry(actor));
}

/**
 * The part of a task write that records workers. Spread it into the `data` of
 * the write that does the work, so both land together. `task` is the row the
 * handler read: an actor already on its list is not added again, and with
 * nobody to add the write leaves the list alone. No write removes an entry, so
 * what was read as recorded stays recorded. Two concurrent writes can still add
 * the same actor twice, which changes nothing: the gates compare by membership.
 * The work side of /finish and /advance adds no entry: only the holder of the
 * work claim can call them, and taking the claim recorded the holder.
 */
export function recordWorkActors(
  task: Pick<WorkActorsTask, "workActors">,
  ...actors: Actor[]
): { workActors?: { push: string[] } } {
  const recorded = new Set(task.workActors);
  const missing = actors.map(workActorEntry).filter((entry) => !recorded.has(entry));
  return missing.length > 0 ? { workActors: { push: missing } } : {};
}

/**
 * Identity half of the distinct-reviewer rule: rejects everyone who worked on
 * the task from acting as its reviewer at ANY phase (claim or approval) with
 * reason `self_review`, and rejects every actor with reason `no_work_actor`
 * when nobody is known to have worked on it, because then nothing shows that
 * the actor did not. Returns `allowed: true` when the project has the feature
 * off. Callers handle the `force: true` escape hatch — this function is
 * flag-only.
 *
 * `soloMode` (AUTONOMOUS) is always allowed — by definition there is no
 * second actor to protect against, so a self-review block has no
 * counterparty to defend. This matches `checkSelfMergeGate` below.
 *
 * The approval-time invariants ("a review lock must exist" /
 * "the review lock must not be held by the claimant") live in
 * `checkReviewApprovalGate` below. Calling the claim-time routes with the
 * old wider gate produced false rejections (see agent-tasks task
 * `f3e35ba8`): at claim time, by definition no review lock has been set
 * yet — the whole point of the call is to set one.
 */
export function checkDistinctReviewerGate(
  task: GateTask,
  actor: Actor,
  project: GateProject,
): GateResult {
  const mode = resolveGovernanceMode(project);
  if (mode !== GovernanceMode.REQUIRES_DISTINCT_REVIEWER) {
    // AUTONOMOUS and AWAITS_CONFIRMATION both permit self-review. When the
    // middle tier sends its notice is decided in self-merge-notice.ts, not
    // here.
    return { allowed: true };
  }

  const workers = workActorsOf(task);
  if (workers.size === 0) return { allowed: false, reason: "no_work_actor" };
  if (workers.has(workActorEntry(actor))) return { allowed: false, reason: "self_review" };

  return { allowed: true };
}

/**
 * Approval-time gate composing the identity check above with two
 * structural invariants that only make sense when a task ends. Every write
 * into a terminal state that an admin does not force is an approval, whatever
 * state it starts from:
 *
 *   - A review lock MUST already exist. Approvals without a prior
 *     `/review/claim` are blocked so the audit trail always records who
 *     took the review role.
 *   - The review lock MUST NOT be held by someone who worked on the task.
 *     Belt-and-suspenders against schema-level edits or admin UI paths
 *     that could leave the lock pointing at one of the workers, and against
 *     a reviewer who sets the PR fields while holding the lock.
 *
 * Use this at every site that decides whether to move a task into a
 * terminal state (or to call `performPrMerge` on a `review` task).
 * For claim-time sites (POST `/tasks/:id/start` review-branch, POST
 * `/tasks/:id/review/claim`), call `checkDistinctReviewerGate` directly
 * — the lock-related checks below would always reject at claim time.
 */
export function checkReviewApprovalGate(
  task: GateTask,
  actor: Actor,
  project: GateProject,
): GateResult {
  const identity = checkDistinctReviewerGate(task, actor, project);
  if (!identity.allowed) return identity;

  // No-op when DR is off — the identity check above already short-circuits
  // for AUTONOMOUS / AWAITS_CONFIRMATION. Re-resolving here keeps the
  // function self-contained when the identity check is replaced or
  // tightened later.
  const mode = resolveGovernanceMode(project);
  if (mode !== GovernanceMode.REQUIRES_DISTINCT_REVIEWER) {
    return { allowed: true };
  }

  const reviewerIsSet =
    task.reviewClaimedByUserId !== null || task.reviewClaimedByAgentId !== null;
  if (!reviewerIsSet) {
    return { allowed: false, reason: "no_review_lock" };
  }

  const workers = workActorsOf(task);
  const reviewerIsWorker =
    (task.reviewClaimedByUserId !== null && workers.has(`user:${task.reviewClaimedByUserId}`)) ||
    (task.reviewClaimedByAgentId !== null && workers.has(`agent:${task.reviewClaimedByAgentId}`));
  if (reviewerIsWorker) {
    return { allowed: false, reason: "review_lock_held_by_claimant" };
  }

  return { allowed: true };
}

const NO_WORK_ACTOR_MESSAGE =
  "This project requires a distinct reviewer, and nobody is recorded as having worked on this task, so nobody can be shown to be distinct from its author. Ways out: a project admin forces the move (POST /tasks/:id/transition with force: true and a forceReason), or a human moves the task back to the workflow's initial state and it is started again (POST /tasks/:id/start).";

/** The texts both message functions share: each reason but a real self-review. */
const SHARED_REJECTION_MESSAGES: Record<Exclude<DistinctReviewerRejection, "self_review">, string> = {
  no_work_actor: NO_WORK_ACTOR_MESSAGE,
  no_review_lock:
    "This project requires a distinct reviewer, and nobody holds the review lock on this task. Take it with POST /tasks/:id/review/claim from an account or agent that did not work on the task, then send the request again.",
  review_lock_held_by_claimant:
    "This project requires a distinct reviewer, and the review lock on this task is held by someone who worked on it. The holder releases it (POST /tasks/:id/review/release), then an account or agent that did not work on the task takes it (POST /tasks/:id/review/claim).",
};

/** Message of a refused approval of a task in a review state. */
export function distinctReviewerRejectionMessage(reason: DistinctReviewerRejection): string {
  if (reason !== "self_review") return SHARED_REJECTION_MESSAGES[reason];
  return "This project requires a distinct reviewer. The task's claimant and everyone else who worked on it cannot approve that work. Use POST /tasks/:id/review/claim from a different account or agent, then POST /tasks/:id/review to approve.";
}

/** Message of a refused move into a terminal state from a state that is not a review state. */
export function terminalWithoutReviewMessage(): string {
  return "This project requires a distinct reviewer, so a task ends only through a review: move it to a review state and have a different account or agent claim the review and approve it. Without a review state in the workflow, a project admin can force the move (POST /tasks/:id/transition with force: true and a forceReason) or add a review state to the workflow.";
}

/** Message of a refused review claim, and of a refused decision on the review routes. */
export function reviewClaimRejectionMessage(reason: DistinctReviewerRejection): string {
  return reason === "self_review" ? "Cannot review your own task" : SHARED_REJECTION_MESSAGES[reason];
}

// ── Self-merge gate ────────────────────────────────────────────────────────
//
// Prevents everyone who worked on the task from being the one who
// merges the PR, when the project opts into `requireDistinctReviewer`. This
// is a narrower check than `checkDistinctReviewerGate` above: that one fires
// on the review→done transition (which may involve zero GitHub interaction),
// while this one fires specifically on PR-merge paths — either the dedicated
// `POST /api/tasks/:id/merge` verb or the `autoMerge: true` branch of
// `task_finish`.
//
// Why separate: an approver may well be the work-claimant in projects that
// allow self-approval (requireDistinctReviewer=false), but self-merge can
// still be a policy violation if an org wants one auditor-of-record on the
// GitHub side. For now we tie both to the same project flag — separate
// function mainly exists so we can evolve the policy independently without
// churning existing review-gate call sites.
//
// A task without any known worker (it ended before the list existed, or an
// admin forced it to the end) only lets a recorded merge be replayed: nothing
// shows that the caller did not do the work.

export type SelfMergeRejection = "self_merge_blocked" | "no_work_actor";

export type SelfMergeGateProject = GovernanceFlagsLike;

export interface SelfMergeGateTask extends WorkActorsTask {
  autoMergeSha: string | null;
}

export type SelfMergeGateResult =
  | { allowed: true; reason?: never }
  | { allowed: false; reason: SelfMergeRejection };

export function checkSelfMergeGate(
  task: SelfMergeGateTask,
  actor: Actor,
  project: SelfMergeGateProject,
): SelfMergeGateResult {
  const mode = resolveGovernanceMode(project);

  // Only REQUIRES_DISTINCT_REVIEWER enforces the block. AUTONOMOUS has no
  // counterparty and AWAITS_CONFIRMATION is deliberately permissive (the
  // async notice carries the governance signal instead of a hard block).
  if (mode !== GovernanceMode.REQUIRES_DISTINCT_REVIEWER) {
    return { allowed: true };
  }

  const workers = workActorsOf(task);
  if (workers.has(workActorEntry(actor))) {
    return { allowed: false, reason: "self_merge_blocked" };
  }
  if (workers.size === 0 && !task.autoMergeSha) {
    return { allowed: false, reason: "no_work_actor" };
  }
  return { allowed: true };
}

export function selfMergeRejectionMessage(reason: SelfMergeRejection): string {
  if (reason === "no_work_actor") {
    return "Nobody is recorded as having worked on this task and no merge is recorded for it, so nobody can be shown to be distinct from its author while governanceMode=REQUIRES_DISTINCT_REVIEWER. Ways out: merge the pull request on GitHub, or, while the task is in review, a human moves it back to the workflow's initial state and it is started again (POST /tasks/:id/start).";
  }
  return "An agent (or user) that claimed or worked on this task cannot merge its own PR while governanceMode=REQUIRES_DISTINCT_REVIEWER (legacy: requireDistinctReviewer=true). Hand the review claim to a different account or agent and call POST /tasks/:id/merge from there. Projects with governanceMode=AUTONOMOUS (legacy: soloMode=true) or AWAITS_CONFIRMATION are exempt by design.";
}
