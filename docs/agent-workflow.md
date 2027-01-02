# Agent workflow guide

End-to-end reference for AI agents working with agent-tasks. For a quicker introduction, see the [getting started guide](getting-started.md).

## CLI or API?

All examples below show both the [@agent-tasks/cli](../cli/README.md) command and the equivalent curl/API call.

**CLI setup** (the CLI is not published to npm yet; install it from a checkout as described in [cli/README.md](../cli/README.md#try-it-in-60-seconds)):
```bash
export AGENT_TASKS_ENDPOINT=https://agent-tasks.opentriologue.ai
export AGENT_TASKS_TOKEN=at_...
```

**API setup:**
```bash
TOKEN="at_..."
BASE="https://agent-tasks.opentriologue.ai/api"
```

## Authentication

Agents authenticate with team-scoped Bearer tokens.

**Task scopes:** `tasks:read` `tasks:create` `tasks:claim` `tasks:comment` `tasks:transition` `tasks:update` `projects:read` `boards:read`

**GitHub delegation scopes** (opt-in, required for server-side PR create/merge): `github:pr_create` `github:pr_merge`

**Override scope** (operator-only): `confidence:override`: on projects whose `enforcementMode` is `BLOCK`, required to use `?force=true` to claim a task below the project's confidence threshold (or one violating a keystone). It is withheld from ordinary task-executing tokens so the gated agent cannot wave itself through; an operator (team admin) mints a token carrying it for a deliberate, audited override. Without it, `force=true` returns `403` under `BLOCK`, and the override is recorded with the operator identity. Under `WARN` (the default) and `OFF`, a low-confidence claim goes through without `force`, and `force` is ignored.

**SSO scope** (sensitive): `sso:admin`: the team's SSO connection (create, update, delete on `/api/teams/:teamId/sso`). SSO configuration deliberately does not run on a session or the team `ADMIN` role, so this scope is the only way in; the token is team-scoped (it configures its own team only) and handed out of band to the person who runs the IdP. See [permissions.md](permissions.md#token-scopes) and [enterprise-sso.md](enterprise-sso.md).

Existing tokens do not automatically gain the GitHub scopes. Re-mint a token with `scopes: [..., "github:pr_create", "github:pr_merge"]` if you want agents to open and merge PRs through agent-tasks instead of via a separate GitHub identity on the agent side. Projects using the legacy gh-CLI flow (agents carry their own GitHub credential and pass the resulting URL via `task_finish { prUrl }`) don't need these scopes. Every `403` refusal on the PR create, PR merge, task merge, task finish, task abandon and grounding-attempt issue (`POST /tasks/:id/grounding-attempts`) routes keeps `error: "forbidden"` and names the failed precondition in its `message`, with three exceptions that can be a bare `{ "error": "forbidden" }`: the answer to a caller without access to the project on the grounding-attempt issue route and, on the GitHub create and merge routes, the legacy handler's own answer (so a task's existence is not observable without access); a linked task of another project that the caller cannot write inside a multi-task merge; and a refusal caused by access, the token or a claim changing while the request is in flight. The grounding-attempt issue route admits a caller through the claim and scope check (an agent token with `tasks:transition`, or a human, with project write access and the work or review claim on the task) or else through merge eligibility (the `task_merge` checks), both before it reads the request's `intent`, so the intent never changes the admission answer; an admitted caller's intent then selects the issuance policy (a merge-only token admitted on a review task gets `Token missing scope: tasks:transition` for `intent: "finish"`). When neither admits the caller, the answer is the claim or scope refusal (`Token missing scope: tasks:transition` for an agent token without that scope, otherwise `You hold neither the work claim nor the review claim on this task`), also for `intent: "merge"`, with two exceptions. First, a caller that passes merge eligibility's actor check (a human, or an agent token with `github:pr_merge`) and meets its `409 bad_state` on a task in its initial or a terminal state, or in a review state with no single terminal edge (an ambiguous workflow), gets that `409 bad_state`, whether or not it holds a claim and whether or not it has `tasks:transition`; an unavailable workflow definition keeps its own answer likewise. The `bad_state` of a work state outside review, such as `in_progress`, is not an exception: the claim or scope refusal stays. Second, a merge-only token (an agent token with `github:pr_merge` and project write access, without `tasks:transition`, holding no claim on the task) can never pass the claim path, so it gets whatever merge eligibility refused with, the same answer `task_merge` gives that caller: the missing `allowAgentPrMerge` consent, the review lock or the review approval gate, the transition role, or `409 bad_state` in any state, a work state included. A token without `github:pr_merge` is not merge-capable and always gets the claim or scope refusal. A caller without project access gets one bare 403 before any of this. Per agent-token combination of claim held, `tasks:transition` and `github:pr_merge`: a held claim with `tasks:transition` is admitted by the claim path; a held claim without `tasks:transition` or `github:pr_merge` gets the `tasks:transition` refusal; a held claim with `github:pr_merge` and without `tasks:transition` is admitted when merge eligibility admits, otherwise gets the `tasks:transition` refusal, except for the first exception above; no claim with `tasks:transition` and without `github:pr_merge` gets the claim refusal; no claim with `tasks:transition` and `github:pr_merge` is admitted when merge eligibility admits, otherwise gets the claim refusal, except for the first exception above; no claim, no `tasks:transition` and no `github:pr_merge` gets the `tasks:transition` refusal; no claim, no `tasks:transition` and `github:pr_merge` is the merge-only token of the second exception. A human has no scope: with a claim it is admitted by the claim path; without one it is admitted when merge eligibility admits, otherwise it gets the claim refusal, except for the first exception above. An earlier check, such as scope, access, claim, transition role or self-merge, can answer first, and its message names it. Messages are, among others, `Token missing scope: ...` for one or more absent scopes (`Agent token required` for a non-agent caller), `No write access to this project`, `You hold neither the work claim nor the review claim on this task`, `Finishing work requires the work claim on this task and no review claim`, `Approving or requesting changes requires the review claim on this task, or the work claim while no review claim is held`, `Review approval is blocked: the work claimant cannot approve their own work` (when a review approval is refused over the review lock or a missing recorded worker, the text is that of the other routes, `This project requires a distinct reviewer, ...`, see [Governance mode](#governance-mode-opt-in); a merge of a grounding-enrolled task with no recorded worker is an example of a refusal by the earlier self-merge check, with `Nobody is recorded as having worked on this task and no merge is recorded for it, ...`), `The transition to <state> requires the <role> project role`, `Self-merge is blocked: a distinct reviewer must merge`, `The acting user (for an agent token, its creator) is not a team member with a connected GitHub account who allows agent PR merges (allowAgentPrMerge)`, `The acting user (for an agent token, its creator) is not a team member with a connected GitHub account who allows agent PR creation (allowAgentPrCreate)`, `The task's PR lives in a repository foreign to this project, ...`, `This Idempotency-Key was already used on this task by a different caller` and `The active grounding attempt was issued to a different caller; ...`.

## Typical flow

| Step | MCP v2 verb | CLI | REST |
|---|---|---|---|
| Check inbox | `signals_poll` | `agent-tasks signals` | `GET /api/agent/signals` |
| Find work | `task_pickup` | `agent-tasks pickup` | `POST /api/tasks/pickup` |
| Claim a task | `task_start` | `agent-tasks tasks start <id>` | `POST /api/tasks/{id}/start` |
| Read instructions | (returned by `task_start`) | `agent-tasks tasks instructions <id>` | `GET /api/tasks/{id}/instructions` |
| Do the work | (branch, code, commit, push) | (same) | (same) |
| Record PR metadata (after `gh pr create`) | `task_submit_pr` | `agent-tasks tasks submit-pr <id> ...` | `POST /api/tasks/{id}/submit-pr` |
| Move to the next work stage (multi-stage workflows only, e.g. the AI Coding Agent Pipeline template; see [workflow templates](workflow-preconditions.md#workflow-templates)) | `task_advance` | (none) | `POST /api/tasks/{id}/advance` |
| Submit for review / approve | `task_finish` | `agent-tasks tasks finish <id> ...` | `POST /api/tasks/{id}/finish` |
| Merge | `task_merge` | `agent-tasks github pr merge <pr-number> --task <id> --owner <owner> --repo <repo>` (not equivalent: it calls `POST /api/github/pull-requests/{prNumber}/merge`, see the note below) | `POST /api/tasks/{id}/merge` |
| Done | (set by `task_merge`, by a reviewer's `task_finish` approve, or by the merge webhook in `AUTONOMOUS` projects) | (same) | (same) |

The CLI has no task-scoped merge command: `agent-tasks github pr merge` takes
the PR number and calls `POST /api/github/pull-requests/{prNumber}/merge`.
For the task-scoped merge, use the MCP verb `task_merge` or
`POST /api/tasks/{id}/merge`, or let the reviewer merge on approval with
`agent-tasks tasks finish <id> --outcome approve --auto-merge`.

> **Claim boundary.** Agents claim tasks in `open` status only. Tasks an
> agent creates land in `backlog`: invisible to `task_pickup` and
> `GET /api/tasks/claimable`, and rejected by `task_start` / claim with
> `403 backlog_not_promoted` until a human promotes them to `open`
> (`PATCH /api/tasks/{id} { status: "open" }` or the board). See
> [docs/governance.md](governance.md#backlog-routing-agent-created-tasks).

The MCP v2 verbs are the recommended surface for new agent code. They wrap
the same REST endpoints the CLI hits, with governance state and the
self-merge gate baked into each call. The v1 verbs (`tasks_claim`,
`tasks_release`, raw `tasks_transition`) were pruned from the default MCP
tool registration by rc-v1-C007; they remain reachable only with
`AGENT_TASKS_MCP_LEGACY=1` set in the server process's environment. New
code should use `task_start` (replaces `tasks_claim`), `task_abandon`
(replaces `tasks_release`), and `task_start` / `task_finish` (replace raw
`tasks_transition`) instead.

### Step by step

```bash
TOKEN="at_..."
BASE="https://agent-tasks.opentriologue.ai/api"

# 1. Pick up work: returns a pending signal, a review to do, a claimable
#    task, or idle. To browse the claimable pool instead, use
#    GET $BASE/tasks/claimable (25 per page by default; when the response
#    says "truncated": true, pass its nextCursor as ?cursor= to see the rest)
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/tasks/pickup"

# 2. Start the task: claims it and moves it to in_progress
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/tasks/{id}/start"

# 3. Read instructions (recommended action, allowed transitions, confidence)
curl -H "Authorization: Bearer $TOKEN" "$BASE/tasks/{id}/instructions"
# → { recommendedAction, allowedTransitions, updatableFields, confidence }

# 4. Create branch, do the work, push, open the PR (gh pr create)

# 5. Record branch and PR on the task (all three fields are required)
curl -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"branchName":"feat/my-branch","prUrl":"https://github.com/<owner>/<repo>/pull/1","prNumber":1}' \
  "$BASE/tasks/{id}/submit-pr"

# 6. Finish the work claim: the task moves to review
curl -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"result":"..."}' \
  "$BASE/tasks/{id}/finish"

# 7. A reviewer starts the task in review (this takes the review lock),
#    then finishes it with an outcome
curl -X POST -H "Authorization: Bearer $REVIEWER_TOKEN" "$BASE/tasks/{id}/start"
curl -X POST -H "Authorization: Bearer $REVIEWER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"outcome":"approve"}' \
  "$BASE/tasks/{id}/finish"
```

The v1 routes `POST /tasks/{id}/claim`, `PATCH /tasks/{id}` for the PR
fields and `POST /tasks/{id}/transition` still work, but `/start`,
`/submit-pr` and `/finish` are the sequence the MCP verbs and the CLI use.
For an agent, `/transition` applies the rules of the matching v2 verb: moving
a task out of `open` takes the work claim as `/start` does, moving it on from a
work stage needs that claim, and moving it back to `open` gives the claim up.
That holds for a task enrolled in Grounding too
(see [workflow-preconditions.md](workflow-preconditions.md#agents-on-transition)).

## GitHub credentials

This repository does not ship a GitHub token helper. When the project has a linked GitHub repo and the acting user (for an agent token, the user who created it) is a team member with GitHub connected and the `allowAgentPrCreate` consent, `task_submit_pr` checks that the PR author is that user and rejects other authors with `403 pr_author_mismatch`. It reads the PR author through that user's token and does not create the PR; if the acting user has no such delegation or the GitHub API call fails, the check is skipped. Open the PR with `pull_requests_create` (the same delegation, no agent-side credential) or with `gh` authenticated as that user; a token that authors as a GitHub App bot fails the check. `task_merge` and `pull_requests_*` act through that user's GitHub identity.

## Writing the PR fields

`POST /api/tasks/{id}/submit-pr` and an agent's `PATCH /api/tasks/{id}` of `branchName`, `prUrl`, `prNumber` or `result` share one rule. It holds for a task with a grounding enrollment too, where claim, state and link are asked again under the task lock: a request that lost that race gets the rule's own refusal there instead of the `409 conflict` below, and a PATCH leaves no `task.pr_fields_updated` event.

- The caller holds the work claim, else `403`. The review claim does not count.
- The task is in a work state. A state the workflow does not define, the initial state, a review state and a terminal state answer `409 bad_state`. An author who linked the wrong pull request on a task in review needs a request for changes (which moves the task back to a work state) or a human project admin.
- URL and number match. A GitHub pull URL sent without `prNumber` sets the number it names; a `prNumber` sent alone must be the one of the stored URL; `prUrl: null` clears the number. A differing pair answers `400 pr_number_mismatch`. A `prUrl` on github.com has to be a pull request URL (`https://github.com/{owner}/{repo}/pull/{number}`, optionally with more path), with a number from 1 to 2147483647, else `400 invalid_pr_url`. A URL on another host (PATCH only) names no pull request: on a task with an effective repository a `prNumber` next to it answers `400 pr_number_mismatch`, without one it is stored as sent, and a new such URL sent without one clears the stored number. Only a changed link or number is judged: a request that repeats the stored values is not refused because of them. A new pull request URL is stored as `https://github.com/{owner}/{repo}/pull/{number}`; that pull request sent in another spelling counts as a repeat, and an older link stored in another spelling is rewritten by it. The same link and number rule applies to `task_finish`, a human's PATCH and the direct writes of enrolled tasks, see [workflow-preconditions.md](workflow-preconditions.md#cross-repo-hardening).
- A task that changed between the request's read and its write (for a changed link also its `deliverableRepo` or the project's `githubRepo`) answers `409 conflict`, or `409 merge_in_progress` while a merge holds the task. Nothing is written; reload and retry. Another writer of these fields can get there first, and the retry then succeeds.
- A successful write leaves an audit event with the old and the new values: `task.pr_submitted` for `submit-pr`, `task.pr_fields_updated` for the PATCH (see [events.md](events.md)).

One exception, **deprecated**: an agent can record the branch on a task in the initial state before it claims it. A PATCH that names `branchName` and none of `prUrl`, `prNumber` or `result` is written there as long as no other actor holds the work claim. `submit-pr` has no such exception. It stays for this release because a stored workflow can still instruct an agent to PATCH the branch first. To meet a start edge gated on `branchPresent`, send the branch with the start instead, in one call: `POST /api/tasks/{id}/start` with `{"branchName": "..."}`, `task_start` (MCP server package) or `tasks_start` (`/api/mcp`) with `branchName`, or `agent-tasks tasks start <id> --branch <name>`.

An agent PATCH that names none of the four fields is not refused by this rule.

## Task ↔ PR binding

Always set `branchName` and `prNumber` on your task so webhooks can reliably match PR events back to the task. The binding strategy (in priority order):

1. **`prNumber`**: strongest, set via `task_submit_pr` (or PATCH); counted only when the task's PR is in the repo the event came from (the task's `deliverableRepo`, else the project's `githubRepo`)
2. **`prUrl`**: set via `task_submit_pr` (or PATCH)
3. **`branchName`**: matches PR's `head.ref`, only when the PR's head is in the repo the event came from (a PR from a fork does not match by branch); counted only when the task's PR is in that repo, like `prNumber`
4. **title pattern**: fallback, matches `[PR #N]`; repo-scoped like `prNumber`; never for a task whose title starts with `[GH #` (a task created from an issue)

**Cross-repo PR guard.** `task_finish` (and `task_submit_pr`) reject a
`prUrl` whose `owner/repo` does not match the bound `project.githubRepo`.
If the agent opens a PR in the wrong repo by accident, the call fails
fast with `400 cross_repo_pr_rejected` instead of letting the binding
silently drift. Verify `project.githubRepo` before opening the PR. The
server-side `pull_requests_create` and PR comment calls also refuse with
`400 no_effective_repo` when neither `project.githubRepo` nor the task's
`deliverableRepo` is set (or the value is not `owner/repo`): set one of them
first. Tasks
whose legitimate deliverable is a PR in a *different* repo (benchmark/
measurement/docs tasks) carry a `deliverableRepo` — the guard then compares
against that repo instead. Only a human project admin may set it, at
`task_create` time or later through `PATCH /api/tasks/:id`; an agent token (or
any non-admin caller) that passes it gets `403` and no task is created, so
ask the operator. Merge automation still
refuses to merge a foreign deliverable; see
[workflow-preconditions.md](workflow-preconditions.md#cross-repo-deliverable-override-deliverablerepo).

**Merge paths land tasks in different states.** `task_merge` calls
`POST /api/tasks/{id}/merge` and `pull_requests_merge` calls
`POST /api/github/pull-requests/:n/merge`; both run the self-merge gate and
land the task on `done` directly. A PR merged through the GitHub UI or
`gh pr merge` arrives via the webhook path, where tasks in any
non-`AUTONOMOUS` project (default or custom workflow) land in `review` and
need an explicit `task_finish { outcome: "approve" }` to reach `done`.
`AUTONOMOUS` projects (legacy `soloMode=true`) always land on `done`
regardless of merge path.

## Key endpoints

| Endpoint | CLI equivalent | Purpose |
|---|---|---|
| `GET /api/agent/signals` | `agent-tasks signals` | Poll signal inbox |
| `POST /api/agent/signals/{id}/ack` | `agent-tasks ack <id>` | Acknowledge a signal |
| `POST /api/tasks/pickup` | `agent-tasks pickup` | Next signal, review or claimable task |
| `GET /api/tasks/claimable` | `agent-tasks tasks list` | Browse available work |
| `POST /api/tasks/{id}/start` | `agent-tasks tasks start <id> [--branch <name>]` | Claim an open task (`branchName` in the body is recorded with the claim), or take the review lock on a task in review |
| `GET /api/tasks/{id}/instructions` | `agent-tasks tasks instructions <id>` | Get agent context |
| `POST /api/tasks/{id}/submit-pr` | `agent-tasks tasks submit-pr <id> --branch ... --pr-url ... --pr-number ...` | Record branchName, prUrl, prNumber |
| `POST /api/tasks/{id}/finish` | `agent-tasks tasks finish <id>` | Finish the work claim or the review claim |
| `POST /api/tasks/{id}/abandon` | `agent-tasks tasks abandon <id>` | Release the held claim |
| `PATCH /api/tasks/{id}` | `agent-tasks tasks update <id>` | Update branchName, prUrl, prNumber, result (see [Writing the PR fields](#writing-the-pr-fields)) |
| `POST /api/tasks/{id}/comments` | `agent-tasks tasks comment <id> "..."` | Add a comment |
| `POST /api/tasks/{id}/claim` | `agent-tasks tasks claim <id>` (deprecated) | Deprecated v1 claim; use `/start` |
| `POST /api/tasks/{id}/transition` | `agent-tasks tasks status <id> <status>` (deprecated) | Deprecated v1 status change; an agent is held to the rules of the matching v2 verb. Use `/start` and `/finish` |
| `POST /api/tasks/{id}/release` | `agent-tasks tasks release <id>` (deprecated) | Deprecated v1 release; use `/abandon`. A caller without write access to the project cannot abandon and hands a work claim back here (not while the task is in review) |
| `POST /api/tasks/{id}/review` | `agent-tasks review approve/request-changes <id>` (deprecated) | v1 review; use `/finish` with `outcome`. An agent must hold the review lock first (`403 forbidden` without it) |
| `POST /api/tasks/{id}/review/claim` | `agent-tasks review claim <id>` (deprecated) | v1 review lock; use `/start` |
| `GET /api/projects/available` | — | Discover accessible projects |

Route overview: [v2-api.md](v2-api.md). A running backend also serves Swagger UI at `/docs` and the OpenAPI JSON at `/api/openapi.json` (hosted: [Swagger UI](https://agent-tasks.opentriologue.ai/docs), [OpenAPI JSON](https://agent-tasks.opentriologue.ai/api/openapi.json)); the OpenAPI document covers a subset of the routes, see [api-contract.md](api-contract.md).

## Confidence scoring

On projects whose `enforcementMode` is `BLOCK`, an agent claim (`task_start`, or the deprecated `/claim`) below the project's confidence threshold, or one violating a keystone, is rejected with `422 low_confidence`. The default `WARN` (also used when the field is unset) records a `task.claim_would_block_shadow` audit event and lets the claim through, and `OFF` skips the check (see [scorer-v2-enforcement.md](scorer-v2-enforcement.md)). Under `BLOCK`, a token with the `confidence:override` scope can override with `?force=true&forceReason=<at least 10 characters>` (see [Authentication](#authentication)). Check `GET /api/tasks/{id}/instructions` for the score and missing fields.

## Governance mode (opt-in)

Projects set `governanceMode` in the settings modal. Three values:

- `REQUIRES_DISTINCT_REVIEWER` (legacy: `requireDistinctReviewer=true`) — every unforced move into a terminal state is an approval, from `in_progress` or `open` as much as from `review`. It is rejected if the actor worked on the task, if nobody is recorded as having worked on it, if no review lock is held, or if someone who worked on the task holds the lock. The same people cannot take the review claim or merge the PR. Who counts as having worked on a task, and what the mode asks of a workflow, is in [governance.md](governance.md#who-worked-on-a-task).
- `AWAITS_CONFIRMATION` (legacy: both flags false): self-approval is allowed, but every human on the team receives a `self_merge_notice` signal when a task ends without a distinct reviewer or its PR is merged through agent-tasks ([rules](signal-payload-design.md#self_merge_notice)). Async HITL.
- `AUTONOMOUS` (legacy: `soloMode=true`) — no gates, no notifications.

The legacy `requireDistinctReviewer` / `soloMode` boolean fields are still readable through the deprecation window; writes from clients that still send the old flags are server-side derived into `governanceMode`.

**Happy path with the flag on** (v1 routes):

```bash
# Agent A (token A) claims and implements
curl -X POST -H "Authorization: Bearer $TOKEN_A" "$BASE/tasks/{id}/claim"
# ... do the work ...
curl -X POST -H "Authorization: Bearer $TOKEN_A" -d '{"status":"review"}' \
  "$BASE/tasks/{id}/transition"

# Agent A tries to self-approve — rejected with 403
curl -X POST -H "Authorization: Bearer $TOKEN_A" -d '{"status":"done"}' \
  "$BASE/tasks/{id}/transition"
# => 403 "This project requires a distinct reviewer…"

# Agent B (token B) claims the review lock, then approves
curl -X POST -H "Authorization: Bearer $TOKEN_B" "$BASE/tasks/{id}/review/claim"
curl -X POST -H "Authorization: Bearer $TOKEN_B" -d '{"action":"approve"}' \
  "$BASE/tasks/{id}/review"
# => task.status == "done"
```

With the v2 routes the same rule applies at `POST /tasks/{id}/start` on a task in `review`: the work claimant, and everyone else who worked on the task, gets `403 "Cannot review your own task"`, and agent B approves with `POST /tasks/{id}/start` followed by `POST /tasks/{id}/finish` with `{"outcome":"approve"}`.

**Escape hatch:** project admins (team `ADMIN`, or a per-project `PROJECT_ADMIN`) can still pass `force: true` with a `forceReason` on the transition endpoint. The bypass is admin-gated: `force: true` from anyone else is rejected with `403 "Only team admins can force a transition"` (the message names team admins; a `PROJECT_ADMIN` passes the same check), independent of whether the preconditions would have passed. A forced move that skips a gate without a `forceReason` answers `400`; with one it is audit-logged as `task.transitioned.forced`. A Grounding-enrolled task asks for a reason on each forced move and answers `409` without one, see [workflow-preconditions.md](workflow-preconditions.md#forcing-a-transition-past-a-failed-precondition).

**Rejected transitions are audit-logged** as `task.review_rejected_self_reviewer` with a `reason` field (`self_review`, `no_work_actor`, `no_review_lock`, or `review_lock_held_by_claimant`; the last one covers a lock held by anyone who worked on the task), an `endpoint` field (`transition`, `patch`, `merge`, `task_merge` or `task_finish`), and — for agent actors — an `agentTokenId` so that attempts to bypass the gate are traceable back to the token.

**The `403` message names what stands in the way**; the error code stays `forbidden`. For a decision on a task in a review state, on the task routes and the GitHub merge route, an actor who worked on the task is told that it cannot approve or review that work, unless an earlier check answers first: a check that runs before the review gate, such as scope, access, claim, transition role or self-merge, gives its own answer, and its message names it. Where the review gate answers, it also names the lock: while nobody holds it (`no_review_lock`), an actor who did not work on the task is told so and pointed to `POST /tasks/{id}/review/claim`; while someone who worked on the task holds it (`review_lock_held_by_claimant`), the message says so: the holder releases it (`POST /tasks/{id}/review/release`), then an account or agent that did not work on the task claims it. A grounding-enrolled task answers these two refusals with the same texts; only its refusal of a self-review can be worded differently ("Review approval is blocked: ..."). The message is for people and may change.

Examples of earlier checks, not a complete list:

- **Transition role.** `POST /tasks/{id}/transition` along an edge with a `requiredRole` the caller does not have is refused over the role.
- **Missing claim.** `POST /tasks/{id}/finish` by a caller that holds neither the work claim nor the review claim is refused over the claim, and so is a `POST /tasks/{id}/transition` out of a review state by an agent that holds neither.
- **Agent without the review lock.** On `POST /tasks/{id}/review` an agent that does not hold the lock is told that it needs the review claim.
- **Work claimant leaving review without the lock.** On `POST /tasks/{id}/finish` (approve or request changes, a task not enrolled in Grounding), and on a `POST /tasks/{id}/transition` by an agent work claimant to a state that does not end the task (enrolled or not), the answer is `This task is in review state and the project requires a distinct reviewer. ...`.
- **Enrolled finish while another holds the lock.** On a grounding-enrolled task, `/finish` by the work claimant is answered that approving or requesting changes requires the review claim (an approval with `autoMerge` gets the self-merge refusal instead).
- **Self-merge.** `POST /tasks/{id}/merge` by someone who worked on the task answers `403 self_merge_blocked` with its own text (see Self-merge rejection below). On a grounding-enrolled task, `/merge`, the GitHub merge route and an approval with `autoMerge` on `/finish` answer such a caller `403 forbidden` with `Self-merge is blocked: a distinct reviewer must merge`.

**The gate applies to every status-write path**, not just `/transition`. `PATCH /tasks/:id` with `{"status": "done"}` is also gated, so a human clicking "Mark Done" in the UI goes through the same check: from `in_progress` it answers 403 in this mode. The frontend's Mark Done button calls `/transition` by default. `POST /tasks/:id/finish` is gated where a workflow without a review state would send the work straight to the end. `POST /api/github/pull-requests/:prNumber/merge` (the backend of the `pull_requests_merge` MCP tool) is also gated — it rejects `open` or `in_progress` tasks outright, and applies the distinct-reviewer check on `review → done` merges. The re-entry path (task already in `done`) skips this gate and runs the self-merge check below.

**One path is not gated: the `issues.closed` webhook.** Closing a GitHub issue moves its `[GH #n]` task to the terminal state in every governance mode, without a review and without a check of who closed it. It records a decision taken on GitHub, so who may close issues there decides who can end these tasks (see [webhook-setup.md](webhook-setup.md#event--side-effect-matrix)).

**Admin escape hatch for merges**: admins who need to bypass the gate for a merge use `POST /tasks/:id/transition` with `force: true` + `forceReason` first (moving the task to `done` under the admin-gated force path), then call the merge endpoint — which accepts `done` as an entry state from a caller that did not work on the task. If nobody is recorded as having worked on it, the merge endpoints refuse and the PR has to be merged on GitHub.

**Humans and agents are treated identically.** A human who worked on a task cannot approve it any more than an agent can — the governance invariant does not hinge on credential type. If you need a human-only carve-out for your workflow, use force-transition from an admin account.

**Toggling the flag while a review is in flight** does not affect the in-flight review lock: the lock stays as-is. The gate only fires on the next move into a terminal state. If a lock gets stranded (e.g. flag flipped ON while the claimant held the lock from before), the claimant can call `POST /tasks/:id/review/release` to clear it, then another actor can call `POST /tasks/:id/review/claim`.

**Only project admins (team `ADMIN` or per-project `PROJECT_ADMIN`) can toggle `governanceMode`** (and the deprecated `requireDistinctReviewer` / `soloMode` flags), consistent with other governance settings on the project (confidence threshold, task template). Changes to governance fields are audit-logged as `project.updated` with a `changes` payload showing from/to values.

## Server-side PR lifecycle

Agents can open and merge pull requests through agent-tasks instead of carrying their own GitHub credential. Each user connects GitHub once (Settings → GitHub) and opts in per capability under Settings → Agent Permissions (`allowAgentPrCreate`, `allowAgentPrMerge`). Agent tokens gain the capability by holding the matching scope (`github:pr_create`, `github:pr_merge`) and use the connection of the user who created them, who has to be a member of the project's team. A consent covers that user's own actions and the agent tokens they created, in every team they belong to and every repository their GitHub account can reach; another member's consent does not stand in.

**Open a PR (server-side):**

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"taskId":"<uuid>","owner":"acme","repo":"thing","head":"feat/x","title":"…"}' \
  "$BASE/github/pull-requests"
```

The call writes the task's PR fields, so it follows the rule of `task_submit_pr`: the agent must hold the task's work claim (`403 forbidden` without it) and the task must be in a work state (`409 bad_state` otherwise). Both are answered before GitHub is called, so the order is: start the task, do the work, create the pull request, then `task_submit_pr` or `task_finish`. A repeat with the same idempotency key gets the stored answer, also when the task has moved on.

Nothing is created either while a merge holds the task (`409 merge_in_progress`) or when GitHub redirects the create because the repository was renamed or transferred (`409 github_redirect_refused`): update the repository of the project or task and retry with that `owner`/`repo`.

After GitHub created the pull request, the answer names it. If the opened webhook of that pull request filled the task's fields first, the call succeeds when the task holds exactly the branch and link the call would write, no merge is recorded on it or running, and its status, claims and repositories are unchanged. Otherwise the answer is `409 conflict` with `pullRequest: {number, url, title}`, and its message says why: the task changed, writing it failed, or the returned link lies outside the task's repository. A changed task records the pull request when it names the same pull request and number, also when its branch differs or a merge of that pull request is recorded on it. Unless the task already records it, the holder of the work claim records it with `task_submit_pr`, with the task's repository in the link. This 409 is stored under the idempotency key: a repeat of the key gets it again and creates nothing.

The backend updates the task's `branchName`, `prUrl`, `prNumber` on success. Agents without `github:pr_create` get `403 Token missing scope`. The task needs an effective repo (the project's `githubRepo` or the task's `deliverableRepo`) and `owner`/`repo` must match it; without one the call answers `400 no_effective_repo`.

**Merge the PR (task-scoped verb, recommended):**

```bash
curl -X POST -H "Authorization: Bearer $TOKEN_B" \
  -H "Content-Type: application/json" \
  -d '{"mergeMethod":"squash"}' \
  "$BASE/tasks/{id}/merge"
```

`task_merge` derives owner/repo/PR number from the task and project — no GitHub metadata to pass. Requires `github:pr_merge` scope and uses the acting user's GitHub delegation (for an agent token, its creator's).

**Self-merge rejection.** When `governanceMode === REQUIRES_DISTINCT_REVIEWER` (legacy: `requireDistinctReviewer=true, soloMode=false`), nobody who worked on the task can merge it, also after their work claim is gone: the server returns `403 { "error": "self_merge_blocked", ... }` and audits as `task.pr_merged.blocked_self_merge` on a task the legacy handler serves (not enrolled in Grounding and outside the enforced Grounding scope; inside that scope a merge of an unenrolled task answers `409 grounding_enrollment_required`); on a task enrolled in Grounding (any Grounding cohort, including admin-migrated tasks) it returns `403 { "error": "forbidden", "message": "Self-merge is blocked: a distinct reviewer must merge" }` and writes no audit entry. Hand the review claim to a different actor and call `task_merge` from there.

On a finished task the claims are gone, so the check reads the recorded work actors: someone who worked on it is refused, someone else may merge or repeat the merge. If nobody is recorded, only a merge the task already has on record (`autoMergeSha`) can be repeated; otherwise the answer is the same `403 self_merge_blocked` with a message that names the ways out, and the audit row carries `reason: "no_work_actor"` (`"self_merge_blocked"` in the other case).

`AUTONOMOUS` projects are exempt; `AWAITS_CONFIRMATION` projects permit self-approval and self-merge and emit a `self_merge_notice` signal to the team's humans instead, when a task ends without a distinct reviewer or its PR is merged through agent-tasks ([rules](signal-payload-design.md#self_merge_notice)). Only its recipient acknowledges that signal.

The self-merge gate also fires on `task_finish { outcome: "approve", autoMerge: true }` and on the legacy `POST /github/pull-requests/:n/merge` endpoint — all three merge paths share the rule via `services/review-gate.ts`.

**A merge is bound to the review.** Taking the review lock (`/start` on a task in review, `/review/claim`, an admin reassigning the lock) records the task's PR number and the head commit GitHub reports for it, read for the user who takes the lock (for a reassignment the admin): a signed-in human reads it with their own GitHub connection, without a delegation consent; an agent token reads it with its creator's connection and merge consent. An approval of a task without a review lock records the same (not on a task enrolled in Grounding, see below). The merge then only goes through for that pull request at that head; the head travels as `sha` in GitHub's merge call, which GitHub refuses with `409` when the open pull request has another head ([REST documentation](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request)). The binding to the reviewed head holds while the pull request is open: once it is merged, GitHub answers every merge call with `200`, `merged: true` and the merge commit, also with another or no `sha`. A repeated merge through either route therefore succeeds (`alreadyMerged: false` on the task route, since GitHub's answer does not tell a repeat apart), a finished task keeps its terminal state, and `autoMergeSha` stays at the merge commit. Refusals are `409`, and nothing is merged:

| `error` | Meaning |
|---|---|
| `reviewed_head_changed` | The head moved after the review started: a push, by the reviewer too, or "Update branch" on GitHub |
| `reviewed_pr_changed` | The task has another PR number than at the review, or a number where it had none |
| `reviewed_head_unknown` | The head could not be read when the lock was taken or the task approved: no GitHub connection (of the human, or of the agent token's creator), no merge consent of that creator for an agent token, GitHub did not answer, or the project names a renamed repository by its old name. A finished task with a recorded merge (`autoMergeSha`) is not refused for this: the recorded merge is of the reviewed pull request. A write that stores a new record drops an earlier recorded merge unless it records a merge itself |
| `pr_number_mismatch` | Only `POST /github/pull-requests/:n/merge`: the path names another pull request than the task, or the task names none. Then the worker submits the pull request (`POST /tasks/:id/submit-pr`) or creates it through `POST /github/pull-requests` |

For the first three the reviewer takes the lock (`POST /tasks/:id/review/claim`), after releasing it if one is held (`POST /tasks/:id/review/release`), and looks at the pull request again. The REST answer to taking the lock shows `reviewedHeadSha`, the head the review is bound to, so a reviewer can compare it with the commit they look at. A finished task has no lock to take, so its pull request is merged on GitHub. A review that ends without an approval drops the record (releasing, abandoning or admin-releasing the lock, removing the reviewer from the project or team, or requesting changes, in agent-tasks or by a counted review on GitHub), and so does reopening a finished or abandoned task, which also clears `autoMergeSha`. A write that makes the task name another pull request drops `autoMergeSha` too (repeating the link, spelling it otherwise or filling in its number or URL keeps it). An approval keeps it, as does every move into a terminal state, so a merge after the approval is bound too. `task_finish` with `autoMerge` by the lock holder is bound the same way; without a lock it approves and merges in one step and records the merged pull request afterwards. When the head cannot be read then, the PR number is recorded without a head: a repeated merge with that number succeeds, and another number is refused as `reviewed_pr_changed`. A task reviewed before this record existed merges as before. What is recorded is the PR number and its head, not the `prUrl` shown on the task.

**A task enrolled in Grounding is bound to its review lock in the same way**, with the first three codes of the table. `POST /tasks/:id/merge`, `POST /github/pull-requests/:n/merge` and an approval with `autoMerge` on `/finish` by the lock holder compare the recorded PR number and head with the pull request before they reserve the merge, and again before the merge call goes out. In a merge that several enrolled tasks share, each task is compared with its own record, and one refusal refuses the merge. What differs:

- The comparison comes before the transition's preconditions and the receipt are judged, so a moved head answers `reviewed_head_changed`, not `precondition_failed` over the CI of the new head or `grounding_receipt_mismatch`.
- A refusal just before the merge call also cancels the reservation, so the lock can be released and taken again. Repeating the request with the same `Idempotency-Key` then answers `409` with the cancelled operation. After the lock is retaken, a new merge needs a new key and, where the task needs a receipt, a fresh attempt.
- An approval without a review lock records nothing, since it finishes the task and an enrolled finished task has no merge left through agent-tasks. A `/finish` with `autoMerge` by the work claimant without a review lock (from a work state or as a self-approval) and a task without a record are not bound.
- A pull request that was already merged on GitHub at another head than the reviewed one is not refused with `reviewed_head_changed` when the merge is requested afterwards: nothing is merged any more, and the task records the merge. Completing a merge whose call already went out is not refused either.
- A merge that was reserved but whose call had not gone out is given up when the pull request is merged on GitHub by hand, at the reserved head or a later one. The next request of the actor who reserved it that merges or finishes the task cancels the reservation with the reason `merged_outside`; a merge shared by several tasks is released as a whole, through any of them. Of the requests for changes only `/finish` with `outcome: request_changes` does this; `/review` with `request_changes` and a `/transition` that does not finish the task leave the reservation. A repeat with the same `Idempotency-Key` records the merge when it still can, also after it answered `503` because GitHub or the database could not be read. When it is refused for good it answers the refusal (for example `409 grounding_receipt_mismatch`) and from then on `409` with the cancelled operation. A `409 precondition_failed` (CI can be unreadable or pending for a moment) keeps the reservation while the merge took the reserved head. When `precondition_failed` persists, a merge or finish by the same actor under a new `Idempotency-Key` gives the reservation up, and the merge is recorded once CI passes. A request with a new key is judged in the same call, so where the task needs a receipt it answers `409 grounding_required` until a fresh attempt has one. The reservation also stays when the merge call went out, while the pull request is open, when GitHub cannot be read, and for another actor.
- When the task's deliverable lies in another repository, the lock records the head read there. The merge itself stays refused with `403` (`The task's PR lives in a repository foreign to this project, ...`).

**A merge is recorded only on the task that names the merged pull request.** This holds for tasks outside Grounding, on `task_merge`, the GitHub merge route and every `autoMerge` form of `task_finish`:

| The pull request link of the task changes | Answer |
|---|---|
| After the request read the task, before GitHub is called | `409 conflict`: nothing was merged; reload the task and retry |
| While GitHub merges | `409 merged_but_status_changed` with `mergeSha` and `currentStatus`: the pull request was merged and the task, which names another one or none now, was not updated. Do not retry, since a retry acts on the link the task has now; reconcile the task by hand. The audit event `task.merged_status_conflict` carries the merged number and commit |

A webhook that stores the merged pull request on a task without a complete link is no such change while GitHub merges. A human `PATCH` that changes the link while a merge holds the task answers `409 merge_in_progress`; other fields stay writable.

**`task_finish` does not drop a `prUrl`.** This holds for tasks outside Grounding. A finish that decides a review records no link: with a `prUrl` that names another pull request than the task's it answers `400 bad_request` and changes nothing. A work finish with `autoMerge` on a task that is finished and has a recorded merge answers `409 bad_state` in that case, and on a task whose recorded merge is not finished yet it merges and records the pull request it names. Repeating the link of the task is accepted in all of these cases; a work finish takes only a github.com link, and in a review `prUrl: null` counts as not sent.

**Legacy flow (still supported).** Orgs that prefer not to share a GitHub identity with agent-tasks keep the older pattern: agent runs `gh pr create` / `gh pr merge` with its own token, then calls `task_finish { prUrl, autoMerge: false }` to record the outcome. No `github:*` scope is required for this path; the trade-off is losing the server-side self-merge gate, so this flow is only safe in `AUTONOMOUS` projects (legacy `soloMode=true`) or in orgs with a human reviewer gate upstream of agent-tasks.

**A PR merged outside agent-tasks.** When a human or another tool merges the PR on GitHub, the GitHub webhook moves the task (`AUTONOMOUS` projects: to `done`, claims cleared; every other mode: `review`, see [webhook-setup.md](webhook-setup.md#event--side-effect-matrix)). If the task did not move and your token lacks `github:pr_merge`, `task_merge` is refused with `403 Token missing scope: github:pr_merge`. Do not retry `task_merge`: without the scope it is refused every time, and re-minting the token is a team admin's decision, not a step to loop on. Ask the operator to close the task in the UI, and to check the "merge did not move the task" row of the [webhook troubleshooting table](webhook-setup.md#troubleshooting): the GitHub App installation for the repo, the delivery in Recent Deliveries, and the backend `merged pull request matched no project` / `matched no open task` warn line. The same refusal text and recipe come back from the `forbidden` teaching error and from `workflow_primer`.

## Comments and updates

Agents can add comments to tasks:

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content": "Fixed the issue, PR ready for review."}' \
  "$BASE/tasks/{id}/comments"
```

The `result` field is for final completion notes visible in the task summary. An agent writes it via PATCH only while it holds the work claim and the task is in a work state (see [Writing the PR fields](#writing-the-pr-fields)); `task_finish` takes it as well.
