---
type: invariant
title: "Governance, grouped merges and webhook observations"
description: "Governance gates apply before grouped GitHub merges; configured webhooks preserve protected completion as a pending observation."
tags: [governance, merge, self-merge, distinct-reviewer, webhook]
timestamp: 2027-01-02T13:57:03Z
sources:
  - backend/src/lib/governance-mode.ts
  - backend/src/services/review-gate.ts
  - backend/src/services/github-webhook.ts
  - backend/src/services/github-webhook-trust.ts
  - backend/src/services/workflow-status-filter.ts
  - backend/src/routes/tasks.ts
  - backend/src/routes/github.ts
  - backend/src/app.ts
  - backend/src/routes/grounding-task-completion.ts
  - backend/src/routes/grounding-github.ts
  - backend/src/routes/grounding-github-webhooks.ts
  - backend/src/services/grounding-completion.ts
  - backend/src/services/grounding-finalization.ts
  - backend/src/services/grounding-github-merge.ts
  - backend/src/services/grounding-scope.ts
  - backend/src/services/github-merge.ts
  - backend/src/services/grounding-github-fence.ts
  - backend/src/services/grounding-github-webhook.ts
  - backend/src/services/grounding-github-observation-context.ts
  - backend/src/services/grounding-merge-provider.ts
  - backend/src/services/grounding-context.ts
  - backend/src/services/grounding-operations.ts
  - backend/src/services/grounding-route-effects.ts
  - backend/prisma/grounding-github-fence.sql
  - backend/src/routes/webhooks.ts
  - backend/src/services/webhook-signature-gate.ts
  - backend/src/services/idempotency-sweep.ts
  - backend/src/server.ts
  - backend/src/config/index.ts
---

`resolveGovernanceMode(project)` prefers the explicit `governanceMode` column.
When it is null, the legacy flags resolve in this order: `soloMode=true` selects
`AUTONOMOUS`, otherwise `requireDistinctReviewer=true` selects
`REQUIRES_DISTINCT_REVIEWER`, otherwise the mode is `AWAITS_CONFIRMATION`.
`governanceFlags(mode)` derives convenience flags from that result.

`checkSelfMergeGate` and the distinct-reviewer approval gates prevent everyone
who worked on a task from merging or approving it in
`REQUIRES_DISTINCT_REVIEWER`: the live work claimant and every entry of
`Task.workActors` (see [claim model](claim-model.md)). Every unforced move into a
terminal state is an approval, so this mode needs a review state in the workflow.
With no known worker the review claim and the approval are refused (reason
`no_work_actor`), and a merge is refused unless the task has an `autoMergeSha`.
The `issues.closed` webhook below ends a task without these gates. `AWAITS_CONFIRMATION` allows self-approval and
self-merge and sends `self_merge_notice` (see
[signals](signals-and-notification-delivery.md)); `AUTONOMOUS` allows self-merge. These gates are separate
from grounding evidence: an assessment or grounding-only override cannot grant
missing project access, merge scope, delegation consent or workflow authority.

The legacy merge is bound to the review pin of the task (see [claim
model](claim-model.md)). `performPrMerge` refuses with `409 reviewed_pr_changed`
when the task's PR number is not the pinned one (or exists where the pin has
none), refuses with `409 reviewed_head_unknown` when the pin has a number and no
head (not for a finished task with a recorded `autoMergeSha`, whose pull request
is merged: a write that stores a new pin drops `autoMergeSha` unless it records a
merge itself, `readReviewPin`), and sends the pinned head as `sha`; GitHub's `409` to that is
answered as `409 reviewed_head_changed`, a definite refusal that gives the merge
reservation back. GitHub compares `sha` only while the pull request is open: a
merged one answers every merge call with 200 and the merge commit, so a repeat
succeeds whatever head was reviewed, and reopening a finished task clears
`autoMergeSha` together with the pin (`clearPinOnReopen`). A task without a pin
merges unbound. An `autoMerge` without a review lock approves and merges in one
step and stores the pin of what it merged, with the PR number and no head when
the head cannot be read afterwards. The GitHub-keyed route refuses a path number
other than the task's, and a task without a PR number, with `409
pr_number_mismatch` before its idempotency block; where Grounding is configured
the target check answers first. The governance gates above run before all of
this, and a finished task repeats its recorded merge only for the pinned number.

## Configured merge operations

The merge of an enrolled task is bound to the pin of its review lock by one
check, `assertReviewedHead` in `grounding-completion.ts`. `decide` asks it for
every remote merge, so the single and the grouped service, the reservation and
the dispatch, and every group member by its own pin pass it, before the
completion gates and the receipt are judged and after the 403 for a foreign
deliverable (`refuseForeignMerge`); the head a reservation stores and the head a dispatch sends are
checked once more, because they are separate reads. The refusals are those of
the legacy merge (`reviewed_pr_changed`, `reviewed_head_changed`,
`reviewed_head_unknown`, all 409). Not bound: `work_finish`,
`self_approve_finish`, a task without a pin, and a pull request GitHub already
merged at the head read now (`mergedOnGithub`, for the head comparison only).
`recoverMerge` does not ask it. A dispatch refused by it cancels the
reservation (`refuseDispatch`), since a reserved task cannot release its review
lock, which is the way out: release the lock and take it again.
A reservation that was never sent and whose pull request was merged by hand is
cancelled as `merged_outside` (`cancelMergedOutside`), by the next merge or
finish request of the same actor or by a dispatch refused for good; see
[the contract](../grounding-receipt-contract.md).

The configured GitHub merge service uses one durable group for the requested
PR. It acquires a fence for the canonical, case-insensitive repository before
discovering protected tasks linked to that PR, including tasks in other
projects and tasks with an explicit deliverable repository. The effective
repository is `task.deliverableRepo ?? project.githubRepo`. Repository spelling
is canonicalized for coordination; signed task context and receipt bytes retain
their exact identity. A recognizable but inconsistent PR binding blocks the
operation instead of disappearing from the participant set. Existing policy
also rejects foreign-deliverable merges.

Every protected peer must pass its own standalone task-merge decision before
remote dispatch: project write access, agent `github:pr_merge` scope, an
eligible `allowAgentPrMerge` delegate, a review state with one terminal workflow
edge, required roles, review governance, and its cohort's evidence decision.
Merge head and CI reads use merge delegation consent. No general work or review
claim is added where the standalone route permits a non-claimant merger.
Required CI must refer to the same fresh source head as every other
participant and, for a `CODE_HEAD` receipt, as the receipt. A `CODE_HEAD`
receipt's signed head must equal the source head reserved for the merge. A
`TASK_SPEC` receipt attests the task specification and signs no head, so only
that comparison is skipped, and only when both the binding and the signed
context are `TASK_SPEC` (`assertAttemptMergeHead` in `grounding-completion.ts`);
the reserved head is still re-read at dispatch and sent to GitHub as the
expected `sha`. The stored PR URL must name the effective repository
(case-insensitively; the grounded create route stores it lowercased; a
repository name with surrounding whitespace never matches) and the exact PR
number. OFF, legacy enrollment and grounding-only overrides do not
skip CI or ordinary merge gates.

The seed retains its requested task/finish/GitHub route semantics. Other
participants are guards: successful recovery consumes their reserved evidence
and records the decision, but preserves their status, claims and signals. A
consumed external guard receipt requires a fresh attempt before that peer can
complete later. One PR merge does not silently finish every linked task.

The group revalidates all participants before a durable dispatch claim. Only
the winner can send the remote merge with the expected source SHA. The
repository fence remains active across network I/O and local recovery; context,
membership and binding changes that could alter the decision are excluded by
the database backstop. A timeout, missing proof or an open PR after dispatch
keeps the operation pending. Expiry never unlocks the fence. A group that is
still RESERVED when its pull request was merged by hand is cancelled as a
whole, with its fence, by that same check.

Retry with the original actor, idempotency key and canonical request. A changed
actor or request conflicts. Recovery rechecks current authority and delegation,
then requires exact repository, PR number, merged state, original source head
and a separate merge commit. It applies the stored decisions atomically without
another merge request. The local snapshot and receipt projection must still
match; a dispatched decision does not require fresh CI, receipt TTL or trust
verification. Completed replay returns the stored response without repeating
receipt consumption or route effects.

A fresh standalone merge must start in a review state (a review-like state of the task's own workflow; `isInReviewState`, `resolveTaskMergeTarget`). A terminal task can only
replay or recover its existing operation; a bare `autoMergeSha` cannot create
one. Only a wholly RESERVED, provably undispatched group can be cancelled, with
the original actor's current authority and a nonblank reason. Cancellation and
dispatch serialize, and a new operation needs a new key and evidence decision.
For a pull request merged by hand the service cancels by itself.

Configured fresh remote merges on an unprovisioned task require explicit
server enrollment when the task's own project is selected by `creationPolicy`
at startup: task merge, GitHub merge and finish with `autoMerge` then return
`409 grounding_enrollment_required` (`grounding-task-completion.ts:118`,
`routes/grounding-github.ts:143`). The routers make only that exact decision,
after admission, task lookup, the caller's access, durable keyed history and
enrollment mode; outside the scope the untouched request reaches the legacy
handler, including without an operation key
(`grounding-task-completion.ts:122`, `routes/grounding-github.ts:142`). The
legacy governance gates above are unchanged and run first. The legacy merge
path is unchanged except for a target check at its effect boundary: with
configuration enabled, `performPrMerge` checks the exact repository and PR
number it merges right before the GitHub call (`services/github-merge.ts:174`;
the merge reservation of `workflow-gates.md` is taken right after that check),
which covers the GitHub merge route (project repository and the task's PR
number; when the path names another number or the task has none, the route asks
the same check itself, for the task's number or else the path number, before it
refuses),
task merge, and the review, self-approve and work finishes (the work finish
merges the number of the body PR URL when one is given). The legacy PR creator
and commenter check the repository (and PR) they post to
(`routes/github.ts:322`, `routes/github.ts:1055`). The check
(`grounding-scope.ts:103`) refuses with `409 grounding_enrollment_required` a
repository string that is not exactly canonical (surrounding whitespace, dot
segment, percent-encoded name, owner containing `/`), an enforced repository,
a PR that belongs to a protected, `EXTERNAL_V1`, bound or held task, including
such a task whose own repository string is not canonical and that shares the
number, and a merge or create whose requesting task is itself such a task,
whatever PR number it sends. It refuses a merge or create with
`409 grounding_finalization_pending` when another operation owns the fence of
the target repository or of any repository the legacy task write's fence
trigger checks for the requesting task (its effective repository, stored PR
URL repository and own active PR-create intents' repositories); comments write
no task and take no fence, and a create sends no PR number. A comment is
refused on an enforced repository and on a peer's PR whoever sends it, the PR the requesting task stores
included, since an agent can set a task's PR number and repository. As defense
in depth, enforced repositories must still not run comment-triggered merge or
deploy automation; direct GitHub access outside agent-tasks (tokens, the
GitHub UI, other apps) is not governed by the check. Grouped merge discovery and the boundary read the same peer-class
ids from the enrollment and hold tables (`grounding-scope.ts:71`,
`grounding-github-merge.ts:40`), and the boundary reads everything in one
statement. With configuration enabled the three legacy writes go out with
`redirect: "manual"` (`backend/src/services/github-merge.ts:206`, `backend/src/routes/github.ts:350`,
`backend/src/routes/github.ts:1065`), and a GitHub redirect (a renamed or transferred
repository) is answered with `409 github_redirect_refused` instead of being
followed (`services/github-merge.ts:239`, `routes/github.ts:365`,
`routes/github.ts:1078`). The configured GitHub create and merge
routes check the caller's project access with the legacy rule right after the
task lookup, before any Grounding read or lock (`routes/grounding-github.ts:82`,
`routes/grounding-github.ts:131`), so a caller without access gets the legacy
handler's own 403. Outside the enforced scope they read only the task id and a
well-formed key for the history lookup, then hand the request to the legacy
handler unmodified; the principal differences from the unconfigured app are
the boundary and in-scope refusals, the refusal of renamed or transferred
repository merges and comments, the agent-scope admission check that runs first, a transient `503
grounding_verification_unavailable` from the Serializable routing read, and
the GitHub merge route's `503` retry message. Enabling configuration still
writes grounding history (webhook deliveries, for example), so it is one-way,
and rollback keeps an enabled configuration with empty trust and an empty
`creationPolicy`. Startup itself refuses when a project outside the enforced
scope shares a GitHub repository with an enforced one, when an enforced
project's repository is not canonical, and, while the scope owns a repository,
when any project's repository is not canonical, so the enforced/legacy
boundary is never ambiguous per request; a project created or re-pointed after
startup is not re-checked. Compatibility tasks may be explicitly enrolled as
OFF or LEGACY_LOCAL; external evidence is not mandatory for every task. The
boundary read is point-in-time, one database round trip before the GitHub
call, and two residual races within that window are accepted: a change after
the read that makes some task a protected/`EXTERNAL_V1`/held peer of the
targeted PR (an admin rebinding a repository or PR, a migration hold, an
enrollment) is not seen, and a grouped operation that acquires one of the
checked fences after the read lets the legacy GitHub effect happen while the
legacy task write fails on the fence (a merge lands with the task still in
review; a create leaves an unlinked PR). Existing durable operations keep
their recovery path. Production enrollment and rollout remain separate
prerequisites; active legacy workers must be excluded before enabling the
configured lane.

## Configured webhook observations

A signed GitHub delivery records an external fact, not a user-authorized
completion. For provisioned tasks, including OFF, issue-close and merged-PR
events remain pending with a durable observation, visible task comment and
mandatory system-observation audit. They do not write success or review,
release claims, acknowledge signals or consume a receipt. A valid stored receipt
alone does not authorize the webhook to complete a task. The pending fact can
be resolved through an authorized completion operation.

Branch/title PR matching is observation-only for every configured task.
Exact unprovisioned PR bindings retain the legacy governance target below;
unprovisioned issue-title matches retain the existing issue-close behavior.
Invalid or partial enrollment cannot select that compatibility behavior.

PR-open may fill missing PR fields when existing PR number and URL identity
agree. It fills a missing branch from a head in the delivery's repository and
preserves an existing one. The configured service takes this own-repository rule
and the counted-reviewer rule from `backend/src/services/github-webhook-trust.ts`,
as the legacy handlers do: a head in another repository or without one binds no
task by branch name, and a `changes_requested` review that is not counted is
observed with `reason: reviewer_not_counted` and changes nothing (a held task or
an invalid enrollment stays pending under its own reason). A counted one moves
only an exactly bound task out of a review state, clearing the review claim and
keeping the work claim (released when the target is the initial state). An actual
binding change invalidates assessment context in the same transaction and
conflicts with an active reservation. An identical binding leaves the current
attempt intact. Review changes requested and an observed changed source head on
reopen likewise invalidate affected context; reopening does not invent a task
status. An observed write that does set a status bumps `Task.statusVersion` like
every other status writer, so a generic status write that read the task before
it loses its compare-and-swap.

Delivery identity, payload fingerprint, observations, task effects and required
audits commit together. An exact duplicate returns the saved result. Reusing a
delivery ID for another event or payload conflicts. A database or audit failure
rolls back the delivery claim and all effects so that redelivery can retry.

## Historical unconfigured behavior

The original webhook and task routes remain the compatibility behavior of an
unconfigured application. `pickMergeTargetStatus` reads the review-like and terminal
states from the task's effective workflow definition (the names below are the
built-in workflow's) and leaves a terminal state and `backlog` alone; otherwise
a merged PR moves an AUTONOMOUS task to the first terminal state (`done`), or a
task in either confirmation mode to the first review-like state with a direct
edge from its current state (`reachableReviewState`, the pick a work-claim
`task_finish` makes; with no such edge the workflow's first review-like state,
`review` in the built-in workflow) unless it is already in a review-like state.
Legacy webhook
lookups exclude tasks in a terminal state of their own workflow and `backlog`
tasks. Each legacy webhook status write is a
compare-and-swap on the status and status version it read, on a return to the initial state also on the work claim; a write that lost
reads the row again and decides again, so a task another writer already moved
on is not written over (`workflow-gates.md`). A write into a terminal state
also clears the work claim and the review claim (`clearAllClaims`), like the
finish, approve and merge paths do (`claim-model.md`). The configured
webhook service (above) keeps its own observation rules and is not part of
that change.

**Legacy webhook ingest** (`backend/src/routes/webhooks.ts`,
`backend/src/services/github-webhook.ts`): `app.ts` mounts `/api/webhooks`
with the grounding webhook router when grounding is configured and with the
legacy `webhookRouter` otherwise, in both cases without `authMiddleware`.
Both routers take the accept-or-refuse decision of the signature check from one
function (`backend/src/services/webhook-signature-gate.ts`), so the signature rule in
the next sentences holds for either; the JSON check and the delivery claim after
it are the legacy router's. `POST /api/webhooks/github` checks `X-Hub-Signature-256` against an
HMAC-SHA256 of the raw body keyed with `GITHUB_WEBHOOK_SECRET` (constant-time
compare) and answers `401` on a mismatch. With no secret set it answers `401`
in every `NODE_ENV`, unless `ALLOW_UNSIGNED_WEBHOOKS` is exactly `true` and
`NODE_ENV` is not `production`: then it accepts the unsigned payload with a
logged warning (the opt-in is read per request and ignored in production, where
a log line says so); a body that is not JSON answers `400`. After the
signature check the route claims the `X-GitHub-Delivery` id as a
`webhook_deliveries` row (`claimWebhookDelivery`): a known id answers `200`
with `duplicate: true` and is not dispatched again, and a request without the
header is dispatched without deduplication. The claim is never released, so
delivery is at-most-once: a handler that throws is logged and a redelivery
does not run it again. The route answers `200` with `{ received: true, event }`
before the handler runs; the handlers run detached after the response. Per
event: `ping` does nothing; `push` sets `githubSyncAt` on every project
linked to the repository; `issues` `opened` creates a task titled
`[GH #<n>] <issue title>` in each linked project, in the initial state of that
project's default workflow (`createInitialStatus` with no `workflowId`: the
built-in `open` when the project has no default row or its stored definition
cannot be read) and sends `task_available` to the team's claim-eligible agents
(`emitTaskAvailableSignal`, best effort per project), and `closed` moves the
matching `[GH #<n>]` tasks outside the terminal states of their own workflow
and `backlog` to that workflow's first terminal state (`done` in the built-in
workflow);
`pull_request` `opened` fills a missing `prNumber`, `prUrl` or `branchName`
on the matching tasks (a number or URL only when the pair belongs to one pull
request, and only while the fields are still as read; a filled field writes a
`task.pr_submitted` audit row with `source: github_webhook`) and never creates a task, a merged `closed` applies the
merge target above, and an unmerged `closed` adds a timeline entry only. A
merged `closed` that moves nothing because the repository is bound to no
project (the `githubRepo` comparison ignores letter case through
`githubRepoEqualsInsensitive` in `backend/src/lib/github-repo-match.ts`, which
LIKE-escapes `\`, `%` and `_` before `mode: "insensitive"`, and is otherwise
exact: no wildcards, no trimming, no clone URL; the `push` sync lookup keeps its
exact match) or because no open
task of a bound project carries the PR (`reportUnmatchedMerge`) logs a
`github-webhook` warn with `repo`, `prNumber` and `reason` (`no_project` or
`no_task`) and writes a `task.reviewed` audit row with `event:
pr_merged_unmatched` (no `projectId` for `no_project`, the project's id for
`no_task`, one row per bound project, written only when no bound project
matched: an open task of any one project, or the echo below in any one project,
silences all of them, as in the grounding webhook service); a task already in a
terminal state or `backlog` that carries the PR by exact `prUrl`, or by
`prNumber` with no `deliverableRepo` or one equal to the delivery's repo
case-insensitively (`hasUnopenedTaskForPr`; a reused branch name or a `[PR #N]` title does not
count) is the echo of an earlier merge and writes neither, and an unmerged
`closed` or an `opened` never writes this row. The configured grounding webhook service writes the same
warn (component `grounding-github-webhook`, with the `deliveryId`) and audit
row (with `actorType: system_observation`) inside the delivery's transaction
when a `pr_merged` delivery matches no project or no task of the projects
bound to the repository; a replayed delivery returns its stored result and adds
none. A dispatch error in the route is logged with the delivery id, the event
and the repo;
`pull_request_review` records `approved`, `commented` and `dismissed` as
timeline entries and moves a task in `review` back to `in_progress`, clearing
the review claim and keeping the work claim (released when the target is the
initial state), on a `changes_requested` review
from a counted reviewer (`isTrustedReviewer`: `author_association` `OWNER`,
`MEMBER` or `COLLABORATOR`, or a member of the project's team with that GitHub
user id connected); any other `changes_requested` review is a timeline entry
and an audit row (`changes_requested_not_counted`) only. Other events are ignored. `findTasksByPr` matches a PR
to tasks by `prNumber` (only tasks whose `deliverableRepo` is unset or equal to the
delivery's repo case-insensitively, `taskPrRepoScope`, the same rule as the echo lookup above),
then `prUrl` (not repo-scoped: a full PR URL is repo-specific), then a `branchName` equal to the PR
head branch (handed in by the handlers only for a head in the delivery's own repository,
`ownRepoHeadBranch`), then a title containing `[PR #<n>]` (both repo-scoped with `taskPrRepoScope`, because
a branch name or title can be reused across repos; a title that starts with `[GH #`, as the issue
handler builds it, is never matched by this pattern), deduplicated in that
order. The legacy handler never looks across projects: a task whose `deliverableRepo` differs
from its project's repo is moved by neither repo's deliveries here (the project's repo is
matched by `deliverableRepo: null` or an equal value only) and is closed through the API; only
the grounding webhook path (mounted when grounding is configured, `backend/src/app.ts`) reaches such a task. Both lookups skip `backlog` and every task in a terminal state of its
own workflow; the terminal states are read per workflow
(`taskStatusByWorkflow`, `backend/src/services/workflow-status-filter.ts`), so
a state name that is terminal in one workflow and open in another is judged by
each task's own workflow; a workflow whose stored definition cannot be read (its states are not a list) is judged by the built-in states, so a task in `done` stays excluded. `sweepIdempotencyTables` (`backend/src/services/idempotency-sweep.ts`,
scheduled every six hours from `backend/src/server.ts`) deletes delivery
rows older than `IDEMPOTENCY_TTL_DAYS` (default 30).

The historical task-merge route instead writes the terminal state its workflow
reaches from the current state (`done` in the built-in workflow; a task already
in a terminal state keeps it) after the merge helper succeeds, with both claims
cleared. It admits a review-like or terminal state of the task's effective
workflow (`review` and `done` in the built-in one), retains the self-merge gate
on retries (from the recorded work actors, since the claims are cleared), and runs distinct-reviewer approval while the task is in a
review-like state. The GitHub merge
route judges the task on its effective workflow by the same status rule (a
review-like or terminal state
passes its status gate, and the distinct-reviewer gate runs for every review-like
state) and writes the workflow's first terminal state (`done` in the built-in
workflow; a task already in a terminal state keeps it) and the merge sha, with both claims cleared, through the same post-merge compare-and-swap (`workflow-gates.md`). GitHub
answers the helper's call for an already-merged PR like the first merge. Historical finish with `autoMerge` requires
AUTONOMOUS mode for a work-claim finish; review finish or permitted self-approval
still runs the ordinary self-merge gate. These compatibility paths are not the
recovery contract for a configured grouped operation.

Related: [receipt contract](../grounding-receipt-contract.md),
[claim model](claim-model.md), [workflow gates](workflow-gates.md),
[recovery runbook](reconcile-done-but-open.md).

Administrative holds participate in repository fencing. Group discovery includes held unenrolled peers, and held seeds fail admission. Every matching held-task webhook fact remains pending, including PR-open, reopen and review changes requested; it cannot select the unprovisioned compatibility branch. The migration-only app composition also selects these configured adapters. See [migration and rollback](../grounding-migration.md).

Configured issue-open deliveries apply the runtime project creation selection. Every created task starts in the initial state of the project's default workflow (`createInitialStatus` on the delivery transaction, `open` for the built-in workflow); selected creation validates that this state exists and is not terminal (an initial state is never review-like), then provisions the external cohort and binding in the same delivery transaction. The `task_available` rows (`createTaskAvailableSignalsInTx`) are written in that same transaction, selected or not, and their notification webhooks go out only after the commit; a replayed delivery returns its stored result and writes none. Workflow, provisioning or audit failure rolls back all creation and delivery effects, signals included. Exact delivery deduplication retains its behavior.
