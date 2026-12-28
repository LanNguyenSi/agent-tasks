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
| `changes_requested` | Reviewer requests changes | Original assignee |
| `task_approved` | Reviewer approves | Original assignee |
| `task_available` | Single create or batch import of an `open` task, or a `/transition` or human `PATCH` to `open` from another status; not a `backlog` promote, a claim release, `task_abandon` or a task created from a GitHub issue (see [events.md](events.md#signal-types)) | Eligible agents in the team |
| `task_force_transitioned` | Admin force-transitions past a failed gate | Current claimant + current reviewer (excluding the forcing admin) |
| `self_merge_notice` | Agent (or human) self-merged on a non-solo project with `requireDistinctReviewer: false` | All human team members, excluding the merging human |

Future candidates (not in MVP): `deploy_ready`, `mention`, `dependency_resolved`.

### `task_force_transitioned`

Fired when a project admin calls `POST /tasks/:id/transition {force: true}`
and the move skips a gate: one or more `requires` rules, or the
distinct-reviewer gate, listed as `distinct_reviewer` (see
[workflow-preconditions.md](workflow-preconditions.md)). The purpose
is to make the override visible without reading the audit log — both
the task's claimant and the current reviewer are notified so the
decision isn't silent.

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

Fired when a task lands on `done` via a self-merge in the async
human-in-the-loop governance tier (`governanceMode: AWAITS_CONFIRMATION`).
The three-tier policy model is:

- `AUTONOMOUS` — single-actor project, no gates, no notifications.
  Replaces the legacy `soloMode: true` flag.
- `AWAITS_CONFIRMATION` — agent may self-merge, but every human on the
  team gets a `self_merge_notice` so the merge is visible without
  gating the flow. Replaces `soloMode=false, requireDistinctReviewer=false`.
- `REQUIRES_DISTINCT_REVIEWER` — dual-control. The merge is blocked
  upstream by `checkSelfMergeGate`, so no notice is emitted. Replaces
  `requireDistinctReviewer: true`.

The legacy `soloMode` / `requireDistinctReviewer` boolean columns are
still readable through the deprecation window but new code should go
through `resolveGovernanceMode` (`backend/src/lib/governance-mode.ts`),
which prefers the enum column and falls back to the flags when it's
null.

Recipients are every `teamMember` of the project's team, excluding the
merging human (if the actor is human). Agents do not receive this
signal — it is specifically a human-visibility channel for
agent-driven or potentially-self-reviewing activity.

Emission sites (one per PR-merge-to-done path):
- `POST /api/github/pull-requests/:n/merge`
- `POST /api/tasks/:id/merge` (task_merge verb)
- `POST /api/tasks/:id/finish` with `autoMerge: true` (review-approve + work-finish branches)
- `POST /api/tasks/:id/finish` mid-flight autoMerge recovery

Audit record: `task.self_merge_notice_emitted` with `via`, `actorType`,
`mergeSha`, and `recipientCount`.

Signal emission is best-effort: the merge has already succeeded on
GitHub and on the task row by the time the notice is attempted, so a
DB blip during emission is swallowed and logged to stderr. The audit
log remains the authoritative record.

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
