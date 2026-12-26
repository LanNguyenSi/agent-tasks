# MCP response contract v1

Normative reference for the response shape of the `agent-tasks` MCP server
(`mcp-server`). This document defines what every verb response MUST and
MUST NOT contain, independent of any single implementation task. It is the
acceptance basis for the follow-up tasks that implement it (receipt layer,
onboarding channels, error catalog, read-verb `include` semantics) and for
any external integrator building against the MCP surface directly.

Status: v1, targets `mcp-server` 0.13.0 (breaking change). See
[Versioning and rollout](#versioning-and-rollout).

## Motivation

A tool-token audit of agent sessions with `mcp-token-audit` found MCP tool
traffic to be a large share of tool-token spend, most of it `agent-tasks`
calls. Per-verb, the outliers were:

| Verb | Calls | Tokens out | Note |
|---|---:|---:|---|
| `task_start` | 134 | 273k | ~19 tokens in per call; the response carries the full task payload plus onboarding instructions on every call |
| `task_finish` | 130 | 238k | same full-payload pattern on a write verb |
| `tasks_list` | 32 | 109k | deprecated v1 verb, still in active use |
| `task_submit_pr` | 65 | 102k | a metadata write returning a full task object |
| `task_create` | 67 | 98k | the request's own `description` and `templateData` echoed back in the response |
| `projects_list` | - | 4.9k per call | deprecated v1 verb; used only to resolve a project slug to the UUID that write verbs require |
| `signals_poll` | - | 9.5k in a single observed call | deprecated verb, single-call outlier |

Schema cost (the MCP tool-definition payload itself) is already solved
client-side by deferred tool loading and is out of scope for this contract;
the 92 `ToolSearch` lookups observed in the same audit window cost about 2k
tokens total.

Two design facts explain the shape of the problem, not just its size:

- `tasks_instructions` is deprecated with the note "v2 folds this into the
  `task_start` response". The bulk of `task_start` is therefore intentional
  design (onboarding folded into the transition call), not an oversight.
- Responses today are backend JSON passed through verbatim. There is one
  place to fix this: the `wrap()` helper in `mcp-server/src/tools.ts`
  (today it only maps API errors; the receipt projection is a new
  responsibility at that choke point) and the per-verb handlers around
  it, not the backend itself.

This contract exists to cut the write-verb token cost by roughly an order
of magnitude without losing the information a caller actually needs to act,
by separating "what changed" (always small) from "what you need to read
because something needs attention" (present only when something needs
attention).

## Receipt shape for write verbs

Every write verb except `task_pickup` returns a **receipt**, not the
full backend object, unless the caller explicitly asks for the full
object via `include` (see
[include semantics](#include-semantics-replacing-verbose)). A write verb
is any verb that mutates task state or metadata: `task_pickup`,
`task_start`, `task_create`, `task_respec`, `task_submit_pr`,
`task_finish`, `task_advance`, `task_merge`, `task_abandon`,
`task_creator_abandon`, `task_note`, and their v1 equivalents.

`task_pickup` is the deliberate exception: delivering the task spec is
its purpose (see [onboarding channels](#onboarding-channels-by-rate-of-change)),
so its default is the full spec without `comments`. Its confirm fields
and deviation handling still follow the receipt rules below.

The receipt has three tiers, layered in a single response object:

```jsonc
// Tier 1: confirm, ALWAYS present. Normative cap: <= ~60 tokens.
{
  "ok": true,
  "task": { "id": "…", "status": "in_progress" },
  "transition": { "from": "open", "to": "in_progress" }, // only on a state change
  "confidence": 87, // bare scalar on create, respec, and start; detail only on create/respec

  // Tier 2: advise, present ONLY on deviation. Normative cap: <= ~400 tokens.
  "deviations": [
    {
      "code": "CONFIDENCE_BELOW_THRESHOLD",
      "detail": {
        "score": 42,
        "threshold": 60,
        "enforcementMode": "BLOCK",
        "missing": ["acceptanceCriteria"],
        "totalMissing": 1
      },
      "actNow": "Description is not editable after create except via task_respec; at BLOCK, task_pickup will reject this task.",
      "next": ["task_respec to raise the score above the threshold"]
    }
  ],

  // Tier 3: next, optional, 1-3 lines, present when there is an obvious follow-up call.
  "next": ["task_submit_pr after gh pr create"]
}
```

Tier 1 (`confirm`) is the receipt: it answers "did it work, and what is
the task's identity and status now". Tier 2 (`deviations`) is present only
when something needs the caller's attention. Tier 3 (`next`) is an optional
hint at the next verb, not a menu.

`next` (both the top-level field and the per-deviation field) is
free-form hint text addressed to the calling model, not a
machine-parseable field; each entry SHOULD lead with the verb name it
suggests. The error shape's `allowedNext` is the strict counterpart:
verb names only, machine-checkable (see
[error shape](#error-shape-block-tier)).

### Core rules

Each rule below is normative for every write verb, present and future.

- **Report by exception.** `deviations` MUST be empty or absent on the
  happy path. A deviation is anything that breaks a caller assumption
  (e.g. the description was silently truncated) or has a now-or-never
  action window (e.g. a label was dropped and cannot be set post-create).
  *Why:* the previous design returned the same payload shape regardless of
  whether anything needed attention, so every caller paid full price for
  the rare case. Making the rare case visible and the common case cheap is
  the whole point of the contract.
- **No echo, ever.** Fields the caller sent in the request MUST NOT appear
  in the response. `task_create`'s current `description` +
  `templateData` echo (98k tokens across 67 calls, i.e. roughly half the
  response payload was the caller's own input reflected back) is the
  motivating example and MUST NOT recur in any verb.
  *Why:* the caller already has what it sent; echoing it back is a pure
  token tax with no information gain.
  One documented exemption: a malformed backend success body (no
  `task.id`) falls outside the receipt/tier machinery entirely and is
  returned raw instead of crashing. This is not an echo of caller-sent
  content, so it sits outside both the echo and the tier-budget rules.
  See `hasTaskId` in `mcp-server/src/receipt.ts`.
- **Actionable counter-rule.** Deviation detail belongs only in the verb
  where the caller can act on it. Confidence detail (`score`, `missing[]`,
  etc.) belongs on `task_create` / `task_respec`, where the caller can fix
  the spec; on `task_start`, which cannot change the spec, only the bare
  `confidence` scalar is returned.
  *Why:* this is the guard against the receipt regrowing the fat it was
  designed to remove. Detail without an available action is dead weight,
  regardless of tier.

### Deviation catalog: `task_create`

`task_create` is the reference catalog; the codes, triggers, and detail
shapes below are normative for that verb.

| Code | Trigger | `detail` payload | `next` |
|---|---|---|---|
| `CONFIDENCE_BELOW_THRESHOLD` | confidence score is below the project's threshold | `score`, `threshold`, `enforcementMode`, `missing[]` (clamped), `totalMissing` | `task_respec` |
| `DEDUPED_EXTERNAL_REF` | `(projectId, externalRef)` already exists | `existingTaskId`, `existingStatus` | `tasks_get` |
| `DEPENDS_ON_REJECTED` | one or more `dependsOn` ids are invalid or cross-project | `rejected[]` (clamped), `reason` (shared), `totalRejected` | `task_create` again with corrected `dependsOn` |
| `LABELS_DROPPED` | one or more labels were rejected or normalized away | `dropped[]` (clamped), `totalDropped` | `task_create` again (agents cannot set labels post-create) |

Detail arrays are clamped: a deviation's array-valued detail field
carries at most the first 5 entries plus an explicit total count
(`totalRejected`, `totalDropped`, `totalMissing`, `totalSkipped`), so a
long list cannot blow the advise-tier budget and is never silently
truncated. This rule is unconditional: it applies to every deviation with
an array-valued detail field, not only `task_create`'s catalog above (for
example `task_finish`'s `WORKFLOW_GATE_SKIPPED` clamps `skipped[]` the
same way, even though the fixed set of workflow gates means that field can
never actually reach the clamp today). Fields whose per-entry annotations
would repeat the same value (e.g. one shared rejection reason) hoist that
value out of the array. The clamp also bounds each surviving entry's own
length (not just the array's element count): an entry longer than the
per-entry budget is cut short with a trailing `...` marker, so a single
long caller-supplied string (e.g. a 100-char label) cannot blow the budget
even while under the 5-entry cap.
*Why:* at the input schemas' and backend's declared maxima an unclamped
detail array alone exceeds the tier-2 budget several times over; the
count keeps the truncation honest.

Other write verbs define their own deviation catalog analogously, in their
own implementation task spec, following the same code/trigger/detail/next
shape. Known catalogs to fill in:

- `task_submit_pr` → open workflow gates (e.g. `branchPresent`,
  `prPresent`, `ciGreen` not yet satisfied)
- `task_finish` → unexpected source state, or a claim conflict
- `task_merge` → a governance-mode conflict (e.g. self-merge blocked)

## `include` semantics replacing `verbose`

Read access to full content is explicit, not implicit. Every verb that can
return more than the receipt accepts:

```
include: ["task" | "description" | "comments" | "instructions" | "artifacts"]
```

`include: ["task"]` is the compatibility valve: it returns the full,
pre-contract object for that verb. Use it as the recovery path after
context loss (a fresh session that needs the whole task, not just the
receipt) or when a caller genuinely needs the full object in one call
instead of composing several narrow ones.

The full five-value vocabulary above is the target surface across both
write and read verbs. Today, the write verbs converted under this
contract (`task_create`, `task_respec`, `task_finish`, `task_advance`,
`task_submit_pr`, `task_merge`, `task_abandon`, `task_creator_abandon`,
`task_note` and its `tasks_comment` equivalent) accept only
`include: ["task"]`; passing any other value
(`"description"`, `"comments"`, `"instructions"`, `"artifacts"`) on one of
these verbs is a schema validation error, not a silent no-op. The
remaining vocabulary is the read-verb surface, landing with rc-v1-C006.

Per-verb defaults without `include`:

| Verb | Default |
|---|---|
| `task_pickup` | full spec, without `comments` |
| `task_start` | receipt + per-task slice (`inferredTaskType`, `expectedFinishState` (the work-finish target; on a work claim the review state the start target has an edge to, else the workflow-wide fallback, and `null` when the start target has no edge into that state, so the finish would be refused; on a review claim this is NOT the same edge `gateExpectations` previews, see the budget exception below), `advanceTargets` on a work claim when non-empty (the stages `task_advance` can reach from the start target), `gateExpectations`, `requestChangesGateExpectations` on a review claim, `gateExpectationsSource` when assumed, `transition` on an actual state change) |
| `task_advance` | receipt with `transition` (from, to: the move it made) and `next` naming the follow-up call from the stage reached (another `task_advance`, or `task_finish` with its gates) |
| `tasks_get` (and equivalents) | summary |
| `project_tasks` | summary rows: an allowlist of id, title, status, priority, labels, externalRef, createdAt, claims (work claim only on this route), blockedBy, prUrl; every other field, description and templateData included, is left off each row by default |
| `tasks_list` (legacy-only since rc-v1-C007) | existing summary projection (unchanged) |

`verbose: true/false` (the flag `tasks_list` carries) is superseded by
`include` for every non-legacy verb this contract touches. `tasks_list`
itself is legacy-only since rc-v1-C007 (see the "Legacy-flag exemption"
paragraph below) and is therefore out of this contract's shape rules
entirely; its `verbose` flag is untouched and needs no `include`
equivalent.

Deprecated v1 verbs remained in scope of this contract for as long as they
shipped in the default tool registration. rc-v1-C007 pruned every verb
still carrying tools.ts's `[DEPRECATED` marker, except `tasks_get`
(upgraded into the read-verb surface above), `tasks_comment` (the
receipt-converted `task_note` alias), and `signals_poll` / `signals_ack`
(still the only signal-inbox surface), out of the default registration
entirely; see `mcp-server/README.md`'s replacement table for the full
pruned list and their v2 equivalents. A pruned verb remains reachable only
behind `AGENT_TASKS_MCP_LEGACY=1` (`mcp-server/src/tools.ts`'s
`LEGACY_VERB_NAMES`).

**Legacy-flag exemption.** A legacy-flag verb (one reachable only via
`AGENT_TASKS_MCP_LEGACY=1`) is exempt from this contract's shape rules
(receipt, no-echo, `include`, error catalog): it exists for compatibility
only, not as part of the designed default surface, so converting it was
judged more expensive than the compatibility it buys. `tasks_create`'s
continued raw-body echo behind the flag is the concrete example.
`tasks_get`, `tasks_comment`, `signals_poll`, and `signals_ack` are NOT
legacy-flag verbs (each stayed in the default registration for its own
documented reason above) and remain fully bound by every rule in this
document, same as any other default-registered verb.

## Read verbs, slug addressing, and the signals cap as shipped (rc-v1-C006)

This section documents three pieces of rc-v1-C006 as they actually ship in
`mcp-server`, not as originally scoped: the read-verb `include` vocabulary
per verb, the project-slug addressing exception (cache, TTL, invalidate
and retry), and `signals_poll`'s local cap and cursor.

### `include` accepted per verb

The five-value vocabulary named above (`"task"`, `"description"`,
`"comments"`, `"instructions"`, `"artifacts"`) is the TARGET surface, not
what every verb accepts today. Per verb, as implemented:

| Verb | Accepts |
|---|---|
| `tasks_get` (and the read-verb summary projection) | `"description"`, `"comments"`, `"artifacts"`, `"task"` |
| `project_tasks` | `"description"`, `"templateData"`, `"task"` |
| `task_start` | `"description"`, `"instructions"`, `"comments"`, `"task"` |
| `task_pickup` | `"comments"`, `"task"` (both resolve to the same full object for this verb) |
| Every other converted write verb (`task_create`, `task_respec`, `task_finish`, `task_advance`, `task_submit_pr`, `task_merge`, `task_abandon`, `task_creator_abandon`, `task_note`, `tasks_comment`) | `"task"` only |
| `signals_poll` | no `include` parameter at all; see the cap and cursor section below instead |

`"instructions"` is accepted by exactly one verb, `task_start`: it is
`task_start`'s own per-state prose (`receipt.ts`'s `deriveStartInstructions`),
not a field a plain task object carries, so `tasks_get` deliberately
excludes it from its own vocabulary rather than accepting and ignoring it.

### Project-slug addressing: cache, TTL, and the invalidate-and-retry contract

`task_create`'s `project` and `projectSlug` fields and `project_tasks`'s
(`tasks_list`'s browse-scoped successor) `project` field all accept a slug
as an alternative to a project id, resolved through the same internal,
instance-scoped cache (`client.ts`'s `projectSlugCache`):

- A resolved slug is cached for 15 minutes (`PROJECT_SLUG_CACHE_TTL_MS`).
  A session issuing several calls against the same project pays the
  `GET /projects/by-slug/:slug` round trip once per TTL window, not once
  per call.
- A cache-served id that fails downstream with 404 OR 403 triggers an
  invalidate-and-retry: the 403 case matters because the two consumer
  routes (`POST /projects/:id/tasks`, `GET /projects/:id/tasks`) reject an
  inaccessible project id via `hasProjectAccess` with 403 forbidden, not
  404 (see `backend/src/routes/tasks.ts`). A freshly-resolved id (this
  call's own by-slug lookup, not cache-served) failing the same way is
  never a stale-cache artifact, so it propagates immediately with no
  retry.
- On invalidate, the slug is re-resolved fresh before deciding whether to
  retry. If the fresh id is IDENTICAL to the one that just failed, the
  original error propagates unchanged and the downstream call is not
  retried: this was a genuine denial, not a stale cache entry, and a real
  permission error must never be silently masked as a fixable cache
  problem. If the fresh id DIFFERS, the downstream call is retried exactly
  once against it. A downstream call is therefore attempted at most twice
  in total per `task_create` or `project_tasks` call.
- If the fresh lookup itself 404s (the slug no longer resolves to any
  project), the caller sees the `unknown_project_slug` teaching error
  (naming `projects_list` as the recipe), never a raw, unparsed error.

### `signals_poll`'s cap, cursor, and backend fetch ceiling

`signals_poll` (kept in the default registration by rc-v1-C007, not pruned;
signals are also delivered inline by `task_pickup` under v2, so this verb
is for checking the inbox directly without also claiming a task) caps and
cursors its response entirely client-side. The caller's
own `limit` defaults to 10 and maxes at 100 (`SIGNALS_DEFAULT_LIMIT` /
`SIGNALS_MAX_LIMIT`), but `mcp-server` always fetches up to 200 pending
signals from the backend per call (`SIGNALS_BACKEND_FETCH_LIMIT`, the
backend's own hard max, regardless of the caller's own smaller `limit`),
then slices and cursors that fetched array locally:

- `truncated: true` plus a `cursor` (the last delivered signal's id)
  appears whenever more signals remain WITHIN the fetched array. Pass the
  cursor back on the next call to resume where this page left off.
- `atBackendFetchCeiling: true` appears whenever the fetched array itself
  reached the backend's 200-signal ceiling, independent of `truncated`.
  The single backend fetch a call is built on can itself be an undercount
  of the true pending backlog (the backend has no cursor of its own; a
  260-signal true backlog still only returns 200), so a caller can see
  `truncated` stop appearing (the fetched array is genuinely exhausted)
  while `atBackendFetchCeiling` still says more signals may exist beyond
  what this call could see. Treat that combination as "ack what you have
  and poll again", not "backlog drained".
- A `cursor` whose signal has since been acked, or aged out of the
  backend's own fetch window, restarts pagination from the oldest pending
  signal rather than dropping the remainder silently. An occasional
  duplicate delivery across calls is therefore possible; ack calls are
  idempotent, so this is safe to treat as at-least-once delivery, not
  exactly-once.

### `project_tasks`'s `count` and `truncated` (task e36696d7)

`project_tasks` carries two additional top-level fields alongside `tasks`
and `nextCursor`, on both the default summary-row shape and
`include: ["task"]`:

- `count`: the number of rows in this page.
- `truncated`: `true` exactly when more rows exist after this page,
  `false` otherwise. A caller can no longer misread a page whose length
  happens to equal `limit` as "this is everything": `truncated` says so
  explicitly.

`truncated` is derived from `nextCursor` (`nextCursor !== null`), which
the backend (`GET /projects/:id/tasks`, `backend/src/routes/tasks.ts`) now
computes with a take-limit-plus-one probe: it fetches `limit + 1` rows and
trims the lookahead row off before returning, so `nextCursor` is set
exactly when that lookahead row existed. Before this fix, `nextCursor` was
set whenever `tasks.length === limit`, a size heuristic that could not
distinguish "exactly `limit` rows remain" from "more than `limit` rows
remain", both of which come back as a full page. `truncated` is
deliberately never `count === limit` (a caller-supplied `limit` this
projection does not itself see, and which would reproduce the very
ambiguity the take-limit-plus-one probe fixes) and never a hardcoded
`false`. This is exact only against a backend carrying the take-limit-plus-one
fix; an older backend using the `tasks.length === limit` heuristic can only
over-report `truncated: true` on an exactly-full last page, never
under-report it.

## Error shape (block tier)

A call that cannot proceed at all is the third receipt tier: a **teaching
error**, not a bare HTTP status or a backend error string forwarded
verbatim.

```jsonc
{
  "ok": false,
  "error": {
    "code": "not_claimed",
    "message": "cannot finish: you do not hold a claim on this task",
    "recipe": "call task_start to claim this task first",
    "allowedNext": ["task_start"]
  }
}
```

`recipe` MUST name the concrete corrective call, not just describe the
problem. `allowedNext` MUST list verb names the caller can call immediately,
not a general suggestion. *Why:* a block that only reports failure sends
the caller back to trial and error; a block that also teaches the fix is
what makes minimal responses safe to ship in the first place. A
first-time integrator facing narrow defaults must be corrected by the
error itself, or the contract's minimalism becomes a discoverability
regression.

`allowedNext` MUST be a superset of the verb(s) `recipe` names as the
corrective call, never a mismatched or narrower set: every verb `recipe`
names MUST also appear in `allowedNext`. `allowedNext` MAY additionally
carry discovery/read verbs `recipe` never names by name (for example,
`already_claimed`'s `tasks_get`, offered so a caller can check the held
claim's own status programmatically instead of only reading the recipe's
prose) when such a verb is a genuinely useful next call for at least one
of the entry's documented cases. The reverse is not required: `recipe`
need not name every verb `allowedNext` lists.

One named exception to the forward direction: a legacy-gated verb
`recipe` mentions only as a conditional aside (today `projects_list`,
offered only behind `AGENT_TASKS_MCP_LEGACY=1`) is not required to
appear in `allowedNext`, since `allowedNext` may only ever list verbs
the caller can call immediately, and a legacy-gated verb is not
immediately callable in the default configuration.

### GitHub PR creation failures

`pull_requests_create` preserves a final non-2xx GitHub failure status and
exposes the decoded GitHub failure body as `github` alongside its stable
`github_error`/`message` envelope. A GraphQL error payload carried by an HTTP
2xx response is represented as 502 while retaining that payload in `github`.
A transient GitHub 5xx or GraphQL
`INTERNAL`, `RATE_LIMITED`, or `SERVICE_UNAVAILABLE` failure receives at most
one retry. Before that retry, the backend looks up an open pull request for
the requested head: an existing result stops the retry and is returned as a
422 `github_error` with `existingPullRequest: { number, url }`; its number and
URL are also named in `message`. A 422 response is never retried. This keeps a
potentially committed-but-ambiguous GitHub write from being blindly repeated.

The retry is deliberately limited to `pull_requests_create`; it does not
change retry or idempotency behavior for `pull_requests_merge`,
`pull_requests_comment`, or other GitHub verbs. An unsuccessful result is not
stored by the opt-in `idempotencyKey` cache, while the eventual successful
retry is stored once and replays normally. The one exception is the `409` that
names a pull request GitHub created but the task does not record: it is stored,
so a repeat of the key creates nothing.

The stdio MCP wrapper preserves these fields instead of degrading this narrow
case to a generic teaching error: its error result is
`{ ok: false, error: { code: "github_error", status, github,
existingPullRequest? } }`, with the same message and structured existing PR
identity. Other backend error codes keep the normal teaching-error mapping.

### Catalog seed

The block-tier catalog MUST cover at least the following known traps,
each already documented as a 4xx behavior in `mcp-server/src/tools.ts` /
`backend/src/routes/tasks.ts`:

- **Acting without a claim.** `task_finish`, `task_submit_pr`, and
  `task_abandon` return 403 when the caller does not hold the claim on
  the task; the message names `task_start` as the corrective call. This
  is the trap behind the error-shape example above.
- **Branch precondition.** A `branchPresent` / `prPresent` / `ciGreen`
  workflow gate not yet satisfied blocks `task_finish` with 422
  `precondition_failed` and a list of the failing rules.
- **Claim wall / solo multi-task.** `task_pickup` / `task_start` return
  409 when the caller already holds an active claim. The held claim can
  be an ordinary in-progress work claim, a work claim retained on a task
  now in review, or a review claim; the recipe names all three cases so
  the caller self-selects the right one, `detail.activeClaim` (`taskId`,
  `title`, `role`, clamped) passes through the backend's own claim
  identity so the caller can also check it with `tasks_get`, and
  `tasks_get` is included in `allowedNext` alongside `task_finish`,
  `task_abandon`, and `task_merge`. The common trap is trying to pick up
  a second task before finishing the first.
- **`cross_repo_pr_rejected`.** `task_submit_pr` rejects a `prUrl` that
  does not point at `project.githubRepo` with 400.
- **`transition force=admin-only`.** The `tasks_transition` (legacy-only
  since rc-v1-C007, reachable only with `AGENT_TASKS_MCP_LEGACY=1`) /
  `POST /tasks/:id/transition { force: true }` admin bypass returns 403
  for non-admins.
- **Description immutability.** `task_respec` only edits an unclaimed
  task in `open` or `backlog`; any other state, or any work or review
  claim, is rejected with 409.
- **`task_finish` `result` as plain string.** `result` is free text
  recorded on the task timeline; it MUST NOT be wrapped in XML or JSON
  tags, and the error/description text MUST say so rather than silently
  accepting and mis-storing structured input.
- **`task_advance` cannot pick an edge.** `409 advance_use_finish` (the
  target is a review or terminal state, or the task sits in a review
  state: `task_finish` is the move, `detail.finishTarget` names where it
  goes), `409 advance_ambiguous` (several forward edges and no `to`) and
  `409 advance_target_invalid` (a `to` that is not a forward edge to a work
  stage) each carry `detail.choices`, the stages `task_advance` can reach.
  `409 grounding_advance_unsupported` (legacy: only a backend older than
  the Grounding route's advance refuses a Grounding-provisioned task this
  way) names `tasks_get`, the operator's Grounding transition route and
  `task_abandon`. A `422 precondition_failed` from `task_advance` where only
  `branchPresent` failed names the draft-PR path (`task_submit_pr`) and the
  abandon and restart with `task_start { branchName }` path. A `409
  precondition_failed` from `task_advance` (a Grounding-provisioned task,
  whose gate refusal names the failed rules in its message but carries no
  `failed[]`) names `task_submit_pr` for a branch or PR gate, then a retry
  of `task_advance`.

## Onboarding channels by rate of change

Today, onboarding knowledge is folded entirely into `task_start`, which is
why that verb is 273k tokens across 134 calls for ~19 tokens of input. This
contract splits onboarding by how often the underlying knowledge actually
changes, and moves each kind to the cheapest channel that matches its
change rate:

| Knowledge | Rate of change | Channel |
|---|---|---|
| System / lifecycle / verb ordering | effectively never | `initialize.instructions` (~300-500 tokens, sent once per session) + a `workflow_primer` verb (callable on demand) |
| Project rules | rare | `projects_get_effective_gates` (existing verb, unchanged) |
| Task spec | once per task | `task_pickup` default; `task_start` / `tasks_get` via `include` |
| Per-transition state | every call | the receipt itself, plus `next[]` |
| Correction | error case only | the error shape, via `recipe` |

*Why:* knowledge that never changes belongs in a channel paid for once per
session, not replayed on every transition call. Knowledge that changes
every call (the new state) belongs in the receipt. Conflating the two is
the direct cause of the current per-verb token cost.

## External grounding transport

`task_grounding_attempt_create` and `task_grounding_receipt_upload` are thin
transport tools for provisioned external assessment. The first returns the
authoritative challenge; the second sends the producer's original signed
receipt as opaque UTF-8 text, capped at 32,768 bytes. Upload is evidence
ingestion, not a completion result. The backend alone verifies the receipt and
current task context. `task_finish`, `task_advance`, `task_merge`, and
`task_abandon` accept an optional `operationKey`, and `pull_requests_create`/`pull_requests_merge` an
optional `idempotencyKey`, forwarded as the `Idempotency-Key` header (the two
GitHub verbs also mirror it into the request body, so the legacy, unprovisioned
`/api/github/pull-requests*` routes keep their own body-based retry dedupe). When
the caller omits the key, mcp-server generates a fresh one (`crypto.randomUUID()`)
for that single call, so provisioned completion is never left keyless. A
generated key is not stable across separate calls: it makes a first attempt
safe, not a retry.

Reusing the same key on a network-timeout retry makes that retry idempotent
only where the receiving route enforces operation keys:

- `pull_requests_create` and `pull_requests_merge`: on every backend. The
  legacy `/api/github/pull-requests*` routes dedupe on the body key: one
  `tool_invocations` row per successful call, pruned by the idempotency TTL
  sweep; a same-key retry replays the stored response (a 2xx, or the `409`
  that names a created pull request) with `_idempotent_replay: true`; the same key with a different payload returns
  `409` (`backend/src/services/idempotency.ts`). The Grounding GitHub router
  keys its durable operation on the same value.
- `task_advance`: on every backend. The REST advance route
  (`POST /api/tasks/:id/advance`) stores one `tool_invocations` row per
  successful call under the header key and replays the stored 2xx response
  with `_idempotent_replay: true` on a same-key retry, instead of advancing
  a second time; the same key with a different payload returns `409`. For a
  Grounding-provisioned task the Grounding direct route keys its durable
  operation on the same value instead and replays the stored response
  without the `_idempotent_replay` marker; the same key with another `to`,
  or a key first used for `/transition`, answers `409
  grounding_operation_conflict`. An empty or malformed key is the same `400`
  on both routes.
- `task_finish`, `task_merge` and `task_abandon`: only for a provisioned task
  on a Grounding-configured backend. On an unconfigured backend, or for an
  unprovisioned task, the request either reaches the legacy completion
  handler (`backend/src/routes/tasks.ts`), which ignores the key, or, for a
  remote merge (`task_merge`, or `task_finish` with `autoMerge`) where
  grounding enforcement applies to the task, is refused with `409
  grounding_enrollment_required` before any effect. Either way, reusing the
  key does not make the retry idempotent.

## Versioning and rollout

- This contract ships as `mcp-server` 0.13.0, a breaking change (default
  response shapes change for existing callers).
- Release order is server before bridge: `mcp-server` 0.13.0 ships first;
  the `mcp-bridge` pin (0.12.0 until this release) bumps only after the
  server release is verified, per the project's release-order convention.
- `include: ["task"]` is the per-call fallback to the old, full-object
  behavior. It MUST remain available for the deprecation window so
  existing callers can opt back in without a code change while they
  migrate.

## Token budgets (normative)

The following are acceptance criteria for every implementation task under
this contract, not aspirational targets:

- Tier 1 (`confirm`): **<= ~60 tokens**, MUST be present on every write
  response.
- Tier 2 (`deviations`, `advise`): **<= ~400 tokens**, MUST be empty or
  absent when there is no deviation.
- Error shape (`block`): sized to be a teaching error, not a payload cap;
  `recipe` and `allowedNext` are required fields regardless of size.

**Named exception: `task_start`.** Its default response is not a bare
Tier 1 receipt: it carries the rc-v1-C003 per-task slice
(`inferredTaskType`, `expectedFinishState`, `gateExpectations`, plus
`gateExpectationsSource` when the gates are an assumption) alongside
the receipt fields, so its default budget is **1200 emitted chars (about
300 tokens)**, above the generic Tier 1 cap, by design, not a violation of
it. Since rc-v1-B001, the slice also carries `transition` (only on an
actual state change) and, on a review claim, `requestChangesGateExpectations`,
both sourced from the backend's own `effectiveGates`/`previousStatus`
fields (see the `include` table above), not derived client-side.
`gateExpectations` and `requestChangesGateExpectations` can each be `null`,
meaning the edge itself does not exist and the corresponding `task_finish`
call will 400 with `no_transition`, distinct from omitted, which means the
edge exists with nothing required (or, on the pre-B001 fallback path only,
that nothing could be derived at all). On a review claim, `expectedFinishState`
does NOT name the same edge `gateExpectations` previews: `expectedFinishState`
is the definition-wide work-finish target, while `gateExpectations` previews
the review to approve-target edge; a review-claim receipt shaped like
`{ expectedFinishState: "review", gateExpectations: null }` means the
approve edge is absent, not that work-finish itself is unreachable. The
happy-path fixture in `mcp-server/tests/receipt.test.ts` measures 311
chars today, comfortable headroom under the 1200 ceiling; both the 1200
ceiling and the exact 311 measurement are asserted in that same test, so
a re-fattening fails the suite and this figure cannot silently drift.

The caps apply to the receipt envelope. Content the caller explicitly
requested via `include`, and `task_pickup`'s default full spec, are
exempt from the tier caps; they are bounded instead by the calibrated
byte budgets of the workflow test suite (`BYTES_BUDGET` in
`backend/tests/workflow/fixtures.ts`), which the implementing task MUST
extend to cover any new response variant it introduces.

These are two different layers: the backend workflow suite bounds the
upstream backend payload that the mcp-server projection consumes, while
the Tier 1 / Tier 2 caps apply to the projected response the MCP caller
sees. The tier caps MUST therefore be asserted by tests inside the
`mcp-server` package; a backend-side byte assertion cannot observe the
projection.

A verb that exceeds its tier's budget on the happy path is a contract
violation, not a judgment call. Implementation tasks MUST include a
budget test (character-count proxy for token count) alongside their
functional tests, in the style of the `backend/tests/workflow/`
conventions (see
[CONTRIBUTING.md](../CONTRIBUTING.md#workflow-round-trip-test-suite)).
