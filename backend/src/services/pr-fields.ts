/**
 * The rules for a write of a task's PR fields (branch, PR link, PR number,
 * result). A refusal is a status and a body, not a response, so any route can
 * use them.
 */
import type { Actor } from "../types/auth.js";
import { isInitialState, isReviewState, isTerminalState, resolveEffectiveDefinition } from "./default-workflow.js";
import { checkPrRepoMatchesProject, prRepoMatchesProjectRejectionMessage } from "./gates/pr-repo-matches-project.js";
import { readPrUrl } from "./gates/pr-url.js";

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

/**
 * Makes the PR number go with the URL the write leaves on the task. A new
 * GitHub pull URL carries its number, a number sent on its own must be the one
 * of the stored URL, and clearing the URL clears the number. A GitHub URL that
 * is not a readable pull request URL is refused. A URL on another host has no
 * number to compare with: a number is taken as sent, and a new such URL sent
 * without one clears the stored number.
 */
export function matchPrNumber<F extends PrFields>(
  task: { prUrl: string | null },
  fields: F,
): { ok: true; fields: F } | PrRefusal {
  const mismatch = (message: string) => refusal(400, "pr_number_mismatch", message);
  // A write that names neither leaves the stored pair as it is.
  if (fields.prUrl === undefined && fields.prNumber === undefined) return { ok: true, fields };
  if (fields.prUrl === null) {
    if (fields.prNumber != null) return mismatch("prNumber must be null or omitted when prUrl is cleared.");
    return { ok: true, fields: { ...fields, prNumber: null } };
  }
  const url = fields.prUrl === undefined ? task.prUrl : fields.prUrl;
  if (!url) return { ok: true, fields };
  const reading = readPrUrl(url);
  if (reading.kind === "unreadable") {
    return refusal(
      400,
      "invalid_pr_url",
      "A prUrl on github.com must be a pull request URL, https://github.com/{owner}/{repo}/pull/{number}, " +
        "with a number from 1 to 2147483647.",
    );
  }
  if (reading.kind === "other_host") {
    const newUrlAlone = url !== task.prUrl && fields.prNumber === undefined;
    return { ok: true, fields: newUrlAlone ? { ...fields, prNumber: null } : fields };
  }
  if (fields.prNumber !== undefined && fields.prNumber !== reading.number) {
    return mismatch(`prNumber does not match the pull request URL, which names number ${reading.number}.`);
  }
  return { ok: true, fields: fields.prUrl === undefined ? fields : { ...fields, prNumber: reading.number } };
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
 * a named GitHub pull URL points into the task's deliverable repository, and
 * URL and number match (`matchPrNumber`). `read` supplies the request's fields
 * and runs only once claim and state allow the write.
 */
export async function prFieldsRule<F extends PrFields>(
  db: Parameters<typeof resolveEffectiveDefinition>[1],
  task: Parameters<typeof prClaimStateRefusal>[1] & {
    prUrl: string | null;
    deliverableRepo: string | null;
    project: { githubRepo: string | null };
  },
  actor: Actor,
  read: () => Promise<{ ok: true; fields: F } | PrRefusal>,
  branchNameOnly = false,
): Promise<{ ok: true; fields: F } | PrRefusal> {
  const refused = await prClaimStateRefusal(db, task, actor, branchNameOnly);
  if (refused) return refused;

  const input = await read();
  if (!input.ok) return input;

  // Cross-repo hardening (ADR-0010 §5b/§5c), against the task's effective
  // deliverable repo; see gates/pr-repo-matches-project.ts. The guard reads
  // text, so a GitHub pull URL is handed to it in canonical form.
  if (input.fields.prUrl) {
    const reading = readPrUrl(input.fields.prUrl);
    const judged = reading.kind === "pull" ? reading.canonicalUrl : input.fields.prUrl;
    const crossRepo = checkPrRepoMatchesProject(judged, task, task.project);
    if (!crossRepo.ok) {
      return refusal(
        400,
        "cross_repo_pr_rejected",
        prRepoMatchesProjectRejectionMessage(crossRepo.prOwner, crossRepo.prRepo, crossRepo.projectRepo),
      );
    }
  }

  return matchPrNumber(task, input.fields);
}
