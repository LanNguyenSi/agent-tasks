import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { zValidate } from "../lib/z-validate.js";
import type { AppVariables } from "../types/hono.js";
import type { Actor } from "../types/auth.js";
import { prisma } from "../lib/prisma.js";
import { findDelegationUser } from "../services/github-delegation.js";
import { hasProjectAccess, requireProjectWrite } from "../services/team-access.js";
import { logAuditEvent } from "../services/audit.js";
import { acknowledgeSignalsForTask } from "../services/signal.js";
import { emitSelfMergeNoticeIfApplicable } from "../services/self-merge-notice.js";
import { requireScope } from "../middleware/auth.js";
import {
  checkReviewApprovalGate,
  distinctReviewerRejectionMessage,
  checkSelfMergeGate,
  selfMergeRejectionMessage,
  checkTaskStatusForMerge,
  taskStatusForMergeRejectionMessage,
  checkOwnerRepoMatchesProject,
  NO_EFFECTIVE_REPO_ERROR,
  noEffectiveRepoMessage,
  prRepoMatchesProjectRejectionMessage,
  requireEffectiveRepo,
  effectiveDeliverableRepo,
  isForeignDeliverable,
} from "../services/gates/index.js";
import { recordWorkActors } from "../services/review-gate.js";
import { judgePrLink, prClaimStateRefusal, prLinkReposWhere } from "../services/pr-fields.js";
import { samePullRequest } from "../services/gates/pr-url.js";
import {
  isKnownState,
  isReviewState,
  resolveEffectiveDefinition,
  isTerminalState,
  terminalStates,
} from "../services/default-workflow.js";
import { performPrMerge, type BeforeGithubMerge } from "../services/github-merge.js";
import { writeStatusAfterMerge } from "../services/task-merge-status-write.js";
import { clearAllClaims } from "../services/task-claim-fields.js";
import { CHANGED_BEFORE_MERGE_MESSAGE, GITHUB_FENCE_CONFLICT_MESSAGE, linkedPrOf, reserveTaskForMerge, taskStatusCasWhere } from "../services/task-status-cas.js";
import {
  isMergeReservationLive,
  mergeReservationRetryAfterSeconds,
  releaseMergeReservation,
  type MergeReservation,
} from "../services/task-merge-reservation.js";
import { mergeInProgressBody } from "../middleware/error.js";
import { logger } from "../lib/logger.js";
import { groundingRedirectRefusal, groundingRemoteGuardFor, isGithubRedirect } from "../services/grounding-scope.js";
import { SCOPES } from "../services/scopes.js";
import { withIdempotency } from "../services/idempotency.js";

export const githubRouter = new Hono<{ Variables: AppVariables }>();

// Opt-in idempotency key for side-effect verbs. A retry with the same
// (projectId, verb, key) returns the stored 2xx response instead of
// re-calling GitHub. Same key + different payload → 409. See
// services/idempotency.ts.
const idempotencyKeySchema = z.string().trim().min(1).max(255).optional();

// PR creation is the only GitHub write that retries here. A transient write
// can have committed remotely despite its error response, so every retry first
// reconciles the requested head and only retries when that lookup is empty.
const MAX_PR_CREATE_ATTEMPTS = 2;
const PR_CREATE_RETRY_DELAY_MS = 10;

type GitHubErrorBody = {
  message?: unknown;
  errors?: unknown;
};

type ExistingPullRequest = {
  number: number;
  html_url: string;
};

type ExistingPullRequestLookup =
  | { state: "absent" }
  | { state: "found"; pullRequest: ExistingPullRequest }
  | { state: "unavailable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asGitHubErrorBody(value: unknown): GitHubErrorBody {
  return isRecord(value) ? (value as GitHubErrorBody) : {};
}

function githubErrorEntries(value: unknown): Array<Record<string, unknown>> {
  const { errors } = asGitHubErrorBody(value);
  return Array.isArray(errors) ? errors.filter(isRecord) : [];
}

function githubErrorMessages(value: unknown): string[] {
  const body = asGitHubErrorBody(value);
  return [
    ...(typeof body.message === "string" ? [body.message] : []),
    ...githubErrorEntries(value)
      .map((error) => error.message)
      .filter((message): message is string => typeof message === "string"),
  ];
}

function hasGraphQlErrors(value: unknown): boolean {
  const { errors } = asGitHubErrorBody(value);
  return Array.isArray(errors) && errors.length > 0;
}

function isTransientGraphQlFailure(value: unknown): boolean {
  return githubErrorEntries(value).some(
    (error) =>
      typeof error.type === "string" &&
      ["INTERNAL", "RATE_LIMITED", "SERVICE_UNAVAILABLE"].includes(error.type),
  );
}

function isExistingPullRequestFailure(status: number, value: unknown): boolean {
  return (
    status === 422 &&
    githubErrorMessages(value).some((message) => /pull request already exists/i.test(message))
  );
}

function githubErrorMessage(value: unknown, fallback: string): string {
  return githubErrorMessages(value)[0] ?? (typeof value === "string" && value.length > 0 ? value : fallback);
}

async function parseGitHubResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length === 0) {
    return { message: response.statusText || "Empty GitHub response" };
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function githubHeaders(token: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "agent-tasks-bot",
  };
}

async function findExistingPullRequest(
  owner: string,
  repo: string,
  head: string,
  token: string,
): Promise<ExistingPullRequestLookup> {
  const qualifiedHead = head.includes(":") ? head : `${owner}:${head}`;
  try {
    const response = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/pulls?state=open&head=${encodeURIComponent(qualifiedHead)}`,
      { headers: githubHeaders(token) },
    );
    if (!response.ok) {
      return { state: "unavailable" };
    }
    const pullRequests = (await response.json()) as unknown;
    if (!Array.isArray(pullRequests)) {
      return { state: "unavailable" };
    }
    const pullRequest = pullRequests.find(
      (candidate): candidate is ExistingPullRequest =>
        isRecord(candidate) &&
        typeof candidate.number === "number" &&
        typeof candidate.html_url === "string",
    );
    return pullRequest ? { state: "found", pullRequest } : { state: "absent" };
  } catch {
    return { state: "unavailable" };
  }
}

function retryDelay(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, PR_CREATE_RETRY_DELAY_MS));
}

const createPrSchema = z.object({
  taskId: z.guid(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  head: z.string().min(1),
  base: z.string().min(1).default("main"),
  title: z.string().min(1),
  body: z.string().optional(),
  idempotencyKey: idempotencyKeySchema,
});

/**
 * The status a create is stored under when the pull request exists but the task
 * does not take it as this request's write. The idempotency store keeps 2xx
 * outcomes only, and a repeat of the key must not post again, so this one is
 * stored and answered as a 409.
 */
const CREATED_NOT_RECORDED = 202;

githubRouter.post(
  "/pull-requests",
  requireScope(SCOPES.TasksUpdate),
  requireScope(SCOPES.GithubPrCreate),
  zValidate("json", createPrSchema),
  async (c) => {
    const actor = c.get("actor") as Actor;
    if (actor.type !== "agent") {
      return c.json({ error: "forbidden", message: "Agent token required" }, 403);
    }

    const body = c.req.valid("json");

    // The operation key may arrive as the Idempotency-Key header or as the
    // body idempotencyKey, in the same format. When both are present they
    // must name the same key; otherwise the request is ambiguous and rejected.
    const headerKey = c.req.header("Idempotency-Key");
    const parsedHeaderKey = headerKey === undefined ? undefined : idempotencyKeySchema.safeParse(headerKey);
    if (parsedHeaderKey?.success === false) {
      return c.json({ error: "validation_error", message: "Invalid Idempotency-Key header" }, 400);
    }
    if (parsedHeaderKey?.data !== undefined && body.idempotencyKey !== undefined && parsedHeaderKey.data !== body.idempotencyKey) {
      return c.json({ error: "validation_error", message: "Idempotency-Key header and body idempotencyKey differ" }, 400);
    }
    const idempotencyKey = parsedHeaderKey?.data ?? body.idempotencyKey;

    // 1. Find the task and verify it exists
    const task = await prisma.task.findUnique({
      where: { id: body.taskId },
      include: { workflow: true, project: { select: { id: true, teamId: true, githubRepo: true } } },
    });

    if (!task) {
      return c.json({ error: "not_found", message: "Task not found" }, 404);
    }

    // Project-access gate: agent's team must own the project, OR the
    // token-owner must hold a per-project grant. Closes the cross-team
    // path that delegation alone never blocked: pre-Task-1 a token in
    // team A could trigger PR ops on team B's tasks if any team-B member
    // had consented. Now the agent must have legitimate project access.
    if (!(await hasProjectAccess(actor, task.project.id))) {
      return c.json({ error: "forbidden", message: "Access denied to this project" }, 403);
    }
    if (!(await requireProjectWrite(actor, task.project.id))) {
      return c.json({ error: "forbidden", message: "Requires write access (PROJECT_VIEWER is read-only)" }, 403);
    }

    // Cross-repo guard (ADR-0010 §5b/§5c), checked BEFORE creating the PR on
    // GitHub. Without this, the requested owner/repo was written to
    // task.prUrl/prNumber unchecked — the same hole task_finish/submit_pr
    // close for their own prUrl payloads, just reached from the create side.
    //
    // Fail closed when the task has no usable effective repo (project
    // `githubRepo` and task `deliverableRepo` both unset, or a value that is
    // not `owner/repo`): there is nothing to compare the body-supplied target
    // against, and the delegated token could otherwise open a PR in any
    // repository it reaches. Where Grounding is configured its refusal for
    // the target keeps precedence over this 400. Nothing is read from the
    // delegation store, sent to GitHub or stored for the idempotency key here.
    const groundingGuard = groundingRemoteGuardFor(c);
    const repoRequirement = requireEffectiveRepo(task, task.project);
    if (!repoRequirement.ok) {
      if (groundingGuard) {
        const refused = await groundingGuard({ repo: `${body.owner}/${body.repo}`, kind: "create", taskId: task.id });
        if (refused) return c.json({ error: refused.error, message: refused.message }, refused.status);
      }
      return c.json(
        { error: NO_EFFECTIVE_REPO_ERROR, message: noEffectiveRepoMessage(repoRequirement) },
        400,
      );
    }
    const crossRepo = checkOwnerRepoMatchesProject(body.owner, body.repo, task, task.project);
    if (!crossRepo.ok) {
      return c.json(
        {
          error: "cross_repo_pr_rejected",
          message: prRepoMatchesProjectRejectionMessage(
            crossRepo.prOwner,
            crossRepo.prRepo,
            crossRepo.projectRepo,
          ),
        },
        400,
      );
    }

    // 2. Find a user with GitHub connected + allowAgentPrCreate consent.
    //    Prefer the token owner so the PR attributes to the agent's user.
    const delegationUser = await findDelegationUser(task.project.teamId, "allowAgentPrCreate", {
      preferUserId: actor.userId,
    });

    if (!delegationUser) {
      return c.json(
        { error: "forbidden", message: "No authorized user for GitHub delegation. The user who created this agent token must be a team member with GitHub connected and 'Allow agents to create PRs' enabled in Settings." },
        403,
      );
    }

    // Everything below is the side-effect block: GitHub write + task update
    // + audit log. Wrapped so a caller that retries with the same
    // `idempotencyKey` after a network timeout gets the stored response (also
    // the 409 for a created PR the task did not take from this request) and
    // does NOT create a second PR on GitHub. Gate checks above run on
    // every retry (they're pure + cheap; the caller learns the current
    // answer, not a stale one).
    const outcome = await withIdempotency<unknown>(
      {
        projectId: task.project.id,
        verb: "pull_requests_create",
        idempotencyKey,
        payload: body,
      },
      async () => {
        // Grounding effect-boundary check on exactly the repository the POST
        // below is sent to.
        if (groundingGuard) {
          const refused = await groundingGuard({ repo: `${body.owner}/${body.repo}`, kind: "create", taskId: task.id });
          if (refused) return { status: refused.status, body: { error: refused.error, message: refused.message } as const };
        }
        // The claim and state rule of every write of the PR fields, before
        // GitHub is asked for anything. Inside this block, so a replay of a
        // stored idempotency key is answered although the task has moved on.
        const refused = await prClaimStateRefusal(prisma, task, actor);
        if (refused) return { status: refused.status, body: refused.body };
        // Nor while a merge holds the task: the write below would lose to its
        // reservation. A lapsed reservation does not count.
        if (task.mergeReservedAt && isMergeReservationLive(task)) {
          const retryAfterSeconds = mergeReservationRetryAfterSeconds({ mergeReservedAt: task.mergeReservedAt });
          c.header("Retry-After", String(retryAfterSeconds));
          return { status: 409, body: mergeInProgressBody(retryAfterSeconds) };
        }

        let ghResponse: Response | undefined;
        let ghBody: unknown;
        let existingPullRequest: ExistingPullRequest | undefined;

        for (let attempt = 1; attempt <= MAX_PR_CREATE_ATTEMPTS; attempt += 1) {
          ghResponse = await fetch(
            `https://api.github.com/repos/${body.owner}/${body.repo}/pulls`,
            {
              method: "POST",
              // A redirect (a renamed or transferred repository) is answered
              // below instead of followed.
              redirect: "manual",
              headers: {
                ...githubHeaders(delegationUser.githubAccessToken),
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                title: body.title,
                body: body.body ?? "",
                head: body.head,
                base: body.base,
              }),
            },
          );
          // A redirect answer is not a created PR: re-sending the POST would
          // create one under a repository name the checks above never saw.
          if (isGithubRedirect(ghResponse)) {
            await ghResponse.body?.cancel().catch(() => undefined);
            return { status: groundingRedirectRefusal.status, body: { error: groundingRedirectRefusal.error, message: groundingRedirectRefusal.message } as const };
          }
          ghBody = await parseGitHubResponseBody(ghResponse);

          const isTransientFailure =
            ghResponse.status !== 422 &&
            (ghResponse.status >= 500 || isTransientGraphQlFailure(ghBody));
          if (!isTransientFailure || attempt === MAX_PR_CREATE_ATTEMPTS) {
            break;
          }

          const existing = await findExistingPullRequest(
            body.owner,
            body.repo,
            body.head,
            delegationUser.githubAccessToken,
          );
          if (existing.state === "found") {
            existingPullRequest = existing.pullRequest;
            break;
          }
          // An unsuccessful reconciliation cannot prove that a write did not
          // commit, so returning the original GitHub response is safer than a
          // blind duplicate-prone retry.
          if (existing.state === "unavailable") {
            break;
          }
          await retryDelay();
        }

        if (!ghResponse) {
          throw new Error("GitHub PR creation did not produce a response");
        }

        if (isExistingPullRequestFailure(ghResponse.status, ghBody)) {
          const existing = await findExistingPullRequest(
            body.owner,
            body.repo,
            body.head,
            delegationUser.githubAccessToken,
          );
          if (existing.state === "found") {
            existingPullRequest = existing.pullRequest;
          }
        }

        if (existingPullRequest || !ghResponse.ok || hasGraphQlErrors(ghBody)) {
          const responseStatus = existingPullRequest
            ? 422
            : hasGraphQlErrors(ghBody) && ghResponse.ok
              ? 502
              : ghResponse.status;
          const message = githubErrorMessage(ghBody, ghResponse.statusText);
          return {
            status: responseStatus,
            body: {
              error: "github_error",
              message: existingPullRequest
                ? `GitHub API error: ${message}. Existing pull request: #${existingPullRequest.number} ${existingPullRequest.html_url}`
                : `GitHub API error: ${message}`,
              github: ghBody,
              ...(existingPullRequest
                ? {
                    existingPullRequest: {
                      number: existingPullRequest.number,
                      url: existingPullRequest.html_url,
                    },
                  }
                : {}),
            } as const,
          };
        }

        const pr = ghBody as {
          number: number;
          html_url: string;
          title: string;
        };

        // The link rule, against the repository the task delivers into.
        const link = judgePrLink(
          task,
          { branchName: body.head, prUrl: pr.html_url, prNumber: pr.number },
          { repeated: "derive" },
        );
        // The pull request exists from here on, so whatever happens to the
        // task write, the answer names it.
        let recorded: { prUrl: string } | null = null;
        let held = false;
        let writeFailed = false;
        if (link.ok) {
          const actors = recordWorkActors(task, actor);
          try {
            // The write lands only while the row still has the status, claims
            // and field values that were read before GitHub was called.
            const written = await prisma.task.updateMany({
              where: taskStatusCasWhere(task, {
                branchName: task.branchName,
                prUrl: task.prUrl,
                prNumber: task.prNumber,
                ...prLinkReposWhere(task),
              }),
              data: { ...link.fields, ...actors },
            });
            if (written.count === 1) {
              recorded = link.fields;
            } else {
              // The opened delivery of this very pull request may have filled
              // the fields first: with status, claims and repositories as read,
              // a row that holds exactly this branch and link records it.
              const own = { ...link.fields, ...prLinkReposWhere(task) };
              const kept = actors.workActors
                ? (await prisma.task.updateMany({ where: taskStatusCasWhere(task, own), data: actors })).count
                : await prisma.task.count({ where: taskStatusCasWhere(task, own) });
              if (kept === 1) recorded = link.fields;
              else {
                // The task may name this pull request although another field
                // differs: its branch, or a merge of it recorded meanwhile.
                const row = await prisma.task.findUnique({ where: { id: task.id }, select: { prUrl: true, prNumber: true } });
                held = row?.prNumber === pr.number && !!row.prUrl && samePullRequest(row.prUrl, pr.html_url);
              }
            }
          } catch (err) {
            writeFailed = true;
            logger.error(
              { component: "github-pr-create", taskId: task.id, prNumber: pr.number, errMessage: err instanceof Error ? err.message : String(err) },
              "failed to write a created pull request to its task",
            );
          }
        }

        // Audited either way: the pull request exists on GitHub.
        await logAuditEvent({
          action: "github.pr_created",
          actorId: delegationUser.userId,
          projectId: task.project.id,
          taskId: task.id,
          payload: {
            agentTokenId: actor.tokenId,
            delegatedUserId: delegationUser.userId,
            delegatedUserLogin: delegationUser.login,
            owner: body.owner,
            repo: body.repo,
            prNumber: pr.number,
            prUrl: pr.html_url,
            ...(recorded || held ? {} : { recordedOnTask: false }),
          },
        });

        if (!recorded) {
          // The MCP server keeps 300 characters of this message, so the link
          // and what to do come first.
          const what = `PR #${pr.number} (${pr.html_url}) was created`;
          const message = !link.ok
            ? `${what}, outside the task's repository. The claim holder records it with task_submit_pr, with the task's repository in the link; do not create it again.`
            : writeFailed
              ? `${what}, but writing it to the task failed. Unless the task shows it, the claim holder records it with task_submit_pr; do not create it again.`
              : held
                ? `${what} and the task records it, but the task changed meanwhile; do not create it again.`
                : `${what}, but the task changed and does not record it. The claim holder records it with task_submit_pr; do not create it again.`;
          return {
            status: CREATED_NOT_RECORDED,
            body: {
              error: "conflict",
              message,
              pullRequest: { number: pr.number, url: pr.html_url, title: pr.title },
            },
          };
        }

        // Audit a foreign-deliverable PR link — only when the effective
        // repo actually diverges from project.githubRepo (an active override).
        if (isForeignDeliverable(task, task.project)) {
          const effectiveRepo = effectiveDeliverableRepo(task, task.project);
          await logAuditEvent({
            action: "task.foreign_pr_linked",
            actorId: delegationUser.userId,
            projectId: task.project.id,
            taskId: task.id,
            payload: {
              prUrl: recorded.prUrl,
              deliverableRepo: effectiveRepo,
              projectRepo: task.project.githubRepo,
              actorType: "agent",
              via: "pull_requests_create",
            },
          });
        }

        return {
          status: 201,
          body: {
            pullRequest: {
              number: pr.number,
              url: pr.html_url,
              title: pr.title,
            },
            task: {
              id: task.id,
              branchName: body.head,
              prUrl: recorded.prUrl,
              prNumber: pr.number,
            },
          },
        };
      },
    );

    if (outcome.replayed) {
      c.header("X-Idempotent-Replay", "true");
    }
    return c.json(
      outcome.body,
      (outcome.status === CREATED_NOT_RECORDED ? 409 : outcome.status) as ContentfulStatusCode,
    );
  },
);

// ── Merge PR ─────────────────────────────────────────────────────────────────

const mergePrSchema = z.object({
  taskId: z.guid(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  merge_method: z.enum(["merge", "squash", "rebase"]).default("squash"),
  idempotencyKey: idempotencyKeySchema,
});

githubRouter.post(
  "/pull-requests/:prNumber/merge",
  requireScope(SCOPES.TasksTransition),
  requireScope(SCOPES.GithubPrMerge),
  zValidate("json", mergePrSchema),
  async (c) => {
    const actor = c.get("actor") as Actor;
    if (actor.type !== "agent") {
      return c.json({ error: "forbidden", message: "Agent token required" }, 403);
    }

    const prNumber = parseInt(c.req.param("prNumber"), 10);
    if (isNaN(prNumber)) {
      return c.json({ error: "bad_request", message: "Invalid PR number" }, 400);
    }

    const body = c.req.valid("json");

    // 1. Find the task. Pull governance fields + `githubRepo` from the
    // project so the distinct-reviewer / self-merge gates and performPrMerge
    // can run without extra round-trips. `governanceMode` is the source of
    // truth; `soloMode` / `requireDistinctReviewer` kept for fallback
    // derivation on pre-migration rows.
    const task = await prisma.task.findUnique({
      where: { id: body.taskId },
      include: {
        project: {
          select: {
            id: true,
            teamId: true,
            githubRepo: true,
            governanceMode: true,
            requireDistinctReviewer: true,
            soloMode: true,
          },
        },
      },
    });

    if (!task) {
      return c.json({ error: "not_found", message: "Task not found" }, 404);
    }

    // Project-access gate: same defense as in PR-create. Agent's team must
    // own the project OR the token-owner holds a per-project grant.
    if (!(await hasProjectAccess(actor, task.project.id))) {
      return c.json({ error: "forbidden", message: "Access denied to this project" }, 403);
    }
    if (!(await requireProjectWrite(actor, task.project.id))) {
      return c.json({ error: "forbidden", message: "Requires write access (PROJECT_VIEWER is read-only)" }, 403);
    }

    // Task-status gate. Merging drives the task to `done`, so the same
    // review→done invariants the /transition handler enforces must also
    // apply here. Previously this endpoint wrote the done status
    // directly no matter what the task's current status was — which meant
    // an agent could fast-track an `open` or `in_progress` task straight
    // to done by pointing this endpoint at a valid PR number, bypassing
    // every workflow precondition, every review lock, and every
    // distinct-reviewer check.
    //
    // Legal entry states, judged on the task's effective workflow (task-
    // pinned, else project default, else built-in; for the built-in four-state
    // workflow they are `review` and `done`):
    //   - a review-like state: normal happy path, apply the distinct-reviewer gate
    //   - a terminal state: idempotent re-try against an already-merged PR; the
    //     distinct-reviewer gate was evaluated when the task first
    //     reached `done` and does not need to run again (re-checking
    //     would spuriously reject admin-force-transitioned tasks that
    //     never held a review lock).
    //
    // Admin escape hatch: admins who need to bypass this gate use
    // `POST /tasks/:id/transition` with `force: true` + `forceReason`
    // first, which moves the task to `done`, and THEN call this merge
    // endpoint. The escape hatch lives in exactly one place — the
    // transition handler — instead of being duplicated here where the
    // actor is always an agent and can never satisfy `isProjectAdmin`.
    // Without a held review lock that move is the approval that records the
    // pull request head, read with the admin's own GitHub connection; without
    // one the merge is refused (`reviewed_head_unknown`).
    const definition = await resolveEffectiveDefinition(task, prisma);
    const statusGate = checkTaskStatusForMerge(task, definition);
    if (!statusGate.ok) {
      const isKnownBadStatus = isKnownState(definition, task.status);
      void logAuditEvent({
        action: "task.merge_rejected_bad_status",
        projectId: task.project.id,
        taskId: task.id,
        payload: {
          status: task.status,
          agentTokenId: actor.tokenId,
          owner: body.owner,
          repo: body.repo,
          prNumber,
          ...(isKnownBadStatus ? {} : { unknown: true }),
        },
      });
      return c.json(
        {
          error: "forbidden",
          message: taskStatusForMergeRejectionMessage(statusGate.currentStatus, definition),
        },
        403,
      );
    }

    // Distinct-reviewer gate. Only runs on the review→done path — the
    // `done` idempotent entry skips it on purpose (see above). Shared
    // service from backend/src/services/review-gate.ts keeps this in
    // lockstep with the /transition handler so the rule cannot drift.
    if (isReviewState(definition, task.status)) {
      const gate = checkReviewApprovalGate(task, actor, task.project);
      if (!gate.allowed) {
        void logAuditEvent({
          action: "task.review_rejected_self_reviewer",
          projectId: task.project.id,
          taskId: task.id,
          payload: {
            reason: gate.reason,
            actorType: actor.type,
            agentTokenId: actor.tokenId,
            endpoint: "merge",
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

    // Self-merge gate. Fires on both the review→done and the done→done
    // (idempotent retry) paths: if the project opts into distinct-review and
    // isn't in soloMode, nobody who worked on the task can be the one calling
    // merge. Narrower than the DR gate above — catches the retry case the
    // DR gate deliberately skips. The claims are cleared there, so it decides
    // from the recorded work actors; without any it lets only a recorded merge
    // be replayed.
    const selfMerge = checkSelfMergeGate(task, actor, task.project);
    if (!selfMerge.allowed) {
      void logAuditEvent({
        action: "task.pr_merged.blocked_self_merge",
        projectId: task.project.id,
        taskId: task.id,
        payload: {
          reason: selfMerge.reason,
          via: "github_pr_merge",
          actorType: actor.type,
          agentTokenId: actor.tokenId,
          claimedByAgentId: task.claimedByAgentId,
          claimedByUserId: task.claimedByUserId,
        },
      });
      return c.json(
        { error: "self_merge_blocked", message: selfMergeRejectionMessage(selfMerge.reason) },
        403,
      );
    }

    // The path has to name the task's own pull request, so a task without one
    // is refused too. Where Grounding is configured its refusal keeps
    // precedence, as on the comment route: it is asked for the task's pull
    // request, or for the one in the path when the task has none.
    if (task.prNumber !== prNumber) {
      const groundingGuard = groundingRemoteGuardFor(c);
      if (groundingGuard && task.project.githubRepo) {
        const refused = await groundingGuard({ repo: task.project.githubRepo, prNumber: task.prNumber ?? prNumber, kind: "merge", taskId: task.id });
        if (refused) return c.json({ error: refused.error, message: refused.message }, refused.status);
      }
      return c.json(
        {
          error: "pr_number_mismatch",
          message:
            task.prNumber == null
              ? "This task names no pull request. Nothing was merged. The worker puts one on the task by submitting it (POST /tasks/:id/submit-pr) or by creating it through POST /github/pull-requests."
              : `This task's pull request is #${task.prNumber}, not #${prNumber}. Nothing was merged. Call the merge with the task's own pull request number.`,
        },
        409,
      );
    }

    // Side-effect block: GitHub merge + DB status bump + signal ack +
    // notice emission. Wrapped for idempotency so a retry after a network
    // timeout doesn't double-run `performPrMerge` or double-emit the
    // self-merge notice. Gate checks above (task-status, distinct-reviewer,
    // self-merge) already run on every retry — they're the invariants, not
    // the side effect.
    const outcome = await withIdempotency<unknown>(
      {
        projectId: task.project.id,
        verb: "pull_requests_merge",
        idempotencyKey: body.idempotencyKey,
        // prNumber is a URL param, not a body field. Include it in the
        // hash so reusing the same key after the task's PR number changed
        // doesn't accidentally replay an earlier merge.
        payload: { ...body, prNumber },
      },
      async () => {
        // The merge takes the task's merge reservation right before the
        // GitHub call (bound to the status and claims the gates above decided
        // from, so a review lock released since then refuses the merge) and
        // this block gives it back after a refused merge or a lost post-merge
        // write, but keeps it until the lease lapses after an unknown GitHub
        // outcome or a thrown handler; see services/task-merge-reservation.ts.
        const held: { reservation: MergeReservation | null } = { reservation: null };
        // Set when the GitHub call ended with an unknown outcome or the block
        // threw: GitHub may still merge, so the reservation lapses with its
        // lease instead of being released.
        let keepReservation = false;
        const takeReservation: BeforeGithubMerge = async () => {
          const reserved = await reserveTaskForMerge(prisma, task, actor);
          if (reserved.ok) {
            held.reservation = reserved.reservation;
            return null;
          }
          if (reserved.reason === "merge_in_progress") {
            return { ok: false, error: "merge_in_progress", message: mergeInProgressBody(reserved.retryAfterSeconds).message, status: 409, retryAfterSeconds: reserved.retryAfterSeconds };
          }
          if (reserved.reason === "fenced") {
            return { ok: false, error: "grounding_github_fence_conflict", message: GITHUB_FENCE_CONFLICT_MESSAGE, status: 409 };
          }
          return {
            ok: false,
            error: "conflict",
            message: CHANGED_BEFORE_MERGE_MESSAGE,
            status: 409,
          };
        };
        try {
          // Shared merge helper — derives owner/repo from
          // task.project.githubRepo (cross-repo hardening, ADR-0010 §5b).
          // Body-supplied owner/repo fields are intentionally ignored.
          const finished = isTerminalState(definition, task.status);
          const mergeResult = await performPrMerge(
            { ...task, finished },
            body.merge_method,
            actor,
            groundingRemoteGuardFor(c),
            takeReservation,
          );

          if (!mergeResult.ok) {
            if (mergeResult.outcomeUnknown) keepReservation = true;
            const status =
              mergeResult.error === "no_delegation"
                ? 403
                : (mergeResult.status ?? 502);
            return {
              status,
              body: {
                error: mergeResult.error,
                message: mergeResult.message,
                ...(mergeResult.error === "merge_in_progress" && mergeResult.retryAfterSeconds !== undefined
                  ? { retryAfterSeconds: mergeResult.retryAfterSeconds }
                  : {}),
              },
            };
          }

          // Compare-and-swap on the task as the gates above read it. The PR is
          // merged by now, so a lost race is reported like the task-scoped
          // merge: the system's own PR-merge webhook having moved the task to
          // `done` first completes this write, any other change answers the
          // merged-but-changed 409 and writes nothing.
          // The merge drives the task to the first terminal state of its own
          // workflow; a finished task keeps the one it is in. The gate above
          // admitted only review-like or terminal states, so there is one.
          const mergedStatus = finished ? task.status : (terminalStates(definition)[0] ?? task.status);
          const written = await writeStatusAfterMerge(
            prisma,
            actor,
            { ...task, projectId: task.project.id },
            { status: mergedStatus, ...clearAllClaims, autoMergeSha: mergeResult.sha },
            mergedStatus,
            {},
            { sha: mergeResult.sha, via: "github_pr_merge", linkedPr: linkedPrOf(task) },
            held.reservation,
          );
          if (!written.ok) {
            return { status: 409, body: written.body };
          }
          await acknowledgeSignalsForTask(body.taskId);
          await emitSelfMergeNoticeIfApplicable({
            taskId: body.taskId,
            projectId: task.project.id,
            actor,
            project: task.project,
            before: task,
            to: mergedStatus,
            definition,
            mergeSha: mergeResult.sha,
            via: "github_pr_merge",
          });

          return {
            status: 200,
            body: {
              merged: true,
              sha: mergeResult.sha,
              message: "Pull request successfully merged",
              task: {
                id: task.id,
                status: mergedStatus,
              },
            },
          };
        } catch (err) {
          keepReservation = true;
          throw err;
        } finally {
          if (held.reservation && !keepReservation) {
            await releaseMergeReservation(prisma, task.id, held.reservation).catch((err: unknown) => {
              // The lease lapses on its own; a failed release must not replace the response.
              logger.error(
                { component: "merge-reservation", taskId: task.id, errMessage: err instanceof Error ? err.message : String(err) },
                "failed to release merge reservation; it lapses when its lease ends",
              );
            });
          }
        }
      },
    );

    if (outcome.replayed) {
      c.header("X-Idempotent-Replay", "true");
    }
    const refusedRetryAfter = (outcome.body as { error?: unknown; retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
    if (outcome.status === 409 && (outcome.body as { error?: unknown } | null)?.error === "merge_in_progress" && typeof refusedRetryAfter === "number") {
      c.header("Retry-After", String(refusedRetryAfter));
    }
    return c.json(
      outcome.body,
      outcome.status as 200 | 400 | 403 | 404 | 405 | 409 | 422 | 500 | 502,
    );
  },
);

// ── Comment on PR ────────────────────────────────────────────────────────────

const commentPrSchema = z.object({
  taskId: z.guid(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  body: z.string().min(1),
  idempotencyKey: idempotencyKeySchema,
});

githubRouter.post(
  "/pull-requests/:prNumber/comments",
  requireScope("tasks:comment"),
  zValidate("json", commentPrSchema),
  async (c) => {
    const actor = c.get("actor") as Actor;
    if (actor.type !== "agent") {
      return c.json({ error: "forbidden", message: "Agent token required" }, 403);
    }

    const prNumber = parseInt(c.req.param("prNumber"), 10);
    if (isNaN(prNumber)) {
      return c.json({ error: "bad_request", message: "Invalid PR number" }, 400);
    }

    const body = c.req.valid("json");

    // 1. Find the task
    const task = await prisma.task.findUnique({
      where: { id: body.taskId },
      include: { project: { select: { id: true, teamId: true, githubRepo: true } } },
    });

    if (!task) {
      return c.json({ error: "not_found", message: "Task not found" }, 404);
    }

    // Project-access gate: same defense as in PR-create / merge.
    if (!(await hasProjectAccess(actor, task.project.id))) {
      return c.json({ error: "forbidden", message: "Access denied to this project" }, 403);
    }
    if (!(await requireProjectWrite(actor, task.project.id))) {
      return c.json({ error: "forbidden", message: "Requires write access (PROJECT_VIEWER is read-only)" }, 403);
    }

    // Cross-repo guard (ADR-0010 §5b/§5c), same as PR-create: the comment is
    // posted with the acting user's own delegated token (for an agent token,
    // its creator's) to a body-supplied owner/repo, so it must be the task's
    // effective deliverable repo (`deliverableRepo` when set, else
    // `project.githubRepo`), not just any repo that token can reach. Runs
    // BEFORE the delegation lookup and the GitHub call, and nothing is stored
    // for the idempotency key on this path (only 2xx answers are).
    //
    // The same fail-closed rule as PR-create applies first: a task with no
    // usable effective repo (nothing set, or not `owner/repo`) answers
    // `400 no_effective_repo` instead of accepting any repository.
    const groundingGuard = groundingRemoteGuardFor(c);
    const repoRequirement = requireEffectiveRepo(task, task.project);
    if (!repoRequirement.ok) {
      if (groundingGuard) {
        const refused = await groundingGuard({ repo: `${body.owner}/${body.repo}`, prNumber, kind: "comment", taskId: task.id });
        if (refused) return c.json({ error: refused.error, message: refused.message }, refused.status);
      }
      return c.json(
        { error: NO_EFFECTIVE_REPO_ERROR, message: noEffectiveRepoMessage(repoRequirement) },
        400,
      );
    }
    const crossRepo = checkOwnerRepoMatchesProject(body.owner, body.repo, task, task.project);
    if (!crossRepo.ok) {
      // Where Grounding is configured its refusal for the repository and PR
      // the comment names keeps precedence: a comment aimed at a protected or
      // enforced foreign repository is answered by the effect boundary, as it
      // was before this gate, and any other foreign repository is refused here.
      if (groundingGuard) {
        const refused = await groundingGuard({ repo: `${body.owner}/${body.repo}`, prNumber, kind: "comment", taskId: task.id });
        if (refused) return c.json({ error: refused.error, message: refused.message }, refused.status);
      }
      return c.json(
        {
          error: "cross_repo_pr_rejected",
          message: prRepoMatchesProjectRejectionMessage(
            crossRepo.prOwner,
            crossRepo.prRepo,
            crossRepo.projectRepo,
          ),
        },
        400,
      );
    }

    // 2. Look up the token owner's own GitHub connection and comment consent.
    //    No other member's connection is used.
    const delegationUser = await findDelegationUser(task.project.teamId, "allowAgentPrComment", {
      preferUserId: actor.userId,
    });

    if (!delegationUser) {
      return c.json(
        { error: "forbidden", message: "No authorized user for GitHub delegation. The user who created this agent token must be a team member with GitHub connected and 'Allow agents to comment on PRs' enabled in Settings." },
        403,
      );
    }

    // Side-effect block: POST to GitHub issues API + audit log. Wrapped
    // for idempotency so a retry after timeout doesn't post the comment
    // twice. GitHub itself does NOT de-dupe comments — two successful
    // creates produce two visible comments on the PR — so without this the
    // retry-after-timeout path genuinely duplicates user-facing content.
    const outcome = await withIdempotency<unknown>(
      {
        projectId: task.project.id,
        verb: "pull_requests_comment",
        idempotencyKey: body.idempotencyKey,
        payload: { ...body, prNumber },
      },
      async () => {
        // Grounding effect-boundary check on exactly the repository and PR
        // number the comment is posted to. Comments take no repository fence.
        if (groundingGuard) {
          const refused = await groundingGuard({ repo: `${body.owner}/${body.repo}`, prNumber, kind: "comment", taskId: task.id });
          if (refused) return { status: refused.status, body: { error: refused.error, message: refused.message } as const };
        }
        const ghResponse = await fetch(
          `https://api.github.com/repos/${body.owner}/${body.repo}/issues/${prNumber}/comments`,
          {
            method: "POST",
            // With Grounding configured a redirect (a renamed or transferred
            // repository) is answered below instead of followed.
            ...(groundingGuard ? { redirect: "manual" as const } : {}),
            headers: {
              Authorization: `Bearer ${delegationUser.githubAccessToken}`,
              Accept: "application/vnd.github+json",
              "User-Agent": "agent-tasks-bot",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ body: body.body }),
          },
        );

        // A redirect answer is not a posted comment: re-sending the POST would
        // reach a repository the check above never saw, so it is refused.
        if (groundingGuard && isGithubRedirect(ghResponse)) {
          await ghResponse.body?.cancel().catch(() => undefined);
          return { status: groundingRedirectRefusal.status, body: { error: groundingRedirectRefusal.error, message: groundingRedirectRefusal.message } as const };
        }

        if (!ghResponse.ok) {
          const ghError = (await ghResponse
            .json()
            .catch(() => ({ message: "Unknown GitHub error" }))) as {
            message?: string;
          };
          return {
            status: ghResponse.status,
            body: {
              error: "github_error",
              message: `GitHub API error: ${ghError.message ?? ghResponse.statusText}`,
            } as const,
          };
        }

        const comment = (await ghResponse.json()) as {
          id: number;
          html_url: string;
          body: string;
        };

        await logAuditEvent({
          action: "github.pr_commented",
          actorId: delegationUser.userId,
          projectId: task.project.id,
          taskId: task.id,
          payload: {
            agentTokenId: actor.tokenId,
            delegatedUserId: delegationUser.userId,
            delegatedUserLogin: delegationUser.login,
            owner: body.owner,
            repo: body.repo,
            prNumber,
            commentId: comment.id,
            commentUrl: comment.html_url,
          },
        });

        return {
          status: 201,
          body: {
            comment: {
              id: comment.id,
              url: comment.html_url,
              body: comment.body,
            },
          },
        };
      },
    );

    if (outcome.replayed) {
      c.header("X-Idempotent-Replay", "true");
    }
    return c.json(
      outcome.body,
      outcome.status as 201 | 400 | 403 | 404 | 409 | 422 | 500,
    );
  },
);
