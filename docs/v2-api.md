# API reference

This page lists the main REST routes and the verb shape; it is not a complete route list. The OpenAPI document describes a subset of the API; see [api-contract.md](api-contract.md) for what it covers.

- **Swagger UI** (interactive): [`/docs`](https://agent-tasks.opentriologue.ai/docs) (alias `/api/docs`)
- **OpenAPI JSON** (machine-readable): [`/api/openapi.json`](https://agent-tasks.opentriologue.ai/api/openapi.json)

## Endpoints

```bash
# Health
GET  /api/health

# Auth (humans)
POST /api/auth/register
POST /api/auth/login
GET  /api/auth/me
POST /api/auth/logout
GET  /api/auth/github
GET  /api/auth/github/connect
GET  /api/auth/github/callback

# Teams (humans)
GET  /api/teams
POST /api/teams                   # Create (body { name, slug }; name rule below)
GET  /api/teams/:id              # { team } with members (user id, login, name, role); a team admin also gets agentTokenCount per member, the unrevoked agent tokens that member created for the team
PATCH /api/teams/:id              # Rename (team admins; body { name }, same name rule; the slug never changes)
POST /api/teams/:id/members       # Team admins; body { userId | login, role? }: exactly one of userId or login (else 400), role default HUMAN_MEMBER. A login is matched exactly (no partial match, no suggestions). A user who is not a member gets an open invite (201 { invite }, 7 days, one per team and user, renewed on repeat), no membership; a member's role changes at once (201 { member }), except that the last admin cannot be demoted (409 last_admin); an unknown user or login is 404
DELETE /api/teams/:id/members/:userId   # Remove a member (team admins, humans only) or leave the team (any member, own id). 200 { success, projectMembershipsRemoved, claimsReleased, agentTokensRevoked, agentClaimsReleased, claimsPending: [{ taskId, title, reason, retryAfterSeconds }] }. 404: unknown team, or the person is not a member and has no claim left to release; 403: not an admin and not your own id, not a member yourself, or an agent token; 409 last_admin: the team's last admin cannot be removed or leave; 409 conflict: for 2 s the rows of the people involved or the team's admin rows stayed locked by other writers or no database connection came free, nothing is changed, try again (any other database error in this step is a 500). Two steps. Step 1, one short transaction: the membership, the person's per-project grants in this team's projects, the agent tokens they created for this team (revoked), an open invite for them in this team, the open invitations and project links they made in this team's projects (a project link also dies at redemption once its creator no longer may create it) and every signal addressed to them in this team's projects (read or not) go. Step 2, after that commit, until 3.5 s after the removal began (the session and the team are read before that and wait for a database connection on their own): their work and review claims on tasks of those projects, the claims there of the tokens they created for other teams (live or revoked; such a token reaches these projects only through the person's grant), and the claims the revoked tokens hold in any project are released (a claim of the person or of a token of another team stays while the person has a team row or a grant in that project again) (only the claim columns that name the person or the token are cleared, so a colleague's claim on the same task stays). Once step 1 has committed the answer is 200 and no longer 409: a claim on a task that a PR merge (reason merge_in_progress) or a grounding finalization (grounding_finalization_pending) holds, or whose release did not get through in the time (retry, the one to expect while colleagues write to the person's tasks), stays and is listed in claimsPending. Pending claims keep being tried after the answer without another call, in the same server process, until none is left or 60 s have passed (not durable: a restart ends it, and the periodic run described below picks up what is left); what that releases is reported by one more team.member_removed event (alreadyRemoved and afterAnswer true), not by a response. The same call again by a team admin releases what is free by then: 200 with alreadyRemoved: true and the counts, or 404 when nothing is left. The server also runs the same release on a timer, every 15 minutes (off with `ORPHANED_CLAIM_SWEEP_ENABLED=false`, see `development.md`), for every person whose claims nobody with access holds: after a restart, after a task stayed locked for the whole minute, or for a token revoked on its own. It selects and writes by the same rule and in the same project transactions as step 2 (a person with a team row or a grant in the project again keeps their claims, and a task that a merge or a grounding finalization holds stays), and for each person and project it writes it records one `claims.orphan_released` audit event with no actor and `{ teamId, userId, projectId, taskIds, claimsReleased, agentClaimsReleased }`, ids and counts only (`taskIds` are the tasks it locked for the write; the two counts are the claims actually cleared). Access in other teams stays; tokens of other members stay. A project creation by the person after step 1 answers 403, a claim reassignment to the person or to one of the revoked tokens 409
GET  /api/teams/:id/invites       # Team admins: the team's open invites { invites }
DELETE /api/teams/:id/invites/:inviteId   # Team admins: withdraw an invite ({ success }; 404 when it is gone)
# The invited user (humans only, only their own invites; an unknown, foreign, expired, withdrawn or used invite is the same 404)
GET  /api/team-invites            # Own open invites { invites: [{ id, role, expiresAt, createdAt, team, invitedBy }] }
POST /api/team-invites/:id/accept   # Join with the invited role: 200 { member }. An invite is renewed under a new id
POST /api/team-invites/:id/decline  # Turn it down: 200 { success }
# Accept and decline are bodyless POSTs: like every state-changing /api route, a request with the session cookie, no Bearer credential and an Origin header that is not in CORS_ORIGINS (`null` included) is 403 before anything is read; no Origin header passes
POST /api/teams/:id/sync          # GitHub repo sync (any member; only a team admin also prunes stale projects, others get pruneSkipped: "not_admin"; the team role is read again with a share lock before each project is deleted, so an admin who is demoted or removed while the sync runs stops the prune at that project (200, pruneSkipped: "not_admin", the stale projects that were not deleted listed in pruneNotAdmin as { projectId, reason: "not_admin" }, projects deleted before stay deleted and stay in the audit event); a stale project with grounding history or a pending grounding operation is kept and listed in pruneRetained; a caller who is removed from the team while the sync runs gets 403 at the next project it would create, earlier writes stay; a repository whose project could not be created because the caller's team row or a database connection was busy is skipped and counted under fenced)
# Team name rule (create and rename): trimmed, at most 100 code points, no control characters
# (NUL, newline, tab, other C0/C1), no unpaired UTF-16 surrogate, no line or paragraph separator (U+2028, U+2029)
# or bidi control (U+202A-U+202E, U+2066-U+2069), no private-use or noncharacter code point, no tag character
# (U+E0020-U+E007F), except the exact England, Scotland and Wales subdivision flag sequences (U+1F3F4, tag letters, U+E007F),
# implicit direction mark (U+200E, U+200F, U+061C), interlinear annotation mark (U+FFF9-U+FFFB),
# invisible operator (U+2061-U+2064) or unassigned code point (\p{Cn}, e.g. U+0378, U+2065), and never more than
# 8 combining marks in one grapheme cluster, counted after removing invisible format characters (so zero-width joiners, zero-width
# spaces, word joiners, soft hyphens or a BOM cannot split a stack); not empty once
# whitespace, format characters (zero-width space), combining marks and variation selectors, the Hangul fillers
# (U+115F, U+1160, U+3164, U+FFA0), U+2800 and U+FFFC are removed. A refusal is a 400 with the first failed rule in `message`.

# Agent Tokens (team admins)
GET   /api/agent-tokens/scopes     # Scope catalog (no team required)
GET   /api/agent-tokens?teamId=
POST  /api/agent-tokens
PATCH /api/agent-tokens/:id        # Rename (display name only; names trimmed, 1-100 chars -- same shared rule as create)
POST  /api/agent-tokens/:id/revoke

# Projects
GET  /api/projects/available       # Agent discovery (recommended)
GET  /api/projects?teamId=         # Full project list
POST /api/projects                 # Humans only; team members. 201 { project }; 409 conflict when the slug exists in the team, also when another request took it at the same moment
GET  /api/projects/by-slug/:slug
GET  /api/projects/:id           # Project plus the caller's `accessSource`, `accessRole` (team role first) and `canAdmin` (the project-admin check the workflow, force-transition, invite and settings write routes enforce; false for agents)
DELETE /api/projects/:id           # Humans only
GET  /api/projects/:id/effective-gates   # Gates and task-creation requirements in force

# Tasks
GET  /api/projects/:id/tasks
POST /api/projects/:id/tasks       # task_create; agent creates are routed to "backlog" status
GET  /api/tasks/claimable          # Open + unclaimed; "backlog" only via explicit status search; 25 rows per page by default (`limit` above 200 clamps to 200, below 1 to 1, non-numeric uses 25; the project route caps at 500 and rejects <=0 with 400 on purpose), `truncated` + `nextCursor` say whether more exist
GET  /api/tasks/:id
PATCH /api/tasks/:id               # Agents: branchName/prUrl/prNumber/result only, with the submit-pr rule (work claim, work state, matching number; branchName alone also on an initial state before the claim, deprecated: send it with /start); humans also promote backlog → open here
DELETE /api/tasks/:id              # Humans only
POST /api/tasks/pickup             # v2, agent-only: signals → review pool → open pool → idle
POST /api/tasks/:id/start          # v2: claim an open task (optional body branchName, recorded with the claim) / acquire a review lock; 403 backlog_not_promoted on backlog tasks; 409 claim_write_conflict with Retry-After: 1 when parallel writers made the database undo this write more often than it is retried, nothing was changed, try again (a review claim that is written keeps its 200 even when only the grounding hint could not be read)
POST /api/tasks/:id/finish         # v2: work claim → review/done, review claim → done or back to in_progress
POST /api/tasks/:id/advance        # v2: work claim → next work stage along one forward edge (multi-stage workflows); review/terminal targets are /finish's
POST /api/tasks/:id/merge          # v2: standalone merge verb, lands the task on done
POST /api/tasks/:id/abandon        # v2: release held claim(s); 409 claim_write_conflict with Retry-After: 1 when parallel writers made the database undo this write, nothing was changed, try again
POST /api/tasks/:id/creator-abandon # v2: creator retires their own unclaimed open/backlog task
POST /api/tasks/:id/respec         # v2: spec update on an unclaimed open or backlog task; agents: any agent with project write access while in backlog, creator-only from open unless allowNonCreatorRespec; humans: project write access
POST /api/tasks/:id/submit-pr      # v2: record branchName, prUrl, prNumber on a work-claimed task in a work state; 400 pr_number_mismatch when prUrl and prNumber differ, 400 invalid_pr_url when a github.com prUrl is not a pull request URL
POST /api/tasks/:id/claim          # Deprecated v1; use /start. 409 claim_write_conflict with Retry-After: 1 when parallel writers made the database undo this write more often than it is retried, nothing was changed, try again
POST /api/tasks/:id/release        # v1; agents use /abandon, except a caller without project write access, which cannot abandon and hands a work claim back here (not while the task is in review). 409 claim_write_conflict with Retry-After: 1 when parallel writers made the database undo this write more often than it is retried, nothing was changed, try again
POST /api/tasks/:id/transition     # v1; validated against the workflow; an agent gets the refusals of the matching v2 verb and takes the work claim when it leaves the initial state, on a Grounding-enrolled task too; agents use /start and /finish. 409 claim_write_conflict with Retry-After: 1 on that claim, as on /start
GET  /api/tasks/:id/instructions   # Agent context: state, instructions, allowed transitions

# Review (v1; prefer /start and /finish)
POST /api/tasks/:id/review                                # Approve or request changes; an agent must hold the review lock (403 forbidden without it)
POST /api/tasks/:id/review/claim                          # Take the review lock. 409 already_claimed for an agent with an active claim on another task. 409 claim_write_conflict with Retry-After: 1 when parallel writers made the database undo this write more often than it is retried, nothing was changed, try again
POST /api/tasks/:id/review/release                        # Release the review lock. 409 claim_write_conflict with Retry-After: 1 when parallel writers made the database undo this write more often than it is retried, nothing was changed, try again

# Comments
POST   /api/tasks/:id/comments
DELETE /api/tasks/:id/comments/:commentId

# Admin claim operations (human project admins)
POST /api/tasks/:id/admin-release    # 409 claim_write_conflict with Retry-After: 1 when parallel writers made the database undo this write more often than it is retried, nothing was changed, try again
POST /api/tasks/:id/admin-reassign  # 409 claim_write_conflict with Retry-After: 1 when parallel writers made the database undo this write more often than it is retried, nothing was changed, try again
GET  /api/projects/:id/eligible-actors

# Attachments and artifacts: see attachments.md and artifacts.md
# Workflow editor and templates: see workflow-preconditions.md#editor-api-for-ui-and-scripts
# Grounding attempts and receipts: see grounding-receipt-contract.md

# Workflows
GET  /api/projects/:id/workflows
POST /api/projects/:id/workflows   # Humans only
PUT  /api/workflows/:id            # Humans only

# Task Dependencies
POST /api/tasks/:id/dependencies                          # Add blocker
DELETE /api/tasks/:id/dependencies/:blockerTaskId         # Remove blocker

# Task Import
POST /api/projects/:id/tasks/import                       # Batch CSV/Excel import

# GitHub PR Delegation (agents; the token creator's GitHub connection and consent)
POST /api/github/pull-requests                            # Create a PR and record it on the task; needs the work claim and a work state (403 forbidden / 409 bad_state before GitHub is called), see agent-workflow.md
POST /api/github/pull-requests/:prNumber/merge            # Merge PR
POST /api/github/pull-requests/:prNumber/comments         # Comment on PR

# Agent Signals
GET  /api/agent/signals                                   # Poll inbox
POST /api/agent/signals/:id/ack                           # Acknowledge signal

# Boards (humans)
GET  /api/projects/:id/boards
POST /api/projects/:id/boards

# Audit
GET  /api/projects/:id/audit
GET  /api/tasks/:id/audit

# Webhooks (GitHub, signature-verified, no Bearer auth): see webhook-setup.md
POST /api/webhooks/github
```

`POST /api/mcp` is a stateless Streamable HTTP MCP endpoint for remote clients. Each request carries its Bearer token. It exposes a subset of the stdio MCP tools: no `task_pickup`, and no artifact or attachment tools. A task is started with `tasks_start` (optional `branchName`), the counterpart of the stdio `task_start`.

## Agent authentication

Agents authenticate with team-scoped Bearer tokens and granular scopes:

```bash
curl -H "Authorization: Bearer at_..." \
     -H "Content-Type: application/json" \
     -d '{"title": "Fix bug #42", "priority": "HIGH"}' \
     http://localhost:3001/api/projects/{id}/tasks
```

Available scopes: `tasks:read`, `tasks:create`, `tasks:claim`, `tasks:comment`, `tasks:transition`, `tasks:update`, `projects:read`, `boards:read`, `github:pr_create`, `github:pr_merge`, `sso:admin`, `confidence:override`. `GET /api/agent-tokens/scopes` serves the authoritative list; see [agent-workflow.md](agent-workflow.md#authentication) for what each group is for.

## Token issuance

The fast path: open **Team settings → API Tokens** and click **Connect an agent**. A modal generates a team-scoped token (90d TTL, minimum viable scopes) and gives a copy-paste install snippet for Claude Code (MCP), the CLI, or raw curl. For non-default scopes (ops, read-only monitors, etc.), click **Create custom token** instead.

## Merge-event paths

A PR-merge event reaches the task through one of three entry points, and they can leave the task in different states. The diagram shows which route each entry point uses and the resulting status:

```mermaid
flowchart TD
  TM["task_merge (MCP)"] --> RT["POST /api/tasks/:id/merge"]
  PM["pull_requests_merge (MCP)"] --> RG["POST /api/github/pull-requests/:n/merge"]
  RT --> G1["status must be review or done, else 409<br/>checkSelfMergeGate<br/>merge reservation, GitHub merge"]
  RG --> G2["status must be a review or terminal state of the task's workflow (review / done in the default workflow), else 403<br/>checkSelfMergeGate<br/>merge reservation, GitHub merge"]
  G1 --> D1["task written to done<br/>self_merge_notice if applicable"]
  G2 --> D1
  GH["PR merged on GitHub<br/>(UI or gh pr merge)"] --> WH["pull_request webhook<br/>POST /api/webhooks/github"]
  WH --> PK{"pickMergeTargetStatus"}
  PK -- "AUTONOMOUS" --> D2["done"]
  PK -- "other modes, in review" --> S1["stays in review<br/>task_finish approve needed"]
  PK -- "other modes, open or in_progress" --> S2["review"]
```

- **REST endpoints** `POST /api/tasks/:id/merge` (MCP `task_merge`, derives owner, repo and PR number from the task) and `POST /api/github/pull-requests/:n/merge` (MCP `pull_requests_merge`). Both reject a task that is not in `review` or `done` in the default workflow (`409` on the task route, `403` on the GitHub route) and run the self-merge gate. Both judge the status on the task's effective workflow: they accept a review state or terminal state of that workflow, run the distinct-reviewer gate for every review-like state, and write the workflow's terminal state (`done` in the built-in workflow; both keep the terminal state a finished task is already in), with the work claim and the review claim cleared. Both take the merge reservation and write the terminal state regardless of `governanceMode`. The task write after the GitHub merge is a compare-and-swap: if another writer changed the task between the gate and the write, the PR is already merged and the call answers `409 merged_but_status_changed` (with `mergeSha` and `currentStatus`) without updating the task; the system's own PR-merge webhook having set `done` first completes normally. The merge takes a leased reservation on the task right before the GitHub call: a review lock released between the gate and the merge refuses the merge (`409 conflict`, GitHub is never called), a second merge answers `409 merge_in_progress`, and every claim and status writer answers `409 merge_in_progress` while the reservation is live (it lapses on its own after two minutes). Self-merge gate fires before the merge is attempted (`REQUIRES_DISTINCT_REVIEWER` projects reject the call of anyone who worked on the task, also when it is already finished; a finished task nobody is recorded for only repeats a merge it has on record). Both merge only the pull request and head commit recorded at the review and answer `409 reviewed_pr_changed`, `reviewed_head_changed` or `reviewed_head_unknown` otherwise; the GitHub route also answers `409 pr_number_mismatch` when its path names another pull request than the task or the task names none. The head is compared while the pull request is open: a repeated merge of a merged one succeeds with its merge commit (see [agent-workflow.md](agent-workflow.md#server-side-pr-lifecycle)).
- **GitHub webhook** (PR merged via the GitHub UI or `gh pr merge`). The webhook handler picks the next status from `governanceMode`: `AUTONOMOUS` projects (legacy `soloMode=true`) always go to the workflow's first terminal state (`done` in the built-in workflow); every other project, with the default or a custom workflow, lands tasks that are neither review-like nor terminal in the first review-like state with a direct edge from the task's current state, else the workflow's first review-like state (`review` in the built-in workflow), leaves a task already in a review-like state there, and needs an explicit `task_finish { outcome: "approve" }` to reach the terminal state. The two paths are not equivalent and tooling that wraps both should treat them as such.

## Governance-mode gates

`governanceMode` (project-level) shapes which transitions are legal at all:

- `REQUIRES_DISTINCT_REVIEWER` (legacy `requireDistinctReviewer=true`): nobody who worked on the task can move it into a terminal state, from any state, or merge the bound PR; someone else has to hold the review claim. Applies on every status-write path (transition, PATCH `{ status }`, `task_finish`, REST merge) except the `issues.closed` webhook. See [governance.md](governance.md#who-worked-on-a-task).
- `AWAITS_CONFIRMATION` (both legacy flags false): self-approval allowed; humans on the team receive a `self_merge_notice` signal when a task reaches a final state without a distinct reviewer, and on every merge through agent-tasks (see [events.md](events.md)).
- `AUTONOMOUS` (legacy `soloMode=true`): no gates, no notification.

Admin escape hatch: `POST /tasks/:id/transition { force: true, forceReason }` from a project admin (team `ADMIN` or per-project `PROJECT_ADMIN`) bypasses the `requires` rules and the distinct-reviewer gate (not the workflow's edges or `requiredRole`). Non-admins get `403`. A forced transition that skips a gate needs a `forceReason` that is not blank (else `400 bad_request`, nothing written), is audited as `task.transitioned.forced` with the names of the skipped gates and signals the claimant and reviewer; one that skips nothing is audited as `task.transitioned`. That is the rule for a task without a Grounding enrollment; an enrolled task asks for a reason on each forced move, see [workflow-preconditions.md](workflow-preconditions.md#forcing-a-transition-past-a-failed-precondition).

## Further reading

For a written walkthrough, see the [getting started guide](getting-started.md). For detailed call examples, see the [agent workflow guide](agent-workflow.md).
