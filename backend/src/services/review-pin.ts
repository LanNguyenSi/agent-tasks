/**
 * The review pin: which pull request, at which head commit, a review is for.
 *
 * Every write that takes the review lock, and every approval of a task without
 * a review lock, stores the task's PR number and the head commit GitHub reports
 * for it (`reviewedPrNumber`, `reviewedHeadSha`, `reviewPinnedAt`).
 * `performPrMerge` compares the number with the task and sends the head to
 * GitHub, which refuses the merge when the pull request has moved on. The merge
 * of a grounding-enrolled task compares both itself (`assertReviewedHead` in
 * grounding-completion.ts), with the same refusals.
 *
 * `autoMergeSha`, the recorded merge, belongs to the pull request of the record.
 * A new record therefore drops the one on the task, also when it has no number or
 * no head; a write that records a merge puts its merge commit after the record.
 *
 * `reviewPinnedAt` tells the cases apart that the two other columns cannot:
 *
 *   - null: nothing was recorded (a lock taken before the columns existed, or a
 *     merge without a preceding review); the merge is not bound.
 *   - set, no number: the task had no pull request when it was reviewed.
 *   - set, a number and no head: the head could not be read. Taking the lock
 *     does not fail for that; the merge does, except the repeat of a merge a
 *     finished task has on record.
 *
 * A signed-in human reads the head with their own GitHub connection. An agent
 * token reads it with its creator's connection and merge consent.
 *
 * The pin outlives the approval, because the merge often comes after it, so it
 * is not part of `clearAllClaims`. A review that ends without an approval
 * clears it (`clearReviewPin`), and so does the reopening of a finished task
 * (`clearPinOnReopen`), which also drops the recorded merge (`autoMergeSha`).
 */
import type { Actor } from "../types/auth.js";
import { isTerminalState, type WorkflowDefinitionShape } from "./default-workflow.js";
import { effectiveDeliverableRepo, isForeignDeliverable } from "./gates/pr-repo-matches-project.js";
import { fetchPullRequest } from "./github-checks.js";
import { fetchOwnTaskHead, fetchTaskMergeHead } from "./grounding-context.js";
import { parseOwnerRepo } from "./transition-rules.js";
import { prisma } from "../lib/prisma.js";

export interface ReviewPin {
  reviewedPrNumber: number | null;
  reviewedHeadSha: string | null;
  reviewPinnedAt: Date | null;
}

/** What a write that records a review stores. */
export type ReviewRecord = ReviewPin & { autoMergeSha: string | null };

/** Written together with a review claim that ends without an approval. */
export const clearReviewPin = { reviewedPrNumber: null, reviewedHeadSha: null, reviewPinnedAt: null } as const;

/** Written when a finished task is reopened: it has no reviewed head and no recorded merge any more. */
export const clearOnReopen = { ...clearReviewPin, autoMergeSha: null } as const;

/**
 * Written together with a status change: a task that is finished (in a terminal
 * state of its workflow, or abandoned) and is reopened gets `clearOnReopen`.
 * Every other change writes nothing here.
 */
export function clearPinOnReopen(definition: WorkflowDefinitionShape, from: string, to: string) {
  const finished = (status: string) => status === "abandoned" || isTerminalState(definition, status);
  return finished(from) && !finished(to) ? clearOnReopen : {};
}

export interface PinnableTask {
  id: string;
  prNumber: number | null;
  deliverableRepo?: string | null;
  project: { teamId: string; githubRepo: string | null };
}

/**
 * Reads the head of the task's pull request with the acting user's own GitHub
 * connection (an agent token needs its creator's merge consent too) and returns
 * the record to store: the pin, and the recorded merge of its pull request.
 * Never throws: a head that cannot be read is stored as missing. Call it before
 * the transaction that writes the record, and make that write conditional on
 * `prNumber` still being the one read here.
 */
export async function readReviewPin(task: PinnableTask, actor: Actor): Promise<ReviewRecord> {
  return {
    reviewedPrNumber: task.prNumber,
    reviewedHeadSha: await readHead(task, actor),
    reviewPinnedAt: new Date(),
    autoMergeSha: null,
  };
}

async function readHead(task: PinnableTask, actor: Actor): Promise<string | null> {
  if (task.prNumber == null) return null;
  // The number of a foreign deliverable names a pull request of another
  // repository, and the merge paths refuse it whatever head is recorded. An
  // enrolled task still records the head the reviewer saw, read there.
  if (isForeignDeliverable(task, task.project) && !(await isGroundingEnrolled(task.id))) return null;
  const parsed = parseOwnerRepo(effectiveDeliverableRepo(task, task.project));
  if (!parsed) return null;
  // The merge consent says what agent tokens may do with a connection, so a
  // signed-in human does not need it to have their own review recorded.
  const pull = { teamId: task.project.teamId, repo: `${parsed.owner}/${parsed.repo}`, prNumber: task.prNumber };
  const read = actor.type === "human" ? fetchOwnTaskHead({ ...pull, actor }) : fetchTaskMergeHead({ ...pull, actor });
  return read.catch(() => null);
}

/** False when it cannot be told: the head is then stored as missing, which refuses the merge. */
async function isGroundingEnrolled(taskId: string): Promise<boolean> {
  try { return (await prisma.groundingCohort.findUnique({ where: { taskId }, select: { taskId: true } })) !== null; }
  catch { return false; }
}

/**
 * The merge commit GitHub names for the task's pull request, read with `token`,
 * or null when there is none to name: the pull request is not merged, it cannot
 * be read, or it is a foreign deliverable. Never throws.
 */
export async function readMergeCommit(task: PinnableTask, token: string | null): Promise<string | null> {
  const parsed = parseOwnerRepo(task.project.githubRepo);
  if (!token || !parsed || task.prNumber == null || isForeignDeliverable(task, task.project)) return null;
  const pull = await fetchPullRequest(parsed.owner, parsed.repo, task.prNumber, token, { afterMerge: true }).catch(() => null);
  return pull?.merged ? (pull.merge_commit_sha ?? null) : null;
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
): Promise<ReviewRecord | null> {
  if (task.reviewClaimedByUserId || task.reviewClaimedByAgentId) return null;
  return readReviewPin(task, actor);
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

/**
 * Refuses when the reviewed head was not recorded, so it cannot be sent with the
 * merge. A finished task with a recorded merge passes: the recorded merge is of
 * the reviewed pull request, so GitHub answers the repeated call with the merge
 * commit.
 */
export function checkReviewedHeadKnown(
  task: Partial<ReviewPin> & { finished?: boolean; autoMergeSha?: string | null },
): ReviewPinRefusal | null {
  if (!task.reviewPinnedAt || task.reviewedPrNumber == null || task.reviewedHeadSha) return null;
  if (task.finished && task.autoMergeSha) return null;
  return {
    ok: false,
    error: "reviewed_head_unknown",
    message: `The head commit of pull request #${task.reviewedPrNumber} could not be read from GitHub for this review, so the merge cannot be bound to it. Nothing was merged. Reading it takes the current name of the project's repository and a GitHub connection: a signed-in human who takes the review lock or approves connects their own GitHub account; for an agent token, the user who created it has a connected GitHub account and 'Allow agents to merge PRs' enabled. ${WAY_OUT}`,
    status: 409,
  };
}

/** The answer when the merge was refused because the head is not the reviewed one. */
export function reviewedHeadChanged(prNumber: number): ReviewPinRefusal {
  return {
    ok: false,
    error: "reviewed_head_changed",
    message: `The head of pull request #${prNumber} changed after the review started (a push, or "Update branch" on GitHub). Nothing was merged. ${WAY_OUT}`,
    status: 409,
  };
}
