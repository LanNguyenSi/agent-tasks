/**
 * The review pin: which pull request, at which head commit, a review is for.
 *
 * Every write that takes the review lock, and every approval of a task without
 * a review lock, stores the task's PR number and the head commit GitHub reports
 * for it (`reviewedPrNumber`, `reviewedHeadSha`, `reviewPinnedAt`).
 * `performPrMerge` compares the number with the task and sends the head to
 * GitHub, which refuses the merge when the pull request has moved on.
 *
 * `reviewPinnedAt` tells the cases apart that the two other columns cannot:
 *
 *   - null: nothing was recorded (a lock taken before the columns existed, a
 *     merge without a preceding review, or an approval that merged in the same
 *     request and could not read the head afterwards); the merge is not bound.
 *   - set, no number: the task had no pull request when it was reviewed.
 *   - set, a number and no head: the head could not be read. Taking the lock
 *     does not fail for that; the merge does.
 *
 * A signed-in human reads the head with their own GitHub connection. An agent
 * token reads it with its creator's connection and merge consent.
 *
 * The pin outlives the approval, because the merge often comes after it, so it
 * is not part of `clearAllClaims`. A review that ends without an approval
 * clears it (`clearReviewPin`), and so does the reopening of a finished task
 * (`clearPinOnReopen`).
 */
import type { Actor } from "../types/auth.js";
import { isTerminalState, type WorkflowDefinitionShape } from "./default-workflow.js";
import { isForeignDeliverable } from "./gates/pr-repo-matches-project.js";
import { fetchOwnTaskHead, fetchTaskMergeHead } from "./grounding-context.js";
import { parseOwnerRepo } from "./transition-rules.js";

export interface ReviewPin {
  reviewedPrNumber: number | null;
  reviewedHeadSha: string | null;
  reviewPinnedAt: Date | null;
}

/** Written together with a review claim that ends without an approval. */
export const clearReviewPin = { reviewedPrNumber: null, reviewedHeadSha: null, reviewPinnedAt: null } as const;

/**
 * Written together with a status change: a task that is finished (in a terminal
 * state of its workflow, or abandoned) and is reopened has no reviewed head any
 * more. Every other change writes nothing here.
 */
export function clearPinOnReopen(definition: WorkflowDefinitionShape, from: string, to: string) {
  const finished = (status: string) => status === "abandoned" || isTerminalState(definition, status);
  return finished(from) && !finished(to) ? clearReviewPin : {};
}

export interface PinnableTask {
  prNumber: number | null;
  deliverableRepo?: string | null;
  project: { teamId: string; githubRepo: string | null };
}

/**
 * Reads the head of the task's pull request with the acting user's own GitHub
 * connection (an agent token needs its creator's merge consent too) and returns
 * the pin to store. Never throws: a head that cannot be
 * read is stored as missing. Call it before the transaction that writes the
 * pin, and make that write conditional on `prNumber` still being the one read
 * here.
 */
export async function readReviewPin(task: PinnableTask, actor: Actor): Promise<ReviewPin> {
  return {
    reviewedPrNumber: task.prNumber,
    reviewedHeadSha: await readHead(task, actor),
    reviewPinnedAt: new Date(),
  };
}

async function readHead(task: PinnableTask, actor: Actor): Promise<string | null> {
  // The number of a foreign deliverable names a pull request of another
  // repository; `performPrMerge` refuses to merge it in any case.
  if (task.prNumber == null || isForeignDeliverable(task, task.project)) return null;
  const parsed = parseOwnerRepo(task.project.githubRepo);
  if (!parsed) return null;
  // The merge consent says what agent tokens may do with a connection, so a
  // signed-in human does not need it to have their own review recorded.
  const pull = { teamId: task.project.teamId, repo: `${parsed.owner}/${parsed.repo}`, prNumber: task.prNumber };
  const read = actor.type === "human" ? fetchOwnTaskHead({ ...pull, actor }) : fetchTaskMergeHead({ ...pull, actor });
  return read.catch(() => null);
}

/**
 * The pin an approval stores, or null when a review lock is held: then the pin
 * written with the lock says what was reviewed, and the approval keeps it.
 * Without a lock a pin left on the task belongs to an earlier review and is
 * replaced.
 */
export async function readApprovalPin(
  task: PinnableTask & { reviewClaimedByUserId: string | null; reviewClaimedByAgentId: string | null },
  actor: Actor,
): Promise<ReviewPin | null> {
  if (task.reviewClaimedByUserId || task.reviewClaimedByAgentId) return null;
  return readReviewPin(task, actor);
}

/**
 * The pin of an approval whose pull request is merged already, by the same
 * request or by the one it completes. A head that cannot be read any more is
 * recorded as nothing: the merge is done, and a pin without a head would only
 * refuse its repeat.
 */
export async function readMergedPin(...args: Parameters<typeof readApprovalPin>): Promise<ReviewPin | null> {
  const pin = await readApprovalPin(...args);
  return pin?.reviewedHeadSha === null ? clearReviewPin : pin;
}

export interface ReviewPinRefusal {
  ok: false;
  error: "reviewed_pr_changed" | "reviewed_head_unknown" | "reviewed_head_changed";
  message: string;
  status: 409;
}

const WAY_OUT =
  "The reviewer has to take the review lock (POST /tasks/:id/review/claim), which records the current pull request and its head; if a review lock is held, it has to be released first (POST /tasks/:id/review/release). A finished task has no review lock to take: merge its pull request on GitHub.";

/** Refuses when the task no longer names the pull request that was reviewed. */
export function checkReviewedPr(task: { prNumber: number | null } & Partial<ReviewPin>): ReviewPinRefusal | null {
  if (!task.reviewPinnedAt) return null;
  const reviewed = task.reviewedPrNumber ?? null;
  if (reviewed === task.prNumber) return null;
  const name = (prNumber: number | null) => (prNumber === null ? "no pull request" : `pull request #${prNumber}`);
  return {
    ok: false,
    error: "reviewed_pr_changed",
    message: `The review of this task is for ${name(reviewed)}, but the task now has ${name(task.prNumber)}. Nothing was merged. ${WAY_OUT}`,
    status: 409,
  };
}

/** Refuses when the reviewed head was not recorded, so it cannot be sent with the merge. */
export function checkReviewedHeadKnown(task: Partial<ReviewPin>): ReviewPinRefusal | null {
  if (!task.reviewPinnedAt || task.reviewedPrNumber == null || task.reviewedHeadSha) return null;
  return {
    ok: false,
    error: "reviewed_head_unknown",
    message: `The head commit of pull request #${task.reviewedPrNumber} could not be read from GitHub for this review, so the merge cannot be bound to it. Nothing was merged. Reading it takes the current name of the project's repository and a GitHub connection: a signed-in human who takes the review lock or approves connects their own GitHub account; for an agent token, the user who created it has a connected GitHub account and 'Allow agents to merge PRs' enabled. ${WAY_OUT}`,
    status: 409,
  };
}

/** The answer when GitHub refused the merge because the head is not the reviewed one. */
export function reviewedHeadChanged(prNumber: number): ReviewPinRefusal {
  return {
    ok: false,
    error: "reviewed_head_changed",
    message: `The head of pull request #${prNumber} changed after the review started (a push, or "Update branch" on GitHub). Nothing was merged. ${WAY_OUT}`,
    status: 409,
  };
}
