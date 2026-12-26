/**
 * The refusal texts of the claim rules of a status change, said both by the
 * task router (routes/tasks.ts) and by the Grounding direct routes
 * (grounding-direct-context.ts). The MCP server cuts a message at 300
 * characters.
 */
export const NO_CLAIM_ON_TASK_MESSAGE =
  "You do not hold a claim on this task. Call task_start to claim it before task_finish, even if you just finished an unrelated task in the same session. " +
  "If it is in a work state with no claim, a human has to move it back to the initial state first.";

export const REVIEW_EXIT_NEEDS_DISTINCT_REVIEWER_MESSAGE =
  "This task is in review state and the project requires a distinct reviewer. " +
  "A separate agent or user must claim the review (task_start) and approve it.";

export const REVIEW_EXIT_REVIEWER_CONFLICT_MESSAGE =
  "A reviewer already holds the review claim for this task. " +
  "Wait for them to finish or release their claim, then retry.";
