/**
 * The rules for a write of a task's PR fields (branch, PR link, PR number,
 * result). A refusal is a status and a body, not a response, so any route can
 * use them.
 */
import type { Actor } from "../types/auth.js";
import { GroundingAdvanceRefused } from "./task-advance.js";
import { isInitialState, isReviewState, isTerminalState, resolveEffectiveDefinition } from "./default-workflow.js";
import {
  checkPrRepoMatchesProject,
  effectiveDeliverableRepo,
  prRepoMatchesProjectRejectionMessage,
} from "./gates/pr-repo-matches-project.js";
import { canonicalPrUrl, readPrUrl, samePullRequest, UNREADABLE_PR_URL_MESSAGE } from "./gates/pr-url.js";

/** The PR fields an agent write sets, as the request names them. */
export type PrFields = {
  branchName?: string | null;
  prUrl?: string | null;
  prNumber?: number | null;
  result?: string | null;
};

export type PrRefusal = { ok: false; status: 400 | 403 | 409; body: { error: string; message: string } };

const refusal = (status: PrRefusal["status"], error: string, message: string): PrRefusal => ({
  ok: false,
  status,
  body: { error, message },
});

/** The task columns the link and number rule reads. */
export type PrLinkTask = {
  prUrl: string | null;
  prNumber: number | null;
  deliverableRepo: string | null;
  project: { githubRepo: string | null };
};

type LinkRuleOptions = { repeated: "derive" | "leave"; deliverableRepo?: string | null };

/**
 * Whether the write sets a PR link or number other than the stored one. It
 * compares text: pass the fields `judgePrLink` returned, not the request's.
 */
export function changesPrLink(task: { prUrl: string | null; prNumber: number | null }, fields: PrFields): boolean {
  return (
    (fields.prUrl !== undefined && fields.prUrl !== task.prUrl) ||
    (fields.prNumber !== undefined && fields.prNumber !== task.prNumber)
  );
}

/**
 * Whether a changed link still names the pull request the stored one named: the
 * same one in another spelling, or an empty half filled in next to the other.
 */
function namesStoredPr(task: { prUrl: string | null; prNumber: number | null }, fields: PrFields): boolean {
  if (task.prUrl === null && task.prNumber === null) return false;
  const prUrl = fields.prUrl === undefined ? task.prUrl : fields.prUrl;
  const prNumber = fields.prNumber === undefined ? task.prNumber : fields.prNumber;
  return (
    (task.prNumber === null || prNumber === task.prNumber) &&
    (task.prUrl === null || prUrl === task.prUrl || (prUrl !== null && samePullRequest(prUrl, task.prUrl)))
  );
}

/**
 * The fields with a link that reads as the stored one put back to the stored
 * text: the same link in another spelling is a repeat, not a change. A link
 * stored in a spelling other than the canonical one is not kept, so sending it
 * again in another spelling rewrites it.
 */
export function keepStoredLink<F extends PrFields>(task: { prUrl: string | null }, fields: F): F {
  const { prUrl } = fields;
  const keep = prUrl && task.prUrl && canonicalPrUrl(task.prUrl) === task.prUrl && samePullRequest(prUrl, task.prUrl);
  return keep ? { ...fields, prUrl: task.prUrl } : fields;
}

/**
 * Whether `prUrl` names the pull request the task already names: the stored
 * link in any spelling, or, on a task that has only a number, that number in
 * the task's repository. For the forms of finish that store no link.
 */
export function namesLinkedPr(task: PrLinkTask, prUrl: string): boolean {
  if (task.prUrl !== null) return prUrl === task.prUrl || samePullRequest(prUrl, task.prUrl);
  const reading = readPrUrl(prUrl);
  return (
    reading.kind === "pull" &&
    reading.number === task.prNumber &&
    effectiveDeliverableRepo(task, task.project) !== null &&
    checkPrRepoMatchesProject(prUrl, task, task.project).ok
  );
}

/** Whether the write names the branch and no other PR field: the one the initial state takes (`prClaimStateRefusal`). */
export function namesOnlyBranch(fields: PrFields): boolean {
  return (
    fields.branchName !== undefined &&
    fields.prUrl === undefined &&
    fields.prNumber === undefined &&
    fields.result === undefined
  );
}

const unreadableUrl = () => refusal(400, "invalid_pr_url", UNREADABLE_PR_URL_MESSAGE);

/**
 * Makes the PR number go with the URL the write leaves on the task. A new
 * GitHub pull URL carries its number, a number sent on its own must be the one
 * of the stored URL, and clearing the URL clears the number. A GitHub URL that
 * is not a readable pull request URL is refused. A URL on another host has no
 * number to compare with: on a task with an effective repository a number next
 * to it is refused, without one it is taken as sent, and a new such URL sent
 * without a number clears the stored one.
 */
function matchPrNumber<F extends PrFields>(
  task: { prUrl: string | null },
  fields: F,
  effectiveRepo: string | null,
): { ok: true; fields: F } | PrRefusal {
  const mismatch = (message: string) => refusal(400, "pr_number_mismatch", message);
  if (fields.prUrl === null) {
    if (fields.prNumber != null) return mismatch("prNumber must be null or omitted when prUrl is cleared.");
    return { ok: true, fields: { ...fields, prNumber: null } };
  }
  const url = fields.prUrl === undefined ? task.prUrl : fields.prUrl;
  if (!url) return { ok: true, fields };
  const reading = readPrUrl(url);
  if (reading.kind === "unreadable") return unreadableUrl();
  if (reading.kind === "other_host") {
    if (effectiveRepo && fields.prNumber != null) {
      return mismatch(
        `A prUrl outside github.com names no pull request of ${effectiveRepo}; send it without a prNumber.`,
      );
    }
    // Without a number the URL is the changed part: a repeat never gets here.
    return { ok: true, fields: fields.prNumber === undefined ? { ...fields, prNumber: null } : fields };
  }
  if (fields.prNumber !== undefined && fields.prNumber !== reading.number) {
    return mismatch(`prNumber does not match the pull request URL, which names number ${reading.number}.`);
  }
  return { ok: true, fields: fields.prUrl === undefined ? fields : { ...fields, prNumber: reading.number } };
}

/** The link and number rule without what it does to the recorded merge (`judgePrLink`). */
function judgeLinkAndNumber<F extends PrFields>(
  task: PrLinkTask,
  sent: F,
  { repeated, deliverableRepo = task.deliverableRepo }: LinkRuleOptions,
): { ok: true; fields: F } | PrRefusal {
  const fields = keepStoredLink(task, sent);
  if (!changesPrLink(task, fields)) {
    if (repeated === "leave" || fields.prUrl === undefined || fields.prNumber !== undefined) return { ok: true, fields };
    if (fields.prUrl === null) return { ok: true, fields: { ...fields, prNumber: null } };
    const reading = readPrUrl(fields.prUrl);
    return { ok: true, fields: reading.kind === "pull" ? { ...fields, prNumber: reading.number } : fields };
  }

  // Cross-repo hardening (ADR-0010 §5b/§5c), against the task's effective
  // deliverable repo; see gates/pr-repo-matches-project.ts.
  if (fields.prUrl && fields.prUrl !== task.prUrl) {
    const check = checkPrRepoMatchesProject(fields.prUrl, { deliverableRepo }, task.project);
    if (!check.ok) {
      if (check.reason === "unreadable") return unreadableUrl();
      return refusal(
        400,
        "cross_repo_pr_rejected",
        prRepoMatchesProjectRejectionMessage(check.prOwner, check.prRepo, check.projectRepo),
      );
    }
  }

  const judged = matchPrNumber(task, fields, effectiveDeliverableRepo({ deliverableRepo }, task.project));
  if (!judged.ok || !judged.fields.prUrl) return judged;
  return { ok: true, fields: { ...judged.fields, prUrl: canonicalPrUrl(judged.fields.prUrl) } };
}

/**
 * The link and number rule of every write of `prUrl` or `prNumber`. Only a
 * changed link or number is judged: a changed link goes through the
 * cross-repository guard, and the pair the write leaves has to match
 * (`matchPrNumber`). A request that repeats the stored values, or names
 * neither, is not refused. Write the returned fields: a changed pull request
 * link comes back in the canonical spelling, a repeat as the stored text.
 *
 * `repeated` says what happens to a repeated link sent without a number:
 * `derive` still sets the number it names (null for a cleared link), `leave`
 * writes the fields as sent. `deliverableRepo` is the override the write leaves
 * on the task, when that is not the stored one.
 *
 * A write that makes the task name another pull request also returns
 * `autoMergeSha: null`: a recorded merge commit is not one of that pull
 * request. It does so whether or not the row as read holds a commit, since one
 * may be recorded between the read and the write.
 */
export function judgePrLink<F extends PrFields>(
  task: PrLinkTask,
  sent: F,
  options: LinkRuleOptions,
): { ok: true; fields: F & { autoMergeSha?: null } } | PrRefusal {
  const judged = judgeLinkAndNumber(task, sent, options);
  // A recorded merge commit belongs to the pull request the task named before.
  if (!judged.ok || !changesPrLink(task, judged.fields) || namesStoredPr(task, judged.fields)) {
    return judged;
  }
  return { ok: true, fields: { ...judged.fields, autoMergeSha: null } };
}

/**
 * The WHERE condition of a write whose link was judged: it lands only while the
 * task's deliverable repository and the project's repository are still the
 * ones the link was checked against.
 */
export function prLinkReposWhere(task: { deliverableRepo: string | null; project: { githubRepo: string | null } }) {
  return { deliverableRepo: task.deliverableRepo, project: { githubRepo: task.project.githubRepo } };
}

/**
 * A refusal of the rules above inside a Grounding transaction. It extends
 * `GroundingAdvanceRefused` because that is the refusal the direct routes
 * answer with its own status and body, so an enrolled task gets the same answer
 * as the REST handlers give.
 */
export class GroundingPrLinkRefused extends GroundingAdvanceRefused {
  constructor({ status, body }: PrRefusal) {
    super({ status, body } as unknown as ConstructorParameters<typeof GroundingAdvanceRefused>[0]);
  }
}

/**
 * The claim and state half of `prFieldsRule`: null when the caller holds the
 * work claim and the task is in a work state (known to the workflow, not
 * initial, review-like or terminal).
 *
 * One exception, `branchNameOnly`: on a task in the initial state on which no
 * other actor holds the work claim, neither is asked, so that a start edge
 * gated on `branchPresent` can be met before the claim.
 */
export async function prClaimStateRefusal(
  db: Parameters<typeof resolveEffectiveDefinition>[1],
  task: {
    status: string;
    projectId: string;
    workflowId: string | null;
    workflow?: { definition: unknown } | null;
    claimedByUserId: string | null;
    claimedByAgentId: string | null;
  },
  actor: Actor,
  branchNameOnly = false,
): Promise<PrRefusal | null> {
  const definition = await resolveEffectiveDefinition(task, db);
  const holdsWork =
    actor.type === "human" ? task.claimedByUserId === actor.userId : task.claimedByAgentId === actor.tokenId;
  const unclaimed = !task.claimedByUserId && !task.claimedByAgentId;
  if (branchNameOnly && isInitialState(definition, task.status) && (holdsWork || unclaimed)) return null;

  // Review-claim holders cannot write these fields; they review.
  if (!holdsWork) {
    return refusal(403, "forbidden", "You do not hold a work claim on this task. Call task_start to claim it before task_submit_pr.");
  }
  const badState = (message: string) => refusal(409, "bad_state", message);
  if (!definition.states.some((s) => s.name === task.status)) {
    return badState(`Task state '${task.status}' is not defined in the effective workflow.`);
  }
  if (isTerminalState(definition, task.status)) {
    return badState(`Cannot submit a PR on a task in terminal state '${task.status}'.`);
  }
  if (isInitialState(definition, task.status)) {
    return badState(`A task in initial state '${task.status}' takes no write of branch, PR or result fields.`);
  }
  if (isReviewState(definition, task.status)) {
    return badState(
      `A task in review state '${task.status}' takes no write of branch, PR or result fields. A request for changes moves it back to a work state.`,
    );
  }
  return null;
}

/**
 * The rule for a write of the PR fields through POST /tasks/:id/submit-pr and
 * the agent lane of PATCH /tasks/:id: claim and state (`prClaimStateRefusal`),
 * then link and number (`judgePrLink`). `read` supplies the request's fields
 * and runs only once claim and state allow the write.
 */
export async function prFieldsRule<F extends PrFields>(
  db: Parameters<typeof resolveEffectiveDefinition>[1],
  task: Parameters<typeof prClaimStateRefusal>[1] & PrLinkTask,
  actor: Actor,
  read: () => Promise<{ ok: true; fields: F } | PrRefusal>,
  branchNameOnly = false,
): Promise<{ ok: true; fields: F & { autoMergeSha?: null } } | PrRefusal> {
  const refused = await prClaimStateRefusal(db, task, actor, branchNameOnly);
  if (refused) return refused;

  const input = await read();
  if (!input.ok) return input;

  return judgePrLink(task, input.fields, { repeated: "derive" });
}
