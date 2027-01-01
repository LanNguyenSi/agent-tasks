# Event catalog

Authoritative source: the `AuditAction` union in [`backend/src/services/audit.ts`](../backend/src/services/audit.ts) and the `SignalType` union in [`backend/src/services/signal.ts`](../backend/src/services/signal.ts). This page is a curated index.

## Audit actions

Every action lands in `AuditLog` with a `payload: JSON` and an optional `actorId`, `taskId`, `projectId`. Audit writes are fire-and-forget and swallow errors: never depend on audit being load-bearing for any flow. **Documented exception:** `ConfidenceTelemetry`'s calibration snapshot (`scoreAtClaim` / `effectiveThreshold` / `overrideUsed`) reads specific `task.claim_*` rows below back as its source of truth; see `backend/src/services/confidence-telemetry.ts`'s header comment.

### Identity and tokens

| Action | Emitted on |
|---|---|
| `user.logout` | Declared in the union for an explicit logout; no code path writes it |
| `user.sso_email_link_refused` | An SSO login matched an existing user by verified, claimed email (no identity for the `sub`) but the user is not a member of the connection's team; no session was issued and nothing was written. No `actorId`; payload `{ userId, teamId, connectionId }`, never the email or the `sub` |
| `user.github_email_link_refused` | A GitHub login that no user is tied to reported an e-mail an existing user holds (GitHub callback); GitHub never links by e-mail, so no session was issued and nothing was written. No `actorId`; payload `{ userId, source }` with `source` `github-callback`, never the email |
| `token.created` / `token.revoked` | Declared in the union for agent token mint and revoke; no code path writes them |
| `token.renamed` | Agent token display name changed via `PATCH /api/agent-tokens/:id` (payload `{ tokenId, from, to }`) |

Rows written before the sign-in route for project-pilot was removed can carry the actions `user.registered` and `user.login`, and `user.github_email_link_refused` rows from that time the `source` `project-pilot`; nothing writes these values now.

### Project lifecycle

| Action | Emitted on |
|---|---|
| `project.created` | Declared in the union for a new project; no code path writes it. Rows of older data exist: before `team.created` existed a team write was audited as `project.created` |
| `project.updated` | Settings changed (governance fields, confidence threshold, task template, ...) |
| `project.synced` | Written only when a team admin's `POST /api/teams/:id/sync` removes projects (the prune); `projectId` is null and the payload is `{ teamId, via: 'team_sync_prune', candidateProjectIds, deletedCount }`. No event for a sync that removes nothing or is run by a non-admin |
| `project.invite_created` / `project.invite_consumed` / `project.invite_revoked` | Per-project share-link lifecycle |
| `project.member_removed` | Collaborator dropped from a project; the payload carries `claimsReleased` (tasks with a claim of the person released) and `agentClaimsReleased` (tasks with a claim released of a token the person created for another team) |
| `team.created` | New team via `POST /api/teams`; `projectId` is null and the payload is `{ teamId, teamName }`. Rows written before this action existed carry `project.created` |
| `team.invite_created` | Team membership is consent based, so adding a user who is not yet a member (`POST /api/teams/:id/members`) creates or renews the one open invite of that team and user and writes no membership. `projectId` is null and the payload is `{ teamId, inviteId, inviteeId, role, refreshed }`: `role` is the role offered, `refreshed` is true when the call renewed an open invite (under a new `inviteId`) rather than creating one. Ids and a role, never the invitee's e-mail |
| `team.invite_accepted` | The invited human accepts their own invite (`POST /api/team-invites/:id/accept`), which deletes it and writes the membership with the invited role in the same transaction. `projectId` is null and the payload is `{ teamId, inviteId, inviteeId, role, invitedRole, invitedById }`: `role` is the role the user now holds and `invitedRole` the one the invite offered, and they differ when a membership the user already had kept its role |
| `team.invite_declined` | The invited human declines their own invite (`POST /api/team-invites/:id/decline`); the invite is deleted and no membership is written. `projectId` is null and the payload is `{ teamId, inviteId, inviteeId, role, invitedById }` |
| `team.invite_revoked` | A team admin withdraws an open invite of their team (`DELETE /api/teams/:id/invites/:inviteId`). `projectId` is null and the payload is `{ teamId, inviteId, inviteeId, role }` |
| `team.member_role_changed` | An admin changes the role of someone who already is a member (`POST /api/teams/:id/members` for an existing member; the demotion of the team's last admin is refused with `409 last_admin`). `projectId` is null and the payload is `{ teamId, userId, from, to }`; nothing is written when the role is unchanged |
| `team.member_removed` | A member removed by a team admin or leaving on their own via `DELETE /api/teams/:id/members/:userId`; `projectId` is null and the payload is `{ teamId, userId, role, selfRemoval, projectMembershipsRemoved, projectIds, claimsReleased, agentTokensRevoked, agentTokenIds, agentClaimsReleased, claimsPending, alreadyRemoved, projectLinksEnded, signalsRemoved }`, plus `afterAnswer: true` on the event described below (ids and counts, never an e-mail). `claimsPending` counts the claims the call had to leave (a merge or a grounding finalization held the task, or the release did not get through in time). A later call for the same person that releases some of them writes the event again with `alreadyRemoved: true`, `role: null` and the counts of that call. A claim counted in `claimsPending` can also be released after the answer without a call: the removal keeps trying for up to 60 s in the same server process, and when that releases something it writes the event once more with `alreadyRemoved: true`, `afterAnswer: true`, `role: null`, the counts of those tries and the number still pending; each project written also gets its `project.grounding.context_mutated` row. That event is written at most once per run of tries and counts only what those tries released. A transaction of the call itself that commits after the call answered (it had its locks by then, or was still waiting for a database connection) is counted in no `team.member_removed` event: what it released appears only as its `project.grounding.context_mutated` row. `claimsReleased` counts the person's own work and review claims released, `agentClaimsReleased` the claims released that the revoked tokens held, and those in this team's projects of the tokens the person created for other teams, `projectLinksEnded` the open project links the person made in this team's projects that were ended, `signalsRemoved` the signals for the person in those projects that were deleted, read or not |
| `claims.orphan_released` | The periodic run (every 15 minutes, off with `ORPHANED_CLAIM_SWEEP_ENABLED=false`) released claims that nobody with access to the project held, for one person in one project; written only when it cleared at least one claim. The actor is the system (`actorId` is null) and `projectId` is set. The payload is `{ teamId, userId, projectId, taskIds, claimsReleased, agentClaimsReleased }`, ids and counts only: `taskIds` are the tasks the release took the lock on and considered, `claimsReleased` the person's own work and review claims cleared, `agentClaimsReleased` the claims of their tokens cleared (the counts are the rows written; a person let in again between the selection and the write keeps the claim and is not counted). Each project written also gets its `project.grounding.context_mutated` row with `actorType` `system` |
| `team.renamed` | Team display name changed by a team admin via `PATCH /api/teams/:id` (the slug never changes); `projectId` is null and the payload is `{ teamId, from, to }`. Rows written before this action existed carry `project.updated` |
| `project.solo_mode_disabled_by_share` | Auto-flip when a second human enters a soloMode project; the distinct-reviewer gate becomes real from this moment |

### Workflow management

| Action | Emitted on |
|---|---|
| `workflow.created` / `workflow.updated` / `workflow.reset` | Custom workflow CRUD |
| `workflow.customized` | First custom override of the system default |
| `workflow.template_applied` | Pre-built workflow template adopted |

### Task lifecycle

| Action | Emitted on |
|---|---|
| `task.created` | Task created by a GitHub `issues.opened` webhook (in the initial state of the project's default workflow, with `task_available` signals for the claim-eligible agents), or by single create (`POST /api/projects/:projectId/tasks`) on a project selected by the grounding creation policy. On every project it is also written, with payload `event: task_available_signal`, whenever `task_available` signals go out: when single create or batch import (`POST /api/projects/:projectId/tasks/import`) creates a task in the workflow's initial state, when a GitHub `issues.opened` webhook creates one (so that webhook writes two `task.created` rows for a task, the creation row with `source: github_webhook` and the signal row, in a team with a claim-eligible agent), and when `/transition` or a human `PATCH` moves a task back to `open` (not on backlog promote). A `backlog` task, or one in a team with no claim-eligible agent, gets no such row, so single create on any other project then writes no creation row. Batch import also writes `task.imported` for every task, so an imported `open` task can carry both actions |
| `task.claimed` / `task.released` | Claim lifecycle. An agent's `/transition` out of the initial state writes `task.claimed`, and one that returns its claimed task to the initial state writes `task.released`, both with `via: "task_transition"` and next to `task.transitioned`. A move from a review state to the initial state that ends a work claim writes `task.released` too, whoever makes it: `claimType: "work"`, `priorHolder` is the previous claimant, and `via` names the route (`task_finish`, `task_finish_self_approve`, `task_review`, `task_transition`, `task_patch`, `github_webhook`) |
| `task.transitioned` | Standard status change |
| `task.transitioned.forced` | Admin-forced transition (`force=true`) that skipped a gate: `forcedRules` names the unmet `requires` rules and `distinct_reviewer`, `forceReason` is required. A forced transition that skipped nothing is `task.transitioned`. On a Grounding-enrolled task every forced transition is recorded here, with no `forcedRules` |
| `task.commented` | Comment added |
| `task.reviewed` | Review submitted (`approve` or `request_changes`) |
| `task.review_rejected_self_reviewer` | Self-review rejected by `REQUIRES_DISTINCT_REVIEWER` gate |
| `task.merge_rejected_bad_status` | Merge attempt against a task in `open` or `in_progress` |
| `task.workflow_id_rejected_cross_project` | Create-time `workflowId` that does not resolve under the target project (foreign or non-existent); no `taskId`, since no task row is created |
| `task.pr_submitted` | PR metadata recorded via `task_submit_pr` (or REST equivalent), or filled in by the legacy GitHub webhook on a `pull_request` `opened` delivery (payload `source: github_webhook`, with the previous and new values) |
| `task.pr_fields_updated` | An agent's `PATCH /tasks/:id` wrote `branchName`, `prUrl`, `prNumber` or `result` under the rule in [Writing the PR fields](agent-workflow.md#writing-the-pr-fields) (payload: actor, and for each written field its new value and `previous...` value) |
| `task.respec` | `task_respec` changed the description or `templateData` of an unclaimed `open` or `backlog` task; payload carries `{from, to}` per changed field and the confidence score before and after. Not written when nothing changed |
| `task.creator_abandoned` | The creating agent retired its own unclaimed `open` or `backlog` task via `POST /tasks/:id/creator-abandon` |
| `task.unabandoned` | A project admin moved an `abandoned` task back to the workflow's initial state (`PATCH /tasks/:id`) |
| `task.backlog_promoted` / `task.backlog_discarded` | Human `PATCH /tasks/:id` moved a `backlog` task to `open` (promote) or to `abandoned` (discard) |
| `task.backlog_demoted` | Human `PATCH /tasks/:id` moved an unclaimed `open` task back to `backlog`; its pending signals are acknowledged (a `self_merge_notice` stays unread) |
| `task.deliverable_repo_set` | Task created (single create or batch import) with a non-null `deliverableRepo`; only a human project admin can create with it |
| `task.deliverable_repo_changed` | `deliverableRepo` set, changed or cleared via `PATCH /tasks/:id` |
| `task.foreign_pr_linked` | A write path linked a `prUrl` while the task's effective deliverable repo differs from `project.githubRepo` |
| `task.debugFlavor.reclassified` | `reclassify=true` on `task_pickup` or `task_start` produced a different `debugFlavor` than the stored value |
| `task.merged` / `task.auto_merged` | PR merged through the API; `auto_merged` fires when the merge was triggered as a side effect of `task_finish { autoMerge: true }` |
| `task.auto_merge_post_assert_failed` | Post-merge invariant check failed; flagged for human attention |
| `task.merge_webhook_first` | Another writer (typically the system's own PR-merge webhook) already moved the task to its terminal status between the GitHub merge and the API's own status write; the write completed against that row (payload carries `via`, `mergeSha`, `status`, `actorType`, plus `priorStatus` and `priorStatusVersion` of the row the write completed against and `resultKept`, true when that row already had a result, which the write then did not overwrite) |
| `task.merged_status_conflict` | The post-merge write lost (the status changed, only a claim moved, or the task names another pull request): the PR was merged but the API could not record it; nothing was written and the request answered 409 `merged_but_status_changed` (payload carries `via`, `mergeSha`, `prNumber` of the merged pull request, `expectedFrom`, `targetStatus`, `currentStatus` as read after the last failed write, and `reason`: `status_changed`, `claim_moved`, `merge_in_progress` or `pr_changed`; `claim_moved` and `merge_in_progress` mean the status is as it was read, only a claim moved or another merge holds the task, and retrying the request is safe; `pr_changed` means the task now names another pull request than the merged one, or none, and the request must not be retried; only the autoMerge recovery of `/finish` answers it with `409 conflict` (`409 merge_in_progress` while a merge holds the task) instead) |
| `task.pr_merged.blocked_self_merge` | Self-merge blocked by `REQUIRES_DISTINCT_REVIEWER` gate |
| `task.self_merge_notice_emitted` | A task of an `AWAITS_CONFIRMATION` project ended and was reported; `self_merge_notice` signal fanned out |
| `task.imported` | Batch import (`POST /api/projects/:projectId/tasks/import`, used by the CSV/Excel import dialog), one row per created task, backlog included; an item created as `open` can also get the `task.created` signal row above |
| `task.grounding_gate.bypassed` | A debug-flavored task was finished on a project with `requireGroundingForDebug` off; records that the debug-grounding finish gate would have applied (no block, no override) |
| `task.artifact.created` / `task.artifact.deleted` | Typed artifact lifecycle |
| `task.attachment.uploaded` / `task.attachment.deleted` | A human uploaded a file attachment, or deleted an attachment (creating a URL-pointer attachment writes no event) |
| `task.claim_confidence_recorded` | Confidence gate: an agent claim the gate evaluated and did not block or shadow-log (the common "claim went cleanly" case); carries `score`/`threshold`/`thresholdSource`/`actorTokenId` so `GET /projects/:id/telemetry/confidence` has a claim-time score to snapshot later |
| `task.claim_blocked_low_readiness` | Confidence gate, `BLOCK` mode: an agent claim below the threshold or violating a keystone was refused with `422` |
| `task.claim_would_block_shadow` | Confidence gate, `WARN` mode: a claim that would have been blocked was allowed through |
| `task.claim_override_used` | Confidence gate, `BLOCK` mode: `?force=true` with the `confidence:override` scope and a `forceReason` let a would-block claim through; records the operator identity |
| `task.labels_changed` | Human PATCH `/tasks/:id` changes a task's `labels` array, compared order-insensitively (a reorder of the same labels does not fire). Labels feed `resolveTriggeredRiskModifiers` (claim-threshold risk modifiers) and easy-pick/heavy-pick dispatch routing, so this is a claim-gating input; mirrors `task.deliverable_repo_changed`'s `{from, to, actorType}` payload shape. Agent PATCH cannot write `labels` (not in `agentUpdateTaskSchema`), so this only ever fires for a human actor. |

### Admin claim operations

| Action | Emitted on |
|---|---|
| `task.claim_released_by_admin` / `task.review_claim_released_by_admin` | `POST /tasks/:id/admin-release`: a project admin released a work or review claim held by anyone; one event per released claim |
| `task.claim_reassigned` | `POST /tasks/:id/admin-reassign`: a project admin moved a work or review claim to a chosen actor (payload `{ claim, priorHolder, newHolder, reason }`) |

### GitHub delegation

| Action | Emitted on |
|---|---|
| `github.pr_created` | Server-side PR open through GitHub delegation |
| `github.pr_merged` | Server-side PR merge |
| `github.pr_merge_failed` | Merge call returned an error from GitHub |
| `github.pr_commented` | Server-side PR comment |
| `github.pr_create_conflict` | One server-side PR create operation saw a remote proof that disagrees with the proof already stored for it (a `POST` or a later `READ` reported another pull request, source repository, head branch or base branch than the one on record). The operation keeps its stored proof and its state, which can be pending or already `COMPLETED`; later calls for it answer `202` with `grounding_github_create_conflict`, and the task gets a comment. No `actorId`; the row carries the operation's task and project and the payload `{ actorType: 'system_observation', operationId, source, priorState, original, conflicting, observedAt }` (`source` is `POST` or `READ`, `original` and `conflicting` are the two proofs) |

### Signal delivery

| Action | Emitted on |
|---|---|
| `signal.webhook_delivered` | Outbound signal webhook answered 2xx (after at most one retry) |
| `signal.webhook_failed` | Outbound signal webhook gave up after the retry, including a URL the egress guard refused |

See [notification-webhooks.md](notification-webhooks.md#observability) for the payloads.

## Signal types

`Signal` rows are pull-based. One signal targets exactly one recipient (either `recipientUserId` or `recipientAgentId`). Acking sets `acknowledgedAt`. When a task lands in a terminal status, `acknowledgeSignalsForTask` bulk-acks every pending signal on that task except `self_merge_notice`, so reviewers do not see stale entries on tasks that already shipped. A `self_merge_notice` reports that the task ended, so it stays until its recipient acknowledges it.

A separate `STALE_WHEN_DONE` constant suppresses two signal types (`review_needed`, `task_available`) from the `task_pickup` feed when the underlying task is already in `done`. This is a read-time filter, not an ack mechanism.

| Type | Emitted when | Recipient | Suppressed from task_pickup feed when task is done | Pushed via webhook |
|---|---|---|---|---|
| `review_needed` | Task enters `review` | Candidate reviewers (humans + agents minus the author) | yes | yes |
| `task_available` | Sent on these routes: single create or batch import of a task created in the workflow's initial state (`open` in the built-in workflow), a task created from a GitHub `issues.opened` delivery (both the configured Grounding webhook and the legacy handler, in the initial state of the project's default workflow), or a `/transition` or human `PATCH` that moves a task to `open` from another status (a `PATCH` promote from `backlog` sends none). A move to `open` keeps any work claim the task holds (for example the Release move from `in_progress`), so such a task stays out of the pickup pool until that claim is released. The exception is a move from a review state to the initial state of the workflow: it releases the work claim in the same write, so the task is in the pickup pool at once. A claim release or `task_abandon` that resets a task to `open` sends none | Eligible claimants | yes | yes |
| `changes_requested` | Reviewer requests changes (`/finish`, `/review`; a review on GitHub sends none), or a `/transition` moves a task out of review into a state that is neither review nor terminal ([rules](signal-payload-design.md#decision-signals-on-transition)) | The task claimant | no | yes |
| `task_approved` | Reviewer approves (`/finish`, `/review`), or a `/transition` moves a task out of review into a terminal state other than `abandoned` ([rules](signal-payload-design.md#decision-signals-on-transition)) | The task claimant | no | yes |
| `task_force_transitioned` | Admin used `force=true` on a transition and it skipped a gate (on a Grounding-enrolled task: every forced transition) | The claimant + the active reviewer the task had before the transition, not the forcing admin | no | yes |
| `self_merge_notice` | `AWAITS_CONFIRMATION`: a task reached a final state other than `abandoned` without a distinct reviewer, or its PR was merged through agent-tasks ([rules](signal-payload-design.md#self_merge_notice)). A GitHub webhook that ends a task sends none | Every human team member except the acting one (one signal each) | no | yes |

Every emitted signal event is pushed via outbound webhook when the parent project has `notificationWebhookUrl` configured, as one POST per event: an event that writes one signal per recipient (such as `review_needed`) is still one POST, listing all its recipients. The push is best-effort with one retry; see [notification-webhooks.md](notification-webhooks.md) for the contract, payload shape, and HMAC verification.

`task_pickup` returns a discriminated union:

```ts
{ kind: "signal" | "review" | "work" | "idle", ... }
```

so a single call surfaces "you have a pending signal", "you have a review to do", "here is claimable work", or "nothing right now". Clients dispatch on `kind` before reading the payload.

## What is NOT an audit event

The audit layer covers backend state changes. The following are intentionally not in `AuditLog`:

- **Webhook delivery.** Inbound GitHub webhook events are processed in `backend/src/services/github-webhook.ts` and emit their effects (`task.created` for an opened issue, `task.transitioned` for a closed issue or a merged PR (`payload.event: "pr_merged"`), and `task.reviewed` with a `payload.event` such as `review_approved` or `pr_closed`; a merged PR whose delivery matches no project or no open task of a bound project moves nothing and is recorded as `task.reviewed` with `payload.event: "pr_merged_unmatched"` and `payload.reason: "no_project"` or `"no_task"`, the `no_project` row carrying no `projectId`) under the existing actions. There is no `webhook.received` audit row by design.
- **Signal acks.** Acking a signal is a recipient-side bookkeeping operation, not a system state change.
- **Tool-invocation idempotency rows.** `ToolInvocation` is its own log, not an `AuditLog` entry. Use the `(projectId, verb, idempotencyKey)` unique index to detect retries.

## Further reading

- [`signal-payload-design.md`](signal-payload-design.md), full payload shapes for each signal type.
- [`review-notification-policy.md`](review-notification-policy.md), who exactly receives `review_needed` and when.
- [`review-automation-policy.md`](review-automation-policy.md), webhook event to side-effect matrix.

## Shared grounding decisions

The dormant grounding services write these events inside the same
transaction as their task, evidence or reservation effect. A failed audit write
aborts that transaction; existing `logAuditEvent` callers retain their current
best-effort behavior.

| Event | Effect and attribution |
| --- | --- |
| `task.grounding.completed` | Successful local or recovered remote decision; operation ID, actor type/ID, source/target, mode, receipt ID and separate merge commit |
| `task.grounding.overridden` | Human project-admin grounding override, with required reason and the successful decision |
| `task.grounding.disposed` | Concrete non-success disposition, reason and invalidation, without a passing receipt claim |
| `task.grounding.cancelled` | Reasoned cancellation of a provably undispatched reservation; invalidates its attempt |
| `task.grounding.merge_guard_consumed` | A grouped GitHub merge consumed the guard task's receipt (or invalidated its context); later completion of that task needs fresh evidence |
| `task.grounding.migration` | Human administrative migration command (`hold`, `pin_legacy`, `migrate_external`, `resume`) with reason, key and before/after state |
| `task.grounding.context_observed` | A configured GitHub webhook changed PR binding fields or observed a changed head; the task's grounding context was invalidated |
| `task.github.observed` | A configured GitHub webhook recorded an observation on a task, attributed to a system observation |
| `task.grounding.external_pending` | Same as `task.github.observed`, for an observation recorded as pending (for example a merged PR or issue close on a provisioned task) |
| `project.grounding.context_mutated` | Context writer's actor type/ID, bounded reason and selected task IDs, committed with actual mutation and invalidation |

Task events attribute human actors through the user foreign key; agent token
identity stays in the payload. Exact historical retries add no event.
