# Workflow Transition Preconditions

Workflows can attach declarative **preconditions** to any transition. The
backend evaluates them before allowing the status change, so agents (and
humans) can't mark work complete until the expected artifacts actually exist.

This is the system-level enforcement counterpart to the agent-workflow
policy in [`agent-workflow.md`](agent-workflow.md): that document tells
agents what they're supposed to do; this one makes the backend refuse when
they don't.

## Motivation

Without gates, an agent can transition `in_progress → review` the instant it
finishes typing, even if no branch was recorded and no PR exists. The
reviewer then has nothing to review, the signal inbox fills with noise, and
the audit trail becomes useless. Codifying the "did you actually do the
thing" checks in the state machine shifts the problem from "hope the agent
reads the docs" to "the API returns 422 until you fix it".

## How it works

Each entry in `workflow.definition.transitions` can carry a `requires` field
listing named rules:

```jsonc
{
  "states": [
    { "name": "open", "label": "Open", "terminal": false },
    { "name": "in_progress", "label": "In progress", "terminal": false },
    { "name": "review", "label": "In review", "terminal": false },
    { "name": "done", "label": "Done", "terminal": true }
  ],
  "initialState": "open",
  "transitions": [
    { "from": "open", "to": "in_progress", "requires": ["branchPresent"] },
    { "from": "in_progress", "to": "review", "requires": ["branchPresent", "prPresent"] },
    { "from": "review", "to": "done" }
  ]
}
```

When a client calls `POST /api/tasks/:id/transition` with
`{"status": "review"}` on a task in `in_progress`, the backend:

1. Looks up the transition definition (`from=in_progress`, `to=review`).
2. Evaluates each rule in `requires` against the task's current fields.
3. If any rule fails, responds with **HTTP 422** and a structured body
   listing the failed rules. The task is **not** transitioned.

### Agents on `/transition`

An agent token passes the decisions of the v2 verb for the same change before
the rules above, with the same status and error codes. This holds for a task
enrolled in Grounding too; what differs there is listed below the table.

Write access to the project comes first, right after project access and ahead of
every row below: an agent token without it gets `403 forbidden`, as on the verbs.

| Change | Decided like | What an agent needs |
|---|---|---|
| Out of the initial state | `task_start` | The `tasks:claim` scope next to `tasks:transition`, no other active claim (`409 already_claimed`), a promoted task (`403 backlog_not_promoted`), an unclaimed task, no review lock of its own under a distinct reviewer, no unresolved blocker (`409 blocked`) and enough confidence (`422 low_confidence` under `BLOCK`). The agent holds the work claim afterwards. The target is the requested state |
| Out of a work stage | `task_finish`, `task_advance`, `task_abandon` | The work claim (`403 forbidden`) |
| Back to the initial state from any other state | `task_abandon`, for the scope | In addition to the row for the state it leaves, the caller that holds the work claim, which it gives up with the move, needs the `tasks:claim` scope next to `tasks:transition` (`403 forbidden`). A caller without the work claim does not: the holder of the review lock returns a task from review with `tasks:transition` alone, as on `task_finish` with `request_changes`, and the work claim of the author is released with the move |
| Out of a review-like state | `task_finish` | The review lock or the work claim (`403 forbidden`); a work claimant without the lock is refused with `403 forbidden` in a project that requires a distinct reviewer, and with `409 reviewer_conflict` while someone else holds the lock in a project that allows self-review |
| Into a review-like or terminal state, not from review | `task_finish` | The debug-grounding finish gate (`409 grounding_required`, see [governance.md](governance.md#debug-grounding-finish-gate-opt-in)). An edge from the initial state straight into a terminal one does not classify the task, so the gate applies there only to a task that already carries the debug flavor |
| Into a terminal state, under a required distinct reviewer | `task_finish` | An approval, from whatever state: the review lock is held, and neither the caller nor the holder of the lock worked on the task (`403 forbidden`, audited as `task.review_rejected_self_reviewer`). The built-in `in_progress → done` is therefore refused to the work claimant; in the other governance modes it goes through. See [governance.md](governance.md#who-worked-on-a-task) |
| Out of a terminal state (custom workflow) | none | No matching verb and no claim rule beyond the scope for giving up a held work claim: the claim, the blockers and the single-claim limit are not checked |

On a task enrolled in Grounding the handler above serves only a work start (an
edge out of the initial state into a work state) and any move out of backlog.
Every other move runs on the Grounding direct route
([grounding-receipt-contract.md](grounding-receipt-contract.md#direct-task-route-authority)),
with the claim rules of the table and these differences:

- a move of a protected task into a review-like or terminal state needs a
  receipt and an `Idempotency-Key`; the debug-grounding finish gate does not
  apply;
- a move from the initial state straight into a terminal state needs the work
  claim, and runs none of the other checks of a work start: neither
  `tasks:claim`, the refusal of an already claimed task, the single active claim,
  blockers nor the confidence threshold is asked;
- a move along no edge of the workflow that the claim rules let through answers
  `409 bad_state` (`400 bad_request` without an enrollment);
- a missing `requiredRole` is a bare `403` and a failed gate `409
  precondition_failed`;
- unknown body fields are refused with `400`, and an `Idempotency-Key` header
  is read: a used key is answered with the stored answer, a malformed one with
  `400`;
- a refused approval writes no `task.review_rejected_self_reviewer` event.

The holder of a review lock on a task in a work stage is the exception to "same
answer": `task_finish` answers `409 bad_state`, while `/transition` asks for the
work claim (`403 forbidden` without it, and the move goes through with it). A
move back to the initial state from a work stage leaves such a review lock in
place, where `task_abandon` drops it. In a project that allows self-review, a
work claimant without the lock can take a custom edge from review to the initial
state, where `task_abandon` answers `409 bad_state` for a task in review and
`task_finish` takes the first way back; a lock held by someone else still answers
`409 reviewer_conflict`.

A work claimant that moves its task back to the initial state gives up the work
claim with the same write, as `task_abandon` does. A move from a review-like
state to the initial state releases the work claim whoever makes it, on
`/finish`, `/review`, `/transition` (forced or not), `PATCH` and the GitHub
webhook, and writes `task.released` with the previous claimant: the task is
started again from the initial state. A return to any other state keeps the
claim.

A human session needs no claim, takes none and keeps the one it holds, except
for that return from review; of the rows above only the one on a required
distinct reviewer applies to it. `force` stays reserved for project admins.

### Status through `PATCH`

**`PATCH /api/tasks/:id` with a `status` field goes through the identical
pipeline** (human actor lane only — agents cannot PATCH `status` at all,
see below): the same from→to workflow lookup, the same `requiredRole`
check, the same `requires` preconditions, and the same claim-clearing on a
terminal target. The one difference is that **PATCH never accepts
`force`/`forceReason`** — that audited, admin-only bypass stays exclusive
to `/transition`, so a PATCH status write that fails a precondition is
always rejected with 422 (`canForce` is always `false` in that response).
A no-op PATCH that echoes the task's current status back is not treated as
a transition and skips this pipeline entirely. Before this, `PATCH
/api/tasks/:id` wrote `status` straight to the row with no workflow
validation, no preconditions, and no audit trail — a silent bypass of
everything below.

**Signal parity with `/transition` also applies.** A PATCH status write
that lands on `review` fires the same `review_needed` signal
(`emitReviewSignal`) that `/transition` fires when entering review, and a
PATCH write that lands on `open` (a reopen) fires the same `task_available`
signal (`emitTaskAvailableSignal`) — same conditions (`previousStatus` vs.
the new status), same recipients, same arguments; see
[events.md](events.md) and [signal-payload-design.md](signal-payload-design.md)
for the general trigger tables, which now hold regardless of which endpoint
drove the transition. A no-op PATCH (see above) never reaches this and
emits nothing. Before this, `PATCH /api/tasks/:id` emitted no workflow
signals at all, so a human moving a task into review (or reopening it) via
PATCH woke no reviewer or agent over the Monitor/SSE signal path — a
pre-existing gap (PATCH never emitted signals), not a regression, but one
that became a visible asymmetry once PATCH status writes started running
the same gated pipeline as `/transition` above.

A work start (`task_start` / `POST /api/tasks/:id/start`, and the deprecated
`POST /api/tasks/:id/claim`) never ends a task. It takes the first edge out of
the initial state, in the order of the definition, whose target is not a
terminal state; that edge's `requiredRole` and `requires` apply. When the
initial state has edges and all of them lead to a terminal state, both routes
answer `409 bad_state`, write nothing and take no claim. The way out is an
explicit transition (`POST /api/tasks/:id/transition`) with its own rules. On a
task enrolled in Grounding a human makes that transition.

The work pool of `task_pickup` leaves such a task out, and one whose initial
state has no edge at all, and offers the next candidate. It asks the same
question as the work start (`workStartTarget`) of the task's own workflow: the
pinned one, else the project default, else the built-in one. A stored definition
that cannot be read excludes nothing.

A work start and a review claim keep an agent to one active claim.
`task_start` (work start and review claim), an agent's work start on
`/transition`, the deprecated `POST /api/tasks/:id/claim` and `POST
/api/tasks/:id/review/claim` answer `409 already_claimed`, naming the held claim
in `activeClaim`, while the agent has an active work or review claim on another
task; humans are exempt. `/review/claim` gives its own refusals on the task
first (`403` without write access or under the distinct-reviewer rule, `400
bad_request` when the task is not in review, `409 conflict` when another
reviewer holds it), and a repeat by the agent that already holds the review
claim of the task is answered before the rule is asked. The rule is asked again inside the transaction that writes the work claim or the
review lock of these routes, so of two claims of one agent sent at the same
moment, for any two tasks, at most one takes. The other answers `409
already_claimed`, or `409 claim_write_conflict` when the database kept refusing
its transaction before the rule could be asked; it wrote nothing, and a repeat
answers `already_claimed`.
Several agents that start work or claim a review at the same moment can still
get the retryable `409 claim_write_conflict`, at any table size. An index on
`reviewClaimedByAgentId` and a short random wait before the server runs a
conflicted transaction again make that rare for review claims on a filled table;
on a small one it is more likely when many agents claim at once.

The v2 verbs evaluate the same `requires` on the edge they take, without a
`force` option: `task_start` on the start edge, `task_finish` on the finish
edge, and `task_advance` (`POST /api/tasks/:id/advance`) on the forward edge
it moves a task along between work stages. A failed rule answers the same
`422` body, with `canForce: false`. A refused work start (`POST
/api/tasks/:id/start`, `/claim`, and an agent's `/transition` out of the initial
state into a state that does not end the task) also carries `workStart: true`:
the caller holds no claim. The field is absent on every other refusal. For a
Grounding-enrolled task the agent's work start answers this `422` too, while
another gate refusal there answers `409 precondition_failed`.

Example failure response:

```json
{
  "error": "precondition_failed",
  "message": "Transition blocked — No pull request recorded on this task. …",
  "failed": [
    { "rule": "prPresent", "message": "No pull request recorded on this task. Create the PR …" }
  ],
  "canForce": true
}
```

## Default workflow (applied when no custom Workflow row exists)

Projects that haven't defined their own workflow inherit a built-in default
that **now carries gates**. It lives in
[`backend/src/services/default-workflow.ts`](../backend/src/services/default-workflow.ts):

| From | To | Label | Requires |
| ---- | -- | ----- | -------- |
| `open` | `in_progress` | Start | *(none)* |
| `in_progress` | `review` | Submit for review | `branchPresent`, `prPresent` |
| `in_progress` | `done` | Mark done (skip review) | `branchPresent`, `prPresent` |
| `in_progress` | `open` | Release | *(none)* |
| `review` | `done` | Approve | *(none)* |
| `review` | `in_progress` | Request changes | *(none)* |
| `done` | — | *(terminal)* | — |

> `open → in_progress` has no gate on the default workflow. `branchPresent`
> used to live on this edge, but that self-checkmated `task_start`, which
> could not take a branch then, while `task_submit_pr` requires the task to
> already be `in_progress`. The gate now lives on `in_progress → review` and
> `→ done` where it is load-bearing. Projects that need branch-before-start
> can customize their workflow to re-add the rule; the branch then goes with
> the start (`branchName`).

Before this change the no-workflow path accepted any transition string
without validation. It now rejects transitions that aren't listed with HTTP
400, and blocks gated transitions with HTTP 422 — the same behaviour that
custom workflows already enforce. Teams that need different rules should
create a custom `Workflow` row; the gates in `requires` can then be set per
transition independently.

### What bypasses these gates

- **GitHub webhook handlers** (`backend/src/services/github-webhook.ts`) write
  task state directly via Prisma on PR merge/close events. These never go
  through `/tasks/:id/transition`, so webhook-driven transitions are
  deliberately ungated.
- **The `/tasks/:id/review` endpoint** (approve / request changes) manages
  its own state transitions without calling the transition handler, so the
  review flow is also not affected. It does ask an agent for the review lock,
  in every governance mode: an agent that does not hold it gets `403
  forbidden`, also when it holds the work claim, and takes it with
  `POST /tasks/:id/review/claim` first. A human needs no lock there.
- **Admin force** (documented below) remains the explicit manual escape
  hatch with full audit.

## Built-in rules

| Rule | Passes when | Fails when | Fix |
| ---- | ----------- | ---------- | --- |
| `branchPresent` | `task.branchName` is a non-empty string | branch missing | On a start: `branchName` in the body of `POST /api/tasks/:id/start`. On a claimed task: `PATCH /api/tasks/:id` with `branchName` |
| `prPresent` | `task.prUrl` **and** `task.prNumber` are set | PR missing, or (on a task with a repository) a link outside github.com, which takes no number: see [Cross-repo hardening](#cross-repo-hardening) | `POST /api/github/pull-requests` (or `PATCH` the fields manually); an agent needs the work claim and a work state for both |
| `ciGreen` | Every check run on the PR's head commit is `success` / `neutral` / `skipped` | Any check is `failure` / `cancelled` / `timed_out` / `action_required` / `stale` / still running | Wait for CI, re-run a failing job, or admin-force the transition |
| `prMerged` | The PR is in the closed-merged state (`state=closed` and `merged=true`) | PR is still open, was closed without merging, or GitHub/delegation errors | Merge the PR, or admin-force |

### `ciGreen` details

`ciGreen` is the first **async** rule — it queries the GitHub Check
Runs API for the task's PR head commit. It uses the same GitHub
delegation path as `POST /api/github/pull-requests`: the backend uses
only the acting user's own connection (the caller for a session, for an
agent token the user who created it), which takes team membership, a
valid `githubAccessToken` and `allowAgentPrCreate` consent. No other
member's token stands in: for an actor without own create consent the
rule fails, also when a teammate has consented (the standalone task merge
of an enrolled task asks for `allowAgentPrMerge` instead). A project-only member (a
project share role without team membership) gets no delegation.
Fail-closed behavior:

- If the project has no `githubRepo` → fails (cannot query CI)
- If the acting user has no usable delegation of their own → fails
- If the task has no `prNumber` → fails
- If the GitHub API returns an error (network, 401, 404, 429) → fails,
  error surfaced in the 422 response as `{rule: "ciGreen", error: "…"}`
- If any check run is still queued or in_progress → fails (pending)
- If any check run is unrecognized → fails (unknown state)

Results are cached for 60 seconds behind the `Cache<T>` abstraction
in `services/cache.ts`. Single-instance deploys get an in-memory
FIFO cache (default). Multi-instance deploys with `REDIS_URL`
configured share a RedisCache so the GitHub API hit rate stays
`1/N × request_rate` instead of fanning out linearly by pod count.
The PR object is cached by `(owner, repo, prNumber)` and shared
with `prMerged`, so a task with both gates on the same transition
makes only one `/pulls/:n` fetch per 60s. The check-runs
classification is cached separately by `(owner, repo, sha)` so a
force-push that moves the head will re-run check-runs against the
new SHA as soon as the PR cache refreshes. A Redis outage degrades
gracefully to a cache miss — requests never fail on cache health,
they just pay the underlying GitHub API cost.

**Recovery paths** when a rule fails:

1. **Fix the underlying problem** (push a commit to fix CI, merge
   the PR, re-run a flaky check) and retry the transition. The 60s
   cache means the retry needs to wait up to a minute for the
   state to refresh — it's not a real-time UI.
2. **Admin force** with a `forceReason`, audited as
   `task.transitioned.forced`. Use this for hot-fixes, rollbacks,
   or when GitHub itself is down.

If you legitimately need to complete a task whose CI is broken or
GitHub is unreachable, a project admin can force the transition with
`{force: true, forceReason: "…"}` — audited as
`task.transitioned.forced`.

**Not supported in v1**: GitHub's older commit-status API (only check
runs); self-hosted CI without GitHub integration; auto-retry on CI
completion.

### `prMerged` details

`prMerged` closes the gap where a task can be marked `done` while
the PR is still sitting open — the companion of `ciGreen`. Uses the
same GitHub delegation path and shares the PR cache: when both
`ciGreen` and `prMerged` are on the same transition, only one
`/pulls/:n` fetch is made per 60s (not two).

**Pass only when**: the PR is in the closed-merged state.

**Fail closed when**:

- Task has no `prNumber` → fails
- Project has no `githubRepo` or it's malformed → fails
- The acting user has no usable delegation of their own → fails
  (`allowAgentPrCreate`; the checks after an auto-merge and the standalone
  task merge of an enrolled task use `allowAgentPrMerge`)
- GitHub API returns a non-2xx → fails, error surfaced in the 422
  response as `{rule: "prMerged", error: "…"}`
- PR is still `open` → fails (pending, not rejected)
- PR is `closed && !merged` → fails (rejected / closed without merge)
- Malformed response (missing `merged` or `state` fields) → fails

**Interaction with the webhook path**: GitHub webhooks auto-transition
tasks on PR merge via a raw `prisma.update` that bypasses the rule
evaluator entirely (see "What bypasses these gates" above). In the
default workflow the webhook lands the task in `review` (only AUTONOMOUS
projects, formerly `soloMode=true`, go to `done`; custom-workflow tasks
get the same targets as the default workflow; see
[review-automation-policy.md](review-automation-policy.md)). The
`prMerged` rule only matters for manual/agent-driven transitions
where the webhook hasn't arrived yet, or when the task's `prNumber`
is linked to a PR whose webhook events aren't subscribed.

**Recommended pairing**: add both `prPresent` and `prMerged` to the
same transition. `prPresent` gives a clean early error when the task
has no PR linked at all; `prMerged` handles the "PR exists but not
merged" case.

Further rules (for example docs touched) can be added in
[`backend/src/services/transition-rules.ts`](../backend/src/services/transition-rules.ts)
with a unit test.

### Unknown rules are not blocking

If a workflow references a rule name the backend doesn't recognise (e.g.
`docsTouched` on an older backend), the rule is **ignored** rather than
failing the transition, and a warning is logged. This keeps workflows
forward-compatible across backend versions — you can pre-configure rules
before the backend supports them, and they activate on the next deploy.

## Forcing a transition past a failed precondition

Sometimes you need to bypass: a hot-fix has no PR because you're applying
it via a different tool; a docs-only task legitimately has no branch; a
task was imported from Jira and its metadata was never populated.

Project **admins** can force:

```http
POST /api/tasks/<id>/transition
Content-Type: application/json

{
  "status": "review",
  "force": true,
  "forceReason": "imported from Jira; PR lives in LEG-442"
}
```

Rules:

- Only **human** actors may force. Agents always get 403 on `force=true`.
- The human must be a project admin: team `ADMIN`, or a per-project
  `PROJECT_ADMIN` granted through a project share invite. Team HumanMembers
  and Reviewers, and `PROJECT_CONTRIBUTOR` or `PROJECT_VIEWER` members,
  cannot force.
- The transition existence and `requiredRole` checks still apply. `force`
  only bypasses the `requires` preconditions and, on a move into a terminal
  state under `REQUIRES_DISTINCT_REVIEWER`, the distinct-reviewer gate, not
  the whole workflow.
- A forced transition that skips at least one of these writes an audit event
  with action `task.transitioned.forced`. Its `forcedRules` names everything
  skipped (the unmet rules, and `distinct_reviewer` for the reviewer gate),
  next to `forceReason`.
- On a task without a Grounding enrollment, such a transition needs a
  `forceReason` that is not blank. Without one the answer is `400 bad_request`,
  naming the field and the skipped gates, and nothing is written. A forced
  transition that skips nothing needs no reason, is recorded as
  `task.transitioned` and sends no `task_force_transitioned`; out of review it
  sends the decision signal that the same move without `force` sends.
- A transition that skipped a gate emits a `task_force_transitioned` signal to
  the claimant and reviewer the task had before it, also when it cleared their
  claims (both human and agent, deduplicated, excluding the forcing admin).
  Agents polling the inbox see the override on the next poll so they can
  re-fetch the task instead of acting on stale state.
- A task enrolled in Grounding takes its own route: there each forced
  transition, also one that skips nothing, needs a reason. Without one, missing
  or blank, the answer is `409 bad_state` and nothing is written (a forced move
  into a review or terminal state without an `Idempotency-Key` answers
  `400 grounding_operation_key_required` first). With one it is recorded as
  `task.transitioned.forced` and sends `task_force_transitioned`.
  [signal-payload-design.md](signal-payload-design.md) has the payload shape
  and says which decision signal a move out of review sends.
- A forced transition records nobody as a worker, enrolled or not. Whether one
  that ends the task sends a `self_merge_notice` follows
  [the rule for every end of a task](signal-payload-design.md#self_merge_notice):
  the recorded workers and the work claim decide.

### Forcing a transition from the UI

The task detail page exposes this as an admin-only "change status" control
(disabled with a reason for everyone else). Picking a blocked target shows
the failing rules from the 422 body above and an "override anyway" form
that collects the required `forceReason` before retrying with
`force: true` — the same request shape shown above, just typed by a human
instead of an agent. The same admin also gets a release control next to
the task's assignee/reviewer to force-release a work or review claim held
by anyone (`POST /tasks/:id/admin-release`), independent of the transition
force lever above and audited separately (`task.claim_released_by_admin` /
`task.review_claim_released_by_admin`).

A project admin can also hand a claim to a specific actor instead of
releasing it: `POST /tasks/:id/admin-reassign` with
`{ claim: "work" | "review", target: { type: "human" | "agent", id }, reason? }`
moves the claim from its current holder to the target and leaves the task
status unchanged. The target must appear in `GET /projects/:id/eligible-actors`
(admin-only; returns `{ humans: [{ userId, name, source, role }], agents:
[{ tokenId, name }] }`). Like `admin-release` it is human-admin-only and
compare-and-swap-guarded on the holder it observed, and it answers
`409 merge_in_progress` while a PR merge holds the task. Unlike
`admin-release` it has no idempotent no-op: a claim with no holder, or a
target that already holds it, answers `409`. An agent target that already
holds another active claim is refused with `409 already_claimed` (humans are
exempt, as everywhere else), and when the project requires a distinct reviewer
the review claim cannot be handed to the work claimant, nor the work claim to
the review holder. Audited as
`task.claim_reassigned` with `{ claim, priorHolder, newHolder, reason }`; the
response is `{ task, reassigned: { claim, priorHolder, newHolder } }`.

## How agents see the rules

`GET /api/tasks/:id/instructions` returns `allowedTransitions` where each
entry now includes a `requires` array:

```json
{
  "allowedTransitions": [
    { "to": "review", "label": "Submit for review", "requires": ["branchPresent", "prPresent"] }
  ]
}
```

Well-behaved agents read this and satisfy the requirements before calling
the transition endpoint. Misbehaved agents get a 422 and a clear error
message — which they can also act on, since the message names the missing
rules.

## Editor API (for UI and scripts)

| Method | Path | Description |
| ------ | ---- | ----------- |
| `GET` | `/api/workflow-templates` | List available workflow templates: `{templates: [{slug, name, description, stateCount, initialState}]}`. |
| `POST` | `/api/projects/:projectId/workflow/apply-template/:slug` | Admin-only. Creates (or overwrites) a custom workflow from a predefined template. Returns `201` with the new workflow. Returns `404` if the template slug is unknown. Returns `409` (`stranded_tasks`, with `taskIds`, at most 50) when the template drops a non-terminal state that a task following the replaced default workflow is in; backlog and abandoned tasks never count, a task in a terminal state of the workflow it follows or on a status that workflow does not have does not block and is listed in the `201` body as `terminalOutsideWorkflow` or `outsideWorkflow`, and re-applying an identical definition is not checked. |
| `GET` | `/api/workflow-rules` | Catalog of built-in rules: `{rules: [{id, label, description, failureMessage}]}`. Used by the UI to render rule checkboxes without hardcoding any IDs on the frontend. |
| `GET` | `/api/projects/:projectId/effective-workflow` | Returns the workflow currently in force for the project: `{source: "custom"\|"default", workflowId, definition}`. Stored legacy definitions are sanitized with the same view used by task transition writes: backlog edges are removed and the safe legacy start edge is remapped from open. Valid definitions are unchanged. The stored row is never rewritten; editor reads retain it. |
| `POST` | `/api/workflows/:id/validate-transition` | Checks transition existence and `requiredRole` in the sanitized stored definition. This advisory endpoint does not evaluate transition preconditions. |
| `POST` | `/api/projects/:projectId/workflow/customize` | Admin-only. Forks the hardcoded default into a new `Workflow` row marked `isDefault: true`. Returns `201` with the new workflow. Returns `409` if the project already has a custom workflow. |
| `DELETE` | `/api/projects/:projectId/workflow` | Admin-only. Drops the custom `Workflow` row, unlinks any tasks that referenced it (`workflowId` set to `NULL`), and reverts the project to the hardcoded default. Returns `404` if there's nothing to delete. Returns `409` (`stranded_tasks`) when a task that followed the dropped row is in a non-terminal state of it that the workflow the tasks follow afterwards (the next default row if the project holds one, else the built-in default) lacks, with the same exceptions as apply-template; the `200` body lists the other tasks as `terminalOutsideWorkflow` and `outsideWorkflow`. |

Once a custom workflow exists, the full edit surface is the existing
`PUT /api/workflows/:id` endpoint — the UI writes the whole
`definition` (states + transitions + initialState) back on every save.

`PUT /api/workflows/:id` and `POST /api/projects/:projectId/workflows` with
`isDefault: true` use the same stranded-task check as apply-template and
reset: they answer `409` (`stranded_tasks`) when the change strands a task, that
is, a task in a non-terminal state of the definition it follows now that the
definition it follows afterwards lacks (for `PUT`: the tasks pinned to the row
when its definition changes, and the tasks without a workflow of their own when
the row is or becomes the default or stops being it). A name-only update, an
identical definition and a non-default creation are not checked. Two kinds of
task are not stranded by the change and never block it: a task in a terminal
state of the definition it follows (finished work), and a task on a status that
definition does not have (a legacy status, or a terminal task an earlier change
left behind). Both keep their status and the `2xx` body lists them as
`terminalOutsideWorkflow` and `outsideWorkflow` (`{id, status}`, at most 50 each,
with `terminalOutsideTruncated` and `outsideTruncated`). The workflow editor
shows them once after a save, a template apply or a reset, as a warning under
the "Saved" banner: finished tasks and other tasks on separate lines, each
linked to its task page, with "and more" when a list was cut; the next successful save,
apply or reset replaces it and Cancel clears it (a failed save leaves it up). When a `PUT` has two
groups with different targets (it demotes the default row and changes its
definition), the `409` message gives one state list per group.

## Managing workflows in the UI

Team admins can edit workflows in the browser at
`/projects/workflow?projectId=<uuid>` — linked from the project dropdown
and the dashboard gear icon. Non-admins see a read-only view.

**Flow for a project using the default workflow:**

1. Open the page. The banner shows "Using system default".
2. Either click **Customize this workflow** to fork the built-in default,
   or click a **template button** (e.g. "Branch, PR & Merge Gated") to
   apply a predefined workflow with transitions and gates pre-configured.
3. Edit states: admins can **+ Add state**, rename a state (its
   transitions follow the new name), remove one and tick **Terminal**.
   The name input applies the backend's rules as you type (`[a-z0-9_]+`,
   at most 64 characters, no duplicate, `backlog` and `abandoned`
   reserved) and shows the error instead of changing the draft. `open`
   is the fixed initial state: it has no name input, cannot be removed
   and cannot be terminal. Removal is also refused for the only
   terminal state and for a state that transitions still reference
   (remove those transitions first). Tasks in a state you rename or
   remove are not moved; the server decides on save. Edit each state's
   label inline, and click "Add instructions…" to open a textarea for
   the state's agent instructions.
4. Edit transitions: `from` / `to` are state dropdowns, label is
   inline, `required role` is a dropdown (`any`, `ADMIN`,
   `HUMAN_MEMBER`, `REVIEWER`), and the gates column shows one
   checkbox per built-in rule from `/api/workflow-rules`. `+ Add
   transition` adds a row for the first `from` / `to` pair, in state
   order, that has no transition yet.
5. Validation errors block Save with an inline banner. In the editor
   they come from an empty state label, a duplicate transition (same
   `from` and `to`), and the backend's four rules below, which the
   editor checks too (a stored definition that breaks one is flagged as
   soon as you edit it). The backend accepts any state
   names matching `[a-z0-9_]+` and any terminal flags, and rejects a
   definition that breaks one of four rules: `initialState` must be
   `open` and one of the states, the names `backlog` and `abandoned`
   are reserved (a state or an edge with either name is refused), the
   initial state must not be terminal, and at least one state must be
   terminal. Duplicate state names, an edge to or from a missing state
   and duplicate `from` / `to` pairs are refused too.
6. Reachability warnings (unreachable states, dead-end non-terminal
   states, orphan states with no incoming transition) show as a
   warning banner and do **not** block Save; Save asks for a
   confirmation ("Save anyway") first.
7. `Cmd/Ctrl+S` saves. Save PUTs the whole definition to the backend
   schema, which re-validates with `.superRefine()` before persisting.
8. **Reset to default** drops the custom row entirely and reverts the
   project to the hardcoded default. Tasks that referenced the custom
   workflow get `workflowId` unset and fall back to the default.

## Configuring rules on a workflow

Rules live in the workflow's `definition.transitions[].requires` array.
Edit them via the existing workflow CRUD:

```http
PUT /api/workflows/<workflowId>
Content-Type: application/json

{
  "definition": {
    "states": [ ... ],
    "initialState": "open",
    "transitions": [
      { "from": "open", "to": "in_progress", "requires": ["branchPresent"] },
      { "from": "in_progress", "to": "review", "requires": ["branchPresent", "prPresent"] },
      { "from": "review", "to": "done" }
    ]
  }
}
```

The workflow validator accepts up to 10 rules per transition.

## Recommended default for new code-review workflows

A stricter alternative to the built-in default: it gates
`open → in_progress` on `branchPresent` and has no skip-review
`in_progress → done` edge.

```
open            ──▶ in_progress    requires: branchPresent
in_progress     ──▶ review         requires: branchPresent, prPresent
in_progress     ──▶ open           (no requires — release is always allowed)
review          ──▶ done           (no requires — approval is its own gate)
review          ──▶ in_progress    (no requires — "request changes" must always work)
```

Two gates, zero friction for the legitimate path, and hot-fixes stay
possible through admin override.

## Solo Mode & autoMerge

**ADR-0010** introduces `task_finish { autoMerge: true }` for atomic
merge-and-transition in a single call. Two modes:

### Mode A — Solo work-claim merge

Requires `project.governanceMode = AUTONOMOUS` (legacy: `soloMode=true`). A single agent can take a task from
`open` to `done` without a distinct reviewer:

```
task_start → (work + gh pr create) → task_submit_pr → task_finish { autoMerge: true }
```

The handler overrides `targetStatus` to `done`, evaluates all workflow gates
except `prMerged` (which can't pass yet), calls the GitHub merge API via
`performPrMerge`, runs a `prMerged` post-check if the workflow required it,
and transitions the task atomically. No review signal is emitted.

### Mode B — Reviewer-triggered merge

Does NOT require `AUTONOMOUS` mode (legacy: `soloMode`). A distinct reviewer calls:

```
task_finish { outcome: "approve", autoMerge: true }
```

Same merge + post-check flow, but the distinct-reviewer gate is enforced
first (defense-in-depth). `emitTaskApprovedSignal` fires as usual.

### Cross-repo hardening

`task_submit_pr` and `task_finish { prUrl }` both validate that the PR's
`owner/repo` matches `project.githubRepo` (or the task's override, below).
Mismatches are rejected with
`400 cross_repo_pr_rejected`. Server-side PR create and PR comment also refuse
with `400 no_effective_repo` when no repo is set (see below). The `performPrMerge` helper derives
`owner/repo` exclusively from the project — body-supplied values are
ignored.

**One reading of the link.** `task_finish`, `task_submit_pr`, both lanes of
`PATCH /api/tasks/:id` and the direct writes of grounding-enrolled tasks read a
`prUrl` with one parser (`backend/src/services/gates/pr-url.ts`), as a browser
reads it, so they answer alike for every spelling of the host and the path.
Owner and repository are compared without regard to case. A github.com URL has
to be a pull request URL (`https://github.com/{owner}/{repo}/pull/{number}`,
optionally with more path), with no percent-encoding up to the number and a
number from 1 to 2147483647, else `400 invalid_pr_url`; this holds also when
no repository is bound. `task_finish` and `task_submit_pr` take only github.com
URLs, PATCH also URLs on other hosts. The finish of an enrolled task reads the
link the same way and compares it with the bound one (`400 validation_error`
for a URL that names no pull request).

**The stored spelling.** A new pull request link is stored as
`https://github.com/{owner}/{repo}/pull/{number}`, the spelling the readers of
stored links accept. That pull request sent in another spelling is a repeat: it
is not refused and the stored text stays. An older link stored in another
spelling is rewritten when the pull request is sent again in any spelling but
the stored one.

**The number belongs to the link.** A new pull request URL sets the number it
names, a `prNumber` has to be that number (`400 pr_number_mismatch`), and
`prUrl: null` clears it. A link outside github.com names no pull request: on a
task with an effective repository a `prNumber` next to it is refused with
`400 pr_number_mismatch`, and a new such link sent without one clears the
stored number. A project with a repository whose pull requests live on another
host can therefore not meet `prPresent` (or `ciGreen` and `prMerged`, which
need a number too).

**Only a change is judged.** A request that repeats the stored link and number,
or names neither, is not refused because of them, so the other fields of an old
task stay editable. The write of a changed link or number lands only while the
task's `deliverableRepo` and the project's `githubRepo` are the ones it was
checked against, else `409 conflict`. A finish that already merged the PR
records it without that condition. While a merge holds the task, every write of
a changed link on a task outside Grounding answers `409 merge_in_progress`, with
two exceptions: a webhook's write lands, and `POST /api/github/pull-requests`
answers `409 conflict` naming the pull request it created when the merge began
while GitHub was creating it.

**A merge is recorded only on its own link.** A merge starts only while the
task's link and number are the ones the request read (else `409 conflict`, with
nothing merged), and it is recorded only while they still are, or already name
the merged pull request. Otherwise the answer is `409 merged_but_status_changed`
and the task is left as it is: the pull request is merged, so do not retry. The
finish that records an earlier merge answers `409 conflict` instead, since it
merges nothing itself.

**A finish that stores no link refuses another one.** Outside Grounding,
`task_finish` on a review answers `400 bad_request` for a `prUrl` that names
another pull request than the task's, and a finish with `autoMerge` on a
finished task with a recorded merge answers `409 bad_state`. A repeat of the
link is accepted, in a review also one on another host, and a review treats
`prUrl: null` as not sent.

**A merge needs a link of its repository.** `task_finish` with `autoMerge` (on
a work or a review claim), `task_merge` and the GitHub merge route answer
`400 cross_repo_pr_rejected`, with nothing reserved or sent, when the link the
merge relies on (the one the request names, else the stored one) reads as a
pull request of another repository than the project's. A stored link outside
github.com, one that names no pull request and a missing one are not refused by
this check. Merges of enrolled tasks keep their own check of the bound link.

### Cross-repo deliverable override (`deliverableRepo`)

Some tasks have a legitimate deliverable that is a PR in a **different**
GitHub repo than the one the project is linked to — benchmark runs,
cross-repo measurement, or docs tasks that land their output elsewhere.
Without an escape hatch, such a task deadlocks: `branchPresent`/`prPresent`
require a PR, but the cross-repo PR guard rejects any PR that isn't in
`project.githubRepo`.

`Task.deliverableRepo` (nullable, `owner/repo` format) is the escape hatch.
When set, every place that would otherwise compare against
`project.githubRepo` compares against the **effective deliverable repo**
instead: `task.deliverableRepo ?? project.githubRepo`. A value equal to the
project's own repo changes nothing about the comparison, but it is still a
`deliverableRepo` write and needs the same permission as any other value.

**When to use it**: a task whose PR genuinely belongs in another repo (the
task itself still lives in this project). Do not use it to route around the
guard for a same-repo task — that's what the guard is for.

**Where it's enforced** (all task-side `prUrl` write paths, plus PR
creation):

- `task_finish { prUrl }` and `task_submit_pr`
- `PATCH /api/tasks/:id` (`prUrl`), both the agent and the human lane
- the direct writes of grounding-enrolled tasks (`PATCH` and `submit-pr`)
- `POST /api/github/pull-requests` — validated against the requested
  `owner`/`repo` **before** the PR is created on GitHub
- `POST /api/github/pull-requests/:n/comments`: validated against the
  requested `owner`/`repo` **before** the delegated token is looked up

All of them reject a mismatch with the same `400 cross_repo_pr_rejected` shape.

**No effective repo (PR create and PR comment fail closed).** The two server-side
routes act with the acting user's delegated GitHub token on a body-supplied
`owner`/`repo`, so they need something to compare it against. When the
effective deliverable repo is not usable (the project's `githubRepo` and the
task's `deliverableRepo` are both unset, empty or blank, or the effective
value is not in `owner/repo` form) both routes answer
`400 { error: "no_effective_repo", message }`; the message tells the caller to
set the task's `deliverableRepo` or the project's `githubRepo`. The check runs
after the project-access gate and before the delegation lookup, so no GitHub
call is made, nothing is written to the task and no idempotency record is
stored. A keyed create owned by the grouped Grounding create service (an
enforced or enrolled task, or a key with history) applies the same rule in
`GroundingGithubCreateService` before it takes a fence or calls the provider;
replaying a completed create of a task that has since lost its repository
answers `409 precondition_failed`. Where Grounding is configured its refusal
for the target keeps precedence over this 400 on the legacy handlers (for
example `409 grounding_enrollment_required` for a repository-less task aimed
at an enforced repository). The other write paths
(`task_finish`, `task_submit_pr`, `PATCH /api/tasks/:id`) keep accepting a
pull request of any repository when no repo is bound. The MCP server has no teaching error for
`no_effective_repo` yet; clients see the backend `error` and `message`.

**What stays forbidden**:

- **Merge automation never merges a foreign deliverable.** `performPrMerge`
  — the single choke point behind `task_merge`, `task_finish { autoMerge:
  true }` (both Mode A and Mode B), and `POST /api/github/pull-requests/:n/merge`
  — refuses with `409 foreign_deliverable_merge_refused` whenever the
  effective deliverable repo diverges from `project.githubRepo`. The foreign
  repo owns its own merge lifecycle; merge it there directly.
- **Agents and non-admins cannot set or change it.** Only a human **project
  admin** (a team `ADMIN` or a per-project `PROJECT_ADMIN`) may set it, at
  creation (`POST /api/projects/:id/tasks`, `POST /api/projects/:id/tasks/import`,
  and `task_create`, which uses the first route) or later through
  `PATCH /api/tasks/:id`, where the same human may also change or clear it.
  An agent token, a team `HUMAN_MEMBER` or `REVIEWER` and a
  `PROJECT_CONTRIBUTOR` get `403` on every one of these, even when the
  value equals the project's own repo, and nothing is created or changed;
  one import item naming it refuses the whole batch. The same rule holds
  on the Grounding creation route. Without it, a caller could create a
  task whose foreign `deliverableRepo` makes `ciGreen` and `prMerged` count
  as satisfied (see below). An agent that needs a cross-repo task asks the
  operator to create it or to set the field.
- **The admin's own GitHub connection must be able to read the repository.**
  This holds when a task is created with `deliverableRepo` (single create,
  batch import and the Grounding creation route) and when
  `PATCH /api/tasks/:id` changes it to another repository, with the same
  answers as linking a project: `403 github_not_connected` (no connection, or
  GitHub rejects its token), `400 github_repo_invalid` (not a GitHub
  `owner/repo` name), `422 github_repo_unreadable` and `502
  github_unavailable`. So an admin without a GitHub connection cannot set the
  field, also not to the project's own repo. On a refusal nothing in the
  request is written or created. On create, GitHub is asked after the role,
  status, routing, `workflowId`, `dependsOn` and `externalRef` checks, and on
  the Grounding creation route also after `grounding_required` (a task that
  would start in a review or terminal state; in an import that item fails
  alone and its repository is not asked about). An import may name at most 20
  different repositories (letter case ignored, skipped items count too):
  more answer `400 too_many_repositories` after the role, status and routing
  checks and before any request to GitHub, and nothing is created. An
  import asks once per distinct repository (letter case ignored), only for
  the items it would create: an item skipped for its `externalRef` (a repeat
  within the batch, or one already stored) is not asked about. One
  unreadable repository refuses the whole batch. On `PATCH` the role check
  comes first, clearing with `null` and repeating the stored value ask GitHub
  nothing, and a Grounding-enrolled task follows the same rule. A request
  without the field asks GitHub nothing. The check runs when the value is
  set: access lost later does not change tasks that already name the
  repository.

**`ciGreen` / `prMerged` on a foreign deliverable (v1 semantics)**: this
project's GitHub delegation token has no standing on a foreign repo, so
these rules cannot be meaningfully evaluated there. v1 treats them as
**skipped** (trivially satisfied) rather than evaluated or force-failed —
the alternative would either fail closed forever with no recovery path, or
silently pretend the rule ran. The skip is recorded, not hidden: both a
`task_finish` response and a `POST /api/tasks/:id/transition` response (the
endpoint the MCP `tasks_transition` verb uses, legacy-only since
rc-v1-C007) on a foreign-deliverable task carry an additive
`skippedGates: [{ rule, reason }]` array when this
applies, and the transition audit event carries the same list. Task-level
introspection (`GET /api/tasks/:id/instructions`) surfaces the override
itself via an additive `crossRepoDeliverable: { deliverableRepo,
effectiveRepo, overridden, foreign }` block; `foreign` is the
case-insensitive foreign-vs-home decision every enforcement point uses
(GitHub repo names are case-insensitive, so an override that differs from
the project repo only by case counts as home).

**Audit trail**: `task.deliverable_repo_set` (create or batch import by a project admin, non-null only),
`task.deliverable_repo_changed` (PATCH, set/changed/cleared), and
`task.foreign_pr_linked` (any write path that links a `prUrl` under an
active override) are all logged via the standard audit-event pipeline. A
sibling mechanism, `task.workflow_id_rejected_cross_project`, covers the
analogous create-time `workflowId` project-ownership check (task 28bdcdfd);
see [events.md](events.md).

### Branch protection

Solo mode raises the trust placed in the `allowAgentPrMerge` delegation
user. **Branch protection on GitHub is the primary safeguard** — do not
enable solo mode without `require_pull_request_reviews` and at least one
required status check.

## Workflow templates

Predefined templates provide complete workflow definitions that can be
applied to a project in one click. Templates are defined in code at
[`backend/src/services/workflow-templates.ts`](../backend/src/services/workflow-templates.ts)
and are versioned with the backend.

Applying a template replaces the project's custom workflow (or creates
one if none exists). Applying moves no task, so the call is refused with
`409` (`stranded_tasks`) while any task that follows the replaced workflow
(no workflow of its own, or pinned to the replaced default row) has a status
that is a non-terminal state the template lacks; `backlog` and `abandoned`
never count, and a task pinned to another workflow keeps that workflow. A task
in a terminal state of the workflow it follows (for example a custom `shipped`)
is finished work that cannot be moved, and a task on a status that workflow does
not have is already outside it; neither blocks, both keep their status, and the
`201` response lists them as `terminalOutsideWorkflow` and `outsideWorkflow`.
The `409` names the task ids (at most 50). Finish or move those tasks, then
apply again. The two four-state templates (`branch-pr-merge-gated`,
`release-ops-no-pr`) use the built-in states (`open`, `in_progress`,
`review`, `done`), so a project whose tasks sit on those names (or on
`backlog` / `abandoned`) is never refused by them; only the transitions,
gates, and labels change. The `coding-agent` template has its own stage
names, so applying it over the built-in default is refused while a task sits
in `in_progress`.

### AI Coding Agent Pipeline (`coding-agent`)

A seven-stage template (`open`, `spec`, `plan`, `implement`, `test`,
`review`, `done`) for a solo coding agent. On the v2 MCP surface:

1. `task_start` moves an open task into `spec` and takes the work claim. Its
   preview names `advanceTargets: ["plan"]`; `expectedFinishState` and the
   finish gates are `null`, because a finish from `spec` is refused.
2. `task_advance` (`POST /api/tasks/:id/advance`) moves the task along one
   forward edge at a time, keeping the claim: `spec` to `plan`, `plan` to
   `implement` (gated on `branchPresent`, a `422` until a branch is recorded),
   `implement` to `test`. Pass `branchName` to `task_start` when claiming the
   task: on the v2 surface that is the one way to record a branch alone. Once
   the task is claimed, `task_submit_pr` records the branch together with a
   PR (push a commit and open a draft PR first), so an agent that started
   without a branch either does that or abandons and starts again with
   `branchName`.
   Forward means the target is listed later in the definition's states. The
   backward edges (revisit spec, revisit plan, fix failures) and the release
   edge to `open` are not forward, so `task_advance` never takes them.
3. `task_finish` with the work claim moves the task from `test` into
   `review` (gated on `branchPresent` and `prPresent`) and keeps the claim.
   A finish from `spec`, `plan` or `implement` is refused (`400`, the
   workflow has no edge from them into `review`), and `task_advance` refuses
   `review` and `done` as targets (`409 advance_use_finish`).
4. Review approve ends the task in `done`; request changes returns it to
   `implement`, where `task_advance` takes it to `test` again.

Grounding-provisioned tasks: in a project the Grounding creation policy
enrolls, every new task is Grounding-provisioned. `task_advance` moves such a
task through the Grounding direct route (`POST /api/tasks/:id/advance`, served
by the Grounding mutation protocol on the transition transport), with the
same claim check, edge choice, refusals and response as on an unprovisioned
task and without a receipt, so `spec`, `plan`, `implement` and `test` are
reached there too (the `task_finish` into `review` follows the Grounding
completion rules, with a receipt in EXTERNAL_V1). Three answers differ: a failed gate is `409 precondition_failed` whose message names the
edge it evaluated and the rules that failed (no `failed[]` list; the stdio MCP server
teaches the `task_submit_pr` recipe for it), a `requiredRole` the caller
lacks is a bare `403`, and `skippedGates` is a list of rule names.

The definition:

| From | To | Label | Requires |
| ---- | -- | ----- | -------- |
| `open` | `spec` | Start scoping | *(none)* |
| `spec` | `plan` | Spec complete | *(none)* |
| `spec` | `open` | Release | *(none)* |
| `plan` | `implement` | Start implementing | `branchPresent` |
| `plan` | `spec` | Revisit spec | *(none)* |
| `implement` | `test` | Ready for testing | *(none)* |
| `implement` | `plan` | Revisit plan | *(none)* |
| `test` | `review` | Submit for review | `branchPresent`, `prPresent` |
| `test` | `implement` | Fix failures | *(none)* |
| `review` | `done` | Approve | *(none)* |
| `review` | `implement` | Request changes | *(none)* |

Its first stage is `open` and not `backlog`, which is reserved (no workflow
may declare it as a state or use it as an edge end). Review approve ends in
`done` and request changes returns to `implement`; the merge gate accepts
`review` and `done`.

### Branch, PR & Merge Gated (`branch-pr-merge-gated`)

The four-state workflow (`open`, `in_progress`, `review`, `done`) with
stricter precondition gates than the built-in default. It enforces branch-first discipline and only lets a
task reach `done` once its pull request is actually merged.

| From | To | Label | Requires |
| ---- | -- | ----- | -------- |
| `open` | `in_progress` | Start | `branchPresent` |
| `in_progress` | `review` | Submit for review | `branchPresent`, `prPresent` |
| `in_progress` | `done` | Mark done | `branchPresent`, `prPresent`, `prMerged` |
| `in_progress` | `open` | Release | *(none)* |
| `review` | `in_progress` | Request changes | *(none)* |
| `review` | `done` | Approve | `prMerged` |

How it differs from the built-in default:

- **`open → in_progress` is gated on `branchPresent`.** The default
  deliberately leaves this edge ungated so exploratory work can begin
  before a branch exists; this template instead requires the branch with
  the start. One call does both: `POST /api/tasks/:id/start` with
  `branchName` (`task_start` in the MCP server package, `tasks_start` on
  `/api/mcp`, `agent-tasks tasks start <id> --branch <name>`). A start
  without a branch on a task that has none returns `422`; the `open`
  state's `agentInstructions` name the call. A workflow saved from an
  earlier version of the template keeps its old instruction.
- **Every edge into `done` requires `prMerged`.** Both the `review →
  done` approval and the `in_progress → done` skip-review path require
  the PR to be merged, so `/transition` and `/finish` only reach `done`
  once the PR landed; the legacy `POST /tasks/:id/review` approve path
  and admin force do not evaluate `requires` (see
  [What bypasses these gates](#what-bypasses-these-gates)).

Each state includes `agentInstructions` so agents using `task_start`
know what is expected at each stage.

### Release / ops, no PR required (`release-ops-no-pr`)

The built-in default without the branch and PR gates. It is for tasks that
never produce a branch or PR (tag-only releases, config or ops actions).

| From | To | Label | Requires |
| ---- | -- | ----- | -------- |
| `open` | `in_progress` | Start | *(none)* |
| `in_progress` | `review` | Submit for review | *(none)* |
| `in_progress` | `done` | Mark done | *(none)* |
| `in_progress` | `open` | Release | *(none)* |
| `review` | `done` | Approve | *(none)* |
| `review` | `in_progress` | Request changes | *(none)* |

Applying it with `apply-template` makes it the project default and removes
the `branchPresent` and `prPresent` gates for every task. For a mixed
project, create a non-default workflow from this definition
(`POST /api/projects/:projectId/workflows`) and assign it per task with
`task_create({ workflowId })`.
