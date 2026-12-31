# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- `github pr create`: the help text and the docs say that the task must be claimed and in a work state, because the backend now answers `403` or `409` otherwise. Text only, no behavior change in the CLI.
- `review approve` and `review request-changes`: the help text and `docs/commands.md` say that an agent token must hold the task's review claim first, because the backend now answers `403` without it. Text only, no behavior change in the CLI.
- Docs only: `docs/commands.md` and `docs/workflows.md` say whose consent the GitHub delegation commands need: the user who created the agent token, as a team member with GitHub connected.
- Docs only: `docs/configuration.md` now points to **Team settings → API Tokens** as the place tokens are minted (the API Tokens section lives on the team settings page). Wording only.
- `tasks start` prints `expectedFinishState: none (finish is refused from this stage)` when the backend sends `null` (a multi-stage workflow's first stage, such as the `coding-agent` template's `spec`), and an `advanceTargets` line when the backend lists stages the task can be advanced to; the `StartResult` type carries both. A four-state start prints as before.
- `tasks list --project --status` checks only that each value has the shape of a workflow state name (lowercase letters, digits and underscores, at most 64 characters) and lets the backend judge which names exist, so a state of a custom workflow works and an unknown name shows the backend's 400. The task-id prefix search (`tasks get|start|finish|...` with a short id) keeps searching the built-in statuses first; when that finds nothing it reads the workflow list of each project you can see and pages the pool once more over the extra state names (its own 10-page budget), so a task in a custom state resolves by prefix. A prefix that already resolves, or is ambiguous, in the built-in pool costs no extra request. If a project's workflow list cannot be read, a "no task found" message says so.

### Added

- `tasks start` gains `--branch <name>`: the branch goes with the start request, so a task of a workflow that requires a branch on the start edge starts in one call. A task that already has a branch keeps it, and a review claim ignores it. Without the option the request is unchanged.
- `tasks claim` gains `--force-reason <text>` (at least 10 characters, required with `--force`, `--force-reason` alone is an error); both are checked before any request. `--force` alone could never succeed under confidence enforcement mode BLOCK because the server needs a reason.
- `tasks finish`, `tasks abandon`, `github pr create` and `github pr merge`
  gain an optional `--operation-key <key>` flag and now always send an
  `Idempotency-Key` header (and, for the two `github pr` commands, the
  same value as the `idempotencyKey` body field) on every call. When the
  flag is omitted, a fresh key is generated per invocation. This closes the
  gap where a task or PR operation on a provisioned or pilot-scoped project
  (with `GROUNDING_RUNTIME_CONFIG` enabled) previously reached the backend
  with no operation key and got a `400 grounding_operation_key_required`.
  Passing the same `--operation-key` value again on retry makes that retry
  idempotent for `github pr create` and `github pr merge` on both the
  grounding and the legacy route (a retry sent while the first call is still
  in flight may run once more; the legacy dedupe covers retry-after-completion),
  and for `tasks finish`/`tasks abandon` only for a grounding-provisioned task;
  see the legacy-compatibility note below for what happens elsewhere.
  - Legacy compatibility: `tasks finish` and `tasks abandon` reach the
    backend's legacy task-completion handlers unchanged on any task the
    grounding runtime doesn't enforce, including an UNPROVISIONED task on an
    otherwise-enabled backend (the grounding middleware's `next()` falls
    through to the legacy handler for that case). Those legacy handlers
    ignore the `Idempotency-Key` header entirely, so a retried
    `--operation-key` gives no dedupe there -- the key is sent, but nothing
    reads it. `github pr create` and `github pr merge` are different: even
    on their legacy (non-grounding) routes, the backend uses the request's
    own key for its own dedupe, independent of grounding enforcement. It
    stores one row per successful call, swept out by TTL; a retry with the
    same key and the same payload replays the stored 2xx response (marked
    `_idempotent_replay: true`); the same key with a different payload
    returns `409`.
- `tasks create` gains `--debug-flavor` / `--no-debug-flavor` and
  `--depends-on <task-id>` (repeatable), bringing the human CLI to parity
  with the REST and MCP create surfaces. `--debug-flavor` forces
  debug-flavor classification (the grounding hint at `task_pickup`),
  `--no-debug-flavor` suppresses it; with neither flag the backend runs
  its title/label heuristic as before. `--depends-on` declares blocking
  task ids in the same project. Both are create-time only.
- `tasks list` gains an `ID` column (the first 8 hex characters of the
  task UUID) in table output. `tasks get`, `tasks start`, `tasks finish`,
  `tasks comment`, `tasks abandon`, `tasks submit-pr`, `tasks update`,
  `tasks respec`, `tasks instructions`, `tasks claim`, `tasks status`,
  `tasks release`, `review approve`, and `review request-changes` now all
  accept that short id as a prefix in place of the full UUID. A full UUID
  still short-circuits with zero network calls, so scripted callers are
  unaffected. Prefix search is scoped to the caller's team, sorted
  newest-first to match `tasks list`, and pages up to 2000 tasks (10 pages
  of 200) before giving up; hitting that cap without a match is disclosed
  in the error instead of being reported as a plain "no such task".
- `tasks create` now prints the confidence score/threshold, missing
  fields, and next actions returned by the backend alongside the created
  task, instead of silently discarding them. The exit code is unaffected
  by a low or blocking score -- this is purely informational, never a gate.
- `tasks list --project` now fills the `PROJECT` column even when the
  backend's project-scoped endpoint doesn't attach `project` to each row
  itself.

### Fixed

- The id-prefix resolver (`tasks get`/`start`/`finish`/`comment` and
  friends) can now resolve a `backlog`-status task's id prefix, instead of
  reporting a misleading "no task found matching id prefix" and requiring
  the full UUID. Resolving the id is discovery only, not a claim grant: a
  claim-oriented command still gets the server's `403
  backlog_not_promoted` if the resolved task hasn't been promoted out of
  backlog by a human. `tasks list --project --status backlog` is also now
  accepted (the project-scoped browse endpoint already supported it
  server-side).

### Changed

- `--json` and `--quiet` are now mutually exclusive: passing both is a
  hard error (exit 1) before any network call, instead of one flag
  silently winning. This fixes scripts that accidentally passed both from
  getting confusing, half-explained output.
- **BREAKING:** `tasks create --json` now emits the full `{ task,
  confidence }` envelope instead of just the task. Scripts that read the
  created id via `.id` must switch to reading it via `.task.id`.
- Help texts: `tasks claim --force` describes the operator override of the confidence gate, `tasks finish --auto-merge` names the AUTONOMOUS governance requirement on a work claim, and `tasks respec` says the task must be open or backlog and unclaimed.

### Security

- `loadConfig` now warns (POSIX only) when the config file
  `~/.agent-tasks.json` — which holds the API token — is accessible by
  group or other (mode broader than 0600), pointing the user at
  `chmod 600`. It warns rather than refuses so existing setups keep
  working.

- Note: the id-prefix search pool now includes backlog tasks, so the newest-first capped window is shared with them; ambiguity and capping stay loudly reported.

## [0.3.0] - 2026-04-27

Adds the v2 verb API surface (mirroring the agent-tasks MCP tools
`task_pickup` / `task_start` / `task_finish` / `task_abandon` /
`task_submit_pr`) plus project gate discovery. Old v1 subcommands keep
working for now but emit a one-line stderr deprecation warning per process.

### Added

- `pickup` — `POST /api/tasks/pickup`. Polymorphic inbox; returns one of
  `{kind: signal | review | work | idle}` in a single call. Replaces
  polling `tasks list` plus separate `signals` checks.
- `tasks start <task-id>` — `POST /api/tasks/:id/start`. Atomic claim +
  transition, polymorphic on task state. Returns the task, project, and
  `expectedFinishState` so callers know what `tasks finish` will target.
- `tasks finish <task-id>` — `POST /api/tasks/:id/finish`. Polymorphic on
  the claim held: work-claim takes `--result` / `--pr-url`; review-claim
  takes `--outcome approve|request_changes` / `--result`. Both honor
  `--auto-merge` and `--merge-method`.
- `tasks abandon <task-id>` — `POST /api/tasks/:id/abandon`. Releases work
  OR review claim and resets state.
- `tasks submit-pr <task-id>` — `POST /api/tasks/:id/submit-pr`. Writes
  `--branch` / `--pr-url` / `--pr-number` onto a work-claimed task without
  finishing — needed by projects that gate `task_finish` on
  `branchPresent`.
- `projects effective-gates <slug-or-id>` —
  `GET /api/projects/:id/effective-gates`. Lists which workflow gates apply
  to a project and why. Resolves slugs locally before hitting the
  UUID-only endpoint.

### Deprecated

- `tasks claim` → use `tasks start`
- `tasks release` → use `tasks abandon`
- `tasks status <id> <state>` → use `tasks start` / `tasks finish`
- `review approve` → use `tasks finish --outcome approve`
- `review request-changes` → use `tasks finish --outcome request_changes`
- `review claim` → use `tasks start` (polymorphic on review-state tasks)
- `review release` → use `tasks abandon`

Each deprecated command emits one stderr warning the first time it runs in
a process, then stays quiet. Wire-format unchanged — pre-0.3.0 scripts
keep working.

### Notes

- Pre-existing test `loadConfig > exits if no endpoint configured` fails on
  developer machines that have `~/.agent-tasks.json` configured because
  the test deletes env vars but doesn't isolate from the config-file
  fallback. Untouched by this release; tracked separately.

## [0.2.0] - 2026-04-13

Fills the v0.1.0 coverage gap against the agent-tasks API so users don't
have to reach for `curl`. Every endpoint the backend exposes is now a CLI
command.

### Added

- `tasks create <project-slug-or-id>` — wraps `POST /api/projects/:id/tasks`.
  Accepts slug or UUID; supports `--title` (required), `--description`,
  `--priority`, `--workflow`, `--due-at`, `--external-ref`, and repeatable
  `--label`. Priority is validated before the slug resolve so typos fail fast.
- `tasks get <task-id>` — `GET /api/tasks/:id` without the instructions overhead.
- `tasks release <task-id>` — releases a claimed task back to the pool.
- `projects list` — list projects visible to the current token.
- `projects get <slug-or-id>` — fetch a single project by slug or UUID.
- `github pr create` — delegate PR creation via the backend
  (`POST /api/github/pull-requests`). A team member with `allowAgentPrCreate`
  consent acts on the agent's behalf.
- `github pr merge <pr-number>` — delegate merge via the backend with
  `--method merge|squash|rebase` (default: `squash`).
- `github pr comment <pr-number> <body>` — delegate PR comment via the backend.

### Security

- Bumped `vitest` devDep `^2.1.0` → `^3.2.4` to clear two medium Dependabot
  alerts in the transitive chain: GHSA-4w7w-66w2-5vf9 (vite `.map` path
  traversal) and GHSA-67mh-4wv8-2f99 (esbuild dev-server CORS). Dev-only, no
  runtime impact.

## [0.1.0] - 2026-04-13

Initial public release of agent-tasks-cli — a standalone CLI client for
local AI agents.

### Added

- `tasks list` — list tasks with optional status and project filters
- `tasks claim <task-id>` — claim a task for the current agent
- `tasks status <task-id> <state>` — transition a task to a new workflow state
  (valid states: `open`, `in_progress`, `review`, `done`)
- `tasks update <task-id>` — update `--branch`, `--pr-url`, `--pr-number`, etc.
- `tasks comment <task-id> <message>` — post a comment on a task
- `tasks instructions <task-id>` — fetch the authoritative agent instructions
  (state, allowed transitions, required fields, confidence score)
- `review approve <task-id>` — approve a task with optional `-c <comment>`
- `review request-changes <task-id>` — request changes on a task
- `review claim <task-id>` — acquire the single-reviewer lock
- `review release <task-id>` — release the review lock
- `signals` — poll the signal inbox for pending signals
- `signals ack <signal-id>` — acknowledge a signal
- Configuration via env vars (`AGENT_TASKS_ENDPOINT`, `AGENT_TASKS_TOKEN`) or
  `~/.agent-tasks.json` / `~/.config/agent-tasks/config.json`
- `--json` and `--quiet` output modes across list commands
- Colored terminal output with status formatting
- CI pipeline (GitHub Actions): typecheck, build, test
