import { authorizeDirectSubmission, mutateDirectTask } from "../services/grounding-direct-mutations.js";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { zValidate } from "../lib/z-validate.js";
import { isoDatetime } from "../lib/zod-formats.js";
import { prisma } from "../lib/prisma.js";
import type { Actor } from "../types/auth.js";
import type { AppVariables } from "../types/hono.js";
import { Prisma } from "@prisma/client";
import { forbidden, notFound, conflict, mergeInProgress, mergeInProgressBody } from "../middleware/error.js";
import {
  hasProjectAccess,
  hasProjectRole,
  isProjectAdmin,
  requireProjectWrite,
  resolveTeamId,
  resolveTeamIdErrorBody,
  type ProjectRole,
} from "../services/team-access.js";
import { listEligibleActors, type EligibleActors } from "../services/eligible-actors.js";
import { logAuditEvent } from "../services/audit.js";
import { emitReviewSignal, emitChangesRequestedSignal, emitTaskApprovedSignal } from "../services/review-signal.js";
import { emitTaskAvailableSignal } from "../services/task-signal.js";
import { acknowledgeSignalsForTask, type SignalType } from "../services/signal.js";
import { emitSelfMergeNoticeIfApplicable } from "../services/self-merge-notice.js";
import { GovernanceMode, resolveGovernanceMode } from "../lib/governance-mode.js";
import { escapeLikePattern } from "../lib/like-pattern.js";
import { logger, setLogContext } from "../lib/logger.js";
import {
  detectDebugFlavor,
  buildGroundingHint,
  buildGroundingHintWithSession,
  readMetadata,
  type GroundingHint,
  type TaskMetadata,
} from "../lib/debug-flavor.js";
import { evaluateGroundingGate } from "../services/gates/grounding-gate.js";
import {
  getGroundingClient,
  type GroundingClient,
  type GroundingStartResult,
} from "../services/grounding-client.js";
import {
  buildExternalGroundingHint,
  selectGroundingRouteContext,
  mutateGroundingRouteContext,
  presentGroundingRouteContext,
  type ExternalGroundingHint,
  type GroundingRouteContext,
} from "../services/grounding-route-context.js";
import { AGENT_REVIEW_LOCK_REFUSAL, GroundingAccessError } from "../services/grounding-context.js";
import { DEMOTE_STATE_CONFLICT_MESSAGE, demoteSourceStatusMessage } from "../services/task-demote.js";

// Signals that become meaningless once the underlying task is `done`.
// Outcome-notification signals (`task_approved`, `changes_requested`,
// `task_force_transitioned`) are intentionally NOT listed — they are
// emitted against terminal tasks by design and must still reach recipients.
const STALE_WHEN_DONE: SignalType[] = ["review_needed", "task_available"];
import {
  templateDataSchema,
  calculateConfidence,
  resolveEffectiveThreshold,
  resolveTriggeredRiskModifiers,
  combineEffectiveThreshold,
  type TemplateData,
  type TemplateFields,
  type TaskType,
} from "../lib/confidence.js";
import { resolveEnforcementMode } from "../lib/enforcement-mode.js";
import { evaluateConfidenceGate, deriveNextActions } from "../services/confidence-gate.js";
import { clearDisposition, recordAbandonDisposition, recordBounceBack, recordClarification, recordTerminalSnapshot } from "../services/confidence-telemetry.js";
import {
  getLlmRewriteClient,
  RewriteSuggestionTruncatedError,
  DEFAULT_MODEL as REWRITE_DEFAULT_MODEL,
  shouldWarnLlmNotConfigured,
  type RewriteSuggestion,
} from "../services/llm-rewrite.js";
import {
  DEFAULT_TRANSITIONS,
  findDefaultTransition,
  defaultWorkflowDefinition,
  resolveEffectiveDefinition, withInReviewState,
  resolveProjectEffectiveDefinition,
  expectedFinishStateFromDefinition, finishTargetFrom,
  isInitialState,
  isTerminalState,
  isReviewState,
  isWorkState,
  workStartTarget,
  terminalStates,
  reviewStates,
  requestChangesTarget,
  reviewDecisionSignal,
  terminalTargetFrom,
  isKnownState,
  type WorkflowDefinitionShape,
} from "../services/default-workflow.js";
import { advanceResponseFields, advanceTaskSchema, decideAdvance, GroundingAdvanceRefused,
  gatesForTransitionOrNull, workStagePreview, advanceIdempotencyKeySchema as sharedAdvanceIdempotencyKeySchema } from "../services/task-advance.js";
import {
  buildTaskStatusFilter,
  buildWorkStartableFilter,
  findActiveAgentClaim,
  isStatusOfKind,
  loadWorkflowRows,
} from "../services/workflow-status-filter.js";
import { clearAllClaims, clearReview, clearWork, reviewReturnRelease, workReleasedPayload, type WorkClaim } from "../services/task-claim-fields.js";
import {
  createInitialStatus,
  createStatusVocabulary,
  projectStatusFilterVocabulary,
  statusInputError,
  statusInputErrorBody,
  statusVocabularyOf,
  teamStatusFilterVocabulary,
} from "../services/task-status-input.js";
import { findDelegationUser } from "../services/github-delegation.js";
import { githubRepoRefusal } from "../services/github-repo-refusal.js";
import { GITHUB_BACKED_RULES, parseOwnerRepo } from "../services/transition-rules.js";
import { changesPrLink, judgePrLink, namesLinkedPr, namesOnlyBranch, prFieldsRule, prLinkReposWhere, type PrFields, type PrLinkTask } from "../services/pr-fields.js";
import { handedOffWorkStart } from "../services/grounding-direct-context.js";
import { NO_CLAIM_ON_TASK_MESSAGE, REVIEW_EXIT_NEEDS_DISTINCT_REVIEWER_MESSAGE, REVIEW_EXIT_REVIEWER_CONFLICT_MESSAGE } from "../services/claim-refusal-texts.js";
import { githubPrUrlInput } from "../services/gates/pr-url.js";
import { performPrMerge, type BeforeGithubMerge, type MergeResult } from "../services/github-merge.js";
import { groundingRemoteGuardFor } from "../services/grounding-scope.js";
import {
  STATUS_VERSION_BUMP,
  CHANGED_BEFORE_MERGE_MESSAGE,
  GITHUB_FENCE_CONFLICT_MESSAGE,
  casUpdateTaskStatus,
  linkedPrOf,
  reserveTaskForMerge,
  taskStatusCasWhere,
  taskStatusVersionWhere,
  type LinkedPr,
} from "../services/task-status-cas.js";
import {
  isMergeReservationLive,
  mergeReservationRetryAfterSeconds,
  withNoLiveMergeReservation,
  releaseMergeReservation,
  type MergeReservation,
} from "../services/task-merge-reservation.js";
import { writeStatusAfterMerge } from "../services/task-merge-status-write.js";
import { clearPinOnReopen, clearReviewPin, readApprovalPin, readMergeCommit, readReviewPin } from "../services/review-pin.js";
import { emitForceTransitionedSignal } from "../services/force-transition-signal.js";
import {
  recordWorkActors,
  reviewClaimRejectionMessage,
  terminalWithoutReviewMessage,
  workActorEntry,
  type GateProject,
  type GateTask,
} from "../services/review-gate.js";
import {
  checkDistinctReviewerGate,
  checkReviewApprovalGate,
  distinctReviewerRejectionMessage,
  checkSelfMergeGate,
  selfMergeRejectionMessage,
  effectiveDeliverableRepo,
  isForeignDeliverable,
  checkTaskStatusForMerge,
  GateCode,
} from "../services/gates/index.js";
import { SCOPES } from "../services/scopes.js";
import { bodyLimit } from "hono/body-limit";
import { randomUUID, createHash } from "node:crypto";
import { writeFile, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import {
  MAX_ATTACHMENT_BYTES,
  ATTACHMENT_BODY_LIMIT_BYTES,
  detectAttachmentType,
  sanitizeDisplayName,
  storedFilename,
  storedFilePath,
  ensureUploadDir,
  contentDisposition,
} from "../services/attachment-files.js";
import { readAttachmentContent, parseIncludeBase64Flag } from "../services/attachment-content.js";
import { httpUrl } from "../lib/url-guard.js";
import { withIdempotency } from "../services/idempotency.js";
import { ConflictError } from "../lib/errors.js";
import type { ContentfulStatusCode } from "hono/utils/http-status";

// Blocker statuses that no longer hold a dependent task back. `abandoned`
// joined `done` here per task 5200f326: treat-abandoned-as-resolved at this
// predicate (not auto-detaching the blockedBy edge). Before this, a
// dependent whose sole blocker was creator-abandoned (POST
// /tasks/:id/creator-abandon, task 7a1360da) deadlocked permanently — hidden
// from task_pickup and 409ing forever on task_start / POST /tasks/:id/claim,
// with no AGENT-reachable recovery path (`abandoned` is not a transition
// target anything can reach `done` from). Recovery still existed for a
// human/admin: a project admin can unabandon via the `PATCH /tasks/:id`
// "abandoned" -> initialState special case (see the recovery note near the
// creator-abandon route below), or a human can DELETE
// /tasks/:id/dependencies/:blockerTaskId to detach the blocking edge
// outright.
//
// "Done" is the blocker's own workflow's terminal state, not the literal
// `done`: a blocker in a custom terminal state (`shipped`) resolves its
// dependents too. `abandoned` stays resolved for every workflow.
const ABANDONED_STATUS = "abandoned";

/**
 * The blockers of `taskId` that still hold it back: not abandoned and not in a
 * terminal state of their own workflow. The few blocker rows are judged in
 * code against one read of the workflow rows of their projects, so the check
 * costs two queries however many blockers there are.
 */
async function findUnresolvedBlockers(taskId: string): Promise<{ id: string; title: string; status: string }[]> {
  const blockers = await prisma.task.findMany({
    where: { blocks: { some: { id: taskId } } },
    select: { id: true, title: true, status: true, workflowId: true, projectId: true },
  });
  if (blockers.length === 0) return [];
  const rows = await loadWorkflowRows(prisma, {
    projectId: { in: [...new Set(blockers.map((b) => b.projectId))] },
  });
  return blockers
    .filter((b) => b.status !== ABANDONED_STATUS && !isStatusOfKind(rows, b, "terminal"))
    .map(({ id, title, status }) => ({ id, title, status }));
}

// Answer for a generic status write (PATCH /tasks/:id with a status, POST
// /tasks/:id/transition) whose compare-and-swap on the status the handler
// validated matched no row: another writer changed the status between the
// handler's read and its write, so the validated transition no longer applies.
const STATUS_CHANGED_CONFLICT_MESSAGE =
  "Task status changed before the request completed; reload the task and retry";

// Answers for the claim writers (/start, /claim, /release, /abandon) whose
// write matched no row. The claim guard alone used to be the only reason, so
// the old texts named the claim; the status compare adds a second, so the
// texts name both.
const CLAIM_LOST_CONFLICT_MESSAGE =
  "Task is already claimed, or its status changed before the request completed; reload the task and retry";
const REVIEW_LOCK_LOST_CONFLICT_MESSAGE =
  "Task is already being reviewed by another reviewer, or its pull request changed before the request completed; reload the task and retry";
const CLAIM_RELEASE_LOST_CONFLICT_MESSAGE =
  "Your claim on this task is no longer held, or its status changed before the request completed";

// Answer of the /finish that records an earlier merge when the task got another
// pull request since the request read it: that merge is not of the linked one.
const RELINKED_BEFORE_RECOVERY_MESSAGE =
  "The task names another pull request now, so the earlier merge was not recorded and the task was not updated; " +
  "reload the task before you retry, since a retry acts on the pull request it names then";

/**
 * Compare-and-swap status write for the handlers that validate against a
 * snapshot and then write. `merge` is set when the PR was merged on GitHub
 * before this write (the merge cannot be undone): a lost race then still
 * completes when the system's own PR-merge webhook already moved the task to
 * the status this write targets, and otherwise answers a distinct 409 that
 * carries the merge sha and leaves an audit event for the operator. Such a
 * write is bound to the merged pull request (`merge.linkedPr`): a task that
 * names another one by now is not updated. The recovery of an earlier merge
 * (`merge.mergedBefore`) merged nothing itself and answers that case as a plain
 * 409. Without a merge a lost race is the plain "reload and retry" 409 and
 * nothing is written; `extraWhere` is a further condition of that write (a merge
 * cannot be undone, so it does not apply after one).
 */
async function writeStatusCas<I extends Prisma.TaskInclude>(
  c: Context,
  actor: Actor,
  task: Parameters<typeof casUpdateTaskStatus>[1] & { projectId: string },
  data: Prisma.TaskUncheckedUpdateManyInput,
  targetStatus: string,
  include: I,
  merge: { sha: string | null; via: string; linkedPr: LinkedPr; mergedBefore?: true } | null,
  extraWhere?: Prisma.TaskWhereInput,
): Promise<
  | { ok: true; task: Prisma.TaskGetPayload<{ include: I }>; resultKept: boolean }
  | { ok: false; response: Response }
> {
  if (merge === null) {
    const written = await casUpdateTaskStatus(prisma, task, data, include, extraWhere);
    if (!written) {
      return { ok: false, response: await conflictOrMergeInProgress(c, task.id, STATUS_CHANGED_CONFLICT_MESSAGE) };
    }
    return { ok: true, task: written, resultKept: false };
  }
  const held = (c.get("mergeReservation") as AppVariables["mergeReservation"]) ?? null;
  const written = await writeStatusAfterMerge(
    prisma,
    actor,
    task,
    data,
    targetStatus,
    include,
    merge,
    held && held.taskId === task.id ? held.reservation : null,
  );
  if (written.ok) return { ok: true, task: written.task, resultKept: written.resultKept };
  if (written.prChanged && merge.mergedBefore) {
    return { ok: false, response: await conflictOrMergeInProgress(c, task.id, RELINKED_BEFORE_RECOVERY_MESSAGE) };
  }
  return { ok: false, response: c.json(written.body, 409) };
}

/**
 * Answer for a claim or status write whose conditional write matched no row.
 * While a merge reservation is live (see services/task-merge-reservation.ts)
 * that is why the write was refused, so the caller gets `409 merge_in_progress`;
 * otherwise it is the plain `409 conflict` with the writer's own message. The
 * refusal itself is the WHERE of the write, atomic with it; this read only
 * names the reason.
 */
async function conflictOrMergeInProgress(c: Context, taskId: string, message: string): Promise<Response> {
  return (await mergeInProgressIfLive(c, taskId)) ?? conflict(c, message);
}

/** `409 merge_in_progress` while the task carries a live merge reservation, else null. */
async function mergeInProgressIfLive(c: Context, taskId: string): Promise<Response | null> {
  const current = await prisma.task.findUnique({ where: { id: taskId }, select: { mergeReservedAt: true } });
  if (current?.mergeReservedAt && isMergeReservationLive(current)) {
    return mergeInProgress(c, mergeReservationRetryAfterSeconds({ mergeReservedAt: current.mergeReservedAt }));
  }
  return null;
}

/**
 * The `beforeGithubMerge` hook of the merge paths: takes the merge reservation
 * (see services/task-merge-reservation.ts) at the last point before the
 * irreversible GitHub merge call, after every refusal that needs no GitHub
 * call. The conditional write is bound to the status, status version and
 * claims the caller's gates decided from and to the link it read, so a lock
 * released or a link changed between the gate and here refuses the merge
 * instead of letting it land. The reservation is
 * remembered on the request and released when the request ends (the release
 * middleware below) after a refused merge or a lost post-merge write; it is
 * kept until the lease lapses after an unknown GitHub outcome or a thrown
 * handler; the post-merge write clears it in the same write that records the
 * result.
 */
function takeMergeReservation(
  c: Context,
  actor: Actor,
  task: Parameters<typeof reserveTaskForMerge>[1],
): BeforeGithubMerge {
  return async () => {
    const reserved = await reserveTaskForMerge(prisma, task, actor);
    if (reserved.ok) {
      c.set("mergeReservation", { taskId: task.id, reservation: reserved.reservation });
      return null;
    }
    if (reserved.reason === "merge_in_progress") {
      return { ok: false, error: "merge_in_progress", message: mergeInProgressBody(reserved.retryAfterSeconds).message, status: 409, retryAfterSeconds: reserved.retryAfterSeconds };
    }
    if (reserved.reason === "fenced") {
      return { ok: false, error: "grounding_github_fence_conflict", message: GITHUB_FENCE_CONFLICT_MESSAGE, status: 409 };
    }
    return { ok: false, error: "conflict", message: CHANGED_BEFORE_MERGE_MESSAGE, status: 409 };
  };
}

/**
 * `performPrMerge` with the request's merge reservation: when the GitHub call
 * ends with an unknown outcome (fetch threw, reset, timed out, or GitHub
 * answered 5xx: the merge may still land) the reservation is kept until its
 * lease lapses instead of being released at the end of the request.
 */
async function performReservedMerge(
  c: Context,
  actor: Actor,
  reservationTask: Parameters<typeof reserveTaskForMerge>[1],
  mergeTask: Parameters<typeof performPrMerge>[0],
  mergeMethod: Parameters<typeof performPrMerge>[1],
): Promise<MergeResult> {
  const result = await performPrMerge(mergeTask, mergeMethod, actor, groundingRemoteGuardFor(c), takeMergeReservation(c, actor, reservationTask));
  if (!result.ok && result.outcomeUnknown) {
    const held = c.get("mergeReservation") as AppVariables["mergeReservation"] | undefined;
    if (held) c.set("mergeReservation", { ...held, keep: true });
  }
  return result;
}

/**
 * The refusal body of a failed merge. A `merge_in_progress` refusal carries the
 * seconds left of the live reservation, in the body and the `Retry-After`
 * header, like the claim and status writers' refusal.
 */
function mergeRefusalBody(c: Context, result: Extract<MergeResult, { ok: false }>): { error: string; message: string; retryAfterSeconds?: number } {
  if (result.error === "merge_in_progress" && result.retryAfterSeconds !== undefined) {
    c.header("Retry-After", String(result.retryAfterSeconds));
    return { error: result.error, message: result.message, retryAfterSeconds: result.retryAfterSeconds };
  }
  return { error: result.error, message: result.message };
}

/**
 * Gives back the merge reservation the request still holds, if any. A
 * reservation marked `keep` (the merge outcome is unknown) and one held by a
 * request whose handler failed (`handlerFailed`) are left to lapse with their
 * lease: GitHub may still be merging, and releasing would let claim writers in.
 */
async function releaseHeldMergeReservation(c: Context, handlerFailed = false): Promise<void> {
  const held = c.get("mergeReservation") as { taskId: string; reservation: MergeReservation; keep?: boolean } | null | undefined;
  if (!held) return;
  if (held.keep || handlerFailed) return;
  c.set("mergeReservation", null);
  try {
    await releaseMergeReservation(prisma, held.taskId, held.reservation);
  } catch (err) {
    // The lease lapses on its own, so a failed release only delays claim
    // writers; it must never replace the response of the request.
    logger.error(
      { component: "merge-reservation", taskId: held.taskId, errMessage: err instanceof Error ? err.message : String(err) },
      "failed to release merge reservation; it lapses when its lease ends",
    );
  }
}

export const taskRouter = new Hono<{ Variables: AppVariables }>();
taskRouter.onError((error, c) => {
  // A rule refused under the lock of a Grounding write carries its own answer.
  if (error instanceof GroundingAdvanceRefused) return c.json(error.refusal.body, error.refusal.status);
  if (error instanceof GroundingAccessError) {
    if (error.code === "not_found") return notFound(c);
    if (error.code === "forbidden") return forbidden(c);
    return conflict(c, "Task state changed before the request completed");
  }
  throw error;
});

/**
 * Case-insensitive hex/UUID-fragment gate for the id-prefix search branch
 * of GET /teams/:teamId/tasks (below): the first char must be a hex digit
 * (not a bare dash) and the total length is 4-36, which fits both the
 * 8-char short id shown in the UI and a full task UUID (e.g.
 * 8f30a6f3-1234-4abc-9def-000000000000). Mirrored in
 * frontend/src/lib/taskDisplay.ts's ID_FRAGMENT_GATE — a guard test in
 * each file pins this regex's source string; keep both definitions in
 * sync by hand if you change either.
 */
export const ID_FRAGMENT_GATE = /^[0-9a-f][0-9a-f-]{3,35}$/i;

/**
 * Strip a trailing copy/paste ellipsis (unicode "…" or ASCII "...") and any
 * other trailing non-hex/dash characters from a search query before it's
 * tested against ID_FRAGMENT_GATE. The short-id chip in the list views
 * (frontend tasks/page.tsx, dashboard/TaskListView.tsx) renders as
 * `{id.slice(0, 8)}…`; depending on the browser's text-selection behavior,
 * selecting and copying that chip can carry the trailing ellipsis into the
 * clipboard, which would otherwise make a pasted short id silently fail
 * the gate (and thus the id-prefix search match) on both round-trip ends.
 * Mirrored in frontend/src/lib/taskDisplay.ts's normalizeIdQuery.
 */
export function normalizeIdQuery(q: string): string {
  return q.replace(/[^0-9a-f-]+$/i, "");
}

// Surface taskId / projectId from the path on every log line emitted within
// these routes — meets the acceptance criterion that
// `docker logs … | jq 'select(.taskId == "<id>")'` returns the full request
// trace without route handlers having to thread context manually.
taskRouter.use("/tasks/:id/*", async (c, next) => {
  const id = c.req.param("id");
  if (id) setLogContext({ taskId: id });
  let handlerFailed = false;
  try {
    await next();
    handlerFailed = c.error !== undefined;
  } catch (err) {
    handlerFailed = true;
    throw err;
  } finally {
    // The handlers that merge a PR take a merge reservation and leave the
    // release to the request end. A handler that returned gives it back; one
    // that threw after taking it, or whose GitHub call ended with an unknown
    // outcome, leaves it to lapse with its lease.
    await releaseHeldMergeReservation(c, handlerFailed);
  }
});
taskRouter.use("/projects/:projectId/*", async (c, next) => {
  const projectId = c.req.param("projectId");
  if (projectId) setLogContext({ projectId });
  await next();
});

const taskInclude = {
  attachments: {
    orderBy: { createdAt: "desc" as const },
    // Metadata only (no file bytes are stored in the DB). createdByUser gives
    // the UI the uploader without a second round-trip.
    include: {
      createdByUser: { select: { id: true, login: true, name: true, avatarUrl: true } },
    },
  },
  artifacts: {
    orderBy: { createdAt: "desc" as const },
    // Omit `content` in the default task view — artifact payloads can be large
    // (up to ARTIFACT_MAX_BYTES). Clients fetch individual artifacts to get content.
    select: {
      id: true,
      taskId: true,
      type: true,
      name: true,
      description: true,
      url: true,
      mimeType: true,
      sizeBytes: true,
      createdByUserId: true,
      createdByAgentId: true,
      createdAt: true,
      createdByUser: { select: { id: true, login: true, name: true, avatarUrl: true } },
      createdByAgent: { select: { id: true, name: true } },
    },
  },
  comments: {
    orderBy: { createdAt: "asc" as const },
    include: {
      authorUser: { select: { id: true, login: true, name: true, avatarUrl: true } },
      authorAgent: { select: { id: true, name: true } },
    },
  },
  claimedByUser: {
    select: {
      id: true,
      login: true,
      name: true,
      avatarUrl: true,
    },
  },
  claimedByAgent: {
    select: {
      id: true,
      name: true,
    },
  },
  // Mirror the work-claim includes so a task response can NAME the review
  // claim holder (the admin claim-release UI warns with the holder's name,
  // not a raw id). Additive: consumers that ignore these fields are
  // unaffected.
  reviewClaimedByUser: {
    select: {
      id: true,
      login: true,
      name: true,
      avatarUrl: true,
    },
  },
  reviewClaimedByAgent: {
    select: {
      id: true,
      name: true,
    },
  },
  blockedBy: {
    select: { id: true, title: true, status: true },
  },
  blocks: {
    select: { id: true, title: true, status: true },
  },
};

/** Lightweight include for list/dashboard views — no comments or attachments. */
const taskListInclude = {
  claimedByUser: {
    select: { id: true, login: true, name: true, avatarUrl: true },
  },
  claimedByAgent: {
    select: { id: true, name: true },
  },
  blockedBy: {
    select: { id: true, title: true, status: true },
  },
  blocks: {
    select: { id: true, title: true, status: true },
  },
};
// Cross-repo deliverable override (ADR-0010 §5c): exactly one slash, both
// sides non-empty, no whitespace. Deliberately stricter than parseOwnerRepo()
// (which tolerates a repo segment containing a slash, e.g. "a/b/c" parses as
// owner="a" repo="b/c") — task-authored input should not silently accept a
// multi-segment repo pointer.
const deliverableRepoSchema = z
  .string()
  .trim()
  .min(3)
  .max(255)
  .regex(/^[^/\s]+\/[^/\s]+$/, "deliverableRepo must be in 'owner/repo' format");

/** 403 message of the create routes (single, batch import, grounding router) when a caller that is not a human project admin names deliverableRepo. */
export const DELIVERABLE_REPO_CREATE_REFUSAL = "Only project admins may set deliverableRepo";

/** The most different repositories one batch import may name in deliverableRepo. */
const IMPORT_REPOSITORY_LIMIT = 20;

// ASCII letters only: toLowerCase() also folds other characters into ASCII
// ones (the Kelvin sign into "k"), and a spelling that gets stored must not
// pass on the check of another.
const foldRepoName = (repo: string) => repo.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/**
 * The 400 of a batch import that names more repositories than one request may
 * have GitHub asked about (letter case ignored), or null. Every item counts,
 * also one that would be skipped for its externalRef.
 */
export function importRepositoryLimitRefusal(c: Context, items: ReadonlyArray<{ deliverableRepo?: string }>): Response | null {
  const repos = new Set(items.flatMap(({ deliverableRepo }) => (deliverableRepo === undefined ? [] : [foldRepoName(deliverableRepo)])));
  if (repos.size <= IMPORT_REPOSITORY_LIMIT) return null;
  return c.json(
    {
      error: "too_many_repositories",
      message: `An import may name at most ${IMPORT_REPOSITORY_LIMIT} different repositories in deliverableRepo, this one names ${repos.size}. Nothing is created; split the import.`,
    },
    400,
  );
}

/**
 * The repository check of the create routes (single, batch import, grounding
 * router), with PATCH's answers: the acting admin's own GitHub connection must
 * read every deliverableRepo the items name. Each repository is asked once,
 * whatever its letter case, and the first refusal is returned; items that name
 * none ask nobody. Call it after the admin rule and outside a transaction, with
 * the items that would be inserted.
 */
export async function deliverableReposRefusal(
  c: Context<{ Variables: AppVariables }>,
  userId: string,
  items: ReadonlyArray<{ deliverableRepo?: string }>,
): Promise<Response | null> {
  const repos = new Map<string, string>();
  for (const { deliverableRepo } of items) {
    if (deliverableRepo !== undefined) repos.set(foldRepoName(deliverableRepo), deliverableRepo);
  }
  for (const repo of repos.values()) {
    const refusal = await githubRepoRefusal(c, userId, repo, "deliverableRepo");
    if (refusal) return refusal;
  }
  return null;
}

/** A NUL byte or a lone surrogate: text the database cannot be asked about. */
const isUnstorableRef = (ref: string) => ref.includes("\u0000") || /\p{Cs}/u.test(ref);

/**
 * The externalRefs already taken among the items that name a deliverableRepo.
 * Such an item creates no task, so its repository is not asked about; the
 * caller must then not insert it, also when the stored task is gone by then.
 * A ref that cannot be stored is left out of the read, which it would fail for
 * every item: its own insert refuses it, and a single create refuses it ahead
 * of GitHub (`refuseUnstorableRef`).
 */
export async function takenExternalRefs(
  db: Pick<Prisma.TransactionClient, "task">,
  projectId: string,
  items: ReadonlyArray<{ deliverableRepo?: string; externalRef?: string }>,
): Promise<Set<string>> {
  const refs = items.flatMap(({ deliverableRepo, externalRef }) =>
    deliverableRepo !== undefined && externalRef !== undefined && !isUnstorableRef(externalRef) ? [externalRef] : [],
  );
  if (refs.length === 0) return new Set();
  const rows = await db.task.findMany({ where: { projectId, externalRef: { in: refs } }, select: { externalRef: true } });
  return new Set(rows.map((row) => row.externalRef!));
}

/**
 * For a single create: reads an externalRef that cannot be stored, so that the
 * database refuses it ahead of GitHub with the answer its insert would get.
 * Does nothing for every other ref.
 */
export async function refuseUnstorableRef(
  db: Pick<Prisma.TransactionClient, "task">,
  projectId: string,
  externalRef: string | undefined,
): Promise<void> {
  if (externalRef === undefined || !isUnstorableRef(externalRef)) return;
  await db.task.findUnique({ where: { projectId_externalRef: { projectId, externalRef } }, select: { id: true } });
}

// A task status name as it arrives on a write. Deliberately unchecked here: the routes judge it against
// the workflow (statusInputError), and a value of any kind (empty, over-long, not a string) still gets the
// single invalid_value issue the old fixed list gave; that issue does not echo the value.
const statusNameSchema = z.custom<string>(() => true);

export const createTaskSchema = z.object({
  title: z.string().min(1).max(255),
  description: z.string().optional(),
  // A state name of the project's (or the pinned) workflow, or "backlog". The
  // schema accepts any value: the route judges it against the workflow's
  // states (statusInputError), since a custom workflow carries its own
  // vocabulary.
  status: statusNameSchema.optional(),
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).default("MEDIUM"),
  workflowId: z.guid().optional(),
  dueAt: isoDatetime().optional(),
  templateData: templateDataSchema.optional(),
  externalRef: z.string().trim().min(1).max(255).optional(),
  labels: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  // Task IDs (same project) that must complete before this task is pickable.
  // Informational + gating: task_pickup already filters tasks whose blockers
  // aren't `done`. Post-create dep management lives on the
  // /tasks/:id/dependencies endpoints (human-only).
  dependsOn: z.array(z.guid()).max(50).optional(),
  // Explicit opt-in/out for debug-flavor classification. When omitted the
  // backend leaves `metadata.debugFlavor` unset and the title/description/label
  // heuristic (`detectDebugFlavor`) runs lazily at task_pickup. When set, the
  // value is persisted into `metadata.debugFlavor` at create time and the
  // pickup-time heuristic is skipped — `true` forces the grounding hint,
  // `false` suppresses it deterministically.
  debugFlavor: z.boolean().optional(),
  // Cross-repo deliverable override (ADR-0010 §5c). Create-time and
  // post-create writes are both human-project-admin-only (the create routes
  // check it before any insert, see DELIVERABLE_REPO_CREATE_REFUSAL; the
  // PATCH lanes see updateTaskSchema / agentUpdateTaskSchema below). A value
  // equal to the project's own githubRepo is refused for any other caller
  // too, the check does not look at the value.
  deliverableRepo: deliverableRepoSchema.optional(),
});

// updateTaskSchema and agentUpdateTaskSchema use httpUrl() from lib/url-guard
// (http(s)-scheme allowlist) rather than a bare string-url to prevent
// stored XSS when the prUrl is rendered as an <a href> in the UI.
// task_finish / submit-pr use the stricter github PR regex below.
export const updateTaskSchema = z.object({
  title: z.string().min(1).max(255).optional(),
  description: z.string().nullable().optional(),
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).optional(),
  // "abandoned" is reachable ONLY via the backlog->abandoned "discard"
  // special case in the PATCH handler below (T-002): every other from-state
  // still 400s there because no workflow definition ever declares a
  // transition INTO "abandoned" (it sits outside the workflow's own state
  // vocabulary, same as "backlog" itself — see the creator-abandon route's
  // block comment). "backlog" is reachable ONLY via the open->backlog
  // "demote" special case in the PATCH handler below (task 7c64e80c): it
  // passes this schema so the handler can see it, but every other from-state
  // still 400s there for the same reason as "abandoned" (no workflow
  // definition declares a transition into "backlog").
  // The schema accepts any value; the handler judges it against the task's
  // effective workflow plus backlog and abandoned (statusInputError).
  status: statusNameSchema.optional(),
  dueAt: isoDatetime().nullable().optional(),
  branchName: z.string().max(255).nullable().optional(),
  prUrl: httpUrl().nullable().optional(),
  prNumber: z.number().int().positive().nullable().optional(),
  result: z.string().nullable().optional(),
  templateData: templateDataSchema.nullable().optional(),
  externalRef: z.string().trim().min(1).max(255).nullable().optional(),
  labels: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  // Cross-repo deliverable override (ADR-0010 §5c). Human-project-admin-only
  // to set OR clear — enforced in the route handler, not here (this schema
  // has no actor context). Agents never see this field: agentUpdateTaskSchema
  // omits it and the route rejects any agent PATCH body that names it.
  deliverableRepo: deliverableRepoSchema.nullable().optional(),
});

export const agentUpdateTaskSchema = z.object({
  branchName: z.string().max(255).nullable().optional(),
  prUrl: httpUrl().nullable().optional(),
  prNumber: z.number().int().positive().nullable().optional(),
  result: z.string().nullable().optional(),
});

const transitionSchema = z.object({
  status: z.string().min(1),
  // When set, bypasses workflow precondition checks (branchPresent, prPresent,
  // …) and the distinct-reviewer gate, but not the transition existence /
  // required-role checks. Only team admins may set this; a forced transition
  // that skips a gate writes an audit event naming what it skipped.
  force: z.boolean().optional(),
  // Justification for force=true, surfaced in the audit payload and the signal.
  // Required when the forced transition skips a gate.
  forceReason: z.string().max(500).optional(),
});
/** The validator input a handler sees for a route that validates its JSON body with `schema`. */
type ValidatedJson<S extends z.ZodType> = { in: { json: z.input<S> }; out: { json: z.output<S> } };
import { answerClaimWriteConflict, claimWriteConflictResponse, isConflictRetriesExhausted, isTransactionConflict } from "../services/grounding-transaction.js";
import {
  evaluateTransitionRules,
  RULE_MESSAGES,
  type TransitionRule,
} from "../services/transition-rules.js";

const createAttachmentSchema = z.object({
  name: z.string().min(1).max(255),
  // httpUrl() allowlists http(s) at the boundary: a bare string-url also
  // accepts javascript:/data:/vbscript: URLs, which become stored-XSS once
  // rendered as a link in the UI.
  url: httpUrl({ max: 2048 }),
});

// ── Artifact config / validation ─────────────────────────────────────────────
//
// Artifacts are typed, agent-produced task outputs. Distinct from TaskAttachment,
// which is a human-uploaded metadata pointer. See /docs/artifacts.md for details.

const ARTIFACT_TYPES = [
  "build_log",
  "test_report",
  "generated_code",
  "coverage",
  "diff",
  "other",
] as const;

// Cap per artifact when content is stored inline. 1 MiB is large enough for a
// typical test-log / coverage-summary and small enough to keep task rows healthy.
// Larger payloads must be uploaded externally and referenced via `url`.
const ARTIFACT_MAX_BYTES = 1_048_576;

// Per-task aggregate caps — prevent runaway agent loops from filling the DB.
// Both env vars accept a positive integer; invalid / missing values fall back
// to the defaults. Per-project overrides (project.artifactCountCap and
// project.artifactBytesCap) take precedence over these module-level defaults.
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
const ARTIFACT_MAX_COUNT_PER_TASK = parsePositiveInt(
  process.env.ARTIFACT_MAX_COUNT_PER_TASK,
  100,
);
const ARTIFACT_MAX_TOTAL_BYTES_PER_TASK = parsePositiveInt(
  process.env.ARTIFACT_MAX_TOTAL_BYTES_PER_TASK,
  52_428_800, // 50 MiB
);
const ATTACHMENT_MAX_COUNT_PER_TASK = parsePositiveInt(
  process.env.ATTACHMENT_MAX_COUNT_PER_TASK,
  20,
);
const ATTACHMENT_MAX_TOTAL_BYTES_PER_TASK = parsePositiveInt(
  process.env.ATTACHMENT_MAX_TOTAL_BYTES_PER_TASK,
  52_428_800, // 50 MiB
);

const createArtifactSchema = z
  .object({
    type: z.enum(ARTIFACT_TYPES),
    name: z.string().min(1).max(255),
    description: z.string().max(1000).optional(),
    content: z.string().max(ARTIFACT_MAX_BYTES).optional(),
    // Cap URL length so a bogus multi-megabyte "url" string can't reach the DB.
    // 2048 matches the common browser cap for hyperlinks. httpUrl() allowlists
    // http(s): the artifact url is rendered as an <a href> in the UI, so a
    // javascript:/data: URL would be stored XSS (same class as the prUrl/attachment guards).
    url: httpUrl({ max: 2048 }).optional(),
    mimeType: z.string().max(255).optional(),
  })
  .refine((v) => Boolean(v.content) || Boolean(v.url), {
    message: "Either 'content' (inline payload) or 'url' (external pointer) must be provided",
    path: ["content"],
  });

// ── List tasks across all team-accessible projects ──────────────────────────
//
// Aggregation endpoint introduced 2026-05-03 to fix the home-page fan-out
// regression: the home dashboard previously made one HTTP request per
// project (`/projects/:id/tasks`), which after PR #217 added a third DB
// query to `hasProjectAccess` for per-project sharing grants meant a 40-
// project user incurred ~160 DB queries per home render, polled every 15s.
//
// Single-roundtrip alternative: server resolves accessible projects once,
// then issues a single `Task.findMany` keyed on `projectId IN (...)`. ACL
// is enforced at the project-resolution boundary; per-task access is
// implicitly correct because we only query within the resolved project
// set.
//
// Response shape co-locates the projects map so the client can decorate
// each task with its project name without a second roundtrip.
taskRouter.get("/teams/:teamId/tasks", async (c) => {
  const actor = c.get("actor") as Actor;
  const teamIdParam = c.req.param("teamId");

  const resolved = await resolveTeamId(actor, teamIdParam);
  if (!resolved.ok) {
    return c.json(resolveTeamIdErrorBody(resolved), resolved.status);
  }

  // Same access expansion as `/api/projects` (routes/projects.ts:80-118):
  // humans see team projects PLUS any project they have a per-project
  // grant on; agents stay team-scoped (their per-project access is
  // exercised through specific project IDs, not aggregations).
  const projects = await prisma.project.findMany({
    where:
      actor.type === "human"
        ? {
            OR: [
              { teamId: resolved.teamId },
              { projectMembers: { some: { userId: actor.userId } } },
            ],
          }
        : { teamId: resolved.teamId },
    // Stable order: matches /api/projects (createdAt desc) so callers
    // that pick projects[0] (e.g. home page boardHref CTA) see the same
    // first row across both endpoints.
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      teamId: true,
      name: true,
      slug: true,
    },
  });

  if (projects.length === 0) {
    return c.json({
      tasks: [],
      projects: [],
      counts: { open: 0, review: 0, done: 0, doneRecent: 0, doneOlder: 0, priority: 0, mine: 0, backlog: 0, total: 0 },
      filteredTotal: 0,
    });
  }

  const projectIds = projects.map((p) => p.id);
  const where: Record<string, unknown> = { projectId: { in: projectIds } };

  const statusFilter = c.req.query("status");
  if (statusFilter) {
    const parsed = statusFilter.split(",").map((s) => s.trim()).filter(Boolean);
    if (parsed.length > 0) where.status = { in: parsed };
  }

  const labelFilter = c.req.query("labels");
  if (labelFilter) {
    const parsed = labelFilter.split(",").map((l) => l.trim()).filter(Boolean);
    if (parsed.length > 0) where.labels = { hasSome: parsed };
  }

  const priorityFilter = c.req.query("priority");
  if (priorityFilter) {
    const parsed = priorityFilter
      .split(",")
      .map((p) => p.trim().toUpperCase())
      .filter((p) => p === "LOW" || p === "MEDIUM" || p === "HIGH" || p === "CRITICAL");
    if (parsed.length > 0) where.priority = { in: parsed };
  }

  // Recency window for the done view (Recent ≤14d vs Older >14d), applied as
  // an updatedAt boundary so the /tasks done scope can page recent vs older
  // completions server-side instead of client-slicing a capped fetch. `all`
  // (or absent) leaves the window open. Mirrors DONE_RECENT_DAYS on the
  // frontend (lib/dashboardPrefs.ts).
  const RECENT_DONE_DAYS = 14;
  const recency = c.req.query("recency");
  if (recency === "recent" || recency === "older") {
    const boundary = new Date(Date.now() - RECENT_DONE_DAYS * 24 * 60 * 60 * 1000);
    where.updatedAt = recency === "recent" ? { gte: boundary } : { lt: boundary };
  }

  // Single-project narrowing — only honoured for a project the actor can
  // already see, so the filter never widens access.
  const projectIdParam = c.req.query("projectId");
  if (projectIdParam && projectIds.includes(projectIdParam)) {
    where.projectId = projectIdParam;
  }

  // "Mine" = tasks claimed by the calling actor. Keys on actor.userId so the
  // row filter agrees with the team-wide `mine` count below (which uses the
  // same field) for every actor type.
  if (c.req.query("mine") === "1") {
    where.claimedByUserId = actor.userId;
  }

  // Search across the human-meaningful string fields. Labels match exactly
  // (clicking a label chip); the rest are case-insensitive substrings. The
  // `contains` values go through `escapeLikePattern` so `%` and `_` in the
  // query match literally instead of acting as SQL LIKE wildcards (Prisma
  // passes `contains` to LIKE unescaped).
  //
  // Task ids are plain-text lowercase UUIDs (no @db.Uuid cast, see
  // schema.prisma), so a query that looks like a hex/UUID fragment (see
  // ID_FRAGMENT_GATE, e.g. the 8-char short id shown in the UI) ALSO
  // matches as an id-prefix, OR'd onto the existing text clauses. This lets
  // an operator/agent paste a short id like "8f30a6f3" and find the task
  // even though that string never appears in the title. The id branch only
  // activates for hex/uuid-shaped queries and is always additive: it never
  // suppresses or replaces the title/description/externalRef/labels match,
  // so plain text search is unaffected.
  const q = c.req.query("q")?.trim();
  if (q) {
    const or: Prisma.TaskWhereInput[] = [
      { title: { contains: escapeLikePattern(q), mode: "insensitive" } },
      { description: { contains: escapeLikePattern(q), mode: "insensitive" } },
      { externalRef: { contains: escapeLikePattern(q), mode: "insensitive" } },
      { labels: { has: q } },
    ];
    const idQuery = normalizeIdQuery(q);
    if (ID_FRAGMENT_GATE.test(idQuery)) {
      or.push({ id: { startsWith: idQuery, mode: "insensitive" } });
    }
    where.OR = or;
  }

  // Hard cap to keep the response bounded even if a caller forgets a sane
  // limit. 500 is enough to feed the dashboard widgets' 10-row preview
  // each; the per-status `counts` block below carries the true totals so
  // the widget badges don't drift when a team's task volume crosses the
  // page size.
  const DEFAULT_LIMIT = 500;
  const HARD_MAX_LIMIT = 1000;
  const limitParam = c.req.query("limit");
  const limit = (() => {
    const n = limitParam ? parseInt(limitParam, 10) : DEFAULT_LIMIT;
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
    return Math.min(n, HARD_MAX_LIMIT);
  })();

  // Server-side pagination offset (the /tasks browser pages through the full
  // filtered set rather than slicing a single capped fetch client-side).
  const offsetParam = c.req.query("offset");
  const offset = (() => {
    const n = offsetParam ? parseInt(offsetParam, 10) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  })();

  // Column sort for the /tasks browser; defaults to most-recently-updated.
  // `project` sorts on the related project name, the rest are task columns.
  // Unknown columns fall back to the default.
  const SORT_FIELDS: Record<string, string> = {
    title: "title",
    status: "status",
    due: "dueAt",
    updated: "updatedAt",
    priority: "priority",
  };
  const orderBy = (() => {
    const raw = c.req.query("sort");
    if (!raw) return { updatedAt: "desc" } as Record<string, unknown>;
    const [col, dirRaw] = raw.split(":");
    const dir = dirRaw === "asc" ? "asc" : "desc";
    if (col === "project") return { project: { name: dir } } as Record<string, unknown>;
    const field = SORT_FIELDS[col ?? ""];
    return (field ? { [field]: dir } : { updatedAt: "desc" }) as Record<string, unknown>;
  })();

  // Counts are computed over the team's full task set, independent of the
  // ?status / ?priority / ?labels filter (which only narrows the row
  // slice). The home dashboard widgets need the team-wide totals; if we
  // applied the filter here, a `?status=done` call would zero out every
  // other widget's badge.
  const countWhere = { projectId: { in: projectIds } } as const;

  const doneBoundary = new Date(Date.now() - RECENT_DONE_DAYS * 24 * 60 * 60 * 1000);

  // "Done" and "not done" are the terminal states of each task's own workflow
  // (`done` in the built-in one), read once for the whole team.
  const workflowRows = await loadWorkflowRows(prisma, { projectId: { in: projectIds } });
  const terminalStatus = buildTaskStatusFilter(workflowRows, { kind: "terminal", match: "in" });
  const notTerminalStatus = buildTaskStatusFilter(workflowRows, { kind: "terminal", match: "notIn" });
  // "Active" (the home "Active" tile, `counts.open`): a state of the task's
  // own workflow that is neither terminal nor review-like, and never a
  // backlog draft or abandoned. The built-in four-state workflow answers
  // open + in_progress, so standard projects keep today's numbers.
  // Keep in sync with isActiveTask/activeStatusParam (home/widgetFilters.ts).
  const activeStatus = buildTaskStatusFilter(workflowRows, { kind: "active", match: "in" });

  const [tasks, filteredTotal, statusGroups, priorityCount, mineCount, doneRecent, doneOlder, activeCount] =
    await Promise.all([
      prisma.task.findMany({
        where,
        include: taskListInclude,
        orderBy,
        skip: offset,
        take: limit,
      }),
      // Total rows matching the active filter (status/recency/search/…) —
      // drives server-side pagination so the page count is exact rather than
      // bounded by the row-fetch cap.
      prisma.task.count({ where }),
      prisma.task.groupBy({
        by: ["status"],
        where: countWhere,
        _count: { _all: true },
      }),
      prisma.task.count({
        where: {
          ...countWhere,
          priority: { in: ["HIGH", "CRITICAL"] },
          // Actionable statuses only (no terminal state of the task's own
          // workflow, no abandoned or backlog draft); keep in sync with
          // isPriorityTask (home/widgetFilters.ts) and /tasks scope=priority.
          status: { notIn: ["backlog", "abandoned"] },
          AND: [notTerminalStatus],
        },
      }),
      prisma.task.count({
        where: {
          ...countWhere,
          claimedByUserId: actor.userId,
          AND: [notTerminalStatus],
        },
      }),
      // Team-wide done split at the 14-day window, so the home "Recently
      // Done" widget can label its two links authoritatively instead of
      // deriving the counts from a client-side slice.
      prisma.task.count({
        where: { ...countWhere, AND: [terminalStatus], updatedAt: { gte: doneBoundary } },
      }),
      prisma.task.count({
        where: { ...countWhere, AND: [terminalStatus], updatedAt: { lt: doneBoundary } },
      }),
      // Active tasks across the team's projects, each judged by its own
      // effective workflow (one query, same workflow rows as priorityCount).
      prisma.task.count({ where: { ...countWhere, AND: [activeStatus] } }),
    ]);

  const byStatus: Record<string, number> = Object.fromEntries(
    statusGroups.map((g) => [g.status, g._count._all]),
  );
  const counts = {
    // The API contract name for the team-wide active count stays `open`; the
    // number is workflow-derived (see activeStatus above), not the two
    // built-in status buckets, so a task in a custom work state counts.
    open: activeCount,
    review: byStatus.review ?? 0,
    // The two windows partition the terminal tasks, so their sum is the count.
    done: doneRecent + doneOlder,
    doneRecent,
    doneOlder,
    priority: priorityCount,
    mine: mineCount,
    // Agent-created tasks awaiting operator promotion; already present in
    // statusGroups since that groupBy is unfiltered by status.
    backlog: byStatus.backlog ?? 0,
    total: statusGroups.reduce((s, g) => s + g._count._all, 0),
  };

  const projectsAnnotated = projects.map((p) => ({
    id: p.id,
    name: p.name,
    slug: p.slug,
    accessSource:
      actor.type === "human" && p.teamId !== resolved.teamId
        ? ("project" as const)
        : ("team" as const),
  }));

  return c.json({ tasks, projects: projectsAnnotated, counts, filteredTotal });
});

// ── List tasks for a project ─────────────────────────────────────────────────

// Project-scoped task browser. Accepts CSV filters for status, priority,
// labels, plus `unclaimed` and `limit` for the browse case (CLI `tasks list
// --project`, MCP `project_tasks`). When `limit` is omitted the route stays
// unbounded so the frontend dashboard (which fetches every project task
// without query params) keeps working; when supplied, limit is clamped to a
// 500 ceiling.
// The status names the filter accepts are the project's workflow states plus
// backlog and abandoned (projectStatusFilterVocabulary), read once per request.
const PROJECT_TASK_PRIORITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;

function parseCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(",").map((v) => v.trim()).filter(Boolean);
}

// Sort direction for the two list/browse surfaces this task touches
// (`/tasks/claimable` and `/projects/:projectId/tasks` — task 14c947a7).
// `createdAt` is the only exposed sort key here — no other columns, unlike
// the generic `?sort=col:dir` on the `/teams/:teamId/tasks` aggregation
// route above. Returns `fallback` when the param is absent, and the literal
// string "invalid" when present but not one of the two accepted values, so
// callers 400 instead of silently coercing a typo'd value.
type SortDirection = "asc" | "desc";
function parseCreatedAtSort(
  raw: string | undefined,
  fallback: SortDirection,
): SortDirection | "invalid" {
  if (raw === undefined) return fallback;
  if (raw === "createdAt:asc") return "asc";
  if (raw === "createdAt:desc") return "desc";
  return "invalid";
}

taskRouter.get("/projects/:projectId/tasks", async (c) => {
  const actor = c.get("actor") as Actor;
  const projectId = c.req.param("projectId");

  if (!(await hasProjectAccess(actor, projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  const externalRefFilter = c.req.query("externalRef");
  // Hardened (task f84e58b4): reject rather than silently drop a filter
  // value over 255 chars. CreateTaskRequest.externalRef caps stored values
  // at 255 (docs.ts), so a longer filter could never match anything — the
  // old silent-drop fell through to the *unfiltered* project task list,
  // which looks identical to a filtered response to the caller. 400 is safe
  // for project-pilot's forge-import 409 lookup: it truncates its
  // externalRef key to 255 chars before querying (never sends >255).
  if (externalRefFilter !== undefined && externalRefFilter.length > 255) {
    return c.json(
      { error: "bad_request", message: "externalRef must be at most 255 characters" },
      400,
    );
  }
  const detail = c.req.query("detail");

  const statuses = parseCsv(c.req.query("status"));
  if (statuses.length > 0) {
    const allowedStatuses = await projectStatusFilterVocabulary(prisma, projectId);
    const invalidStatus = statuses.find((s) => !allowedStatuses.includes(s));
    if (invalidStatus) {
      return c.json(
        {
          error: "bad_request",
          message: `Invalid status '${invalidStatus}'. Expected one of: ${allowedStatuses.join(", ")}`,
        },
        400,
      );
    }
  }

  const priorities = parseCsv(c.req.query("priority"));
  const invalidPriority = priorities.find(
    (p) => !PROJECT_TASK_PRIORITIES.includes(p as (typeof PROJECT_TASK_PRIORITIES)[number]),
  );
  if (invalidPriority) {
    return c.json(
      {
        error: "bad_request",
        message: `Invalid priority '${invalidPriority}'. Expected one of: ${PROJECT_TASK_PRIORITIES.join(", ")}`,
      },
      400,
    );
  }

  const labels = parseCsv(c.req.query("labels"));
  const unclaimed = c.req.query("unclaimed") === "true";

  const rawLimit = c.req.query("limit");
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return c.json(
        { error: "bad_request", message: "limit must be a positive integer" },
        400,
      );
    }
    limit = Math.min(parsed, 500);
  }

  // `sort=createdAt:asc|desc` (task 14c947a7). Default stays `desc` — this
  // route's pre-existing, unchanged default — so browse callers (CLI `tasks
  // list --project`, MCP `project_tasks`) see the newest tasks first without
  // passing the param.
  const sortDir = parseCreatedAtSort(c.req.query("sort"), "desc");
  if (sortDir === "invalid") {
    return c.json(
      {
        error: "bad_request",
        message: "invalid sort; expected 'createdAt:asc' or 'createdAt:desc'",
      },
      400,
    );
  }

  // Cursor pagination: cursor = id of the last task from the previous page;
  // `skip: 1` excludes the cursor row itself (Prisma's cursor semantics
  // otherwise return that row again as the first result). createdAt is not
  // unique, so the compound orderBy below (createdAt, then id, both in the
  // same direction) is required for a stable seek across page boundaries —
  // without it, rows sharing a createdAt could be skipped or repeated.
  const cursor = c.req.query("cursor");

  const where: Record<string, unknown> = { projectId };
  if (labels.length > 0) {
    where.labels = { hasSome: labels };
  }
  if (externalRefFilter) {
    // Length already validated (<=255) above; anything longer 400'd already.
    where.externalRef = externalRefFilter;
  }
  if (statuses.length > 0) {
    where.status = { in: statuses };
  }
  if (priorities.length > 0) {
    where.priority = { in: priorities };
  }
  if (unclaimed) {
    // Unclaimed === no active claim by either actor type. Matches the way
    // `tasks pickup` decides whether a task is up for grabs.
    where.claimedByAgentId = null;
    where.claimedByUserId = null;
  }

  // Fetch one extra row past `limit` so nextCursor can say exactly whether
  // more rows exist, instead of only inferring it from a full page (task
  // e36696d7).
  const fetchTake = limit !== undefined ? limit + 1 : undefined;
  const tasks = await prisma.task.findMany({
    where,
    include: detail === "full" ? taskInclude : taskListInclude,
    orderBy: [{ createdAt: sortDir }, { id: sortDir }],
    ...(fetchTake !== undefined ? { take: fetchTake } : {}),
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  // hasMore is exact now: the lookahead row past `limit` came back or it
  // didn't. Trim it off before returning -- callers never see more than
  // `limit` rows, only an exact nextCursor derived from whether that extra
  // row existed.
  const hasMore = limit !== undefined && tasks.length > limit;
  if (hasMore) {
    tasks.length = limit as number;
  }
  const nextCursor = hasMore ? (tasks[tasks.length - 1] as { id: string }).id : null;
  return c.json({ tasks, nextCursor });
});

// ── Create task ───────────────────────────────────────────────────────────────

taskRouter.post(
  "/projects/:projectId/tasks",
  zValidate("json", createTaskSchema),
  async (c) => {
    const actor = c.get("actor") as Actor;
    const projectId = c.req.param("projectId");
    const body = c.req.valid("json");

    if (!(await hasProjectAccess(actor, projectId))) {
      return forbidden(c, "Access denied to this project");
    }

    // Agents need tasks:create scope
    if (actor.type === "agent" && !actor.scopes.includes("tasks:create")) {
      return forbidden(c, "Missing scope: tasks:create");
    }

    // Creating a task is a write. PROJECT_VIEWER is read-only and must not
    // create tasks. Agents are scope-gated above (tasks:create).
    if (!(await requireProjectWrite(actor, projectId))) {
      return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
    }

    // deliverableRepo re-points where ciGreen/prMerged are measured, so a
    // task created with it must come from a human project admin, the same
    // rule the PATCH lanes apply after create (an agent never names it, a
    // human needs the admin role). Any value counts, including the
    // project's own repo, and nothing is created on refusal.
    if (body.deliverableRepo !== undefined && !(await isProjectAdmin(actor, projectId))) {
      return forbidden(c, DELIVERABLE_REPO_CREATE_REFUSAL);
    }

    // An explicit status must be a state of the workflow the task will
    // follow (the pinned workflow, else the project default) or "backlog";
    // an unknown name is a 400 in the shape of a failed body validation.
    if (body.status !== undefined) {
      const statusError = statusInputError(
        await createStatusVocabulary(prisma, projectId, body.workflowId),
        body.status,
      );
      if (statusError) return c.json(statusInputErrorBody(statusError), 400);
    }

    // v1 backlog routing (hard rule, no config flag): every agent-created
    // task lands in `backlog` and waits for an operator to promote it — an
    // agent cannot create a directly-claimable task in v1. Reject an
    // explicit non-backlog status outright instead of silently downgrading
    // it, so the caller learns about the rule and the promote path rather
    // than getting a task in a status it never asked for. Human callers are
    // unaffected: their explicit status (or the effective workflow's initial
    // state default) passes through unchanged below.
    if (actor.type === "agent" && body.status !== undefined && body.status !== "backlog") {
      return c.json(
        {
          error: "backlog_routing_enforced",
          message:
            `Agent-created tasks are routed to "backlog" status in v1 and cannot be created directly as "${body.status}". Omit status (or pass status: "backlog") and have an operator promote the task once it is ready.`,
        },
        400,
      );
    }

    // Validate dependsOn before create: every blocker must exist in the same
    // project. A new task has no incoming edges yet, so no cycle is possible.
    if (body.dependsOn && body.dependsOn.length > 0) {
      const unique = Array.from(new Set(body.dependsOn));
      const blockers = await prisma.task.findMany({
        where: { id: { in: unique }, projectId },
        select: { id: true },
      });
      if (blockers.length !== unique.length) {
        const found = new Set(blockers.map((b) => b.id));
        const missing = unique.filter((id) => !found.has(id));
        return c.json(
          {
            error: "bad_request",
            message: "One or more dependsOn task IDs are missing or not in this project",
            missing,
          },
          400,
        );
      }
    }

    // Validate workflowId belongs to the same project as the task being
    // created. Without this, an agent with tasks:create scope could route a
    // task through a workflow UUID borrowed from a DIFFERENT project —
    // including a gate-relaxing template like release-ops-no-pr — bypassing
    // this project's branchPresent/prPresent preconditions (review finding
    // from task 5107416c). Same id+projectId filter style as the dependsOn
    // check above.
    if (body.workflowId) {
      const workflow = await prisma.workflow.findFirst({
        where: { id: body.workflowId, projectId },
        select: { id: true },
      });
      if (!workflow) {
        // Mirror the deliverableRepo audit below: a rejected cross-project
        // workflowId is a security-control denial and would otherwise be
        // invisible (no task row exists yet, so nothing else records the
        // attempt). See task 28bdcdfd.
        //
        // Ordering caveat: this check runs after zod validation and the
        // dependsOn blockers check above, both of which can 400 first and
        // return before this code is reached. This event therefore does
        // NOT fire on every request carrying a foreign workflowId — an
        // absence of this event is not evidence of an absence of attempts,
        // only that none got far enough to reach this check.
        void logAuditEvent({
          action: "task.workflow_id_rejected_cross_project",
          actorId: actor.type === "human" ? actor.userId : undefined,
          projectId,
          payload: {
            workflowId: body.workflowId,
            actorType: actor.type,
            agentTokenId: actor.type === "agent" ? actor.tokenId : null,
          },
        });
        return c.json(
          {
            error: "bad_request",
            message: "workflowId does not belong to this project",
          },
          400,
        );
      }
    }

    // A deliverableRepo needs the admin's own GitHub connection to read it, as
    // on PATCH. Asked last: a taken externalRef is answered before it, and the
    // unique index still decides at the insert.
    const externalRefTaken = () => conflict(c, `A task with externalRef "${body.externalRef}" already exists in this project`);
    await refuseUnstorableRef(prisma, projectId, body.externalRef);
    if ((await takenExternalRefs(prisma, projectId, [body])).size > 0) return externalRefTaken();
    const repoRefusal = await deliverableReposRefusal(c, actor.userId, [body]);
    if (repoRefusal) return repoRefusal;

    // No explicit status: start in the effective workflow's initial state
    // (pinned row, else project default, else built-in `open`). Resolved below
    // the workflowId check above, so a foreign pin is refused before this
    // route reads any workflow for its own.
    const initialStatus = await createInitialStatus(prisma, projectId, body.workflowId);
    const createStatus = actor.type === "agent" ? "backlog" : (body.status ?? initialStatus);

    let task;
    try {
      task = await prisma.task.create({
        data: {
          projectId,
          title: body.title,
          description: body.description,
          status: createStatus,
          priority: body.priority,
          workflowId: body.workflowId,
          dueAt: body.dueAt ? new Date(body.dueAt) : null,
          ...(body.templateData !== undefined ? { templateData: body.templateData } : {}),
          ...(body.externalRef !== undefined ? { externalRef: body.externalRef } : {}),
          ...(body.labels !== undefined ? { labels: body.labels } : {}),
          // An explicit debugFlavor opt-in/out is persisted into metadata at
          // create time. deriveDebugFlavor at task_pickup treats a pre-set
          // metadata.debugFlavor as authoritative (its isFresh branch), so
          // this skips the title/label heuristic.
          ...(body.debugFlavor !== undefined
            ? { metadata: { debugFlavor: body.debugFlavor } satisfies TaskMetadata }
            : {}),
          ...(body.dependsOn && body.dependsOn.length > 0
            ? { blockedBy: { connect: Array.from(new Set(body.dependsOn)).map((id) => ({ id })) } }
            : {}),
          ...(body.deliverableRepo !== undefined ? { deliverableRepo: body.deliverableRepo } : {}),
          createdByUserId: actor.type === "human" ? actor.userId : null,
          createdByAgentId: actor.type === "agent" ? actor.tokenId : null,
        },
        include: taskInclude,
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        return externalRefTaken();
      }
      throw e;
    }

    // Emit task_available signal when the task starts in its workflow's
    // initial state (claimable). A backlog task is not claimable yet — no
    // signal until an operator promotes it. For the built-in workflow the
    // initial state is `open`, so behaviour there is unchanged.
    if (createStatus === initialStatus) {
      const actorName = actor.type === "agent"
        ? (await prisma.agentToken.findUnique({ where: { id: actor.tokenId }, select: { name: true } }))?.name ?? "Agent"
        : (await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? "Human";
      void emitTaskAvailableSignal(task.id, projectId, actor.type, actorName);
    }

    // Audit the cross-repo override — only when actually set (create-time
    // absence is the common case and would drown the log).
    if (body.deliverableRepo) {
      void logAuditEvent({
        action: "task.deliverable_repo_set",
        actorId: actor.type === "human" ? actor.userId : undefined,
        projectId,
        taskId: task.id,
        payload: { deliverableRepo: body.deliverableRepo, actorType: actor.type, via: "create" },
      });
    }

    // Create-time confidence surfacing (scorer-v2 T4). INFORMATIONAL only — a low
    // score never blocks creation; the hard block stays at task_start and /claim.
    // Reuses the same calculateConfidence + deriveNextActions the claim gate uses
    // (one source), so what's-missing is consistent everywhere. UI rendering of
    // these findings is a follow-up (task 1a925647): the dashboard create form
    // still drives a stale client-side scorer, so consuming the server findings
    // there is tied to syncing the frontend scorer (91e0df67).
    //
    // Confidence is best-effort and must NEVER be the reason a create fails — the
    // task is already persisted above. If the project lookup throws, degrade to
    // defaults (threshold 60, no template; calculateConfidence is template-
    // independent) rather than 500 a successful creation.
    let projectConf:
      | {
          confidenceThreshold: number;
          taskTemplate: unknown;
          enforcementMode: string | null;
          taskTypeThresholds: unknown;
          // M3 (task 8e88cfc0, batch 18 review HIGH-1): opt-in risk-modifier
          // point config, same unvalidated Json read as taskTypeThresholds.
          // Threaded here so create-time surfacing reports the SAME final
          // effectiveThreshold + triggeredRiskModifiers as the claim gate's
          // 422 and GET /tasks/:id/instructions — previously this surface
          // reported the pre-modifier M2 base only, which could tell an
          // agent "80 passes" while the very next claim attempt blocked at
          // 90 (respec/create/422/instructions consistency).
          riskModifiers: unknown;
        }
      | null;
    try {
      projectConf = await prisma.project.findUnique({
        where: { id: projectId },
        select: {
          confidenceThreshold: true,
          taskTemplate: true,
          enforcementMode: true,
          taskTypeThresholds: true,
          riskModifiers: true,
        },
      });
    } catch {
      projectConf = null;
    }
    const tpl = projectConf?.taskTemplate as { fields?: TemplateFields } | null;
    const conf = calculateConfidence({
      title: task.title,
      description: task.description,
      templateData: task.templateData as TemplateData | null,
      templateFields: tpl?.fields ?? null,
    });
    // M2 (task b8629b99): layered threshold hierarchy, keyed on the EXPLICIT
    // taskType the scorer echoes as `conf.inferredTaskType`. A failed project
    // lookup above degrades `projectConf` to null, so both taskTypeThresholds
    // and confidenceThreshold read as undefined here — resolveEffectiveThreshold
    // falls all the way through to the global default (60), same as before.
    const { effectiveThreshold: baseThreshold, thresholdSource } = resolveEffectiveThreshold(
      conf.inferredTaskType,
      projectConf?.taskTypeThresholds,
      projectConf?.confidenceThreshold,
    );
    // M3 (task 8e88cfc0, batch 18 review HIGH-1): resolve the SAME risk
    // modifiers the claim gate does, against the just-created task's own
    // description + labels, and clamp through the SAME shared helper (MED-2)
    // — so this surface can never quote a different effectiveThreshold than
    // the 422/instructions surfaces would for the identical task.
    const { triggeredRiskModifiers, riskModifierPoints } = resolveTriggeredRiskModifiers(
      { description: task.description, labels: task.labels },
      projectConf?.riskModifiers,
    );
    const effectiveThreshold = combineEffectiveThreshold(baseThreshold, riskModifierPoints);
    const confidence = {
      score: conf.score,
      threshold: effectiveThreshold,
      effectiveThreshold,
      thresholdSource,
      triggeredRiskModifiers,
      // The effective mode tells the caller whether a `blocking` score will
      // actually be rejected at task_start or /claim (BLOCK) or is advisory
      // (OFF/WARN). Create stays informational regardless.
      enforcementMode: resolveEnforcementMode(projectConf ?? {}),
      blocking: conf.blocking,
      missing: conf.missing,
      findings: conf.findings,
      nextActions: deriveNextActions(conf.findings),
    };

    return c.json({ task, confidence }, 201);
  },
);

// ── Batch import tasks ──────────────────────────────────────────────────────

// Batch import deliberately drops `dependsOn`: the field references task IDs
// that the importer can't reasonably know up front, and the partial-failure
// semantics of import (per-row try/catch) don't compose cleanly with the
// "validate all blockers before any insert" rule of the single-create path.
// Set dependencies in a follow-up pass via /tasks/:id/dependencies.
export const importTaskSchema = createTaskSchema.omit({ workflowId: true, dependsOn: true }).extend({
  description: z.string().max(50_000).optional(),
});

export const batchImportSchema = z.object({
  tasks: z.array(importTaskSchema).min(1).max(200),
});

taskRouter.post(
  "/projects/:projectId/tasks/import",
  zValidate("json", batchImportSchema),
  async (c) => {
    const actor = c.get("actor") as Actor;
    const projectId = c.req.param("projectId");
    const body = c.req.valid("json");

    if (!(await hasProjectAccess(actor, projectId))) {
      return forbidden(c, "Access denied to this project");
    }

    if (actor.type === "agent" && !actor.scopes.includes("tasks:create")) {
      return forbidden(c, "Missing scope: tasks:create");
    }

    // Batch import creates tasks: a write. PROJECT_VIEWER is read-only and
    // must not import tasks. Agents are scope-gated above (tasks:create).
    if (!(await requireProjectWrite(actor, projectId))) {
      return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
    }

    // Same rule as single create: one item naming deliverableRepo from a
    // caller who is not a human project admin refuses the whole batch, with
    // nothing imported.
    if (
      body.tasks.some((item) => item.deliverableRepo !== undefined) &&
      !(await isProjectAdmin(actor, projectId))
    ) {
      return forbidden(c, DELIVERABLE_REPO_CREATE_REFUSAL);
    }

    // Every explicit status must be a state of the project's workflow (or
    // "backlog"); the batch carries no workflowId, so the project default
    // decides. One unknown name refuses the whole batch before any insert.
    if (body.tasks.some((item) => item.status !== undefined)) {
      const allowed = await createStatusVocabulary(prisma, projectId, undefined);
      for (let index = 0; index < body.tasks.length; index++) {
        const status = body.tasks[index]!.status;
        const statusError = status === undefined ? null : statusInputError(allowed, status);
        if (statusError) return c.json(statusInputErrorBody(statusError, ["tasks", index]), 400);
      }
    }

    // Deduplicate within the batch itself (keep first occurrence)
    const seenRefs = new Set<string>();
    const dedupedItems: typeof body.tasks = [];
    const inBatchDupes: string[] = [];

    for (const item of body.tasks) {
      if (item.externalRef) {
        if (seenRefs.has(item.externalRef)) {
          inBatchDupes.push(item.externalRef);
          continue;
        }
        seenRefs.add(item.externalRef);
      }
      dedupedItems.push(item);
    }

    // v1 backlog routing (mirrors the single-create guard above): this batch
    // path had its own copy of the create logic and let an agent import
    // items straight into an explicit non-backlog status. Reject the whole
    // batch upfront, before any insert, rather than partially importing —
    // consistent with the single-create route's pre-insert 400, and
    // distinct from the per-item P2002/skip handling below (a DB-level
    // conflict on individual rows, not a routing-rule violation on the
    // request itself).
    if (actor.type === "agent") {
      const badIndex = dedupedItems.findIndex(
        (item) => item.status !== undefined && item.status !== "backlog",
      );
      if (badIndex !== -1) {
        const badItem = dedupedItems[badIndex];
        // Identify the offending item by externalRef (if present) or title,
        // not by its index into dedupedItems: that array has already had
        // in-batch externalRef duplicates spliced out, so its index no
        // longer lines up with the caller's original request payload and
        // would point at the wrong item.
        const badItemLabel = badItem.externalRef ?? badItem.title;
        return c.json(
          {
            error: "backlog_routing_enforced",
            message:
              `Agent-created tasks are routed to "backlog" status in v1 and cannot be created directly as "${badItem.status}" (item "${badItemLabel}"). Omit status (or pass status: "backlog") and have an operator promote tasks once they are ready.`,
          },
          400,
        );
      }
    }

    // Bounds the GitHub calls one request makes, so it comes before the first.
    const limitRefusal = importRepositoryLimitRefusal(c, body.tasks);
    if (limitRefusal) return limitRefusal;

    // Single create's repository check over the items that would be inserted: a
    // repeat within the batch and a stored externalRef are only skipped, so
    // they are not asked about. One repository the admin cannot read refuses
    // the batch before any insert.
    const taken = await takenExternalRefs(prisma, projectId, dedupedItems);
    const inserted = dedupedItems.filter((item) => !(item.externalRef && taken.has(item.externalRef)));
    const repoRefusal = await deliverableReposRefusal(c, actor.userId, inserted);
    if (repoRefusal) return repoRefusal;

    const created: Array<{ index: number; id: string }> = [];
    const skipped: string[] = [...inBatchDupes];
    const errors: Array<{ index: number; error: string }> = [];

    const actorName = actor.type === "agent"
      ? (await prisma.agentToken.findUnique({ where: { id: actor.tokenId }, select: { name: true } }))?.name ?? "Agent"
      : (await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? "Human";

    // The batch carries no workflowId, so rows without a status start in the
    // project default workflow's initial state (built-in `open` when none).
    const initialStatus = await createInitialStatus(prisma, projectId, undefined);

    for (let i = 0; i < dedupedItems.length; i++) {
      const item = dedupedItems[i];

      // Left out of the repository check above, so never inserted, even if the
      // stored task is gone by now.
      if (item.externalRef && taken.has(item.externalRef)) {
        skipped.push(item.externalRef);
        continue;
      }

      // Same actor-based routing as single-create: an agent's item is always
      // forced to backlog (the upfront check above already rejected any
      // explicit non-backlog status), a human's explicit status or the
      // initial-state default passes through unchanged.
      const itemCreateStatus = actor.type === "agent" ? "backlog" : (item.status ?? initialStatus);

      try {
        const task = await prisma.task.create({
          data: {
            projectId,
            title: item.title,
            description: item.description,
            status: itemCreateStatus,
            priority: item.priority,
            dueAt: item.dueAt ? new Date(item.dueAt) : null,
            ...(item.externalRef !== undefined ? { externalRef: item.externalRef } : {}),
            ...(item.labels !== undefined ? { labels: item.labels } : {}),
            ...(item.templateData !== undefined ? { templateData: item.templateData } : {}),
            ...(item.debugFlavor !== undefined
              ? { metadata: { debugFlavor: item.debugFlavor } satisfies TaskMetadata }
              : {}),
            ...(item.deliverableRepo !== undefined ? { deliverableRepo: item.deliverableRepo } : {}),
            createdByUserId: actor.type === "human" ? actor.userId : null,
            createdByAgentId: actor.type === "agent" ? actor.tokenId : null,
          },
        });
        created.push({ index: i, id: task.id });

        // Emit signal so agents discover imported tasks. A backlog task is
        // not claimable yet — no signal until an operator promotes it. The
        // claimable start is the initial state resolved above.
        if (itemCreateStatus === initialStatus) {
          void emitTaskAvailableSignal(task.id, projectId, actor.type, actorName);
        }

        // Audit log
        void logAuditEvent({
          projectId,
          taskId: task.id,
          actorId: actor.type === "human" ? actor.userId : undefined,
          action: "task.imported",
          payload: { externalRef: item.externalRef ?? null, source: "batch_import" },
        });
        if (item.deliverableRepo) {
          void logAuditEvent({
            action: "task.deliverable_repo_set",
            actorId: actor.type === "human" ? actor.userId : undefined,
            projectId,
            taskId: task.id,
            payload: { deliverableRepo: item.deliverableRepo, actorType: actor.type, via: "batch_import" },
          });
        }
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
          skipped.push(item.externalRef ?? item.title);
        } else {
          errors.push({ index: i, error: "Internal error" });
        }
      }
    }

    const statusCode = created.length > 0 ? 201 : errors.length > 0 ? 422 : 200;

    return c.json({
      created: created.length,
      skipped: skipped.length,
      failed: errors.length,
      ids: created,
      skippedRefs: skipped,
      errors,
    }, statusCode);
  },
);

// ── List claimable tasks ─────────────────────────────────────────────────────
//
// Despite the URL, this endpoint doubles as the general task-search verb the
// MCP `tasks_list` tool dispatches to. With no query parameters it preserves
// the original behaviour (status=open, unclaimed, scoped to the actor's team
// or an explicit projectId). Pass `status` or `claimedByAgentId` to broaden
// the search across already-claimed/in-progress/done/backlog tasks -- an
// explicit `status=backlog` (or a list including it) is search-only and
// carries no claim eligibility of its own (D18 revision, see
// the status check below).
//
// `verbose=false` (the default) returns a SUMMARY projection without the
// long-form `description`, `comments`, `attachments`, or `artifacts`. The
// untruncated description column dominates the byte budget of the full
// `taskInclude`, and the MCP harness saves any tool result over its token
// limit to a side file — defaulting to summary keeps the natural call shape
// inside the agent's context window. Set `verbose=true` to opt into the full
// response.

// "backlog" is accepted here (D18 revision) purely as an *explicit-search*
// value: isExplicitSearch below only ever sets `where.status` from a passed
// `status` list, never the implicit "status=open, unclaimed" default that
// answers "what can I claim right now?". Including "backlog" in this array
// therefore does not change what the no-params call returns, and does not
// touch claim eligibility -- a backlog task found this way is still 403
// backlog_not_promoted at `/tasks/:id/start` until a human promotes it. This
// only makes backlog tasks reachable by the CLI's id-prefix search pool
// (cli/src/api.ts's searchTaskPool), which was previously unable to find
// them at all short of a full UUID.
// The accepted names are the workflow states of the searched project (or team)
// plus backlog and abandoned (projectStatusFilterVocabulary /
// teamStatusFilterVocabulary), read after the scope is resolved.
const CLAIMABLE_VALID_PRIORITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;

const claimableSummarySelect = {
  id: true,
  projectId: true,
  title: true,
  status: true,
  priority: true,
  labels: true,
  claimedByAgentId: true,
  claimedByUserId: true,
  reviewClaimedByAgentId: true,
  reviewClaimedByUserId: true,
  branchName: true,
  prUrl: true,
  prNumber: true,
  dueAt: true,
  createdAt: true,
  updatedAt: true,
  project: { select: { id: true, name: true, slug: true } },
} as const;

function parseCsvParam(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw === "") return undefined;
  const items = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  return items.length > 0 ? items : undefined;
}

taskRouter.get("/tasks/claimable", async (c) => {
  const actor = c.get("actor") as Actor;
  const projectId = c.req.query("projectId");
  const teamIdQuery = c.req.query("teamId");
  const limitRaw = c.req.query("limit");
  const verboseRaw = c.req.query("verbose");
  const statusRaw = c.req.query("status");
  const priorityRaw = c.req.query("priority");
  const labelsRaw = c.req.query("labels");
  const claimedByAgentIdRaw = c.req.query("claimedByAgentId");

  const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : 25;
  // Out-of-range values clamp (above 200 -> 200, below 1 -> 1); only an absent,
  // empty or non-numeric value falls back to the default page size.
  const limit = Number.isNaN(parsedLimit)
    ? 25
    : parsedLimit > 200
      ? 200
      : parsedLimit < 1
        ? 1
        : parsedLimit;

  const verbose = verboseRaw === "true" || verboseRaw === "1";

  // `sort=createdAt:asc|desc` (task 14c947a7). Default stays `asc` — this
  // endpoint's pre-existing, API-level default — for backward compatibility.
  // The MCP `tasks_list` tool documents/defaults to `createdAt:desc` at the
  // tool layer for the "N newest open tasks in one call" browse case.
  const sortDir = parseCreatedAtSort(c.req.query("sort"), "asc");
  if (sortDir === "invalid") {
    return c.json(
      {
        error: "bad_request",
        message: "invalid sort; expected 'createdAt:asc' or 'createdAt:desc'",
      },
      400,
    );
  }
  // Compound orderBy — createdAt is not unique, so pair it with `id` (same
  // direction) as a tiebreaker for a stable cursor seek across page
  // boundaries. See the project-browse route above for the same rationale.
  const orderBy = [{ createdAt: sortDir }, { id: sortDir }];

  // Cursor pagination: cursor = id of the last task from the previous page;
  // `skip: 1` excludes the cursor row itself.
  const cursorRaw = c.req.query("cursor");

  const statusList = parseCsvParam(statusRaw);

  const priorityList = parseCsvParam(priorityRaw);
  if (priorityList) {
    for (const p of priorityList) {
      if (!(CLAIMABLE_VALID_PRIORITIES as readonly string[]).includes(p)) {
        return c.json(
          {
            error: "bad_request",
            message: `invalid priority: ${p}; must be one of ${CLAIMABLE_VALID_PRIORITIES.join(", ")}`,
          },
          400,
        );
      }
    }
  }

  const labelsList = parseCsvParam(labelsRaw);

  let claimedByAgentId: string | undefined;
  if (claimedByAgentIdRaw === "me") {
    if (actor.type !== "agent") {
      return c.json(
        {
          error: "bad_request",
          message: 'claimedByAgentId="me" is only supported for agent actors',
        },
        400,
      );
    }
    claimedByAgentId = actor.tokenId;
  } else if (claimedByAgentIdRaw) {
    claimedByAgentId = claimedByAgentIdRaw;
  }

  // The caller is doing an explicit search (rather than the legacy "what can
  // I claim right now?" call) once they pass `status` or `claimedByAgentId`.
  // In that mode we drop the implicit "status=open + null-claim" default so
  // already-claimed and in-progress/review/done tasks are reachable.
  //
  // Key on the *parsed* values so a stray empty query (`?claimedByAgentId=`,
  // `?status=`) does not flip the heuristic without actually narrowing the
  // search — that would broaden the response to every team task.
  const isExplicitSearch = statusList !== undefined || claimedByAgentId !== undefined;

  const where: Prisma.TaskWhereInput = {};

  if (isExplicitSearch) {
    if (statusList) {
      where.status = statusList.length === 1 ? statusList[0] : { in: statusList };
    }
    if (claimedByAgentId) {
      where.claimedByAgentId = claimedByAgentId;
    }
  } else {
    where.status = "open";
    where.claimedByUserId = null;
    where.claimedByAgentId = null;
  }

  if (priorityList) {
    // Values are validated against CLAIMABLE_VALID_PRIORITIES above, so this
    // narrow type cast is safe at runtime.
    const priorities = priorityList as ("LOW" | "MEDIUM" | "HIGH" | "CRITICAL")[];
    where.priority = priorities.length === 1 ? priorities[0] : { in: priorities };
  }
  if (labelsList) {
    where.labels = { hasEvery: labelsList };
  }

  // The status names are checked once the scope is known and the caller is
  // allowed into it, so a caller without access learns nothing about the
  // workflow vocabulary of the project or team from the 400.
  const checkStatusList = async (allowed: () => Promise<string[]>) => {
    if (!statusList) return null;
    const names = await allowed();
    const invalid = statusList.find((s) => !names.includes(s));
    return invalid === undefined
      ? null
      : c.json(
          {
            error: "bad_request",
            message: `invalid status: ${invalid}; must be one of ${names.join(", ")}`,
          },
          400,
        );
  };

  if (projectId) {
    if (!(await hasProjectAccess(actor, projectId))) {
      return forbidden(c, "Access denied to this project");
    }
    const invalid = await checkStatusList(() => projectStatusFilterVocabulary(prisma, projectId));
    if (invalid) return invalid;
    where.projectId = projectId;
  } else {
    // No projectId → scope by team. resolveTeamId handles agent (implicit from
    // token), human with explicit teamId (membership-checked), and human with
    // no teamId (defaults to sole membership; 400 if ambiguous).
    const resolved = await resolveTeamId(actor, teamIdQuery);
    if (!resolved.ok) {
      return c.json(
        resolveTeamIdErrorBody(resolved),
        resolved.status,
      );
    }
    const invalid = await checkStatusList(() => teamStatusFilterVocabulary(prisma, resolved.teamId));
    if (invalid) return invalid;
    where.project = { teamId: resolved.teamId };
  }

  // Fetch one row past `limit` (the page size defaults to 25) so the response
  // can say exactly whether more rows exist, mirroring the project-browse
  // route above. Without the look-ahead row a capped page was
  // indistinguishable from a complete one.
  const fetched = verbose
    ? await prisma.task.findMany({
        where,
        orderBy,
        take: limit + 1,
        ...(cursorRaw ? { cursor: { id: cursorRaw }, skip: 1 } : {}),
        include: {
          ...taskInclude,
          project: { select: { id: true, name: true, slug: true } },
        },
      })
    : await prisma.task.findMany({
        where,
        orderBy,
        take: limit + 1,
        ...(cursorRaw ? { cursor: { id: cursorRaw }, skip: 1 } : {}),
        select: claimableSummarySelect,
      });

  // `truncated` is exact: true only when the look-ahead row came back, i.e.
  // more rows exist after this page. `nextCursor` is the last returned row's
  // id in that case and null on the last page, so a page whose length merely
  // equals `limit` is never misread as capped.
  const truncated = fetched.length > limit;
  const tasks = truncated ? fetched.slice(0, limit) : fetched;
  const nextCursor = truncated ? (tasks[tasks.length - 1] as { id: string }).id : null;

  return c.json({ tasks, nextCursor, truncated });
});

// Best-effort attempt to recover Phase 2 session fields from previously
// persisted `groundingSessionState`. The wrapper's session shape uses
// snake_case (id / current_phase / mandatory_sequence / active_guardrails).
// If the stored blob doesn't match that shape we return null and the
// caller falls back to the Phase 1 advisory hint.
function reconstructSessionFromMetadata(
  meta: TaskMetadata,
): GroundingStartResult | null {
  if (!meta.groundingSessionId) return null;
  const state = meta.groundingSessionState;
  if (state && typeof state === "object" && !Array.isArray(state)) {
    const s = state as Record<string, unknown>;
    const currentPhase = typeof s.current_phase === "string" ? s.current_phase : null;
    const mandatorySequence = Array.isArray(s.mandatory_sequence)
      ? s.mandatory_sequence.filter((v): v is string => typeof v === "string")
      : null;
    const activeGuardrails = Array.isArray(s.active_guardrails)
      ? s.active_guardrails.filter((v): v is string => typeof v === "string")
      : null;
    if (currentPhase && mandatorySequence && activeGuardrails) {
      return {
        sessionId: meta.groundingSessionId,
        currentPhase,
        mandatorySequence,
        activeGuardrails,
        sessionState: state,
      };
    }
  }
  return null;
}

// Derive the debug-flavor for a task. No DB write; callers persist
// `mergedMetadata` either via a dedicated update (pickup) or by folding it
// into the same update they were already going to issue (start).
//
// `isFresh` distinguishes "we just classified this task" from "the flag was
// already set" so callers can skip the metadata write on subsequent calls.
//
// Phase 2: when an optional `client` is provided AND this is a fresh
// debug-flavored task, the function calls `client.start(...)` to spin up a
// grounding session. The session fields land in `mergedMetadata` (so a
// future request reconstructs the same hint) and on the returned
// `groundingHint`. Any failure (client returns null, throws, etc.) collapses
// to the Phase 1 advisory hint without blocking pickup.
async function deriveDebugFlavor<T extends {
  id: string;
  title: string;
  description: string | null;
  labels: string[] | null;
  metadata: unknown;
  project: { slug: string };
}>(
  task: T,
  routeContext: GroundingRouteContext,
  client?: GroundingClient,
  forceReclassify?: boolean,
): Promise<{
  debugFlavor: boolean;
  isFresh: boolean;
  // True only when forceReclassify=true AND the persisted debugFlavor value
  // was already set AND the classifier produces a different result. Callers
  // use this to emit the task.debugFlavor.reclassified audit event.
  reclassified: boolean;
  mergedMetadata: TaskMetadata;
  groundingHint: GroundingHint | ExternalGroundingHint | null;
}> {
  const meta = readMetadata(task.metadata);
  const isFresh = meta.debugFlavor === undefined;
  // When forceReclassify=true we re-run the classifier regardless of whether
  // the flag was already persisted, bypassing the isFresh guard.
  const debugFlavor = isFresh || forceReclassify
    ? detectDebugFlavor({
        title: task.title,
        description: task.description,
        labels: task.labels,
      })
    : meta.debugFlavor === true;

  // reclassified: the persisted value was defined, the caller requested a
  // re-run, and the result is different from what was stored.
  const reclassified = !isFresh && forceReclassify === true && meta.debugFlavor !== debugFlavor;

  const mergedMetadata: TaskMetadata = { ...meta, debugFlavor };
  // When the flag flips from true → false under a forced reclassification,
  // the grounding session state is no longer relevant — clear it.
  if (reclassified && !debugFlavor) {
    delete mergedMetadata.groundingSessionState;
    delete mergedMetadata.groundingSessionId;
  }

  // External enrollment is authoritative. It deliberately precedes the
  // debug-flavor return so an externally provisioned task always receives the
  // REST attempt guidance, including a task whose old metadata says
  // `debugFlavor: false`. Do not reconstruct, persist, or create a local
  // wrapper session for this lane.
  if (routeContext.mode === "EXTERNAL_V1") {
    return {
      debugFlavor,
      isFresh,
      reclassified,
      mergedMetadata,
      groundingHint: buildExternalGroundingHint(task.id),
    };
  }

  if (!debugFlavor) {
    return { debugFlavor, isFresh, reclassified, mergedMetadata, groundingHint: null };
  }

  // Idempotent path: a session was already started on a prior request.
  // Reconstruct the hint from the persisted state if possible, else fall
  // back to the advisory hint. Either way: no second client.start call.
  if (meta.groundingSessionId !== undefined) {
    const reconstructed = reconstructSessionFromMetadata(meta);
    if (reconstructed) {
      return {
        debugFlavor,
        isFresh,
        reclassified,
        mergedMetadata,
        groundingHint: buildGroundingHintWithSession(task, reconstructed),
      };
    }
    return {
      debugFlavor,
      isFresh,
      reclassified,
      mergedMetadata,
      groundingHint: buildGroundingHint(task),
    };
  }

  // Fresh debug-flavored task, no stored session: try to start one.
  if (client) {
    const session = await client.start({
      keyword: task.project.slug,
      problem: task.title,
      taskId: task.id,
      projectSlug: task.project.slug,
    });
    if (session) {
      mergedMetadata.groundingSessionId = session.sessionId;
      mergedMetadata.groundingSessionState = session.sessionState;
      return {
        debugFlavor,
        isFresh,
        reclassified,
        mergedMetadata,
        groundingHint: buildGroundingHintWithSession(task, session),
      };
    }
  }

  // No client provided, or client returned null: Phase 1 advisory hint.
  return {
    debugFlavor,
    isFresh,
    reclassified,
    mergedMetadata,
    groundingHint: buildGroundingHint(task),
  };
}

// ── Agent pickup (v2 MCP) ────────────────────────────────────────────────────
//
// Single "what should I do next?" endpoint for the v2 MCP surface. Resolution:
//   1. Pending signals for this agent → return the oldest, ack it atomically
//   2. Tasks in a review state with a free review-claim, whoever created them
//   3. Claimable tasks in status `open`, not blocked, in authorized projects,
//      skipping one whose review lock the caller holds when the project's
//      distinct-reviewer rule bars the holder from the work claim, and one
//      whose workflow has no start edge that leaves the task unfinished
//   4. Nothing → idle
//
// Hard-limit: agents with an active author-claim OR review-claim are rejected
// upfront. Parallelism is achieved by using multiple agent identities.
//
// See ADR 0008.

taskRouter.post("/tasks/pickup", async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent" && !actor.scopes.includes("tasks:read")) {
    return forbidden(c, "Missing scope: tasks:read");
  }

  // Hard-limit: reject if the agent already holds any active claim
  if (actor.type === "agent") {
    const existing = await findActiveAgentClaim(prisma, actor.tokenId);
    if (existing) {
      const role = existing.reviewClaimedByAgentId === actor.tokenId ? "reviewer" : "author";
      return c.json(
        {
          error: "already_claimed",
          message:
            "You already hold an active claim. Call task_finish or task_abandon on it before picking up new work. A caller without write access to its project hands it back with POST /api/tasks/:id/release (work claim) or /review/release (review claim).",
          activeClaim: { taskId: existing.id, title: existing.title, role },
        },
        409,
      );
    }
  }

  // The workflow rows of the caller's scope, read once for the filters below:
  // the signal staleness check, the review pool and the blocker checks each
  // judge a task's status by its OWN workflow (see workflow-status-filter.ts).
  // An agent's tasks are its team's; a human only reads its own signals, so
  // its scope is the projects of the tasks those signals point at.
  const workflowRows = await loadWorkflowRows(
    prisma,
    actor.type === "agent"
      ? { project: { teamId: actor.teamId } }
      : {
          project: {
            tasks: { some: { signals: { some: { acknowledgedAt: null, recipientUserId: actor.userId } } } },
          },
        },
  );
  const taskNotTerminal = buildTaskStatusFilter(workflowRows, { kind: "terminal", match: "notIn" });
  // A blocker no longer holds a dependent back once it is abandoned or in a
  // terminal state of its own workflow.
  const noUnresolvedBlocker: Prisma.TaskWhereInput = {
    blockedBy: { none: { status: { not: ABANDONED_STATUS }, AND: [taskNotTerminal] } },
  };

  // ── 1. Signals ────────────────────────────────────────────────────────────
  // Defense-in-depth: only `review_needed` / `task_available`
  // become stale when the task lands on a terminal state — those ask the recipient to
  // DO something ("pick this up", "review this") that no longer applies.
  // `task_approved`, `changes_requested`, `task_force_transitioned` are
  // *outcome notifications* emitted against tasks that are already terminal
  // by design; they must survive to reach the claimant's queue.
  const signal = await prisma.signal.findFirst({
    where: {
      acknowledgedAt: null,
      OR: [
        { type: { notIn: STALE_WHEN_DONE } },
        { task: taskNotTerminal },
      ],
      ...(actor.type === "agent"
        ? { recipientAgentId: actor.tokenId }
        : { recipientUserId: actor.userId }),
    },
    orderBy: { createdAt: "asc" },
  });
  if (signal) {
    // Immediate ack: the signal is delivered as part of this response. If the
    // agent crashes between receiving and acting on it, the operator must
    // resend — at-most-once is acceptable here.
    await prisma.signal.update({
      where: { id: signal.id },
      data: { acknowledgedAt: new Date() },
    });
    return c.json({ kind: "signal", signal });
  }

  // Team scope for both review and work lookups
  const teamFilter =
    actor.type === "agent"
      ? { project: { teamId: actor.teamId } }
      : undefined;

  // For humans hitting this endpoint directly without a teamId we can't
  // resolve a scope — agents are the primary audience, humans should use the
  // REST list endpoints. Reject the human fallback for now.
  if (actor.type !== "agent") {
    return c.json(
      { error: "bad_request", message: "task_pickup is agent-only; use /tasks/claimable for human flows" },
      400,
    );
  }

  // ── 2. Review pickup ──────────────────────────────────────────────────────
  // Excludes a task with a live merge reservation (the review claim of task_start
  // answers 409 on it), none on who created the task. Also excluded is a task
  // whose review claim task_start refuses the caller under the project's
  // distinct-reviewer rule: one the caller worked on, or one without any known
  // worker. Offering it would loop pickup -> 403. As in the work pool below, the
  // query narrows to the candidates and the shared gate decides per project.
  const reviewPool: Prisma.TaskWhereInput = {
    AND: [buildTaskStatusFilter(workflowRows, { kind: "review", match: "in" })],
    reviewClaimedByAgentId: null,
    reviewClaimedByUserId: null,
    ...teamFilter,
  };
  const reviewCandidates = await prisma.task.findMany({
    where: {
      ...reviewPool,
      OR: [
        { workActors: { has: workActorEntry(actor) } },
        { workActors: { isEmpty: true }, claimedByAgentId: null, claimedByUserId: null },
      ],
    },
    select: {
      id: true,
      workActors: true,
      claimedByUserId: true,
      claimedByAgentId: true,
      reviewClaimedByUserId: true,
      reviewClaimedByAgentId: true,
      project: { select: { governanceMode: true, soloMode: true, requireDistinctReviewer: true } },
    },
  });
  const unreviewableIds = reviewCandidates
    .filter((t) => !checkDistinctReviewerGate(t, actor, t.project).allowed)
    .map((t) => t.id);
  const reviewTask = await prisma.task.findFirst({
    where: withNoLiveMergeReservation({
      ...(unreviewableIds.length > 0 ? { id: { notIn: unreviewableIds } } : {}),
      ...reviewPool,
      ...noUnresolvedBlocker,
    }),
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
    include: {
      ...taskInclude,
      project: { select: { id: true, name: true, slug: true } },
    },
  });
  if (reviewTask) {
    const presentation = await presentGroundingRouteContext(prisma, {
      taskId: reviewTask.id,
      projectId: reviewTask.projectId,
      present: async (lockedTask, routeContext) => routeContext.mode === "EXTERNAL_V1"
        ? buildExternalGroundingHint(lockedTask.id, "approve")
        : null,
    });
    return c.json({
      kind: "review",
      task: reviewTask,
      ...(presentation.value ? { groundingHint: presentation.value } : {}),
    });
  }

  // ── 3. Work pickup ────────────────────────────────────────────────────────
  // Skip open tasks whose review lock the caller holds when the project's
  // distinct-reviewer rule bars the reviewer from the work claim: task_start
  // answers 409 on them, so offering one would loop pickup -> 409. The shape
  // (review lock left behind on an open task) is rare, so the candidates are
  // few; the shared predicate decides per project, then the pool query below
  // excludes the ids. A task whose own workflow gives a work start nowhere to
  // go (`workStartTarget`) is left out too: task_start refuses it, and offering
  // it would hide every later task behind it.
  const ownReviewLocked = await prisma.task.findMany({
    where: {
      status: "open",
      claimedByAgentId: null,
      claimedByUserId: null,
      reviewClaimedByAgentId: actor.tokenId,
      ...teamFilter,
    },
    select: {
      id: true,
      workActors: true,
      claimedByUserId: true,
      claimedByAgentId: true,
      reviewClaimedByUserId: true,
      reviewClaimedByAgentId: true,
      project: { select: { governanceMode: true, soloMode: true, requireDistinctReviewer: true } },
    },
  });
  const ownReviewBlockedIds = ownReviewLocked
    .filter((t) => reviewHolderBlockedFromWorkClaim(t, actor, t.project))
    .map((t) => t.id);
  const workTask = await prisma.task.findFirst({
    where: {
      ...(ownReviewBlockedIds.length > 0 ? { id: { notIn: ownReviewBlockedIds } } : {}),
      // This literal IS the v1 backlog gate: task_pickup's work-pool query
      // must never surface a "backlog" task (it awaits operator promotion —
      // see backlog_not_promoted at /tasks/:id/start). A future
      // generalization to per-workflow initial states (e.g. `status: {
      // in: initialStates }`) MUST keep excluding "backlog" explicitly —
      // widening this to cover custom initial states without also excluding
      // "backlog" would silently reopen the pre-promotion escape this gate
      // closes.
      status: "open",
      claimedByAgentId: null,
      claimedByUserId: null,
      ...teamFilter,
      ...noUnresolvedBlocker,
      AND: [buildWorkStartableFilter(workflowRows)],
    },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
    include: {
      ...taskInclude,
      project: { select: { id: true, name: true, slug: true } },
    },
  });
  if (workTask) {
    // ?reclassify=true opt-in: re-run the classifier regardless of whether
    // debugFlavor is already persisted and write the result unconditionally.
    const reclassify = c.req.query("reclassify") === "true";
    const presentation = await presentGroundingRouteContext(prisma, {
      taskId: workTask.id,
      projectId: workTask.projectId,

      present: (lockedTask, routeContext) => deriveDebugFlavor(
        lockedTask,
        routeContext,
        routeContext.mode === "EXTERNAL_V1" || routeContext.mode === "OFF"
          ? undefined
          : getGroundingClient(),
        reclassify,
      ),
      persist: async (db, lockedTask, flavor) => {
        if (flavor.isFresh || reclassify) {
          await db.task.update({
            where: { id: lockedTask.id },
            data: { metadata: flavor.mergedMetadata as Prisma.InputJsonValue },
          });
        }
      },
    });
    const { reclassified, mergedMetadata, groundingHint } = presentation.value;
    if (reclassified) {
      void logAuditEvent({
        action: "task.debugFlavor.reclassified",
        projectId: workTask.projectId,
        taskId: workTask.id,
        payload: {
          via: "task_pickup",
          debugFlavor: mergedMetadata.debugFlavor,
        },
      });
    }
    return c.json({
      kind: "work",
      task: { ...workTask, metadata: mergedMetadata },
      ...(groundingHint ? { groundingHint } : {}),
    });
  }

  // ── 4. Idle ───────────────────────────────────────────────────────────────
  return c.json({ kind: "idle" });
});

// ── Shared decisions of a status change ──────────────────────────────────────
//
// Leaving the initial state and finishing a work stage are each decided in one
// place, so an agent gets the same answer from a v2 verb and from /transition:
//
//   - work start: `refuseAgentStart`, `decideWorkStart` and the claim write
//     `claimAndStart`, called by /start and, for agents, /transition. The
//     deprecated /claim calls `refuseAgentStart` and `decideWorkStart` and
//     keeps its own claim write.
//   - an agent's single active claim: asked by `refuseAgentStart` ahead of
//     every other decision (/review/claim asks `activeClaimElsewhere` once the
//     holder's repeat is answered), and again by `activeClaimElsewhere` inside
//     the serializable transaction of every write of a work claim by these
//     routes and of the review lock by /start and /review/claim, which decides.
//   - finish: `finishClaimRefusal`, `reviewExitRefusal` and
//     `groundingFinishRefusal`, called by /finish and, for agents, /transition.

/**
 * The claim an agent already holds on another task than `taskId`, or null.
 * Humans are exempt: they may manage several tasks through the web UI. A claim
 * write asks this inside its own serializable transaction: of two such writes
 * of one agent that overlap, the database lets only one commit, and the retry
 * of the other reads the committed claim.
 */
async function activeClaimElsewhere(db: Parameters<typeof findActiveAgentClaim>[0], actor: Actor, taskId: string) {
  if (actor.type !== "agent") return null;
  const existing = await findActiveAgentClaim(db, actor.tokenId, { excludeTaskId: taskId });
  return existing && { existing, agentId: actor.tokenId };
}

/** An agent's active claim on a task other than the one it asks for. */
type ClaimElsewhere = NonNullable<Awaited<ReturnType<typeof activeClaimElsewhere>>>;

/** What a claim or review-lock write did: the rows it claimed, or the claim that refused it. */
type ClaimWrite = { count: number; claimed: ClaimElsewhere | null };

function alreadyClaimedResponse(c: Context, { existing, agentId }: ClaimElsewhere): Response {
  const role = existing.reviewClaimedByAgentId === agentId ? "reviewer" : "author";
  return c.json(
    {
      error: "already_claimed",
      message:
        "You already hold an active claim. Call task_finish or task_abandon on it before starting another. A caller without write access to its project hands it back with POST /api/tasks/:id/release (work claim) or /review/release (review claim).",
      activeClaim: { taskId: existing.id, title: existing.title, role },
    },
    409,
  );
}

/**
 * The two refusals an agent gets before the task's workflow is looked at. An
 * agent holds at most one active claim (humans may manage several tasks
 * through the web UI), and it cannot start a task an operator has not promoted
 * out of `backlog`.
 */
async function refuseAgentStart(c: Context, task: { id: string; status: string }, actor: Actor): Promise<Response | null> {
  if (actor.type !== "agent") return null;
  const claimed = await activeClaimElsewhere(prisma, actor, task.id);
  if (claimed) return alreadyClaimedResponse(c, claimed);
  if (task.status === "backlog") {
    return c.json(
      {
        error: "backlog_not_promoted",
        message: "This task is in backlog status and awaits operator promotion before an agent can start it.",
      },
      403,
    );
  }
  return null;
}

/** What the work-start decision and its claim write read from the task row. */
type WorkStartTask = GateTask &
  Parameters<typeof evaluateConfidenceGate>[1] &
  Parameters<typeof evaluateV2TransitionGates>[0] &
  Parameters<typeof taskStatusVersionWhere>[0] & {
    branchName: string | null;
    prUrl: string | null;
    prNumber: number | null;
    project: GateProject;
  };

/** The prPresent refusal of a work start: the caller holds no claim to record a PR with. */
const START_PR_PRESENT_MESSAGE =
  "No pull request recorded on this task, and an agent records one only while it holds the work claim. Ask the operator to record it on the task (prUrl and prNumber) or to change the gate, then start again.";

/**
 * Decides whether `actor` may take the work claim on `task`, which sits in the
 * initial state, and move it to `target`. Refusals in order: already claimed,
 * review holder, unresolved blockers, a work start with nowhere to go,
 * confidence, transition-rule gates.
 */
async function decideWorkStart(
  c: Context,
  input: {
    task: WorkStartTask;
    actor: Actor;
    definition: WorkflowDefinitionShape;
    /** `null` and `undefined` as `workStartTarget` answers them. */
    target: string | null | undefined;
    /** The branch the gates see: the task's own, or one the same call records. */
    branchName: string | null;
    route: "start" | "claim";
  },
): Promise<
  | { ok: true; target: string; skipped: Array<{ rule: TransitionRule; reason: string }> }
  | { ok: false; response: Response }
> {
  const { task, actor, definition, target, branchName, route } = input;
  const refuse = (response: Response) => ({ ok: false as const, response });

  if (task.claimedByUserId || task.claimedByAgentId) {
    return refuse(conflict(c, "Task is already claimed"));
  }

  // Identity rule: the review holder may not also take the work claim (the
  // release of a task in review leaves the review lock behind). Mode-aware: a
  // solo or opted-out project allows self-review. Answered ahead of the
  // confidence and transition gates so a refusal emits none of their audit
  // events; the locked revalidate of the claim write repeats it for a review
  // claim that lands between this read and the lock.
  if (reviewHolderBlockedFromWorkClaim(task, actor, task.project)) {
    return refuse(c.json({ error: "bad_state", message: REVIEW_HOLDER_WORK_CLAIM_MESSAGE }, 409));
  }

  // Dependency gate: every blocker must be in a terminal state of its own
  // workflow or abandoned.
  const unresolved = await findUnresolvedBlockers(task.id);
  if (unresolved.length > 0) {
    return refuse(
      c.json(
        {
          error: "blocked",
          message: "Task is blocked by unresolved dependencies",
          blockedBy: unresolved,
        },
        409,
      ),
    );
  }

  // A work start never ends a task. Answered ahead of the confidence and gate
  // checks, so this refusal records none of their audit events.
  if (target === null) {
    return refuse(
      c.json(
        {
          error: "bad_state",
          message: `Every transition out of initial state '${definition.initialState}' ends the task, so it cannot be started. End it with an explicit transition (POST /tasks/:id/transition); on a task enrolled in Grounding a human makes that transition.`,
        },
        409,
      ),
    );
  }

  // Confidence gate (ADR-0011). Emits audit events on block / override,
  // validates force=true requires forceReason (>=10 chars).
  const confidence = await evaluateConfidenceGate(c, task, actor, route);
  if (!confidence.ok) return confidence;

  if (!target) {
    return refuse(
      c.json(
        { error: "bad_state", message: `No transition defined from initial state '${definition.initialState}'` },
        409,
      ),
    );
  }

  // Transition-rule gates (branchPresent / prPresent / ciGreen / prMerged) and
  // the edge's requiredRole. The default workflow has none on this edge.
  const gateResult = await evaluateV2TransitionGates(
    task,
    { branchName, prUrl: task.prUrl, prNumber: task.prNumber },
    target,
    actor,
    definition,
  );
  if (gateResult.ok) return { ok: true, target, skipped: gateResult.skipped };
  if (gateResult.kind === "no_transition") {
    return refuse(c.json({ error: "bad_request", message: gateResult.message }, 400));
  }
  if (gateResult.kind === "forbidden_role") {
    return refuse(forbidden(c, `Requires role: ${gateResult.requiredRole}`));
  }
  if (gateResult.kind === "precondition") {
    const { failed, ruleErrors } = gateResult;
    // Nobody here holds the claim yet, and an agent records a PR only with it.
    const messages = { ...RULE_MESSAGES, prPresent: START_PR_PRESENT_MESSAGE };
    return refuse(
      c.json(
        {
          error: "precondition_failed",
          message: `Transition blocked — ${failed
            .map((r) => (ruleErrors[r] ? `${messages[r]} (${ruleErrors[r]})` : messages[r]))
            .join(" ")}`,
          failed: failed.map((r) => ({
            rule: r,
            message: messages[r],
            ...(ruleErrors[r] ? { error: ruleErrors[r] } : {}),
          })),
          canForce: false,
          // Marks a refused work start: no claim is held, whichever route asked. An edge into a
          // terminal state (an agent's /transition) ends the task and starts no work.
          ...(isTerminalState(definition, target) ? {} : { workStart: true }),
        },
        422,
      ),
    );
  }
  const _exhaustive: never = gateResult;
  return _exhaustive;
}

/**
 * Takes the work claim and moves the task to `target` in one write, after
 * `decideWorkStart` allowed it. The debug flavor is derived here and stored by
 * the same write: the grounding finish gate reads it, so every work start has
 * to record it.
 */
async function claimAndStart(
  c: Context,
  input: {
    task: WorkStartTask;
    actor: Actor;
    target: string;
    /** A branch name to record together with the claim. */
    foldedBranchName?: string;
    reclassify?: boolean;
    /** Reason recorded by the grounding mutation. */
    reason: string;
    /** The `via` of the audit events. */
    via: string;
    /** Runs in the claim write's transaction once the claim is taken. */
    record?: (db: Prisma.TransactionClient) => Promise<void>;
  },
) {
  const { task, actor, target, foldedBranchName, reclassify = false, reason, via, record } = input;
  const presentation = await presentGroundingRouteContext(prisma, {
    taskId: task.id,
    projectId: task.projectId,

    present: (lockedTask, routeContext) => deriveDebugFlavor(
      lockedTask,
      routeContext,
      routeContext.mode === "EXTERNAL_V1" || routeContext.mode === "OFF"
        ? undefined
        : getGroundingClient(),
      reclassify,
    ),
  });
  // The flavor is stored by the claim write below, in the same update, so a
  // claim that loses leaves the row as it was.
  const flavor = presentation.value;
  // The branch name the claim write stores, decided on the locked row.
  let recordedBranchName: string | undefined;
  // Atomic compare-and-swap: only claim if the row is still unclaimed. The
  // `task.claimedBy*` null-check of the decision is a fast path, but two actors
  // can both pass it before either writes (TOCTOU). Guarding on
  // `claimedBy* IS NULL` makes exactly one writer win; the loser sees
  // count===0 and gets a 409.
  const claimMutation = await mutateGroundingRouteContext(prisma, {
    taskId: task.id,
    projectId: task.projectId,
    actor,
    reason,

    revalidate: async (db, lockedTask) => {
      if (!(await requireProjectWrite(actor, lockedTask.projectId, db)))
        throw new GroundingAccessError("forbidden", 403);
      // Pins the locked row to the status the decision was made for.
      if (lockedTask.status !== task.status || lockedTask.claimedByUserId || lockedTask.claimedByAgentId)
        throw new GroundingAccessError("bad_state", 409);
      // Identity rule, repeated for a review claim that landed since the read.
      if (reviewHolderBlockedFromWorkClaim(lockedTask, actor, lockedTask.project))
        throw new GroundingAccessError("bad_state", 409);
    },
    mutate: async (db, lockedTask): Promise<{ value: ClaimWrite; changed: boolean }> => {
      const claimed = await activeClaimElsewhere(db, actor, lockedTask.id);
      if (claimed) return { value: { count: 0, claimed }, changed: false };
      // A branch name stored since the read stays: the fold only fills a blank one.
      recordedBranchName = lockedTask.branchName?.trim() ? undefined : foldedBranchName;
      const value = await db.task.updateMany({
        where: withNoLiveMergeReservation({ id: lockedTask.id, claimedByUserId: null, claimedByAgentId: null, ...taskStatusVersionWhere(task) }),
        data: {
          claimedByUserId: actor.type === "human" ? actor.userId : null,
          claimedByAgentId: actor.type === "agent" ? actor.tokenId : null,
          claimedAt: new Date(), status: target, ...STATUS_VERSION_BUMP,
          ...recordWorkActors(lockedTask, actor),
          ...(recordedBranchName !== undefined ? { branchName: recordedBranchName } : {}),
          ...(flavor.isFresh || reclassify ? { metadata: flavor.mergedMetadata as Prisma.InputJsonValue } : {}),
        },
      });
      if (value.count === 1) await record?.(db);
      return { value: { count: value.count, claimed: null }, changed: value.count === 1 };
    },
  });
  if (claimMutation.value.claimed) {
    return { ok: false as const, response: alreadyClaimedResponse(c, claimMutation.value.claimed) };
  }
  if (claimMutation.value.count === 0) {
    return { ok: false as const, response: await conflictOrMergeInProgress(c, task.id, CLAIM_LOST_CONFLICT_MESSAGE) };
  }

  // updateMany cannot use `include`, so re-fetch the freshly claimed row.
  const updated = await prisma.task.findUnique({
    where: { id: task.id },
    include: taskInclude,
  });
  if (!updated) return { ok: false as const, response: notFound(c) };

  void logAuditEvent({
    action: "task.claimed",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: {
      actorType: actor.type,
      actorId: actor.type === "agent" ? actor.tokenId : actor.userId,
      via,
      // Forensic signal: distinguishes "branch was already set" from
      // "branch was folded into this call". For branchPresent-gated
      // projects, post-incident review needs to know which path won.
      ...(recordedBranchName !== undefined ? { foldedBranchName: recordedBranchName } : {}),
    },
  });
  if (flavor.reclassified) {
    void logAuditEvent({
      action: "task.debugFlavor.reclassified",
      projectId: task.projectId,
      taskId: task.id,
      payload: {
        via,
        debugFlavor: flavor.mergedMetadata.debugFlavor,
      },
    });
  }
  return { ok: true as const, task: updated, flavor };
}

/**
 * Whether an actor's move of a task out of `from` is work on it: the state is
 * the initial one or a work state. Leaving a review state is a review decision,
 * and leaving a terminal state reopens the task.
 */
function isWorkMove(definition: WorkflowDefinitionShape, from: string): boolean {
  return !isReviewState(definition, from) && !isTerminalState(definition, from);
}

/** Which of the task's two claims `actor` holds. */
function heldClaims(task: GateTask, actor: Actor): { work: boolean; review: boolean } {
  return {
    work:
      (actor.type === "human" && task.claimedByUserId === actor.userId) ||
      (actor.type === "agent" && task.claimedByAgentId === actor.tokenId),
    review:
      (actor.type === "human" && task.reviewClaimedByUserId === actor.userId) ||
      (actor.type === "agent" && task.reviewClaimedByAgentId === actor.tokenId),
  };
}

/**
 * The 403 for a finish without a claim. The review lock or the work claim is
 * enough, except that `workClaimOnly` asks for the work claim: a task in a work
 * stage is moved on by its worker, not by a reviewer.
 */
function finishClaimRefusal(
  c: Context,
  held: { work: boolean; review: boolean },
  opts: { workClaimOnly?: boolean } = {},
): Response | null {
  if (held.work || (held.review && !opts.workClaimOnly)) return null;
  return forbidden(c, NO_CLAIM_ON_TASK_MESSAGE);
}

/**
 * The `task.released` event of a work claim that a move gave up. `task` is the
 * row as read before the write, which held the claim columns, so it names the
 * previous claimant. A task without one records nothing.
 */
function auditWorkRelease(actor: Actor, task: WorkClaim & { id: string; projectId: string }, via: string): void {
  const payload = workReleasedPayload(task, actor.type, via);
  if (!payload) return;
  void logAuditEvent({
    action: "task.released",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload,
  });
}

/**
 * The refusal for a work claimant without the review lock that moves its own
 * task out of review. Under a required distinct reviewer that is a 403, with or
 * without a reviewer on the task. In a project that allows self-review it is a
 * 409 while someone else holds the lock, which must not be cleared under them.
 * The task must be in a review-like state.
 */
function reviewExitRefusal(
  c: Context,
  task: GateTask & { project: GateProject },
  held: { work: boolean; review: boolean },
): Response | null {
  if (!held.work || held.review) return null;
  if (resolveGovernanceMode(task.project) === GovernanceMode.REQUIRES_DISTINCT_REVIEWER) {
    return forbidden(c, REVIEW_EXIT_NEEDS_DISTINCT_REVIEWER_MESSAGE);
  }
  if (!task.reviewClaimedByUserId && !task.reviewClaimedByAgentId) return null;
  return c.json(
    {
      error: "reviewer_conflict",
      message: REVIEW_EXIT_REVIEWER_CONFLICT_MESSAGE,
    },
    409,
  );
}

/**
 * The write behind `prFieldsRule`. It lands only while the row still has the
 * status, status version and claims the rule read and the field values the
 * audit event reports as previous, and no live merge reservation.
 */
async function writePrFields(
  c: Context,
  actor: Actor,
  task: Parameters<typeof taskStatusCasWhere>[0] &
    Parameters<typeof recordWorkActors>[0] & {
      projectId: string;
      branchName: string | null;
      prUrl: string | null;
      prNumber: number | null;
      result: string | null;
      deliverableRepo: string | null;
      project: { githubRepo: string | null };
    },
  fields: PrFields & { autoMergeSha?: null },
  via: "submit_pr" | "patch",
) {
  const previous = {
    branchName: task.branchName,
    prUrl: task.prUrl,
    prNumber: task.prNumber,
    result: task.result,
  };
  const worksOnPr = fields.branchName !== undefined || fields.prUrl !== undefined || fields.prNumber !== undefined;
  const written = await prisma.task.updateMany({
    where: taskStatusCasWhere(task, { ...previous, ...(changesPrLink(task, fields) ? prLinkReposWhere(task) : {}) }),
    data: { ...fields, ...(worksOnPr ? recordWorkActors(task, actor) : {}) },
  });
  if (written.count === 0) {
    return {
      ok: false as const,
      response: await conflictOrMergeInProgress(c, task.id, "Task changed before the request completed; reload the task and retry"),
    };
  }
  // updateMany cannot use `include`, so re-fetch the freshly written row.
  const updated = (await prisma.task.findUnique({
    where: { id: task.id },
    include: taskInclude,
  })) as Prisma.TaskGetPayload<{ include: typeof taskInclude }>;

  const actorId = actor.type === "human" ? actor.userId : undefined;
  const changes: Record<string, string | number | null> = {};
  for (const key of ["branchName", "prUrl", "prNumber", "result"] as const) {
    const value = fields[key];
    if (value === undefined) continue;
    changes[key] = value;
    changes[`previous${key[0]!.toUpperCase()}${key.slice(1)}`] = previous[key];
  }
  void logAuditEvent({
    action: via === "submit_pr" ? "task.pr_submitted" : "task.pr_fields_updated",
    actorId,
    projectId: task.projectId,
    taskId: task.id,
    payload: { actorType: actor.type, agentTokenId: actor.type === "agent" ? actor.tokenId : null, ...changes },
  });

  // Audit a foreign-deliverable prUrl link: only when the effective repo
  // actually diverges from project.githubRepo (an active override).
  if (fields.prUrl && isForeignDeliverable(task, task.project)) {
    void logAuditEvent({
      action: "task.foreign_pr_linked",
      actorId,
      projectId: task.projectId,
      taskId: task.id,
      payload: {
        prUrl: fields.prUrl,
        deliverableRepo: effectiveDeliverableRepo(task, task.project),
        projectRepo: task.project.githubRepo,
        actorType: actor.type,
        via,
      },
    });
  }

  return { ok: true as const, task: updated };
}

/**
 * Phase 3 grounding finish-gate (ADR-0013). Blocks only when the project opted
 * in AND the task is debug-flavored. The failure modes (sessionStarted /
 * ledgerEntries) collapse into a single 409 with a structured `missing[]` so
 * operators and clients can see exactly which precondition the task failed.
 *
 * Reads of the evidence-ledger db degrade soft (returns 0 entries), see
 * RealGroundingClient.getLedgerSummary. That keeps the gate deterministic
 * even when the ledger file is unreadable; the failure surfaces as
 * `missing: ["ledgerEntries"]` to the operator instead of a 500.
 */
async function groundingFinishRefusal(
  c: Context,
  task: { id: string; projectId: string; metadata: unknown; project: { requireGroundingForDebug: boolean } },
  actor: Actor,
): Promise<Response | null> {
  const metadata = readMetadata(task.metadata);
  if (metadata.debugFlavor !== true) return null;
  if (!task.project.requireGroundingForDebug) {
    // Bypass-audit. Lets operators retroactively see when the gate WOULD
    // have fired, e.g. while validating the multi-host-to-single-host
    // migration story. Scoped to debug-flavored tasks so non-debug work
    // doesn't drown the audit log.
    void logAuditEvent({
      action: "task.grounding_gate.bypassed",
      actorId: actor.type === "human" ? actor.userId : undefined,
      projectId: task.projectId,
      taskId: task.id,
      payload: {
        reason: "requireGroundingForDebug=false",
        sessionId: metadata.groundingSessionId ?? null,
        actorType: actor.type,
      },
    });
    return null;
  }
  const sessionId = metadata.groundingSessionId;
  const ledger = sessionId ? await getGroundingClient().getLedgerSummary(sessionId) : { entryCount: 0 };
  const gateResult = evaluateGroundingGate({
    metadata,
    project: { requireGroundingForDebug: task.project.requireGroundingForDebug },
    ledgerSummary: ledger,
    // The persisted session phase is never advanced by anything in the
    // backend, so requiring it would block every finish. The cohort
    // completion paths keep the phase check; this gate does not.
    requireClaimEvaluationPhase: false,
  });
  if (gateResult.allowed) return null;
  return c.json(
    {
      error: "grounding_required",
      message: gateResult.missing.includes("sessionStarted")
        ? "Debug task requires an attached grounding session"
        : "Debug task requires at least one grounding evidence-ledger entry for its session",
      missing: gateResult.missing,
      sessionId: gateResult.sessionId,
      entryCount: gateResult.entryCount,
    },
    409,
  );
}

// ── Agent start (v2 MCP) ─────────────────────────────────────────────────────
//
// Polymorphic "begin work on this task" endpoint. The behavior depends on
// the task's current status:
//
//   status=open     → author-claim the task, transition to `in_progress`,
//                     return full context (task, description, templateData,
//                     expectedFinishState, workflow hints).
//   status=review   → review-claim the task (no status change), return the
//                     same context plus review-specific hints.
//
// Hard-limit enforced: agents with an existing active claim are rejected.
// Distinct-reviewer rule applies to the review case: when the project requires
// a distinct reviewer, the work claimant cannot review the task it worked.
//
// See ADR 0008.

taskRouter.post("/tasks/:id/start", answerClaimWriteConflict(async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent") {
    if (!actor.scopes.includes("tasks:claim") || !actor.scopes.includes("tasks:transition")) {
      return forbidden(c, "Missing scope: tasks:claim, tasks:transition");
    }
  }

  // Optional body. The historic no-body form (`POST` with nothing) is
  // preserved by the `catch(() => ({}))` fallback. When `branchName` is
  // supplied, it is folded into the open→in_progress branch below so the
  // `branchPresent` gate sees it and the same atomic Prisma write that
  // claims the task also persists the branch.
  const rawStartBody = await c.req.json().catch(() => ({}));
  const startBody = startTaskSchema.safeParse(rawStartBody);
  if (!startBody.success) {
    return c.json({ error: "bad_request", message: startBody.error.message }, 400);
  }
  const providedBranchName = startBody.data.branchName;
  const reclassify = startBody.data.reclassify === true;

  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    include: {
      workflow: true,
      project: {
        select: {
          id: true,
          name: true,
          slug: true,
          teamId: true,
          githubRepo: true,
          confidenceThreshold: true,
          taskTemplate: true,
          enforcementMode: true,
          // Read with the legacy flags by the review-holder check (distinct-reviewer gate).
          governanceMode: true,
          soloMode: true,
          requireDistinctReviewer: true,
          taskTypeThresholds: true,
          riskModifiers: true,
        },
      },
      ...taskInclude,
    },
  });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  // Starting a task claims it and advances status: a write. PROJECT_VIEWER is
  // read-only and must not start tasks. Agents are scope-gated above.
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  // Single active claim and backlog routing, ahead of the initial/review-state
  // branches below. Humans pass both: a backlog task is not the initial state
  // of any workflow, so a human falls through to the generic bad_state 409.
  const agentRefusal = await refuseAgentStart(c, task, actor);
  if (agentRefusal) return agentRefusal;

  // Resolve the workflow definition once so both branches can use it (the work
  // branch derives the expected finish state from it, the review branch its own).
  const effectiveDefinition = await resolveEffectiveDefinition(task, prisma);

  // ── Branch: status=open → author-claim + transition ──────────────────────
  if (isInitialState(effectiveDefinition, task.status)) {
    const startTarget = workStartTarget(effectiveDefinition);
    // If the caller supplied a branchName AND the task has none, fold it
    // into the gate input so a `branchPresent` precondition passes on the
    // same call that claims the task. The DB write happens in the claim
    // write, so a failed gate does NOT leave a stranded branchName on the task.
    //
    // A stored blank name is none (the branchPresent gate reads it so too).
    // If the task already has a branchName, the supplied value is ignored
    // (idempotent). Overwriting silently would destroy a pre-existing
    // value; rejecting with 409 would surprise callers that don't track
    // whether the field was already set. Same-value re-calls stay safe.
    const foldedBranchName = task.branchName?.trim() ? undefined : providedBranchName;
    const decision = await decideWorkStart(c, {
      task,
      actor,
      definition: effectiveDefinition,
      target: startTarget,
      branchName: foldedBranchName ?? task.branchName,
      route: "start",
    });
    if (!decision.ok) return decision.response;

    const started = await claimAndStart(c, {
      task,
      actor,
      target: decision.target,
      foldedBranchName,
      reclassify,
      reason: "task_start_work_claim",
      via: "task_start",
    });
    if (!started.ok) return started.response;
    const { task: updated, flavor } = started;

    // Same helpers as the finish and advance routes, so the preview names the
    // edges those calls take from the start stage.
    const preview = workStagePreview(effectiveDefinition, decision.target);
    return c.json({
      kind: "work",
      task: await withInReviewState({ ...updated, metadata: flavor.mergedMetadata }, prisma),
      // The state a work finish from the start stage moves the task to, or
      // null when that finish is refused because the workflow has no edge
      // from the start stage into it (a stage such as `spec` of the
      // coding-agent template, which task_advance leaves first).
      expectedFinishState: preview.expectedFinishState,
      // Gate list for the STANDARD (non-autoMerge) finish edge the caller
      // will hit next (startTarget → expectedFinishState), resolved from the
      // SAME effectiveDefinition already computed above — covers all three
      // ADR-0008 chain stages (task-level workflow, project-customized
      // default, built-in default) instead of the caller having to guess
      // from workflowId alone (rc-v1-C003 review finding). An `autoMerge:
      // true` work finish hard-sets targetStatus to the terminal state the
      // workflow reaches from the current one (`done` in the built-in
      // workflow) and strips prMerged via skipRules (see the work-finish
      // branch below) — a
      // DIFFERENT edge under customized workflows this list does not cover.
      // Also: these are the gates CONFIGURED on the edge, not necessarily
      // all ENFORCED at finish-time — the ADR-0010 §5c foreign-deliverable
      // skip treats GITHUB_BACKED_RULES as trivially satisfied when the
      // task's effective deliverable repo diverges from project.githubRepo.
      // `null` means the edge itself is absent (finish will 400 with
      // no_transition) — distinct from [] (edge exists, nothing required).
      effectiveGates: { finish: preview.finishGates },
      // The states task_advance can move the task to from the start stage.
      // Sent only when there is one, so a workflow without advance targets
      // (the four-state ones) gets the same response as before.
      ...(preview.advanceTargets.length > 0 ? { advanceTargets: preview.advanceTargets } : {}),
      // Task status immediately before this claim/transition (here: the
      // initial state, e.g. "open") — gives the caller a real transition.from
      // instead of assuming it.
      previousStatus: task.status,
      project: task.project,
      ...(flavor.groundingHint ? { groundingHint: flavor.groundingHint } : {}),
    });
  }

  // ── Branch: status=review → review-claim ────────────────────────────────
  //
  // `providedBranchName` from the request body is intentionally NOT in
  // scope on the review path. It is only declared inside the open-state
  // branch above. The MCP tool description for task_start documents this
  // contract (review-claim starts accept but ignore the field) so the
  // test at "ignores branchName on a review-claim start" pins it.
  if (isReviewState(effectiveDefinition, task.status)) {
    // Distinct-reviewer: bypassed in soloMode and when the project opts out
    // of requireDistinctReviewer. Same flag-aware gate the review-finish
    // and PATCH paths use, so policy stays consistent across endpoints.
    const gate = checkDistinctReviewerGate(task, actor, task.project);
    if (!gate.allowed) {
      return forbidden(c, reviewClaimRejectionMessage(gate.reason));
    }

    const isCurrentReviewer =
      (actor.type === "human" && task.reviewClaimedByUserId === actor.userId) ||
      (actor.type === "agent" && task.reviewClaimedByAgentId === actor.tokenId);

    if ((task.reviewClaimedByUserId || task.reviewClaimedByAgentId) && !isCurrentReviewer) {
      return conflict(c, "Task is already being reviewed by another reviewer");
    }

    let updated = task;
    if (!isCurrentReviewer) {
      // Atomic compare-and-swap: only acquire the lock if it is still free.
      // The null-check above is a fast path; two reviewers can both pass it
      // before either writes (TOCTOU). Guarding on `reviewClaimedBy* IS NULL`
      // makes exactly one writer win; the loser sees count===0 and gets a 409.
      // The review pin is read from GitHub before the transaction and lands in
      // the same write, only while the task still has the PR it was read for.
      const pin = await readReviewPin(task, actor);
      const reviewMutation = await mutateGroundingRouteContext(prisma, {
        taskId: task.id, projectId: task.projectId, actor, reason: "task_start_review_claim",
        revalidate: async (db, lockedTask) => {
          if (!(await requireProjectWrite(actor, lockedTask.projectId, db))) throw new GroundingAccessError("forbidden", 403);
          if (lockedTask.status !== task.status || lockedTask.reviewClaimedByUserId || lockedTask.reviewClaimedByAgentId)
            throw new GroundingAccessError("bad_state", 409);
          // The gate above ran on the pre-lock read. An admin reassign can hand
          // the work claim to this actor before the lock is taken, so re-run it
          // against the locked row; otherwise one actor ends up holding both claims.
          if (!checkDistinctReviewerGate(lockedTask, actor, lockedTask.project).allowed) throw new GroundingAccessError("bad_state", 409);
        },
        mutate: async (db, lockedTask): Promise<{ value: ClaimWrite; changed: boolean }> => {
          const claimed = await activeClaimElsewhere(db, actor, lockedTask.id);
          if (claimed) return { value: { count: 0, claimed }, changed: false };
          const value = await db.task.updateMany({
            where: withNoLiveMergeReservation({ id: lockedTask.id, prNumber: task.prNumber, reviewClaimedByUserId: null, reviewClaimedByAgentId: null }),
            data: { reviewClaimedByUserId: actor.type === "human" ? actor.userId : null, reviewClaimedByAgentId: actor.type === "agent" ? actor.tokenId : null, reviewClaimedAt: new Date(), ...pin },
          });
          return { value: { count: value.count, claimed: null }, changed: value.count === 1 };
        },
      });
      const claimResult = reviewMutation.value;
      if (claimResult.claimed) return alreadyClaimedResponse(c, claimResult.claimed);
      if (claimResult.count === 0) {
        return conflictOrMergeInProgress(c, task.id, REVIEW_LOCK_LOST_CONFLICT_MESSAGE);
      }

      // updateMany cannot use `include`, so re-fetch the freshly claimed row.
      const refetched = await prisma.task.findUnique({
        where: { id: task.id },
        include: {
          workflow: true,
          project: {
            select: {
              id: true,
              name: true,
              slug: true,
              teamId: true,
              githubRepo: true,
              confidenceThreshold: true,
              taskTemplate: true,
              enforcementMode: true,
              governanceMode: true,
              soloMode: true,
              requireDistinctReviewer: true,
              taskTypeThresholds: true,
              riskModifiers: true,
            },
          },
          ...taskInclude,
        },
      });
      if (!refetched) return notFound(c);
      updated = refetched;

      void logAuditEvent({
        action: "task.reviewed",
        actorId: actor.type === "human" ? actor.userId : undefined,
        projectId: task.projectId,
        taskId: task.id,
        payload: {
          event: "review_claimed",
          actorType: actor.type,
          reviewerId: actor.type === "human" ? actor.userId : actor.tokenId,
          via: "task_start",
        },
      });
    }

    // Relevant edges for a review claim are the approve path (review →
    // terminal) and the request_changes path (review → non-terminal,
    // non-review) — mirror how task_finish resolves targetStatus for each
    // outcome (see the review-finish branch below). Review-claim finish is
    // polymorphic on `outcome`, unlike the work-claim's single edge, so the
    // preview needs one key per outcome.
    const approveTo = terminalTargetFrom(effectiveDefinition, task.status);
    const requestChangesTo = requestChangesTarget(effectiveDefinition, task.status) ?? task.status;
    const presentation = await presentGroundingRouteContext(prisma, {
      taskId: updated.id,
      projectId: updated.projectId,
      present: async (lockedTask, routeContext) => routeContext.mode === "EXTERNAL_V1"
        ? buildExternalGroundingHint(lockedTask.id, "approve")
        : null,
     }).catch((error: unknown) => {
      // The review claim above is already written, so a read that exhausts its
      // conflict retries must not answer "nothing was changed": the start
      // succeeded and only the hint is left out.
      if (isConflictRetriesExhausted(error)) return { value: null };
      throw error;
    });

    return c.json({
      kind: "review",
      task: await withInReviewState(updated, prisma),
      expectedFinishState: expectedFinishStateFromDefinition(effectiveDefinition),
      // Same rationale as the work-claim branch above (see the comment
      // there for the null-vs-[] contract): `finish` previews outcome
      // "approve", `requestChanges` previews outcome "request_changes" —
      // each key's gates are configured on a DIFFERENT edge and can differ
      // under a customized workflow.
      effectiveGates: {
        finish: gatesForTransitionOrNull(effectiveDefinition, task.status, approveTo),
        requestChanges: gatesForTransitionOrNull(effectiveDefinition, task.status, requestChangesTo),
      },
      // Review-claiming does not itself transition status (task.status stays
      // "review"), but the field is included on both claim kinds for a
      // uniform start-receipt contract.
      previousStatus: task.status,
      project: task.project,
      ...(presentation.value ? { groundingHint: presentation.value } : {}),
    });
  }

  return c.json(
    {
      error: "bad_state",
      message: `Task in '${task.status}' cannot be started — must be in initial state ('${effectiveDefinition.initialState}') or a review state`,
    },
    409,
  );
}));

// ── Agent finish (v2 MCP) ────────────────────────────────────────────────────
//
// Polymorphic "finish" endpoint. Behavior depends on which claim the caller
// holds on the task:
//
//   Work claim (status=in_progress):
//     Body: { result?, prUrl? }
//     - Validates prUrl format when present, stores url + number
//     - Transitions to expectedFinishState (review or done) derived from the
//       task's workflow definition
//     - Clears the work claim when the target state is `done`. Keeps the
//       work claim set when the target is `review` so the author is still
//       "on the hook" for the task until the reviewer decides.
//
//   Review claim (status=review):
//     Body: { result?, outcome: "approve" | "request_changes" }
//     - approve → transition to done, clear both claims
//     - request_changes → transition back to in_progress, clear review
//       claim only, leave the work claim in place, emit a signal to the
//       original author
//
// See ADR 0008.

const finishWorkSchema = z.object({
  result: z.string().max(5000).optional(),
  prUrl: githubPrUrlInput.optional(),
  autoMerge: z.boolean().optional(),
  mergeMethod: z.enum(["squash", "merge", "rebase"]).optional().default("squash"),
});

const finishReviewSchema = z
  .object({
    result: z.string().max(5000).optional(),
    // Not stored: `reviewFinishLinkRefusal` takes only the task's own link, on any host. Null is not sent.
    prUrl: httpUrl().nullish(),
    outcome: z.enum(["approve", "request_changes"]),
    autoMerge: z.boolean().optional(),
    mergeMethod: z.enum(["squash", "merge", "rebase"]).optional().default("squash"),
  })
  .refine(
    (data) => !(data.outcome === "request_changes" && data.autoMerge),
    { message: "autoMerge is not allowed with outcome 'request_changes'" },
  );

/**
 * A finish that decides a review stores no link, so it refuses a `prUrl` that
 * names another pull request than the task's instead of dropping it. Null when
 * the request names none or repeats the task's.
 */
function reviewFinishLinkRefusal(c: Context, task: PrLinkTask, prUrl: string | null | undefined): Response | null {
  if (prUrl === undefined || prUrl === null || namesLinkedPr(task, prUrl)) return null;
  const linked = task.prUrl ?? (task.prNumber !== null ? `#${task.prNumber}` : "none");
  return c.json(
    {
      error: "bad_request",
      message:
        `prUrl is not the pull request of this task (${linked}), and a finish in review records no link. Nothing was changed. ` +
        "Leave prUrl out to decide on the pull request of the task; the worker changes the link while the task is in a work state (POST /tasks/:id/submit-pr).",
    },
    400,
  );
}

// POST /tasks/:id/submit-pr — v2 verb for writing branch + PR metadata on a
// work-claimed task. Not a transition. Not tied to a specific status. Exists
// because v2 task_finish only accepts prUrl/prNumber, not branchName, which
// makes projects that enforce the `branchPresent` gate unsatisfiable without
// falling back to the deprecated v1 tasks_update path. Agents call this after
// `gh pr create`, then proceed to task_finish.
const submitPrSchema = z.object({
  branchName: z
    .string()
    .trim()
    .min(1, "branchName must not be empty")
    .max(255, "branchName must be at most 255 characters"),
  prUrl: githubPrUrlInput,
  prNumber: z.number().int().positive(),
});

// Body shape for /tasks/:id/start. Empty body is valid (the historic
// no-body form is still supported). When `branchName` is supplied AND
// the task has no branchName yet, the start handler writes it as part of
// the same atomic update that creates the claim, so the `branchPresent`
// gate sees the new value without a separate tasks_update round-trip.
const startTaskSchema = z.object({
  branchName: z
    .string()
    .trim()
    .min(1, "branchName must not be empty")
    .max(255, "branchName must be at most 255 characters")
    .optional(),
  // Opt-in reclassification flag. When true, the debugFlavor classifier is
  // re-run regardless of the persisted value. The result is written to metadata
  // unconditionally and an audit event fires if the value actually changed.
  reclassify: z.boolean().optional(),
});

// Result of evaluating workflow transition gates for a v2 `task_finish` call.
// Discriminated union so the caller builds the HTTP response while the helper
// stays free of Hono Context coupling. Distinct-reviewer is checked by the
// caller in the review-finish branch (not here) because the audit-event
// payload needs caller-only fields (actor identity, claim columns).
//
// `skipped` (additive, ADR-0010 §5c v1): GITHUB_BACKED_RULES that were NOT
// evaluated because the task's effective deliverable repo is foreign to
// project.githubRepo — this project's GitHub token has no standing there,
// so ciGreen/prMerged are treated as trivially satisfied rather than
// evaluated against the wrong repo (or forced to fail closed forever).
type FinishGateResult =
  | {
      ok: true;
      resolvedRequires: string[] | undefined;
      skipped: Array<{ rule: TransitionRule; reason: string }>;
    }
  | { ok: false; kind: "no_transition"; message: string }
  | { ok: false; kind: "forbidden_role"; requiredRole: string }
  | {
      ok: false;
      kind: "precondition";
      failed: TransitionRule[];
      ruleErrors: Record<string, string>;
    };

// Enforce workflow-transition gates for a v2 `task_finish` call. Mirrors the
// inline block inside the v1 `/transition` handler at tasks.ts:~1697–1833 so
// v1 and v2 transitions reject the same preconditions. v2 has no `force`
// escape hatch by design — admin overrides remain on the v1 `/transition`
// endpoint per ADR-0008 "REST-API bleibt unverändert vollständig".
//
// Gate evaluation uses a merged context: `prUrl` / `prNumber` come from the
// finish payload if provided, otherwise from the task's current DB state.
// `branchName` is always read from the DB state (v2 task_finish has no
// branchName payload — that's the gap ADR-0009's `task_submit_pr` closes).
// This matches the v2 API's stated contract that `task_finish { prUrl }`
// is an atomic "submit this PR and finish" intent; requiring a separate
// PATCH first would break the verb's ergonomics without a good reason.
//
// /transition does not have this merge because its payload has no prUrl
// field — it assumes callers set prUrl via PATCH. So the two paths differ
// in inputs but apply the same rule-evaluation logic. Strict parity is on
// the rule semantics, not on the input plumbing.
//
// The caller resolves the effective workflow definition (task.workflow →
// project default → built-in fallback) and passes it in. This keeps the
// target-state derivation and gate evaluation consistent — both operate on
// the same resolved definition, instead of risking a drift where one uses
// the project default and the other the built-in.
async function evaluateV2TransitionGates(task: {
  projectId: string;
  status: string;
  deliverableRepo?: string | null;
  project: { teamId: string; githubRepo: string | null };
}, gateContext: {
  branchName: string | null;
  prUrl: string | null;
  prNumber: number | null;
}, targetStatus: string, actor: Actor, effectiveDefinition: WorkflowDefinitionShape | null, skipRules?: readonly string[]): Promise<FinishGateResult> {
  let resolvedRequires: string[] | undefined;
  let requiredRole: string | undefined;

  if (effectiveDefinition) {
    const transition = effectiveDefinition.transitions.find(
      (t) => t.from === task.status && t.to === targetStatus,
    );
    if (!transition) {
      return {
        ok: false,
        kind: "no_transition",
        message: `Transition from '${task.status}' to '${targetStatus}' is not allowed by workflow`,
      };
    }
    resolvedRequires = transition.requires;
    requiredRole = transition.requiredRole;
  } else {
    const defaultT = findDefaultTransition(task.status, targetStatus);
    if (!defaultT) {
      return {
        ok: false,
        kind: "no_transition",
        message: `Transition from '${task.status}' to '${targetStatus}' is not allowed by the default workflow`,
      };
    }
    resolvedRequires = defaultT.requires;
  }

  // Strip rules that the caller needs to handle separately (e.g. prMerged
  // during autoMerge — the merge hasn't happened yet at pre-check time).
  if (skipRules && skipRules.length > 0 && resolvedRequires) {
    resolvedRequires = resolvedRequires.filter((r) => !skipRules.includes(r));
  }

  // Foreign-deliverable skip (ADR-0010 §5c v1). A task whose effective
  // deliverable repo diverges from project.githubRepo has its PR lifecycle
  // in a repo this project's GitHub token has no standing on — ciGreen and
  // prMerged cannot be evaluated there. v1 semantics: treat them as
  // trivially satisfied and record why, rather than fail closed forever (no
  // recovery path exists on a repo this project can never query) or
  // silently drop them (which would hide the skip from callers/audits).
  const skipped: Array<{ rule: TransitionRule; reason: string }> = [];
  const effectiveRepo = effectiveDeliverableRepo(task, task.project);
  const foreignDeliverable = isForeignDeliverable(task, task.project);
  if (foreignDeliverable && resolvedRequires) {
    const githubBacked = resolvedRequires.filter((r) => GITHUB_BACKED_RULES.has(r as never));
    for (const r of githubBacked) {
      skipped.push({
        rule: r as TransitionRule,
        reason: `Task deliverable is ${effectiveRepo ?? "an external repo"}; this project's GitHub token has no standing there, so '${r}' cannot be evaluated and is treated as satisfied (v1 semantics).`,
      });
    }
    if (githubBacked.length > 0) {
      resolvedRequires = resolvedRequires.filter((r) => !GITHUB_BACKED_RULES.has(r as never));
    }
  }

  // Role gate. "any" is the common path and bypasses the DB round-trip, per
  // the same hot-path optimization as /transition.
  if (requiredRole && requiredRole !== "any") {
    const hasRole = await hasProjectRole(actor, task.projectId, requiredRole as ProjectRole);
    if (!hasRole) {
      return { ok: false, kind: "forbidden_role", requiredRole };
    }
  }

  // Precondition rules. GitHub token is only resolved when at least one rule
  // actually needs it — same optimization as /transition.
  let githubToken: string | null = null;
  const needsGithub =
    resolvedRequires?.some((r) => GITHUB_BACKED_RULES.has(r as never)) ?? false;
  if (needsGithub && task.project.githubRepo) {
    const delegate = await findDelegationUser(task.project.teamId, "allowAgentPrCreate", {
      preferUserId: actor.userId,
    });
    githubToken = delegate?.githubAccessToken ?? null;
  }

  const { failed, unknown, errors: ruleErrors } = await evaluateTransitionRules(
    resolvedRequires,
    {
      branchName: gateContext.branchName,
      prUrl: gateContext.prUrl,
      prNumber: gateContext.prNumber,
      projectGithubRepo: task.project.githubRepo,
      githubToken,
    },
  );

  if (failed.length > 0) {
    return { ok: false, kind: "precondition", failed, ruleErrors };
  }

  if (unknown.length > 0) {
    logger.warn(
      { component: "workflow", unknown },
      "v2 transition references unknown rules",
    );
  }

  return { ok: true, resolvedRequires, skipped };
}

taskRouter.post("/tasks/:id/finish", async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent" && !actor.scopes.includes("tasks:transition")) {
    return forbidden(c, "Missing scope: tasks:transition");
  }

  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    include: {
      workflow: true,
      project: {
        select: {
          id: true,
          name: true,
          slug: true,
          teamId: true,
          githubRepo: true,
          requireDistinctReviewer: true,
          soloMode: true,
          governanceMode: true,
          requireGroundingForDebug: true,
        },
      },
      ...taskInclude,
    },
  });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  // Determine which claim the actor holds. A missing claim is a 403 — the
  // caller must hold a claim to finish a task.
  const held = heldClaims(task, actor);
  const { work: holdsWorkClaim, review: holdsReviewClaim } = held;
  const claimRefusal = finishClaimRefusal(c, held);
  if (claimRefusal) return claimRefusal;

  const rawBody = await c.req.json().catch(() => ({}));

  // Resolve the effective workflow definition once, before the dispatch
  // branches, so all three branches (review-finish, self-approve, work-finish)
  // share the same resolved definition and isReviewState can be evaluated here.
  const effectiveDefinition = await resolveEffectiveDefinition(task, prisma);

  // ── Branch: review finish ─────────────────────────────────────────────────
  if (holdsReviewClaim) {

    if (!isReviewState(effectiveDefinition, task.status)) {
      return c.json({ error: "bad_state", message: "Task must be in review status" }, 409);
    }
    const parsed = finishReviewSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: "bad_request", message: parsed.error.message }, 400);
    }
    const { outcome, result, autoMerge, mergeMethod } = parsed.data;
    const linkRefusal = reviewFinishLinkRefusal(c, task, parsed.data.prUrl);
    if (linkRefusal) return linkRefusal;

    const targetStatus = outcome === "approve"
      ? terminalTargetFrom(effectiveDefinition, task.status)
      : requestChangesTarget(effectiveDefinition, task.status) ?? task.status;

    // Distinct-reviewer gate. Defense-in-depth: pickup already excludes the
    // author from the review pool, but an explicit workflow path could place
    // an author into a review state some other way. The PATCH and /transition
    // handlers both check this; v2 task_finish was silently skipping it.
    if (
      outcome === "approve" &&
      resolveGovernanceMode(task.project) === GovernanceMode.REQUIRES_DISTINCT_REVIEWER
    ) {
      const gate = checkReviewApprovalGate(task, actor, task.project);
      if (!gate.allowed) {
        void logAuditEvent({
          action: "task.review_rejected_self_reviewer",
          actorId: actor.type === "human" ? actor.userId : undefined,
          projectId: task.projectId,
          taskId: task.id,
          payload: {
            reason: gate.reason,
            actorType: actor.type,
            agentTokenId: actor.type === "agent" ? actor.tokenId : null,
            endpoint: "task_finish",
            claimedByUserId: task.claimedByUserId,
            claimedByAgentId: task.claimedByAgentId,
            reviewClaimedByUserId: task.reviewClaimedByUserId,
            reviewClaimedByAgentId: task.reviewClaimedByAgentId,
          },
        });
        return forbidden(c, distinctReviewerRejectionMessage(gate.reason));
      }
    }

    // Transition gates (branchPresent / prPresent / ciGreen / prMerged).
    // Mirrors the /transition block; see evaluateV2TransitionGates
    // for the shared semantics. The effective workflow was resolved above
    // (effectiveDefinition, hoisted before the dispatch) so both paths evaluate
    // gates against the same definition.
    // Review-finish has no prUrl / branchName payload, so the gate context
    // is just the task's current DB state.
    const gateResult = await evaluateV2TransitionGates(
      task,
      { branchName: task.branchName, prUrl: task.prUrl, prNumber: task.prNumber },
      targetStatus,
      actor,
      effectiveDefinition,
      autoMerge ? ["prMerged"] : undefined,
    );
    if (!gateResult.ok) {
      if (gateResult.kind === "no_transition") {
        return c.json({ error: "bad_request", message: gateResult.message }, 400);
      }
      if (gateResult.kind === "forbidden_role") {
        return forbidden(c, `Requires role: ${gateResult.requiredRole}`);
      }
      if (gateResult.kind === "precondition") {
        const { failed, ruleErrors } = gateResult;
        return c.json(
          {
            error: "precondition_failed",
            message: `Transition blocked — ${failed
              .map((r) => (ruleErrors[r] ? `${RULE_MESSAGES[r]} (${ruleErrors[r]})` : RULE_MESSAGES[r]))
              .join(" ")}`,
            failed: failed.map((r) => ({
              rule: r,
              message: RULE_MESSAGES[r],
              ...(ruleErrors[r] ? { error: ruleErrors[r] } : {}),
            })),
            canForce: false,
          },
          422,
        );
      }
      // Exhaustiveness check — if a new FinishGateResult variant is added and
      // this branch forgets to handle it, TS fails here. Without this guard
      // an unhandled variant would silently fall through to the task-update
      // path, which is *exactly* the bug this handler was just fixed for.
      const _exhaustive: never = gateResult;
      return _exhaustive;
    }

    // ── Mode B autoMerge: review-approve + merge (ADR-0010 §2) ──────────
    let reviewAutoMergeSha: string | null = null;
    if (autoMerge && outcome === "approve") {
      // Self-merge gate: projects that opt into `requireDistinctReviewer`
      // (and are not soloMode) forbid the work-claim holder from merging
      // their own PR, even via auto-merge. Matches the standalone
      // `POST /tasks/:id/merge` verb — the invariant lives in review-gate.ts
      // so the two paths cannot drift.
      if (actor.type === "agent" && !actor.scopes.includes(SCOPES.GithubPrMerge)) {
        return c.json({ error: "forbidden", message: `Token missing scope: ${SCOPES.GithubPrMerge}` }, 403);
      }
      const selfMerge = checkSelfMergeGate(task, actor, task.project);
      if (!selfMerge.allowed) {
        void logAuditEvent({
          action: "task.pr_merged.blocked_self_merge",
          projectId: task.projectId,
          taskId: task.id,
          payload: {
            reason: selfMerge.reason,
            via: "task_finish",
            actorType: actor.type,
            agentTokenId: actor.type === "agent" ? actor.tokenId : undefined,
            userId: actor.type === "human" ? actor.userId : undefined,
            claimedByAgentId: task.claimedByAgentId,
            claimedByUserId: task.claimedByUserId,
          },
        });
        return c.json(
          { error: "self_merge_blocked", message: selfMergeRejectionMessage(selfMerge.reason) },
          403,
        );
      }
      const mergeResult = await performReservedMerge(c, actor, task, task, mergeMethod);
      if (!mergeResult.ok) {
        const status = mergeResult.error === "no_delegation" ? 403 : (mergeResult.status ?? 502);
        return c.json(
          mergeRefusalBody(c, mergeResult),
          status as 403 | 409 | 502,
        );
      }

      // Post-check: if the workflow required prMerged, verify it now.
      const workflowHadPrMerged =
        effectiveDefinition
          ? effectiveDefinition.transitions
              .find((t) => t.from === task.status && t.to === targetStatus)
              ?.requires?.includes("prMerged") ?? false
          : false;

      if (workflowHadPrMerged) {
        const delegate = await findDelegationUser(task.project.teamId, "allowAgentPrMerge", {
          preferUserId: actor.userId,
        });
        const postCheck = await evaluateTransitionRules(["prMerged"], {
          branchName: task.branchName,
          prUrl: task.prUrl,
          prNumber: task.prNumber,
          projectGithubRepo: task.project.githubRepo,
          githubToken: delegate?.githubAccessToken ?? null,
          afterMerge: true,
        });
        if (postCheck.failed.length > 0) {
          void logAuditEvent({
            action: "task.auto_merge_post_assert_failed",
            projectId: task.projectId,
            taskId: task.id,
            payload: { mode: "B", mergeSha: mergeResult.sha, postCheckFailed: postCheck.failed },
          });
          return c.json(
            { error: "github_error", message: "PR merge succeeded but post-check failed — prMerged rule not satisfied. Manual reconciliation required." },
            502,
          );
        }
      }

      reviewAutoMergeSha = mergeResult.sha;
    }

    const returned = reviewReturnRelease(effectiveDefinition, task.status, targetStatus, task);
    const updateData: Prisma.TaskUncheckedUpdateInput = {
      status: targetStatus,
      reviewClaimedByUserId: null,
      reviewClaimedByAgentId: null,
      reviewClaimedAt: null,
      ...returned?.data,
      ...(outcome === "request_changes" ? clearReviewPin : {}),
      ...(result !== undefined ? { result } : {}),
      ...(reviewAutoMergeSha !== null ? { autoMergeSha: reviewAutoMergeSha } : {}),
    };

    if (outcome === "approve") {
      // Clear the work claim on approval — the task is done, free the author
      updateData.claimedByUserId = null;
      updateData.claimedByAgentId = null;
      updateData.claimedAt = null;
    }
    // On request_changes the original author keeps claimedBy* and resumes,
    // unless the task goes back to the initial state (`reviewReturnRelease`).

    // Compare-and-swap: the write lands only while the row still has the
    // status, status version, work claim and review lock this branch validated
    // against (the distinct-reviewer gate decided from them). A lost race
    // answers 409 and writes nothing.
    const reviewWrite = await writeStatusCas(
      c,
      actor,
      task,
      updateData,
      targetStatus,
      taskInclude,
      reviewAutoMergeSha !== null ? { sha: reviewAutoMergeSha, via: "task_finish_auto_merge", linkedPr: linkedPrOf(task) } : null,
    );
    if (!reviewWrite.ok) return reviewWrite.response;
    const updated = reviewWrite.task;
    if (returned) auditWorkRelease(actor, task, "task_finish");

    if (outcome === "approve" && isTerminalState(effectiveDefinition, targetStatus)) {
      await acknowledgeSignalsForTask(task.id);
    }
    await emitSelfMergeNoticeIfApplicable({
      taskId: task.id,
      projectId: task.projectId,
      actor,
      project: task.project,
      before: task,
      to: targetStatus,
      definition: effectiveDefinition,
      mergeSha: reviewAutoMergeSha,
      via: reviewAutoMergeSha !== null ? "task_finish_auto_merge" : "task_finish",
    });

    const actorId = actor.type === "human" ? actor.userId : actor.tokenId;
    void logAuditEvent({
      action: "task.reviewed",
      actorId: actor.type === "human" ? actor.userId : undefined,
      projectId: task.projectId,
      taskId: task.id,
      payload: { reviewAction: outcome, from: task.status, to: targetStatus, actorType: actor.type, reviewerId: actorId, via: "task_finish" },
    });

    // Audit the autoMerge join record (ties the merge to this task finish).
    if (reviewAutoMergeSha !== null) {
      void logAuditEvent({
        action: "task.auto_merged",
        actorId: actor.type === "human" ? actor.userId : undefined,
        projectId: task.projectId,
        taskId: task.id,
        payload: { mode: "B", autoMergeSha: reviewAutoMergeSha, mergeMethod, actorType: actor.type },
      });
    }

    const reviewerName =
      actor.type === "agent"
        ? (await prisma.agentToken.findUnique({ where: { id: actor.tokenId }, select: { name: true } }))?.name ?? "Agent"
        : (await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? "Reviewer";

    if (outcome === "request_changes") {
      void emitChangesRequestedSignal(
        task.id,
        task.projectId,
        task.claimedByUserId,
        task.claimedByAgentId,
        reviewerName,
        result,
      );
    } else {
      void emitTaskApprovedSignal(
        task.id,
        task.projectId,
        task.claimedByUserId,
        task.claimedByAgentId,
        reviewerName,
        // A result another writer stored was kept: the signal carries that one.
        reviewWrite.resultKept ? (updated.result ?? undefined) : result,
      );
    }

    // M5 (task 698eeb01): calibration telemetry snapshot. Best-effort and
    // fail-open (see services/confidence-telemetry.ts) — awaited so the
    // write is attempted before responding, but a failure there can never
    // turn this response into anything other than the successful transition
    // above.
    if (outcome === "request_changes") {
      await recordBounceBack(task.id, task.projectId);
    } else if (isTerminalState(effectiveDefinition, targetStatus)) {
      await recordTerminalSnapshot({
        taskId: task.id,
        projectId: task.projectId,
        finalStatus: targetStatus,
        taskType: (task.templateData as TemplateData | null)?.taskType ?? null,
        reachedTerminal: true,
      });
    }

    return c.json({
      kind: "review",
      task: updated,
      outcome,
      ...(reviewAutoMergeSha !== null ? { autoMergeSha: reviewAutoMergeSha } : {}),
      ...(gateResult.skipped.length > 0 ? { skippedGates: gateResult.skipped } : {}),
    });
  }

  // ── Branch: self-approve (work-claim holder on a review-state non-DR task) ──
  //
  // The webhook-merge-to-review flow lands the task in `review` status with
  // only a work claim held (no review claim, because no separate reviewer has
  // picked it up). For non-REQUIRES_DISTINCT_REVIEWER projects the work-claim
  // holder may act as self-reviewer: they already own the work and the project
  // does not enforce dual control. REQUIRES_DISTINCT_REVIEWER projects still
  // get a 403 — they must use the separate review-claim path.
  //
  // Condition (at this point holdsReviewClaim is false):
  //   holdsWorkClaim && isReviewState(effectiveDefinition, task.status)
  //   && governanceMode !== REQUIRES_DISTINCT_REVIEWER
  if (
    holdsWorkClaim &&
    isReviewState(effectiveDefinition, task.status) &&
    resolveGovernanceMode(task.project) !== GovernanceMode.REQUIRES_DISTINCT_REVIEWER &&
    !task.reviewClaimedByUserId &&
    !task.reviewClaimedByAgentId
  ) {
    // Parse with the review schema — outcome is mandatory in this branch.
    const selfApprParsed = finishReviewSchema.safeParse(rawBody);
    if (!selfApprParsed.success) {
      // Give a more helpful error than the generic Zod message: the caller
      // reached this branch because the task is in review state and they hold
      // only a work claim. They need to supply `outcome` to act as
      // self-reviewer; falling through to the work-finish branch would produce
      // a misleading "Work finish requires a work state" 409.
      const { fieldErrors } = selfApprParsed.error.flatten();
      const zodMessage = fieldErrors.outcome?.[0] ?? fieldErrors.prUrl?.[0];
      return c.json(
        {
          error: "bad_request",
          message:
            `This task is in review state and you hold a work claim (no review lock). ` +
            `Provide outcome: "approve" or "request_changes" to act as self-reviewer. ` +
            (zodMessage ? `(${zodMessage})` : ""),
        },
        400,
      );
    }
    const { outcome: selfApprOutcome, result: selfApprResult, autoMerge: selfApprAutoMerge, mergeMethod: selfApprMergeMethod } = selfApprParsed.data;
    const selfApprLinkRefusal = reviewFinishLinkRefusal(c, task, selfApprParsed.data.prUrl);
    if (selfApprLinkRefusal) return selfApprLinkRefusal;

    const selfApprTargetStatus = selfApprOutcome === "approve"
      ? terminalTargetFrom(effectiveDefinition, task.status)
      : requestChangesTarget(effectiveDefinition, task.status) ?? task.status;

    // Transition gates — same path as the review-finish branch.
    const selfApprGateResult = await evaluateV2TransitionGates(
      task,
      { branchName: task.branchName, prUrl: task.prUrl, prNumber: task.prNumber },
      selfApprTargetStatus,
      actor,
      effectiveDefinition,
      selfApprAutoMerge ? ["prMerged"] : undefined,
    );
    if (!selfApprGateResult.ok) {
      if (selfApprGateResult.kind === "no_transition") {
        return c.json({ error: "bad_request", message: selfApprGateResult.message }, 400);
      }
      if (selfApprGateResult.kind === "forbidden_role") {
        return forbidden(c, `Requires role: ${selfApprGateResult.requiredRole}`);
      }
      if (selfApprGateResult.kind === "precondition") {
        const { failed, ruleErrors } = selfApprGateResult;
        return c.json(
          {
            error: "precondition_failed",
            message: `Transition blocked — ${failed
              .map((r) => (ruleErrors[r] ? `${RULE_MESSAGES[r]} (${ruleErrors[r]})` : RULE_MESSAGES[r]))
              .join(" ")}`,
            failed: failed.map((r) => ({
              rule: r,
              message: RULE_MESSAGES[r],
              ...(ruleErrors[r] ? { error: ruleErrors[r] } : {}),
            })),
            canForce: false,
          },
          422,
        );
      }
      const _exhaustive: never = selfApprGateResult;
      return _exhaustive;
    }

    // Mode B autoMerge for self-approve (same as review-finish).
    let selfApprAutoMergeSha: string | null = null;
    if (selfApprAutoMerge && selfApprOutcome === "approve") {
      if (actor.type === "agent" && !actor.scopes.includes(SCOPES.GithubPrMerge)) {
        return c.json({ error: "forbidden", message: `Token missing scope: ${SCOPES.GithubPrMerge}` }, 403);
      }
      const selfMerge = checkSelfMergeGate(task, actor, task.project);
      if (!selfMerge.allowed) {
        void logAuditEvent({
          action: "task.pr_merged.blocked_self_merge",
          projectId: task.projectId,
          taskId: task.id,
          payload: {
            reason: selfMerge.reason,
            via: "task_finish_self_approve",
            actorType: actor.type,
            agentTokenId: actor.type === "agent" ? actor.tokenId : undefined,
            userId: actor.type === "human" ? actor.userId : undefined,
            claimedByAgentId: task.claimedByAgentId,
            claimedByUserId: task.claimedByUserId,
          },
        });
        return c.json(
          { error: "self_merge_blocked", message: selfMergeRejectionMessage(selfMerge.reason) },
          403,
        );
      }
      // Approval and merge are one step here: no earlier review binds the merge,
      // and a pin left on the task is of an ended one.
      const mergeResult = await performReservedMerge(c, actor, task, { ...task, ...clearReviewPin }, selfApprMergeMethod);
      if (!mergeResult.ok) {
        const status = mergeResult.error === "no_delegation" ? 403 : (mergeResult.status ?? 502);
        return c.json(
          mergeRefusalBody(c, mergeResult),
          status as 403 | 409 | 502,
        );
      }

      // Post-check: if the workflow required prMerged, verify it now.
      // Mirrors the review-finish autoMerge post-assert (~2118-2149).
      const selfApprWorkflowHadPrMerged =
        effectiveDefinition
          ? effectiveDefinition.transitions
              .find((t) => t.from === task.status && t.to === selfApprTargetStatus)
              ?.requires?.includes("prMerged") ?? false
          : false;

      if (selfApprWorkflowHadPrMerged) {
        const selfApprDelegate = await findDelegationUser(task.project.teamId, "allowAgentPrMerge", {
          preferUserId: actor.userId,
        });
        const selfApprPostCheck = await evaluateTransitionRules(["prMerged"], {
          branchName: task.branchName,
          prUrl: task.prUrl,
          prNumber: task.prNumber,
          projectGithubRepo: task.project.githubRepo,
          githubToken: selfApprDelegate?.githubAccessToken ?? null,
          afterMerge: true,
        });
        if (selfApprPostCheck.failed.length > 0) {
          void logAuditEvent({
            action: "task.auto_merge_post_assert_failed",
            projectId: task.projectId,
            taskId: task.id,
            payload: { mode: "B_self_approve", mergeSha: mergeResult.sha, postCheckFailed: selfApprPostCheck.failed },
          });
          return c.json(
            { error: "github_error", message: "PR merge succeeded but post-check failed — prMerged rule not satisfied. Manual reconciliation required." },
            502,
          );
        }
      }

      selfApprAutoMergeSha = mergeResult.sha;
    }

    // An approval without a review lock records what it approved; after an
    // autoMerge that is the pull request just merged and its final head.
    const selfApprPin = selfApprOutcome === "approve" ? await readApprovalPin(task, actor) : null;

    const selfApprReturned = reviewReturnRelease(effectiveDefinition, task.status, selfApprTargetStatus, task);
    const selfApprUpdateData: Prisma.TaskUncheckedUpdateInput = {
      status: selfApprTargetStatus,
      // Clear the review claim slot even though it was never set — keeps the
      // columns at null (their current value) and avoids a separate check.
      reviewClaimedByUserId: null,
      reviewClaimedByAgentId: null,
      reviewClaimedAt: null,
      ...selfApprReturned?.data,
      ...(selfApprOutcome === "request_changes" ? clearReviewPin : selfApprPin),
      ...(selfApprResult !== undefined ? { result: selfApprResult } : {}),
      ...(selfApprAutoMergeSha !== null ? { autoMergeSha: selfApprAutoMergeSha } : {}),
    };

    if (selfApprOutcome === "approve") {
      // Clear the work claim on approval.
      selfApprUpdateData.claimedByUserId = null;
      selfApprUpdateData.claimedByAgentId = null;
      selfApprUpdateData.claimedAt = null;
    }
    // On request_changes the author keeps claimedBy* and resumes, unless the
    // task goes back to the initial state (`reviewReturnRelease`).

    // Compare-and-swap, same as the review-finish write above.
    const selfApprWrite = await writeStatusCas(
      c,
      actor,
      task,
      selfApprUpdateData,
      selfApprTargetStatus,
      taskInclude,
      selfApprAutoMergeSha !== null ? { sha: selfApprAutoMergeSha, via: "task_finish_self_approve_auto_merge", linkedPr: linkedPrOf(task) } : null,
      selfApprPin ? { prNumber: task.prNumber } : undefined,
    );
    if (!selfApprWrite.ok) return selfApprWrite.response;
    const selfApprUpdated = selfApprWrite.task;
    if (selfApprReturned) auditWorkRelease(actor, task, "task_finish_self_approve");

    if (selfApprOutcome === "approve" && isTerminalState(effectiveDefinition, selfApprTargetStatus)) {
      await acknowledgeSignalsForTask(task.id);
    }
    await emitSelfMergeNoticeIfApplicable({
      taskId: task.id,
      projectId: task.projectId,
      actor,
      project: task.project,
      before: task,
      to: selfApprTargetStatus,
      definition: effectiveDefinition,
      mergeSha: selfApprAutoMergeSha,
      via: selfApprAutoMergeSha !== null ? "task_finish_auto_merge" : "task_finish",
    });

    const selfApprActorId = actor.type === "human" ? actor.userId : actor.tokenId;
    void logAuditEvent({
      action: "task.reviewed",
      actorId: actor.type === "human" ? actor.userId : undefined,
      projectId: task.projectId,
      taskId: task.id,
      payload: {
        reviewAction: selfApprOutcome,
        from: task.status,
        to: selfApprTargetStatus,
        actorType: actor.type,
        reviewerId: selfApprActorId,
        via: "task_finish_self_approve",
      },
    });

    if (selfApprAutoMergeSha !== null) {
      void logAuditEvent({
        action: "task.auto_merged",
        actorId: actor.type === "human" ? actor.userId : undefined,
        projectId: task.projectId,
        taskId: task.id,
        payload: { mode: "B_self_approve", autoMergeSha: selfApprAutoMergeSha, mergeMethod: selfApprMergeMethod, actorType: actor.type },
      });
    }

    const selfApprActorName =
      actor.type === "agent"
        ? (await prisma.agentToken.findUnique({ where: { id: actor.tokenId }, select: { name: true } }))?.name ?? "Agent"
        : (await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? "Reviewer";

    if (selfApprOutcome === "request_changes") {
      void emitChangesRequestedSignal(
        task.id,
        task.projectId,
        task.claimedByUserId,
        task.claimedByAgentId,
        selfApprActorName,
        selfApprResult,
      );
    } else {
      void emitTaskApprovedSignal(
        task.id,
        task.projectId,
        task.claimedByUserId,
        task.claimedByAgentId,
        selfApprActorName,
        selfApprWrite.resultKept ? (selfApprUpdated.result ?? undefined) : selfApprResult,
      );
    }

    // M5 (task 698eeb01): calibration telemetry snapshot — mirrors the
    // review-finish branch above (see its comment for the fail-open rationale).
    if (selfApprOutcome === "request_changes") {
      await recordBounceBack(task.id, task.projectId);
    } else if (isTerminalState(effectiveDefinition, selfApprTargetStatus)) {
      await recordTerminalSnapshot({
        taskId: task.id,
        projectId: task.projectId,
        finalStatus: selfApprTargetStatus,
        taskType: (task.templateData as TemplateData | null)?.taskType ?? null,
        reachedTerminal: true,
      });
    }

    return c.json({
      kind: "review",
      task: selfApprUpdated,
      outcome: selfApprOutcome,
      ...(selfApprAutoMergeSha !== null ? { autoMergeSha: selfApprAutoMergeSha } : {}),
      ...(selfApprGateResult.skipped.length > 0 ? { skippedGates: selfApprGateResult.skipped } : {}),
    });
  }

  // Guard: work-claim holder on a review-state task that the self-approve branch
  // above skipped, because the project requires a distinct reviewer (403) or a
  // reviewer already holds the review claim (409). Rejected here with a clear
  // message, before the work-finish guard, which would produce a misleading
  // "bad_state" 409.
  if (isReviewState(effectiveDefinition, task.status)) {
    const refusal = reviewExitRefusal(c, task, held);
    if (refusal) return refusal;
  }

  // ── Branch: work finish ───────────────────────────────────────────────────

  const parsed = finishWorkSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: "bad_request", message: parsed.error.message }, 400);
  }
  const { result, prUrl, autoMerge: workAutoMerge, mergeMethod: workMergeMethod } = parsed.data;

  // ── Retry idempotency (ADR-0010 §8) ──────────────────────────────────
  if (workAutoMerge) {
    const otherPr = prUrl !== undefined && !namesLinkedPr(task, prUrl);
    // Short-circuit: task already in a terminal state + autoMergeSha set →
    // return existing. A finished task takes no other link.
    if (isTerminalState(effectiveDefinition, task.status) && task.autoMergeSha) {
      if (otherPr) {
        return c.json(
          {
            error: "bad_state",
            message:
              `This task is finished in '${task.status}' and records the merge of ${task.prUrl ?? `#${task.prNumber}`} (${task.autoMergeSha}). ` +
              "prUrl names another pull request, which was neither recorded nor merged.",
          },
          409,
        );
      }
      return c.json({ kind: "work", task, targetStatus: task.status, autoMergeSha: task.autoMergeSha });
    }
    // Mid-flight recovery: task still in a work state + autoMergeSha set →
    // check if the merge actually succeeded on GitHub and skip re-merging.
    // It ends the task, so it has to pass the approval gate; a caller who does
    // not is answered by the mode check below. The recorded merge is not of
    // another pull request the request names: the normal path below takes that.
    if (
      !otherPr &&
      isWorkState(effectiveDefinition, task.status) &&
      task.autoMergeSha &&
      checkReviewApprovalGate(task, actor, task.project).allowed
    ) {
      // The state the merge ends the task in, from where it stands now.
      const recoveredStatus = terminalTargetFrom(effectiveDefinition, task.status);
      // The merge succeeded in a prior call but the transition didn't complete.
      // Verify via prMerged rule, then proceed to transition only.
      const delegate = await findDelegationUser(task.project.teamId, "allowAgentPrMerge", {
        preferUserId: actor.userId,
      });
      const postCheck = await evaluateTransitionRules(["prMerged"], {
        branchName: task.branchName,
        prUrl: task.prUrl,
        prNumber: task.prNumber,
        projectGithubRepo: task.project.githubRepo,
        githubToken: delegate?.githubAccessToken ?? null,
        afterMerge: true,
      });
      if (postCheck.failed.length === 0) {
        // PR is merged on GitHub — complete the transition without re-calling merge.
        // The stored commit may be of a pull request the task had before, so
        // only the one GitHub names for the linked one is recorded.
        const mergedAs = await readMergeCommit(task, delegate?.githubAccessToken ?? null);
        // Compare-and-swap, same as the review-finish write above.
        // The PR is already merged, so a lost race completes against the
        // webhook-moved row or answers the merged-but-changed 409.
        const recoveredWrite = await writeStatusCas(
          c,
          actor,
          task,
          {
            status: recoveredStatus,
            ...clearAllClaims,
            ...(await readApprovalPin(task, actor)),
            // Set here: under a review lock there is no record that carries it.
            autoMergeSha: mergedAs,
            ...(result !== undefined ? { result } : {}),
          },
          recoveredStatus,
          taskInclude,
          {
            sha: mergedAs,
            via: "task_finish_auto_merge_recovery",
            // The commit was read for this pull request; a relink since then ends in a 409.
            linkedPr: linkedPrOf(task),
            mergedBefore: true,
          },
        );
        if (!recoveredWrite.ok) return recoveredWrite.response;
        const recovered = recoveredWrite.task; // its commit is reported: a retry may keep another writer's
        await acknowledgeSignalsForTask(task.id);
        // Mid-flight recovery: the merge happened in a prior request that
        // never got to emit the notice. Emit it now so the human-visibility
        // path isn't skipped on retries.
        await emitSelfMergeNoticeIfApplicable({
          taskId: task.id,
          projectId: task.projectId,
          actor,
          project: task.project,
          before: task,
          to: recoveredStatus,
          definition: effectiveDefinition,
          mergeSha: recovered.autoMergeSha,
          via: "task_finish_auto_merge",
        });
        void logAuditEvent({
          action: "task.transitioned",
          actorId: actor.type === "human" ? actor.userId : undefined,
          projectId: task.projectId,
          taskId: task.id,
          payload: { from: task.status, to: recoveredStatus, actorType: actor.type, via: "task_finish", recovery: true },
        });
        return c.json({ kind: "work", task: recovered, targetStatus: recoveredStatus, autoMergeSha: recovered.autoMergeSha });
      }
      // PR not yet merged despite having autoMergeSha — fall through to
      // the normal merge path (GitHub answers a repeated merge with its commit).
    }
  }

  if (!isWorkState(effectiveDefinition, task.status)) {
    return c.json(
      { error: "bad_state", message: `Work finish requires a work state (non-initial, non-terminal), got '${task.status}'` },
      409,
    );
  }

  // ── Phase 3 grounding finish-gate (ADR-0013) ─────────────────────────
  //
  // Placed AFTER the retry-idempotency short-circuit and the isWorkState
  // guard so a replayed finish on an already-done task hits the terminal
  // guard first, avoiding (a) unbounded bypass-audit growth and (b) a
  // misleading `grounding_required` 409 where `bad_state` is the real
  // answer.
  const groundingRefusal = await groundingFinishRefusal(c, task, actor);
  if (groundingRefusal) return groundingRefusal;

  // When autoMerge is requested, hard-set targetStatus to the terminal state
  // the workflow ends the task in from here (`done` in the built-in workflow)
  // and verify the workflow actually has that edge (ADR-0010 §2 Mode A).
  let targetStatus: string;
  if (workAutoMerge) {
    if (resolveGovernanceMode(task.project) !== GovernanceMode.AUTONOMOUS) {
      return c.json(
        {
          error: "autonomous_mode_required",
          message:
            "autoMerge on a work claim requires governanceMode=AUTONOMOUS (formerly soloMode=true)",
        },
        403,
      );
    }
    targetStatus = terminalTargetFrom(effectiveDefinition, task.status);
  } else {
    targetStatus = finishTargetFrom(effectiveDefinition, task.status);
  }

  // A workflow without a review state sends the work finish straight to a
  // terminal state. Under a required distinct reviewer that is an approval by
  // the worker, so the gate refuses it.
  if (isTerminalState(effectiveDefinition, targetStatus)) {
    const gate = checkReviewApprovalGate(task, actor, task.project);
    if (!gate.allowed) {
      void logAuditEvent({
        action: "task.review_rejected_self_reviewer",
        actorId: actor.type === "human" ? actor.userId : undefined,
        projectId: task.projectId,
        taskId: task.id,
        payload: {
          reason: gate.reason,
          actorType: actor.type,
          agentTokenId: actor.type === "agent" ? actor.tokenId : null,
          endpoint: "task_finish",
          claimedByUserId: task.claimedByUserId,
          claimedByAgentId: task.claimedByAgentId,
          reviewClaimedByUserId: task.reviewClaimedByUserId,
          reviewClaimedByAgentId: task.reviewClaimedByAgentId,
        },
      });
      return forbidden(c, terminalWithoutReviewMessage());
    }
  }

  // Link and number of a prUrl payload, the same rule as submit-pr and PATCH
  // (services/pr-fields.ts). Done once, up-front, so both the gate context and
  // the DB write see the same number.
  let prNumber: number | null = null;
  // What the write stores: the canonical spelling, or the stored text on a repeat.
  let linkUrl: string | undefined;
  // Set when the link names another pull request than the recorded merge is of.
  let linkDrops: { autoMergeSha?: null } = {};
  if (prUrl) {
    const link = judgePrLink(task, { prUrl }, { repeated: "derive" });
    if (!link.ok) return c.json(link.body, link.status);
    prNumber = (link.fields as PrFields).prNumber ?? null;
    linkUrl = link.fields.prUrl;
    if (link.fields.autoMergeSha === null) linkDrops = { autoMergeSha: null };
  }
  // A new link was checked against these repositories; the write needs them unchanged.
  const linkReposWhere = changesPrLink(task, { prUrl: linkUrl }) ? prLinkReposWhere(task) : undefined;

  // Transition gates (branchPresent / prPresent / ciGreen / prMerged).
  // When autoMerge is requested, strip prMerged from the pre-check.
  const gateResult = await evaluateV2TransitionGates(
    task,
    {
      branchName: task.branchName,
      prUrl: linkUrl ?? task.prUrl,
      prNumber: prNumber ?? task.prNumber,
    },
    targetStatus,
    actor,
    effectiveDefinition,
    workAutoMerge ? ["prMerged"] : undefined,
  );
  if (!gateResult.ok) {
    if (gateResult.kind === "no_transition") {
      return c.json({ error: "bad_request", message: gateResult.message }, 400);
    }
    if (gateResult.kind === "forbidden_role") {
      return forbidden(c, `Requires role: ${gateResult.requiredRole}`);
    }
    if (gateResult.kind === "precondition") {
      const { failed, ruleErrors } = gateResult;
      return c.json(
        {
          error: "precondition_failed",
          message: `Transition blocked — ${failed
            .map((r) => (ruleErrors[r] ? `${RULE_MESSAGES[r]} (${ruleErrors[r]})` : RULE_MESSAGES[r]))
            .join(" ")}`,
          failed: failed.map((r) => ({
            rule: r,
            message: RULE_MESSAGES[r],
            ...(ruleErrors[r] ? { error: ruleErrors[r] } : {}),
          })),
          canForce: false,
        },
        422,
      );
    }
    const _exhaustive: never = gateResult;
    return _exhaustive;
  }

  // ── Mode A autoMerge: solo work-claim merge (ADR-0010 §2) ────────────
  let workAutoMergeSha: string | null = null;
  if (workAutoMerge) {
    if (actor.type === "agent" && !actor.scopes.includes(SCOPES.GithubPrMerge)) {
      return c.json({ error: "forbidden", message: `Token missing scope: ${SCOPES.GithubPrMerge}` }, 403);
    }
    // Self-merge gate is a no-op in soloMode (which Mode A requires anyway),
    // but keep the call site symmetric with Mode B so the invariant is
    // visible in one place.
    const selfMerge = checkSelfMergeGate(task, actor, task.project);
    if (!selfMerge.allowed) {
      void logAuditEvent({
        action: "task.pr_merged.blocked_self_merge",
        projectId: task.projectId,
        taskId: task.id,
        payload: {
          reason: selfMerge.reason,
          via: "task_finish_mode_a",
          actorType: actor.type,
          agentTokenId: actor.type === "agent" ? actor.tokenId : undefined,
        },
      });
      return c.json(
        { error: "self_merge_blocked", message: selfMergeRejectionMessage(selfMerge.reason) },
        403,
      );
    }
    // Merge payload-derived prNumber onto task so performPrMerge sees it
    // even when prNumber is not yet in the DB (task_finish { prUrl } shorthand).
    // Approval and merge are one step here: no earlier review binds the merge,
    // and a pin left on the task is of an ended one.
    const mergeResult = await performReservedMerge(c, actor, task, { ...task, ...clearReviewPin, prUrl: linkUrl ?? task.prUrl, prNumber: prNumber ?? task.prNumber }, workMergeMethod);
    if (!mergeResult.ok) {
      const status = mergeResult.error === "no_delegation" ? 403 : (mergeResult.status ?? 502);
      return c.json(
        mergeRefusalBody(c, mergeResult),
        status as 403 | 409 | 502,
      );
    }

    // Post-check: if the workflow required prMerged, verify it now.
    const workflowHadPrMerged =
      effectiveDefinition
        ? effectiveDefinition.transitions
            .find((t) => t.from === task.status && t.to === targetStatus)
            ?.requires?.includes("prMerged") ?? false
        : false;

    if (workflowHadPrMerged) {
      const delegate = await findDelegationUser(task.project.teamId, "allowAgentPrMerge", {
        preferUserId: actor.userId,
      });
      const postCheck = await evaluateTransitionRules(["prMerged"], {
        branchName: task.branchName,
        prUrl: linkUrl ?? task.prUrl,
        prNumber: prNumber ?? task.prNumber,
        projectGithubRepo: task.project.githubRepo,
        githubToken: delegate?.githubAccessToken ?? null,
        afterMerge: true,
      });
      if (postCheck.failed.length > 0) {
        void logAuditEvent({
          action: "task.auto_merge_post_assert_failed",
          projectId: task.projectId,
          taskId: task.id,
          payload: { mode: "A", mergeSha: mergeResult.sha, postCheckFailed: postCheck.failed },
        });
        return c.json(
          { error: "github_error", message: "PR merge succeeded but post-check failed — prMerged rule not satisfied. Manual reconciliation required." },
          502,
        );
      }
    }

    workAutoMergeSha = mergeResult.sha;
  }

  // A work finish into a terminal state approves the task without a review
  // lock, so it records what it approved: the PR this request names, else the
  // task's. After an autoMerge that is the PR just merged and its final head.
  const workPin = isTerminalState(effectiveDefinition, targetStatus)
    ? await readApprovalPin({ ...task, prNumber: prNumber ?? task.prNumber }, actor)
    : null;

  const updateData: Prisma.TaskUncheckedUpdateInput = {
    status: targetStatus,
    ...(linkUrl !== undefined ? { prUrl: linkUrl } : {}),
    ...(prNumber !== null ? { prNumber } : {}),
    ...linkDrops,
    ...workPin,
    ...(result !== undefined ? { result } : {}),
    ...(workAutoMergeSha !== null ? { autoMergeSha: workAutoMergeSha } : {}),
  };

  // Clear work claim only when going to a terminal state. If going to review,
  // keep the claim so the original author resumes if changes are requested.
  if (isTerminalState(effectiveDefinition, targetStatus)) {
    updateData.claimedByUserId = null;
    updateData.claimedByAgentId = null;
    updateData.claimedAt = null;
  }

  // Compare-and-swap, same as the review-finish write above.
  const workWrite = await writeStatusCas(
    c,
    actor,
    task,
    updateData,
    targetStatus,
    taskInclude,
    // The merge was of the link this request names; the row may still hold the one it had.
    workAutoMergeSha !== null
      ? { sha: workAutoMergeSha, via: "task_finish_auto_merge", linkedPr: linkedPrOf(task, prNumber ?? task.prNumber) }
      : null,
    { ...linkReposWhere, ...(workPin ? { prNumber: task.prNumber } : {}) },
  );
  if (!workWrite.ok) return workWrite.response;
  const updated = workWrite.task;

  if (isTerminalState(effectiveDefinition, targetStatus)) {
    await acknowledgeSignalsForTask(task.id);
  }
  await emitSelfMergeNoticeIfApplicable({
    taskId: task.id,
    projectId: task.projectId,
    actor,
    project: task.project,
    before: task,
    to: targetStatus,
    definition: effectiveDefinition,
    mergeSha: workAutoMergeSha,
    via: workAutoMergeSha !== null ? "task_finish_auto_merge" : "task_finish",
  });

  void logAuditEvent({
    action: "task.transitioned",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: { from: task.status, to: targetStatus, actorType: actor.type, via: "task_finish" },
  });

  // Audit the autoMerge join record.
  if (workAutoMergeSha !== null) {
    void logAuditEvent({
      action: "task.auto_merged",
      actorId: actor.type === "human" ? actor.userId : undefined,
      projectId: task.projectId,
      taskId: task.id,
      payload: { mode: "A", autoMergeSha: workAutoMergeSha, mergeMethod: workMergeMethod, actorType: actor.type },
    });
  }

  // Audit a foreign-deliverable prUrl link — only when the effective repo
  // actually diverges from project.githubRepo (an active override), so
  // ordinary same-repo tasks don't drown the log.
  if (prUrl) {
    const effectiveRepo = effectiveDeliverableRepo(task, task.project);
    if (isForeignDeliverable(task, task.project)) {
      void logAuditEvent({
        action: "task.foreign_pr_linked",
        actorId: actor.type === "human" ? actor.userId : undefined,
        projectId: task.projectId,
        taskId: task.id,
        payload: { prUrl: linkUrl, deliverableRepo: effectiveRepo, projectRepo: task.project.githubRepo, actorType: actor.type, via: "task_finish" },
      });
    }
  }

  // If we just moved the task into a review state, notify potential reviewers
  if (isReviewState(effectiveDefinition, targetStatus)) {
    void emitReviewSignal(
      task.id,
      task.projectId,
      task.claimedByUserId,
      task.claimedByAgentId,
    );
  }

  return c.json({
    kind: "work",
    task: updated,
    targetStatus,
    ...(workAutoMergeSha !== null ? { autoMergeSha: workAutoMergeSha } : {}),
    ...(gateResult.skipped.length > 0 ? { skippedGates: gateResult.skipped } : {}),
  });
});

// ── Agent advance (v2 MCP) ───────────────────────────────────────────────────
//
// Moves a work-claimed task along one FORWARD edge of its effective workflow
// to another work stage, keeping the work claim. "Forward" is the state order
// of the definition (see `resolveAdvanceTarget` in default-workflow.ts): the
// target is listed later in `def.states` than the current state. A target
// that is review-like or terminal is refused with a pointer at task_finish,
// which owns those moves (review signal, claim cleared on a terminal state),
// so a four-state workflow has nothing to advance (in_progress only leads
// into review and done) and behaves exactly as before.
//
// Body: { to? }. Without `to`, the single advance target is taken; several
// are a 409 listing them. With `to`, it must be one of them.
//
// Gates and the status write are the finish route's: evaluateV2TransitionGates
// on the chosen edge (branchName / prUrl / prNumber from the task row, there is
// no PR payload), then the writeStatusCas compare-and-swap. An Idempotency-Key
// header makes a retry replay the stored 2xx response instead of advancing a
// second time (services/idempotency.ts, the store the PR routes use); without
// the header every call executes.
//
// The claim check, the edge choice, its refusals and the response preview are
// shared with the Grounding direct route (services/task-advance.ts), which
// serves this path for a Grounding-provisioned task through the Grounding
// mutation protocol; only an unprovisioned task reaches this handler.
const advanceIdempotencyKeySchema = sharedAdvanceIdempotencyKeySchema;

taskRouter.post("/tasks/:id/advance", async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent" && !actor.scopes.includes("tasks:transition")) {
    return forbidden(c, "Missing scope: tasks:transition");
  }

  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    include: {
      workflow: true,
      project: { select: { id: true, name: true, slug: true, teamId: true, githubRepo: true } },
      ...taskInclude,
    },
  });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  const parsed = advanceTaskSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: "bad_request", message: parsed.error.message }, 400);
  }
  const requested = parsed.data.to;

  const headerKey = c.req.header("Idempotency-Key");
  const key = headerKey === undefined ? undefined : advanceIdempotencyKeySchema.safeParse(headerKey);
  if (key?.success === false) {
    return c.json({ error: "validation_error", message: "Invalid Idempotency-Key header" }, 400);
  }

  const advance = async (): Promise<Response> => {
    const effectiveDefinition = await resolveEffectiveDefinition(task, prisma);
    const from = task.status;
    const decision = decideAdvance(effectiveDefinition, task, actor, requested);
    if (!decision.ok) return c.json(decision.body, decision.status);
    const targetStatus = decision.to;

    // Same gate evaluation as the work finish, on the chosen edge. The task
    // row is the whole gate context: task_advance takes no PR payload.
    const gateResult = await evaluateV2TransitionGates(
      task,
      { branchName: task.branchName, prUrl: task.prUrl, prNumber: task.prNumber },
      targetStatus,
      actor,
      effectiveDefinition,
    );
    if (!gateResult.ok) {
      if (gateResult.kind === "no_transition") {
        return c.json({ error: "bad_request", message: gateResult.message }, 400);
      }
      if (gateResult.kind === "forbidden_role") {
        return forbidden(c, `Requires role: ${gateResult.requiredRole}`);
      }
      if (gateResult.kind === "precondition") {
        const { failed, ruleErrors } = gateResult;
        return c.json(
          {
            error: "precondition_failed",
            message: `Transition blocked — ${failed
              .map((r) => (ruleErrors[r] ? `${RULE_MESSAGES[r]} (${ruleErrors[r]})` : RULE_MESSAGES[r]))
              .join(" ")}`,
            failed: failed.map((r) => ({
              rule: r,
              message: RULE_MESSAGES[r],
              ...(ruleErrors[r] ? { error: ruleErrors[r] } : {}),
            })),
            canForce: false,
          },
          422,
        );
      }
      const _exhaustive: never = gateResult;
      return _exhaustive;
    }

    // Compare-and-swap, same as the finish writes: lands only while the row
    // still has the status, status version and claims validated above. The
    // work claim is kept (the target is a work stage, never terminal).
    const write = await writeStatusCas(c, actor, task, { status: targetStatus }, targetStatus, taskInclude, null);
    if (!write.ok) return write.response;

    void logAuditEvent({
      action: "task.transitioned",
      actorId: actor.type === "human" ? actor.userId : undefined,
      projectId: task.projectId,
      taskId: task.id,
      payload: { from, to: targetStatus, actorType: actor.type, via: "task_advance" },
    });

    return c.json({
      ...advanceResponseFields(effectiveDefinition, from, targetStatus),
      task: write.task,
      ...(gateResult.skipped.length > 0 ? { skippedGates: gateResult.skipped } : {}),
    });
  };

  try {
    const outcome = await withIdempotency(
      {
        projectId: task.projectId,
        verb: "task_advance",
        idempotencyKey: key?.data,
        // The key is scoped to the task, the requested edge and the caller:
        // another caller reusing it on the same task gets a conflict, not a
        // success-shaped replay of a move it was never allowed to make.
        payload: {
          taskId: task.id,
          to: requested ?? null,
          caller: actor.type === "human" ? { type: "human", id: actor.userId } : { type: "agent", id: actor.tokenId },
        },
      },
      async () => {
        const response = await advance();
        return { status: response.status, body: (await response.json()) as unknown };
      },
    );
    if (outcome.replayed) c.header("X-Idempotent-Replay", "true");
    return c.json(outcome.body as Record<string, unknown>, outcome.status as ContentfulStatusCode);
  } catch (error) {
    if (error instanceof ConflictError) return conflict(c, error.message);
    throw error;
  }
});

// ── Agent PR submission (v2 MCP) ─────────────────────────────────────────────
//
// Writes `branchName`, `prUrl`, `prNumber` atomically on a work-claimed task.
// Not a transition. Closes the v2 gap where `task_finish` accepts prUrl but
// not branchName, making `branchPresent`-gated workflows unsatisfiable
// without falling back to the deprecated v1 `tasks_update` path.
//
// Semantics:
// - Work claim, work state, cross-repo guard and URL/number match are
//   `prFieldsRule`, shared with the agent lane of PATCH. A review-claim
//   holder is rejected, and so is every state that is not a work state.
// - Re-submission is allowed and overwrites. The audit event records the
//   previous values for diff reconstruction, BUT audit is supplementary per
//   `services/audit.ts` — history is best-effort, not durable.
// - No signal emitted. A broadcast signal would need a concrete recipient
//   rule (none exists today); deferred until there's a real consumer.
// - No gate evaluation — that happens on the next `task_finish` call.
//
// Scope reuses `tasks:transition`. Submitting a PR is strictly weaker than
// finishing, so the existing scope covers it; a narrower `tasks:submit_pr`
// scope is future work if a submitter-only role is ever needed.

taskRouter.post("/tasks/:id/submit-pr", async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent" && !actor.scopes.includes("tasks:transition")) {
    return forbidden(c, "Missing scope: tasks:transition");
  }

  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    include: {
      workflow: true,
      project: true,
    },
  });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  // The work claim, a work state, the cross-repo guard and a number matching
  // the URL, shared with the agent lane of PATCH. A task in review takes no new
  // PR link: a request for changes moves it back to a work state first.
  const ruled = await prFieldsRule(prisma, task, actor, async () => {
    const rawBody = await c.req.json().catch(() => ({}));
    const parsed = submitPrSchema.safeParse(rawBody);
    if (!parsed.success) {
      return { ok: false, status: 400, body: { error: "bad_request", message: parsed.error.message } };
    }
    return { ok: true, fields: parsed.data };
  });
  if (!ruled.ok) return c.json(ruled.body, ruled.status);
  const { branchName, prUrl, prNumber, autoMergeSha } = ruled.fields;

  const groundingMode = await selectGroundingRouteContext(prisma, { taskId: task.id, projectId: task.projectId });
  if (groundingMode.mode !== "UNPROVISIONED") await authorizeDirectSubmission(prisma, task.id, actor);

  // Authorship verification (defense-in-depth, ADR-0010 §7 follow-up):
  // Check that the PR was created by the delegation user. A compromised
  // agent token in the correct repo could otherwise submit someone else's
  // PR and later autoMerge it. Fail-open on GitHub API errors (this is
  // belt-and-braces, not the primary wall, branch protection is).
  //
  // The lookup uses only the acting user's own GitHub connection (see
  // findDelegationUser in services/github-delegation.ts), so the PR must be
  // authored by that user. When that user has no such connection the check is
  // skipped.
  if (task.project.githubRepo && task.project.teamId) {
    const projectRepo = parseOwnerRepo(task.project.githubRepo);
    if (projectRepo) {
      const delegationUser = await findDelegationUser(task.project.teamId, "allowAgentPrCreate", {
        preferUserId: actor.userId,
      });
      if (delegationUser) {
        try {
          const ghRes = await fetch(
            `https://api.github.com/repos/${projectRepo.owner}/${projectRepo.repo}/pulls/${prNumber}`,
            {
              headers: {
                Authorization: `Bearer ${delegationUser.githubAccessToken}`,
                Accept: "application/vnd.github+json",
                "User-Agent": "agent-tasks-bot",
              },
            },
          );
          if (ghRes.ok) {
            const pr = (await ghRes.json()) as { user?: { login?: string } };
            const prAuthor = pr.user?.login?.toLowerCase();
            const delegationLogin = delegationUser.login.toLowerCase();
            if (prAuthor && prAuthor !== delegationLogin) {
              void logAuditEvent({
                action: "task.pr_submitted",
                projectId: task.projectId,
                taskId: task.id,
                payload: {
                  rejected: true,
                  reason: "pr_author_mismatch",
                  prAuthor: pr.user?.login,
                  delegationLogin: delegationUser.login,
                  prUrl,
                  prNumber,
                },
              });
              return c.json(
                {
                  error: "pr_author_mismatch",
                  message: `PR #${prNumber} was created by '${pr.user?.login}', not by the delegation user '${delegationUser.login}'. Only PRs authored by the delegation user can be submitted.`,
                },
                403,
              );
            }
          }
          // Non-ok responses (404, 403, etc.) → fail open, log for visibility
          if (!ghRes.ok) {
            logger.warn(
              {
                component: "authorship-check",
                ghStatus: ghRes.status,
                prNumber,
                repo: task.project.githubRepo,
              },
              "GitHub API non-ok — skipping authorship check",
            );
          }
        } catch (err) {
          // Network error → fail open
          logger.warn(
            {
              component: "authorship-check",
              prNumber,
              errMessage: err instanceof Error ? err.message : String(err),
            },
            "GitHub API unreachable — skipping authorship check",
          );
        }
      }
    }
  }

  if (groundingMode.mode !== "UNPROVISIONED") {
    const result = await mutateDirectTask(prisma, task, actor, "submit-pr", { branchName, prUrl, prNumber });
    return c.json({ kind: "submit_pr", ...result });
  }

  const written = await writePrFields(c, actor, task, { branchName, prUrl, prNumber, autoMergeSha }, "submit_pr");
  if (!written.ok) return written.response;
  return c.json({ kind: "submit_pr", task: written.task });
});

// ── Agent abandon (v2 MCP) ───────────────────────────────────────────────────
//
// Explicit bail-out. Releases the active claim (work or review) without
// finishing. Work claim → task back to `open`. Review claim → task stays in
// `review` with the review lock cleared so someone else can pick it up.
//
// See ADR 0008.

taskRouter.post("/tasks/:id/abandon", async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent" && !actor.scopes.includes("tasks:claim")) {
    return forbidden(c, "Missing scope: tasks:claim");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  const holdsWorkClaim =
    (actor.type === "human" && task.claimedByUserId === actor.userId) ||
    (actor.type === "agent" && task.claimedByAgentId === actor.tokenId);
  const holdsReviewClaim =
    (actor.type === "human" && task.reviewClaimedByUserId === actor.userId) ||
    (actor.type === "agent" && task.reviewClaimedByAgentId === actor.tokenId);

  if (!holdsWorkClaim && !holdsReviewClaim) {
    return forbidden(
      c,
      "You do not hold a claim on this task. There is nothing to abandon; call task_start first if you intended to pick this task up.",
    );
  }

  const effectiveDef = await resolveEffectiveDefinition(task, prisma);

  // Reject abandoning a work claim while the task is already in review.
  // Clearing the work claim here would leave an orphan: the task stays in
  // review, but `request_changes` relies on the retained work claim to
  // auto-resume the author. Force the author to wait for the reviewer.
  if (holdsWorkClaim && !holdsReviewClaim && isReviewState(effectiveDef, task.status)) {
    return c.json(
      {
        error: "bad_state",
        message:
          "Cannot abandon a work claim while the task is in review. Wait for the reviewer to approve or request changes.",
      },
      409,
    );
  }

  const updateData: Prisma.TaskUncheckedUpdateManyInput = {};
  // Build a holder-guarded where so the clear is an atomic compare-and-swap:
  // holdsWorkClaim/holdsReviewClaim were read at load time, so a stale abandon
  // must not wipe a work/review claim another actor acquired in the race
  // window. Mirrors the /release and /review/release guards.
  const claimGuard: Prisma.TaskWhereInput = { id: task.id };
  if (holdsWorkClaim) {
    updateData.claimedByUserId = null;
    updateData.claimedByAgentId = null;
    updateData.claimedAt = null;
    // Only reset status to initial when we were in a work state.
    // If the task is already in review, we rejected above.
    if (isWorkState(effectiveDef, task.status)) {
      updateData.status = effectiveDef.initialState;
      updateData.statusVersion = STATUS_VERSION_BUMP.statusVersion;
    }
    if (actor.type === "human") claimGuard.claimedByUserId = actor.userId;
    else claimGuard.claimedByAgentId = actor.tokenId;
    // The work-claim branch decides from the status it read (it refuses while
    // the task is in review and resets a work state to the initial state), so
    // the write also lands only while that status and its version still hold.
    Object.assign(claimGuard, taskStatusVersionWhere(task));
  }
  if (holdsReviewClaim) {
    updateData.reviewClaimedByUserId = null;
    updateData.reviewClaimedByAgentId = null;
    updateData.reviewClaimedAt = null;
    Object.assign(updateData, clearReviewPin);
    if (actor.type === "human") claimGuard.reviewClaimedByUserId = actor.userId;
    else claimGuard.reviewClaimedByAgentId = actor.tokenId;
  }

  // This write runs outside a grounding transaction, so a serialization
  // failure or deadlock reaches here as the raw database error.
  let abandonResult: { count: number };
  try {
    abandonResult = await prisma.task.updateMany({
      where: withNoLiveMergeReservation(claimGuard),
      data: updateData,
    });
  } catch (error) {
    if (isTransactionConflict(error)) return claimWriteConflictResponse(c);
    throw error;
  }
  if (abandonResult.count === 0) {
    return conflictOrMergeInProgress(c, task.id, CLAIM_RELEASE_LOST_CONFLICT_MESSAGE);
  }

  // updateMany cannot use `include`, so re-fetch the freshly released row.
  const updated = await prisma.task.findUnique({
    where: { id: task.id },
    include: taskInclude,
  });
  if (!updated) return notFound(c);

  void logAuditEvent({
    action: "task.released",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: {
      actorType: actor.type,
      claimType: holdsReviewClaim ? "review" : "work",
      via: "task_abandon",
    },
  });

  return c.json({ task: await withInReviewState(updated, prisma) });
});

// ── Creator abandon (v2 MCP) ──────────────────────────────────────────────────
//
// Fixes the structural deadlock described in task 7a1360da: a task filed in
// the wrong project (wrong deliverableRepo) can never reach `prPresent` /
// `pr_repo_matches_project`, so task_finish and task_submit_pr both hard-
// refuse it. The only prior workaround was filing a NEW task in the right
// project and leaving the old one open forever: agents had no path to close
// it out (no status=abandoned write, and DELETE below is human-only).
//
// Deliberately narrow (orchestrator decision, task 7a1360da batch 19):
//   - creator-only: task.createdByAgentId === actor.tokenId. No
//     allowNonCreatorRespec-style relaxation and no `force` escape hatch.
//   - open OR backlog, fully unclaimed (no work or review claim by ANYONE).
//     T-002/D6 extended this from open-only so a creator-agent can also
//     withdraw its own not-yet-promoted backlog task without waiting on an
//     operator; mirrors task_respec's CAS guard above (also status-scoped
//     the same open-or-backlog way, see that route below).
//   - agent-only. Humans already have DELETE for an open+unclaimed task they
//     can see; this verb exists only because agents cannot call DELETE (see
//     `taskRouter.delete` below, which rejects `actor.type !== "human"`).
//     No human path is touched by this route.
//
// `abandoned` is not a state of the workflow engine (routes/workflows.ts
// RESERVED_STATE_NAMES: a workflow definition cannot declare a state or an
// edge named `abandoned`), so this write bypasses the transition graph
// entirely, the same way the
// claim-abandon route above resets `status` to `effectiveDef.initialState`
// without going through a transition. This is not new surface for the
// `status` column either: the project-browse and claimable status filters
// above already accept "abandoned" as a valid filter value (docs/okf/claim-
// model.md documents `status` as a free String, checked only at the input
// edges against the workflow's states plus backlog and abandoned). But this route IS the first thing that makes that
// value reachable in production: before it, no verb ever wrote a non-"done"
// terminal disposition (`task_abandon` resets `status` back to
// `initialState`, it never writes "abandoned"; see the signal 4 note in
// services/confidence-telemetry.ts for the disposition this route now
// records), so the "abandoned disappears from views /
// blockedBy never unblocks on it" gaps below were latent, not exercised,
// until this route existed to write the value at all.
//
// Default-view scope, precisely: `GET /tasks/claimable` (`isExplicitSearch`
// above) and `POST /tasks/pickup` (`status: "open"` / `status: "review"`
// literals) both filter status explicitly, so an abandoned task drops out
// of THOSE two views for free. `GET /projects/:id/tasks` and
// `GET /teams/:id/tasks` apply NO status filter at all when the caller
// omits `?status=` — every status, "abandoned" included, comes back and
// renders on the dashboard. That is correct today: humans are meant to see
// an abandoned task there (it is how a project admin finds one to restore,
// see the "abandoned -> initialState" PATCH special case in the human
// status-write block below) — just not implicitly assumed to be filtered.
//
// Recovery: `abandoned` is not a dead end. It is recoverable ONLY by a
// project admin, via `PATCH /tasks/:id { status: <effectiveDef.
// initialState> }` — see that route's special case below for the from=
// "abandoned" branch. No agent path and no other target status exists;
// every other from="abandoned" write 400s.
//
// The gap this used to leave open, closed by task 5200f326: `blockedBy`
// dependency gating (`ABANDONED_STATUS` and `findUnresolvedBlockers` above,
// used at task_pickup and at the task_start / POST /tasks/:id/claim checks)
// now treats `abandoned` like a terminal state of the blocker's workflow
// (`done` in the built-in one), so a dependent whose sole blocker gets
// creator-abandoned here becomes claimable again instead of deadlocked
// forever. Deliberately a predicate change only, not auto-detach: the
// blockedBy edge itself is left intact for audit/history.
const creatorAbandonSchema = z.object({
  reason: z.string().trim().min(1).max(2000).optional(),
});

const CREATOR_ABANDON_STATE_CONFLICT_MESSAGE = "Task must be open or backlog and unclaimed to creator-abandon";
// The write's own compare-and-swap lost: the precondition may still hold and
// only the status version moved (a round trip back to open), so the text does
// not claim the precondition failed. The prefix stays byte-identical because
// the MCP server maps the 409 by matching "open or backlog and unclaimed to creator-abandon" (and the older "open and unclaimed" text).
const CREATOR_ABANDON_WRITE_LOST_CONFLICT_MESSAGE =
  `${CREATOR_ABANDON_STATE_CONFLICT_MESSAGE}, or it changed before the request completed`;

taskRouter.post("/tasks/:id/creator-abandon", async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type !== "agent") {
    return forbidden(c, "creator-abandon is agent-only; humans can delete an open task directly");
  }
  if (!actor.scopes.includes("tasks:update")) {
    return forbidden(c, "Missing scope: tasks:update");
  }

  // Optional body: `{ reason?: string }`. No-body callers (the historic
  // task_abandon no-body form) are preserved via the `catch(() => ({}))`
  // fallback, same pattern as /tasks/:id/start above.
  const rawBody = await c.req.json().catch(() => ({}));
  const parsedBody = creatorAbandonSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return c.json({ error: "bad_request", message: parsedBody.error.message }, 400);
  }
  const { reason } = parsedBody.data;

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  if (task.createdByAgentId !== actor.tokenId) {
    return forbidden(c, "Only the task's creator can creator-abandon it");
  }

  // Fast-path state check. The atomic updateMany below is the real guard
  // (TOCTOU-safe); this lets the common "wrong state" case short-circuit
  // with a clear message before attempting the write (mirrors task_respec).
  // "open" OR "backlog" (T-002/D6) — see the block comment above.
  if (
    (task.status !== "open" && task.status !== "backlog") ||
    task.claimedByUserId ||
    task.claimedByAgentId ||
    task.reviewClaimedByUserId ||
    task.reviewClaimedByAgentId
  ) {
    return conflict(c, CREATOR_ABANDON_STATE_CONFLICT_MESSAGE);
  }

  const previousStatus = task.status;

  // Atomic compare-and-swap: only abandon if the row is STILL open or
  // backlog, fully unclaimed, AND still created by this same agent
  // (defense-in-depth; the creator field cannot legitimately change out from
  // under us, but guarding it in the CAS costs nothing and keeps this write
  // path self-contained).
  const abandonMutation = await mutateGroundingRouteContext(prisma, {
    taskId: task.id, projectId: task.projectId, actor, reason: "creator_abandon",
    revalidate: async (db, lockedTask) => {
      if (!(await requireProjectWrite(actor, lockedTask.projectId, db)) || lockedTask.createdByAgentId !== actor.tokenId)
        throw new GroundingAccessError("forbidden", 403);
      if ((lockedTask.status !== "open" && lockedTask.status !== "backlog") || lockedTask.claimedByUserId || lockedTask.claimedByAgentId || lockedTask.reviewClaimedByUserId || lockedTask.reviewClaimedByAgentId)
        throw new GroundingAccessError("bad_state", 409);
    },
    mutate: async (db, lockedTask) => {
      const value = await db.task.updateMany({
        where: withNoLiveMergeReservation({ id: lockedTask.id, status: { in: ["open", "backlog"] }, statusVersion: task.statusVersion, claimedByUserId: null, claimedByAgentId: null, reviewClaimedByUserId: null, reviewClaimedByAgentId: null, createdByAgentId: actor.tokenId }),
        data: { status: "abandoned", ...STATUS_VERSION_BUMP, updatedAt: new Date() },
      });
      return { value, changed: value.count === 1 };
    },
  });
  const abandonResult = abandonMutation.value;
  if (abandonResult.count === 0) {
    return conflictOrMergeInProgress(c, task.id, CREATOR_ABANDON_WRITE_LOST_CONFLICT_MESSAGE);
  }

  // M5 signal 4: the task is now terminal-abandoned. Post-commit and
  // fail-open (recordAbandonDisposition logs and swallows its own errors), so
  // a telemetry failure never changes the response below. Writes nothing for
  // a task that never had a scored claim.
  await recordAbandonDisposition(task.id, task.projectId);

  // updateMany cannot use `include`, so re-fetch the freshly written row.
  const updated = await prisma.task.findUnique({
    where: { id: task.id },
    include: taskInclude,
  });
  if (!updated) return notFound(c);

  void logAuditEvent({
    action: "task.creator_abandoned",
    projectId: task.projectId,
    taskId: task.id,
    payload: {
      actorType: "agent",
      agentTokenId: actor.tokenId,
      previousStatus,
      // T-002/D6: additive alias for previousStatus, added when this route
      // was extended to also accept "backlog" — kept alongside the
      // pre-existing field rather than replacing it, for payload
      // back-compat with any existing consumer keyed on previousStatus.
      fromStatus: previousStatus,
      reason: reason ?? null,
    },
  });

  return c.json({ task: updated });
});

// ── Task-scoped PR merge (v2 MCP) ────────────────────────────────────────────
//
// Explicit merge verb, intentionally separate from `task_finish { outcome:
// "approve" }`. Splitting approve and merge lets the audit trail distinguish
// "I agree this is done" from "I am the one pushing green on GitHub" — the
// self-merge gate only fires on the latter.
//
// Rules:
//   - requires `github:pr_merge` scope for agent callers
//   - task must be in a review-like state of its workflow (`review` in the
//     built-in one), or already in a terminal state (`done`) for idempotent
//     retries
//   - distinct-reviewer gate (review state only) runs in lockstep with the
//     existing `/github/pull-requests/:n/merge` endpoint
//   - self-merge gate (always): if `requireDistinctReviewer && !soloMode`,
//     the actor who holds the work claim cannot merge
//
// Admin force path: force-transition to the terminal state first (`POST
// /tasks/:id/transition` with `force: true`), then call this endpoint. The
// terminal entry is idempotent so the merge still happens.

const taskMergeSchema = z.object({
  mergeMethod: z.enum(["squash", "merge", "rebase"]).default("squash"),
});

taskRouter.post(
  "/tasks/:id/merge",
  zValidate("json", taskMergeSchema),
  async (c) => {
    const actor = c.get("actor") as Actor;
    if (actor.type === "agent" && !actor.scopes.includes(SCOPES.GithubPrMerge)) {
      return forbidden(c, `Missing scope: ${SCOPES.GithubPrMerge}`);
    }

    const task = await prisma.task.findUnique({
      where: { id: c.req.param("id") },
      include: {
        project: {
          select: {
            id: true,
            teamId: true,
            githubRepo: true,
            requireDistinctReviewer: true,
            soloMode: true,
            governanceMode: true,
          },
        },
      },
    });
    if (!task) return notFound(c);
    if (!(await hasProjectAccess(actor, task.projectId))) {
      return forbidden(c, "Access denied to this project");
    }

    // Merging advances task state and merges a PR: a write. PROJECT_VIEWER is
    // read-only and must not merge. Agents are scope-gated above.
    if (!(await requireProjectWrite(actor, task.projectId))) {
      return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
    }

    // The status rule is the same as the GitHub route's: a review-like or a
    // terminal state of the task's effective workflow (`review` and `done`
    // in the built-in workflow). A state of the workflow that is neither is a
    // known bad status; a status the workflow does not define is unknown.
    const effectiveDefinition = await resolveEffectiveDefinition(task, prisma);
    const statusGate = checkTaskStatusForMerge(task, effectiveDefinition);
    if (!statusGate.ok) {
      const known = isKnownState(effectiveDefinition, task.status);
      void logAuditEvent({
        action: "task.merge_rejected_bad_status",
        projectId: task.projectId,
        taskId: task.id,
        payload: {
          status: task.status,
          actorType: actor.type,
          agentTokenId: actor.type === "agent" ? actor.tokenId : undefined,
          via: "task_merge",
          ...(known ? {} : { unknown: true }),
        },
      });
      const expectedReview = reviewStates(effectiveDefinition)[0];
      return c.json(
        {
          error: "bad_state",
          message:
            known && expectedReview !== undefined
              ? `Cannot merge: task is in '${task.status}', expected '${expectedReview}'. Transition the task to '${expectedReview}' first.`
              : `Cannot merge: task is in '${task.status}'.`,
        },
        409,
      );
    }

    // Self-merge gate runs BEFORE the distinct-reviewer gate. Both would
    // reject an attempt by someone who worked on the task, but the self-merge gate emits the
    // narrower `self_merge_blocked` error code which is the signal callers
    // are expected to key off. The DR gate, if we left it first, would
    // return the broader `forbidden` / "distinct reviewer required" message
    // and the API consumer would have to re-infer the real cause.
    //
    // The self-merge gate also fires on the `done` idempotent-retry path
    // where the DR gate is intentionally skipped — see below. The claims are
    // cleared there, so it decides from the recorded work actors; without any
    // it lets only a recorded merge be replayed.
    const selfMerge = checkSelfMergeGate(task, actor, task.project);
    if (!selfMerge.allowed) {
      void logAuditEvent({
        action: "task.pr_merged.blocked_self_merge",
        projectId: task.projectId,
        taskId: task.id,
        payload: {
          reason: selfMerge.reason,
          via: "task_merge",
          actorType: actor.type,
          agentTokenId: actor.type === "agent" ? actor.tokenId : undefined,
          userId: actor.type === "human" ? actor.userId : undefined,
          claimedByAgentId: task.claimedByAgentId,
          claimedByUserId: task.claimedByUserId,
        },
      });
      return c.json(
        { error: "self_merge_blocked", message: selfMergeRejectionMessage(selfMerge.reason) },
        403,
      );
    }

    // Distinct-reviewer gate — catches the broader "you have no review lock
    // yet" / "the review lock is held by the claimant" cases that the
    // self-merge gate above doesn't cover. Only runs on the review→done
    // path; terminal→terminal is an idempotent retry where DR has already run.
    if (isReviewState(effectiveDefinition, task.status)) {
      const gate = checkReviewApprovalGate(task, actor, task.project);
      if (!gate.allowed) {
        void logAuditEvent({
          action: "task.review_rejected_self_reviewer",
          projectId: task.projectId,
          taskId: task.id,
          payload: {
            reason: gate.reason,
            actorType: actor.type,
            agentTokenId: actor.type === "agent" ? actor.tokenId : undefined,
            endpoint: "task_merge",
            claimedByUserId: task.claimedByUserId,
            claimedByAgentId: task.claimedByAgentId,
            reviewClaimedByUserId: task.reviewClaimedByUserId,
            reviewClaimedByAgentId: task.reviewClaimedByAgentId,
          },
        });
        return c.json(
          { error: "forbidden", message: distinctReviewerRejectionMessage(gate.reason) },
          403,
        );
      }
    }

    const { mergeMethod } = c.req.valid("json");
    const finished = isTerminalState(effectiveDefinition, task.status);
    const mergeResult = await performReservedMerge(c, actor, task, { ...task, finished }, mergeMethod);
    if (!mergeResult.ok) {
      const status = mergeResult.error === "no_delegation" ? 403 : (mergeResult.status ?? 502);
      return c.json(
        mergeRefusalBody(c, mergeResult),
        status as 400 | 403 | 404 | 405 | 409 | 422 | 500 | 502,
      );
    }

    // Compare-and-swap: the write lands only while the row still has the
    // status, status version, work claim and review lock the gates above
    // validated against. The PR is already merged, so a lost race completes
    // against the webhook-moved row (the system's own PR-merge webhook got to
    // `done` first) or answers the merged-but-changed 409.
    // The merge ends the task in the terminal state its workflow reaches from
    // the current one; a task already in a terminal state keeps it.
    const mergedStatus = finished ? task.status : terminalTargetFrom(effectiveDefinition, task.status);
    const mergeWrite = await writeStatusCas(
      c,
      actor,
      task,
      {
        status: mergedStatus,
        ...clearAllClaims,
        autoMergeSha: mergeResult.sha,
      },
      mergedStatus,
      taskInclude,
      { sha: mergeResult.sha, via: "task_merge", linkedPr: linkedPrOf(task) },
    );
    if (!mergeWrite.ok) return mergeWrite.response;
    const updated = mergeWrite.task;

    await acknowledgeSignalsForTask(task.id);
    await emitSelfMergeNoticeIfApplicable({
      taskId: task.id,
      projectId: task.projectId,
      actor,
      project: task.project,
      before: task,
      to: mergedStatus,
      definition: effectiveDefinition,
      mergeSha: mergeResult.sha,
      via: "task_merge",
    });

    void logAuditEvent({
      action: "task.merged",
      actorId: actor.type === "human" ? actor.userId : undefined,
      projectId: task.projectId,
      taskId: task.id,
      payload: {
        via: "task_merge",
        actorType: actor.type,
        agentTokenId: actor.type === "agent" ? actor.tokenId : undefined,
        mergeMethod,
        sha: mergeResult.sha,
        alreadyMerged: mergeResult.alreadyMerged,
      },
    });

    return c.json({
      task: updated,
      merged: true,
      sha: mergeResult.sha,
      alreadyMerged: mergeResult.alreadyMerged,
    });
  },
);

// ── Get task ─────────────────────────────────────────────────────────────────

taskRouter.get("/tasks/:id", async (c) => {
  const actor = c.get("actor") as Actor;
  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    include: taskInclude,
  });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  return c.json({ task: await withInReviewState(task, prisma) });
});

// ── Task instructions (agent context) ────────────────────────────────────────

taskRouter.get("/tasks/:id/instructions", async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent" && !actor.scopes.includes("tasks:read")) {
    return forbidden(c, "Missing scope: tasks:read");
  }

  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    include: {
      workflow: true,
      project: {
        select: {
          confidenceThreshold: true,
          taskTemplate: true,
          githubRepo: true,
          taskTypeThresholds: true,
          riskModifiers: true,
        },
      },
      ...taskInclude,
    },
  });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  type WorkflowState = { name: string; label: string; terminal: boolean; agentInstructions?: string };
  type WorkflowTransition = { from: string; to: string; label?: string; requiredRole?: string; requires?: string[] };

  // Resolve effective workflow via ADR-0008 §50-56 chain (task → project default → built-in).
  const effectiveDef = await resolveEffectiveDefinition(task, prisma);

  const currentState: WorkflowState | null = effectiveDef.states.find((s) => s.name === task.status) ?? null;
  // Surface `requires` to agents so they know which preconditions to
  // satisfy (set branch, create PR) before attempting the transition.
  const allowedTransitions = effectiveDef.transitions
    .filter((t) => t.from === task.status)
    .map((t) => ({ to: t.to, label: t.label, requires: t.requires }));

  const tpl = task.project.taskTemplate as { fields?: TemplateFields } | null;
  const { score, missing, subscores, findings, inferredTaskType, blocking } = calculateConfidence({
    title: task.title,
    description: task.description,
    templateData: task.templateData as TemplateData | null,
    templateFields: tpl?.fields ?? null,
  });
  // M2 (task b8629b99): layered threshold hierarchy, keyed on the EXPLICIT
  // taskType (== inferredTaskType above). This is the BASE the M3 risk
  // modifiers below add to; it is not itself the final effective threshold
  // once a modifier triggers.
  const { effectiveThreshold: baseThreshold, thresholdSource } = resolveEffectiveThreshold(
    inferredTaskType,
    task.project.taskTypeThresholds,
    task.project.confidenceThreshold,
  );
  // M3 (task 8e88cfc0): risk modifiers stack additively on top of the M2
  // base above. This route does not go through ClaimPolicyEvaluator (it is
  // read-only informational context, not a claim attempt), so it resolves
  // the same modifiers independently, same pattern as the M2 threshold
  // resolution two lines up.
  const { triggeredRiskModifiers, riskModifierPoints } = resolveTriggeredRiskModifiers(
    { description: task.description, labels: task.labels },
    task.project.riskModifiers,
  );
  // Clamped through the ONE shared helper (batch 18 review, MED-2) — see
  // combineEffectiveThreshold's own doc comment in lib/confidence.ts.
  const effectiveThreshold = combineEffectiveThreshold(baseThreshold, riskModifierPoints);

  // Determine actor permissions
  const scopes = actor.type === "agent" ? actor.scopes : null;
  const canTransition = actor.type === "human" || (scopes?.includes("tasks:transition") ?? false);
  const canUpdate = actor.type === "human" || (scopes?.includes("tasks:update") ?? false);
  const canComment = actor.type === "human" || (scopes?.includes("tasks:comment") ?? false);
  const canClaim = actor.type === "human" || (scopes?.includes("tasks:claim") ?? false);

  // Review actions: available when task is in review and actor is not the claimant
  const isSelfReview =
    (actor.type === "human" && task.claimedByUserId === actor.userId) ||
    (actor.type === "agent" && task.claimedByAgentId === actor.tokenId);
  // The review state is the task's own workflow's (`review` in the built-in one).
  const inReview = isReviewState(effectiveDef, task.status);
  const reviewActions =
    inReview && !isSelfReview && canTransition
      ? ["approve", "request_changes"]
      : [];

  // Product decision: review is code review only.
  // Merge, deploy, and production verification may happen in the real world,
  // but they are not separate first-class task states in the default workflow model.
  const workflowModel = {
    reviewScope: "code_review_only",
    externalFollowUps: ["merge", "deploy", "verify"],
    notes:
      "Default task workflow ends at done. Merge, deploy, and production verification are operational follow-ups outside the modeled task states unless a custom workflow models them explicitly.",
  };

  // Recommended next action based on status and context
  let recommendedAction: string | null = null;
  if (task.status === "open" && !task.claimedByUserId && !task.claimedByAgentId) {
    recommendedAction = "Claim this task to start working on it.";
  } else if (task.status === "in_progress" && !task.branchName) {
    recommendedAction = "Create a branch and update branchName.";
  } else if (task.status === "in_progress" && task.branchName && !task.prUrl) {
    recommendedAction = "Open a PR and update prUrl/prNumber.";
  } else if (task.status === "in_progress" && task.prUrl) {
    recommendedAction = "Submit for review when ready.";
  } else if (inReview && !isSelfReview) {
    recommendedAction = "Review the PR and approve or request changes. Merge/deploy/verify are separate operational follow-ups, not default task states.";
  } else if (inReview && isSelfReview) {
    recommendedAction = "Wait for review. Once review is complete, the task may be marked done; merge/deploy/verify are tracked operationally outside the default task states.";
  }

  const effectiveAgentInstructions = currentState?.agentInstructions
    ?? (inReview
      ? "Review is a code-review state. Approve or request changes here. Merge, deploy, and production verification are external follow-up actions unless your project defines a custom workflow for them."
      : null);

  return c.json({
    task,
    currentState,
    agentInstructions: effectiveAgentInstructions,
    allowedTransitions,
    reviewActions,
    recommendedAction,
    workflowModel,
    updatableFields: ["branchName", "prUrl", "prNumber", "result"],
    actorPermissions: { canTransition, canUpdate, canComment, canClaim },
    confidence: {
      score,
      missing,
      threshold: effectiveThreshold,
      effectiveThreshold,
      thresholdSource,
      triggeredRiskModifiers,
      blocking,
      subscores,
      findings,
      inferredTaskType,
    },
    // Cross-repo deliverable override (ADR-0010 §5c). Additive: surfaces the
    // task-level context the pr_repo_matches_project gate actually enforces
    // against (task.deliverableRepo when set, else project.githubRepo).
    crossRepoDeliverable: {
      deliverableRepo: task.deliverableRepo,
      effectiveRepo: effectiveDeliverableRepo(task, task.project),
      overridden: task.deliverableRepo !== null,
      // foreign = the override points OUTSIDE project.githubRepo
      // (case-insensitive); an equal-but-recased override is home.
      foreign: isForeignDeliverable(task, task.project),
    },
  });
});

// ── LLM rewrite suggestion (M4, task fc4f2dc7) ────────────────────────────────
// ADR-0011: LLMs are advisory only, never gating. This handler NEVER writes
// to the task -- it only reads the task + its live confidence findings,
// asks the model for a rewritten description, and returns the suggestion
// for the caller to display. Applying it is a separate, explicit
// PATCH /tasks/:id the caller makes after a human reviews the diff.

taskRouter.post("/tasks/:id/suggest-rewrite", async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent" && !actor.scopes.includes("tasks:read")) {
    return forbidden(c, "Missing scope: tasks:read");
  }

  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    select: {
      id: true,
      projectId: true,
      title: true,
      description: true,
      templateData: true,
      project: {
        select: {
          aiHelpersEnabled: true,
          taskTemplate: true,
        },
      },
    },
  });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  // Opt-in gate (M4): a project must explicitly turn this on
  // (Project.aiHelpersEnabled). An off project 404s -- the endpoint is
  // invisible, same posture as "task not found" -- and no LLM call (no
  // API-key touch, no external egress) ever happens for it.
  if (!task.project.aiHelpersEnabled) return notFound(c);

  // A suggestion is a paid model call that only serves a task edit, so it
  // takes write access like the edit itself. Asked after the opt-in gate, so
  // an off project stays a 404 for every caller with read access.
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  const llmClient = getLlmRewriteClient();
  if (!llmClient) {
    // Review round-2 finding 6: the response body stays generic -- the env
    // var name is an internal configuration detail, not something to hand
    // an unauthenticated-beyond-project-access caller. The OpenAPI
    // description (docs.ts) and this server-side log still name
    // ANTHROPIC_API_KEY for whoever operates the deployment.
    // Fix-round-2b, LOW maint: this branch is hit on EVERY request while
    // unconfigured (a sticky condition, same as the `cached` state it comes
    // from) -- gated behind shouldWarnLlmNotConfigured() so it logs once per
    // process instead of once per request.
    if (shouldWarnLlmNotConfigured()) {
      logger.warn({ taskId: task.id }, "suggest-rewrite: LLM rewrite helper not configured (missing ANTHROPIC_API_KEY)");
    }
    return c.json(
      {
        error: "llm_not_configured",
        message: "The LLM rewrite helper is not configured on this server.",
      },
      503,
    );
  }

  const tpl = task.project.taskTemplate as { fields?: TemplateFields } | null;
  const { findings } = calculateConfidence({
    title: task.title,
    description: task.description,
    templateData: task.templateData as TemplateData | null,
    templateFields: tpl?.fields ?? null,
  });

  let result: RewriteSuggestion;
  try {
    result = await llmClient.suggestRewrite({
      title: task.title,
      description: task.description,
      findings,
    });
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), taskId: task.id },
      "LLM rewrite suggestion failed",
    );
    // Review round-2 finding 3: a truncated (stop_reason=max_tokens)
    // response gets its own, more actionable message instead of the
    // generic "failed to produce a suggestion" -- the caller can tell this
    // apart from a genuine API/parse failure.
    if (err instanceof RewriteSuggestionTruncatedError) {
      return c.json(
        {
          error: "llm_response_truncated",
          message: "The LLM suggestion exceeded the model's output limit before it could finish. Try again, or narrow the task description first.",
        },
        502,
      );
    }
    return c.json(
      { error: "llm_request_failed", message: "The LLM rewrite helper failed to produce a suggestion." },
      502,
    );
  }

  // Review round-2 finding 9: egress traceability for the paid, external
  // call this handler just made -- taskId/projectId/actor/model, on the
  // success path only (the failure path above already logs the error).
  logger.info(
    {
      taskId: task.id,
      projectId: task.projectId,
      actorType: actor.type,
      actorId: actor.type === "human" ? actor.userId : actor.tokenId,
      model: process.env.AGENT_TASKS_REWRITE_MODEL || REWRITE_DEFAULT_MODEL,
    },
    "suggest-rewrite: LLM rewrite suggestion produced",
  );

  return c.json({ suggestion: result.suggestion, changedSignals: result.changedSignals });
});

// ── Update task ───────────────────────────────────────────────────────────────

taskRouter.patch("/tasks/:id", async (c) => {
  const actor = c.get("actor") as Actor;
  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    // githubRepo is needed for the cross-repo guard on prUrl writes below
    // (both actor lanes); deliverableRepo lives on `task` itself (no select
    // restricts it — full scalar row). `workflow` plus the governance
    // columns (teamId/requireDistinctReviewer/soloMode/governanceMode) are
    // needed by the human-lane status-transition enforcement below, which
    // reuses the same resolveEffectiveDefinition / checkReviewApprovalGate /
    // GitHub-delegation pipeline as POST /tasks/:id/transition.
    include: {
      workflow: true,
      project: {
        select: {
          id: true,
          teamId: true,
          githubRepo: true,
          requireDistinctReviewer: true,
          soloMode: true,
          governanceMode: true,
        },
      },
    },
  });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  let rawBody: Record<string, unknown>;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: "bad_request", message: "Invalid JSON body" }, 400);
  }

  if (actor.type === "agent") {
    if (!actor.scopes.includes("tasks:update")) {
      return forbidden(c, "Missing scope: tasks:update");
    }
    if (!(await requireProjectWrite(actor, task.projectId))) {
      return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
    }

    // deliverableRepo is human-project-admin-only (ADR-0010 §5c): an agent
    // must never retarget its own task's merge-lifecycle ownership mid-flight.
    const forbiddenFields = ["title", "description", "priority", "status", "dueAt", "templateData", "deliverableRepo"];
    const attempted = Object.keys(rawBody).filter((k) => forbiddenFields.includes(k));
    if (attempted.length > 0) {
      return c.json({ error: "forbidden", message: `Agents cannot update: ${attempted.join(", ")}` }, 403);
    }

    const parsed = agentUpdateTaskSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: "bad_request", message: "Validation failed", details: parsed.error.flatten() }, 400);
    }

    const body = parsed.data;

    // A body that names none of the four fields (the schema drops every other
    // key) only moves the timestamp.
    if (Object.values(body).every((value) => value === undefined)) {
      const touched = await prisma.task.update({
        where: { id: task.id },
        data: { updatedAt: new Date() },
        include: taskInclude,
      });
      return c.json({ task: await withInReviewState(touched, prisma) });
    }

    // The same rule and write as POST /tasks/:id/submit-pr. Agents cannot set
    // deliverableRepo (see forbiddenFields above), but an admin's override
    // applies to the cross-repo guard on their prUrl.
    const ruled = await prFieldsRule(prisma, task, actor, async () => ({ ok: true, fields: body }), namesOnlyBranch(body));
    if (!ruled.ok) return c.json(ruled.body, ruled.status);
    const written = await writePrFields(c, actor, task, ruled.fields, "patch");
    if (!written.ok) return written.response;

    return c.json({ task: await withInReviewState(written.task, prisma) });
  }

  // Human path — full update. Write-tier gate: PROJECT_VIEWER is read-only
  // and must not mutate task fields, even though it cleared hasProjectAccess.
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  const parsed = updateTaskSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: "bad_request", message: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  let body = parsed.data;

  // An explicit status that changes the task must be a state of the task's
  // effective workflow or "backlog" / "abandoned" (the two names that sit
  // outside every workflow; their own moves are policed by the special cases
  // further down). An echo of the current status is a no-op and needs no
  // check. The definition is resolved once here and reused by the status
  // block below.
  const statusDefinition =
    body.status !== undefined && body.status !== task.status
      ? await resolveEffectiveDefinition(task, prisma)
      : undefined;
  if (body.status !== undefined && statusDefinition) {
    const statusError = statusInputError(statusVocabularyOf(statusDefinition, { withAbandoned: true }), body.status);
    if (statusError) {
      return c.json({ error: "bad_request", message: "Validation failed", details: statusError.flatten() }, 400);
    }
  }

  // deliverableRepo is project-admin-only to set OR clear (ADR-0010 §5c):
  // prevents a contributor from silently retargeting a task's merge-
  // automation ownership. A new value also needs the admin's own GitHub
  // connection to read it; the role check comes first so a non-admin triggers
  // no request. Clearing and repeating the stored value ask GitHub nothing.
  if (body.deliverableRepo !== undefined) {
    if (!(await isProjectAdmin(actor, task.projectId))) {
      return forbidden(c, "Only project admins may set or clear deliverableRepo");
    }
    if (body.deliverableRepo !== null && body.deliverableRepo !== task.deliverableRepo) {
      const refusal = await githubRepoRefusal(c, actor.userId, body.deliverableRepo, "deliverableRepo");
      if (refusal) return refusal;
    }
  }

  // Link and number, human lane: the same rule as the agent writes. Uses the
  // PATCH-payload deliverableRepo when this same call is also changing it, so a
  // same-call "set override + link foreign prUrl" doesn't spuriously reject
  // against the stale value. A repeated link or number is left alone.
  const link = judgePrLink(task, body, {
    repeated: "leave",
    deliverableRepo: body.deliverableRepo !== undefined ? body.deliverableRepo : task.deliverableRepo,
  });
  if (!link.ok) return c.json(link.body, link.status);
  body = link.fields;
  const linkDrops = link.fields.autoMergeSha === null ? { autoMergeSha: null } : {};
  // A repeated link and number are not written back. A changed one lands only
  // while the stored pair and the repositories it was checked against are unchanged.
  const linkChanged = changesPrLink(task, body);
  const linkWhere = linkChanged ? { prUrl: task.prUrl, prNumber: task.prNumber, ...prLinkReposWhere(task) } : {};
  // The write without a status: a merge under way is of the stored link, so only a changed one waits for it.
  const fieldsWhere = linkChanged ? withNoLiveMergeReservation(linkWhere) : {};

  // ── Human status write: full workflow-engine enforcement, parity with
  // POST /tasks/:id/transition ────────────────────────────────────────────
  //
  // Previously this endpoint wrote body.status straight to the DB behind
  // nothing but the updateTaskSchema enum constraint: no from→to workflow
  // validation, no requiredRole check, no branchPresent/prPresent/ciGreen
  // preconditions, and no audit trail — while /transition enforces all of
  // it. A CLI/MCP/integration caller PATCHing status directly silently
  // bypassed the whole workflow engine (task 68537f17). This block reuses
  // the same resolveEffectiveDefinition / evaluateTransitionRules /
  // checkReviewApprovalGate primitives /transition uses (rather than a
  // second, drift-prone reimplementation) and supersedes the narrower
  // review→done-only distinct-reviewer check that used to live here.
  //
  // PATCH deliberately does NOT accept `force`/`forceReason`: the audited,
  // admin-only precondition-bypass escape hatch stays exclusive to
  // /transition. A PATCH status write that fails a precondition is
  // rejected outright (422) with a pointer to /transition — never silently
  // forced through.
  //
  // A no-op status (body.status === task.status, e.g. a full-object PATCH
  // that happens to echo the current value back) skips this pipeline
  // entirely: the workflow definition may have no explicit self-loop
  // transition for that state, and gating an unchanged value would reject
  // callers that never intended a transition at all.
  const previousStatus = task.status;
  let didStatusChange = false;
  let statusClaimPatch: Record<string, unknown> = {};
  let patchReturned: ReturnType<typeof reviewReturnRelease> = null;
  // Set when the write approves the task without a review lock.
  let approvalPin: Awaited<ReturnType<typeof readApprovalPin>> = null;
  let isTerminalTransition = false;
  // Set by the generic transition lookup: the write moves the task into a
  // review state of its workflow from a state that is not one.
  let isEnteringReview = false;
  // Set only by the unabandon special case just below — distinguishes it
  // from an ordinary "task.transitioned" write in the audit event fired
  // further down, without adding a second code path for the write itself.
  let isUnabandonTransition = false;
  // Set only by the backlog promote/discard special cases just below —
  // same purpose as isUnabandonTransition, distinct audit actions.
  let isBacklogPromoteTransition = false;
  let isBacklogDiscardTransition = false;
  // Set only by the open->backlog demote special case below.
  let isBacklogDemoteTransition = false;
  const transitionSkippedGates: Array<{ rule: TransitionRule; reason: string }> = [];

  if (body.status !== undefined && body.status !== previousStatus) {
    const targetStatus = body.status;
    didStatusChange = true;

    // ── Backlog is reachable by exactly one move: open -> backlog (demote) ──
    //
    // Checked before the effective definition is even resolved, so it holds
    // for every workflow. resolveEffectiveDefinition sanitizes the backlog
    // references of a stored definition (sanitizeStoredDefinition drops edges
    // into backlog and remaps its initialState and start edge), so an old
    // definition no longer offers a way in; this guard stays as the explicit
    // rule so the unabandon branch and the generic transition lookup below
    // can never write backlog from spec or abandoned, leaving a claimed
    // backlog task.
    if (targetStatus === "backlog" && previousStatus !== "open") {
      return c.json(
        {
          error: "bad_request",
          message: demoteSourceStatusMessage(previousStatus),
        },
        400,
      );
    }

    const effectiveDef = statusDefinition ?? (await resolveEffectiveDefinition(task, prisma));

    // ── Unabandon: the one recovery path out of the `abandoned` sink ──────
    //
    // Review finding on task 7a1360da (batch 19, round 2): `abandoned` is
    // written by POST /tasks/:id/creator-abandon above but, before this
    // block, had no way back — it sits outside the workflow engine's fixed
    // state vocabulary (see that route's block comment), so the generic
    // `effectiveDef.transitions.find(from=previousStatus, to=targetStatus)`
    // lookup below can never match a `from: "abandoned"` edge and would
    // 400 every attempt to leave it, permanently, even for a project admin.
    // task_finish/task_submit_pr both 400 on it too (neither modifies
    // `status` off a terminal-looking value), and POST /tasks/:id/transition
    // force:true only bypasses PRECONDITIONS, not transition existence —
    // so this PATCH lane is deliberately the one and only exit:
    //   - human-only (agents are already fully locked out of `status` via
    //     the forbiddenFields check in the agent lane above — no new
    //     surface for agents here).
    //   - project-admin-only (not just write-access): restoring a task an
    //     agent gave up on is a deliberate operator decision, not routine
    //     contributor work.
    //   - the ONLY allowed target is the workflow's initial state — never
    //     straight to in_progress/review/done. A restored task always
    //     re-enters at the top and goes through the normal gates from
    //     there.
    // Recoverable only by a project admin via a status PATCH to
    // `effectiveDef.initialState` — there is no other path back.
    if (previousStatus === "abandoned") {
      if (targetStatus !== effectiveDef.initialState) {
        return c.json(
          {
            error: "bad_request",
            message: `Transition from 'abandoned' to '${targetStatus}' is not allowed; an abandoned task can only be restored to '${effectiveDef.initialState}' by a project admin`,
          },
          400,
        );
      }
      if (!(await isProjectAdmin(actor, task.projectId))) {
        return forbidden(c, "Only a project admin can restore an abandoned task");
      }
      isUnabandonTransition = true;
      // statusClaimPatch stays {} (the declared default): creator-abandon's
      // CAS guard requires the task to already be fully unclaimed before it
      // writes `abandoned`, so there is no dangling claim to clear here.
      // isTerminalTransition stays false: the initial state is never
      // terminal, so no acknowledgeSignalsForTask() call below either.
    } else if (previousStatus === "backlog" && targetStatus === "open") {
      // ── Backlog promote: the v1 operator gate for agent-created tasks ────
      //
      // T-002/D4: deliberately WRITE-TIER only (requireProjectWrite, already
      // enforced above for this whole PATCH), NOT project-admin like
      // unabandon. Unabandon recovers a task an agent gave up on — an
      // exceptional operator decision. Promote is the routine "I reviewed
      // this backlog task, it's ready to work" action any contributor with
      // write access performs, so it does not get the stricter admin bar.
      //
      // Bypasses the engine transition graph the same way unabandon does:
      // "backlog" is not a state of the workflow engine
      // (routes/workflows.ts RESERVED_STATE_NAMES rejects a `backlog` state
      // or edge in a custom definition), so
      // effectiveDef.transitions can never contain a `from: "backlog"` edge
      // for the generic lookup below to match.
      isBacklogPromoteTransition = true;
      // statusClaimPatch stays {} (the declared default): a backlog task is
      // never claimable (task_start's backlog_not_promoted gate blocks
      // agents outright, and humans have no promote-via-start path either
      // per T-001), so there is never a dangling claim to clear here.
    } else if (previousStatus === "backlog" && targetStatus === "abandoned") {
      // ── Backlog discard: reject a backlog task outright, without ever
      // promoting it ────────────────────────────────────────────────────
      //
      // Same write-tier authz as promote (D4) — discarding an unpromoted
      // task is no more sensitive than promoting one. Mirrors the agent's
      // own POST /tasks/:id/creator-abandon in shape: writes "abandoned"
      // directly, bypasses the engine graph (same reasoning as promote
      // above), and fires no acknowledgeSignalsForTask (isTerminalTransition
      // stays false — "abandoned" is not a recognized engine terminal
      // state, same as creator-abandon's own write).
      isBacklogDiscardTransition = true;
    } else if (targetStatus === "backlog") {
      // previousStatus is "open" here: the guard at the top of this block
      // refuses backlog from every other status.
      // ── Backlog demote: take a promoted task back out of the claimable
      // pool (task 7c64e80c) ───────────────────────────────────────────
      //
      // The mirror of promote: promote hard-codes backlog -> the literal
      // "open" (not effectiveDef.initialState), so demote is allowed from
      // exactly that same literal "open" and from no other status. A custom
      // workflow cannot make the two differ: workflowDefinitionSchema
      // (routes/workflows.ts) pins initialState to "open" on every save.
      //
      // Same write-tier authz as promote (requireProjectWrite, enforced
      // above for the whole PATCH); the agent lane never reaches this block
      // (forbiddenFields rejects `status`). "backlog" is a reserved name outside
      // the workflow graph, so like promote/discard/unabandon this
      // bypasses the transition graph: no transition edge, no requiredRole.
      //
      // Unlike promote, demote must not strand a claim: a task that anyone
      // holds a work or review claim on is refused here (fast path) and
      // again, atomically, by the compare-and-swap in the write below, which
      // is what actually closes the race with task_start.
      if (
        task.claimedByUserId ||
        task.claimedByAgentId ||
        task.reviewClaimedByUserId ||
        task.reviewClaimedByAgentId
      ) {
        return conflict(c, DEMOTE_STATE_CONFLICT_MESSAGE);
      }
      isBacklogDemoteTransition = true;
      // statusClaimPatch stays {}: the guards above and the CAS guarantee
      // there is no claim to clear. isTerminalTransition stays false
      // ("backlog" is not terminal); the pending task_available signals are
      // acknowledged explicitly after the write instead.
    } else {
      const transition = effectiveDef.transitions.find(
        (t) => t.from === previousStatus && t.to === targetStatus,
      );
      if (!transition) {
        return c.json(
          {
            error: "bad_request",
            message: `Transition from '${previousStatus}' to '${targetStatus}' is not allowed by workflow`,
          },
          400,
        );
      }
      let resolvedRequires = transition.requires;
      const requiredRole = transition.requiredRole;

      // Foreign-deliverable skip (ADR-0010 §5c v1), mirrored from
      // /transition: ciGreen/prMerged cannot be evaluated on a repo this
      // project's GitHub token has no standing on. Uses the PENDING
      // (post-write) deliverableRepo, same pattern as the cross-repo prUrl
      // guard above: a same-call "set deliverableRepo + move status" must not
      // evaluate this skip against the stale pre-write value.
      const pendingDeliverableTask = {
        ...task,
        deliverableRepo: body.deliverableRepo !== undefined ? body.deliverableRepo : task.deliverableRepo,
      };
      if (isForeignDeliverable(pendingDeliverableTask, task.project) && resolvedRequires) {
        const githubBacked = resolvedRequires.filter((r) => GITHUB_BACKED_RULES.has(r as never));
        if (githubBacked.length > 0) {
          const effectiveRepo = effectiveDeliverableRepo(pendingDeliverableTask, task.project);
          for (const r of githubBacked) {
            transitionSkippedGates.push({
              rule: r as TransitionRule,
              reason: `Task deliverable is ${effectiveRepo ?? "an external repo"}; this project's GitHub token has no standing there, so '${r}' cannot be evaluated and is treated as satisfied (v1 semantics).`,
            });
          }
          resolvedRequires = resolvedRequires.filter((r) => !GITHUB_BACKED_RULES.has(r as never));
        }
      }

      if (requiredRole && requiredRole !== "any") {
        if (!(await hasProjectRole(actor, task.projectId, requiredRole as ProjectRole))) {
          return forbidden(c, `Requires role: ${requiredRole}`);
        }
      }
      // requiredRole undefined/"any" falls back to the write-tier check
      // already enforced above for the whole PATCH (requireProjectWrite).

      // Distinct-reviewer gate: same structural backstop /transition applies
      // to every move into a terminal state.
      if (isTerminalState(effectiveDef, targetStatus)) {
        const gate = checkReviewApprovalGate(task, actor, task.project);
        if (!gate.allowed) {
          void logAuditEvent({
            action: "task.review_rejected_self_reviewer",
            actorId: actor.userId,
            projectId: task.projectId,
            taskId: task.id,
            payload: {
              reason: gate.reason,
              actorType: "human",
              endpoint: "patch",
              claimedByUserId: task.claimedByUserId,
              claimedByAgentId: task.claimedByAgentId,
              reviewClaimedByUserId: task.reviewClaimedByUserId,
              reviewClaimedByAgentId: task.reviewClaimedByAgentId,
            },
          });
          return forbidden(
            c,
            isReviewState(effectiveDef, previousStatus)
              ? distinctReviewerRejectionMessage(gate.reason)
              : terminalWithoutReviewMessage(),
          );
        }
      }

      let githubToken: string | null = null;
      const needsGithub =
        resolvedRequires?.some((r) => GITHUB_BACKED_RULES.has(r as never)) ?? false;
      if (needsGithub && task.project.githubRepo) {
        const delegate = await findDelegationUser(task.project.teamId, "allowAgentPrCreate", {
          preferUserId: actor.userId,
        });
        githubToken = delegate?.githubAccessToken ?? null;
      }

      // Evaluated against the PENDING (post-write) branchName/prUrl/prNumber
      // so a same-call "set branchName + move to review" doesn't spuriously
      // fail branchPresent against the stale pre-write task.
      const { failed, unknown, errors: ruleErrors } = await evaluateTransitionRules(
        resolvedRequires,
        {
          branchName: body.branchName !== undefined ? body.branchName : task.branchName,
          prUrl: body.prUrl !== undefined ? body.prUrl : task.prUrl,
          prNumber: body.prNumber !== undefined ? body.prNumber : task.prNumber,
          projectGithubRepo: task.project.githubRepo,
          githubToken,
        },
      );

      if (failed.length > 0) {
        // No force escape hatch on PATCH — always the "blocked" branch.
        // canForce is always false (unlike /transition's admin-derived
        // hint): this endpoint never accepts force=true.
        return c.json(
          {
            error: "precondition_failed",
            message: `Transition blocked — ${failed
              .map((r) => (ruleErrors[r] ? `${RULE_MESSAGES[r]} (${ruleErrors[r]})` : RULE_MESSAGES[r]))
              .join(" ")} Use POST /tasks/:id/transition with force:true (project admin only) to bypass.`,
            failed: failed.map((r) => ({
              rule: r,
              message: RULE_MESSAGES[r],
              ...(ruleErrors[r] ? { error: ruleErrors[r] } : {}),
            })),
            canForce: false,
          },
          422,
        );
      }

      if (unknown.length > 0) {
        logger.warn(
          { component: "workflow", taskId: task.id, fromStatus: previousStatus, toStatus: targetStatus, unknown },
          "task status patch references unknown rules",
        );
      }

      // Claim-clearing rules, mirrored from /transition: terminal target
      // clears both claims; leaving a review state (non-terminal) clears
      // only the review-claim. Closes the dangling-claim gap this task also
      // flagged: PATCH status='done' used to leave claims untouched.
      isTerminalTransition = isTerminalState(effectiveDef, targetStatus);
      isEnteringReview =
        isReviewState(effectiveDef, targetStatus) && !isReviewState(effectiveDef, previousStatus);
      const isLeavingReview =
        !isTerminalTransition && isReviewState(effectiveDef, previousStatus);
      statusClaimPatch = isTerminalTransition
        ? {
            claimedByUserId: null,
            claimedByAgentId: null,
            claimedAt: null,
            reviewClaimedByUserId: null,
            reviewClaimedByAgentId: null,
            reviewClaimedAt: null,
          }
        : isLeavingReview
          ? {
              reviewClaimedByUserId: null,
              reviewClaimedByAgentId: null,
              reviewClaimedAt: null,
              ...clearReviewPin,
            }
          : {};
      if (isTerminalTransition && !isTerminalState(effectiveDef, previousStatus)) {
        approvalPin = await readApprovalPin(
          { ...pendingDeliverableTask, prNumber: body.prNumber !== undefined ? body.prNumber : task.prNumber },
          actor,
        );
        statusClaimPatch = { ...statusClaimPatch, ...approvalPin };
      }
      patchReturned = reviewReturnRelease(effectiveDef, previousStatus, targetStatus, task);
      statusClaimPatch = { ...statusClaimPatch, ...patchReturned?.data };
      if (isWorkMove(effectiveDef, previousStatus)) {
        statusClaimPatch = { ...statusClaimPatch, ...recordWorkActors(task, actor) };
      }
    }
    // A reopened task has no reviewed head any more.
    statusClaimPatch = { ...statusClaimPatch, ...clearPinOnReopen(effectiveDef, previousStatus, targetStatus) };
  }

  let updated;
  try {
    const patchData = {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.priority !== undefined ? { priority: body.priority } : {}),
      ...(body.status !== undefined ? { status: body.status, ...STATUS_VERSION_BUMP } : {}),
      ...(body.dueAt !== undefined ? { dueAt: body.dueAt ? new Date(body.dueAt) : null } : {}),
      ...(body.branchName !== undefined ? { branchName: body.branchName } : {}),
      ...(linkChanged && body.prUrl !== undefined ? { prUrl: body.prUrl } : {}),
      ...(linkChanged && body.prNumber !== undefined ? { prNumber: body.prNumber } : {}),
      ...linkDrops,
      ...(body.result !== undefined ? { result: body.result } : {}),
      ...(body.templateData !== undefined ? { templateData: body.templateData === null ? Prisma.JsonNull : body.templateData } : {}),
      ...(body.externalRef !== undefined ? { externalRef: body.externalRef } : {}),
      ...(body.labels !== undefined ? { labels: body.labels } : {}),
      // A repeated value was not checked above, so it is not written either.
      ...(body.deliverableRepo !== undefined && (body.deliverableRepo === null || body.deliverableRepo !== task.deliverableRepo) ? { deliverableRepo: body.deliverableRepo } : {}),
      ...statusClaimPatch,
      updatedAt: new Date(),
    };
    if (isUnabandonTransition) {
      const reopenMutation = await mutateGroundingRouteContext(prisma, {
        taskId: task.id, projectId: task.projectId, actor, reason: "patch_unabandon",
        revalidate: async (db, lockedTask) => {
          if (!(await hasProjectRole(actor, lockedTask.projectId, "ADMIN", db))) throw new GroundingAccessError("forbidden", 403);
          if (lockedTask.status !== "abandoned" || lockedTask.claimedByUserId || lockedTask.claimedByAgentId || lockedTask.reviewClaimedByUserId || lockedTask.reviewClaimedByAgentId)
            throw new GroundingAccessError("bad_state", 409);
        },
        mutate: async (db, lockedTask) => {
          const value = await db.task.updateMany({
            where: withNoLiveMergeReservation({ id: lockedTask.id, status: "abandoned", statusVersion: task.statusVersion, claimedByUserId: null, claimedByAgentId: null, reviewClaimedByUserId: null, reviewClaimedByAgentId: null, ...linkWhere }),
            data: patchData,
          });
          return { value, changed: value.count === 1 };
        },
      });
      if (!reopenMutation.changed) return conflictOrMergeInProgress(c, task.id, "Task is no longer abandoned, or it changed before the request completed");
      // M5 signal 4: the task is no longer terminal. Post-commit and fail-open
      // (clearDisposition logs and swallows its own errors); it only resets an
      // existing telemetry row and never creates one.
      await clearDisposition(task.id);
      updated = await prisma.task.findUnique({ where: { id: task.id }, include: taskInclude });
      if (!updated) return notFound(c);
    } else if (isBacklogDemoteTransition) {
      // Compare-and-swap, same shape as creator-abandon and unabandon: the
      // row is locked and re-validated inside the transaction, and the write
      // only lands while the row is STILL open and fully unclaimed. A
      // task_start that claims between the read above and this write makes
      // the CAS match zero rows (409) instead of leaving a backlog task with
      // a claim on it.
      const demoteMutation = await mutateGroundingRouteContext(prisma, {
        taskId: task.id, projectId: task.projectId, actor, reason: "patch_demote",
        revalidate: async (db, lockedTask) => {
          if (!(await requireProjectWrite(actor, lockedTask.projectId, db))) throw new GroundingAccessError("forbidden", 403);
          if (lockedTask.status !== "open" || lockedTask.claimedByUserId || lockedTask.claimedByAgentId || lockedTask.reviewClaimedByUserId || lockedTask.reviewClaimedByAgentId)
            throw new GroundingAccessError("bad_state", 409);
        },
        mutate: async (db, lockedTask) => {
          const value = await db.task.updateMany({
            where: withNoLiveMergeReservation({ id: lockedTask.id, status: "open", statusVersion: task.statusVersion, claimedByUserId: null, claimedByAgentId: null, reviewClaimedByUserId: null, reviewClaimedByAgentId: null, ...linkWhere }),
            data: patchData,
          });
          return { value, changed: value.count === 1 };
        },
      });
      if (!demoteMutation.changed) return conflictOrMergeInProgress(c, task.id, `${DEMOTE_STATE_CONFLICT_MESSAGE}, or it changed before the request completed`);
      // updateMany cannot use `include`, so re-fetch the freshly written row.
      updated = await prisma.task.findUnique({ where: { id: task.id }, include: taskInclude });
      if (!updated) return notFound(c);
    } else if (body.status !== undefined) {
      // Compare-and-swap on the state the checks above validated (this also
      // covers the promote and discard moves and an echoed, unchanged status):
      // the write only lands while the row still has that status, status
      // version and work claim / review lock (the distinct-reviewer gate
      // decided from them). A concurrent change in between, including a status
      // round trip, matches zero rows, so the stale transition answers 409 and
      // leaves the row alone instead of writing over the newer state.
      const written = await prisma.task.updateMany({
        where: taskStatusCasWhere(task, { ...linkWhere, ...(approvalPin ? { prNumber: task.prNumber } : {}) }),
        data: patchData,
      });
      if (written.count === 0) return conflictOrMergeInProgress(c, task.id, STATUS_CHANGED_CONFLICT_MESSAGE);
      // updateMany cannot use `include`, so re-fetch the freshly written row.
      updated = await prisma.task.findUnique({ where: { id: task.id }, include: taskInclude });
      if (!updated) return notFound(c);
    } else {
      updated = await prisma.task.update({ where: { ...fieldsWhere, id: task.id }, data: patchData, include: taskInclude });
    }
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return conflict(c, `A task with externalRef "${body.externalRef}" already exists in this project`);
    }
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2025") {
      return conflictOrMergeInProgress(c, task.id, "Task changed before the request completed; reload the task and retry");
    }
    throw e;
  }

  if (didStatusChange) {
    void logAuditEvent({
      // Unabandon/promote/discard/demote each fire their own dedicated
      // action so the audit trail can tell these out-of-band recovery/gate
      // writes apart from an ordinary workflow-engine transition;
      // everything else about the event shape (from/to/actorType/via) stays
      // identical.
      action: isUnabandonTransition
        ? "task.unabandoned"
        : isBacklogPromoteTransition
          ? "task.backlog_promoted"
          : isBacklogDiscardTransition
            ? "task.backlog_discarded"
            : isBacklogDemoteTransition
              ? "task.backlog_demoted"
              : "task.transitioned",
      actorId: actor.userId,
      projectId: task.projectId,
      taskId: task.id,
      payload: {
        from: previousStatus,
        to: body.status,
        actorType: "human",
        via: "patch",
        ...(transitionSkippedGates.length > 0 ? { skippedGates: transitionSkippedGates } : {}),
      },
    });
  }

  if (patchReturned) auditWorkRelease(actor, task, "task_patch");

  if (isTerminalTransition) {
    await acknowledgeSignalsForTask(task.id);
  }
  // `statusDefinition` is resolved exactly when this call changes the status.
  if (statusDefinition && body.status !== undefined) {
    await emitSelfMergeNoticeIfApplicable({
      taskId: task.id,
      projectId: task.projectId,
      actor,
      project: task.project,
      before: task,
      to: body.status,
      definition: statusDefinition,
      via: "task_patch",
    });
  }

  // A demoted task leaves the claimable pool, so every still-pending
  // signal for it (chiefly the task_available fan-out sent when it was
  // created or promoted) is stale and must not wake an agent for work it can
  // no longer pick up. Same mechanism as the terminal case above;
  // idempotent, and it runs after the committed write like the other call
  // sites (never inside the transaction).
  if (isBacklogDemoteTransition) {
    await acknowledgeSignalsForTask(task.id);
  }

  // Signal parity with POST /tasks/:id/transition (task 05ad9bf3): the human
  // PATCH status lane now enforces the same workflow engine as /transition
  // (task 68537f17) but, until this change, emitted no workflow signals — a
  // human moving a task into review (or reopening it) via PATCH woke no
  // reviewer/agent over the Monitor/SSE signal path. Mirrors /transition's
  // exact conditions and arguments (task/projectId/claim fields from the
  // PRE-update `task`, not `updated`) so there is exactly one code path per
  // signal, not a second drift-prone copy. Ack (above) runs before these so
  // a terminal transition's pending asks are cleared first, same ordering
  // /transition uses.
  if (didStatusChange) {
    if (isEnteringReview) {
      void emitReviewSignal(
        task.id,
        task.projectId,
        task.claimedByUserId,
        task.claimedByAgentId,
      );
    }

    // Promote (backlog->open) deliberately emits no signal at all — a
    // spec non-decision for v1 (T-002): unlike a genuine reopen, a
    // just-promoted task was never previously visible/claimable, so there is
    // no "it's back" event to announce, and adding one is left for a future
    // slice if an operator workflow actually needs it.
    if (body.status === "open" && previousStatus !== "open" && !isBacklogPromoteTransition) {
      // Safe to look up `actor.userId` directly (no agent branch, unlike
      // /transition's reopen block): agents get a hard 403 at the
      // status-field guard near the top of this handler (forbiddenFields
      // includes "status"), so this whole PATCH status block — and hence
      // this signal — only ever runs for a HumanActor. If that agent
      // restriction is ever loosened, this lookup must be widened the same
      // way /transition's is (agentToken.findUnique for actor.type
      // "agent"), or it will call findUnique({ id: undefined }).
      const actorName =
        (await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? "Human";
      void emitTaskAvailableSignal(task.id, task.projectId, actor.type, actorName);
    }
  }

  if (body.deliverableRepo !== undefined && body.deliverableRepo !== task.deliverableRepo) {
    void logAuditEvent({
      action: "task.deliverable_repo_changed",
      actorId: actor.userId,
      projectId: task.projectId,
      taskId: task.id,
      payload: { from: task.deliverableRepo, to: body.deliverableRepo, actorType: "human" },
    });
  }

  // Labels are a claim-gating input (resolveTriggeredRiskModifiers below,
  // and easy-pick/heavy-pick dispatch routing) that the label editor (#496)
  // made human-writable via this PATCH lane. Order-insensitive: reordering
  // the same set is not a change, so compare sorted copies rather than the
  // raw arrays.
  if (body.labels !== undefined) {
    const before = [...task.labels].sort();
    const after = [...body.labels].sort();
    const labelsChanged =
      before.length !== after.length || before.some((label, i) => label !== after[i]);
    if (labelsChanged) {
      void logAuditEvent({
        action: "task.labels_changed",
        actorId: actor.userId,
        projectId: task.projectId,
        taskId: task.id,
        payload: { from: task.labels, to: body.labels, actorType: "human" },
      });
    }
  }

  if (body.prUrl) {
    // The human lane can set/clear deliverableRepo in the SAME PATCH that
    // links the prUrl, so both the condition and the payload must use the
    // pending (post-write) override — gating on the stale task would drop
    // the audit for a same-call set+link and mis-audit a same-call clear.
    const pending = {
      deliverableRepo:
        body.deliverableRepo !== undefined ? body.deliverableRepo : task.deliverableRepo,
    };
    if (isForeignDeliverable(pending, task.project)) {
      void logAuditEvent({
        action: "task.foreign_pr_linked",
        actorId: actor.userId,
        projectId: task.projectId,
        taskId: task.id,
        payload: { prUrl: body.prUrl, deliverableRepo: effectiveDeliverableRepo(pending, task.project), projectRepo: task.project.githubRepo, actorType: "human", via: "patch" },
      });
    }
  }

  return c.json({
    task: await withInReviewState(updated, prisma),
    ...(transitionSkippedGates.length > 0 ? { skippedGates: transitionSkippedGates } : {}),
  });
});

// ── Respec task (agent-safe description/templateData correction) ──────────────
//
// Historically the only way to fix a task's thin/vague description or
// templateData was delete+recreate — losing the audit trail, comments, and
// (for externalRef-idempotent producers) the create-time dedupe key. This
// dedicated verb lets the task's own creator (or, with the project's
// `allowNonCreatorRespec` flag, any agent with project write access and
// tasks:update) correct EXACTLY those two fields while the task is still
// open and unclaimed. It intentionally does NOT loosen the PATCH
// /tasks/:id agent-lane blacklist (title/description/templateData/etc.
// stay forbidden there, see forbiddenFields above) — this is the one
// sanctioned path for an agent to touch its own task's spec, not a
// backdoor into general field-level PATCH.
//
// Humans already have unrestricted description/templateData writes via
// PATCH /tasks/:id (project write access, no creator check), so the human
// lane here mirrors that: project write access is sufficient, no creator
// restriction — only the open+unclaimed state guard applies (shared with
// the agent lane, to avoid overwriting a field another actor is mid-claim
// on and to keep one state rule for the whole verb).
// D8: a respec that blanks the field it's supposed to be improving is a
// spec-drift amplifier, not a fix — reject empty values outright rather than
// silently persisting them. `description` is trimmed and must be non-empty
// after trimming (so a whitespace-only string is rejected, not silently
// stored); `templateData`, when provided, must carry at least one key (an
// empty `{}` is rejected the same way).
export const respecTaskSchema = z.object({
  description: z.string().trim().min(1, "description must not be empty").max(50_000).optional(),
  templateData: templateDataSchema
    .refine((v) => Object.keys(v).length > 0, { message: "templateData must not be an empty object" })
    .optional(),
});

const respecTaskValidator = respecTaskSchema.refine(
  (v) => v.description !== undefined || v.templateData !== undefined,
  { message: "At least one of description or templateData is required" },
);

// Audit payloads carry the FULL {from,to} of every changed field — a
// deliberate exception to the "diff summary, not a snapshot" convention
// used elsewhere in this file (e.g. workflow.updated's summarizeWorkflowDiff)
// because operators investigating a respec need to see exactly what text an
// agent substituted, not just that a change happened. To keep one huge
// description/templateData write from bloating audit_logs, each value is
// capped at 8KB serialized; beyond that we record a hash+length+preview
// instead of the raw value.
const RESPEC_AUDIT_FIELD_CAP_BYTES = 8 * 1024;

function respecAuditValue(value: unknown): unknown {
  const serialized = JSON.stringify(value) ?? "null";
  if (Buffer.byteLength(serialized, "utf8") <= RESPEC_AUDIT_FIELD_CAP_BYTES) {
    return value;
  }
  return {
    truncated: true,
    length: serialized.length,
    sha256: createHash("sha256").update(serialized).digest("hex"),
    preview: serialized.slice(0, 500),
  };
}

const RESPEC_STATE_CONFLICT_MESSAGE = "Task must be open or backlog and unclaimed to respec";

taskRouter.post("/tasks/:id/respec", zValidate("json", respecTaskValidator), async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent" && !actor.scopes.includes("tasks:update")) {
    return forbidden(c, "Missing scope: tasks:update");
  }

  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    include: {
      project: {
        select: {
          id: true,
          confidenceThreshold: true,
          taskTemplate: true,
          enforcementMode: true,
          allowNonCreatorRespec: true,
          taskTypeThresholds: true,
          // M3 (task 8e88cfc0, batch 18 review HIGH-1): threaded into
          // confidenceContext below so respec reports the SAME final
          // effectiveThreshold + triggeredRiskModifiers as create/422/
          // instructions, not just the pre-modifier M2 base.
          riskModifiers: true,
        },
      },
    },
  });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  // Write-tier gate: PROJECT_VIEWER is read-only.
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  if (actor.type === "agent") {
    // T-002/D6: while the task is still in "backlog" (unpromoted draft
    // space), the creator-only restriction is skipped entirely — any agent
    // with project write access and tasks:update may respec it, same as if
    // allowNonCreatorRespec were set, regardless of the project's actual
    // flag. Once promoted to "open" the ordinary creator-only /
    // allowNonCreatorRespec rule below applies unchanged.
    const isCreator = task.createdByAgentId === actor.tokenId;
    if (task.status !== "backlog" && !isCreator && !task.project.allowNonCreatorRespec) {
      return forbidden(
        c,
        "Only the task's creator can respec it (a project admin can set allowNonCreatorRespec to relax this)",
      );
    }
  }

  // Fast-path state check. The atomic updateMany below is the real guard
  // (TOCTOU-safe); this lets the common "wrong state" case short-circuit
  // with a clear message before attempting the write. `notFound` is already
  // ruled out by the findUnique above, so a CAS miss below can only mean
  // this same "not open|backlog/unclaimed" condition (raced after this
  // check) — no second read is needed to disambiguate the failure.
  // "open" OR "backlog" (T-002/D6) — see the creator-only skip above.
  if (
    (task.status !== "open" && task.status !== "backlog") ||
    task.claimedByUserId ||
    task.claimedByAgentId ||
    task.reviewClaimedByUserId ||
    task.reviewClaimedByAgentId
  ) {
    return conflict(c, RESPEC_STATE_CONFLICT_MESSAGE);
  }

  const body = c.req.valid("json");
  const fromDescription = task.description;
  const fromTemplateData = task.templateData;
  const tpl = task.project.taskTemplate as { fields?: TemplateFields } | null;
  // M2 (task b8629b99): a respec can change templateData.taskType itself, so
  // the effective threshold is resolved PER confidence snapshot (before/after)
  // rather than once — a function, not a flat object like the pre-M2 version.
  //
  // M3 (task 8e88cfc0, batch 18 review HIGH-1): a respec can also change
  // `description`, which is the risk-modifier text detectors' own input, so
  // `description` is threaded in per snapshot too — the no-op branch below
  // passes the (unchanged) pre-write description, the write branch passes
  // the NEW post-write description, same D5 "score AFTER the write" posture
  // `calculateConfidence` already follows two call sites down. `task.labels`
  // is NOT parameterized: respec cannot change labels (respecTaskSchema only
  // accepts description/templateData), so the pre-fetched value is correct
  // for both snapshots.
  const confidenceContext = (taskType: TaskType | undefined, description: string | null) => {
    const { effectiveThreshold: baseThreshold, thresholdSource } = resolveEffectiveThreshold(
      taskType,
      task.project.taskTypeThresholds,
      task.project.confidenceThreshold,
    );
    const { triggeredRiskModifiers, riskModifierPoints } = resolveTriggeredRiskModifiers(
      { description, labels: task.labels },
      task.project.riskModifiers,
    );
    const effectiveThreshold = combineEffectiveThreshold(baseThreshold, riskModifierPoints);
    return {
      threshold: effectiveThreshold,
      effectiveThreshold,
      thresholdSource,
      triggeredRiskModifiers,
      enforcementMode: resolveEnforcementMode(task.project),
    };
  };

  // D9: decide against the pre-write read whether this call would ACTUALLY
  // change anything, before touching the database. A same-value respec
  // (e.g. a retry, or a caller that always sends the full spec back) must
  // not bump updatedAt or emit an audit event — nothing changed, so there is
  // nothing to write and nothing to audit. JSON.stringify is a pragmatic
  // deep-equality check for templateData (no deep-equal utility exists
  // elsewhere in this codebase); sufficient for the JSON-serializable
  // TemplateData shape Prisma round-trips with a stable key order.
  const descriptionChanges = body.description !== undefined && body.description !== fromDescription;
  const templateDataChanges =
    body.templateData !== undefined && JSON.stringify(fromTemplateData) !== JSON.stringify(body.templateData);

  if (!descriptionChanges && !templateDataChanges) {
    // True no-op: skip the write AND the audit entirely (D9). This is a
    // plain read, not a write, so there's no CAS/race to guard — re-fetch
    // with the full include purely so the response shape matches the write
    // path exactly.
    const unchanged = await prisma.task.findUnique({ where: { id: task.id }, include: taskInclude });
    if (!unchanged) return notFound(c);
    const conf = calculateConfidence({
      title: task.title,
      description: fromDescription,
      templateData: fromTemplateData as TemplateData | null,
      templateFields: tpl?.fields ?? null,
    });
    return c.json({
      task: unchanged,
      confidence: {
        score: conf.score,
        ...confidenceContext(conf.inferredTaskType, fromDescription),
        blocking: conf.blocking,
        missing: conf.missing,
        findings: conf.findings,
        nextActions: deriveNextActions(conf.findings),
      },
    });
  }

  // Atomic compare-and-swap: only respec if the row is STILL open or
  // backlog, and unclaimed. The check above is a fast path; two actors (or a
  // claim/promote racing this respec) can both pass it before either writes
  // (TOCTOU). Guarding the WHERE clause on the same state makes exactly one
  // writer win; the loser sees count===0 and gets the same 409 (mirrors the
  // claim CAS pattern used by /tasks/:id/start above).
  const respecResult = await prisma.task.updateMany({
    where: {
      id: task.id,
      status: { in: ["open", "backlog"] },
      claimedByUserId: null,
      claimedByAgentId: null,
      reviewClaimedByUserId: null,
      reviewClaimedByAgentId: null,
    },
    data: {
      ...(descriptionChanges ? { description: body.description } : {}),
      ...(templateDataChanges ? { templateData: body.templateData } : {}),
      updatedAt: new Date(),
    },
  });
  if (respecResult.count === 0) {
    return conflict(c, RESPEC_STATE_CONFLICT_MESSAGE);
  }

  // updateMany cannot use `include`, so re-fetch the freshly written row.
  const updated = await prisma.task.findUnique({
    where: { id: task.id },
    include: taskInclude,
  });
  if (!updated) return notFound(c);

  // Re-score AFTER the write, on the NEW values (D5) — purely informational,
  // same as the create-time confidence surfacing above; a low or worsened
  // score never blocks or reverts the respec. The hard gate stays at
  // task_start and /claim.
  const beforeConf = calculateConfidence({
    title: task.title,
    description: fromDescription,
    templateData: fromTemplateData as TemplateData | null,
    templateFields: tpl?.fields ?? null,
  });
  const afterConf = calculateConfidence({
    title: updated.title,
    description: updated.description,
    templateData: updated.templateData as TemplateData | null,
    templateFields: tpl?.fields ?? null,
  });
  const confidence = {
    score: afterConf.score,
    ...confidenceContext(afterConf.inferredTaskType, updated.description),
    blocking: afterConf.blocking,
    missing: afterConf.missing,
    findings: afterConf.findings,
    nextActions: deriveNextActions(afterConf.findings),
  };

  // Full {from,to} per changed field (D4) — see the block comment above
  // respecTaskSchema for why this deviates from the diff-summary
  // convention. At least one of these is always populated here — the
  // all-unchanged case already returned above (D9).
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  if (descriptionChanges) {
    changes.description = {
      from: respecAuditValue(fromDescription),
      to: respecAuditValue(body.description),
    };
  }
  if (templateDataChanges) {
    changes.templateData = {
      from: respecAuditValue(fromTemplateData),
      to: respecAuditValue(body.templateData),
    };
  }

  void logAuditEvent({
    action: "task.respec",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: {
      actorType: actor.type,
      actorId: actor.type === "agent" ? actor.tokenId : actor.userId,
      changes,
      score: { from: beforeConf.score, to: afterConf.score },
    },
  });

  return c.json({ task: updated, confidence });
});

// ── Delete task ───────────────────────────────────────────────────────────────

taskRouter.delete("/tasks/:id", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type !== "human") {
    return forbidden(c, "Agents cannot delete tasks");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  // Reclaim disk for uploaded attachments before the cascade drops their rows;
  // the DB cascade never touches the backing files. URL-pointer attachments
  // have no file (storedFilePath returns null).
  const attachments = await prisma.taskAttachment.findMany({
    where: { taskId: task.id },
    select: { url: true },
  });
  // A merge in flight holds the task: deleting the row under it would turn the
  // merge's post-merge write into a lost write with no task to report on. The
  // reservation predicate is in the delete's own WHERE, so the check is atomic
  // with the delete.
  const deleted = await prisma.task.deleteMany({ where: withNoLiveMergeReservation({ id: task.id }) });
  if (deleted.count === 0) {
    return conflictOrMergeInProgress(c, task.id, "Task was deleted or changed by another request; reload and retry");
  }
  for (const a of attachments) {
    const abs = storedFilePath(a.url);
    if (abs) await unlink(abs).catch(() => {});
  }
  return c.json({ success: true });
});

// ── Attachments ───────────────────────────────────────────────────────────────
//
// Two create paths exist. The legacy POST below registers a URL-pointer
// attachment (an external link, no bytes stored). The newer
// POST .../attachments/upload accepts an actual image or text file, stores the
// bytes on the UPLOAD_DIR disk volume, and records metadata. Both are
// human-only; agents produce typed Artifacts instead. See docs/attachments.md.

const ATTACHMENT_FILE_FIELD = "file";

taskRouter.post("/tasks/:id/attachments", zValidate("json", createAttachmentSchema), async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type !== "human") {
    return forbidden(c, "Agents cannot add attachments");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  // ── Per-task attachment count cap (URL pointer adds 0 bytes, count-only) ──
  const urlProject = await prisma.project.findUnique({
    where: { id: task.projectId },
    select: { attachmentCountCap: true },
  });
  const urlCountCap =
    urlProject?.attachmentCountCap && urlProject.attachmentCountCap > 0
      ? urlProject.attachmentCountCap
      : ATTACHMENT_MAX_COUNT_PER_TASK;
  const urlExistingCount = await prisma.taskAttachment.count({ where: { taskId: task.id } });
  if (urlExistingCount >= urlCountCap) {
    return c.json(
      {
        error: `Per-task attachment count cap reached (${urlCountCap}); delete attachments or raise the project cap`,
      },
      429,
    );
  }

  const body = c.req.valid("json");
  const attachment = await prisma.taskAttachment.create({
    data: {
      taskId: task.id,
      name: body.name,
      url: body.url,
      type: "DOCUMENT",
      createdByUserId: actor.userId,
    },
  });

  return c.json({ attachment }, 201);
});

// Multipart upload of an image or text file. The `bodyLimit` guards the whole
// request before it is buffered; the per-file 5 MiB cap is re-checked after
// parsing (multipart framing makes the body slightly larger than the file).
taskRouter.post(
  "/tasks/:id/attachments/upload",
  bodyLimit({
    maxSize: ATTACHMENT_BODY_LIMIT_BYTES,
    onError: (c) => c.json({ error: `File exceeds the ${MAX_ATTACHMENT_BYTES}-byte limit` }, 413),
  }),
  async (c) => {
    const actor = c.get("actor") as Actor;
    if (actor.type !== "human") {
      return forbidden(c, "File upload is human-only; agents produce artifacts");
    }

    const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
    if (!task) return notFound(c);

    if (!(await requireProjectWrite(actor, task.projectId))) {
      return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
    }

    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return c.json({ error: "Expected a multipart/form-data upload" }, 400);
    }
    const file = form.get(ATTACHMENT_FILE_FIELD);
    if (!(file instanceof File)) {
      return c.json({ error: `Multipart field '${ATTACHMENT_FILE_FIELD}' (a file) is required` }, 400);
    }

    const buf = Buffer.from(await file.arrayBuffer());
    if (buf.byteLength === 0) {
      return c.json({ error: "Uploaded file is empty" }, 400);
    }
    if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
      return c.json({ error: `File exceeds the ${MAX_ATTACHMENT_BYTES}-byte limit` }, 413);
    }

    // Sniff the real type from magic bytes; never trust the client Content-Type.
    const detected = detectAttachmentType(buf, file.type);
    if (!detected.ok) {
      return c.json({ error: detected.reason }, 400);
    }

    // ── Per-task aggregate attachment caps ────────────────────────────────────
    // Mirror the artifact cap pattern: load per-project overrides, fall back to
    // env-var module defaults. Enforcement is best-effort / non-atomic: concurrent
    // POSTs can overshoot slightly, which is acceptable for the runaway-loop bound.
    const uploadProject = await prisma.project.findUnique({
      where: { id: task.projectId },
      select: { attachmentCountCap: true, attachmentBytesCap: true },
    });
    const uploadCountCap =
      uploadProject?.attachmentCountCap && uploadProject.attachmentCountCap > 0
        ? uploadProject.attachmentCountCap
        : ATTACHMENT_MAX_COUNT_PER_TASK;
    const uploadBytesCap =
      uploadProject?.attachmentBytesCap && uploadProject.attachmentBytesCap > 0
        ? uploadProject.attachmentBytesCap
        : ATTACHMENT_MAX_TOTAL_BYTES_PER_TASK;

    const uploadExistingCount = await prisma.taskAttachment.count({ where: { taskId: task.id } });
    if (uploadExistingCount >= uploadCountCap) {
      return c.json(
        {
          error: `Per-task attachment count cap reached (${uploadCountCap}); delete attachments or raise the project cap`,
        },
        429,
      );
    }

    const uploadAggregateResult = await prisma.taskAttachment.aggregate({
      where: { taskId: task.id },
      _sum: { sizeBytes: true },
    });
    const uploadExistingSum = uploadAggregateResult._sum.sizeBytes ?? 0;
    if (uploadExistingSum + buf.byteLength > uploadBytesCap) {
      return c.json(
        { error: `Per-task attachment size cap reached (${uploadBytesCap} bytes)` },
        413,
      );
    }

    const nameField = form.get("name");
    const displayName = sanitizeDisplayName(
      typeof nameField === "string" && nameField.length > 0 ? nameField : file.name,
    );

    // Random UUID filename: prevents collisions and path traversal from the
    // original name. The display name lives only in the DB.
    const dir = await ensureUploadDir();
    const stored = storedFilename(randomUUID(), detected.ext);
    const abs = path.join(dir, stored);
    await writeFile(abs, buf);

    let attachment;
    try {
      attachment = await prisma.taskAttachment.create({
        data: {
          taskId: task.id,
          name: displayName,
          url: `/uploads/${stored}`,
          mimeType: detected.mimeType,
          sizeBytes: buf.byteLength,
          type: detected.kind,
          createdByUserId: actor.userId,
        },
        include: {
          createdByUser: { select: { id: true, login: true, name: true, avatarUrl: true } },
        },
      });
    } catch (err) {
      // Never leave an orphan file on disk if the metadata write fails.
      await unlink(abs).catch(() => {});
      throw err;
    }

    void logAuditEvent({
      action: "task.attachment.uploaded",
      actorId: actor.type === "human" ? actor.userId : undefined,
      projectId: task.projectId,
      taskId: task.id,
      payload: {
        actorType: actor.type,
        attachmentId: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        type: attachment.type,
      },
    });

    return c.json({ attachment }, 201);
  },
);

// Stream the stored bytes of an uploaded attachment. Auth-gated like every
// other task route (session cookie OR Bearer), so a web `<img src>` works with
// the session cookie alone, no `?token=` needed.
taskRouter.get("/tasks/:id/attachments/:attachmentId/raw", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type === "agent" && !actor.scopes.includes("tasks:read")) {
    return forbidden(c, "Missing scope: tasks:read");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  const attachment = await prisma.taskAttachment.findUnique({
    where: { id: c.req.param("attachmentId") },
  });
  if (!attachment || attachment.taskId !== task.id) return notFound(c);

  // Only uploaded files have bytes on disk; URL-pointer attachments do not.
  // storedFilePath also rejects any value that escapes UPLOAD_DIR.
  const abs = storedFilePath(attachment.url);
  if (!abs) return notFound(c);

  let bytes: Buffer;
  try {
    bytes = await readFile(abs);
  } catch {
    // Row exists but the file is gone (manual removal, restore gap): 404 rather
    // than 500, and don't leak the path.
    return notFound(c);
  }

  const kind = attachment.type === "IMAGE" ? "IMAGE" : "DOCUMENT";
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      "Content-Type": attachment.mimeType ?? "application/octet-stream",
      "Content-Disposition": contentDisposition(kind, attachment.name),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=0, must-revalidate",
    },
  });
});

// Metadata list of a task's attachments (most recent first). Bytes are never
// included; agents read content via the `/content` endpoint below. The full
// task view ships this list too, but a dedicated endpoint keeps the MCP
// `task_attachment_list` payload lean (mirrors the artifacts list).
taskRouter.get("/tasks/:id/attachments", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type === "agent" && !actor.scopes.includes("tasks:read")) {
    return forbidden(c, "Missing scope: tasks:read");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  const attachments = await prisma.taskAttachment.findMany({
    where: { taskId: task.id },
    orderBy: { createdAt: "desc" },
    include: { createdByUser: { select: { id: true, login: true, name: true, avatarUrl: true } } },
  });

  return c.json({ attachments });
});

// Agent-read of one attachment's content: a UTF-8 text excerpt (text/*) or
// base64 (image/*, when ?includeBase64=true). Lets a pipeline stage consume a
// human-uploaded spec, document, or screenshot. ?textByteLimit and
// ?base64ByteLimit cap the returned slice (see attachment-content.ts).
taskRouter.get("/tasks/:id/attachments/:attachmentId/content", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type === "agent" && !actor.scopes.includes("tasks:read")) {
    return forbidden(c, "Missing scope: tasks:read");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  const attachment = await prisma.taskAttachment.findUnique({
    where: { id: c.req.param("attachmentId") },
  });
  if (!attachment || attachment.taskId !== task.id) return notFound(c);

  // storedFilePath returns null for URL-pointer attachments (no bytes) and for
  // any path escaping UPLOAD_DIR; readAttachmentContent maps null to "missing".
  const content = await readAttachmentContent(storedFilePath(attachment.url), attachment.mimeType, {
    includeBase64: parseIncludeBase64Flag(c.req.query("includeBase64")),
    textByteLimit: c.req.query("textByteLimit"),
    base64ByteLimit: c.req.query("base64ByteLimit"),
  });

  return c.json({
    attachment: {
      id: attachment.id,
      taskId: attachment.taskId,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      type: attachment.type,
    },
    content,
  });
});

taskRouter.delete("/tasks/:id/attachments/:attachmentId", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type !== "human") {
    return forbidden(c, "Agents cannot delete attachments");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }
  // A viewer changes nothing, also not an attachment they uploaded earlier.
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  const attachment = await prisma.taskAttachment.findUnique({
    where: { id: c.req.param("attachmentId") },
  });
  if (!attachment || attachment.taskId !== task.id) {
    return notFound(c);
  }

  // Only the uploader or a project admin may delete (mirrors artifact delete).
  const isCreator = attachment.createdByUserId !== null && attachment.createdByUserId === actor.userId;
  const isAdmin = await hasProjectRole(actor, task.projectId, "ADMIN");
  if (!isCreator && !isAdmin) {
    return forbidden(c, "Only the uploader or a project admin can delete this attachment");
  }

  await prisma.taskAttachment.delete({ where: { id: attachment.id } });

  // Remove the backing file for uploaded attachments (URL pointers have none).
  const abs = storedFilePath(attachment.url);
  if (abs) {
    await unlink(abs).catch(() => {});
  }

  void logAuditEvent({
    action: "task.attachment.deleted",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: { actorType: actor.type, attachmentId: attachment.id, name: attachment.name },
  });

  return c.json({ success: true });
});

// ── Artifacts ─────────────────────────────────────────────────────────────────

const artifactMetaSelect = {
  id: true,
  taskId: true,
  type: true,
  name: true,
  description: true,
  url: true,
  mimeType: true,
  sizeBytes: true,
  createdByUserId: true,
  createdByAgentId: true,
  createdAt: true,
  createdByUser: { select: { id: true, login: true, name: true, avatarUrl: true } },
  createdByAgent: { select: { id: true, name: true } },
} as const;

taskRouter.get("/tasks/:id/artifacts", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type === "agent" && !actor.scopes.includes("tasks:read")) {
    return forbidden(c, "Missing scope: tasks:read");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  const typeFilter = c.req.query("type");
  const where: Prisma.TaskArtifactWhereInput = { taskId: task.id };
  if (typeFilter) {
    const parsed = z.enum(ARTIFACT_TYPES).safeParse(typeFilter);
    if (!parsed.success) {
      return c.json({ error: `Unknown artifact type: ${typeFilter}` }, 400);
    }
    where.type = parsed.data;
  }

  const artifacts = await prisma.taskArtifact.findMany({
    where,
    orderBy: { createdAt: "desc" },
    select: artifactMetaSelect,
  });

  return c.json({ artifacts });
});

taskRouter.get("/tasks/:id/artifacts/:artifactId", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type === "agent" && !actor.scopes.includes("tasks:read")) {
    return forbidden(c, "Missing scope: tasks:read");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  const artifact = await prisma.taskArtifact.findUnique({
    where: { id: c.req.param("artifactId") },
    include: {
      createdByUser: { select: { id: true, login: true, name: true, avatarUrl: true } },
      createdByAgent: { select: { id: true, name: true } },
    },
  });
  if (!artifact || artifact.taskId !== task.id) return notFound(c);

  return c.json({ artifact });
});

taskRouter.post("/tasks/:id/artifacts", zValidate("json", createArtifactSchema), async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type === "agent" && !actor.scopes.includes("tasks:update")) {
    return forbidden(c, "Missing scope: tasks:update");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  // Write-tier gate: PROJECT_VIEWER is read-only. Agents are also
  // scope-gated above (tasks:update).
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  const body = c.req.valid("json");
  const sizeBytes = body.content ? Buffer.byteLength(body.content, "utf8") : 0;
  if (sizeBytes > ARTIFACT_MAX_BYTES) {
    return c.json(
      { error: `Artifact exceeds inline size limit of ${ARTIFACT_MAX_BYTES} bytes; use 'url' for larger payloads` },
      413,
    );
  }

  // ── Per-task aggregate caps ──────────────────────────────────────────────
  // Load per-project overrides. A per-project cap wins, but only when it is a
  // positive value; null OR a non-positive (mis-set) cap falls back to the
  // env-var module default — so a stray 0/negative never silently blocks every
  // artifact. Enforcement below is best-effort / non-atomic: concurrent POSTs
  // can overshoot the cap slightly, which is acceptable for the runaway-loop
  // DoS bound this guards.
  const project = await prisma.project.findUnique({
    where: { id: task.projectId },
    select: { artifactCountCap: true, artifactBytesCap: true },
  });
  const countCap =
    project?.artifactCountCap && project.artifactCountCap > 0
      ? project.artifactCountCap
      : ARTIFACT_MAX_COUNT_PER_TASK;
  const bytesCap =
    project?.artifactBytesCap && project.artifactBytesCap > 0
      ? project.artifactBytesCap
      : ARTIFACT_MAX_TOTAL_BYTES_PER_TASK;

  const existingCount = await prisma.taskArtifact.count({ where: { taskId: task.id } });
  if (existingCount >= countCap) {
    return c.json(
      {
        error: `Per-task artifact count cap reached (${countCap}); delete artifacts or raise the project cap`,
      },
      429,
    );
  }

  const aggregateResult = await prisma.taskArtifact.aggregate({
    where: { taskId: task.id },
    _sum: { sizeBytes: true },
  });
  const existingSum = aggregateResult._sum.sizeBytes ?? 0;
  if (existingSum + sizeBytes > bytesCap) {
    return c.json(
      { error: `Per-task artifact size cap reached (${bytesCap} bytes)` },
      413,
    );
  }

  const artifact = await prisma.taskArtifact.create({
    data: {
      taskId: task.id,
      type: body.type,
      name: body.name,
      description: body.description ?? null,
      content: body.content ?? null,
      url: body.url ?? null,
      mimeType: body.mimeType ?? null,
      sizeBytes,
      createdByUserId: actor.type === "human" ? actor.userId : null,
      createdByAgentId: actor.type === "agent" ? actor.tokenId : null,
    },
    include: {
      createdByUser: { select: { id: true, login: true, name: true, avatarUrl: true } },
      createdByAgent: { select: { id: true, name: true } },
    },
  });

  void logAuditEvent({
    action: "task.artifact.created",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: {
      actorType: actor.type,
      artifactId: artifact.id,
      artifactType: artifact.type,
      sizeBytes: artifact.sizeBytes,
    },
  });

  return c.json({ artifact }, 201);
});

taskRouter.delete("/tasks/:id/artifacts/:artifactId", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type === "agent" && !actor.scopes.includes("tasks:update")) {
    return forbidden(c, "Missing scope: tasks:update");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  const artifact = await prisma.taskArtifact.findUnique({
    where: { id: c.req.param("artifactId") },
  });
  if (!artifact || artifact.taskId !== task.id) return notFound(c);

  const isCreator =
    (actor.type === "human" && artifact.createdByUserId === actor.userId) ||
    (actor.type === "agent" && artifact.createdByAgentId === actor.tokenId);
  const isAdmin = actor.type === "human" && (await hasProjectRole(actor, task.projectId, "ADMIN"));
  if (!isCreator && !isAdmin) {
    return forbidden(c, "Only the artifact creator or a project admin can delete this artifact");
  }

  await prisma.taskArtifact.delete({ where: { id: artifact.id } });

  void logAuditEvent({
    action: "task.artifact.deleted",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: { actorType: actor.type, artifactId: artifact.id, artifactType: artifact.type },
  });

  return c.json({ success: true });
});

// ── Comments ─────────────────────────────────────────────────────────────────

const createCommentSchema = z.object({
  content: z.string().min(1).max(5000),
});

taskRouter.post("/tasks/:id/comments", zValidate("json", createCommentSchema), async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent" && !actor.scopes.includes("tasks:comment")) {
    return forbidden(c, "Missing scope: tasks:comment");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  // Write-tier gate: PROJECT_VIEWER is read-only and may not author
  // comments. Agents are also scope-gated above (tasks:comment).
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  const { content } = c.req.valid("json");
  const comment = await prisma.comment.create({
    data: {
      taskId: task.id,
      content,
      authorUserId: actor.type === "human" ? actor.userId : null,
      authorAgentId: actor.type === "agent" ? actor.tokenId : null,
    },
    include: {
      authorUser: { select: { id: true, login: true, name: true, avatarUrl: true } },
      authorAgent: { select: { id: true, name: true } },
    },
  });

  // M5 signal 2: an agent claim-holder's comment while the task is in a work
  // state counts as a clarification. Everything here is fail-open: the comment
  // already exists, so neither a workflow lookup error nor the telemetry write
  // (recordClarification logs and swallows its own errors) may change the 201
  // below. The cheap holder check runs first so the workflow lookup is only
  // paid by actual claim-holder comments.
  try {
    if (actor.type === "agent" && task.claimedByAgentId === actor.tokenId) {
      const effectiveDef = await resolveEffectiveDefinition(task, prisma);
      // isWorkState alone also admits the review state; clarifications are work-phase only.
      if (isWorkState(effectiveDef, task.status) && !isReviewState(effectiveDef, task.status)) {
        await recordClarification(task.id, task.projectId);
      }
    }
  } catch (err) {
    logger.error(
      { component: "confidence-telemetry", op: "recordClarification", taskId: task.id, errMessage: (err as Error).message },
      "clarification eligibility check failed - comment is posted regardless",
    );
  }

  void logAuditEvent({
    action: "task.commented",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: { actorType: actor.type, commentId: comment.id },
  });

  return c.json({ comment }, 201);
});

taskRouter.delete("/tasks/:id/comments/:commentId", async (c) => {
  const actor = c.get("actor") as Actor;
  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  const comment = await prisma.comment.findUnique({ where: { id: c.req.param("commentId") } });
  if (!comment || comment.taskId !== task.id) return notFound(c);

  const isAuthor =
    (actor.type === "human" && comment.authorUserId === actor.userId) ||
    (actor.type === "agent" && comment.authorAgentId === actor.tokenId);

  if (!isAuthor) {
    return forbidden(c, "Only the comment author can delete this comment");
  }

  await prisma.comment.delete({ where: { id: comment.id } });
  return c.json({ success: true });
});

// ── Dependencies ─────────────────────────────────────────────────────────────

/** BFS cycle detection: would adding blocker → task create a cycle? */
async function wouldCreateCycle(taskId: string, blockerTaskId: string): Promise<boolean> {
  // If adding blockerTaskId as a dependency of taskId, check whether
  // taskId is already (transitively) blocking blockerTaskId.
  const visited = new Set<string>();
  const queue = [taskId];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === blockerTaskId) return true;
    if (visited.has(current)) continue;
    visited.add(current);

    const downstream = await prisma.task.findMany({
      where: { blockedBy: { some: { id: current } } },
      select: { id: true },
    });
    for (const d of downstream) {
      queue.push(d.id);
    }
  }

  return false;
}

const dependencySchema = z.object({
  blockedByTaskId: z.guid(),
});

taskRouter.post("/tasks/:id/dependencies", zValidate("json", dependencySchema), async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type !== "human") {
    return forbidden(c, "Only humans can manage dependencies");
  }

  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    include: { blockedBy: { select: { id: true } } },
  });
  if (!task) return notFound(c);

  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  const { blockedByTaskId } = c.req.valid("json");
  if (blockedByTaskId === task.id) {
    return c.json({ error: "bad_request", message: "A task cannot block itself" }, 400);
  }

  // Check duplicate
  if (task.blockedBy.some((d) => d.id === blockedByTaskId)) {
    return c.json({ error: "bad_request", message: "Dependency already exists" }, 400);
  }

  const blocker = await prisma.task.findUnique({ where: { id: blockedByTaskId } });
  if (!blocker || blocker.projectId !== task.projectId) {
    return c.json({ error: "bad_request", message: "Blocking task not found in this project" }, 400);
  }

  // Cycle detection
  if (await wouldCreateCycle(task.id, blockedByTaskId)) {
    return c.json({ error: "bad_request", message: "Adding this dependency would create a cycle" }, 400);
  }

  await prisma.task.update({
    where: { id: task.id },
    data: { blockedBy: { connect: { id: blockedByTaskId } } },
  });

  return c.json({ success: true }, 201);
});

taskRouter.delete("/tasks/:id/dependencies/:blockerTaskId", async (c) => {
  const actor = c.get("actor") as Actor;
  if (actor.type !== "human") {
    return forbidden(c, "Only humans can manage dependencies");
  }

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  await prisma.task.update({
    where: { id: task.id },
    data: { blockedBy: { disconnect: { id: c.req.param("blockerTaskId") } } },
  });

  return c.json({ success: true });
});

// ── Claim task ────────────────────────────────────────────────────────────────

taskRouter.post("/tasks/:id/claim", answerClaimWriteConflict(async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent" && !actor.scopes.includes("tasks:claim")) {
    return forbidden(c, "Missing scope: tasks:claim");
  }

  // Project fields needed by the transition-gate evaluator (teamId,
  // githubRepo) so branchPresent / ciGreen etc. get enforced on this
  // path too — previously this handler silently bypassed every
  // workflow-level precondition that MCP `task_start` enforces.
  //
  // `workflow: true` is required for task-level workflowId routing:
  // `resolveEffectiveDefinition` only honors the task-attached
  // workflow when `task.workflow` is populated. Without this include,
  // tasks with an explicit workflowId silently fall through to the
  // project-default definition — the exact parity-gap bug the `/start`
  // handler (line 647-664) already guards against.
  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    include: {
      workflow: true,
      project: {
        select: {
          teamId: true,
          githubRepo: true,
          confidenceThreshold: true,
          taskTemplate: true,
          enforcementMode: true,
          taskTypeThresholds: true,
          riskModifiers: true,
          // Read by the review-holder check below (distinct-reviewer gate).
          governanceMode: true,
          soloMode: true,
          requireDistinctReviewer: true,
        },
      },
    },
  });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  // Claiming sets the worker and advances status: a write. PROJECT_VIEWER is
  // read-only and must not claim. Agents are scope-gated above (tasks:claim).
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  // Single active claim and backlog routing of an agent, as on /start and in
  // the same place: ahead of every decision about this task.
  const agentRefusal = await refuseAgentStart(c, task, actor);
  if (agentRefusal) return agentRefusal;

  // Already claimed
  if (task.claimedByUserId || task.claimedByAgentId) {
    return conflict(c, "Task is already claimed");
  }

  // A backlog task is unclaimed by definition, so it takes its own refusal.
  // An agent has been answered above; a human gets the generic bad_state 409
  // used elsewhere in this file: there is no implicit promote-via-claim.
  if (task.status === "backlog") {
    return c.json(
      {
        error: "bad_state",
        message: "Task in 'backlog' cannot be claimed — awaits operator promotion",
      },
      409,
    );
  }

  const effectiveDef = await resolveEffectiveDefinition(task, prisma);

  // Initial-state rule, the one /start applies. This route writes
  // `status = startTarget`, the edge out of the initial state, so on any other
  // status (a task in review whose work claim an admin released) that write
  // would pull the task out of its current state. Answered ahead of the
  // confidence and transition gates so a refusal does not emit their audit
  // events and comes back as a specific 409 rather than the lost-race one.
  if (task.status !== effectiveDef.initialState) {
    return c.json(
      {
        error: "bad_state",
        message: `Task in '${task.status}' cannot be claimed — must be in initial state ('${effectiveDef.initialState}')`,
      },
      409,
    );
  }

  // The same decision as /start: review holder, blockers, confidence and the
  // transition-rule gates. There is no branchName to fold in: this route takes
  // no body. The claim write below is this route's own; it stores no debug
  // flavor.
  // The `in_progress` fallback is for a definition without an edge out of the
  // initial state only; `null` (every edge ends the task) stays a refusal.
  const startTarget = workStartTarget(effectiveDef);
  const decision = await decideWorkStart(c, {
    task,
    actor,
    definition: effectiveDef,
    target: startTarget === undefined ? "in_progress" : startTarget,
    branchName: task.branchName,
    route: "claim",
  });
  if (!decision.ok) return decision.response;

  // Atomic compare-and-swap: only write the claim if the row is still
  // unclaimed. The earlier `task.claimedBy*` null-check above is a fast
  // path, but two actors can both pass it before either writes (TOCTOU).
  // Guarding the write on `claimedBy* IS NULL` makes exactly one writer win;
  // the loser sees count===0 and gets a 409.
  const claimMutation = await mutateGroundingRouteContext(prisma, {
    taskId: task.id, projectId: task.projectId, actor, reason: "legacy_claim",
    revalidate: async (db, lockedTask) => {
      if (!(await requireProjectWrite(actor, lockedTask.projectId, db))) throw new GroundingAccessError("forbidden", 403);
      if (lockedTask.status !== task.status || lockedTask.claimedByUserId || lockedTask.claimedByAgentId) throw new GroundingAccessError("bad_state", 409);
      // The pre-lock read already refused a status outside the initial state,
      // and the status check above pins the locked row to that read, so the
      // initial-state rule needs no second check here.
      // Identity rule, repeated for a review claim that landed since the read.
      if (reviewHolderBlockedFromWorkClaim(lockedTask, actor, lockedTask.project)) throw new GroundingAccessError("bad_state", 409);
    },
    mutate: async (db, lockedTask): Promise<{ value: ClaimWrite; changed: boolean }> => {
      const claimed = await activeClaimElsewhere(db, actor, lockedTask.id);
      if (claimed) return { value: { count: 0, claimed }, changed: false };
      const value = await db.task.updateMany({
        where: withNoLiveMergeReservation({ id: lockedTask.id, claimedByUserId: null, claimedByAgentId: null, ...taskStatusVersionWhere(task) }),
        data: { claimedByUserId: actor.type === "human" ? actor.userId : null, claimedByAgentId: actor.type === "agent" ? actor.tokenId : null, claimedAt: new Date(), status: decision.target, ...STATUS_VERSION_BUMP, ...recordWorkActors(lockedTask, actor) },
      });
      return { value: { count: value.count, claimed: null }, changed: value.count === 1 };
    },
  });
  const claimResult = claimMutation.value;
  if (claimResult.claimed) return alreadyClaimedResponse(c, claimResult.claimed);
  if (claimResult.count === 0) {
    return conflictOrMergeInProgress(c, task.id, CLAIM_LOST_CONFLICT_MESSAGE);
  }

  // updateMany cannot use `include`, so re-fetch the freshly claimed row.
  const updated = await prisma.task.findUnique({
    where: { id: task.id },
    include: taskInclude,
  });
  if (!updated) return notFound(c);

  void logAuditEvent({
    action: "task.claimed",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: { actorType: actor.type, actorId: actor.type === "agent" ? actor.tokenId : actor.userId },
  });

  return c.json({ task: await withInReviewState(updated, prisma) });
}));

// ── Release task ──────────────────────────────────────────────────────────────

taskRouter.post("/tasks/:id/release", answerClaimWriteConflict(async (c) => {
  const actor = c.get("actor") as Actor;
  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  // Only current claimant can release
  const isClaimant =
    (actor.type === "human" && task.claimedByUserId === actor.userId) ||
    (actor.type === "agent" && task.claimedByAgentId === actor.tokenId);

  if (!isClaimant) {
    return forbidden(c, "Only the current claimant can release this task");
  }

  const effectiveDef = await resolveEffectiveDefinition(task, prisma);

  // Reject releasing a work claim while the task is in review, like /abandon.
  // The release resets the status to the initial state but leaves the review
  // lock alone, so a task would land there with a stale review lock; the
  // reviewer's lock only means something while the task stays in review. The
  // author waits for the reviewer's verdict (approve, or request changes,
  // which resumes the author's work claim).
  if (isReviewState(effectiveDef, task.status)) {
    // An actor that also holds the review lock (self-review allowed) cannot
    // wait for a reviewer: /abandon is the route that lets it drop both claims.
    const holdsReviewClaim =
      (actor.type === "human" && task.reviewClaimedByUserId === actor.userId) ||
      (actor.type === "agent" && task.reviewClaimedByAgentId === actor.tokenId);
    return c.json(
      {
        error: "bad_state",
        message: holdsReviewClaim
          ? "Cannot release a work claim while the task is in review. You also hold its review claim; use /abandon (task_abandon) to drop both claims. Without write access to the project, only the review claim can be dropped, with /review/release."
          : "Cannot release a work claim while the task is in review. Wait for the reviewer to approve or request changes.",
      },
      409,
    );
  }

  const releaseMutation = await mutateGroundingRouteContext(prisma, {
    taskId: task.id, projectId: task.projectId, actor, reason: "legacy_release",
    revalidate: async (db, lockedTask) => {
      if (!(await hasProjectAccess(actor, lockedTask.projectId, db))) throw new GroundingAccessError("forbidden", 403);
      const held = actor.type === "human" ? lockedTask.claimedByUserId === actor.userId : lockedTask.claimedByAgentId === actor.tokenId;
      if (!held || lockedTask.status !== task.status) throw new GroundingAccessError("bad_state", 409);
    },
    mutate: async (db, lockedTask) => {
      const value = await db.task.updateMany({
        where: withNoLiveMergeReservation({
          ...(actor.type === "human" ? { id: lockedTask.id, claimedByUserId: actor.userId } : { id: lockedTask.id, claimedByAgentId: actor.tokenId }),
          ...taskStatusVersionWhere(task),
        }),
        data: {
          claimedByUserId: null, claimedByAgentId: null, claimedAt: null, status: effectiveDef.initialState, ...STATUS_VERSION_BUMP,
          // A claim left on a finished task reopens it on release.
          ...clearPinOnReopen(effectiveDef, task.status, effectiveDef.initialState),
        },
      });
      return { value, changed: value.count === 1 };
    },
  });
  if (!releaseMutation.changed) return conflictOrMergeInProgress(c, task.id, CLAIM_RELEASE_LOST_CONFLICT_MESSAGE);
  const updated = await prisma.task.findUnique({ where: { id: task.id }, include: taskInclude });
  if (!updated) return notFound(c);

  void logAuditEvent({
    action: "task.released",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: { actorType: actor.type },
  });

  return c.json({ task: await withInReviewState(updated, prisma) });
}));

// ── Admin release: force-release a work/review claim held by ANYONE ─────────
//
// Human-project-admin-only escape hatch for a stuck claim. Unlike the
// self-service /release above (which resets task.status to the workflow's
// initialState), this endpoint deliberately leaves task.status UNCHANGED —
// the admin drives status separately via the existing
// POST /tasks/:id/transition{force:true} path. CAS-guarded like every other
// claim mutation in this file (see /release and /abandon above) so a
// concurrent claim/release cannot be silently clobbered.
//
// Response shape (stable contract — the frontend depends on this exact
// shape): { task: <standard taskInclude row>, released: { workClaim: boolean,
// reviewClaim: boolean } }. Each `released.*` flag is true only when a claim
// was ACTUALLY cleared by this call (updateMany count > 0). A requested
// release that finds no claim to clear (already released, or lost a race) is
// a 200 idempotent no-op for that claim — reflected via `released.*: false`
// — never a 404/409 for the whole call.
const adminReleaseSchema = z.object({
  releaseWorkClaim: z.boolean().optional(),
  releaseReviewClaim: z.boolean().optional(),
  reason: z.string().max(500).optional(),
});

taskRouter.post(
  "/tasks/:id/admin-release",
  zValidate("json", adminReleaseSchema),
  answerClaimWriteConflict<{ Variables: AppVariables }, "/tasks/:id/admin-release", ValidatedJson<typeof adminReleaseSchema>>(async (c) => {
    const actor = c.get("actor") as Actor;
    if (actor.type !== "human") {
      return forbidden(c, "Agents cannot admin-release claims");
    }

    const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
    if (!task) return notFound(c);

    if (!(await isProjectAdmin(actor, task.projectId))) {
      return forbidden(c, "Only project admins can release another actor's claim");
    }

    const body = c.req.valid("json");
    if (!body.releaseWorkClaim && !body.releaseReviewClaim) {
      return c.json({ error: "bad_request", message: "nothing to release" }, 400);
    }

    const initialWorkHolder = task.claimedByUserId
      ? { type: "human" as const, id: task.claimedByUserId }
      : task.claimedByAgentId ? { type: "agent" as const, id: task.claimedByAgentId } : null;
    const initialReviewHolder = task.reviewClaimedByUserId
      ? { type: "human" as const, id: task.reviewClaimedByUserId }
      : task.reviewClaimedByAgentId ? { type: "agent" as const, id: task.reviewClaimedByAgentId } : null;
    // A release that matched no row is an idempotent no-op below, except when
    // a live merge reservation is why: that one answers 409 merge_in_progress.
    let releaseWriteMissed = false;
    const adminMutation = await mutateGroundingRouteContext(prisma, {
      taskId: task.id, projectId: task.projectId, actor, reason: "admin_release",
      revalidate: async (db, lockedTask) => {
        if (!(await hasProjectRole(actor, lockedTask.projectId, "ADMIN", db))) throw new GroundingAccessError("forbidden", 403);
      },
      mutate: async (db, _lockedTask) => {
        const released = { workClaim: false, reviewClaim: false };
        if (body.releaseWorkClaim) {
      // priorHolder is the claim observed at load time. Only attempt a release
      // when a claim actually exists in the snapshot, and PIN the CAS guard to
      // that exact holder: if the claim changed hands (holder released, another
      // actor re-claimed) between this snapshot and the write, the pinned where
      // matches nothing (count 0), so we neither clobber the new claimant nor
      // log a stale priorHolder. An "any claim present" guard would do both.
      const priorHolder = initialWorkHolder;
      if (priorHolder) {
        const result = await db.task.updateMany({
          where:
            priorHolder.type === "human"
              ? withNoLiveMergeReservation({ id: task.id, claimedByUserId: priorHolder.id })
              : withNoLiveMergeReservation({ id: task.id, claimedByAgentId: priorHolder.id }),
          data: { claimedByUserId: null, claimedByAgentId: null, claimedAt: null },
        });
        if (result.count > 0) {
          released.workClaim = true;
        } else {
          releaseWriteMissed = true;
        }
      }
    }

    if (body.releaseReviewClaim) {
      const priorHolder = initialReviewHolder;
      if (priorHolder) {
        const result = await db.task.updateMany({
          where:
            priorHolder.type === "human"
              ? withNoLiveMergeReservation({ id: task.id, reviewClaimedByUserId: priorHolder.id })
              : withNoLiveMergeReservation({ id: task.id, reviewClaimedByAgentId: priorHolder.id }),
          data: { ...clearReview, ...clearReviewPin },
        });
        if (result.count > 0) {
          released.reviewClaim = true;
        } else {
          releaseWriteMissed = true;
        }
      }
    }
        return { value: released, changed: released.workClaim || released.reviewClaim };
      },
    });
    const released = adminMutation.value;
    if (releaseWriteMissed) {
      const mergeHeld = await mergeInProgressIfLive(c, task.id);
      if (mergeHeld) return mergeHeld;
    }
    if (released.workClaim && initialWorkHolder) {
      void logAuditEvent({ action: "task.claim_released_by_admin", actorId: actor.userId, projectId: task.projectId, taskId: task.id, payload: { priorHolder: initialWorkHolder, reason: body.reason ?? null } });
    }
    if (released.reviewClaim && initialReviewHolder) {
      void logAuditEvent({ action: "task.review_claim_released_by_admin", actorId: actor.userId, projectId: task.projectId, taskId: task.id, payload: { priorHolder: initialReviewHolder, reason: body.reason ?? null } });
    }

    // updateMany cannot use `include`, so re-fetch the (possibly) freshly
    // released row once, after both requested releases are attempted.
    const updated = await prisma.task.findUnique({ where: { id: task.id }, include: taskInclude });
    if (!updated) return notFound(c);

    return c.json({ task: await withInReviewState(updated, prisma), released });
  }),
);

// ── Admin reassign: hand a work/review claim to a specific eligible actor ───
//
// Sibling of admin-release (which stays byte-identical: its { task, released }
// response and idempotent no-op semantics are a contract the frontend depends
// on). Human-project-admin-only. Moves the claim straight from its current
// holder to a chosen human or agent, leaving task.status UNCHANGED, with the
// same grounding wrapper, merge-reservation refusal and holder-pinned CAS as
// admin-release.
//
// Unlike admin-release there is no idempotent no-op: reassigning a claim that
// has no holder, or "reassigning" it to the actor that already holds it, is a
// 409 so the admin sees that nothing happened. The target must be in the
// project's eligible-actors set (services/eligible-actors.ts). The agent
// single-active-claim rule is mirrored for an agent target (humans are
// exempt, as on /tasks/pickup and /tasks/:id/start), and when the project
// requires a distinct reviewer the review claim may not be handed to anyone who
// worked on the task nor the work claim to the review holder (the same
// checkDistinctReviewerGate the review-claim routes use).
//
// Response: { task: <standard taskInclude row>, reassigned: { claim,
// priorHolder, newHolder } }.
const adminReassignSchema = z.object({
  claim: z.enum(["work", "review"]),
  target: z.object({
    type: z.enum(["human", "agent"]),
    id: z.string().min(1).max(100),
  }),
  reason: z.string().max(500).optional(),
});

type ReassignHolder = { type: "human" | "agent"; id: string };

type ReassignOutcome =
  | { outcome: "reassigned" }
  | { outcome: "already_claimed"; existing: { id: string; title: string; reviewClaimedByAgentId: string | null } }
  | { outcome: "lost" };

taskRouter.post(
  "/tasks/:id/admin-reassign",
  zValidate("json", adminReassignSchema),
  answerClaimWriteConflict<{ Variables: AppVariables }, "/tasks/:id/admin-reassign", ValidatedJson<typeof adminReassignSchema>>(async (c) => {
    const actor = c.get("actor") as Actor;
    if (actor.type !== "human") {
      return forbidden(c, "Agents cannot admin-reassign claims");
    }

    const task = await prisma.task.findUnique({
      where: { id: c.req.param("id") },
      include: { project: true },
    });
    if (!task) return notFound(c);

    if (!(await isProjectAdmin(actor, task.projectId))) {
      return forbidden(c, "Only project admins can reassign another actor's claim");
    }

    const body = c.req.valid("json");
    const target: ReassignHolder = body.target;
    const isWork = body.claim === "work";

    const priorHolder: ReassignHolder | null = isWork
      ? task.claimedByUserId
        ? { type: "human", id: task.claimedByUserId }
        : task.claimedByAgentId ? { type: "agent", id: task.claimedByAgentId } : null
      : task.reviewClaimedByUserId
        ? { type: "human", id: task.reviewClaimedByUserId }
        : task.reviewClaimedByAgentId ? { type: "agent", id: task.reviewClaimedByAgentId } : null;
    if (!priorHolder) {
      return conflict(c, `This task has no ${body.claim} claim to reassign`);
    }
    if (priorHolder.type === target.type && priorHolder.id === target.id) {
      return conflict(c, `The target already holds this task's ${body.claim} claim`);
    }

    const eligible = await listEligibleActors(task.projectId);
    if (!eligible || !isEligibleTarget(eligible, target)) {
      return c.json(
        { error: "bad_request", message: "Target is not an eligible claim holder for this project (see GET /projects/:id/eligible-actors)" },
        400,
      );
    }

    // Distinct reviewer: the review claim may not go to anyone who worked on
    // the task, and the work claim may not go to the current review holder.
    if (reassignBreaksDistinctReviewer(isWork, task, target)) {
      return conflict(
        c,
        isWork
          ? "This project requires a distinct reviewer: the work claim cannot be reassigned to the task's current reviewer"
          : "This project requires a distinct reviewer: the review claim cannot be reassigned to the task's work claimant or anyone else who worked on it",
      );
    }

    // Handing over the review lock starts a new review, so it gets a new pin,
    // read with the acting admin's own GitHub connection.
    const pin = isWork ? null : await readReviewPin(task, actor);

    const mutation = await mutateGroundingRouteContext(prisma, {
      taskId: task.id, projectId: task.projectId, actor, reason: "admin_reassign",
      revalidate: async (db, lockedTask) => {
        if (!(await hasProjectRole(actor, lockedTask.projectId, "ADMIN", db))) throw new GroundingAccessError("forbidden", 403);
        // The target may have lost its access since the check above. The row a
        // team removal (services/team-member-removal.ts) writes first is locked
        // in share mode before the target is read again: a person's team row,
        // an agent's token. The removal then finds the claim written here, or
        // has committed and makes this transaction fail on that row and run
        // again. A removal from the project alone is serializable like this
        // transaction and reads the claims it writes: only one order commits.
        if (target.type === "human") {
          await db.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${lockedTask.project.teamId} AND "userId" = ${target.id} FOR SHARE`;
        } else {
          await db.$queryRaw`SELECT id FROM agent_tokens WHERE id = ${target.id} FOR SHARE`;
        }
        const eligibleNow = await listEligibleActors(lockedTask.projectId, db);
        if (!eligibleNow || !isEligibleTarget(eligibleNow, target)) throw new GroundingAccessError("bad_state", 409);
        if (reassignBreaksDistinctReviewer(isWork, lockedTask, target)) {
          throw new GroundingAccessError("bad_state", 409);
        }
      },
      mutate: async (db, lockedTask): Promise<{ value: ReassignOutcome; changed: boolean }> => {
        // Single-active-claim rule, agent branches of /tasks/pickup and
        // /tasks/:id/start: an agent holds at most one active claim. Humans
        // are exempt. This task is excluded: it is the claim being moved.
        if (target.type === "agent") {
          const existing = await findActiveAgentClaim(db, target.id, { excludeTaskId: task.id });
          if (existing) return { value: { outcome: "already_claimed", existing }, changed: false };
        }

        // Holder-pinned CAS: if the claim changed hands between the load and
        // this write, the pinned where matches nothing and the new claimant
        // is never clobbered.
        const now = new Date();
        const pinnedHolder: Prisma.TaskWhereInput = isWork
          ? priorHolder.type === "human" ? { claimedByUserId: priorHolder.id } : { claimedByAgentId: priorHolder.id }
          : priorHolder.type === "human" ? { reviewClaimedByUserId: priorHolder.id } : { reviewClaimedByAgentId: priorHolder.id };
        const holderColumns = {
          human: target.type === "human" ? target.id : null,
          agent: target.type === "agent" ? target.id : null,
        };
        const result = await db.task.updateMany({
          where: withNoLiveMergeReservation({ id: task.id, ...pinnedHolder, ...(pin ? { prNumber: task.prNumber } : {}) }),
          data: isWork
            ? { claimedByUserId: holderColumns.human, claimedByAgentId: holderColumns.agent, claimedAt: now, ...recordWorkActors(lockedTask, targetAsGateActor(priorHolder), targetAsGateActor(target)) }
            : { reviewClaimedByUserId: holderColumns.human, reviewClaimedByAgentId: holderColumns.agent, reviewClaimedAt: now, ...pin },
        });
        return result.count === 1
          ? { value: { outcome: "reassigned" }, changed: true }
          : { value: { outcome: "lost" }, changed: false };
      },
    });

    const result = mutation.value;
    if (result.outcome === "already_claimed") {
      const role = result.existing.reviewClaimedByAgentId === target.id ? "reviewer" : "author";
      return c.json(
        {
          error: "already_claimed",
          message:
            "The target agent already holds an active claim on another task. It must finish or abandon that claim before it can be handed this one.",
          activeClaim: { taskId: result.existing.id, title: result.existing.title, role },
        },
        409,
      );
    }
    if (result.outcome === "lost") {
      return conflictOrMergeInProgress(c, task.id, "The claim changed hands, or the task's pull request changed, before the reassignment completed; reload and retry");
    }

    // Audit before the re-fetch so a row that vanished in between still
    // leaves the event for a write that did commit.
    void logAuditEvent({
      action: "task.claim_reassigned",
      actorId: actor.userId,
      projectId: task.projectId,
      taskId: task.id,
      payload: { claim: body.claim, priorHolder, newHolder: target, reason: body.reason ?? null },
    });

    // updateMany cannot use `include`, so re-fetch the reassigned row.
    const updated = await prisma.task.findUnique({ where: { id: task.id }, include: taskInclude });
    if (!updated) return notFound(c);

    return c.json({ task: await withInReviewState(updated, prisma), reassigned: { claim: body.claim, priorHolder, newHolder: target } });
  }),
);

function isEligibleTarget(eligible: EligibleActors, target: ReassignHolder): boolean {
  return target.type === "human"
    ? eligible.humans.some((h) => h.userId === target.id)
    : eligible.agents.some((a) => a.tokenId === target.id);
}

/** 409 text when the review holder asks for the work claim (/claim and /start). */
const REVIEW_HOLDER_WORK_CLAIM_MESSAGE =
  "You hold this task's review claim; under this project's distinct-reviewer rule the reviewer cannot also take the work claim";

/**
 * The task with its review holder standing in as the work claimant. The
 * claim-time distinct-reviewer gate reads the claimant columns, so running it
 * on this view asks "may this actor take the work claim next to the current
 * review holder?" and keeps the gate the single place that knows when the rule
 * applies. The recorded work actors are left out: having worked on the task
 * before does not bar anyone from its work claim. Shared by POST
 * /tasks/:id/claim, the /start work branch and the admin reassign path.
 */
function reviewHolderAsClaimant<T extends GateTask>(task: T): T {
  return {
    ...task,
    workActors: [],
    claimedByUserId: task.reviewClaimedByUserId,
    claimedByAgentId: task.reviewClaimedByAgentId,
  };
}

/**
 * True when `actor` holds the task's review lock and the project's
 * distinct-reviewer rule therefore bars them from the work claim. The one
 * predicate behind the work-claim 409s on /claim and /start and the
 * task_pickup work pool, which skips such a task so an agent is not offered
 * what task_start would refuse. Without a review holder the view has no work
 * actor at all, which bars nobody from the work claim.
 */
function reviewHolderBlockedFromWorkClaim(task: GateTask, actor: Actor, project: GateProject): boolean {
  return checkDistinctReviewerGate(reviewHolderAsClaimant(task), actor, project).reason === "self_review";
}

/**
 * True when handing `claim` to `target` would break the project's distinct
 * reviewer rule: the review claim to anyone who worked on the task, or the
 * work claim to the current review holder. Both directions run the claim-time
 * gate; for the work claim the review holder stands in as the gate's claimant,
 * so the gate stays the single place that knows when the rule applies. A task
 * without any known worker does not hold the reassignment back: the approval
 * gate refuses to end it until someone has worked on it.
 */
function reassignBreaksDistinctReviewer(
  isWork: boolean,
  task: GateTask & { project: GateProject },
  target: ReassignHolder,
): boolean {
  const gateTask: GateTask = isWork ? reviewHolderAsClaimant(task) : task;
  return checkDistinctReviewerGate(gateTask, targetAsGateActor(target), task.project).reason === "self_review";
}

/** A claim holder as the Actor shape the distinct-reviewer gate reads (type and id only). */
function targetAsGateActor(target: ReassignHolder): Actor {
  return target.type === "human"
    ? { type: "human", userId: target.id }
    : { type: "agent", tokenId: target.id, teamId: "", userId: "", scopes: [] };
}

// ── Transition task status ────────────────────────────────────────────────────

taskRouter.post(
  "/tasks/:id/transition",
  zValidate("json", transitionSchema),
  answerClaimWriteConflict<{ Variables: AppVariables }, string, ValidatedJson<typeof transitionSchema>>(async (c) => {
    const actor = c.get("actor") as Actor;

    if (actor.type === "agent" && !actor.scopes.includes("tasks:transition")) {
      return forbidden(c, "Missing scope: tasks:transition");
    }

    const task = await prisma.task.findUnique({
      where: { id: c.req.param("id") },
      include: { workflow: true, project: true },
    });
    if (!task) return notFound(c);

    if (!(await hasProjectAccess(actor, task.projectId))) {
      return forbidden(c, "Access denied to this project");
    }

    // An agent gets the write tier answered here, as on the v2 verbs, ahead of
    // every other decision. A human session gets it with the edge's role below.
    if (actor.type === "agent" && !(await requireProjectWrite(actor, task.projectId))) {
      return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
    }

    const { status, force, forceReason } = c.req.valid("json");
    const previousStatus = task.status;
    // What a forced transition skips. A non-empty list is what marks the move
    // as forced, asks for a reason and sends the force signal.
    const bypassedGates: Array<TransitionRule | GateCode.DistinctReviewer> = [];

    // Force-transitions are admin-only, independent of whether the workflow
    // preconditions would have tripped. Previously the admin check was
    // nested inside `if (failed.length > 0)`, which meant any user with
    // `tasks:transition` could self-approve by adding `force: true` whenever
    // the task had no failing preconditions — bypassing the distinct-reviewer
    // gate below. Lifting the check here makes force a true escape hatch
    // that only project admins can reach.
    if (force && !(await isProjectAdmin(actor, task.projectId))) {
      return forbidden(c, "Only team admins and project admins can force a transition");
    }

    // Resolve the effective workflow following the ADR-0008 §50-56 chain:
    //   1. task.workflowId → that Workflow row
    //   2. project-default Workflow row (isDefault: true)
    //   3. built-in defaultWorkflowDefinition()
    const effectiveDef = await resolveEffectiveDefinition(task, prisma);

    // An agent is held to the decisions of the matching v2 verb (see "Shared
    // decisions of a status change" above). A human session is not: it moves a
    // task without holding or taking a claim.
    const fromInitial = isInitialState(effectiveDef, previousStatus);
    const fromReview = isReviewState(effectiveDef, previousStatus);
    // A work start of an enrolled task, handed over by the Grounding direct
    // route. It is served only as a work start: should the task have moved
    // since that route read it, the generic write below would pass the
    // Grounding protocol by.
    const handOff = handedOffWorkStart(c.req.raw);
    if (handOff && previousStatus !== "backlog" && !(fromInitial && status !== previousStatus && !isTerminalState(effectiveDef, status))) {
      return conflict(c, STATUS_CHANGED_CONFLICT_MESSAGE);
    }
    const held = heldClaims(task, actor);
    // A work start takes the work claim, so it needs the claim scope too.
    const workStartRefusal = async (): Promise<Response | null> =>
      actor.type === "agent" && !actor.scopes.includes("tasks:claim")
        ? forbidden(c, "Missing scope: tasks:claim, tasks:transition")
        : refuseAgentStart(c, task, actor);
    // An agent that moves its own claimed task back to the initial state gives
    // up the work claim: the write below clears it.
    const isReturnByAgent =
      actor.type === "agent" && held.work && !fromInitial && isInitialState(effectiveDef, status);
    if (actor.type === "agent") {
      // Giving up a work claim needs the claim scope, as on /abandon. A caller
      // without the work claim, such as the holder of the review lock, gives
      // none up and is not asked for it.
      if (isReturnByAgent && !actor.scopes.includes("tasks:claim")) {
        return forbidden(c, "Missing scope: tasks:claim");
      }
      if (task.status === "backlog") {
        // Answered before the edge lookup: no workflow has an edge out of `backlog`.
        const refusal = await workStartRefusal();
        if (refusal) return refusal;
      } else if (isWorkState(effectiveDef, previousStatus)) {
        // An approval under a required distinct reviewer is left to the
        // distinct-reviewer gate below, which also records the refusal.
        const isGatedApproval =
          isTerminalState(effectiveDef, status) &&
          resolveGovernanceMode(task.project) === GovernanceMode.REQUIRES_DISTINCT_REVIEWER;
        const refusal =
          finishClaimRefusal(c, held, { workClaimOnly: !fromReview }) ??
          (fromReview && !isGatedApproval ? reviewExitRefusal(c, task, held) : null);
        if (refusal) return refusal;
      }
    }

    const transition = effectiveDef.transitions.find(
      (t) => t.from === task.status && t.to === status,
    );
    if (!transition) {
      return c.json(
        { error: "bad_request", message: `Transition from '${task.status}' to '${status}' is not allowed by workflow` },
        400,
      );
    }

    if (actor.type === "agent" && fromInitial && status !== previousStatus) {
      const refusal = await workStartRefusal();
      if (refusal) return refusal;
      const decision = await decideWorkStart(c, {
        task,
        actor,
        definition: effectiveDef,
        target: status,
        branchName: task.branchName,
        route: "start",
      });
      if (!decision.ok) return decision.response;
      // An edge from the initial state straight into a terminal one ends the
      // task, so there is no work to claim: the write below handles it.
      if (!isTerminalState(effectiveDef, status)) {
        const started = await claimAndStart(c, {
          task,
          actor,
          target: status,
          reason: "task_transition_work_claim",
          via: "task_transition",
          record: handOff?.record && (async (db) => {
            const claimed = await db.task.findUniqueOrThrow({ where: { id: task.id }, include: taskInclude });
            await handOff.record!(db, {
              task: await withInReviewState(claimed, db),
              ...(decision.skipped.length > 0 ? { skippedGates: decision.skipped } : {}),
            });
          }),
        });
        if (!started.ok) return started.response;
        void logAuditEvent({
          action: "task.transitioned",
          projectId: task.projectId,
          taskId: task.id,
          payload: {
            from: previousStatus,
            to: status,
            actorType: actor.type,
            ...(decision.skipped.length > 0 ? { skippedGates: decision.skipped } : {}),
          },
        });
        return c.json({
          task: await withInReviewState(started.task, prisma),
          ...(decision.skipped.length > 0 ? { skippedGates: decision.skipped } : {}),
        });
      }
    }

    // Grounding finish gate: a move out of the work stages, into review or a
    // terminal state. The decision of a review is past it, as on /finish.
    if (
      actor.type === "agent" &&
      !fromReview &&
      (isReviewState(effectiveDef, status) || isTerminalState(effectiveDef, status))
    ) {
      const refusal = await groundingFinishRefusal(c, task, actor);
      if (refusal) return refusal;
    }

    let resolvedRequires = transition.requires;
    const requiredRole = transition.requiredRole;

    // Foreign-deliverable skip (ADR-0010 §5c v1) — parity with
    // evaluateV2TransitionGates: ciGreen/prMerged cannot be evaluated on a
    // repo this project's GitHub token has no standing on. Without this,
    // MCP tasks_transition (which lands here, not on /finish) would re-create
    // the exact cross-repo deadlock this mechanism exists to solve.
    const transitionSkippedGates: Array<{ rule: TransitionRule; reason: string }> = [];
    if (isForeignDeliverable(task, task.project) && resolvedRequires) {
      const githubBacked = resolvedRequires.filter((r) => GITHUB_BACKED_RULES.has(r as never));
      if (githubBacked.length > 0) {
        const effectiveRepo = effectiveDeliverableRepo(task, task.project);
        for (const r of githubBacked) {
          transitionSkippedGates.push({
            rule: r as TransitionRule,
            reason: `Task deliverable is ${effectiveRepo ?? "an external repo"}; this project's GitHub token has no standing there, so '${r}' cannot be evaluated and is treated as satisfied (v1 semantics).`,
          });
        }
        resolvedRequires = resolvedRequires.filter((r) => !GITHUB_BACKED_RULES.has(r as never));
      }
    }

    // A status transition is always a state mutation. Even when the workflow
    // sets no concrete requiredRole (undefined / "any"), the actor must hold
    // the write tier: PROJECT_VIEWER is read-only and must not transition
    // tasks. Agents and every team / project write role still pass.
    if (requiredRole && requiredRole !== "any") {
      if (!(await hasProjectRole(actor, task.projectId, requiredRole as ProjectRole))) {
        return forbidden(c, `Requires role: ${requiredRole}`);
      }
    } else if (!(await requireProjectWrite(actor, task.projectId))) {
      return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
    }

    // Distinct-reviewer gate, for every move into a terminal state. Opt-in per
    // project (default off for backward compatibility). Evaluated BEFORE the precondition rules so that a
    // rejected self-review does not trigger a GitHub round-trip (ciGreen /
    // prMerged checks). force=true is an admin-only escape hatch, already
    // verified at the top of the handler: it passes a refusal of this gate,
    // which then counts as bypassed.
    if (isTerminalState(effectiveDef, status)) {
      const gate = checkReviewApprovalGate(task, actor, task.project);
      if (!gate.allowed && force) {
        bypassedGates.push(GateCode.DistinctReviewer);
      } else if (!gate.allowed) {
        void logAuditEvent({
          action: "task.review_rejected_self_reviewer",
          actorId: actor.type === "human" ? actor.userId : undefined,
          projectId: task.projectId,
          taskId: task.id,
          payload: {
            reason: gate.reason,
            actorType: actor.type,
            agentTokenId: actor.type === "agent" ? actor.tokenId : null,
            endpoint: "transition",
            claimedByUserId: task.claimedByUserId,
            claimedByAgentId: task.claimedByAgentId,
            reviewClaimedByUserId: task.reviewClaimedByUserId,
            reviewClaimedByAgentId: task.reviewClaimedByAgentId,
          },
        });
        return forbidden(
          c,
          fromReview ? distinctReviewerRejectionMessage(gate.reason) : terminalWithoutReviewMessage(),
        );
      }
    }

    // Precondition checks: branch present, PR present, CI green, etc.
    // Unknown rules are reported but do NOT block — keeps workflows
    // forward-compatible across backend versions if an operator mistyped
    // a rule name. Async rules (ciGreen) are evaluated in parallel with
    // sync ones; a network failure inside an async rule counts as "failed
    // closed" with a friendly error message propagated to the client.
    //
    // Resolve a GitHub delegation token once for the rule context. Only
    // looked up when the workflow actually references a rule that needs
    // GitHub (per GITHUB_BACKED_RULES) — avoids a DB round-trip on the
    // fast path for every transition that only has sync rules. The
    // project record (including teamId) is already loaded on `task`, so
    // no extra query is needed to resolve the team.
    let githubToken: string | null = null;
    const needsGithub =
      resolvedRequires?.some((r) =>
        GITHUB_BACKED_RULES.has(r as never),
      ) ?? false;
    if (needsGithub && task.project.githubRepo) {
      const delegate = await findDelegationUser(task.project.teamId, "allowAgentPrCreate", {
        preferUserId: actor.userId,
      });
      githubToken = delegate?.githubAccessToken ?? null;
    }

    const { failed, unknown, errors: ruleErrors } = await evaluateTransitionRules(
      resolvedRequires,
      {
        branchName: task.branchName,
        prUrl: task.prUrl,
        prNumber: task.prNumber,
        projectGithubRepo: task.project.githubRepo,
        githubToken,
      },
    );

    if (failed.length > 0) {
      if (!force) {
        // Admin-ness is inferred from the fact that the actor got past the
        // top-of-handler force check — if they could send force=true they
        // would be admin, so we can advertise the canForce hint without an
        // extra DB round-trip here. Non-admins see canForce: false.
        const isAdmin = await isProjectAdmin(actor, task.projectId);
        return c.json(
          {
            error: "precondition_failed",
            message: `Transition blocked — ${failed
              .map((r) => ruleErrors[r] ? `${RULE_MESSAGES[r]} (${ruleErrors[r]})` : RULE_MESSAGES[r])
              .join(" ")}`,
            failed: failed.map((r) => ({
              rule: r,
              message: RULE_MESSAGES[r],
              ...(ruleErrors[r] ? { error: ruleErrors[r] } : {}),
            })),
            canForce: isAdmin,
          },
          422,
        );
      }
      // force=true + admin already verified at the top of the handler.
      bypassedGates.push(...failed);
    }

    if (unknown.length > 0) {
      logger.warn(
        { component: "workflow", taskId: task.id, fromStatus: task.status, toStatus: status, unknown },
        "task transition references unknown rules",
      );
    }

    if (bypassedGates.length > 0 && !forceReason?.trim()) {
      return c.json(
        {
          error: "bad_request",
          message: `forceReason is required: this forced transition bypasses ${bypassedGates.join(", ")}`,
        },
        400,
      );
    }

    // Claim-clearing rules (applied atomically with the status write):
    //
    // 1. Terminal target: clear BOTH work-claim and review-claim. Mirrors the
    //    task_finish review-approve path so no stale claim occupies a slot on a
    //    finished task.
    //
    // 2. Non-terminal exit from a review state (e.g. review -> in_progress):
    //    clear the review-claim — work-claim is kept so the author can
    //    resume, except on the way back to the initial state, where
    //    `reviewReturnRelease` releases it whoever makes the move. Mirrors
    //    task_finish request_changes which also nulls reviewClaimedBy*/At;
    //    without this a raw /transition kickback leaves a stale review-claim
    //    until cleared elsewhere.
    //
    // 3. An agent that moves its own claimed task back to the initial state
    //    (`isReturnByAgent`, which asked for the claim scope): clear the work-claim,
    //    as task_abandon does. Left there, it makes every later start answer 409.
    //
    // 4. All other non-terminal transitions: leave both claims untouched.
    const returned = reviewReturnRelease(effectiveDef, previousStatus, status, task);
    const isTerminal = isTerminalState(effectiveDef, status);
    // `status !== previousStatus` keeps a (custom-workflow) review->review
    // self-loop in branch 4: it is not actually LEAVING review, so the
    // review-claim must survive. Default workflows have no such self-loop.
    const isLeavingReview =
      !isTerminal &&
      status !== previousStatus &&
      isReviewState(effectiveDef, previousStatus);
    // A move into a terminal state approves the task. Without a review lock it
    // records which pull request and head it approved.
    const approvalPin =
      isTerminal && !isTerminalState(effectiveDef, previousStatus) ? await readApprovalPin(task, actor) : null;
    // Compare-and-swap on the state the checks above validated: the write
    // only lands while the row still has `previousStatus`, the status version
    // and the work claim / review lock it was read with (the distinct-reviewer
    // gate decided from them). A concurrent change between the read and this
    // write, including a status round trip back to `previousStatus`, matches
    // zero rows, so the stale transition answers 409 before any claim change,
    // ack, audit event or signal happens, and the row keeps the newer state.
    const written = await prisma.task.updateMany({
      where: taskStatusCasWhere(task, approvalPin ? { prNumber: task.prNumber } : undefined),
      data: {
        status,
        ...STATUS_VERSION_BUMP,
        updatedAt: new Date(),
        ...(isTerminal
          ? {
              claimedByUserId: null,
              claimedByAgentId: null,
              claimedAt: null,
              reviewClaimedByUserId: null,
              reviewClaimedByAgentId: null,
              reviewClaimedAt: null,
              ...approvalPin,
            }
          : isLeavingReview
            ? {
                reviewClaimedByUserId: null,
                reviewClaimedByAgentId: null,
                reviewClaimedAt: null,
                ...clearReviewPin,
              }
            : {}),
        ...(isReturnByAgent ? clearWork : {}),
        ...returned?.data,
        ...clearPinOnReopen(effectiveDef, previousStatus, status),
        ...(!force && isWorkMove(effectiveDef, previousStatus) ? recordWorkActors(task, actor) : {}),
      },
    });
    if (written.count === 0) return conflictOrMergeInProgress(c, task.id, STATUS_CHANGED_CONFLICT_MESSAGE);
    // updateMany cannot use `include`, so re-fetch the freshly written row.
    const updated = await prisma.task.findUnique({
      where: { id: task.id },
      include: taskInclude,
    });
    if (!updated) return notFound(c);

    // Ack BEFORE emitting outcome signals below — those must survive past
    // the task's terminal state, so we ack the pending work/review asks first.
    // Uses isTerminal (not a hardcoded "done" check) so custom terminal states
    // defined in project workflows are handled correctly.
    if (isTerminal) {
      await acknowledgeSignalsForTask(task.id);
    }
    await emitSelfMergeNoticeIfApplicable({
      taskId: task.id,
      projectId: task.projectId,
      actor,
      project: task.project,
      before: task,
      to: status,
      definition: effectiveDef,
      forced: force,
      via: "task_transition",
    });

    void logAuditEvent({
      action: bypassedGates.length > 0 ? "task.transitioned.forced" : "task.transitioned",
      actorId: actor.type === "human" ? actor.userId : undefined,
      projectId: task.projectId,
      taskId: task.id,
      payload: {
        from: previousStatus,
        to: status,
        actorType: actor.type,
        ...(bypassedGates.length > 0
          ? { forcedRules: bypassedGates, forceReason }
          : {}),
        ...(transitionSkippedGates.length > 0
          ? { skippedGates: transitionSkippedGates }
          : {}),
      },
    });

    if (isReturnByAgent || returned) auditWorkRelease(actor, task, "task_transition");

    // Notify the task's claimant and active reviewer when an admin has
    // bypassed one or more gates, so the override is visible without reading
    // the audit log. The claims come from the row as read before the write,
    // which the compare-and-swap held to: the write clears them on a terminal
    // target. Safe to fire before review-signal emission below because
    // signals are independent.
    const sendsForceSignal = bypassedGates.length > 0 && actor.type === "human";
    if (sendsForceSignal) {
      void emitForceTransitionedSignal({
        taskId: task.id,
        projectId: task.projectId,
        from: previousStatus,
        to: status,
        forcedRules: bypassedGates,
        forceReason,
        claimsBeforeWrite: task,
        forcedByUserId: actor.userId,
      });
    }

    // A move out of review is a review decision: tell the claimant as read
    // before the write, as /review does.
    const decisionSignal = reviewDecisionSignal(effectiveDef, previousStatus, status, sendsForceSignal);
    if (decisionSignal) {
      const reviewerName = actor.type === "agent"
        ? (await prisma.agentToken.findUnique({ where: { id: actor.tokenId }, select: { name: true } }))?.name ?? "Agent"
        : (await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? "Reviewer";
      const emit = decisionSignal === "task_approved" ? emitTaskApprovedSignal : emitChangesRequestedSignal;
      void emit(task.id, task.projectId, task.claimedByUserId, task.claimedByAgentId, reviewerName);
    }

    // Emit review signal when entering review state
    if (isReviewState(effectiveDef, status) && !isReviewState(effectiveDef, previousStatus)) {
      void emitReviewSignal(
        task.id,
        task.projectId,
        task.claimedByUserId,
        task.claimedByAgentId,
      );
    }

    // Emit task_available signal when transitioning to open (e.g., reopened)
    if (status === "open" && previousStatus !== "open") {
      const actorName = actor.type === "agent"
        ? (await prisma.agentToken.findUnique({ where: { id: actor.tokenId }, select: { name: true } }))?.name ?? "Agent"
        : (await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? "Human";
      void emitTaskAvailableSignal(task.id, task.projectId, actor.type, actorName);
    }

    return c.json({
      task: await withInReviewState(updated, prisma),
      ...(transitionSkippedGates.length > 0
        ? { skippedGates: transitionSkippedGates }
        : {}),
    });
  }),
);

// ── Review task (approve / request changes) ──────────────────────────────────

const reviewSchema = z.object({
  action: z.enum(["approve", "request_changes"]),
  comment: z.string().max(5000).optional(),
});

taskRouter.post(
  "/tasks/:id/review",
  zValidate("json", reviewSchema),
  async (c) => {
    const actor = c.get("actor") as Actor;

    if (actor.type === "agent" && !actor.scopes.includes("tasks:transition")) {
      return forbidden(c, "Missing scope: tasks:transition");
    }

    const task = await prisma.task.findUnique({
      where: { id: c.req.param("id") },
      include: {
        project: { select: { teamId: true, githubRepo: true, requireDistinctReviewer: true, soloMode: true, governanceMode: true } },
      },
    });
    if (!task) return notFound(c);

    if (!(await hasProjectAccess(actor, task.projectId))) {
      return forbidden(c, "Access denied to this project");
    }

    // Approving / requesting changes transitions task state: a write.
    // PROJECT_VIEWER is read-only. Agents are scope-gated above.
    if (!(await requireProjectWrite(actor, task.projectId))) {
      return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
    }

    // An agent decides a review only while it holds this task's review lock,
    // in every governance mode: a work claim does not count, and the lock is
    // taken before the call. Asked before the state and the gate. A human
    // needs no lock here.
    if (actor.type === "agent" && !heldClaims(task, actor).review) {
      return forbidden(c, AGENT_REVIEW_LOCK_REFUSAL);
    }

    const effectiveDef = await resolveEffectiveDefinition(task, prisma);
    if (!isReviewState(effectiveDef, task.status)) {
      return c.json({ error: "bad_request", message: "Task must be in review status" }, 400);
    }

    // Reviewer must not have worked on the task (no self-review),
    // and a review lock must already exist (no skipping `/review/claim`).
    // soloMode and !requireDistinctReviewer projects bypass this — see
    // checkReviewApprovalGate in services/review-gate.ts.
    {
      const gate = checkReviewApprovalGate(task, actor, task.project);
      if (!gate.allowed) {
        return forbidden(c, reviewClaimRejectionMessage(gate.reason));
      }
    }

    // Single-reviewer lock: only one reviewer at a time
    const actorId = actor.type === "human" ? actor.userId : actor.tokenId;
    const isCurrentReviewer =
      (actor.type === "human" && task.reviewClaimedByUserId === actor.userId) ||
      (actor.type === "agent" && task.reviewClaimedByAgentId === actor.tokenId);
    const isReviewLocked = task.reviewClaimedByUserId || task.reviewClaimedByAgentId;

    if (isReviewLocked && !isCurrentReviewer) {
      return conflict(c, "Task is already being reviewed by another reviewer");
    }

    const { action, comment: reviewComment } = c.req.valid("json");
    // The workflow's own approve and request-changes targets from this review
    // state (`done` and `in_progress` in the built-in workflow).
    const newStatus = action === "approve"
      ? terminalTargetFrom(effectiveDef, task.status)
      : requestChangesTarget(effectiveDef, task.status) ?? task.status;

    // An approval without a review lock records what it approved.
    const approvalPin = action === "approve" ? await readApprovalPin(task, actor) : null;

    // Complete review: transition status and clear review lock, and store the
    // review comment, in one transaction.
    // Compare-and-swap: the write lands only while the row still has the
    // status, status version, work claim and review lock the gate above
    // validated against. A lost race answers 409 and writes nothing, the
    // comment included (a stale "[Approved]" note must not outlive a review
    // that did not happen). The comment is created after the write so the
    // response, re-read at the end, includes it.
    const returned = reviewReturnRelease(effectiveDef, task.status, newStatus, task);
    const updated = await prisma.$transaction(async (tx) => {
      const written = await casUpdateTaskStatus(
        tx,
        task,
        {
          status: newStatus,
          // A terminal landing drops both claims, as the raw transition and
          // task_finish do. Request-changes clears the review lock and keeps
          // the work claim so the author can resume, except on the way back to
          // the initial state (`reviewReturnRelease`).
          ...(isTerminalState(effectiveDef, newStatus) ? clearAllClaims : clearReview),
          ...returned?.data,
          ...(action === "request_changes" ? clearReviewPin : approvalPin),
          updatedAt: new Date(),
        },
        {},
        approvalPin ? { prNumber: task.prNumber } : undefined,
      );
      if (!written) return null;
      if (reviewComment?.trim()) {
        const prefix = action === "approve" ? "Approved" : "Changes requested";
        await tx.comment.create({
          data: {
            taskId: task.id,
            content: `[${prefix}] ${reviewComment.trim()}`,
            authorUserId: actor.type === "human" ? actor.userId : null,
            authorAgentId: actor.type === "agent" ? actor.tokenId : null,
          },
        });
      }
      return tx.task.findUnique({ where: { id: task.id }, include: taskInclude });
    });
    if (!updated) return conflictOrMergeInProgress(c, task.id, STATUS_CHANGED_CONFLICT_MESSAGE);
    if (returned) auditWorkRelease(actor, task, "task_review");

    // Ack BEFORE emitting `task_approved` below, which is deliberately
    // emitted against a terminal task and must survive.
    if (isTerminalState(effectiveDef, newStatus)) {
      await acknowledgeSignalsForTask(task.id);
    }
    await emitSelfMergeNoticeIfApplicable({
      taskId: task.id,
      projectId: task.projectId,
      actor,
      project: task.project,
      before: task,
      to: newStatus,
      definition: effectiveDef,
      via: "task_review",
    });

    void logAuditEvent({
      action: "task.reviewed",
      actorId: actor.type === "human" ? actor.userId : undefined,
      projectId: task.projectId,
      taskId: task.id,
      payload: { reviewAction: action, from: task.status, to: newStatus, actorType: actor.type, reviewerId: actorId },
    });

    // Emit durable signals to the original assignee
    const reviewerName = actor.type === "agent"
      ? (await prisma.agentToken.findUnique({ where: { id: actor.tokenId }, select: { name: true } }))?.name ?? "Agent"
      : (await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? "Reviewer";

    if (action === "request_changes") {
      void emitChangesRequestedSignal(
        task.id, task.projectId,
        task.claimedByUserId, task.claimedByAgentId,
        reviewerName, reviewComment,
      );
    } else if (action === "approve") {
      void emitTaskApprovedSignal(
        task.id, task.projectId,
        task.claimedByUserId, task.claimedByAgentId,
        reviewerName, reviewComment,
      );
    }

    return c.json({ task: await withInReviewState(updated, prisma) });
  },
);

// ── Claim review (review lock) ──────────────────────────────────────────────

taskRouter.post("/tasks/:id/review/claim", answerClaimWriteConflict(async (c) => {
  const actor = c.get("actor") as Actor;

  if (actor.type === "agent" && !actor.scopes.includes("tasks:transition")) {
    return forbidden(c, "Missing scope: tasks:transition");
  }

  const task = await prisma.task.findUnique({
    where: { id: c.req.param("id") },
    include: {
      project: { select: { teamId: true, githubRepo: true, requireDistinctReviewer: true, soloMode: true, governanceMode: true } },
    },
  });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  // Acquiring the review lock is a write. PROJECT_VIEWER is read-only and
  // must not review. Agents are scope-gated above.
  if (!(await requireProjectWrite(actor, task.projectId))) {
    return forbidden(c, "Requires write access (PROJECT_VIEWER is read-only)");
  }

  if (!isReviewState(await resolveEffectiveDefinition(task, prisma), task.status)) {
    return c.json({ error: "bad_request", message: "Task must be in review status" }, 400);
  }

  // No self-review — bypassed in soloMode and when the project opts out of
  // requireDistinctReviewer (same flag-aware gate as the other endpoints).
  {
    const gate = checkDistinctReviewerGate(task, actor, task.project);
    if (!gate.allowed) {
      return forbidden(c, reviewClaimRejectionMessage(gate.reason));
    }
  }

  // Already locked by someone else
  const isCurrentReviewer =
    (actor.type === "human" && task.reviewClaimedByUserId === actor.userId) ||
    (actor.type === "agent" && task.reviewClaimedByAgentId === actor.tokenId);
  if ((task.reviewClaimedByUserId || task.reviewClaimedByAgentId) && !isCurrentReviewer) {
    return conflict(c, "Task is already being reviewed by another reviewer");
  }

  // Already locked by this actor — idempotent
  if (isCurrentReviewer) {
    return c.json({ task }, 200);
  }

  // Single active claim, as on /start. Asked after the holder's repeat, which
  // takes nothing new; the locked write below asks again and decides.
  const claimedElsewhere = await activeClaimElsewhere(prisma, actor, task.id);
  if (claimedElsewhere) return alreadyClaimedResponse(c, claimedElsewhere);

  // Atomic compare-and-swap: only acquire the lock if it is still free. The
  // null-check above is a fast path; two reviewers can both pass it before
  // either writes (TOCTOU). Guarding on `reviewClaimedBy* IS NULL` makes
  // exactly one writer win; the loser sees count===0 and gets a 409.
  // The review pin is read from GitHub before the transaction and lands in the
  // same write, only while the task still has the PR it was read for.
  const pin = await readReviewPin(task, actor);
  const reviewMutation = await mutateGroundingRouteContext(prisma, {
    taskId: task.id, projectId: task.projectId, actor, reason: "legacy_review_claim",
    revalidate: async (db, lockedTask) => {
      if (!(await requireProjectWrite(actor, lockedTask.projectId, db))) throw new GroundingAccessError("forbidden", 403);
      if (lockedTask.status !== task.status || lockedTask.reviewClaimedByUserId || lockedTask.reviewClaimedByAgentId) throw new GroundingAccessError("bad_state", 409);
      // The distinct-reviewer gate above ran on the pre-lock read. An admin
      // reassign (POST /tasks/:id/admin-reassign) can hand the work claim to
      // this actor between that read and the lock, so re-run the gate against
      // the locked row; otherwise one actor ends up holding both claims.
      if (!checkDistinctReviewerGate(lockedTask, actor, lockedTask.project).allowed) throw new GroundingAccessError("bad_state", 409);
    },
    mutate: async (db, lockedTask): Promise<{ value: ClaimWrite; changed: boolean }> => {
      const claimed = await activeClaimElsewhere(db, actor, lockedTask.id);
      if (claimed) return { value: { count: 0, claimed }, changed: false };
      const value = await db.task.updateMany({
        where: withNoLiveMergeReservation({ id: lockedTask.id, prNumber: task.prNumber, reviewClaimedByUserId: null, reviewClaimedByAgentId: null }),
        data: { reviewClaimedByUserId: actor.type === "human" ? actor.userId : null, reviewClaimedByAgentId: actor.type === "agent" ? actor.tokenId : null, reviewClaimedAt: new Date(), ...pin },
      });
      return { value: { count: value.count, claimed: null }, changed: value.count === 1 };
    },
  });
  const claimResult = reviewMutation.value;
  if (claimResult.claimed) return alreadyClaimedResponse(c, claimResult.claimed);
  if (claimResult.count === 0) {
    return conflictOrMergeInProgress(c, task.id, REVIEW_LOCK_LOST_CONFLICT_MESSAGE);
  }

  // updateMany cannot use `include`, so re-fetch the freshly claimed row.
  const updated = await prisma.task.findUnique({
    where: { id: task.id },
    include: taskInclude,
  });
  if (!updated) return notFound(c);

  void logAuditEvent({
    action: "task.reviewed",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: {
      event: "review_claimed",
      actorType: actor.type,
      reviewerId: actor.type === "human" ? actor.userId : actor.tokenId,
    },
  });

  return c.json({ task: updated });
}));

// ── Release review (review lock) ────────────────────────────────────────────

taskRouter.post("/tasks/:id/review/release", answerClaimWriteConflict(async (c) => {
  const actor = c.get("actor") as Actor;

  const task = await prisma.task.findUnique({ where: { id: c.req.param("id") } });
  if (!task) return notFound(c);

  if (!(await hasProjectAccess(actor, task.projectId))) {
    return forbidden(c, "Access denied to this project");
  }

  const isCurrentReviewer =
    (actor.type === "human" && task.reviewClaimedByUserId === actor.userId) ||
    (actor.type === "agent" && task.reviewClaimedByAgentId === actor.tokenId);

  if (!isCurrentReviewer) {
    return forbidden(c, "Only the current reviewer can release the review lock");
  }

  // Atomic: only clear the lock if this actor still holds it, so a stale
  // release cannot wipe a lock another reviewer acquired in the meantime
  // (the isCurrentReviewer check above is a fast path with a TOCTOU window).
  const releaseMutation = await mutateGroundingRouteContext(prisma, {
    taskId: task.id, projectId: task.projectId, actor, reason: "legacy_review_release",
    revalidate: async (db, lockedTask) => {
      if (!(await hasProjectAccess(actor, lockedTask.projectId, db))) throw new GroundingAccessError("forbidden", 403);
      const held = actor.type === "human" ? lockedTask.reviewClaimedByUserId === actor.userId : lockedTask.reviewClaimedByAgentId === actor.tokenId;
      if (!held) throw new GroundingAccessError("bad_state", 409);
    },
    mutate: async (db, lockedTask) => {
      const value = await db.task.updateMany({
        where: withNoLiveMergeReservation({ ...(actor.type === "human" ? { id: lockedTask.id, reviewClaimedByUserId: actor.userId } : { id: lockedTask.id, reviewClaimedByAgentId: actor.tokenId }) }),
        data: { ...clearReview, ...clearReviewPin },
      });
      return { value, changed: value.count === 1 };
    },
  });
  const releaseResult = releaseMutation.value;
  if (releaseResult.count === 0) {
    return conflictOrMergeInProgress(c, task.id, "Review lock is no longer held by you");
  }

  // updateMany cannot use `include`, so re-fetch the freshly released row.
  const updated = await prisma.task.findUnique({
    where: { id: task.id },
    include: taskInclude,
  });
  if (!updated) return notFound(c);

  void logAuditEvent({
    action: "task.reviewed",
    actorId: actor.type === "human" ? actor.userId : undefined,
    projectId: task.projectId,
    taskId: task.id,
    payload: { event: "review_released", actorType: actor.type },
  });

  return c.json({ task: updated });
}));
