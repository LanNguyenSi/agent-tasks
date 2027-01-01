# Signal payload design

Defines the structure of signals that local Claude/Codex-style agents consume via polling.

## Design constraints

- **No webhook to agent** — agents run locally without a public URL
- **Minimal follow-up calls** — signal must contain enough context to act immediately
- **Small and stable** — payloads should not break when task schema evolves
- **Typed** — signal type determines the expected payload shape

## Push delivery (opt-in)

The "no webhook to agent" constraint above applies to the **agent process** —
local Claude/Codex runs have no inbound endpoint. The **project** is a
different story: each project can opt into an outbound delivery webhook
(`notificationWebhookUrl` on the Project row) that receives every Signal event
as a POST (one POST per event, listing all its recipients when the event fans
out). A small bridge (Triologue gateway, n8n, Slack relay, …) can turn
that push into something the local agent's environment can react to (SSE,
chat message, file drop, …) without exposing the agent itself.

The push payload is the same Signal shape described below plus a top-level
`signalId` so receivers can dedup against the polling channel, plus `recipientCount` and `recipients` for the recipients of the event. Delivery is
best-effort with one retry; see [notification-webhooks.md](notification-webhooks.md)
for the full contract, headers, and HMAC verification.

## Signal types

| Type | Trigger | Recipient |
|---|---|---|
| `review_needed` | Task transitions to `review` | Eligible reviewers (excl. assignee) |
| `changes_requested` | A review asks for changes, on `/finish`, `/review` or `/transition`; a review on GitHub sends none ([decision signals](#decision-signals-on-transition)) | Original assignee |
| `task_approved` | A review approves, on `/finish`, `/review` or `/transition` ([decision signals](#decision-signals-on-transition)) | Original assignee |
| `task_available` | Single create or batch import of an `open` task, a task created from a GitHub issue, or a `/transition` or human `PATCH` to `open` from another status; not a `backlog` promote, a claim release, or `task_abandon` (see [events.md](events.md#signal-types)) | Eligible agents in the team |
| `task_force_transitioned` | Admin force-transitions past a failed gate; on a Grounding-enrolled task every forced transition | The claimant + reviewer the task had before the transition (excluding the forcing admin) |
| `self_merge_notice` | A task of an `AWAITS_CONFIRMATION` project ends without a distinct reviewer, or its PR is merged through agent-tasks | All human team members, excluding the acting human |

Future candidates (not in MVP): `deploy_ready`, `mention`, `dependency_resolved`.

### Decision signals on `/transition`

`POST /tasks/:id/transition` out of a review state sends the work claimant what
`/review` sends for the same decision, with or without a Grounding enrollment:

- into a terminal state other than `abandoned`: `task_approved`;
- into a state that is neither a review state nor terminal: `changes_requested`,
  also when the move returns the task to the initial state and releases the
  claim with it.

The recipient is the claimant as the task had it before the write. A task
without a claimant gets nothing. A claimant who takes back its own submission
gets the signal too, as with `/finish`. `/transition` takes no review comment,
so `context.reviewComment` is absent. A move that sends
`task_force_transitioned` sends neither of the two: on a task without an
enrollment that is a forced move that skipped a gate, on a Grounding-enrolled
task every forced move.

### `task_force_transitioned`

Fired when a project admin calls `POST /tasks/:id/transition {force: true}`
and the move skips a gate: one or more `requires` rules, or the
distinct-reviewer gate, listed as `distinct_reviewer` (see
[workflow-preconditions.md](workflow-preconditions.md)). On a
Grounding-enrolled task every forced transition fires it. The purpose
is to make the override visible without reading the audit log — both
the claimant and the reviewer the task had before the transition are
notified so the decision isn't silent.

The admin who pressed force is never notified about their own action,
even if they're also the claimant or reviewer. Agents still receive
the signal via the normal inbox polling — a well-behaved agent should
re-fetch the task and act on the new state rather than continue its
previous plan.

Context payload additionally carries a `forceTransition` field:

```typescript
forceTransition: {
  from: string;               // previous state name
  to: string;                 // new state name
  forcedRules: string[];      // e.g. ["ciGreen", "prMerged"] or ["distinct_reviewer"]
  forceReason: string | null; // admin-supplied rationale
}
```

Signal emission is best-effort: a failure to write signals does NOT
prevent the transition from persisting. The audit log
(`task.transitioned.forced`) remains the authoritative record.

### `self_merge_notice`

Fired when a task of the async human-in-the-loop governance tier
(`governanceMode: AWAITS_CONFIRMATION`) ends without a distinct reviewer.
The type keeps its name from the merge case; an approval or a status change
that ends a task sends it too. The three-tier policy model is:

- `AUTONOMOUS`: single-actor project, no gates, no notifications.
  Replaces the legacy `soloMode: true` flag.
- `AWAITS_CONFIRMATION`: agents may approve and merge their own work, but
  every human on the team gets a `self_merge_notice`, so it is visible
  without gating the flow. Replaces
  `soloMode=false, requireDistinctReviewer=false`.
- `REQUIRES_DISTINCT_REVIEWER`: dual-control. Self-approval and self-merge
  are blocked upstream, so no notice is emitted. Replaces
  `requireDistinctReviewer: true`.

The legacy `soloMode` / `requireDistinctReviewer` boolean columns are
still readable through the deprecation window but new code should go
through `resolveGovernanceMode` (`backend/src/lib/governance-mode.ts`),
which prefers the enum column and falls back to the flags when it's
null.

**When a step is reported.** It brings a task into a state the workflow
marks terminal, other than `abandoned`, and either:

- it merged the task's pull request through agent-tasks, whoever performed
  it, or
- the task had not already ended, and either the step is an unforced move out
  of the initial state or a work state, which is work on the task and records
  its actor as a work actor, or the person or agent taking the step is not
  shown to be someone who did not work on it: they held the work claim, are
  recorded as a work actor (see
  [who worked on a task](governance.md#who-worked-on-a-task)), or nobody is
  recorded for the task.

The task is judged as it was before the write. So a person without a claim who
ends a task out of its initial or a work state is reported also when someone
else is recorded as having worked on it. An approval by a distinct reviewer, a
move out of a review state, sends none; only the workers count for this, not
the review claim. A forced transition records nobody, so only the recorded
workers and the work claim decide for it. When a merge finds the task
already ended (an approval, then the merge), a human who has not yet
acknowledged a notice of the task gets no second one. A task that is
reopened and ended again is reported again. The bulk acknowledgement that a
status change runs for the task's signals leaves `self_merge_notice` rows
unread, and so do the GitHub webhooks for the tasks they end.

**Known gap.** A task ended by a GitHub webhook (a closed issue, or a merge
performed outside agent-tasks) sends no notice.

Recipients are every `teamMember` of the project's team, excluding the
acting human (if the actor is human). Agents do not receive this
signal — it is specifically a human-visibility channel for
agent-driven or potentially-self-reviewing activity.

`context.via` names the path, and `context.taskStatus` the final state:

| `via` | Path |
|---|---|
| `task_finish` | `POST /api/tasks/:id/finish` without a merge |
| `task_finish_auto_merge` | `POST /api/tasks/:id/finish` with `autoMerge: true`, including its mid-flight recovery |
| `task_review` | `POST /api/tasks/:id/review` |
| `task_transition` | `POST /api/tasks/:id/transition` |
| `task_patch` | `PATCH /api/tasks/:id` with `status` |
| `task_merge` | `POST /api/tasks/:id/merge` (task_merge verb) |
| `github_pr_merge` | `POST /api/github/pull-requests/:n/merge` |

Audit record: `task.self_merge_notice_emitted` with `via`, `actorType`,
`mergeSha` (where the path merged), and `recipientCount`.

On a task without a Grounding enrollment, emission is best-effort: the step
is already written when the notice is attempted, so a DB blip during
emission is swallowed and logged to stderr. On a Grounding-enrolled task the
notice rows are written in the same transaction as the status change.

## Payload schema

```typescript
interface Signal {
  id: string;                  // UUID, unique per signal
  type: SignalType;            // one of the six types in the table above (SignalType in backend/src/services/signal.ts)
  taskId: string;              // Task UUID
  projectId: string;           // Project UUID
  recipientAgentId?: string;   // Target agent token ID (null for human recipients)
  recipientUserId?: string;    // Target human user ID (null for agent recipients)
  createdAt: string;           // ISO 8601 timestamp
  acknowledgedAt?: string;     // Set when agent calls ack endpoint

  // Inline context — enough to act without follow-up API calls
  context: SignalContext;
}

interface SignalContext {
  taskTitle: string;
  taskStatus: string;
  projectSlug: string;
  projectName: string;
  branchName?: string;
  prUrl?: string;
  prNumber?: number;

  // Who triggered this signal
  actor: {
    type: "human" | "agent" | "webhook";
    name: string;
  };

  // Type-specific fields
  reviewComment?: string;      // For changes_requested / task_approved
  assigneeName?: string;       // For review_needed (who is the worker)
  via?: string;                // self_merge_notice only: the path that ended the task
  forceTransition?: {          // task_force_transitioned only
    from: string;
    to: string;
    forcedRules: string[];
    forceReason?: string | null;
  };
}
```

## Design decisions

### Why inline context instead of just task ID?

A local agent receiving a `review_needed` signal needs to know: which task, which project, what branch, what PR. Without inline context, every signal requires `GET /tasks/:id` + `GET /tasks/:id/instructions` — two API calls before the agent can even decide whether to act.

With inline context, the agent can:
1. Read the signal
2. Decide to act (or skip)
3. Claim the review
4. Start working

### Why separate signal table instead of reusing comments?

Comments with `[system]` prefix are visible in the UI timeline but:
- Not queryable per-recipient (who should see what?)
- Not acknowledgeable (was this signal processed?)
- Not filterable by type
- Mixed with human comments and webhook events

Signals are a separate concern: durable, per-recipient, typed, acknowledgeable.

### Why not WebSocket/SSE?

Local agents are not always-on processes. They start, poll, work, stop. A pull-based model (`GET /api/agent/signals`) matches their lifecycle. WebSocket/SSE can be added later as an optimization for always-on agents.

## Payload size target

A signal payload should be **< 2KB** serialized. The inline context is deliberately limited — no full description, no full comment history. Just enough to act.

## Example payloads

### review_needed
```json
{
  "id": "sig-abc123",
  "type": "review_needed",
  "taskId": "task-001",
  "projectId": "proj-001",
  "recipientAgentId": "agent-reviewer",
  "createdAt": "2026-04-06T12:00:00Z",
  "context": {
    "taskTitle": "feat: add webhook MVP",
    "taskStatus": "review",
    "projectSlug": "agent-tasks",
    "projectName": "agent-tasks",
    "branchName": "feat/webhook-mvp",
    "prUrl": "https://github.com/org/repo/pull/50",
    "prNumber": 50,
    "actor": { "type": "agent", "name": "Worker Bot" },
    "assigneeName": "Worker Bot"
  }
}
```

### changes_requested
```json
{
  "id": "sig-def456",
  "type": "changes_requested",
  "taskId": "task-001",
  "projectId": "proj-001",
  "recipientAgentId": "agent-worker",
  "createdAt": "2026-04-06T13:00:00Z",
  "context": {
    "taskTitle": "feat: add webhook MVP",
    "taskStatus": "in_progress",
    "projectSlug": "agent-tasks",
    "projectName": "agent-tasks",
    "branchName": "feat/webhook-mvp",
    "prUrl": "https://github.com/org/repo/pull/50",
    "prNumber": 50,
    "actor": { "type": "agent", "name": "Reviewer Bot" },
    "reviewComment": "Please add tests for the new handler."
  }
}
```
