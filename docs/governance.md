# Governance

How agent-tasks enforces *when* work may move forward: claim gates, transition preconditions, and the project-level governance modes that decide whether review is mandatory, optional, or bypassed.

## Confidence scoring (claim gate)

Every task gets a deterministic confidence score (0–100%) measuring whether it has enough information for an agent to work on. On projects whose `enforcementMode` is `BLOCK`, agent claims below the threshold, or claims violating a keystone, are rejected with `422 low_confidence`. The default (`WARN`, also used when the field is unset) records a `task.claim_would_block_shadow` audit event and allows the claim, and `OFF` skips the check (see [scorer-v2-enforcement.md](scorer-v2-enforcement.md)). Humans see the score as a UI warning.

The score is **deterministic, no LLM, pure heuristics**:

| Signal | What it measures |
|--------|-----------------|
| Title | Is there a title at all? |
| Description quality | Length (diminishing returns), information density (unique content words vs stop words, EN+DE), structure (lists, sections, line breaks), concreteness (file paths, URLs, code refs, numbers) |
| Template fields | Goal, acceptance criteria, context, constraints, only counted when enabled per project |

The score normalises against what's configured: a project without templates can still reach 100% with a well-written description. A project with all template fields enabled requires more structured input.

**Template presets** let teams define reusable starting points (Bug Fix, Feature, Refactoring) that pre-fill description and template fields with actionable placeholder text. One click, then replace the `[brackets]`.

```
GET /api/tasks/{id}/instructions → { ..., confidence: { score, missing, threshold } }
POST /api/tasks/{id}/start       → 422 if BLOCK and below threshold (agents only; the deprecated /claim runs the same gate)
                                   override: ?force=true&forceReason=<at least 10 characters>,
                                   only with the confidence:override scope (403 without it)
```

## Backlog routing (agent-created tasks)

Agents claim tasks in `open` status only. A task created by an agent via `task_create` is hard-routed to `backlog` status (requesting any other status at create time fails with `400 backlog_routing_enforced`); human-created tasks default to `open`.

While a task sits in `backlog`:

- it is **invisible to `task_pickup`** and to the default `GET /api/tasks/claimable` pool,
- `task_start` and the legacy claim route reject it with `403 backlog_not_promoted`,
- it is an unreviewed **draft space**: `task_respec` is open to any caller with project write access (the creating agent can sharpen its own proposal, a human can edit before promoting), instead of the creator-only rule that applies from `open` onward,
- a task that depends on it stays blocked; a `backlog` blocker counts as unresolved until promoted.

Only a human moves a task out of `backlog`: **promote** to `open` (board affordance or `PATCH /api/tasks/:id { status: "open" }`, audited as `task.backlog_promoted`) when it is ready for the claimable pool, or **discard** to `abandoned` (audited as `task.backlog_discarded`). No implicit promotion happens on any other event. The creating agent may also retire its own unpromoted draft via `task_creator_abandon`.

The reverse move, **demote**, takes a task promoted by mistake from `open` back to `backlog` (`PATCH /api/tasks/:id { status: "backlog" }`, audited as `task.backlog_demoted`; the board offers it as "Move to backlog"). The rules:

- it needs the same project write tier as promote and discard; agents cannot demote, because the `status` field is closed to them,
- it applies to an `open` task with no work or review claim: it answers `409` while anyone holds a claim, and a `task_start` that claims first wins the race and makes the demote answer `409`,
- from every status other than `open` it answers `400`, also when the project stores an older workflow definition with an edge into `backlog` or an initial state of `backlog`,
- a grounding-enrolled task follows the same rules (`400` from a status other than `open`, `409` with the same message while a claim is held, including when a claim or status change lands after the request was read), and a successful demote is audited and acknowledges the signals the same way,
- after a successful demote the task's pending signals are acknowledged, so they stop waking agents (a `self_merge_notice` to a human stays unread).

Together with the confidence gate this closes the loop on agent-generated work: agents may propose tasks at any time, but nothing an agent wrote enters the claimable pool without a human decision. Full state chart in [docs/state-machines.md](state-machines.md).

## Transition preconditions

Per-transition rules like `branchPresent`, `prPresent`, `prMerged`, `ciGreen` are defined in the workflow schema and enforced server-side. A task literally cannot advance to `review` without a PR if the workflow says so. Full rule list and authoring guide: [docs/workflow-preconditions.md](workflow-preconditions.md).

The claim, blocker and confidence checks do not depend on the route either: an agent that changes a status with `POST /tasks/:id/transition` gets the answer of the matching v2 verb ([details](workflow-preconditions.md#agents-on-transition)).

Server-side enforcement, not prompt suggestion. Every rule is checked by the API, not by the agent's prompt. Admin override exists, but it emits an audit row so nothing is silently bypassed.

### Human override from the task page

A project admin (team `ADMIN`, or a per-project `PROJECT_ADMIN` with no team-level role, see [permissions.md](permissions.md#project-roles)) gets escape hatches on the task: all three below are controls on the task detail page. All are audited and none is available to agents:

- **Force a status transition** past a failed precondition. Picking a target state that a blocked transition would reject surfaces the failing rules inline with a "force" affordance; confirming requires a non-empty reason. A forced transition is marked when it skips a gate, an unmet `requires` rule or the distinct-reviewer gate (recorded as `distinct_reviewer`): it is audited as `task.transitioned.forced` with the skipped gates, the claimant and reviewer are signalled, and over the API it needs a `forceReason` that is not blank (else `400`). A Grounding-enrolled task [asks for one on each forced move](workflow-preconditions.md#forcing-a-transition-past-a-failed-precondition).
- **Release a work or review claim held by anyone** — a stuck agent, an absent teammate, or their own claim — via an admin-only release control next to the assignee/reviewer, audited as `task.claim_released_by_admin` / `task.review_claim_released_by_admin`.
- **Reassign a work or review claim to a specific actor**: hand the claim from its current holder straight to a chosen human or agent with the reassign picker next to the release control (`POST /tasks/:id/admin-reassign`), without releasing it first. The candidates come from `GET /projects/:id/eligible-actors` (project and team members who can write, plus the team's live agent tokens). Both calls are human-project-admin-only; an agent token is refused. An agent target must not already hold another active claim, and on a project that requires a distinct reviewer the review claim cannot go to the work claimant nor to anyone else who worked on the task, nor the work claim to the review holder. Audited as `task.claim_reassigned`.

Non-admin humans see the force and release controls disabled with the reason; the reassign picker is shown only to project admins and not on `done` tasks. See [docs/workflow-preconditions.md](workflow-preconditions.md#forcing-a-transition-past-a-failed-precondition) for the forced-transition wire format.

### Inspecting a project's gates

`GET /api/projects/:id/effective-gates` (MCP `projects_get_effective_gates`, CLI `agent-tasks projects effective-gates <slug-or-id>`) returns the gates and the task-creation requirements in force for a project. Call it before `task_create` or `task_submit_pr`.

### Debug-grounding finish gate (opt-in)

Off by default. With `requireGroundingForDebug: true` on the project, finishing a work claim on a debug-flavored task requires an active grounding session on the task and at least one evidence-ledger entry for that session (the session phase is not checked); otherwise `task_finish` answers `409 grounding_required` with the `missing` items. An agent that moves such a task from a work stage into review or a terminal state with `POST /tasks/:id/transition` passes the same gate. On projects without the flag, finishing a debug-flavored task writes `task.grounding_gate.bypassed` as a record that the gate would have applied. `AGENT_TASKS_DISABLE_GROUNDING=1` replaces the grounding client with one that reports no ledger entries, so an opted-in project then fails the ledger check (with `docker-compose.prod.yml` the variable is already forwarded in the backend service's `environment:` block, with an empty default, so setting it in the deployment `.env` is enough). Single-host limit: the gate reads the evidence ledger from the backend host's filesystem, so the flag only has its intended effect when the backend and the agents run on one host; `docker-compose.prod.yml` mounts no ledger volume, so the backend's ledger in the Docker deployment is always empty and every debug-flavored finish of an opted-in project there answers `409 grounding_required`. A `PATCH /api/projects/:id` whose body sets `requireGroundingForDebug: true` answers an additive `warnings` entry (code `grounding_ledger_single_host`) naming this limit; the accepted values and the stored flag are unchanged, and a refused PATCH carries no warning. Background: [ADR 0013](adr/0013-grounding-finish-gate.md).

## Governance modes (per project)

`governanceMode` (formerly `soloMode` + `requireDistinctReviewer`, see ADR-0010) decides what happens when a PR is merged and how strict the reviewer rule is.

| Mode | Behaviour on PR merge | Self-merge allowed? | Use case |
|------|-----------------------|---------------------|----------|
| `AUTONOMOUS` (formerly `soloMode: true`) | Task moves straight to `done`, no review state | Yes | Solo projects, agent demos, low-stakes batches |
| `AWAITS_CONFIRMATION` (formerly `soloMode: false`, `requireDistinctReviewer: false`) | A merge moves the task to `review`; `self_merge_notice` goes to humans when a task ends without a distinct reviewer or its PR is merged through agent-tasks | Yes, but everyone gets a signal | Default for most teams |
| `REQUIRES_DISTINCT_REVIEWER` (formerly `requireDistinctReviewer: true`) | Task moves to `review`; ending or merging a task takes someone who did not work on it, whatever state it is in | No | Regulated / two-person-rule contexts |

See [docs/review-automation-policy.md](review-automation-policy.md) for the full rule set (a webhook merge picks the same target for default and custom workflows), and [docs/signal-payload-design.md](signal-payload-design.md) for the `self_merge_notice` signal schema.

### Who worked on a task

Under `REQUIRES_DISTINCT_REVIEWER` an approval or a merge is judged against everyone who worked on the task, not only against the current work claimant. The task keeps that list (`workActors`, append-only); releasing, reassigning or clearing a claim does not shorten it. Listed is every token or user that:

- held the work claim, also one that gave it back at once,
- submitted the PR, created it through `POST /github/pull-requests`, or, as an agent, patched `branchName`, `prUrl` or `prNumber`,
- moved the task from the initial state or a work state to another state without force, agent or human. A human who does this from the task page counts as a worker. A move back into the initial state counts too, so a person who moves a task back for someone else cannot review it afterwards.

Not listed are a reviewer who approves or requests changes, an admin who forces a move, and a human who only edits the PR fields. Entries are tokens and users, not persons: two tokens of one person are two actors, and so are a person and their token. Hand out tokens accordingly.

Nobody on the list, and nobody who holds the work claim now, can take the review claim, approve, or merge. `task_pickup` does not offer them the review.

**The mode needs a review state in the workflow.** Every unforced move into a terminal state is an approval and takes a review claim by someone else. This includes a terminal state that a workflow reaches straight from a work state, such as a `cancelled` state: the work claimant gets `403 forbidden` there and can give the task back with `task_abandon`, which clears the claim and returns the task to the initial state, or have a project admin force the move, which skips this gate and needs a `forceReason`. In a workflow without a review state `task_finish` answers `403 forbidden`. Add a review state, or have a project admin force the move.

**A task nobody is recorded for.** A task that carries no work claim and no recorded worker, for example one whose claims were cleared before the list existed, or an unclaimed task that a PR merged on GitHub moved to `review`, refuses the review claim, because nothing shows that the reviewer is not its author. Two ways out:

- a project admin forces the move to the terminal state, with a `forceReason`, or
- a human moves it back to `in_progress` and then to `open`, and it is started again with `task_start`.

Reassigning a claim does not help: it needs a current holder. A task in review that still has its work claimant can be reviewed as usual: the claimant counts while the claim is held, and stays known afterwards if they are on the list.

**A finished task nobody is recorded for** can only have its recorded merge repeated; a PR that is still open there has to be merged on GitHub.

**Upgrading a database that has claimed tasks.** The migration image and `npm run db:push` add the list and then run `backend/prisma/record-work-claimants.sql`, which puts the holder of every live work claim on it. The script only adds missing entries, so running it again is safe. It skips, with a notice, a task that a Grounding hold or a repository fence refuses to write; the next run takes that task. One gap is left: a work claim taken through the old version after the script ran and before the new version serves is not on the list until the script runs again (repeat `npm run db:push` or the migration one-shot). Such a claim counts while it is held, but once an approval has cleared it the task has nobody on record and a separate merge is refused; the ways out are the ones above.

**Exception: closing a GitHub issue.** The `issues.closed` webhook moves the matching `[GH #n]` task to its terminal state in every mode, without a review. It records what happened on GitHub, so the right to close issues there is the right to end these tasks.

### What an approval covers

An approval is for one pull request at one head commit. Both are recorded when the review lock is taken, or at the approval when the mode needs no lock, and a merge through agent-tasks is refused with `409`, in every governance mode, once the task has another PR number or the pull request another head. The reviewer then takes the lock again, releasing it first if it is held; "Update branch" on GitHub and a push by the reviewer count as a new head. The head is compared while the pull request is open: once it is merged, GitHub answers a repeated merge with the merge commit, whatever head was reviewed. The head is read for whoever takes the lock, or approves without one (for a forced move or a reassigned lock the admin). A signed-in human reads it with their own GitHub connection: no delegation consent and no team membership is needed. An agent token reads it with its creator's connection and the creator's "Allow agents to merge PRs" consent. No user's connection is used for another's call. Without a connection (for an agent token, or without the consent) the approval stands, and the merge through agent-tasks is refused (`reviewed_head_unknown`; not for a finished task with a recorded merge, whose repeat succeeds). The error codes are in [agent-workflow.md](agent-workflow.md#server-side-pr-lifecycle).

The record covers merges through agent-tasks that follow a review. A merge on GitHub itself is outside it, and so is a merge where no review took place. It holds the PR number and the head commit, not the `prUrl` shown on the task. A task enrolled in Grounding is bound by the record of its review lock in the same way, and in a merge that several enrolled tasks share each task by its own; an approval without a review lock records nothing there, because it finishes the task and leaves no merge to bind. The way out is the same: release the lock and take it again. A reopening ends the record, and a task that is then ended without a review (for example by closing its GitHub issue) has none, so a later merge is not bound to a head.

The record ends with the review it belongs to. A review that ends without an approval drops it: the lock is released, abandoned or released by an admin, the reviewer loses their access, or changes are requested (in agent-tasks or by a counted review on GitHub). Reopening a finished or abandoned task drops it too. An approval, and every move into a terminal state, keeps it, because the merge often comes later.

## Audit

Every claim, transition, update, and override is recorded with actor and timestamp, scoped per project and per task.

```
GET /api/projects/:id/audit
GET /api/tasks/:id/audit
```

`GET /api/projects/:id/audit` takes `limit` (default 50, at most 200), `offset` and an optional `actionPrefix`. With `actionPrefix`, the server returns only rows whose `action` starts with that prefix, for example `workflow.` or `signal.webhook_`. The prefix is matched literally, is 1 to 100 characters from `A-Z a-z 0-9 . _ : -`, and anything else is answered with `400 bad_request`.
