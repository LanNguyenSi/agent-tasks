# Domain model

Authoritative source: [`backend/prisma/schema.prisma`](../backend/prisma/schema.prisma). This page is a curated overview of the entities, the relations between them, and the fields that drive governance.

## Identity and tenancy

| Model | Purpose |
|---|---|
| `User` | Human identity. Carries the GitHub linkage (`githubId`, `githubAccessToken`, `githubTokenHealthy`) and the per-user delegation consent flags (`allowAgentPrCreate`, `allowAgentPrMerge`, `allowAgentPrComment`) that control whether actions this user initiates, in person or through agent tokens they created, may be performed with their GitHub connection, in every team they belong to and every repository their GitHub account can reach. |
| `UserIdentity` | Federated provider link (`provider`, `providerUserId`). Used for OIDC/SSO. |
| `Team` | Top-level tenant. Owns projects, agent tokens, members, and an optional `SsoConnection`. |
| `SsoConnection` | Per-team OIDC config. Encrypted `clientSecretEnc`, email-domain routing. |
| `TeamMember` (`MemberRole = ADMIN \| HUMAN_MEMBER \| REVIEWER`) | Membership of a `User` in a `Team`. Every row written since the consent change exists only for a user who agreed: the creator of the team, a user who accepted a `TeamInvite`, or a user who signed in through the team's SSO connection with `autoProvision` on. Rows from before that change were made without asking (see the residual in `docs/enterprise-sso.md`). |
| `TeamInvite` | An open offer of team membership to one existing `User` (team, invited user, `MemberRole`, inviting user, `expiresAt`). At most one per team and user. Accepting it writes the `TeamMember` row and deletes the invite in one transaction; declining or withdrawing only deletes it. |
| `AgentToken` | First-class actor for agents. Hashed token, `scopes[]`, expiry, revocation. Appears as creator / claimant / reviewer / commenter / artifact-author wherever a human `User` could appear. |

## Project layer

| Model | Purpose |
|---|---|
| `Project` | A project bound to a single GitHub repo (`githubRepo`). Owns tasks, workflows, boards. Carries the **governance fields** (see below). |
| `ProjectMember` (`PROJECT_VIEWER \| PROJECT_CONTRIBUTOR \| PROJECT_ADMIN`) | Per-project sharing on top of team membership. |
| `ProjectInvite` | Short-lived hashed share-link to add a `ProjectMember` outside the team. Consumption emits `project.invite_consumed` and may auto-flip `soloMode` off (`project.solo_mode_disabled_by_share`). |
| `Workflow` | A per-project `definition` JSON (states, transitions, policies). The built-in default workflow lives in code (`backend/src/services/default-workflow.ts`) and has no row; a row with `isDefault: true` is the project's active customized workflow and replaces it. |
| `Board` | Saved kanban view (column set, filter set) over a project's tasks. |

### Governance fields

These fields on `Project` shape every state-write path:

- `confidenceThreshold` (default `60`). Base threshold of the agent claim gate at `task_start` and `POST /tasks/:id/claim`; it rejects with `422 low_confidence` only when `enforcementMode` is `BLOCK`.
- `taskTypeThresholds` (nullable JSON map, M2). Optional per-task-type override of `confidenceThreshold`, keyed on the six `TaskType` values. Resolution order: `taskTypeThresholds[EXPLICIT templateData.taskType]` -> `confidenceThreshold` -> the global default (`60`). See [`scorer-v2-enforcement.md`](scorer-v2-enforcement.md).
- `enforcementMode` (`OFF \| WARN \| BLOCK`, nullable; null means `WARN`). Only `BLOCK` makes the confidence gate reject claims; `WARN` records a would-block claim and lets it through, `OFF` skips scoring. See [`scorer-v2-enforcement.md`](scorer-v2-enforcement.md).
- `riskModifiers` (nullable JSON). Points added to the base threshold when a task touches auth, the database, personal data or production; a modifier applies only when the project sets its point value.
- `allowNonCreatorRespec` (`Boolean`, default `false`). Lets any agent with project write access and the `tasks:update` scope respec an open, unclaimed task, not only its creator.
- `aiHelpersEnabled` (`Boolean`, default `false`). Enables the suggest-rewrite endpoint for the project (see [`llm-rewrite-helper.md`](llm-rewrite-helper.md)).
- `governanceMode` (`AUTONOMOUS \| AWAITS_CONFIRMATION \| REQUIRES_DISTINCT_REVIEWER`, nullable). Source of truth for new code. See [`state-machines.md`](state-machines.md) for what each tier gates.
- `soloMode` (`Boolean`, **deprecated**). Kept readable for one release. Server derives `governanceMode` from this when the new field is null. Writes go through `governanceMode` and sync-write the legacy flag via `legacyFlagsFromGovernanceMode`.
- `requireDistinctReviewer` (`Boolean`, **deprecated**). Same deprecation contract as `soloMode`.
- `requireGroundingForDebug` (`Boolean`). When on, `task_finish` against a debug-flavored task gates on a `grounding-ledger` entry tagged with the session UUID (ADR 0013).

> Read with care: never read the legacy `soloMode` / `requireDistinctReviewer` directly in new code. Use `resolveGovernanceMode` (`backend/src/lib/governance-mode.ts`).

## Task layer

| Model | Purpose |
|---|---|
| `Task` | The unit of work. `status: String` (free-form, default `"open"`), driven by the `Workflow` definition. Dual `creator` / `claimant` / `reviewer` fields for human + agent. `statusVersion` counts the writes that set `status` and is compared next to `status` by the status compare-and-swap (see `docs/okf/workflow-gates.md`). `mergeReservedByUserId` / `mergeReservedByAgentId` / `mergeReservedAt` are the leased merge reservation a PR merge holds on the task (null when none; claim and status writers answer `409 merge_in_progress` while it is live, see the same doc). Agent-populated `branchName`, `prUrl`, `prNumber`, `result`, `autoMergeSha`. `templateData` and `metadata` carry structured scaffolding (e.g. `metadata.debugFlavor`, set explicitly via the optional create-time `debugFlavor` flag, or derived heuristically at `task_pickup` when that flag is omitted). |
| `TaskDependency` | Many-to-many self-relation on `Task` modelling `blocks` / `blockedBy`. Cycle-checked. `task_pickup` skips a task until every `blockedBy` parent reaches a resolved status (`done` or `abandoned`). |
| `TaskAttachment` | Human-added file (image or document, bytes on the `UPLOAD_DIR` volume, with `mimeType` and `sizeBytes`) or legacy external URL pointer. Agents read attachments but cannot upload them; agent output goes to `TaskArtifact`. See [`attachments.md`](attachments.md). |
| `TaskArtifact` | Typed agent output (build logs, coverage, code) with inline `content` or external `url`. Authored by `User` or `AgentToken`. Lifecycle audit-logged as `task.artifact.created` / `.deleted`. |
| `Comment` | Human or agent comment on a task. |
| `ConfidenceTelemetry` | One row per task: claim-time score, effective threshold, bounce-back and clarification counters and an `overrideUsed` flag. Read by `GET /projects/:id/telemetry/confidence`. |

`Task.status` is a free `String` column. The built-in workflow has the four states `open`, `in_progress`, `review` and `done`; the workflow API also accepts other state names for a custom workflow (`workflowDefinitionSchema` in `backend/src/routes/workflows.ts`), with `initialState` fixed to `open`, `backlog` and `abandoned` reserved, and at least one non-initial terminal state. The product status vocabulary includes six canonical values: `backlog` (agent-created tasks awaiting human review, handled outside the workflow engine), `open`, `in_progress`, `review`, `done` (the four states of the built-in default workflow), and `abandoned` (set when a human discards a backlog task, or when an agent withdraws an `open` or `backlog` task it created, with no claim on it, via `task_creator_abandon`; a project admin can restore it to the initial state with `PATCH /tasks/:id`). Agent creates route to `backlog` automatically via dedicated claim routing; human creates default to `open`. The workflow engine transitions only between the states of the task's effective workflow (the four built-in ones, or the custom names of a stored workflow); `backlog` and `abandoned` are never workflow states and are set through dedicated routes (human `PATCH`, `task_creator_abandon`), not engine transitions.

## Signal layer

| Model | Purpose |
|---|---|
| `Signal` | Pull-based async event for one specific recipient. `type: String` (no DB enum), `taskId`, `projectId`, exactly-one of `recipientAgentId` / `recipientUserId`, `context: JSON`, `acknowledgedAt`. Validation is application-side via the `SignalType` union; see [`events.md`](events.md) for the catalog. |

Acking a signal sets `acknowledgedAt`. When a task lands in a terminal state, `acknowledgeSignalsForTask` bulk-acks the pending signals on that task so reviewers do not see stale entries; an unread `self_merge_notice` stays, since it tells a human about the end of the task. A separate `STALE_WHEN_DONE` constant suppresses two signal types (`review_needed`, `task_available`) from the `task_pickup` feed when the task is already done; the two mechanisms are orthogonal.

## Audit layer

| Model | Purpose |
|---|---|
| `AuditLog` | Immutable trail. `action: String` (drawn from the `AuditAction` union in `backend/src/services/audit.ts`), optional `projectId` / `taskId` / `actorId`, free-form `payload: JSON`. Audit writes are fire-and-forget and swallow errors; do not depend on audit being load-bearing for any flow. **Documented exception (M5, task 698eeb01):** `ConfidenceTelemetry.scoreAtClaim` / `effectiveThreshold` / `overrideUsed` ARE read back from specific `AuditLog` rows (`task.claim_would_block_shadow` / `_override_used` / `_confidence_recorded`) as their source of truth — see `backend/src/services/confidence-telemetry.ts`'s header comment for the rationale and the planned follow-up (snapshot inside the claim transaction instead). |
| `ToolInvocation` | Idempotency log for side-effecting MCP verbs (`task_submit_pr`, `task_merge`, `pull_requests_create`, `pull_requests_merge`). Unique on `(projectId, verb, idempotencyKey)`, with `payloadHash` to reject key reuse on a different payload. The row is inserted **after** the side-effect, so two truly concurrent retries can both execute once before one loses the race. |
| `WebhookDelivery` | GitHub webhook delivery-id dedup (`X-GitHub-Delivery`), not project-scoped. Pruned with `ToolInvocation` by the idempotency TTL sweep. |

## Relations at a glance

```
Team
 ├── TeamMember --> User
 │                   └── UserIdentity
 ├── TeamInvite --> User (invited user, inviting user)
 ├── AgentToken
 ├── SsoConnection
 └── Project
      ├── ProjectMember --> User
      ├── ProjectInvite
      ├── Workflow (project-active isDefault row | task-level custom)
      ├── Board
      └── Task
           ├── TaskDependency (blocks / blockedBy)
           ├── TaskAttachment
           ├── TaskArtifact
           ├── Comment
           ├── ConfidenceTelemetry
           ├── Signal (recipientUser | recipientAgent)
           └── AuditLog
```

A class-level view of these models with key fields, which also shows `ToolInvocation`, is in [`diagrams/domain-overview.mmd`](diagrams/domain-overview.mmd).

## Further reading

- [`state-machines.md`](state-machines.md), default workflow transitions, transition-rule decorations, governance-tier gates.
- [`events.md`](events.md), full audit-event + signal-type catalog.
- [`workflow-preconditions.md`](workflow-preconditions.md), precondition rule reference (`branchPresent`, `prPresent`, `prMerged`, `ciGreen`).
- ADR 0010, governance-mode consolidation (legacy boolean flags to single enum).

## Protected grounding state

`GroundingBinding` is server-provisioned, keyed to an existing task and project. It owns the consumer audience, protected subject mode, pinned policy, observed context revision/digest and active attempt pointer. Generic task metadata has no authority over this state.

`GroundingAttempt` stores the exact canonical context bytes, server-derived workflow target, nonce, owner, lifetime and active/superseded/consumed state. A direct attempt also stores a strict `{version: 1, endpoint, target}` route descriptor, which is reauthorized on ingest and cannot cross the v2 attempt lane. The producer session tuple is nominated only inside a successful receipt-ingest transaction. `GroundingReceipt` stores one immutable accepted original wire representation and its documentary `agent_asserted` evidence per attempt. Composite foreign keys preserve task identity across these records. `GroundingFinalization` holds receipt-backed consumption/reservation detail and preserves the same-task receipt foreign key. `GroundingCohort` pins explicit server-owned EXTERNAL_V1/LEGACY_LOCAL/OFF protection/provenance and optional legacy reference, plus one active reservation. `GroundingOperation` stores immutable task/key/actor/request identity and selected decision, with RESERVED, DISPATCHED, COMPLETED or CANCELLED state and a durable result. Receipt-free decisions need no Finalization row.

These additive tables leave `Project.requireGroundingForDebug` defaulting to false. Attempt issuance and receipt ingest do not change task status, claims or merge state. A server-owned optional creation-policy entry can atomically create a new task with its cohort and binding; absent selection remains the historical path. Enrolled history prevents task or project deletion with `grounding_history_retained` (for a project also any other restrict-protected grounding row on its tasks); that response retains data and does not implement archival. See [the grounding receipt contract](grounding-receipt-contract.md) for exact context bytes, API inputs, uniqueness and retry behavior.
