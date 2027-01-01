# Webhook setup guide

How to connect GitHub webhook events to agent-tasks for automatic PR lifecycle sync.

**This is entirely optional.** Without webhooks, everything works manually — agents and humans claim tasks, set PR fields, and transition status themselves. Webhooks add automated timeline entries and status transitions.

## What you get

- **Activity timeline**: PR opened, review approved, changes requested, merged etc. appear in the task detail UI
- **Auto-transitions**: "changes requested" from a counted reviewer (see [Which reviews count](#which-reviews-count)) sends a task back to `in_progress`; PR merged moves it to `done` in `AUTONOMOUS` projects and to `review` otherwise; a closed issue moves its `[GH #N]` task to `done`
- **PR binding**: tasks are matched to PRs via a 4-tier strategy: `prNumber` → `prUrl` → `branchName` → title pattern `[PR #N]` (all but `prUrl` only for tasks whose PR is in the delivery's repo; `branchName` only for a PR whose head is in the delivery's repo; the title pattern never for a task whose title starts with `[GH #`)

See [review-automation-policy.md](review-automation-policy.md) for the full event → side-effect matrix.

## 1. GitHub App permissions

The GitHub App needs these **repository permissions**:

| Permission | Level | Why |
|---|---|---|
| Contents | Read & write | Push events, branch sync |
| Pull requests | Read & write | PR events, create PRs |
| Issues | Read & write | Issue lifecycle sync |
| Metadata | Read-only | Repo discovery |
| Workflows | Read & write | CI status |
| Administration | Read & write | Only if managing repo webhooks via API |

After changing permissions, the installation owner must **accept the new permissions** at `https://github.com/settings/installations` — look for the "review and accept" banner. Until accepted, new permissions are not active on installation tokens.

## 2. App-level webhook

Configure the webhook on the **GitHub App itself** (not per-repo). This covers all repositories where the app is installed — no per-repo setup needed.

In your GitHub App settings → General → Webhook:

| Field | Value |
|---|---|
| Active | Yes |
| Webhook URL | `https://your-domain.com/api/webhooks/github` |
| Content type | `application/json` |
| Secret | A random string (same as `GITHUB_WEBHOOK_SECRET` below) |
| SSL verification | Enable |

Under "Permissions & events" → "Subscribe to events", enable:
- **Pull request**
- **Pull request review**
- **Push**
- **Issues** (optional: an opened issue creates a task, a closed issue completes it; see the matrix below)

**Why app-level instead of per-repo?** GitHub App installations on user-owned repos cannot manage webhooks via API (403). An app-level webhook covers all repos automatically and requires no per-repo configuration.

## 3. Server environment

Generate a webhook secret and configure the server:

```bash
# Generate secret
openssl rand -hex 32

# Add to server .env
GITHUB_WEBHOOK_SECRET=<the-generated-secret>

# Restart backend
docker compose -f docker-compose.prod.yml up -d backend
```

With `GITHUB_WEBHOOK_SECRET` left empty, the receiver rejects every delivery with `401` in every `NODE_ENV`, because it cannot authenticate the sender. This is one rule for both receivers: the legacy one (mounted unless grounding is enabled) and the grounding one (mounted on the same path with `GROUNDING_RUNTIME_CONFIG` with `enabled: true`) take the decision from the same code. Only for local development without a GitHub App, set `ALLOW_UNSIGNED_WEBHOOKS=true` (exactly that value) next to the empty secret: the backend then accepts unsigned payloads with a logged warning, and only while `NODE_ENV` is not `production` (a `production` backend ignores the opt-in, answers `401` and logs why). `docker-compose.prod.yml` does not forward the opt-in. With the secret set, every mode verifies the signature and answers `401` when it is missing or wrong, and the opt-in has no effect.

## With external grounding enabled

When `GROUNDING_RUNTIME_CONFIG` is set, the same URL and secret are served by the grounding webhook service instead of the handlers described below. A repeated delivery returns its stored result, and a database or audit failure rolls back and lets GitHub retry (`503 grounding_webhook_pending`). Merged-PR and issue-close events for provisioned tasks are recorded as pending observations instead of completing the task. The states the service writes come from the task's own workflow, as in the legacy handlers: the terminal state, the post-merge review state and the target of a changes-requested review (a review state with no non-terminal edge out keeps its status). A write into a terminal state clears the work and the review claim in the same transaction.

Which pull request binds a task by branch name or title pattern (see [Task ↔ PR binding](#task--pr-binding)) and [which reviews count](#which-reviews-count) are decided as in the legacy handlers. As there, a counted review that moves a task out of its review state clears the review claim and keeps the work claim, unless the target is the initial state (possible in a custom workflow): then the work claim is released too and `task.released` is written. What differs: a changes-requested review moves a task only on an exact binding (the task's repo, `prNumber` and `prUrl` all name the PR); a review that is not counted is recorded as an observation (timeline entry containing "not a counted reviewer, task not changed", audit row `task.github.observed` with `reason: reviewer_not_counted`). For a held task, or one whose enrollment is not valid, a changes-requested review is recorded as pending under that reason. See [grounding-receipt-contract.md, "Configured GitHub webhook observations"](grounding-receipt-contract.md#configured-github-webhook-observations).

## Event → side-effect matrix

| GitHub event | Precondition | Task transition | Timeline entry |
|---|---|---|---|
| `pull_request_review` (approved) | Any | None | "Review approved by {reviewer}" |
| `pull_request_review` (changes requested, [counted reviewer](#which-reviews-count)) | Task in `review` | `review → in_progress`; the review claim is cleared, the work claim stays (released when a custom workflow sends the task back to its initial state) | "Changes requested by {reviewer}" |
| `pull_request_review` (changes requested, any other reviewer) | Any | None | "Changes requested by {reviewer} (not a counted reviewer, task not changed)"; an audit row `task.reviewed` with `event: changes_requested_not_counted` |
| `pull_request_review` (commented) | Any | None | "Review comment by {reviewer}" |
| `pull_request_review` (dismissed) | Any | None | "Review dismissed for {reviewer}" |
| `pull_request` (merged) | Task not `done` or `backlog` | `governanceMode: AUTONOMOUS`: `* → done`; any other mode: `open`/`in_progress → review`, `review` unchanged (approval through `task_finish` still required) | "PR #N merged by {user}" |
| `pull_request` (closed, no merge) | Task not `done` or `backlog` | None | "PR #N closed without merge" |
| `pull_request` (merged) | Repo bound to no project, or no open task of the bound project carries the PR | None | None; a warn line with `repo` and `prNumber` and an audit row `task.reviewed` with `event: pr_merged_unmatched` and `reason: no_project` (no project on the row) or `no_task`. With several projects bound to the repo the warn and rows appear only when none of them matched. A task bound to the PR by exact `prUrl`, or by `prNumber` with no `deliverableRepo` or one equal to the repo (case-insensitive), that is already `done` or `backlog` writes neither (a reused branch name or a `[PR #N]` title does not) |
| `pull_request` (opened) | No matching task | None, no task is created (an audit row `task.reviewed` with `event: pr_opened_unmatched` is written) | None |
| `pull_request` (opened) | Matching task found | Backfills prNumber/prUrl/branchName where unset (branchName only from a head in the delivery's repo and only when the stored prUrl and prNumber are empty or name this PR; prUrl not next to the stored number of another PR, prNumber not next to the stored URL of another PR); a backfill writes an audit row `task.pr_submitted` with `source: github_webhook` and the previous and new values | "PR #N opened: {url}" |
| `issues` (opened) | Project `githubRepo` names the repo (compared case-insensitively) | Creates task `[GH #N] <title>` in the initial state of the project's default workflow (`open` in the built-in one) and sends `task_available` to the team's claim-eligible agents | None |
| `issues` (closed) | Task titled `[GH #N]`, not `done` or `backlog` | `* → done` | None |
| `push` | — | None | Updates project sync timestamp |

## How a delivery is processed

The sequence below shows the order of the signature check, the delivery dedup, the early `200` and the asynchronous dispatch, and where a merged PR's target status is chosen:

```mermaid
sequenceDiagram
  participant GH as GitHub
  participant R as routes/webhooks.ts<br/>POST /api/webhooks/github
  participant S as github-webhook.ts<br/>handlers
  participant DB as Database
  GH->>R: delivery (X-Hub-Signature-256,<br/>X-GitHub-Event, X-GitHub-Delivery)
  R->>R: verify HMAC (401 on mismatch,<br/>or when the secret is unset in production)
  R->>DB: claimWebhookDelivery(delivery id)
  alt delivery id already claimed
    R-->>GH: 200 received, duplicate
  else first delivery
    R-)S: dispatch by X-GitHub-Event (not awaited)
    R-->>GH: 200 received
    S->>DB: findTasksByPr (not done, not backlog)
    S->>S: pickMergeTargetStatus on a merged PR<br/>(AUTONOMOUS: done, review-like: unchanged,<br/>else the first review state with an edge from the current one,<br/>or the workflow's first review state)
    S->>DB: compare-and-swap status write
    S->>DB: acknowledge signals when moved to done
  end
  Note over R,S: a processing error is logged,<br/>the delivery stays claimed and is not reprocessed
```

Delivery semantics:

- The endpoint answers `200` before the event is processed, so a green entry in Recent Deliveries does not prove that the side effect ran.
- Each `X-GitHub-Delivery` id is processed at most once. A redelivery of the same id answers `{ "received": true, "duplicate": true }` and does nothing.
- A delivery whose processing failed is logged (`error processing webhook event`, with the delivery id, the event and the repo) and not retried.
- A merged-PR delivery that matched no project or no open task is logged as a warn line and written as a `pr_merged_unmatched` audit row (see the troubleshooting table).
- Dedup records expire after `IDEMPOTENCY_TTL_DAYS` (default 30).

## Task ↔ PR binding

When a webhook event arrives, agent-tasks matches it to a task using this priority. The rules for `branchName` (only the delivery's repository) and for the title pattern (never a `[GH #` title) hold for both the legacy and the grounding receiver:

1. **`prNumber`**: strongest match, set by agents via `task_submit_pr` (`POST /api/tasks/:id/submit-pr`) or `PATCH /api/tasks/:id`. PR numbers repeat across repositories and a project can hold tasks that deliver into several repos, so this arm only matches a task whose PR lives in the delivery's repo: its `deliverableRepo` when set (compared with the delivery's `owner/repo` case-insensitively and literally), otherwise the project's own repo. The `branchName` and title arms apply the same scope; the `prUrl` arm does not (a full PR URL is repo-specific). The legacy handler does not look across projects: a task whose `deliverableRepo` differs from its project's repo is moved by neither repo's deliveries and is closed through the API; only the Grounding webhook path (mounted when Grounding is configured) reaches it
2. **`prUrl`**: set by agents or backfilled from webhook
3. **`branchName`**: matches the PR's head branch (`head.ref`), only when the head repository (`head.repo.full_name`) is the delivery's repository, compared case-insensitively. A PR from a fork, or whose source repository was deleted, matches no task by branch name and its branch name is not backfilled; a match by `prNumber`, `prUrl` or the title pattern applies to it as to any other PR
4. **`title pattern`**: legacy fallback, matches `[PR #N]` in task title. A task whose title starts with `[GH #`, the title the issue handler gives a task it creates, is never matched by this pattern, whichever repository the PR's head is in

Results are deduplicated across all strategies. Only tasks that are not `done` or `backlog` are returned.

**For reliable binding, agents should always set `prNumber` and `branchName` on their tasks.**

## Which reviews count

For both the legacy and the grounding receiver, a "changes requested" review moves a task only when one of these holds:

- GitHub reports the reviewer's `author_association` with the repository as `OWNER`, `MEMBER` or `COLLABORATOR`;
- a member of the project's team has connected the reviewer's GitHub account in agent-tasks. The account is matched by GitHub user id, never by login name.

Every other review, `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR` and `NONE` included, is recorded on the timeline and changes no task. GitHub may report a private organisation member with a weaker `author_association`; such a reviewer counts only through a connected GitHub account in the team. A review by a bot without one of the three associations does not move a task.

By default GitHub lets any user submit an approving or change-requesting review on a public repository, and a repository can limit this in its settings: see [Managing pull request reviews in your repository](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/managing-pull-request-reviews-in-your-repository).

## Verifying the setup

After configuration, GitHub sends a `ping` event. Check deliveries:
- GitHub App settings → Advanced → Recent Deliveries
- Or via API: `GET /app/hook/deliveries` (requires JWT auth)

Then check an end-to-end PR binding:
1. Create a task and start it, passing `branchName` to `task_start` (or set it afterwards with `PATCH /api/tasks/:id { branchName }`).
2. Open a PR from that branch on the connected repo.
3. Check that the task has `prNumber` and `prUrl` set and that its Activity timeline shows "PR #N opened".

## Troubleshooting

| Problem | Cause | Fix |
|---|---|---|
| 401 on webhook delivery | `GITHUB_WEBHOOK_SECRET` mismatch or not set (an empty secret is refused unless `ALLOW_UNSIGNED_WEBHOOKS=true` is set for local development) | Ensure server env matches the secret in App settings |
| Events delivered but no task updated | No task matches the PR by `prNumber`, `prUrl`, `branchName` (not for a PR from a fork) or a `[PR #N]` title (not a title that starts with `[GH #`) (a task whose `deliverableRepo` is another repo is never matched by this handler; close it through the API or use the Grounding webhook path), or the project `githubRepo` does not name the repo full name (the comparison ignores letter case) | Set `githubRepo` to `owner/repo` and record the branch or PR on the task |
| A PR was merged but the task did not move (still `in_progress` or `review`, work claim still held) | The merged delivery never reached the backend, or reached it and matched nothing. Either the GitHub App is not installed on that repo, or the delivery failed or was never sent (check the App installation per repo and **Recent Deliveries** for a `pull_request` delivery with `action: closed` for the merge); or the repo is bound to no project (the legacy receiver compares `githubRepo` with the repo full name GitHub sends, `owner/repo`, case-insensitively and otherwise exactly: no trimming, no clone URL, while the configured Grounding webhook path canonicalises both sides through the SQL function `grounding_github_repo`, which also trims), or no open task carries the PR by `prNumber`, `prUrl`, `branchName` or a `[PR #N]` title (a task already `done` or still in `backlog` is not matched; only an exact `prUrl` match, or a `prNumber` match in the delivery's repo, of such a task counts as the echo of an earlier merge and silences the diagnostics) | Look for the warn line `merged pull request matched no project` or `merged pull request matched no open task` in the backend log (fields `repo`, `prNumber`, `reason`; the Grounding webhook service says `matched no task` and adds the `deliveryId`), and for the audit row `task.reviewed` with `event: pr_merged_unmatched` (a `no_project` row has no project). With no warn line the delivery did not arrive: fix the installation or redeliver from Recent Deliveries. Then bind the task (`task_submit_pr`) or fix `githubRepo`. An agent whose token lacks `github:pr_merge` cannot move the task itself: the operator closes it in the UI |
| A "changes requested" review did not move the task | The reviewer is not counted (timeline entry "not a counted reviewer"), or the task is not in a review state. With external grounding enabled also: the task has no exact binding to the PR, the task is held, or its enrollment is not valid | See [Which reviews count](#which-reviews-count) and [With external grounding enabled](#with-external-grounding-enabled); a reviewer who is a member of the project's team can connect that GitHub account in the settings |
| Delivery succeeds but no side effects | Event type not subscribed or action not handled | Check event subscriptions in App settings |
| Delivery shows 200 but nothing changed | Processing runs after the response | Check the backend log |
| Redelivered event has no effect | Deliveries are processed at most once per delivery id | Apply the change manually |
| 403 when creating repo-level webhooks | GitHub Apps can't manage hooks on user-owned repos | Use app-level webhook instead (this guide) |
| New permissions not working | Installation hasn't accepted updated permissions | Accept at github.com/settings/installations |
