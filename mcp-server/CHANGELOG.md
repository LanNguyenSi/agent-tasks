# Changelog

All notable changes to `@agent-tasks/mcp-server` are documented here.

## Unreleased

- `task_respec` tool text and `workflow_primer` say project write access where they said project access, as does the `pull_requests_create` refusal without a message. `task_submit_pr` tool text: the task must be in a work state of its workflow, else the backend answers `409`. Text only, no behavior change in the server.
- `task_finish` tool text and `workflow_primer`: where a custom workflow sends `request_changes` back to its initial state `open`, the backend now releases the work claim, and the task is started again with `task_start`. Text only, no behavior change in the server. Upgrade note: an agent that resumed with `task_finish` or `task_submit_pr` after such a return calls `task_start` first.
- A missing branch at the start now names the one call that meets it: a `task_start` refused for `branchPresent` alone recommends `task_start` again with `branchName` (it used to recommend `task_submit_pr`, which needs a claim the refused start did not give). The `branchPresent` corrective and `workflow_primer` say the same.
- `pull_requests_create` tool text: the agent must hold the task's work claim and the task must be in a work state, because the backend now answers `403` or `409` otherwise; a `409` that names a created pull request is recorded with `task_submit_pr`. Text only, no behavior change in the server.
- `review_approve` and `review_request_changes` tool text: an agent must hold the task's review claim before the call, because the backend now answers `403` without it in every governance mode. Text only, no behavior change in the server.
- GitHub delegation texts (tool descriptions, the `pull_requests_create` refusal, the `ciGreen` and `prMerged` correctives, README) name the user who created the agent token as the one whose GitHub connection and consent are needed. Text only, no behavior change in the server.
- `task_pickup` tool text: it no longer says you cannot review tasks you authored. Review tasks are offered whoever created them; the distinct-reviewer rule bars the work claimant of a task, who gets the `409 already_claimed` while that claim is active, and `task_start` enforces the rule when the review is claimed. Text only, no behavior change.
- `task_create` tool text: `deliverableRepo` is settable only by a human project admin, at create or later; an agent token or a non-admin caller that passes it gets `403` from the backend and no task is created. The `cross_repo_pr_rejected` teaching error from `task_submit_pr` no longer suggests setting `deliverableRepo` at create time and points the agent to the operator instead (within the 240-character recipe budget, so it is no longer clipped). The `no_effective_repo` teaching error and its `workflow_primer` entry tell the agent to ask a project admin (team ADMIN or PROJECT_ADMIN). Text only, no behavior change in the server.
- A `400 no_effective_repo` from `pull_requests_create` or the legacy-gated `pull_requests_comment` (the backend refuses a body-supplied target repository when the task has no effective deliverable repo) maps to its own teaching error instead of the generic degrade: code `no_effective_repo`, the backend message passed through, and a recipe that names both writable fields (the task's `deliverableRepo`, the project's `githubRepo`) and sends the agent to ask a project admin (team ADMIN or PROJECT_ADMIN) to set one; there is no self-service fix, so `allowedNext` is `["task_note"]`. `workflow_primer`'s trap list carries the entry (its sanity ceiling raised for it). Tests: `tests/errors.test.ts`, `tests/primer.test.ts`.

### Fixed

- A start refused for `prPresent`, alone or with other gates, lists `task_start` in `allowedNext`, which its recipe says to call again. A refused start through the legacy-gated `tasks_claim` or `tasks_transition` gets the same advice as through `task_start`, read from the backend's new `workStart` field; with an older backend the verb decides as before. `workflow_primer` says the same for a missing branch.
- A `task_start` refused for `prPresent`, alone or with other gates, now says to ask the operator to record the PR on the task or change the gate; it used to name `task_submit_pr`, which needs the claim the start refused. `task_create` and `task_start` tool text: they name the GitHub access check on `deliverableRepo` and say that a blank stored branch name counts as none.
- `review_claim` tool text: it says that an agent holding an active claim on another task gets `already_claimed`, which the backend now applies to the review claim. `task_pickup` tool text: a task that cannot be started for lack of a start edge is not offered as work. `workflow_primer`: the `already_claimed` entry names the deprecated `tasks_claim` and `review_claim` next to `task_pickup` and `task_start`. Text only, no behavior change in this package.
- `task_merge` tool text: it said `alreadyMerged` describes the GitHub pull request's own merge state. Outside Grounding the answer is always `false`; with Grounding it is `true` when the pull request was merged before the dispatch. Text only, no behavior change.

## 0.19.0

- The `forbidden` teaching error for the Grounding write verbs (`pull_requests_create`, `pull_requests_merge`, `task_merge`, `task_finish`, `task_abandon`, `task_grounding_attempt_create`) now follows a backend that names the failed precondition in the 403 `message`: a message naming a missing `github:*` scope (`Token missing scope: ...`) gets the admin re-mint text with an empty `allowedNext`, since an existing token never gains a scope, and a 403 with no message (an older backend, or a deliberately bare no-access answer) gets that verb's own list of possible preconditions as the recipe. A non-empty backend message is otherwise passed through unchanged, and a verb outside the six makes no causal claim.
- Dependencies: `@modelcontextprotocol/sdk` `^1.29.0` -> `^1.32.2`, plus the dev dependencies (`@types/node` `^22.20.5`, `tsx` `^4.23.15`, `typescript` `^5.9.3`, `vitest` `^4.1.12`). No behavior change.
- `pull_requests_comment` now passes its tool name into error mapping, and a `400 cross_repo_pr_rejected` from it gets its own teaching error (the comment targets a PR outside the task's effective repo, `deliverableRepo` when set, otherwise the project's own repo; comment on a PR in that repo or use `task_note`; `allowedNext: ["task_note"]`) instead of the `task_submit_pr` recipe. Other verbs' recipes are unchanged.
- README and the missing-token error text: the token pointer now names the real location, **Team settings → API Tokens** (the API Tokens section lives on the team settings page). Text only, no behavior change.
- Tool text for `task_advance` on a Grounding-provisioned task: the `409 precondition_failed` message now names the edge the backend evaluated and the rules that failed (not every configured gate of the edge). The `task_advance` description, `workflow_primer` and the README say so. Tool text only.
- The `task_merge` description and the PR-lifecycle section comment name the self-merge gate as the backend enforces it: the 403 refusal fires when the project's governance mode resolves to `REQUIRES_DISTINCT_REVIEWER` (legacy `requireDistinctReviewer=true` while `governanceMode` is unset; an explicit `governanceMode` overrides the legacy flag, and `AWAITS_CONFIRMATION` is exempt), not whenever `requireDistinctReviewer` is enabled with a governance mode other than AUTONOMOUS. Tool text only, no behavior change.
- `task_advance` on a Grounding-provisioned task: a current backend advances it through the Grounding mutation protocol instead of refusing it. A `409 precondition_failed` from `task_advance` (that route's gate refusal, which names the edge's gates in `message` but sends no `failed[]`) now gets its own teaching error (recipe `task_submit_pr` for a branch or PR gate, then retry `task_advance`) instead of the generic shape, and a bare `403 forbidden` from `task_advance` lists its possible preconditions (the edge's `requiredRole`, write access lost under the lock, a key another caller used). `grounding_advance_unsupported` stays in the catalog for older backends, marked legacy in its recipe and in `workflow_primer`. The `task_advance` description, `workflow_primer`'s several-stages flow and trap list, and the README no longer say the advance refuses a provisioned task.
- New v2 tool `task_advance` (`POST /api/tasks/:id/advance`): moves a task the caller holds the work claim on along one forward edge of a multi-stage workflow (the target is listed later in the workflow's states) to the next work stage, keeping the claim. Optional `to` (a workflow state name), `operationKey` (forwarded as `Idempotency-Key`; the advance route always dedupes a same-key retry) and `include:["task"]`. The receipt is `{ ok, task, transition, next? }`: `transition` is the move made, `next` names another `task_advance` or the `task_finish` from the reached stage with its gates. `errors.ts` adds `advance_use_finish`, `advance_ambiguous` and `advance_target_invalid` (409, each with `detail.choices`), and a `precondition_failed` from `task_advance` retries `task_advance`. `workflow_primer` and the handshake primer describe the several-work-stages flow; the receipt-shape line gains `transition?`. Tracker b0e607e9.
- Teaching errors: `grounding_advance_unsupported` (legacy: sent only by an older backend; 409, `task_advance` on a Grounding-provisioned task: `tasks_get`, the operator's Grounding transition route, or `task_abandon`) joins the catalog, and a `precondition_failed` from `task_advance` where only `branchPresent` failed recommends a draft PR plus `task_submit_pr`, or `task_abandon` and `task_start` with `branchName`. `workflow_primer`'s several-stages flow says to pass `branchName` to `task_start`.
- `task_start`'s slice passes through `expectedFinishState: null` (the finish from the start stage would be refused) and `advanceTargets` (the stages `task_advance` can reach from there, only when non-empty); a four-state start receipt is unchanged.
- The `forbidden` teaching error for a missing `github:pr_merge` scope adds, after the admin re-mint text, that a PR merged outside agent-tasks whose task did not move is not helped by retrying `task_merge`: ask the operator to close the task in the UI. `workflow_primer` gained a "Merged outside agent-tasks" section with the same recipe and a pointer to the troubleshooting in `docs/webhook-setup.md`.
- `tasks_transition`, `tasks_list` and `project_tasks` take a workflow state name as a bounded string (lowercase letters, digits and underscores, 1 to 64 characters) instead of a fixed list of the four built-in names plus `backlog` and `abandoned`, so a status filter or transition can name a state of a custom workflow. The backend judges the name against the task's or project's workflow and an unknown one comes back as its 400, unchanged. The tool descriptions keep the built-in names as examples for the default workflow. `tools/list` now publishes a string with a `pattern` and `maxLength` where it published an `enum`; the accepted built-in names are unchanged.

## 0.18.0

- The package now runs zod 4 (`^4.6.7`, closing GHSA-mrhx-c7xc-m3w5, which is fixed only in the v4 core). The tool input shapes use the v4 API and the two helpers in `src/zod-formats.ts`: `z.guid()` keeps the zod 3 `.uuid()` accept-set, `isoDatetime()` (the union of `z.iso.datetime()` and `z.iso.datetime({ precision: -1 })`) reproduces the zod 3 `.datetime()` accept-set including the minute-precision form (`HH:MMZ`), and `urlString()` (a `URL.canParse` refine) reproduces the zod 3 `.url()` accept-set AND output (the value is never trimmed and tab/CR/LF are never stripped from it). On `tools/list` the `prUrl` fields (`task_finish`, `tasks_update`) and the `url` field (`task_artifact_create`) therefore drop `format: "uri"` (without a format on the branch, `tasks_update`'s nullable `prUrl` is emitted as `type: ["string", "null"]` instead of an `anyOf` pair), and the `dueAt` fields (`task_create`, `tasks_create`) are published as an `anyOf` of the seconds and minute patterns instead of one `format: "date-time"` entry. The generic 400 zod-issue summary reads both wire forms of an enum mismatch, zod 3 (`invalid_enum_value` with `options`) and zod 4 (`invalid_value` with `values`), producing the same `allowed` string, so one mcp-server build works against an old (zod 3) and a new (zod 4) backend; release it together with or before the zod 4 backend deploy, because older versions still get a structured error but lose the allowed-values hint on enum errors against the new backend.
- Rejections report stable codes and messages through the two helpers: a value `isoDatetime()` rejects reports code `invalid_union` with message `Invalid datetime` (the zod 3 `.datetime()` gave a single `invalid_string` with that message for a malformed string and `invalid_type` for a non-string), and a string `urlString()` rejects reports code `custom` with message `Invalid url` (a non-string still reports `invalid_type`).
- `tools/list` also changes through the same zod 4 SDK converter the backend MCP endpoint uses: `additionalProperties: false` is no longer emitted for ordinary input objects (unknown keys are still stripped at runtime, and explicitly strict sub-objects keep the keyword), a `uuid` field gains a `pattern` next to `format: "uuid"`, integer fields gain `maximum`, record fields gain `propertyNames`, and the priority-list `$ref` is inlined.
- The `task_merge` description names `governanceMode` AUTONOMOUS (legacy `soloMode=true` only a fallback while `governanceMode` is unset) as the switch that allows a self-merge, matching `task_finish`.
- Tool descriptions and the workflow primer match backend behavior: `task_finish` names `governanceMode` AUTONOMOUS (not `soloMode`) for work-claim `autoMerge`, `task_creator_abandon` covers open and backlog tasks, `task_create` no longer names `task_pickup` as a confidence gate, `task_submit_pr` and the `cross_repo_pr_rejected` entry use the task's deliverable repo when set, and `backlog_not_promoted` is no longer attributed to `task_pickup`.
- `creator_abandon_conflict` also matches the backend's new `Task must be open or backlog and unclaimed to creator-abandon` text (the older text still maps); its recipe names backlog.

## 0.17.0

- `task_create` and `task_respec` describe that each `templateData` spec field may be a string or a list of strings. The tool descriptions are the only change here; the list handling is in the backend. Tracker task 8908e2a2.
- `task_start` documents that an `open` task is refused with a 409 (bad state) when the caller holds its review claim in a project that requires a distinct reviewer. The tool description is the only change here; the refusal comes from the backend. Tracker task 0b045884.
- The `allowed` list in a generic 400 enum detail now renders a numeric enum option as its number (for example `a|2|b`); only other non-string options still render as `?`. A backend unit test pins the `templateData` request-body key on the task create and respec schemas, so renaming it fails a test instead of silently breaking the mcp-server's `templateData.*` error paths. Tracker task 8caceafb.
- The `allowed` list in a generic 400 enum detail renders a non-string enum option as `?` instead of dropping it, so the list is never silently partial. `tests/task-type-parity.test.ts` now also pins the JSON-serialized zValidator body for an invalid `templateData.taskType`. Tracker task 30c0fe08.
- `task_create` and `task_respec` name the allowed `templateData.taskType` values (`bugfix`, `feature`, `refactoring`, `security`, `migration`, `docs`) in the `templateData` description. `tests/task-type-parity.test.ts` pins the list to the backend `taskTypeSchema`, so a backend change fails the test until the description follows. Tracker task feea2dbb.
- The generic 400 degrade for a zod `invalid_enum_value` issue now carries the allowed values in an `allowed` field (joined with `|`), instead of leaving them in a message clamped to 40 characters.
- The backend's `409 merge_in_progress` (a claim or status write refused while a pull request merge holds the task) maps to a `merge_in_progress` teaching error whose recipe is to call `tasks_get` until the merge has settled and then retry. `workflow_primer` names it in the error trap list (its sanity ceiling moved from 7500 to 7700 characters).
- `tasks_list` rejects a `cursor` longer than 200 characters (a cursor is a task id, 36 characters).
- `tasks_list` documents that the backend response carries `truncated` (more rows exist after the page) and that a call without `limit` returns at most 25 rows. The tool description is the only change here; the field itself comes from the backend.

## 0.16.0

- `task_respec` and its teaching error now describe both eligible states, `open` and `backlog`. The conflict mapper accepts both old and new backend 409 messages during staggered deployment.

**BREAKING**: `task_finish`, `task_merge`, `task_abandon`, `pull_requests_create`
and `pull_requests_merge` now always send an operation/idempotency key: the
caller's explicit value when given, otherwise a fresh one generated per call
(`crypto.randomUUID()`). An unconfigured (legacy) backend keeps working, and a
provisioned Grounding backend always receives a key. The legacy
`/api/tasks/:id/{finish,merge,abandon}` routes have no key field and never read
the `Idempotency-Key` header, so they ignore it. The legacy
`/api/github/pull-requests*` routes do not ignore the body `idempotencyKey`
field the PR tools also send: they dedupe on it (one `tool_invocations` row per
successful call, pruned by the idempotency TTL sweep; a same-key retry replays
the stored 2xx response with `_idempotent_replay: true`; the same key with a
different payload returns 409).

A generated key is not stable across separate calls: it makes a single attempt
safe but does nothing for a retry. Passing your own key on both the original
call and the retry makes the retry idempotent only where the receiving route
enforces operation keys:

- `pull_requests_create` and `pull_requests_merge`: on every backend. The
  legacy PR routes dedupe on the body key as described above, and the
  Grounding GitHub router keys its durable operation on the same value.
- `task_finish`, `task_merge` and `task_abandon`: only for a provisioned task
  on a Grounding-configured backend. On an unconfigured backend, or for an
  unprovisioned task, the request either reaches the legacy handler, which
  ignores the key, or, for a remote merge (`task_merge`, or `task_finish` with
  `autoMerge`) where grounding enforcement applies to the task, is refused
  with 409 `grounding_enrollment_required` before any effect. Either way a
  retry is not deduplicated.

Key formats in this stdio package, both breaking narrowings versus 0.15.0
(where both PR tools accepted any string, trimmed, 1-255 chars), needed because
the key now also travels in the `Idempotency-Key` header:

- `pull_requests_merge`'s `idempotencyKey` is narrowed to
  `/^[A-Za-z0-9._:-]{1,128}$/`, the same format as `operationKey` on the three
  task tools.
- `pull_requests_create`'s `idempotencyKey` is narrowed to header-safe
  printable ASCII with no whitespace (`\x21-\x7E`, 1-255 chars).

Both PR tools send the same value in the header and the request body. The
backend-hosted remote MCP route at `POST /api/mcp` is a separate surface; its
own, matching narrowing is recorded in the root `CHANGELOG.md`.

## 0.15.0

**Additive**: `project_tasks` responses now carry `count` (the number of
rows in this page) and `truncated` (`true` exactly when more rows exist
after this page, `false` otherwise), on both the summary-row and
`include: ["task"]` shapes. Both are derived from `nextCursor`, which the
backend now computes exactly via a take-limit-plus-one probe
(`GET /projects/:id/tasks`, `backend/src/routes/tasks.ts`) instead of the
previous `tasks.length === limit` size heuristic: that heuristic could not
tell "exactly `limit` rows remain" from "more than `limit` rows remain",
so a caller reading a full page as "there may be more" could not
distinguish it from "this is genuinely the last page" without an extra
round trip. `truncated` is `nextCursor !== null`, never `count === limit`
(task e36696d7). `truncated` is exact only against a backend carrying the
take-limit-plus-one fix; an older backend can only over-report
`truncated: true` on an exactly-full last page, never under-report it.

**CONTRACT CHANGE**: `project_tasks` now returns summary rows by default,
an ALLOWLIST of id, title, status, priority, labels, externalRef,
createdAt, claims (work claim only: this route's rows never carry a
review claim), blockedBy, prUrl (plus totalLabels / totalBlockedBy when
either list is clamped), not the full backend task per row. Every other
field the backend can return (description and templateData, but also
blocks, branchName, prNumber, result, dueAt, claimedAt, metadata,
deliverableRepo, workflowId, updatedAt, ...) is left off each row: pass
`include: ["description"]` or `include: ["templateData"]` to add one of
the two individually-gated fields back to every row, or `include: ["task"]`
for the full, pre-contract rows (the recovery path after context loss),
same `include` semantics `tasks_get` already uses. `nextCursor` and every
existing filter (status, priority, labels, unclaimed, limit, sort, cursor)
are unchanged. The allowlist keeps a browse-scoped listing well inside the
tool-result token cap regardless of how much description/templateData a
project's tasks carry; `limit` still governs row count (task 3653962f).

**Fixed**: `pull_requests_create` failures from GitHub are no longer
degraded to a generic teaching error. The error result is
`{ ok: false, error: { code: "github_error", status, github?,
existingPullRequest? } }`: the final non-2xx status and decoded GitHub body
are preserved, and when the backend's reconciliation finds an open pull
request for the requested head (before its one bounded retry of a transient
GitHub failure), its number and URL are returned as `existingPullRequest`
and named in the message (#518). This passthrough is exempt from the
teaching-error size ceiling: the decoded GitHub body is not clamped.

**Dev-only**: the `vitest` devDependency moved to `^4.1.11` (#514); no
runtime or published-dependency change.

## 0.14.0

**Backlog status v1 on the MCP surface** (PR #477): `project_tasks` and
`tasks_list` status filters accept `backlog`; new teaching errors
`backlog_routing_enforced` (400, agent tried to create with an explicit
non-backlog status) and `backlog_not_promoted` (403, task_start/claim on an
unpromoted task) with recipes; `task_create` receipts on a backlog-routed
task carry the "awaits operator promotion" next hint; `workflow_primer`
gains a "Backlog routing (v1)" section; a regression test pins that the
client tolerates unknown status strings in responses (cross-version window).

Also since 0.13.0:

- `task_create` accepts a unified `project` param (slug or UUID) (#469).
- Creator-abandon flow surfaced (task_creator_abandon recipes and
  conflict teaching error) (#473).
- Confidence: per-type thresholds surfaced on badge-relevant read paths (#465).
- Error wire ceiling enforced with surrogate-safe clamps and a
  recipe-allowedNext coherence guard (#451).
- `task_start` receipt consumes `effectiveGates` + `previousStatus` (#446).
- `already_claimed` passes activeClaim detail through, three-case recipe
  (review-retention aware) (#443, #444).
- Clamped zod issue details in the generic degrade path (#442).
- Test-file typecheck in CI (#464).

## 0.13.0

**Response Contract v1** (rc-v1 series, PRs #434–#440; normative reference:
`docs/response-contract-v1.md` in the repo). **Breaking release**: default
response shapes change for every existing caller, and 14 deprecated v1 verbs
leave the default registration. `include: ["task"]` is the per-call valve
back to the old full-object behavior on every converted verb, and
`AGENT_TASKS_MCP_LEGACY=1` re-registers the 14 pruned verbs (37 tools total).

**Measured** (mcp-token-audit, response-shape-bucketed, chars/4 ≈ tokens,
successful calls only; corpus as of 2026-08-12). Before, from the 14-day
dogfood corpus: `task_start` 1,966 tokens/call (n=148), `task_finish` 1,783
(n=145), `task_create` 1,380 (n=58), `task_submit_pr` 1,481 (n=76). After,
from the cold-start eval sessions against the packed 0.13.0 tarball: 75
(n=3), 26 (n=1), 46 (n=2), 40 (n=1): small live samples that corroborate
the test-pinned response budgets, which are the actual guarantee. Weighted
by the before-side call profile, the four verbs drop from 742,251 to 20,578
tokens per 14 days (−97.2%; the release-gate target was −50%). `tasks_get`'s
summary default is pinned at 431 emitted chars (≈ 108 tokens) against a
~1.3k-token/call full-object average before.

**Cold-start eval** (release gate): a fresh, isolated agent session with no
prior knowledge of this tracker completed the full lifecycle (`task_start` →
PR → `task_submit_pr` → `task_finish`) against the packed 0.13.0 tarball,
guided only by the handshake primer and tool descriptions; a negative-control
session that was instructed to call `task_finish` out of sequence was
corrected by the `not_claimed` teaching error alone.

### Changed

- **The eight write verbs return small receipts by default** (rc-v1-C002,
  #435). `task_create`, `task_finish`, `task_submit_pr`, `task_note`,
  `task_respec`, `tasks_comment`, `task_merge`, and `task_abandon` now answer
  with a receipt (`{ ok, task: { id, status }, … }`) instead of echoing the
  full backend object: no echo of the description/templateData you just sent,
  report-by-exception `deviations` (e.g. `CONFIDENCE_BELOW_THRESHOLD`) with
  detail clamped by construction (at most 5 entries per array plus an explicit
  total count, 19-char per-entry budget), and a `confidence` scalar on
  create/respec only. Tier budgets are test-asserted on the emitted wire
  string (receipt ≤ 240, advise tier ≤ 1600 serialized chars).
- **`task_start` returns a receipt plus a small per-task slice** (rc-v1-C003,
  #436): `inferredTaskType`, `expectedFinishState`, `gateExpectations` (with
  a `gateExpectationsSource: "assumed-default-workflow"` provenance marker
  when the list comes from the static fallback rather than the project's own
  workflow definition): ~75 tokens (300 emitted chars) on the plain
  work-claim fixture, against ~2k tokens per call before (the most expensive
  verb of the surface). The persisted `groundingSessionState` blob never reaches the
  default response; debug-flavored tasks get a compact session recipe
  instead. `include` gains `description`/`instructions`/`comments`/`task`;
  `task_pickup` keeps the full spec (minus `comments` by default) as the
  single full-spec moment (a composition test proves pickup + start together
  still carry all work data).
- **`tasks_get` returns a summary projection by default** (rc-v1-C006, #439):
  id, title, status, priority, clamped labels/blockedBy, claims, prUrl,
  pinned at 431 emitted chars on the happy-path fixture; `include` adds
  `description`, `comments`, `artifacts`, or the full object.
- **Every error is a teaching error** (rc-v1-C005, #438): errors serialize as
  `{ code, message, recipe, allowedNext }`, bounded ≤ 1200 chars by
  construction, with a nine-entry catalog of the documented agent traps
  (`not_claimed`, `already_claimed`, structured `precondition_failed` listing
  each failing gate with its own corrective, `low_confidence` with
  score/threshold/missing detail, `cross_repo_pr_rejected`,
  `pr_author_mismatch`, admin-only `force`, respec conflict, and the
  plain-string result guard); rc-v1-C006 adds two project-addressing entries
  (`project_addressing_conflict`, `unknown_project_slug`, see Added), for
  eleven shipped in 0.13.0. Unknown errors degrade to the same shape and
  pass the backend's own `body.error` code through verbatim (`http_<status>`
  only when the body carries no code), preserving recursively clamped
  details.
- **`signals_poll` caps its response honestly** (rc-v1-C006, #439): default
  limit 10 with an explicit `truncated` marker and a resumable cursor, plus
  `atBackendFetchCeiling` when the fetched backlog hits the backend's 200-row
  window, so nothing is silently dropped.

### Removed

- **14 deprecated v1 verbs pruned from the default registration**
  (rc-v1-C007, #440): `projects_list`, `projects_get`, `tasks_list`,
  `tasks_create`, `tasks_update`, `tasks_instructions`, `tasks_claim`,
  `tasks_release`, `tasks_transition`, `review_approve`,
  `review_request_changes`, `review_claim`, `review_release`, and
  `pull_requests_comment`. The default surface is 23 tools; setting
  `AGENT_TASKS_MCP_LEGACY=1` in the server process's environment registers
  all 37 tools: the 36 pre-0.13.0 verbs plus the new `workflow_primer`
  (handlers untouched). The README carries
  a per-verb replacement table. `tasks_get`, `tasks_comment`, `signals_poll`,
  and `signals_ack` stay registered by default and lose their stale
  deprecated prefixes.

### Added

- **Onboarding channels** (rc-v1-C004, #437): the MCP initialize handshake
  now carries `instructions` (a ≤ 2000-char primer: lifecycle, claim model,
  receipt promise), and a new parameterless, local-only `workflow_primer`
  verb serves the full lifecycle reference on demand. Static onboarding
  knowledge is paid for once per session instead of being replayed inside
  every `task_start` response (the deprecated `tasks_instructions` design).
- **`projectSlug` addressing** (rc-v1-C006, #439): `task_create` accepts
  `projectSlug` as an alternative to `projectId`, resolved through a
  TTL-cached slug map (~15 min) with invalidate-and-retry on the backend's
  real 403/404 signals; `project_tasks`'s existing slug support routes
  through the same cached resolver. Contradictory or unknown project
  addressing is a teaching error.
- **Sort + cursor pagination on `tasks_list` / `project_tasks`** (#413): both
  list tools default to `createdAt:desc` at the tool layer so small-`limit`
  browsing sees the newest tasks, with `nextCursor`/`cursor` for stable
  paging. (`tasks_list` itself is legacy-only from this release; see
  Removed.)

### Docs

- **`docs/response-contract-v1.md`** (rc-v1-C001, #434) is the normative
  response-shape reference (receipt tiers, report-by-exception rules,
  include semantics, error shape, onboarding channels, token budgets,
  versioning), linked from the README nav table and CONTRIBUTING.

## 0.12.0

### Added

- **`task_respec` verb** (backend PR #409). Wraps `POST /api/tasks/:id/respec`: edit an **open, unclaimed** task's `description` and/or `templateData` in place, so an under-specified or low-confidence task can be fixed without abandoning and recreating it. At least one of `description`/`templateData` is required — checked client-side before the request for fast feedback, and enforced authoritatively by the backend (400), which also rejects individually-empty values (blank/whitespace-only `description`, empty `templateData` object). `templateData` is a **wholesale replace** of the stored value, not a merge. By default only the task's creator may respec it; a project admin can relax this via `project.allowNonCreatorRespec` (403 otherwise; missing `tasks:update` scope for agent callers is also 403). Any claimed (work or review) or non-`open` task is rejected with 409 `Task must be open and unclaimed to respec`; unknown task ids 404. Response is `{ task, confidence }`, passed through unchanged — `confidence` uses the same shape as `task_create`'s create-time confidence (`{score, threshold, enforcementMode, blocking, missing, findings, nextActions}`).

### Changed

- README Tools table regenerated for the new 36-tool count.

## 0.11.0

### Added

- **`deliverableRepo` on `task_create`** (agent-tasks task cab4d048). Optional `owner/repo` override for tasks whose legitimate deliverable is a PR in a different GitHub repo than the project's linked `githubRepo` (benchmark/measurement/docs tasks) — the backend's cross-repo PR guard and merge-automation refusal key off this repo instead. Post-create changes are project-admin-only (human, via `PATCH /api/tasks/:id`); agents cannot retarget it later. See `docs/workflow-preconditions.md` in the backend repo for the full mechanism.

## 0.10.0

### Added

- **`reclassify` flag on `task_pickup` and `task_start`** (#359). Both MCP tool definitions now expose an optional `reclassify?: boolean` parameter. On `task_pickup`, passing `true` appends `?reclassify=true` to the backend query string, instructing it to overwrite the task's `debugFlavor` with the result of the classifier (and delete stale grounding-session metadata on a true-to-false flip). On `task_start`, the flag is forwarded as a JSON boolean in the request body; `branchName` and `reclassify` can coexist in the same call. Both parameters are discoverable in the MCP tool catalogue: callers no longer need to know the wire-level detail.

### Changed

- **`task_finish` result field documented as free-text** (#377). The tool description now states the `result` field is free-text prose/markdown, not a structured or XML payload, addressing a pattern of agents appending fake XML to the field.
- **README Tools table and server-version constant reconciled with the code** (#361). `mcp-server/README.md` is regenerated to list the actual 35 registered tools in four groups (v2 verbs, artifacts, attachments, and v1 aliases). PR #361 reconciled the `SERVER_VERSION` constant in `src/server.ts` with `package.json`; this release bumps both to `0.10.0`, so the MCP handshake reports the real version. "Settings -> Agent Tokens" references are corrected to "Settings -> API Tokens" throughout.

### Security

- **`tsx` devDependency bumped to `^4.22.4`** (#342). Clears esbuild advisories GHSA-gv7w-rqvm-qjhr and GHSA-g7r4-m6w7-qqqr; `tsx >=4.22.0` resolves `esbuild ~0.28.x` (patched range).

## 0.9.0

### Added

- **scorer-v2 executability fields on `task_create`** (#313): `scope`, `outOfScope`, `dependencies`, `risk`, `agentPrompt`, and `prefers` are now accepted in the structured `templateData` the confidence scorer reads.
- **Create-time confidence on the `task_create` response** (#317): the verb surfaces the scorer-v2 confidence verdict (score versus the project threshold, missing fields, next steps) so an agent sees immediately whether a created task clears the gate.
- **Task-template requirements exposed at discovery time** (#324): the project discovery surface (`projects_get_effective_gates` and the project read) now reports the `taskCreation` block (`enforcementMode`, `confidenceThreshold`, `templateModeEnabled`, `requiredFields[]`), so an agent can learn a project's required fields before composing a task.

## 0.8.0

### Added

- `task_attachment_list` and `task_attachment_get` verbs: agents can read human-uploaded task attachments (images + text). `task_attachment_list` returns attachment metadata for a task; `task_attachment_get` returns a UTF-8 text excerpt for text files, or base64 for images when `includeBase64` is set, with `textByteLimit` (max 800000) and `base64ByteLimit` (max 512000) caps and a `status` of `ready`/`missing`/`unsupported`/`error`. Read-only by design: agents cannot upload or delete attachments (they produce artifacts for their own output). Requires the `tasks:read` scope. Backs agent-tasks task d0e6fce9, root release v0.22.0.

## 0.7.0

### Added

- `task_start` accepts an optional `branchName` argument. When supplied, the backend folds the value into the atomic claim write so projects that enforce the `branchPresent` workflow gate on the `open → in_progress` edge (agent-grounding, agent-planforge, agent-preflight, agent-tasks itself) start in a single MCP call instead of the historic two-call `tasks_update { branchName } → task_start` dance. Idempotent: when the task already has a branchName, the supplied value is silently ignored (never overwrites). Empty strings are rejected by the MCP tool zod schema (in `mcp-server/src/tools.ts`) before the wire. Polymorphic contract documented in the tool description: on a review-claim start the field is accepted but ignored. Pre-v0.17.0 backends ignore the extra body field because the older `/tasks/:id/start` route reads no request body at all, so the gate still fires for branchless tasks against older deployments, the new field only changes behaviour against an `agent-tasks v0.17.0+` backend. Agent-tasks PR #268, root release v0.17.0.

## 0.6.1

### Changed

- `task_finish` tool description now states the claim precondition explicitly: the caller must hold an active work or review claim on the specific task, and the claim of any prior task that was just finished does not carry over. The note also disambiguates `task_pickup` (discovery-only, does not claim) from `task_start` (the actual claim verb). Description-only release, runtime behaviour unchanged. Backend route returns a matching recovery hint in the 403 body (agent-tasks PR #253).

## 0.6.0

### Changed

- `tasks_instructions` tool description now names the ADR-0011 confidence
  surface that the backend response carries: `confidence.inferredTaskType`
  (`bugfix | feature | refactoring | security | migration | docs`), set when
  the task was created from a typed preset. The new field is the bridge to
  Milestone 2 per-type required-signals and per-type thresholds. The tool's
  inputs and runtime behaviour are unchanged; this is a description-only
  release so MCP catalogues regenerate against the new shape hint.

## 0.5.0

### Added

- `project_tasks` verb. Browse tasks scoped to a single project; answers the
  "what is open in project X?" question that `task_pickup` (single item) and
  the deprecated `tasks_list` (global claimable slice) cannot. Accepts slug
  or UUID for `project` and resolves slugs server-side. Filter surface:
  `status` (single or array), `priority`, `labels`, `unclaimed`, `limit`.
  Wraps `GET /api/projects/:id/tasks`.

### Changed

- `tasks_list` deprecation note now points at `project_tasks` for
  browse-style use cases.

## 0.3.1

### Added — v2 verb-oriented workflow tools (ADR 0008)

- `task_pickup` — "what should I do next?" Returns next signal, review task, work task, or idle. Hard-limit: one active claim per agent.
- `task_start` — atomic claim + transition + context. For `open` tasks: author-claim and move to `in_progress`. For `review` tasks: take the review claim without status change. Returns `expectedFinishState` (`review` or `done`).
- `task_note` — comment on a task. Currently still requires explicit `taskId`; implicit claim lookup deferred to a later release.
- `task_finish` — polymorphic finish. Work claim: stores `prUrl`/`prNumber`, resolves target state from the workflow (prefers `review`, falls back to `done`), keeps the work claim on the way to review so `request_changes` auto-resumes the author. Review claim: `outcome: approve | request_changes` with signal emission.
- `task_create` — unchanged behavior, re-declared under the v2 namespace for discoverability.
- `task_abandon` — explicit bail-out. Rejected while the task is already in `review` to prevent orphan state.

### Deprecated

All v1 CRUD tools (`tasks_list`, `tasks_get`, `tasks_instructions`, `tasks_claim`, `tasks_release`, `tasks_transition`, `tasks_update`, `signals_poll`, `signals_ack`, `projects_list`, `projects_get`) now carry a `[DEPRECATED, use v2 tools]` prefix in their descriptions. Sunset: 4 weeks after 0.3.1 release.

Backend endpoints backing the new tools: `POST /api/tasks/pickup`, `POST /api/tasks/:id/start`, `POST /api/tasks/:id/finish`, `POST /api/tasks/:id/abandon`. Shipped in backend 0.3.x (PR #150).

## 0.3.0

### Added
- `projects_get` — fetch a single project by slug or id (auto-routes).
- `review_approve` — approve a task in review.
- `review_request_changes` — request changes on a task in review.
- `review_claim` — acquire the single-reviewer lock.
- `review_release` — release the review lock without approving or requesting changes.

Closes CLI-parity gap: MCP-only agents can now drive the review loop end-to-end, including the distinct-reviewer gate introduced in v0.2.0. Same five tools are mirrored in the HTTP MCP peer at `POST /api/mcp`.

## 0.2.0

### Added
- `pull_requests_create` / `pull_requests_merge` / `pull_requests_comment` — GitHub PR operations via delegation.

## 0.1.0

- Initial release. Twelve tools covering projects, tasks, signals, transitions, updates, and comments.
