// Teaching-error layer (block tier). Normative reference:
// docs/response-contract-v1.md's "Error shape (block tier)" section. A call
// that cannot proceed at all returns
//   { ok: false, error: { code, message, recipe, allowedNext, detail? } }
// instead of a bare HTTP status or a backend error string forwarded
// verbatim. `recipe` names the concrete corrective call; `allowedNext` lists
// only verb names the caller can call immediately (machine-checkable,
// unlike the receipt layer's free-form `next[]` — see receipt.ts).
// `allowedNext` is a SUPERSET of the verb(s) `recipe` names, never a
// mismatched or narrower set: every verb the recipe's prose actually names
// as a corrective call MUST be present in `allowedNext` (this is the
// invariant tests/errors.test.ts's catalog-wide coherence guard checks,
// entry by entry), but `allowedNext` may ALSO carry discovery/read verbs
// the recipe text never mentions by name (e.g. already_claimed's
// `tasks_get`, added so a caller can check the held claim's status
// programmatically -- see the ALREADY_CLAIMED_CASES comment below) when
// they are a genuinely useful next call for at least one of the entry's
// documented cases. The reverse constraint (recipe MUST name every verb
// allowedNext lists) does not hold and is not enforced. One named
// exception to the forward direction: a legacy-gated verb `recipe`
// mentions only as a conditional aside (today `projects_list`, offered
// only behind `AGENT_TASKS_MCP_LEGACY=1` -- see
// projectAddressingConflictError's and unknownProjectSlugError's own
// comments below) is NOT required in `allowedNext`, since `allowedNext`
// may only ever list verbs the caller can call IMMEDIATELY, and a
// legacy-gated verb is not immediately callable in the default
// configuration.
//
// mapBackendError(status, body, verbContext?) is the single entry point:
// tools.ts's wrap() is its only call site (mirrors receipt.ts's relationship
// to the receipt-projection helpers). `verbContext`, when supplied, is the
// calling tool's own registered name (e.g. "task_finish"). Four catalog
// entries branch on it: `precondition_failed` (raised from task_start,
// task_finish and deprecated v1 routes with different correct retry
// targets), `cross_repo_pr_rejected` (pull_requests_create's emit site sends
// owner/repo rather than a prUrl, so the default task_submit_pr recipe would
// misdirect it, and pull_requests_comment has its own branch),
// `github_error` (pull_requests_create only) and the grounding
// forbidden table (one precondition list per verb, see 7e). Every other
// catalog entry is verb-independent by construction.
//
// Catalog seed (docs/response-contract-v1.md's "Catalog seed" list, plus
// pr_author_mismatch from the read_first context on backend/src/routes/
// tasks.ts): not_claimed, already_claimed, precondition_failed,
// cross_repo_pr_rejected, pr_author_mismatch, force_admin_only,
// respec_conflict, result_not_plain_string. Plus creator_abandon_conflict
// (409, task_creator_abandon's CAS/state-conflict sibling to respec_conflict,
// added task 7a1360da follow-up, batch 19 round 2 -- see
// creatorAbandonConflictError below) and low_confidence (422, the
// pre-claim confidence gate on task_start / the deprecated tasks_claim,
// backend/src/services/confidence-gate.ts via backend/src/middleware/
// error.ts's lowConfidence helper): NOT in the contract's original seed
// list, added on review (rc-v1-C005 round 1) to close an information-loss
// gap the generic degrade path left on the highest-traffic verb — see
// lowConfidenceError below. Plus backlog_routing_enforced (400, task_create)
// and backlog_not_promoted (403, task_start / the deprecated tasks_claim
// alias), the v1 backlog-routing pair -- see backlogRoutingEnforcedError and
// backlogNotPromotedError below. Plus merge_in_progress (409, a claim or
// status write refused while a pull request merge holds the task) -- see
// mergeInProgressError below. Plus advance_use_finish, advance_ambiguous and
// advance_target_invalid (409, task_advance could not pick a forward edge to
// a work stage) -- see advanceUseFinishError and its siblings below -- and
// grounding_advance_unsupported (409, task_advance on a Grounding-provisioned task; legacy, only an older backend sends it) -- see groundingAdvanceUnsupportedError,
// and a 409 precondition_failed from task_advance (that route's gate refusal) -- see groundedAdvancePreconditionError. Plus recipe branches for the grounding write
// verbs' (pull_requests_create, pull_requests_merge, task_merge,
// task_finish, task_abandon, task_grounding_attempt_create) 403 `forbidden`:
// re-mint guidance for a message naming a missing `github:*` scope, that
// verb's own precondition list when the backend sent no message, both under
// the backend's own `forbidden` code -- see groundingForbiddenError below. Every other backend error degrades to the
// generic shape (status-derived code, message passthrough, recipe ->
// workflow_primer, and now also a clamped passthrough of any structured
// body.details — see genericDegrade) rather than being forwarded as raw
// text. rc-v1-C006 adds two more client-side-only entries for the
// projectSlug addressing feature: project_addressing_conflict and
// unknown_project_slug (see both below, near the end of the catalog
// section) — neither is a backend error mapBackendError ever sees.
//
// No em dashes in this file's exported/emitted prose (repo convention,
// enforced today only for primer.ts's exported strings, applied here too
// since these messages are caller-facing prose of the same kind).
//
// ── Response budget invariant ───────────────────────────────────────────
//
// INVARIANT: error results built through buildTeachingError are always <=
// ERROR_BUDGET_CHARS (1200 chars, the wire-format size measured through
// serializeResult exactly as server.ts emits it) for arbitrary adversarial
// backend input. The narrow pull_requests_create github_error passthrough is
// the deliberate exception: it preserves GitHub's decoded body and is not
// truncated or passed through enforceErrorBudget. This is a genuine ceiling
// on the SERIALIZED (wire) size for the teaching-error catalog, not just on
// each field's own JS string length: a per-field
// codepoint clamp (MESSAGE_CHAR_BUDGET, RECIPE_CHAR_BUDGET, the
// DETAIL_* family) bounds how many characters a field's own VALUE holds,
// but JSON.stringify can expand a single character into a much longer
// escape sequence (e.g. a JSON-unescaped control character like U+0001
// becomes the 6-char \u0001 escape), so a field that is short in JS
// terms can still be long on the wire. `code`, `recipe`, and `allowedNext` are
// preserved WHOLE regardless of size (the contract mandates all four
// unconditionally, and none of the three is ever backend-controlled raw
// text at any of today's catalog call sites -- recipe is always a
// hand-authored fixed string, code is either a fixed string or a
// backend code clamped to its own CODE_CHAR_BUDGET (see genericDegrade;
// kept a separate constant from DETAIL_ENTRY_CHAR_BUDGET precisely so
// raising the detail budget can never silently raise how much of `code`
// this module is willing to carry through), and allowedNext is always a
// small fixed verb-name list); `detail` and, as of this hardening pass,
// `message` (which DOES carry raw, potentially escape-heavy backend
// text -- see `backendMessage`) are the two fields this module will
// actually shrink, in that order, to hold the invariant for arbitrary
// adversarial input. This "code/recipe/allowedNext never touched"
// assumption is itself only as good as CODE_CHAR_BUDGET/RECIPE_CHAR_BUDGET
// staying small enough that the rest of the envelope (those three plus a
// fully-minimized-or-absent `detail`) always leaves room for at least an
// empty `message` -- see the envelope-floor test in
// tests/errors.test.ts and enforceErrorBudget's own handling of the case
// where that floor assumption fails.
//
// The per-field clamps below (DETAIL_CLAMP, DETAIL_KEY_CLAMP,
// DETAIL_ENTRY_CHAR_BUDGET, MESSAGE_CHAR_BUDGET, RECIPE_CHAR_BUDGET) each
// bound a single field's codepoint count, never the field's escaped wire
// cost nor the whole object's sum: several near-max fields at once
// (precondition_failed's failed[] with several entries, each carrying an
// optional `error` string alongside rule/message, or a wide generic
// `details` object), or a single escape-heavy `message`, can still exceed
// the budget even when every individual field stayed within its own
// codepoint clamp (measured: a 1000-codepoint message of pure U+0001
// characters clamps to MESSAGE_CHAR_BUDGET=300 codepoints by field-count,
// but serializes to 1877 wire chars on its own, already over
// ERROR_BUDGET_CHARS with an empty `detail` -- see
// tests/errors.test.ts's "not_claimed, no detail: an escape-heavy message
// alone still respects ERROR_BUDGET_CHARS" test (describe block
// "escape-aware message trim: true wire-format ceiling (task 18e54531)")
// for the measured number; it is not separately re-asserted as an exact
// pin anywhere, only via the <= ERROR_BUDGET_CHARS check that test makes.
// buildTeachingError's own enforceErrorBudget step is the single
// place that actually guarantees the TOTAL: it re-measures the whole
// serialized object after construction and, only when still over budget,
// first re-clamps `detail` harder (same recursive clamp, tighter limits),
// then, if that is still not enough, replaces `detail` entirely with a
// small, visible summary object (added only when this entry actually HAD
// a `detail` to begin with -- never fabricated out of nothing) instead of
// truncating it into something silently misleading or dropping it
// without a trace, and, only if the total STILL exceeds budget even with
// `detail` minimized as far as it goes, shortens `message` itself as the
// last resort (codepoint-safe, via `clamp`, so this can never reintroduce
// the surrogate-splitting bug the codepoint-safe `clamp` above exists to
// close) down to whatever room remains after the rest of the envelope
// (code/recipe/allowedNext/detail) is accounted for.

/** The full block-tier response shape. */
export interface TeachingError {
  ok: false;
  error: {
    code: string;
    message: string;
    recipe: string;
    /** Verb names only, machine-checkable. Empty when no self-service
     *  corrective call exists (e.g. an admin-only wall). */
    allowedNext: string[];
    /** Present only for pull_requests_create's GitHub failure passthrough. */
    status?: number;
    /** Decoded GitHub failure body, preserved for pull_requests_create. */
    github?: unknown;
    /** Existing head PR discovered by pull_requests_create reconciliation. */
    existingPullRequest?: { number: number; url: string };
    /** Present when this entry carries structured detail: today,
     *  precondition_failed's `failed[]`, low_confidence's
     *  score/threshold/missing[]/totalMissing, and, for the generic
     *  degrade path, a clamped passthrough of whatever `details` object
     *  the backend itself sent, OR, when the backend instead sent an
     *  OBJECT `error` (a raw zod SafeParseError spread into the body, see
     *  genericDegrade/deriveGenericDetailSource), a clamped
     *  issues[]/totalIssues summary derived from it. */
    detail?: Record<string, unknown>;
  };
}

// ── Budget / clamp constants ────────────────────────────────────────────
//
// Mirrors receipt.ts's DETAIL_CLAMP / ENTRY_CHAR_BUDGET convention (same
// reason: an unclamped array or a long backend string can blow the response
// budget on its own). Kept local to this module rather than imported from
// receipt.ts since the two layers clamp different shapes (string[] there,
// {rule,message} objects here) and have independent budgets.

/** Max entries kept in a detail array before it is clamped + counted. */
const DETAIL_CLAMP = 5;
/** Max distinct keys kept in a detail OBJECT before it is clamped + counted
 *  (the object counterpart to DETAIL_CLAMP's array-entry cap). An object
 *  with many keys, or long key names, is exactly as capable of blowing the
 *  response budget as an oversized array or string, and per-VALUE clamping
 *  alone does nothing to bound key count or key-name length. */
const DETAIL_KEY_CLAMP = 12;
/** Per-entry char bound for a detail array's own string fields, and for a
 *  detail object's own key names and string values. */
const DETAIL_ENTRY_CHAR_BUDGET = 60;
/** Char bound for the top-level `message` and `recipe` strings — these can
 *  carry a raw backend message (a zod validation error, for one, can run to
 *  thousands of chars) or, for `recipe`, a hand-authored corrective sentence
 *  that must itself never grow into a prose blob. */
const MESSAGE_CHAR_BUDGET = 300;
const RECIPE_CHAR_BUDGET = 240;
/** Char bound for `code` on the generic degrade path (genericDegrade), the
 *  one call site where `code` carries raw backend text (the backend's own
 *  `error` string, passed through verbatim -- see genericDegrade's own
 *  comment) rather than a short hand-authored literal. Deliberately its
 *  OWN constant, not DETAIL_ENTRY_CHAR_BUDGET reused: `code` sits in the
 *  part of the envelope enforceErrorBudget never re-visits (see the file
 *  header), so its clamp is one of the inputs the "envelope always leaves
 *  room for at least an empty `message`" assumption depends on. Sharing
 *  DETAIL_ENTRY_CHAR_BUDGET would silently couple that assumption to
 *  whatever value `detail` clamping happens to want, with nothing
 *  documenting the link -- raising DETAIL_ENTRY_CHAR_BUDGET to, say, 250
 *  for an unrelated detail-sizing reason would silently let `code` grow to
 *  250 codepoints too, which alone can cost up to ~6x that on the wire for
 *  escape-heavy input (see the file header), enough to blow
 *  ERROR_BUDGET_CHARS on `code` alone even with an empty `message` and no
 *  `detail`. See the envelope-floor test in tests/errors.test.ts, which
 *  pins this budget's effect on the worst-case envelope size directly. */
const CODE_CHAR_BUDGET = 60;
const TRUNCATION_MARKER = "...";

/** Hard ceiling on serialized errors constructed through buildTeachingError
 *  (JSON.stringify(x, null, 2), the exact wire format
 *  serializeTeachingError/serializeResult emit). The dedicated
 *  pull_requests_create github_error passthrough intentionally preserves its
 *  decoded GitHub body without this ceiling. See the file header's "Response
 *  budget invariant" section. */
const ERROR_BUDGET_CHARS = 1200;

/** `code` marker for the (not achievable by any catalog entry today, see
 *  the envelope-floor test in tests/errors.test.ts) case where
 *  enforceErrorBudget's own envelope-floor assumption fails: `detail` is
 *  fully minimized or was never present, `message` has been trimmed all
 *  the way down to `""`, and the response STILL exceeds ERROR_BUDGET_CHARS
 *  -- meaning the fixed part of the envelope (code/recipe/allowedNext)
 *  alone is over budget. enforceErrorBudget overwrites `code` with this
 *  marker in that case, the one place it is ever touched there, so the
 *  condition is visible (greppable in logs, assertable in a test) instead
 *  of silently returning an over-budget response while claiming success.
 *  Deliberately never thrown as an exception: this module IS the
 *  production error-serialization path server.ts's wrap() depends on for
 *  every failed tool call, and an exception thrown from inside it would
 *  surface as an unhandled crash of that call instead of a graceful (if,
 *  in this unreachable-today case, still oversized) response -- strictly
 *  worse for a caller than a marked, still-served response. */
const ERROR_BUDGET_OVERFLOW_CODE = "error_budget_overflow";

/** Tighter versions of DETAIL_CLAMP / DETAIL_KEY_CLAMP /
 *  DETAIL_ENTRY_CHAR_BUDGET, used only by enforceErrorBudget's second
 *  ("harder reclamp") pass, when the normal clamp still was not enough to
 *  bring the total under ERROR_BUDGET_CHARS. */
const HARD_DETAIL_CLAMP = 2;
const HARD_DETAIL_KEY_CLAMP = 3;
const HARD_DETAIL_ENTRY_CHAR_BUDGET = 20;

// Codepoint-safe, not grapheme-safe: truncates on Unicode codepoint
// boundaries (via Array.from, which groups a UTF-16 surrogate pair into one
// iteration step) so a clamp can never split a surrogate pair and leave a
// lone high/low surrogate in the output -- the failure mode a 100-emoji
// title hits under plain `value.slice(0, n)` (each emoji here is one
// astral codepoint = one surrogate pair; slicing at an odd code-unit
// offset keeps the high surrogate and drops its low half). This does NOT
// guarantee every clamp lands on a grapheme-CLUSTER boundary (e.g. a
// base+combining-mark or ZWJ sequence spanning several codepoints could
// still be split mid-cluster, same as before) -- Intl.Segmenter would be
// needed for that, and today's reported failure is specifically a split
// surrogate PAIR (one codepoint), not a split grapheme cluster, so
// codepoint-safety is the precise, minimal fix; see
// tests/errors.test.ts's "a 100-emoji activeClaim.title clamps to
// DETAIL_ENTRY_CHAR_BUDGET without leaving a lone surrogate, and
// round-trips through a strict UTF-8 re-encode" test (describe block
// "clamp is surrogate-safe: codepoint-based truncation (task 18e54531)")
// for the boundary this closes.
function clamp(value: string, maxChars: number): string {
  // value.length (UTF-16 code units) is always >= the codepoint count (an
  // astral codepoint is 2 units, a BMP codepoint is 1), so if the code-unit
  // length already fits the budget the codepoint count fits too -- skips
  // the Array.from allocation on the overwhelmingly common
  // ASCII/no-truncation-needed path.
  if (value.length <= maxChars) return value;
  const codepoints = Array.from(value);
  if (codepoints.length <= maxChars) return value;
  return (
    codepoints.slice(0, Math.max(0, maxChars - TRUNCATION_MARKER.length)).join("") + TRUNCATION_MARKER
  );
}

function buildTeachingError(opts: {
  code: string;
  message: string;
  recipe: string;
  allowedNext: string[];
  detail?: Record<string, unknown>;
}): TeachingError {
  const err: TeachingError = {
    ok: false,
    error: {
      code: opts.code,
      message: clamp(opts.message, MESSAGE_CHAR_BUDGET),
      recipe: clamp(opts.recipe, RECIPE_CHAR_BUDGET),
      allowedNext: opts.allowedNext,
      ...(opts.detail ? { detail: opts.detail } : {}),
    },
  };
  // Single choke point for every TeachingError this module ever constructs
  // (every catalog entry, the generic degrade path, and
  // resultMustBePlainStringError all call buildTeachingError): the response
  // budget invariant documented in the file header is enforced HERE, not
  // duplicated at each call site or bolted onto mapBackendError's return
  // path, so a future catalog entry gets it for free. enforceErrorBudget is
  // defined further down (near clampDetailValue, which it reuses); function
  // declarations are hoisted, so the forward reference is fine.
  return enforceErrorBudget(err);
}

function githubCreateError(status: number, body: BackendErrorBody, message: string): TeachingError {
  const existing = body.existingPullRequest;
  const existingPullRequest =
    existing &&
    typeof existing === "object" &&
    typeof (existing as Record<string, unknown>).number === "number" &&
    typeof (existing as Record<string, unknown>).url === "string"
      ? {
          number: (existing as Record<string, unknown>).number as number,
          url: (existing as Record<string, unknown>).url as string,
        }
      : undefined;

  // Unlike the generic teaching-error path, this narrowly scoped mapping
  // intentionally preserves GitHub's decoded failure body. The caller needs
  // it to distinguish a final upstream outage from an already-created PR.
  return {
    ok: false,
    error: {
      code: "github_error",
      message: clamp(message, MESSAGE_CHAR_BUDGET),
      recipe: "inspect the GitHub failure and retry pull_requests_create only when the upstream condition is resolved",
      allowedNext: ["pull_requests_create"],
      status,
      ...(Object.prototype.hasOwnProperty.call(body, "github") ? { github: body.github } : {}),
      ...(existingPullRequest ? { existingPullRequest } : {}),
    },
  };
}

/** Serializes a TeachingError exactly as server.ts's serializeResult would
 *  (JSON.stringify(x, null, 2) for a non-string result — a teaching error is
 *  always an object, never a string, so the two are always equal for this
 *  input). Defined locally rather than importing serializeResult from
 *  server.ts to avoid a circular import (server.ts -> tools.ts -> errors.ts);
 *  tests/errors.test.ts asserts the two stay equal for every catalog entry. */
export function serializeTeachingError(err: TeachingError): string {
  return JSON.stringify(err, null, 2);
}

// ── Backend error body shape ────────────────────────────────────────────
//
// backend/src/middleware/error.ts's errorResponse: { error: code, message,
// details? }. Individual routes in backend/src/routes/tasks.ts also inline
// this shape directly (same fields) rather than always going through the
// helper — see e.g. the precondition_failed sites, which additionally carry
// `failed: [{ rule, message, error? }]` and `canForce`.

interface BackendErrorBody {
  error?: string;
  message?: string;
  failed?: Array<{ rule?: unknown; message?: unknown; error?: unknown }>;
  // low_confidence's structured payload (backend/src/middleware/error.ts's
  // lowConfidence: `errorResponse(..., confidence)` spreads the confidence
  // report in as `details`). Typed loosely (not `ConfidenceObj`-shaped)
  // since this module treats it as untrusted response data, same stance as
  // `failed` above.
  details?: unknown;
  // already_claimed's own structured payload: `{ taskId, title, role }` for
  // the claim the caller already holds (backend/src/routes/tasks.ts:
  // 1469-1480 / 1688-1699). Typed loosely for the same untrusted-response-data
  // reason as `failed`/`details` above; see extractActiveClaim below for the
  // per-field validation.
  activeClaim?: unknown;
  // precondition_failed only: true on a refused work start, whichever route
  // asked (an older backend does not send it).
  workStart?: unknown;
  [key: string]: unknown;
}

function asBackendBody(body: unknown): BackendErrorBody {
  return body && typeof body === "object" ? (body as BackendErrorBody) : {};
}

function backendMessage(body: BackendErrorBody, status: number): string {
  return typeof body.message === "string" && body.message.length > 0
    ? body.message
    : `request failed with status ${status}`;
}

// ── Catalog entries ─────────────────────────────────────────────────────

// 1. Acting without a claim. task_finish, task_submit_pr, and task_abandon
// all return 403 `forbidden` with a message matching this shape when the
// caller does not hold the claim on the task (backend/src/routes/tasks.ts:
// POST /tasks/:id/finish, POST /tasks/:id/submit-pr, POST
// /tasks/:id/abandon). The backend's own `error` code is the generic
// "forbidden" (shared with unrelated 403s like missing-scope and
// access-denied), so this catalog entry is message-pattern matched, not
// code matched, and mints its own more specific `not_claimed` code.
const NOT_CLAIMED_PATTERN = /do not hold .*claim/i;

function notClaimedError(message: string): TeachingError {
  return buildTeachingError({
    code: "not_claimed",
    message,
    recipe: "call task_start to claim this task first",
    allowedNext: ["task_start"],
  });
}

// 2. Claim wall / solo multi-task. task_pickup, task_start, tasks_claim and
// review_claim return 409 `already_claimed` when the caller already holds an
// active claim (backend/src/routes/tasks.ts: pickup, start, claim and
// review/claim). The backend's own code is already specific, so it is kept
// verbatim as this entry's code.
//
// Review-retention case (rc-v1-C008 Cold-Start-Eval, 2026-08-12 live
// finding; generalized on the rc-v1-already-claimed-review-recipe review
// round, H1): task_finish's own documented semantics clear the work claim
// only when the task lands on a TERMINAL state, and keep it on EVERY finish
// that instead lands the task back on `review` -- there is no separate
// request_changes-only code path (backend/src/routes/tasks.ts ~3150-3156:
// `if (isTerminalState(...)) { clear claim fields }`, no `else`).
// request_changes (the rework loop keeping the original author's claim so
// they resume automatically) is the one caller-visible EXAMPLE of this, not
// the definition: an ordinary multi-step workflow whose own
// expectedFinishState is `review` keeps the claim the exact same way, with
// no request_changes outcome involved at all. A recipe that names only
// request_changes reads as a scope test to a caller whose task landed in
// review some other way, who could then wrongly conclude task_abandon is
// safe. Named below as "work claim on an in-review task" instead, with no
// reference to how the task got there.
//
// Reviewer branch (H2): this same 409 fires identically for a REVIEW claim
// wall, not just a work claim -- task_pickup's and task_start's own
// claim-wall queries both match `reviewClaimedByAgentId === actor.tokenId
// && status === "review"` too (backend/src/routes/tasks.ts ~1462-1465 for
// /tasks/pickup, ~1681-1684 for /tasks/:id/start), and by construction ANY
// review claim sits on a task currently in review. For that caller,
// task_abandon on the held claim IS the correct, immediate, clean exit: the
// abandon route's "cannot abandon while in review" guard
// (backend/src/routes/tasks.ts ~3540-3541: `if (holdsWorkClaim &&
// !holdsReviewClaim && isReviewState(...))`) is scoped to a WORK claim only
// and never fires for a review claim. A recipe that tells a role=reviewer
// caller to wait, merge, or avoid task_abandon would be actively wrong for
// them.
//
// Whether the held claim is an ordinary in_progress work claim, a work
// claim retained on a task now in review, or a review claim is only
// PARTIALLY determinable from this catalog entry's only input. The 409 body
// both real call sites send is `{ error: "already_claimed", message,
// activeClaim: { taskId, title, role } }` (verified at
// backend/src/routes/tasks.ts:1469-1480 for /tasks/pickup and :1688-1699
// for /tasks/:id/start, and documented at docs/okf/claim-model.md:19).
// `role` ("author" vs "reviewer", derived from which claim column matched)
// DOES cleanly separate the reviewer case from both author cases (a
// role="reviewer" claim is always a review claim, per the query above) --
// it is only WITHIN role="author" that an ordinary in_progress claim and a
// work claim retained on a review-state task stay indistinguishable from
// this input alone (there is no `status` field on activeClaim). This
// input is not status-BLIND, though: the caller already has taskId in hand
// and is one tasks_get call away from the actual status if it needs to
// decide programmatically rather than read the recipe's cases -- M3
// (rc-v1-already-claimed-review-recipe review round, task 008ac513, the
// follow-up this comment used to point at) closes that gap: extractActiveClaim
// below passes the backend's own `activeClaim: { taskId, title, role }`
// through, clamped, as this entry's `detail.activeClaim`, and `tasks_get`
// is added to `allowedNext` so the check-its-status call is itself
// immediately callable per the allowedNext contract, not just implied by
// the prose. This entry still names all three cases explicitly in the
// recipe text, keyed by claim kind / state rather than by role, so the
// caller self-selects the right one instead of defaulting to task_abandon,
// which is safe for two of the three cases and rejected outright for the
// third; `detail.activeClaim` is the machine-readable input a caller can
// use to do that same selection programmatically instead of reading prose.
//
// task_finish is deliberately NOT offered as a blanket corrective for the
// workClaimInReview case below: on that task it is either rejected outright
// (403 when a distinct reviewer already holds the review claim on a
// REQUIRES_DISTINCT_REVIEWER project, backend/src/routes/tasks.ts
// ~2825-2831; 409 `reviewer_conflict` when a distinct reviewer already
// holds the claim on a non-DR project, ~2805-2818) or is the deliberate
// self-approve branch on a non-DR project with no reviewer claim yet held
// (~2539-2557, `outcome` required). It is therefore SAFE when it works,
// just often unavailable to a caller who cannot know in advance which of
// those applies -- "wait for the reviewer" is offered as the option that is
// always safe regardless.
//
// ALREADY_CLAIMED_CASES (M6) names the three case-sentences as individually
// testable, exported constants instead of one hand-assembled string tests
// would otherwise have to slice out of by searching for a substring like
// "review": a slice-by-indexOf assertion breaks on any semantically-safe
// reword that keeps the meaning but moves the words (see
// tests/errors.test.ts for the constant-based assertions this enables).
export const ALREADY_CLAIMED_CASES = {
  inProgress: "In-progress claim: task_finish or task_abandon on it.",
  workClaimInReview:
    "Work claim on an in-review task: abandon is rejected (409); wait for the reviewer, or task_merge + task_finish outcome=approve.",
  reviewClaim: "Review claim: task_abandon frees the review lock.",
} as const;

const ALREADY_CLAIMED_RECIPE = [
  ALREADY_CLAIMED_CASES.inProgress,
  ALREADY_CLAIMED_CASES.workClaimInReview,
  ALREADY_CLAIMED_CASES.reviewClaim,
].join(" ");

// M3 follow-up (task 008ac513): pulls the backend's own `activeClaim: {
// taskId, title, role }` (see the file comment above this catalog entry)
// out of the 409 body and clamps it for `detail.activeClaim`, the same
// DETAIL_ENTRY_CHAR_BUDGET convention every other structured detail field
// in this module uses. Untrusted response data, same stance as the other
// extract-from-body helpers in this file (asBackendBody, preconditionFailedError's
// rawFailed mapping): every field is validated by type AND non-emptiness
// before use (`isUsableString` below), and a missing/malformed activeClaim
// (or one with no usable field at all -- absent, wrong type, or present as
// an empty string) degrades to `undefined` -- the caller then just sees the
// recipe prose with no detail, the exact behavior before this change,
// rather than a detail object with fabricated, empty, or non-string fields.
// The field SET this function looks at is fixed at exactly these three
// (taskId, title, role): a present-but-non-string field (e.g. a numeric
// taskId) is dropped the same way a missing field is, not surfaced under a
// different name or flagged separately -- this is a deliberate, narrower
// exception to the "the drop is never silent" stance the rest of this
// module's clampDetailValue path takes for arbitrary detail objects, scoped
// to this one small, fixed, backend-controlled shape.
function isUsableString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function extractActiveClaim(body: BackendErrorBody): Record<string, unknown> | undefined {
  const raw = body.activeClaim;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const claim = raw as Record<string, unknown>;
  const taskId = isUsableString(claim.taskId) ? clamp(claim.taskId, DETAIL_ENTRY_CHAR_BUDGET) : undefined;
  const title = isUsableString(claim.title) ? clamp(claim.title, DETAIL_ENTRY_CHAR_BUDGET) : undefined;
  const role = isUsableString(claim.role) ? clamp(claim.role, DETAIL_ENTRY_CHAR_BUDGET) : undefined;
  if (taskId === undefined && title === undefined && role === undefined) return undefined;
  return {
    ...(taskId !== undefined ? { taskId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(role !== undefined ? { role } : {}),
  };
}

function alreadyClaimedError(body: BackendErrorBody, message: string): TeachingError {
  const activeClaim = extractActiveClaim(body);
  return buildTeachingError({
    code: "already_claimed",
    message,
    recipe: ALREADY_CLAIMED_RECIPE,
    // M4: deliberately the UNION over all three ALREADY_CLAIMED_CASES above,
    // not just the in-progress pair task_finish/task_abandon -- task_merge
    // is the corrective action the workClaimInReview case's own sentence
    // names (merge, then task_finish outcome=approve), so it must be
    // immediately callable per the allowedNext contract
    // (docs/response-contract-v1.md's "verb names the caller can call
    // immediately"). The recipe text is what actually SELECTS the right
    // case for the caller's own claim; allowedNext only has to list every
    // verb any one of the three cases could legitimately call next.
    // M3 follow-up: tasks_get is added too -- it is the concrete corrective
    // for "check its status" (see the M3 comment above extractActiveClaim),
    // and, same as task_merge, must be immediately callable per the
    // allowedNext contract rather than only implied by prose.
    allowedNext: ["task_finish", "task_abandon", "task_merge", "tasks_get"],
    ...(activeClaim ? { detail: { activeClaim } } : {}),
  });
}

// 3. Branch precondition. task_start / task_finish / tasks_transition [POST
// /tasks/:id/transition] / (the two deprecated v1 routes tasks_update
// [PATCH /tasks/:id] and tasks_claim [POST /tasks/:id/claim]) all return 422
// `precondition_failed` with a structured `failed: [{rule, message, error?}]`
// array (backend/src/routes/tasks.ts, backend/src/services/transition-rules.ts:
// TransitionRule is exactly "branchPresent" | "prPresent" | "ciGreen" |
// "prMerged", so `failed` never actually exceeds 4 entries today). The
// per-rule detail is kept STRUCTURED (each rule named individually), not
// collapsed into the prose `message` the backend also sends (which
// concatenates every failing rule's own message into one string) — the
// outer `message` here is a short, own-authored summary instead, so a
// caller reading just `error.message` still gets something scannable.
//
// The clamp (DETAIL_CLAMP entries, DETAIL_ENTRY_CHAR_BUDGET chars each) is
// applied unconditionally, same as receipt.ts's DETAIL_CLAMP convention,
// even though the fixed 4-rule set means it can never actually bite against
// the live backend — a future rule addition, or a malformed/spoofed body in
// a test fixture, must not be able to blow the response budget. This clamp
// bounds each FIELD on its own, not the sum of all of them; the aggregate
// invariant that the WHOLE response never blows the budget is what
// buildTeachingError's enforceErrorBudget step (see the file header)
// actually guarantees, since several near-max failed[] entries at once can
// still add up past ERROR_BUDGET_CHARS even though each stayed clamped.
//
// The real backend's TransitionRule values (backend/src/services/
// transition-rules.ts) and their RULE_MESSAGES prose. That prose is
// diagnostic ("what's wrong"), not corrective ("what to do"): at
// DETAIL_ENTRY_CHAR_BUDGET (60 chars) every one of the four real messages
// gets clamped exactly where its instruction half starts (measured:
// branchPresent's own message truncates to "No branch recorded on this
// task. PATCH /api/tasks/:id with branchNam..."). Rather than truncate the
// corrective away, each known rule gets its own short, own-authored
// corrective here instead of the backend's message, kept whole. The
// truncating clamp is kept as the fallback for any OTHER rule name (a
// future rule addition, or a malformed/spoofed body in a test fixture), so
// the unconditional-clamp property above still holds for anything this
// module does not know about.
// Exported so tests/errors.test.ts can assert this map's key set stays in
// sync with the real backend's transition-rules.ts RULE_MESSAGES (a
// same-workspace-idiom drift guard, not a runtime consumer outside this
// module).
export const KNOWN_RULE_CORRECTIVES: Record<string, string> = {
  branchPresent: "send branchName with task_start; if claimed, task_submit_pr",
  prPresent: "create the PR then task_submit_pr",
  ciGreen: "wait for CI to pass; the check needs the token creator's GitHub delegation (Settings)",
  prMerged: "merge the PR first; the check needs the token creator's GitHub delegation (Settings)",
};

// A refused work start leaves no claim, and no call records a PR without one.
const PR_PRESENT_CORRECTIVE_ON_START = "ask the operator to record the PR on the task";

function preconditionFailedError(body: BackendErrorBody, verbContext: string | undefined): TeachingError {
  const rawFailed = Array.isArray(body.failed) ? body.failed : [];
  const rules = rawFailed.map((f) => (typeof f.rule === "string" ? f.rule : "unknown"));
  // A work start is what task_start asks for, and what the backend marks when
  // tasks_claim or tasks_transition asked for one: all get the start advice.
  // Without the mark (an older backend) the verb alone decides.
  const isStart = verbContext === "task_start" || body.workStart === true;
  // `rule` is clamped even though the real backend's TransitionRule values
  // are short: this function's input is untrusted response data, not a
  // value this module controls, so a malformed/oversized `rule` string
  // must not be able to blow the per-field budget either. Three near-max
  // fields (rule/message/error) on several entries at once can still add
  // up past the RESPONSE budget even with every field individually
  // clamped here; buildTeachingError's enforceErrorBudget step is what
  // actually holds that aggregate line (see the file header). `message`
  // is the known rule's own-authored corrective (whole, never truncated)
  // when the rule is one of the four real ones, or the backend's own
  // message clamped otherwise (see KNOWN_RULE_CORRECTIVES above). The
  // optional per-rule `error` field (present today on ciGreen/prMerged
  // when the underlying GitHub call itself failed — e.g. "GitHub
  // unreachable" vs. a clean "CI red", the only thing distinguishing the
  // two) is included, clamped, whenever the backend actually sent one.
  const clampedFailed = rawFailed.slice(0, DETAIL_CLAMP).map((f) => {
    const rawRule = typeof f.rule === "string" ? f.rule : "unknown";
    const rawMessage = typeof f.message === "string" ? f.message : "";
    const corrective =
      isStart && rawRule === "prPresent" ? PR_PRESENT_CORRECTIVE_ON_START : KNOWN_RULE_CORRECTIVES[rawRule];
    return {
      rule: clamp(rawRule, DETAIL_ENTRY_CHAR_BUDGET),
      message: corrective ?? clamp(rawMessage, DETAIL_ENTRY_CHAR_BUDGET),
      ...(typeof f.error === "string" && f.error.length > 0
        ? { error: clamp(f.error, DETAIL_ENTRY_CHAR_BUDGET) }
        : {}),
    };
  });
  const needsSubmitPr = rules.includes("branchPresent") || rules.includes("prPresent");
  // task_finish is the contract's own documented context for this trap
  // ("blocks task_finish with 422 precondition_failed") and the fallback
  // for a call without a verbContext. Only task_start, task_finish,
  // task_advance, tasks_claim, tasks_update and tasks_transition can raise this error,
  // and each passes its own name to wrap() (tools.ts; wrap()'s comment
  // there lists every call site that passes one).
  const retryVerb = isStart ? "task_start" : (verbContext ?? "task_finish");
  // task_advance with only branchPresent failing (plan -> implement in the
  // coding-agent template): the generic recipe sends the caller to open a PR
  // first, which needs a commit, and the branch-only path of task_start
  // (branchName) closes once the task is claimed. Name both ways out.
  const branchOnly = rules.length > 0 && rules.every((r) => r === "branchPresent");
  const branchOnlyOnAdvance = verbContext === "task_advance" && branchOnly;
  // A refused start leaves no claim, so task_submit_pr is not open to the
  // caller: the branch goes with the start itself.
  const branchOnlyOnStart = isStart && branchOnly;
  // Any other PR-field gate on the start needs a PR, which the caller cannot
  // record without the claim the start refused.
  const needsPrOnStart = isStart && needsSubmitPr && !branchOnly;
  const recipe = needsPrOnStart
    ? "you hold no claim, so you cannot record a PR: ask the operator to record it on the task or to change the gate, then call task_start again (with branchName if branchPresent failed)"
    : branchOnlyOnStart
    ? "call task_start again with branchName, the branch you will work on; no PR or other call is needed first"
    : branchOnlyOnAdvance
    ? "push a commit on your branch and open a draft PR (`gh pr create --draft`), call task_submit_pr with the branch/PR metadata, then retry task_advance; or task_abandon and task_start again with branchName"
    : needsSubmitPr
      ? `run \`gh pr create\`, call task_submit_pr with the branch/PR metadata, then retry ${retryVerb}`
      : `wait for the remaining precondition(s) to clear (see error.detail.failed), then retry ${retryVerb}`;
  const allowedNext = needsPrOnStart
    ? ["task_start", "tasks_get", "task_pickup"]
    : branchOnlyOnStart
    ? ["task_start"]
    : branchOnlyOnAdvance
    ? ["task_submit_pr", "task_advance", "task_abandon", "task_start"]
    : needsSubmitPr
      ? ["task_submit_pr", retryVerb]
      : [retryVerb];
  return buildTeachingError({
    code: "precondition_failed",
    message:
      rules.length > 0
        ? `${rules.length} workflow gate${rules.length === 1 ? "" : "s"} not yet satisfied: ${rules
            .slice(0, DETAIL_CLAMP)
            .join(", ")}`
        : "a workflow gate is not yet satisfied",
    recipe,
    allowedNext: Array.from(new Set(allowedNext)),
    detail: { failed: clampedFailed, totalFailed: rawFailed.length },
  });
}

// 4. cross_repo_pr_rejected. A prUrl (or, for pull_requests_create, an
// owner/repo pair) that does not point at project.githubRepo is rejected
// with 400 from four backend sites: POST /tasks/:id/submit-pr
// (task_submit_pr's own emit site), POST /tasks/:id/finish (a work-claim
// task_finish call that also carries prUrl), PATCH /tasks/:id (the
// deprecated tasks_update agent-write path), and, differently shaped, POST
// /pull-requests (backend/src/routes/github.ts, pull_requests_create's own
// emit site — rejected BEFORE a PR is even created on GitHub, from an
// owner/repo pair rather than a prUrl). Backend code kept verbatim; the
// recipe branches on verbContext because pull_requests_create's own caller
// sent owner/repo, not a prUrl (see crossRepoRejectedError below).
function crossRepoRejectedError(message: string, verbContext: string | undefined): TeachingError {
  if (verbContext === "pull_requests_create") {
    return buildTeachingError({
      code: "cross_repo_pr_rejected",
      message,
      recipe: "call pull_requests_create again with owner/repo matching this project's own repo",
      allowedNext: ["pull_requests_create"],
    });
  }
  if (verbContext === "pull_requests_comment") {
    // The comment's owner/repo must be the task's effective deliverable repo
    // (deliverableRepo when set, else the project's own repo). The verb is
    // legacy-gated and sends no prUrl, so neither the task_submit_pr recipe
    // nor a retry of the verb itself is an immediately callable fix.
    return buildTeachingError({
      code: "cross_repo_pr_rejected",
      message,
      recipe:
        "the comment targets a PR outside the task's effective repo (its deliverableRepo when set, otherwise the project's own repo); comment on a PR in that repo instead, or leave the note on the task with task_note",
      allowedNext: ["task_note"],
    });
  }
  return buildTeachingError({
    code: "cross_repo_pr_rejected",
    message,
    recipe:
      "call task_submit_pr again with a prUrl on this project's own repo; if the deliverable really is another repo, ask the operator (a human project admin) to set deliverableRepo, which agents cannot set",
    allowedNext: ["task_submit_pr"],
  });
}

// 4a. no_effective_repo. pull_requests_create and pull_requests_comment send
// a body-supplied owner/repo; with no usable effective repo
// (deliverableRepo when set, else project.githubRepo) there is nothing to
// compare that target against, so the routes refuse fail-closed with 400
// before any delegation lookup or GitHub call
// (backend/src/routes/github.ts POST /pull-requests and the PR comment
// route; backend/src/services/gates/pr-repo-matches-project.ts builds the
// message). Backend code kept verbatim. No self-service fix exists for the
// agent (setting deliverableRepo/githubRepo is a human write), so the recipe
// sends the agent to ask a project admin, and the only
// immediately callable verb is task_note.
function noEffectiveRepoError(message: string): TeachingError {
  return buildTeachingError({
    code: "no_effective_repo",
    message,
    recipe:
      "ask a project admin (team ADMIN or PROJECT_ADMIN) to set the task's deliverableRepo or the project's githubRepo to an owner/repo value, then retry; until then leave the note on the task with task_note",
    allowedNext: ["task_note"],
  });
}

// 5. pr_author_mismatch. task_submit_pr rejects a prUrl whose PR was not
// authored by the delegation user, 403 (backend/src/routes/tasks.ts:
// POST /tasks/:id/submit-pr). Backend code kept verbatim.
function prAuthorMismatchError(message: string): TeachingError {
  return buildTeachingError({
    code: "pr_author_mismatch",
    message,
    recipe: "open the PR under the delegation user's own GitHub login, then call task_submit_pr again with that prUrl",
    allowedNext: ["task_submit_pr"],
  });
}

// 6. transition force=admin-only. tasks_transition / POST
// /tasks/:id/transition { force: true } returns 403 `forbidden` for
// non-admins (backend/src/routes/tasks.ts: POST /tasks/:id/transition,
// message "Only team admins and project admins can force a transition"). Same generic backend
// code as not_claimed, message-pattern matched, own code minted. No self-service
// corrective call exists (this is genuinely an admin-only wall), so
// allowedNext is empty by design, not an oversight — the recipe itself
// still names the concrete action ("do not pass force:true"), satisfying
// the "never just 'invalid request'" rule without inventing a verb.
const FORCE_ADMIN_ONLY_PATTERN = /admins? can force a transition/i;

function forceAdminOnlyError(message: string): TeachingError {
  return buildTeachingError({
    code: "force_admin_only",
    message,
    recipe: "do not pass force:true; only a project admin can use the force-transition escape hatch",
    allowedNext: [],
  });
}

// 7. Description immutability. task_respec edits an open or backlog,
// unclaimed task; any other state is rejected with 409 `conflict` (backend/src/
// routes/tasks.ts, RESPEC_STATE_CONFLICT_MESSAGE). Keep matching the old
// "open and unclaimed" text as well as the current "open or backlog and
// unclaimed" text while backend and MCP server versions may differ.
// The backend's generic "conflict" code is shared with unrelated 409s,
// so this entry is message-pattern matched and mints its own code.
const RESPEC_CONFLICT_PATTERN = /open(?: or backlog)? and unclaimed to respec/i;

function respecConflictError(message: string): TeachingError {
  return buildTeachingError({
    code: "respec_conflict",
    message,
    recipe: "task_respec works on an open or backlog, unclaimed task; call task_abandon first if you hold the claim, then retry task_respec",
    allowedNext: ["task_abandon", "task_respec"],
  });
}

// 7a. Creator-abandon conflict. task_creator_abandon retires an OPEN or BACKLOG,
// unclaimed task the caller created (backend/src/routes/tasks.ts, message "Task must
// be open or backlog and unclaimed to creator-abandon"; the older "open and unclaimed"
// text still matches) -- any other state, or a lost CAS race, is rejected
// with 409 `conflict`. Same generic backend code ("conflict") as
// RESPEC_CONFLICT_PATTERN immediately above and several other unrelated
// 409s, so this entry is message-pattern matched and mints its own code,
// sibling to respec_conflict. Unlike respec_conflict there is no
// self-service corrective to name: this verb never holds a claim to release
// first, and a lost CAS race means some other actor already changed the row
// out from under the caller. `recipe` deliberately avoids the literal
// `task_creator_abandon` token (the recipe-vs-allowedNext coherence guard
// in tests/errors.test.ts would then require it in `allowedNext`, and
// blindly retrying the same call is not a reliable next step here) --
// allowedNext offers only `tasks_get` so the caller can see the task's
// current state and decide what to do next.
const CREATOR_ABANDON_CONFLICT_PATTERN = /open(?: or backlog)? and unclaimed to creator-abandon/i;

function creatorAbandonConflictError(message: string): TeachingError {
  return buildTeachingError({
    code: "creator_abandon_conflict",
    message,
    recipe: "creator-abandon only works on an open or backlog, unclaimed task; call tasks_get to see its current state",
    allowedNext: ["tasks_get"],
  });
}

// 7b/7c. v1 backlog routing (backend/src/routes/tasks.ts): every
// agent-created task lands in `backlog` and waits for an operator to
// promote it to `open` -- an agent cannot create a directly-claimable task
// in v1. Two distinct backend codes, each already its own (not a shared
// generic code needing message-pattern matching, unlike respec_conflict/
// creator_abandon_conflict above): backlog_routing_enforced (400,
// task_create rejects an explicit non-backlog status from an agent caller)
// and backlog_not_promoted (403, task_start and the deprecated tasks_claim
// alias reject a backlog task no operator has promoted yet).

function backlogRoutingEnforcedError(message: string): TeachingError {
  return buildTeachingError({
    code: "backlog_routing_enforced",
    message,
    recipe:
      'omit status (or pass status: "backlog") on task_create; agent-created tasks always land in backlog and wait for an operator to promote them to open',
    allowedNext: ["task_create"],
  });
}

// backlog_not_promoted's recipe deliberately avoids the literal task_start /
// task_pickup tokens (the message already says "before an agent can start
// it") -- same allowedNext-vs-recipe discipline as
// creatorAbandonConflictError's own comment above: there is no self-service
// way to promote a backlog task (that edge is human-only), so the recipe
// names only the two verbs an agent CAN still call while it waits.
function backlogNotPromotedError(message: string): TeachingError {
  return buildTeachingError({
    code: "backlog_not_promoted",
    message,
    recipe:
      "this task awaits operator promotion from backlog to open; call task_respec to refine it while it waits, or task_creator_abandon to withdraw it if you created it",
    allowedNext: ["task_respec", "task_creator_abandon"],
  });
}

// 7d. Merge in progress. A path that merges a task's pull request on GitHub
// (task_merge, task_finish with autoMerge, pull_requests_merge) reserves the
// task right before the GitHub call; every claim or status write
// (task_abandon, task_finish, task_start, ...) is refused with 409 `merge_in_progress` while that
// reservation is live (backend/src/services/task-merge-reservation.ts). Its
// own backend code, no message pattern needed. The write was NOT applied and
// nothing the caller can change speeds the merge up, so the recipe is to read
// the task until it settles and then retry. The reservation lapses on its own
// if the merge never completes, so waiting is always finite. `recipe` names
// `tasks_get`, which `allowedNext` carries.
function mergeInProgressError(message: string): TeachingError {
  return buildTeachingError({
    code: "merge_in_progress",
    message,
    recipe:
      "a merge of this task's pull request is in progress and holds its claims and status; call tasks_get until the merge has settled, then retry the call (the reservation lapses on its own if the merge never completes)",
    allowedNext: ["tasks_get"],
  });
}

// 7d2. task_advance refusals. POST /tasks/:id/advance (backend/src/routes/
// tasks.ts) answers 409 with its own code when it cannot pick a forward edge
// to another work stage, and carries the choices it had: `from` (the current
// state), `choices` (the states task_advance can reach from it), optionally
// `requested` (the caller's `to`) and, on advance_use_finish, `finishTarget`
// (the state a task_finish from `from` reaches, null when that finish is
// refused too). Three codes are cataloged, each with a recipe that depends on
// those fields; the rare advance_no_forward_edge (no forward edge and no
// finish edge either) degrades generically, the backend message names the
// dead end. Every field is untrusted response data and clamped.
function advanceDetail(body: BackendErrorBody): {
  detail: Record<string, unknown>;
  choices: string[];
  finishTarget: string | null | undefined;
} {
  const rawChoices = Array.isArray(body.choices) ? body.choices.filter((c): c is string => typeof c === "string") : [];
  const choices = rawChoices.slice(0, DETAIL_CLAMP).map((c) => clamp(c, DETAIL_ENTRY_CHAR_BUDGET));
  const finishTarget =
    typeof body.finishTarget === "string" ? clamp(body.finishTarget, DETAIL_ENTRY_CHAR_BUDGET) : body.finishTarget === null ? null : undefined;
  const detail: Record<string, unknown> = {
    ...(typeof body.from === "string" ? { from: clamp(body.from, DETAIL_ENTRY_CHAR_BUDGET) } : {}),
    ...(typeof body.requested === "string" ? { requested: clamp(body.requested, DETAIL_ENTRY_CHAR_BUDGET) } : {}),
    ...(finishTarget !== undefined ? { finishTarget } : {}),
    choices,
    totalChoices: rawChoices.length,
  };
  return { detail, choices, finishTarget };
}

// advance_use_finish: the target (requested, or the only forward one) is a
// review-like or terminal state, or the task already sits in a review state.
// Those moves belong to task_finish. With a reachable finishTarget the recipe
// is task_finish; without one, it is an advance to a listed stage first, or,
// with no stage listed either (the review-state case), the review decided by
// task_finish with an outcome.
function advanceUseFinishError(body: BackendErrorBody, message: string): TeachingError {
  const { detail, choices, finishTarget } = advanceDetail(body);
  if (typeof finishTarget === "string") {
    return buildTeachingError({
      code: "advance_use_finish",
      message,
      recipe:
        "call task_finish, which moves the task into the state error.detail.finishTarget names; this verb only moves a task between work stages",
      allowedNext: ["task_finish"],
      detail,
    });
  }
  if (choices.length > 0) {
    return buildTeachingError({
      code: "advance_use_finish",
      message,
      recipe:
        "call task_advance with to set to one of error.detail.choices first; review and terminal states are reached by a finish from a later stage",
      allowedNext: ["task_advance"],
      detail,
    });
  }
  return buildTeachingError({
    code: "advance_use_finish",
    message,
    recipe:
      "decide the review with task_finish and an outcome when the task is in a review state, or call tasks_get to check where it stands",
    allowedNext: ["task_finish", "tasks_get"],
    detail,
  });
}

// advance_ambiguous: several forward edges and no `to`.
function advanceAmbiguousError(body: BackendErrorBody, message: string): TeachingError {
  const { detail } = advanceDetail(body);
  return buildTeachingError({
    code: "advance_ambiguous",
    message,
    recipe: "call task_advance again with to set to one of error.detail.choices",
    allowedNext: ["task_advance"],
    detail,
  });
}

// advance_target_invalid: the requested `to` is not a forward edge to a work
// stage from the current state.
function advanceTargetInvalidError(body: BackendErrorBody, message: string): TeachingError {
  const { detail, choices } = advanceDetail(body);
  if (choices.length > 0) {
    return buildTeachingError({
      code: "advance_target_invalid",
      message,
      recipe: "call task_advance with to set to one of error.detail.choices, or without to when there is only one",
      allowedNext: ["task_advance"],
      detail,
    });
  }
  return buildTeachingError({
    code: "advance_target_invalid",
    message,
    recipe:
      "the current state has no forward work stage: call task_finish when it leads into review or done from here, or tasks_get to check the task",
    allowedNext: ["task_finish", "tasks_get"],
    detail,
  });
}

// grounding_advance_unsupported (legacy): task_advance on a Grounding-
// provisioned task, refused by a backend older than the one whose Grounding
// direct route serves the advance. A current backend never sends it; the entry
// stays for an mcp-server that talks to such an older backend, where no MCP
// verb on the default surface moves the task between stages, so the honest
// recipe is to read the task, have the operator move the stage, or give the
// claim up.
function groundingAdvanceUnsupportedError(message: string): TeachingError {
  return buildTeachingError({
    code: "grounding_advance_unsupported",
    message,
    recipe:
      "an older backend refuses to advance a Grounding-provisioned task: call tasks_get for its stage, ask the operator to move it through the Grounding direct transition route, or call task_abandon to release it",
    allowedNext: ["tasks_get", "task_abandon"],
  });
}

// precondition_failed (409) from task_advance: a Grounding-provisioned task's
// advance runs through the Grounding direct route, whose gate refusal is a 409
// that names the edge and the rules that failed in `message` but carries no
// `failed[]` (the REST route's 422 does, see preconditionFailedError). The
// failing rules are only in free text here, so the recipe covers the gates the
// coding-agent template puts on its edges: the branch and PR gates, which
// task_submit_pr satisfies, and the GitHub gates, which only time clears.
function groundedAdvancePreconditionError(body: BackendErrorBody): TeachingError {
  return buildTeachingError({
    code: "precondition_failed",
    // A backend that sent no message gets this module's own wording rather
    // than the generic "request failed with status 409".
    message: typeof body.message === "string" && body.message.length > 0 ? body.message : "a workflow gate on this edge is not yet satisfied",
    recipe:
      "a gate on this edge is not met: for branchPresent or prPresent, push a commit, open a draft PR (`gh pr create --draft`) and call task_submit_pr, then retry task_advance; for ciGreen or prMerged wait for CI or merge (token creator's consent)",
    allowedNext: ["task_submit_pr", "task_advance", "tasks_get"],
  });
}

// 7e. Grounding write precondition 403s. The Grounding routes behind
// pull_requests_create, pull_requests_merge, task_merge, task_finish,
// task_abandon and task_grounding_attempt_create answer 403 `forbidden`
// when one of their preconditions is unmet (backend/src/routes/
// grounding-github.ts, grounding-task-completion.ts, grounding.ts and the
// services behind them). A current backend names the failed precondition in
// the body's `message` on every reachable refusal except the documented
// no-access answers; the ordinary message passthrough (generic degrade)
// carries that message unchanged, and this entry adds only what passthrough
// alone cannot give:
//  - A message naming a missing `github:*` scope (the backend's own
//    "Token missing scope: ..." wording) has no self-service corrective:
//    an existing token never gains a new scope, so only a team admin can
//    re-mint one carrying it -- an admin wall, so `allowedNext` is empty
//    by the same convention as force_admin_only above. This applies to
//    every verb.
//  - A body with NO message (a backend predating the precondition messages,
//    or a deliberately bare no-access answer) gets that verb's own list of
//    possible preconditions as the recipe, from GROUNDING_FORBIDDEN_
//    PRECONDITIONS. The table is keyed by the verbContext the tool passes
//    to wrap(); its keys are the seven verbs whose Grounding routes answer
//    this 403 (task_merge, pull_requests_merge, task_finish, task_abandon,
//    pull_requests_create, task_grounding_attempt_create, task_advance),
//    each of which passes its own name. Each list names only the preconditions that
//    verb's route can refuse on. A verbContext outside the table (such as
//    task_grounding_receipt_upload), or none, makes no causal claim: the
//    result falls through to the generic degrade.
// Precedence: a present non-empty message wins (the list never applies to
// it); an empty message counts as absent. A message without a `github:*`
// scope returns undefined: it falls through to the generic degrade path
// unchanged, which is the required "backend message is passed through"
// behavior (same code `forbidden`, message verbatim, recipe ->
// workflow_primer).
const TOKEN_MISSING_SCOPE_PATTERN = /^Token missing scope: (.*)/;

// A token without github:pr_merge is often met by an agent whose PR was
// already merged outside agent-tasks (a human on GitHub, another tool) while
// the task did not move. A retried task_merge cannot help that agent: the
// merge itself is refused for the missing scope, and a task that is only
// waiting for the webhook is closed by the operator in the UI. The pointer to
// docs/webhook-setup.md (troubleshooting) lives in WORKFLOW_PRIMER; the
// 240-char recipe budget leaves no room for it here.
//
// The hint is 113 of the recipe's characters and its wording is pinned by its
// own test, so the re-mint sentence in front of it is what stays short: a
// backend that refused for TWO scopes (the message `Token missing scope:
// tasks:transition, github:pr_merge`) names 33 characters, and the recipe is
// then 239 characters, one under RECIPE_CHAR_BUDGET. Lengthen that sentence
// without shortening this hint and the two-scope recipe is clamped, losing the
// tail of the hint. Three or more missing scopes still exceed the budget and
// clamp the end of the hint.
const MERGED_OUTSIDE_HINT = ". PR merged outside agent-tasks, task not moved? Do not retry task_merge; ask the operator to close it in the UI.";

const GROUNDING_FORBIDDEN_PRECONDITIONS: Record<string, string> = {
  task_merge:
    "the github:pr_merge scope, write access to the project of every task linked to the PR, the self-merge, approval and role gates, or allowAgentPrMerge consent",
  pull_requests_merge:
    "the tasks:transition or github:pr_merge scope, write access to the project of every task linked to the PR, the self-merge, approval and role gates, or allowAgentPrMerge consent",
  task_finish:
    "a missing tasks:transition scope, write access, a work or review claim, review approval, the transition role (autoMerge: github:pr_merge, self-merge gate, allowAgentPrMerge)",
  task_abandon:
    "a missing tasks:claim scope, project write access, or holding neither the work claim nor the review claim",
  pull_requests_create:
    "a missing tasks:update or github:pr_create scope, project access, or no allowAgentPrCreate consent from the token's creator (a team member with a connected GitHub account)",
  task_grounding_attempt_create:
    "a missing tasks:transition scope, project write access, neither work nor review claim held, or (intent merge) the merge gates",
  task_advance:
    "the edge's requiredRole (a Grounding-provisioned task names no role), write access lost under the task lock, or an Idempotency-Key another caller already used on this task",
};

function groundingForbiddenError(body: BackendErrorBody, message: string, verbContext?: string): TeachingError | undefined {
  if (typeof body.message === "string" && body.message.length > 0) {
    const missing = TOKEN_MISSING_SCOPE_PATTERN.exec(body.message)?.[1];
    return missing?.includes("github:")
      ? buildTeachingError({
          code: "forbidden",
          message,
          recipe: `a team admin must re-mint the token with the scopes (${missing}); existing tokens never gain new scopes${missing.includes("github:pr_merge") ? MERGED_OUTSIDE_HINT : ""}`,
          allowedNext: [],
        })
      : undefined;
  }
  const preconditions = verbContext === undefined
    ? undefined
    : Object.prototype.hasOwnProperty.call(GROUNDING_FORBIDDEN_PRECONDITIONS, verbContext)
      ? GROUNDING_FORBIDDEN_PRECONDITIONS[verbContext]
      : undefined;
  if (preconditions === undefined) return undefined;
  return buildTeachingError({
    code: "forbidden",
    message,
    recipe: `no detail sent; this verb is refused for: ${preconditions} (see workflow_primer)`,
    allowedNext: ["workflow_primer"],
  });
}

// 8. task_finish `result` (and the deprecated tasks_update's) as plain
// string. Unlike the other catalog entries, the backend performs NO
// validation of this today (`result` is stored verbatim as free text) —
// this trap exists only at the mcp-server layer, triggered locally in
// tools.ts's task_finish and tasks_update handlers BEFORE any request is
// sent, not mapped from a backend error. Exported separately (not reachable
// via mapBackendError, which only ever sees a real AgentTasksApiError) and
// paired with looksLikeStructuredWrapper, the detector tools.ts calls.

// Inline formatting tags a caller might legitimately use in ordinary prose
// (markdown-adjacent emphasis, e.g. "<b>Done</b>" as a whole result). A LONE
// pair using one of these is never, on its own, a structured-wrapper signal
// — see hasSuspiciousTagPair below. An unlisted tag (<result>, <Foo>, <div>,
// ...) is still suspect, and MULTIPLE tag pairs (even multiple inline-
// formatting ones) are still suspect: the allowance is deliberately scoped
// to a single lone pair.
const INLINE_FORMATTING_TAGS = new Set(["b", "i", "em", "strong", "code"]);

// Finds every non-overlapping complete "<tag ...>...</tag>" pair in a
// string (global, lazy inner match so a sibling pair right after a closing
// tag is found as its own match rather than the scan running past it to a
// later same-named closing tag).
const TAG_PAIR_PATTERN = /<([a-zA-Z][\w:-]*)\b[^>]*>[\s\S]*?<\/\1>/g;

// A pathological string (many '<' characters with no matching closing tag)
// can make TAG_PAIR_PATTERN's lazy, backtracking-capable inner match blow up
// combinatorially on long input (measured: ~18.4s scanning a single 400k-char
// adversarial string). tools.ts's task_finish and tasks_update both cap
// `result` at 5000 chars today, but this guard must not itself become the
// next unbounded-input path for some future caller that forgets to cap its
// own input before handing it to looksLikeStructuredWrapper, so it is
// bounded here too, defensively, independent of any caller-side cap. Only
// the leading TAG_SCAN_CHAR_LIMIT chars are scanned for a suspicious tag
// pair; a legitimate tag pair sitting entirely past that point in an
// already-pathologically-long value is missed, an accepted trade-off since a
// value that long is already well outside "plain prose result text"
// territory regardless.
const TAG_SCAN_CHAR_LIMIT = 6000;

/** True when `trimmed` contains a tag pair this guard treats as suspicious.
 *  Zero matches: never suspicious (plain prose that merely mentions an
 *  unclosed tag, e.g. "fixed the <Foo> component", never matches at all).
 *  More than one matched pair: always suspicious, regardless of tag name —
 *  a caller wrapping two separate pieces in their own tags (or repeating an
 *  inline-formatting tag) is exactly the kind of LLM mistake this guard
 *  exists to catch, so the inline-formatting allowance below is
 *  deliberately scoped to a LONE pair only. Exactly one matched pair: a
 *  lone INLINE_FORMATTING_TAGS pair is never suspicious (regardless of
 *  position — a bolded lead-in like "<b>Warning:</b> ..." is ordinary
 *  prose); any other single tag is suspicious only when it sits at the
 *  leading or trailing edge of the value (a whole-string wrap, a tag
 *  followed by trailing prose, or leading prose followed by a tag) — NOT
 *  when it is embedded mid-sentence with prose on both sides, which stays
 *  deliberately uncovered (indistinguishable from a caller quoting a
 *  tag-like token in normal prose; see tests/errors.test.ts's
 *  "embedded mid-sentence" case for the documented boundary). */
function hasSuspiciousTagPair(trimmed: string): boolean {
  const matches = Array.from(trimmed.matchAll(TAG_PAIR_PATTERN));
  if (matches.length === 0) return false;
  if (matches.length > 1) return true;
  const [match] = matches;
  const tag = match[1].toLowerCase();
  if (INLINE_FORMATTING_TAGS.has(tag)) return false;
  const start = match.index ?? 0;
  const end = start + match[0].length;
  return start === 0 || end === trimmed.length;
}

/** True when `value` (trimmed) looks like an LLM-style structured wrapper
 *  around what should be plain prose: an `<?xml` preamble, a fenced code
 *  block (the single most common mistake — wrapping the whole answer, or a
 *  JSON payload, in a \`\`\` / \`\`\`json fence), valid whole-string JSON, or
 *  a suspicious tag pair (see hasSuspiciousTagPair). Deliberately NOT
 *  triggered by a value that merely contains an angle bracket or a brace
 *  somewhere in ordinary prose, or by a single inline-formatting tag pair
 *  (e.g. a result of exactly "<b>Done</b>") — both stay legitimate prose. */
export function looksLikeStructuredWrapper(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;

  // <?xml preamble: an LLM that started emitting an XML document.
  if (/^<\?xml\b/i.test(trimmed)) return true;

  // A fenced code block anywhere, so long as the fence starts at the
  // beginning of a line — not just when it opens the whole string, since a
  // caller often prefaces the fence with a sentence of prose.
  if (/^```/m.test(trimmed)) return true;

  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      // Starts/ends with a brace but is not valid JSON on its own — fall
      // through to the tag-pair check below rather than assuming prose.
    }
  }

  return hasSuspiciousTagPair(
    trimmed.length > TAG_SCAN_CHAR_LIMIT ? trimmed.slice(0, TAG_SCAN_CHAR_LIMIT) : trimmed,
  );
}

export function resultMustBePlainStringError(
  verb: "task_finish" | "tasks_update" = "task_finish",
): TeachingError {
  return buildTeachingError({
    code: "result_not_plain_string",
    message: "result must be plain prose or markdown text, not wrapped in XML or JSON tags",
    recipe: `resubmit ${verb} with result as plain text (no <tag>...</tag> or {...} wrapping)`,
    allowedNext: [verb],
  });
}

// 9. low_confidence. task_start's (and the deprecated tasks_claim's)
// pre-claim confidence gate rejects a claim below the project's confidence
// threshold with 422 `low_confidence` (backend/src/services/
// confidence-gate.ts's evaluateConfidenceGate, via backend/src/middleware/
// error.ts's lowConfidence helper: POST /tasks/:id/start, POST
// /tasks/:id/claim). NOT in the contract's original catalog seed (see the
// file header above) — added on review because the generic degrade path
// was silently DROPPING body.details (score, threshold, missing[],
// nextActions) on this specific, highest-traffic verb: a caller saw only a
// generic message and a workflow_primer recipe, with no way to learn WHY
// the claim was blocked short of re-deriving it independently. task_respec
// is the contract's own documented corrective for CONFIDENCE_BELOW_THRESHOLD
// (docs/response-contract-v1.md's deviation catalog; receipt.ts's
// confidenceDeviation uses the same corrective for task_create/
// task_respec's own low-score case), so it is named here too.
function lowConfidenceError(body: BackendErrorBody, message: string): TeachingError {
  const details =
    body.details && typeof body.details === "object" && !Array.isArray(body.details)
      ? (body.details as Record<string, unknown>)
      : {};
  const score = typeof details.score === "number" ? details.score : undefined;
  const threshold = typeof details.threshold === "number" ? details.threshold : undefined;
  const rawMissing = Array.isArray(details.missing)
    ? details.missing.filter((m): m is string => typeof m === "string")
    : [];
  // Same DETAIL_CLAMP/DETAIL_ENTRY_CHAR_BUDGET convention as
  // precondition_failed's `failed[]` above: the backend scorer can
  // populate up to 9 field names (see receipt.ts's confidenceDeviation),
  // already in surfacing-priority order.
  const missing = rawMissing.slice(0, DETAIL_CLAMP).map((m) => clamp(m, DETAIL_ENTRY_CHAR_BUDGET));
  return buildTeachingError({
    code: "low_confidence",
    message,
    recipe: "call task_respec to raise the description/templateData above the confidence threshold, then retry",
    allowedNext: ["task_respec"],
    detail: {
      ...(score !== undefined ? { score } : {}),
      ...(threshold !== undefined ? { threshold } : {}),
      missing,
      totalMissing: rawMissing.length,
    },
  });
}

// 10. project_addressing_conflict / unknown_project_slug. rc-v1-C006's
// projectSlug alternative to projectId (task_create, and project_tasks via
// the same client-side resolver, client.ts's withResolvedProjectSlug):
// neither trap is a backend error the real API ever raises with these
// codes, so neither is reachable via mapBackendError below. Both are raised
// directly by the calling tool's own handler in tools.ts, same pattern as
// catalog entry #8 (resultMustBePlainStringError) — a client-side guard
// checked before, or in place of, any network call.
//
// project_addressing_conflict covers every direction of the same "exactly
// one of project/projectId/projectSlug" requirement, not just "both
// provided": task_create's own client-side guard (tools.ts) also rejects
// the mirror-image mistake, no field set at all. That case used to throw a
// bare, unteaching Error (rc-v1-C006 round-2 review, LOW) instead of going
// through this catalog. Rather than mint a second, near-duplicate code for
// what is really the same "exactly one" constraint violated a different
// way, `reason` selects a direction-specific message/recipe/allowedNext
// under the SAME code: any "both provided" pairing needs no extra
// corrective (the caller already named both candidates, it just needs to
// pick one), but "neither" used to point at projects_list as the
// self-service way to find the project.
//
// task_create's own unified `project` field (added alongside project_tasks's
// pre-existing one) widens the "exactly one" constraint from a pair to a
// triple: `project` conflicting with EITHER projectId or projectSlug is its
// own reason (project_and_projectId / project_and_projectSlug) rather than
// folded into "both_provided", so the message names the two fields that
// actually collided instead of a generic "more than one". projectId and
// projectSlug conflicting with EACH OTHER keeps the original "both_provided"
// reason and wording unchanged (byte-identical for any caller not using the
// new field). "neither_provided"'s message/recipe now names all three
// fields, since a caller who provides none of them can now choose any one.
//
// rc-v1-C007 pruned projects_list out of the DEFAULT tool registration
// (tools.ts's LEGACY_VERB_NAMES); it is opt-in only via
// AGENT_TASKS_MCP_LEGACY=1 now. task_create and project_tasks (this
// catalog entry's only two real call sites) both stay in the default
// registration, so a default-mode caller can trip "neither_provided"
// without ever having projects_list available to them. `allowedNext` MUST
// list only verb names callable immediately (docs/response-contract-v1.md's
// error-shape section), so "neither"'s allowedNext no longer names
// projects_list unconditionally; `recipe` still mentions it, but only as
// the legacy-flag option, alongside the always-available "ask the
// operator" fallback.
export function projectAddressingConflictError(
  verb: string,
  reason:
    | "both_provided"
    | "neither_provided"
    | "project_and_projectId"
    | "project_and_projectSlug" = "both_provided",
): TeachingError {
  if (reason === "neither_provided") {
    return buildTeachingError({
      code: "project_addressing_conflict",
      message: "none of project, projectId, or projectSlug was provided; pass exactly one",
      recipe: `ask the operator for this project's slug or id (or, with AGENT_TASKS_MCP_LEGACY=1 set, call projects_list), then resubmit ${verb} with project, projectId, or projectSlug set`,
      allowedNext: [verb],
    });
  }
  if (reason === "project_and_projectId") {
    return buildTeachingError({
      code: "project_addressing_conflict",
      message: "project and projectId were both provided; pass exactly one",
      recipe: `resubmit ${verb} with only one of project or projectId`,
      allowedNext: [verb],
    });
  }
  if (reason === "project_and_projectSlug") {
    return buildTeachingError({
      code: "project_addressing_conflict",
      message: "project and projectSlug were both provided; pass exactly one",
      recipe: `resubmit ${verb} with only one of project or projectSlug`,
      allowedNext: [verb],
    });
  }
  return buildTeachingError({
    code: "project_addressing_conflict",
    message: "projectId and projectSlug were both provided; pass exactly one",
    recipe: `resubmit ${verb} with only one of projectId or projectSlug`,
    allowedNext: [verb],
  });
}

// Raised when client.ts's slug resolver gets a 404 on a FRESH (not
// cache-served) slug lookup — see client.ts's ProjectSlugNotFoundError and
// withResolvedProjectSlug. `recipe` used to name projects_list
// unconditionally as the concrete corrective call for "how do I find the
// actual available slugs". Same rc-v1-C007 constraint as
// projectAddressingConflictError above: projects_list is legacy-gated now,
// task_create and project_tasks (both default-registered) are this
// catalog entry's real call sites, so `allowedNext` no longer names it
// (only the calling verb does); `recipe` still offers it as the
// legacy-flag option alongside the always-available operator fallback.
export function unknownProjectSlugError(slug: string, verb: string): TeachingError {
  return buildTeachingError({
    code: "unknown_project_slug",
    message: `no project found for slug "${slug}"`,
    recipe:
      "ask the operator for the correct project slug or id (or, with AGENT_TASKS_MCP_LEGACY=1 set, call projects_list to see the available slugs)",
    allowedNext: [verb],
  });
}

// ── Generic degrade path ────────────────────────────────────────────────
//
// Any backend error not matched by one of the catalog entries above
// degrades structurally instead of being forwarded as raw text: the code is
// derived from the HTTP status (NOT the backend's own `error` field — that
// field is only trustworthy as a catalog SIGNAL, matched explicitly above;
// echoing it verbatim here would silently grow the catalog by accident
// every time the backend adds a new code), the message is passed through
// (clamped), the recipe points at workflow_primer, the one call every
// caller can always make to recover — AND, when the backend body carried a
// structured `details` object, a clamped copy of it survives into
// `error.detail` instead of being dropped. Before this, any uncataloged
// error with a `details` payload (not just low_confidence, which is now
// its own catalog entry above) silently lost that payload; this closes the
// gap for the whole degrade class, not just the one verb that happened to
// earn its own catalog entry.
const GENERIC_DETAIL_MAX_DEPTH = 3;

/** Overridable limits for clampDetailValue's recursive walk. Defaults to
 *  this module's normal DETAIL_CLAMP / DETAIL_KEY_CLAMP /
 *  DETAIL_ENTRY_CHAR_BUDGET; enforceErrorBudget's harder second pass
 *  supplies the HARD_* constants instead, reusing the same function rather
 *  than a parallel implementation. */
interface DetailClampOpts {
  arrayClamp?: number;
  keyClamp?: number;
  entryChars?: number;
}

/** Writes `key: value` into `out`, disambiguating on collision instead of
 *  silently overwriting the earlier entry. A collision here means two
 *  DISTINCT original keys clamped down to the identical truncated name
 *  (e.g. several keys sharing a long common prefix beyond the char
 *  budget). Without this, the second write would clobber the first with
 *  no trace, which is exactly the kind of silent data loss this whole
 *  module exists to avoid. */
function setClampedKey(out: Record<string, unknown>, key: string, value: unknown): void {
  if (!(key in out)) {
    out[key] = value;
    return;
  }
  let suffix = 2;
  while (`${key}~${suffix}` in out) suffix++;
  out[`${key}~${suffix}`] = value;
}

/** Recursively clamps an arbitrary JSON-ish detail value: every string is
 *  char-clamped, every array is entry-clamped, and every object's key
 *  COUNT is entry-clamped too (an object with many keys, or long key
 *  names, is exactly as capable of blowing the response budget as an
 *  oversized array or string, and per-VALUE clamping alone does nothing to
 *  bound key count or key-name length). Surviving keys' NAMES are
 *  themselves char-clamped, colliding clamped names are disambiguated
 *  rather than overwritten (see setClampedKey), and a `totalKeys` marker
 *  is added whenever any key was dropped, so the drop is never silent.
 *  Kept values are clamped the same way, recursively. `depth` guards
 *  against a pathological/cyclic input from untrusted response data. */
function clampDetailValue(value: unknown, depth: number, opts: DetailClampOpts = {}): unknown {
  const arrayClamp = opts.arrayClamp ?? DETAIL_CLAMP;
  const keyClamp = opts.keyClamp ?? DETAIL_KEY_CLAMP;
  const entryChars = opts.entryChars ?? DETAIL_ENTRY_CHAR_BUDGET;
  if (depth > GENERIC_DETAIL_MAX_DEPTH) return "[detail nested too deep, truncated]";
  if (typeof value === "string") return clamp(value, entryChars);
  if (Array.isArray(value)) {
    return value.slice(0, arrayClamp).map((v) => clampDetailValue(v, depth + 1, opts));
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries.slice(0, keyClamp)) {
      setClampedKey(out, clamp(k, entryChars), clampDetailValue(v, depth + 1, opts));
    }
    if (entries.length > keyClamp) out.totalKeys = entries.length;
    return out;
  }
  // number, boolean, null, undefined: passed through unchanged.
  return value;
}

/** Clamps a whole `details` object for the generic degrade path. Returns
 *  undefined (so buildTeachingError omits `detail` entirely) when the
 *  backend sent nothing usable — not an object, an array, or empty.
 *  Delegates straight to clampDetailValue (depth 0) rather than its own
 *  parallel key-walk: the top-level object needs exactly the same
 *  key-count/key-name clamping clampDetailValue's object branch already
 *  does for every NESTED object, so a wide top-level `details` (many keys,
 *  or long key names) and a wide NESTED object are both bounded by the one
 *  code path. */
function clampGenericDetail(details: unknown): Record<string, unknown> | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const out = clampDetailValue(details, 0) as Record<string, unknown>;
  return Object.keys(out).length > 0 ? out : undefined;
}

// Bookkeeping fields a catalog entry or clampDetailValue itself may already
// have set to record a TRUE original count (precondition_failed's
// totalFailed, low_confidence's totalMissing, clampDetailValue's own
// totalKeys, and the generic degrade path's own totalIssues -- see
// deriveGenericDetailSource). A second, harder clamp pass over an
// already-clamped object must not re-derive these from the intermediate
// object's own (already shrunk) entry count -- that would silently replace
// an accurate original count with a smaller, misleading one. See
// reclampDetailHarder below.
const DETAIL_TOTAL_MARKER_KEYS = ["totalFailed", "totalMissing", "totalKeys", "totalIssues"] as const;

/** Re-clamps a detail object with the HARD_* limits, WITHOUT letting the
 *  pass corrupt any totalFailed/totalMissing/totalKeys marker already
 *  present (see DETAIL_TOTAL_MARKER_KEYS): those numbers are pulled out
 *  first, the remaining data-bearing keys are clamped harder on their own,
 *  and the original markers are restored afterward, overwriting whatever
 *  (smaller, intermediate-count) marker clampDetailValue's own object
 *  branch may have added while re-clamping the rest. */
function reclampDetailHarder(detail: Record<string, unknown>): Record<string, unknown> {
  const preservedMarkers: Record<string, unknown> = {};
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) {
    if ((DETAIL_TOTAL_MARKER_KEYS as readonly string[]).includes(k) && typeof v === "number") {
      preservedMarkers[k] = v;
    } else {
      rest[k] = v;
    }
  }
  const reclampedRest = clampDetailValue(rest, 0, {
    arrayClamp: HARD_DETAIL_CLAMP,
    keyClamp: HARD_DETAIL_KEY_CLAMP,
    entryChars: HARD_DETAIL_ENTRY_CHAR_BUDGET,
  }) as Record<string, unknown>;
  return { ...reclampedRest, ...preservedMarkers };
}

/** True wire-format fit check: builds the candidate error with `message`
 *  swapped in and measures the actual serialized (escaped) length, rather
 *  than trusting `candidateMessage`'s own JS length as a proxy for its
 *  wire cost. JSON.stringify's own escaping rules are the single source of
 *  truth for that cost; re-deriving them analytically here would just be a
 *  second, driftable copy of the same logic. */
function fitsWithMessage(err: TeachingError, candidateMessage: string): boolean {
  return (
    serializeTeachingError({ ...err, error: { ...err.error, message: candidateMessage } }).length <=
    ERROR_BUDGET_CHARS
  );
}

/** Last-resort step in enforceErrorBudget: shortens `message` itself when
 *  the serialized total still exceeds ERROR_BUDGET_CHARS even after
 *  `detail` has already been minimized as far as it can go. `message` can
 *  carry raw, untrusted backend text (see `backendMessage`); a per-field
 *  codepoint clamp (MESSAGE_CHAR_BUDGET, applied earlier in
 *  buildTeachingError) bounds its JS string length but not its escaped
 *  WIRE size, since JSON.stringify can expand a single character (a
 *  control character outside \n\t\r\b\f) into a 6-char \uXXXX escape -- see
 *  the file header's "Response budget invariant" section. This is the one
 *  place `message` is ever shortened past MESSAGE_CHAR_BUDGET; `code`,
 *  `recipe`, and `allowedNext` are still never touched here.
 *
 *  Binary search over codepoint-prefix length, reusing `clamp` (already
 *  codepoint-safe) for each candidate rather than slicing directly, so
 *  this can never reintroduce the surrogate-splitting bug `clamp`'s own
 *  codepoint-safety fix exists to close. `best` starts at `""` and is only
 *  ever raised by a candidate that actually fits, so if even an empty
 *  message does not fit (the surrounding code/recipe/allowedNext/detail
 *  envelope alone already exceeds the budget -- not achievable by any
 *  catalog entry today, see the file header and the envelope-floor test in
 *  tests/errors.test.ts) `best` stays `""`: this function alone does NOT
 *  guarantee the result fits (see enforceErrorBudget's own handling of
 *  that case, immediately after its call to this function). */
function trimMessageForBudget(err: TeachingError): TeachingError {
  const codepointCount = Array.from(err.error.message).length;
  let lo = 0;
  let hi = codepointCount;
  let best = "";
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = clamp(err.error.message, mid);
    if (fitsWithMessage(err, candidate)) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { ...err, error: { ...err.error, message: best } };
}

/** Enforces the response budget invariant documented in the file header for
 *  errors built through buildTeachingError (not the dedicated
 *  pull_requests_create github_error passthrough).
 *  buildTeachingError's own per-field clamps (MESSAGE_CHAR_BUDGET,
 *  RECIPE_CHAR_BUDGET) and each catalog entry's own array/key clamps
 *  bound individual FIELDS' codepoint counts, never their escaped wire
 *  cost nor their sum: several near-max fields at once, or a single
 *  escape-heavy `message`, can still exceed ERROR_BUDGET_CHARS in total.
 *  This is the one place that actually guarantees the total for that
 *  teaching-error catalog. `code`,
 *  `recipe`, and `allowedNext` are never touched here EXCEPT in the
 *  unreachable-today overflow case described on ERROR_BUDGET_OVERFLOW_CODE
 *  (the contract otherwise mandates them whole, regardless of size, and
 *  none of the three carries raw untrusted text at any of today's catalog
 *  call sites -- see the file header). `detail` is degraded first, and
 *  NEVER silently: first a harder recursive re-clamp (same
 *  clampDetailValue walk, tighter HARD_* limits), and, only if that still
 *  is not enough AND this entry actually had a `detail` to begin with, a
 *  small visible summary object replaces it entirely, so a caller always
 *  sees that something was omitted rather than getting a truncated,
 *  possibly-misleading fragment (an entry with no `detail` at all never
 *  has one fabricated here -- see the `if (priorDetail)` guard below).
 *  Only if the total STILL exceeds budget after `detail` is fully
 *  minimized (or was never present) does `message` itself get shortened,
 *  via trimMessageForBudget above -- the one scenario the per-field clamps
 *  alone cannot catch, since an escape-heavy `message` can blow the wire
 *  budget even with an empty `detail`.
 *
 *  Exported so tests/errors.test.ts can exercise the
 *  ERROR_BUDGET_OVERFLOW_CODE fallback directly with a synthetic,
 *  hand-built TeachingError whose code/recipe alone already exceed
 *  ERROR_BUDGET_CHARS -- not a runtime consumer outside this module (same
 *  idiom as KNOWN_RULE_CORRECTIVES/ALREADY_CLAIMED_CASES above), and the
 *  only way to reach that fallback deterministically in a test, since no
 *  real catalog entry's own code/recipe/allowedNext gets anywhere close
 *  to ERROR_BUDGET_CHARS today (see the envelope-floor tests). */
export function enforceErrorBudget(err: TeachingError): TeachingError {
  if (serializeTeachingError(err).length <= ERROR_BUDGET_CHARS) return err;

  if (err.error.detail) {
    const reclamped: TeachingError = {
      ...err,
      error: {
        ...err.error,
        detail: reclampDetailHarder(err.error.detail),
      },
    };
    if (serializeTeachingError(reclamped).length <= ERROR_BUDGET_CHARS) return reclamped;
  }

  // Still over budget even after the harder reclamp: replace `detail` with
  // a small, fixed-size summary instead of silently dropping or truncating
  // it, but only when this entry actually HAD a `detail` to summarize --
  // fabricating a `detail: {omitted: true, ...}` out of nothing (when
  // `err.error.detail` was never set) would itself be a misleading claim.
  // `totalFailed` / `totalKeys` are carried over when cheaply available
  // (already computed by the catalog entry or by clampDetailValue's own
  // key-count marker) since a caller who cannot see the detail at least
  // learns how much of it there was.
  let withMinimizedDetail = err;
  const priorDetail = err.error.detail;
  if (priorDetail) {
    const totalFailed = typeof priorDetail.totalFailed === "number" ? priorDetail.totalFailed : undefined;
    const totalMissing = typeof priorDetail.totalMissing === "number" ? priorDetail.totalMissing : undefined;
    const totalIssues = typeof priorDetail.totalIssues === "number" ? priorDetail.totalIssues : undefined;
    const totalKeys =
      typeof priorDetail.totalKeys === "number" ? priorDetail.totalKeys : Object.keys(priorDetail).length;
    withMinimizedDetail = {
      ...err,
      error: {
        ...err.error,
        detail: {
          omitted: true,
          reason: "detail exceeded the error budget",
          ...(totalFailed !== undefined ? { totalFailed } : {}),
          ...(totalMissing !== undefined ? { totalMissing } : {}),
          ...(totalIssues !== undefined ? { totalIssues } : {}),
          ...(totalKeys !== undefined ? { totalKeys } : {}),
        },
      },
    };
  }
  if (serializeTeachingError(withMinimizedDetail).length <= ERROR_BUDGET_CHARS) return withMinimizedDetail;

  // `detail` is now as small as this module ever makes it (summarized, or
  // never present) and the total STILL exceeds budget: the escape-expanded
  // wire cost of `message` itself is what is blowing the ceiling. Shorten
  // it, escape-aware, as the true last resort.
  const trimmed = trimMessageForBudget(withMinimizedDetail);
  if (serializeTeachingError(trimmed).length <= ERROR_BUDGET_CHARS) return trimmed;

  // Still over budget with `message` trimmed all the way down to `""`: the
  // envelope-floor assumption documented in the file header and on
  // CODE_CHAR_BUDGET has failed -- code/recipe/allowedNext (plus the now
  // fully-minimized-or-absent `detail`) exceed ERROR_BUDGET_CHARS on their
  // own, with no `message` left to shrink. Not achievable by any catalog
  // entry today (see the envelope-floor test in tests/errors.test.ts). See
  // ERROR_BUDGET_OVERFLOW_CODE's own comment for why this is surfaced as a
  // `code` marker rather than thrown.
  return {
    ...trimmed,
    error: {
      ...trimmed.error,
      code: ERROR_BUDGET_OVERFLOW_CODE,
    },
  };
}

// Observed live during rc-v1-C008 (2026-08-12): POST /tasks with an invalid
// templateData shape (acceptanceCriteria sent as an array, the schema wants
// a string) 400s with a raw zod SafeParseError spread verbatim into the
// body -- `@hono/zod-validator`'s default (no custom hook) failure path is
// `c.json(result, 400)` for `result = { success: false, error: ZodError }` --
// so the wire body is `{ success: false, error: { issues: [...], name:
// "ZodError" } }`, no top-level `details` field at all. Before this, the
// generic degrade path only ever looked at `body.details` for `detail` and
// only ever looked at `body.error` for a STRING code passthrough (see
// genericDegrade below); an OBJECT `body.error` matched neither, so this
// case degraded to `http_400` with NO detail whatsoever -- the caller had
// to go read backend source to find the actual schema mismatch.
// deriveGenericDetailSource picks what feeds clampGenericDetail: the
// backend's own top-level `details` (existing behavior, e.g. any future
// code's hand-rolled `details`, or the formErrors/fieldErrors zod-flatten
// shape covered by the tests above) is preferred when present and usable;
// otherwise, when `body.error` is itself an object (not a string code) and
// carries an `issues` array, a compact summary is built from it -- each
// surviving issue's own path/code/message, the three fields that actually
// explain WHAT was wrong and WHERE, same convention as the catalog
// entries' own structured detail shapes above (precondition_failed's
// failed[], low_confidence's missing[]).
//
// M2 fix-round finding (rc-v1-zod-degrade-details review): this summary
// used to feed ALL issues through the module's general DETAIL_CLAMP (5
// entries) / DETAIL_ENTRY_CHAR_BUDGET (60 chars), applied only later by
// clampGenericDetail. Measured: a realistic 5-issue zod-400 payload
// (templateData.acceptanceCriteria sent as an array, one issue per array
// index, "Expected string, received array") already sat at 1151/1200
// chars (96% of ERROR_BUDGET_CHARS) under that path; a longer but still
// perfectly ordinary message pushed the SAME 5-issue payload over budget
// and into enforceErrorBudget's emergency hard reclamp (2 entries, 20
// usable chars each) -- MORE issues produced STRICTLY LESS information.
// GENERIC_ISSUES_CLAMP / GENERIC_ISSUE_ENTRY_CHAR_BUDGET below give this
// summary its own tighter budget applied HERE, at derive time, before the
// general pass ever runs, so the common case never needs the general
// clamp or the emergency reclamp at all (measured post-fix: comfortably
// under half of ERROR_BUDGET_CHARS for the same 5-issue fixture -- see
// tests/errors.test.ts).
//
// L3 fix-round finding: a mapped issue with no recognizable path/code/
// message (a null/number/string/array entry, or an object missing all
// three) is dropped BEFORE the GENERIC_ISSUES_CLAMP cut, not after --
// slicing by raw position first (this module's usual idiom, e.g.
// preconditionFailedError's rawFailed.slice(0, DETAIL_CLAMP).map(...)
// above) would let leading junk push a real issue out of the window
// entirely (measured: 5 null entries then 1 real one used to clamp down
// to 5 EMPTY {} objects, silently losing the only informative issue).
// `failed[]`/`missing[]` are backend-contract-bounded arrays where every
// entry is already usable by construction, so slicing first is safe
// there; `issues` is explicitly untrusted (this whole branch exists
// because it can be a raw SafeParseError), so usability has to be checked
// first. The one-time O(issues.length) map+filter this costs is the same
// order of work the pre-fix version of this function already did
// unconditionally (it mapped the WHOLE array with no clamp at all), so
// this is not a new cost, just a reordering of an existing one. If
// nothing in `issues` survives the filter (including the plain `issues:
// []` case), this falls through to the same object-passthrough branch
// used when `issues` is not a recognizable array at all, rather than
// emitting a misleading {issues: [], totalIssues: N}.
//
// `path` (zod's own array-of-string|number) is joined into a single
// dot-separated string rather than kept as a nested array: clampDetailValue
// caps recursion at GENERIC_DETAIL_MAX_DEPTH (3), and this summary's own
// container nesting (the top-level object -> issues[] -> issue object)
// already spends 2 of those 3 levels before `path` is even reached, so a
// nested array here would push every path SEGMENT one level past the
// depth guard and silently replace each with the truncation marker
// instead of clamping it -- verified against clampDetailValue directly
// before landing this. A joined string is exactly one more clamped level,
// well within budget, and reads just as well ("acceptanceCriteria" or
// "tags.2.name" for a nested/array path). L4 fix-round finding: a path
// segment that is itself not a string or number (malformed/hostile input)
// used to be silently filtered OUT of the joined path -- a real 6-segment
// path could read as a plausible 2-segment one ("ok.3"), directly
// contradicting this module's never-silent doctrine. Each unusable
// segment is now rendered as a visible '?' placeholder instead, so the
// segment COUNT stays honest even when a segment's own value cannot be
// shown.
//
// `code` itself still stays `http_<status>` in this case (an object is not
// a code -- see genericDegrade's own check below, unchanged). When
// `body.error` is an object but carries no recognizable `issues` array (or
// `issues` carried nothing usable, per L3 above), the object itself is
// passed through instead of staying completely silent -- a judgment call:
// any structured object the backend sends as `error` is more useful
// surfaced (clamped, by the same machinery) than dropped outright, even
// when this module cannot name its shape specifically. L6 fix-round
// finding: that passthrough used to forward the object VERBATIM, including
// a `stack` key when present -- measured live, a raw backend/framework
// error object can carry a full server-side stack trace (internal file
// paths, and, for a Prisma error, query metadata), which this module must
// never leak to a caller. `stack` is dropped before passthrough,
// unconditionally, whether or not this particular object actually has one.
const GENERIC_ISSUES_CLAMP = 3;
const GENERIC_ISSUE_ENTRY_CHAR_BUDGET = 40;

/** Summarizes a single zod issue (untrusted -- may not even be an object)
 *  into {path?, code?, message?}, each clamped to
 *  GENERIC_ISSUE_ENTRY_CHAR_BUDGET. Never throws regardless of input shape:
 *  a non-object issue, or one missing every recognizable field, degrades to
 *  an EMPTY object, which deriveGenericDetailSource's caller filters out
 *  (see the L3 fix-round finding in the comment above). See the same
 *  comment's L4 entry for why an unusable `path` segment becomes a visible
 *  '?' rather than being filtered out of the path. */
function summarizeZodIssue(issue: unknown): Record<string, unknown> {
  const i = issue && typeof issue === "object" ? (issue as Record<string, unknown>) : {};
  const entry: Record<string, unknown> = {};
  if (Array.isArray(i.path) && i.path.length > 0) {
    const rendered = i.path
      .map((seg) => (typeof seg === "string" || typeof seg === "number" ? seg : "?"))
      .join(".");
    entry.path = clamp(rendered, GENERIC_ISSUE_ENTRY_CHAR_BUDGET);
  }
  if (typeof i.code === "string") entry.code = clamp(i.code, GENERIC_ISSUE_ENTRY_CHAR_BUDGET);
  if (typeof i.message === "string") entry.message = clamp(i.message, GENERIC_ISSUE_ENTRY_CHAR_BUDGET);
  // A zod enum mismatch carries the allowed values in `options` (zod 3 issue
  // code `invalid_enum_value`) or in `values` (zod 4 merged enum/literal
  // mismatches into issue code `invalid_value`). The clamped message above
  // cuts them off ("Expected 'bugfix'..."), so surface them as one joined
  // string (one clamped level, within the detail depth guard). Both wire
  // forms are accepted with the same output so one mcp-server build works
  // against a zod-3 backend (@hono/zod-validator 0.4.x) and a zod-4 backend
  // (0.9.x) alike; the first matching form wins if a body ever carried both.
  const enumOptions =
    i.code === "invalid_enum_value" && Array.isArray(i.options)
      ? i.options
      : i.code === "invalid_value" && Array.isArray(i.values)
        ? i.values
        : undefined;
  if (enumOptions !== undefined) {
    // A numeric option (nativeEnum with numbers) renders as its decimal
    // string; any other non-string option renders as a visible '?' so the
    // list is never silently partial.
    const allowed = enumOptions
      .map((o) => (typeof o === "string" ? o : typeof o === "number" ? String(o) : "?"))
      .join("|");
    if (allowed.length > 0) entry.allowed = clamp(allowed, DETAIL_ENTRY_CHAR_BUDGET);
  }
  return entry;
}

function deriveGenericDetailSource(details: unknown, bodyError: unknown): unknown {
  if (details && typeof details === "object" && !Array.isArray(details)) return details;
  if (bodyError && typeof bodyError === "object" && !Array.isArray(bodyError)) {
    const body = bodyError as Record<string, unknown>;
    const issues = body.issues;
    if (Array.isArray(issues)) {
      const usable = issues
        .map(summarizeZodIssue)
        .filter((entry) => Object.keys(entry).length > 0)
        .slice(0, GENERIC_ISSUES_CLAMP);
      if (usable.length > 0) {
        // totalIssues is always the TRUE original count, never the
        // filtered/sliced length.
        return { issues: usable, totalIssues: issues.length };
      }
      // Nothing usable survived (see L3 above) -- fall through to the
      // object-passthrough branch below.
    }
    const { stack: _stack, ...rest } = body; // L6: never leak a backend stack trace.
    return rest;
  }
  return details;
}

// The backend's own body.error string is the most specific code available
// and consumers key on it (the mcp-bridge governance suite asserts a 409
// claim_blocked stays visible end to end), so the degrade passes it
// through when present; the status-derived http_<status> form is only the
// fallback for bodies that carry no code at all (including an OBJECT
// body.error -- an object is not a code, see deriveGenericDetailSource
// above for how it is used instead). Clamped like every other
// caller-visible string so a pathological body cannot blow the budget.
function genericDegrade(
  status: number,
  message: string,
  details: unknown,
  bodyError?: unknown,
): TeachingError {
  const code =
    typeof bodyError === "string" && bodyError.length > 0
      ? clamp(bodyError, CODE_CHAR_BUDGET)
      : `http_${status}`;
  return buildTeachingError({
    code,
    message,
    recipe: "call workflow_primer for the full lifecycle reference and today's known traps",
    allowedNext: ["workflow_primer"],
    detail: clampGenericDetail(deriveGenericDetailSource(details, bodyError)),
  });
}

/**
 * Maps a backend AgentTasksApiError's (status, body) to the teaching-error
 * shape. `verbContext`, when supplied, is the calling tool's own registered
 * name; it changes the output only in precondition_failed, cross_repo_pr_
 * rejected, github_error and the grounding forbidden table (see the header).
 */
export function mapBackendError(status: number, rawBody: unknown, verbContext?: string): TeachingError {
  const body = asBackendBody(rawBody);
  const code = typeof body.error === "string" ? body.error : undefined;
  const message = backendMessage(body, status);

  if (status === 403 && code === "forbidden" && NOT_CLAIMED_PATTERN.test(message)) {
    return notClaimedError(message);
  }
  if (status === 403 && code === "forbidden" && FORCE_ADMIN_ONLY_PATTERN.test(message)) {
    return forceAdminOnlyError(message);
  }
  if (status === 403 && code === "forbidden") {
    // not_claimed and force_admin_only above are the earlier, more specific
    // pattern matches of this same status/code pair; this entry adds the
    // grounding write precondition teachings (see groundingForbiddenError).
    const groundingForbidden = groundingForbiddenError(body, message, verbContext);
    if (groundingForbidden) return groundingForbidden;
  }
  if (status === 409 && code === "already_claimed") {
    return alreadyClaimedError(body, message);
  }
  if (status === 422 && code === "precondition_failed") {
    return preconditionFailedError(body, verbContext);
  }
  if (status === 409 && code === "precondition_failed" && verbContext === "task_advance") {
    return groundedAdvancePreconditionError(body);
  }
  if (status === 422 && code === "low_confidence") {
    return lowConfidenceError(body, message);
  }
  if (status === 400 && code === "cross_repo_pr_rejected") {
    return crossRepoRejectedError(message, verbContext);
  }
  if (status === 400 && code === "no_effective_repo") {
    return noEffectiveRepoError(message);
  }
  if (status === 403 && code === "pr_author_mismatch") {
    return prAuthorMismatchError(message);
  }
  if (status === 409 && code === "conflict" && RESPEC_CONFLICT_PATTERN.test(message)) {
    return respecConflictError(message);
  }
  if (status === 409 && code === "conflict" && CREATOR_ABANDON_CONFLICT_PATTERN.test(message)) {
    return creatorAbandonConflictError(message);
  }
  if (status === 400 && code === "backlog_routing_enforced") {
    return backlogRoutingEnforcedError(message);
  }
  if (status === 403 && code === "backlog_not_promoted") {
    return backlogNotPromotedError(message);
  }
  if (status === 409 && code === "merge_in_progress") {
    return mergeInProgressError(message);
  }
  if (status === 409 && code === "advance_use_finish") {
    return advanceUseFinishError(body, message);
  }
  if (status === 409 && code === "advance_ambiguous") {
    return advanceAmbiguousError(body, message);
  }
  if (status === 409 && code === "advance_target_invalid") {
    return advanceTargetInvalidError(body, message);
  }
  if (status === 409 && code === "grounding_advance_unsupported") {
    return groundingAdvanceUnsupportedError(message);
  }
  if (verbContext === "pull_requests_create" && code === "github_error") {
    return githubCreateError(status, body, message);
  }

  return genericDegrade(status, message, body.details, body.error);
}
