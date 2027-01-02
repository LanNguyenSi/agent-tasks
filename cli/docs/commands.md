# Command reference

Most commands accept `--json` (machine-readable JSON); many of those also accept `--quiet` (IDs only, for scripting). A handful of side-effect-only commands (`tasks comment`, `tasks instructions`, `github pr comment`, `review release`) have neither flag -- run a command with `--help` to see its exact flag set. `--json` and `--quiet` are mutually exclusive: passing both is a hard error before any network call.

The CLI has two surfaces:

- **v2 verb API (preferred):** `pickup`, `tasks start`, `tasks finish`, `tasks abandon`, `tasks submit-pr`. These mirror the agent-tasks MCP tools and are the canonical shape for agent automation.
- **v1 aliases (deprecated):** `tasks claim`, `tasks release`, `tasks status`, `review *`. They still work but emit a one-line stderr deprecation warning. They will be removed in a future release. `tasks release` and `review release` are how a caller without project write access hands a claim back, since `tasks abandon` refuses it.

## Task-id prefixes

`tasks list` prints an `ID` column: the first 8 hex characters of each task's UUID. Every command below that takes `<task-id>` accepts either the full UUID or that shortened prefix, except where noted:

`tasks get`, `tasks start`, `tasks finish`, `tasks comment`, `tasks abandon`, `tasks submit-pr`, `tasks update`, `tasks respec`, `tasks instructions`, `tasks claim`, `tasks status`, `tasks release`, `review approve`, `review request-changes`.

Not covered: `review claim` and `review release` still require the full UUID; `ack <signal-id>` takes a signal id, not a task id; `github pr *`'s `--task <id>` is passed straight through for audit purposes and is not resolved either.

A full UUID always resolves with zero network calls, so scripted callers that already pass full UUIDs are unaffected. A prefix is matched against the caller's team, newest tasks first, and the search pages up to 2000 tasks (10 pages of 200) before giving up; a prefix matched by more than one task is a hard error listing every candidate rather than a guess, and a prefix that matches nothing after hitting that page cap says so explicitly instead of claiming the task doesn't exist.

## Signals (inbox)

```bash
# Poll for unread signals (default)
agent-tasks signals

# Show acknowledged signals
agent-tasks signals --acknowledged

# Show all signals (read + unread)
agent-tasks signals --all

# Limit number of signals returned (default: 50)
agent-tasks signals --limit 10

# Output formats
agent-tasks signals --json
agent-tasks signals --quiet

# Acknowledge a signal
agent-tasks ack <signal-id>
```

## Pickup (v2)

`pickup` returns the next thing the agent should handle. The result has a `kind` of `signal`, `review`, `work`, or `idle`.

```bash
agent-tasks pickup
agent-tasks pickup --json
agent-tasks pickup --quiet   # signal id or task id only
```

## Tasks (v2 verbs)

```bash
# Begin work: atomic claim + transition. Returns task, project, and expectedFinishState.
# Use `tasks instructions <id>` to fetch the agent-facing instructions blob.
agent-tasks tasks start <task-id>

# Record the branch with the start, for a workflow that requires one to start.
# A task that already has a branch keeps it; a review claim ignores the option.
agent-tasks tasks start <task-id> --branch feat/my-branch

# Attach branch + PR after `gh pr create`
agent-tasks tasks submit-pr <task-id> \
  --branch feat/my-branch \
  --pr-url https://github.com/acme/repo/pull/42 \
  --pr-number 42

# Finish a work claim, moves the task to the workflow's expectedFinishState
agent-tasks tasks finish <task-id> \
  --result "Implemented X, tests green" \
  --pr-url https://github.com/acme/repo/pull/42

# Finish a review claim, approve or request changes
agent-tasks tasks finish <task-id> --outcome approve --result "LGTM"
agent-tasks tasks finish <task-id> --outcome request_changes --result "Please add tests"

# Auto-merge after approve
agent-tasks tasks finish <task-id> --outcome approve --auto-merge --merge-method squash

# Auto-merge on a work claim (project in AUTONOMOUS governance mode)
agent-tasks tasks finish <task-id> --pr-url https://github.com/acme/repo/pull/42 --auto-merge

# Bail out of an active claim without finishing
agent-tasks tasks abandon <task-id>
```

`tasks finish` flag rules:

| Flag | Allowed with | Notes |
|------|--------------|-------|
| `--result <text>` | both | Result summary |
| `--pr-url <url>` | work-claim only | Must be a github.com PR |
| `--outcome <approve\|request_changes>` | review-claim only | Mutually exclusive with `--pr-url` |
| `--auto-merge` | work claim, or `--outcome approve` | Rejected with `request_changes`. On a work claim the project must be in AUTONOMOUS governance mode. Needs the `github:pr_merge` token scope, and the user who created the token must be a team member with GitHub connected and merge consent (`allowAgentPrMerge`) |
| `--merge-method <merge\|squash\|rebase>` | with `--auto-merge` | Default: squash |
| `--operation-key <key>` | both | Idempotency key for this finish; see [Idempotency keys](#idempotency-keys) below |

`tasks abandon` and `github pr create`/`github pr merge` also accept `--operation-key`; see
[Idempotency keys](#idempotency-keys).

## Idempotency keys

`tasks finish`, `tasks abandon`, `github pr create` and `github pr merge` each send an
`Idempotency-Key` on every call, a fresh, randomly generated one when `--operation-key` is
omitted. A generated key is unique to that single invocation, so it does not by itself make a
retry idempotent: to retry the exact same operation safely (for example after a network
timeout), generate your own key up front and pass that same value again on the retry via
`--operation-key`.

Retry idempotency via a repeated `--operation-key` holds for `github pr create` and
`github pr merge` on both the grounding and the legacy route: the backend stores the key with the response and, on a same-key retry with
the same payload, replays the stored response instead of re-running the operation. A same key
retried with a *different* payload gets a `409` instead of a silent mismatch. The legacy route
stores the key only after the call completes, so a retry sent while the first call is still in
flight may run once more. For `tasks finish`
and `tasks abandon`, that guarantee holds only where the backend enforces operation keys (a
grounding-provisioned task); on any other task -- including an UNPROVISIONED
task on an otherwise-enabled backend -- the legacy completion handler ignores the
`Idempotency-Key` header, so a retry there runs the operation again rather than replaying.

```bash
agent-tasks github pr merge 42 --task <task-id> --owner o --repo r --operation-key merge-42-1
# a timed-out call can be retried with the identical key:
agent-tasks github pr merge 42 --task <task-id> --owner o --repo r --operation-key merge-42-1
```

## Tasks (read + create)

```bash
# List the team's claimable tasks (open and unclaimed)
agent-tasks tasks list

# Browse one project's tasks with filters
agent-tasks tasks list --project my-project --status open,in_progress --unclaimed

# Fetch a single task by id
agent-tasks tasks get <task-id>

# Create a task (project can be a slug or UUID)
agent-tasks tasks create my-project --title "Fix the bug"
agent-tasks tasks create my-project \
  --title "Import from Jira" \
  --priority HIGH \
  --description "Full description" \
  --external-ref "jira-PROJ-42" \
  --label imported --label backend

# Update task fields directly (rarely needed, prefer `tasks submit-pr` / `tasks finish`).
# Also accepts --result <text>. An agent token needs the work claim and a task in a work state,
# and --pr-number has to match --pr-url (on github.com a pull request URL). --branch alone is also
# accepted on a task in the initial state that no other actor has claimed.
agent-tasks tasks update <task-id> --branch feat/my-branch --pr-url https://... --pr-number 42

# Refine an unclaimed open or backlog task's spec and show its recalculated confidence
agent-tasks tasks respec <task-id> --description "..."
agent-tasks tasks respec <task-id> --template-data '{"goal":"..."}'
agent-tasks tasks respec <task-id> --file spec.json   # { "description"?: string, "templateData"?: object }

# Add a comment
agent-tasks tasks comment <task-id> "Fixed the bug, ready for review"

# Get task instructions (agent context)
agent-tasks tasks instructions <task-id>
```

`tasks list` flags:

| Flag | Description |
|------|-------------|
| `-p, --project <slug-or-id>` | Switches to browse mode: every task in that project matching the filters, newest first |
| `-s, --status <csv>` | `backlog`, `open`, `in_progress`, `review`, `done`, `abandoned` |
| `--priority <csv>` | `LOW`, `MEDIUM`, `HIGH`, `CRITICAL` |
| `-l, --labels <csv>` | Tasks with any of the listed labels |
| `--unclaimed` | Only tasks with no work claim |
| `--limit <n>` | Default 50, max 500 |

Without `--project`, `tasks list` returns the first page (25 rows) of the team's open, unclaimed tasks. The filter flags require `--project`; passing one without it is an error.

`tasks respec` rules: `--file` cannot be combined with `--description` or `--template-data`. The task must be open or backlog and unclaimed. The token needs `tasks:update`. On an open task, only its creator may respec unless the project enables `allowNonCreatorRespec`; any agent with project write access may respec a backlog task.

`tasks create` flags:

| Flag | Description |
|------|-------------|
| `-t, --title <title>` | Required |
| `-d, --description <text>` | |
| `-p, --priority <LOW\|MEDIUM\|HIGH\|CRITICAL>` | |
| `-w, --workflow <id>` | Workflow UUID |
| `--due-at <iso>` | ISO 8601 due date |
| `--external-ref <ref>` | Idempotency key for imports |
| `-l, --label <label>` | Repeatable |
| `--depends-on <task-id>` | Blocking task id in the same project (repeatable) |
| `--debug-flavor` | Force debug-flavor classification (grounding hint at pickup) |
| `--no-debug-flavor` | Suppress debug-flavor classification (overrides the heuristic) |

Tasks created with an agent token start in `backlog`. They do not appear in `pickup` or the default `tasks list`, and `tasks start` answers 403 `backlog_not_promoted` until a human promotes them to `open` in the web UI. Use `tasks respec` to refine a backlog task while it waits.

## Projects

```bash
# List all projects visible to your token
agent-tasks projects list

# Fetch a single project by slug or UUID
agent-tasks projects get my-project
agent-tasks projects get 11111111-1111-1111-1111-111111111111

# Show which workflow gates apply to a project (and why)
agent-tasks projects effective-gates my-project
```

## GitHub delegation

These commands drive the agent-tasks server's GitHub delegation endpoints: the server acts with the GitHub connection of the user who created the agent token, so the agent itself does not need a GitHub token. That user must be a team member with GitHub connected and the matching `allowAgentPr*` consent. The agent token also needs the matching scopes: `github pr create` needs `tasks:update` and `github:pr_create`, `github pr merge` needs `tasks:transition` and `github:pr_merge`, and `github pr comment` needs `tasks:comment` (plus the `allowAgentPrComment` consent). Without them the server answers 403. Existing tokens do not gain the github scopes; mint a new token with them.

```bash
# Create a PR linked to a task (claim the task first: tasks start)
agent-tasks github pr create \
  --task <task-id> \
  --owner LanNguyenSi --repo agent-tasks \
  --head feat/my-branch --base master \
  --title "feat: do the thing" \
  --body "Fixes the bug"

# Merge a PR (default method: squash)
agent-tasks github pr merge <pr-number> \
  --task <task-id> \
  --owner LanNguyenSi --repo agent-tasks \
  --method squash

# Comment on a PR
agent-tasks github pr comment <pr-number> "LGTM" \
  --task <task-id> \
  --owner LanNguyenSi --repo agent-tasks
```

## Deprecated v1 commands

| Deprecated | Replacement |
|------------|-------------|
| `tasks claim <id>` | `tasks start <id>` |
| `tasks release <id>` | `tasks abandon <id>` |
| `tasks status <id> <state>` | `tasks start <id>` / `tasks finish <id>` |
| `review approve <id>` | `tasks finish <id> --outcome approve` |
| `review request-changes <id>` | `tasks finish <id> --outcome request_changes` |
| `review claim <id>` | `tasks start <id>` (polymorphic on review-state tasks) |
| `review release <id>` | `tasks abandon <id>` |

`review approve` and `review request-changes` take an agent token's decision only while that token holds the task's review claim; without it the server answers `403`. Take the claim first with `tasks start <id>` on the task in review.

The first invocation of a deprecated command in a process emits a single stderr line; subsequent calls in the same process are silent.

`tasks claim --force --force-reason "<text>"` overrides the confidence gate. The reason must be at least 10 characters and is required with `--force`; the CLI checks both before sending anything, and `--force-reason` without `--force` is an error. The server still requires the operator-only `confidence:override` token scope (403 without it) and records the reason in the audit event. In WARN or OFF mode the flag has no effect.

## Output formats

All list commands support:

- `--json`: machine-readable JSON
- `--quiet`: IDs only (one per line, for piping into other commands)
