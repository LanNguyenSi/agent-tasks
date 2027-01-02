import { describe, it, expect } from "vitest";
import {
  mapBackendError,
  serializeTeachingError,
  looksLikeStructuredWrapper,
  resultMustBePlainStringError,
  projectAddressingConflictError,
  unknownProjectSlugError,
  KNOWN_RULE_CORRECTIVES,
  ALREADY_CLAIMED_CASES,
  enforceErrorBudget,
  type TeachingError,
} from "../src/errors.js";
import { serializeResult } from "../src/server.js";
import { buildTools } from "../src/tools.js";
import { AgentTasksClient } from "../src/client.js";
// Same cross-workspace test-only import idiom as
// tests/default-workflow.test.ts: the real source of truth for the
// TransitionRule set and its diagnostic prose is the backend, not a
// hand-typed copy in this package. Never reaches `npm run build`'s tsc
// output (mcp-server's tsconfig.json excludes `tests/`).
import { RULE_MESSAGES } from "../../backend/src/services/transition-rules.js";

// docs/response-contract-v1.md's "Error shape (block tier)" section: sized
// to teach, not a payload cap, but the task_start Named exception's own
// budget (1200 emitted chars) is reused here as the ceiling for a worst-case
// error fixture, same convention receipt.test.ts uses (character-count
// proxy for token count, measured through serializeResult exactly as the
// wire format).
const ERROR_BUDGET_CHARS = 1200;

function registeredVerbNames(): Set<string> {
  const client = new AgentTasksClient({ baseUrl: "https://example.test", token: "tok" });
  return new Set(buildTools(client).map((t) => t.name));
}

// rc-v1-C007: tasks_transition, tasks_update, and tasks_claim (the three
// verbContext values the it.each loop below drives) are legacy-only now,
// pruned from the DEFAULT buildTools() result (tools.ts's
// LEGACY_VERB_NAMES). mapBackendError's precondition_failed branch still
// legitimately names them in allowedNext/recipe when threaded through as
// verbContext, since that only happens when the corresponding legacy verb's
// own handler actually raised the error (only reachable with
// AGENT_TASKS_MCP_LEGACY=1). The consistency assert for those three cases
// therefore runs against the LEGACY-mode registered set, not the
// module-level default-mode `registered` set every other
// assertAllowedNextRegistered call in this file uses.
function legacyRegisteredVerbNames(): Set<string> {
  const client = new AgentTasksClient({ baseUrl: "https://example.test", token: "tok" });
  return new Set(buildTools(client, { legacy: true }).map((t) => t.name));
}

// Acceptance criterion: "allowedNext contains only actually-registered verb
// names (consistency assert against buildTools-derived list)".
function assertAllowedNextRegistered(err: TeachingError, registered: Set<string>): void {
  for (const verb of err.error.allowedNext) {
    expect(registered.has(verb), `allowedNext verb "${verb}" is not a registered tool`).toBe(true);
  }
}

// Typed view of the generic-degrade issue summary: TeachingError's `detail`
// is deliberately a plain Record<string, unknown>, so this is where tests
// narrow `detail.issues` once instead of double-casting per test.
function mappedIssues(err: TeachingError): Array<Record<string, unknown>> {
  const issues = err.error.detail?.issues;
  return Array.isArray(issues) ? issues : [];
}

// rc-v1-C005 round 2 review, finding #3 (drift guard): KNOWN_RULE_CORRECTIVES
// hand-authors a short corrective for each of the four real TransitionRule
// values. Nothing previously checked that its key set actually stayed in
// sync with the real backend's own rule set (RULE_MESSAGES, backend/src/
// services/transition-rules.ts) -- a future rule addition there could go
// unnoticed here indefinitely, silently falling back to the truncating
// clamp for the new rule instead of getting its own corrective. This
// compares the KEY SETS directly against the imported (not hand-copied)
// backend export.
describe("KNOWN_RULE_CORRECTIVES stays in sync with the backend's real TransitionRule set", () => {
  it("has exactly the same keys as RULE_MESSAGES (backend/src/services/transition-rules.ts)", () => {
    expect(Object.keys(KNOWN_RULE_CORRECTIVES).sort()).toEqual(Object.keys(RULE_MESSAGES).sort());
  });
});

describe("mapBackendError catalog", () => {
  const registered = registeredVerbNames();

  // ── 1. not_claimed ─────────────────────────────────────────────────────
  it("not_claimed: task_finish's own 403 wording maps to code/recipe/allowedNext", () => {
    const err = mapBackendError(403, {
      error: "forbidden",
      message:
        "You do not hold a claim on this task. Call task_start to claim it before task_finish, even if you just finished an unrelated task in the same session. If it is in a work state with no claim, a human has to move it back to the initial state first.",
    });
    expect(err.error.code).toBe("not_claimed");
    expect(err.error.recipe).toBe("call task_start to claim this task first");
    expect(err.error.allowedNext).toEqual(["task_start"]);
    assertAllowedNextRegistered(err, registered);
  });

  it("not_claimed: matches task_submit_pr's own 'work claim' wording", () => {
    const err = mapBackendError(403, {
      error: "forbidden",
      message: "You do not hold a work claim on this task. Call task_start to claim it before task_submit_pr.",
    });
    expect(err.error.code).toBe("not_claimed");
  });

  it("not_claimed: matches task_abandon's own wording", () => {
    const err = mapBackendError(403, {
      error: "forbidden",
      message:
        "You do not hold a claim on this task. There is nothing to abandon; call task_start first if you intended to pick this task up.",
    });
    expect(err.error.code).toBe("not_claimed");
  });

  // ── 2. already_claimed ──────────────────────────────────────────────────
  it("already_claimed: the 409 claim wall maps to a finish/abandon/merge/tasks_get recipe", () => {
    const err = mapBackendError(409, {
      error: "already_claimed",
      message: "You already hold an active claim. Call task_finish or task_abandon on it before picking up new work.",
      // Mirrors the real backend 409 body shape (backend/src/routes/
      // tasks.ts:1469-1480 / :1688-1699); consumed by alreadyClaimedError's
      // extractActiveClaim now (M3 follow-up, task 008ac513), though role
      // alone still cannot disambiguate the two author-side cases -- see
      // errors.ts's comment.
      activeClaim: { taskId: "t1", title: "x", role: "author" },
    });
    expect(err.error.code).toBe("already_claimed");
    // M4: allowedNext is the union over all three ALREADY_CLAIMED_CASES,
    // including task_merge (the workClaimInReview case's own corrective),
    // plus tasks_get (M3 follow-up: the check-its-status corrective).
    expect(err.error.allowedNext).toEqual(["task_finish", "task_abandon", "task_merge", "tasks_get"]);
    assertAllowedNextRegistered(err, registered);
  });

  // M3 follow-up (task 008ac513): mapBackendError's already_claimed branch
  // used to drop the backend's own `activeClaim` entirely -- the caller had
  // no data to self-select the right case programmatically, only the
  // recipe's prose. Ground-truth toEqual (not just a subset match) so a
  // future edit that silently drops a field, or reintroduces echoing an
  // unclamped/malformed value, fails loudly.
  it("already_claimed: passes the backend's activeClaim through as detail.activeClaim (taskId/title/role), clamped", () => {
    const err = mapBackendError(409, {
      error: "already_claimed",
      message: "You already hold an active claim.",
      activeClaim: { taskId: "11111111-1111-1111-1111-111111111111", title: "Fix the thing", role: "author" },
    });
    expect(err.error.detail).toEqual({
      activeClaim: { taskId: "11111111-1111-1111-1111-111111111111", title: "Fix the thing", role: "author" },
    });
  });

  // Fix-round (task 008ac513, review finding M1): the pre-fix version of
  // this test only put a long value on `title`, so `taskId` and `role`
  // stayed short throughout -- deleting their clamp calls in
  // extractActiveClaim left this test (and the full 393-test suite) green.
  // A 100-char-per-field fixture with an exact toEqual pins all three
  // fields' clamp behavior at once: each field is DETAIL_ENTRY_CHAR_BUDGET
  // (60) chars, ending in the truncation marker.
  it("already_claimed: every activeClaim field over DETAIL_ENTRY_CHAR_BUDGET (60 chars) is clamped with a trailing truncation marker, not dropped or forwarded unclamped", () => {
    const err = mapBackendError(409, {
      error: "already_claimed",
      message: "You already hold an active claim.",
      activeClaim: { taskId: "t".repeat(100), title: "T".repeat(100), role: "r".repeat(100) },
    });
    expect(err.error.detail).toEqual({
      activeClaim: {
        taskId: "t".repeat(57) + "...",
        title: "T".repeat(57) + "...",
        role: "r".repeat(57) + "...",
      },
    });
  });

  it("already_claimed: a missing or malformed activeClaim (no usable field) omits detail entirely, same behavior as before the M3 follow-up", () => {
    const missing = mapBackendError(409, {
      error: "already_claimed",
      message: "You already hold an active claim.",
    });
    expect(missing.error.detail).toBeUndefined();

    const malformed = mapBackendError(409, {
      error: "already_claimed",
      message: "You already hold an active claim.",
      activeClaim: "not an object",
    });
    expect(malformed.error.detail).toBeUndefined();

    const empty = mapBackendError(409, {
      error: "already_claimed",
      message: "You already hold an active claim.",
      activeClaim: { taskId: 42, title: null, role: undefined },
    });
    expect(empty.error.detail).toBeUndefined();

    // Fix-round (task 008ac513, review finding L1): extractActiveClaim used
    // to accept empty strings as usable, producing
    // {taskId:"",title:"",role:""} even though the comment promised
    // degradation to undefined for "no usable field at all". All three
    // fields present but empty must degrade the same as absent/malformed.
    const allEmptyStrings = mapBackendError(409, {
      error: "already_claimed",
      message: "You already hold an active claim.",
      activeClaim: { taskId: "", title: "", role: "" },
    });
    expect(allEmptyStrings.error.detail).toBeUndefined();
  });

  // rc-v1-C008 Cold-Start-Eval (2026-08-12), generalized + fixed on the
  // rc-v1-already-claimed-review-recipe review round (H1/H2/M6): the recipe
  // used to name task_finish and task_abandon as two equally valid options
  // unconditionally, then (H1's since-fixed intermediate state) scoped the
  // review-retained warning to "request_changes rework loop" specifically,
  // which wrongly read as a scope test for a task that landed in review some
  // other way. M6: assertions now compare against errors.ts's own exported
  // ALREADY_CLAIMED_CASES constants directly, not a fragile
  // indexOf("review")-based slice of the assembled string, which breaks on
  // any semantically-safe reword that moves the words around.
  it("already_claimed: the recipe is assembled from all three ALREADY_CLAIMED_CASES (in-progress, work-claim-in-review, review-claim), in order", () => {
    const err = mapBackendError(409, {
      error: "already_claimed",
      message: "You already hold an active claim. Call task_finish or task_abandon on it before starting another. A caller without write access to its project hands it back with POST /api/tasks/:id/release (work claim) or /review/release (review claim).",
      // Mirrors the real backend 409 body shape (backend/src/routes/
      // tasks.ts:1469-1480 / :1688-1699); not itself consumed by
      // alreadyClaimedError's mapping (role alone cannot disambiguate the
      // author-side cases -- see errors.ts's comment).
      activeClaim: { taskId: "t1", title: "x", role: "author" },
    });
    expect(err.error.recipe).toBe(
      [ALREADY_CLAIMED_CASES.inProgress, ALREADY_CLAIMED_CASES.workClaimInReview, ALREADY_CLAIMED_CASES.reviewClaim].join(
        " ",
      ),
    );
  });

  // H1/M6: the workClaimInReview case must not bare-recommend task_abandon
  // (it says abandon is rejected, and offers a concrete alternative action
  // instead -- see the AUSSERDEM (b) test further below for the
  // action-clause mutation probe), and must say nothing scoped to
  // request_changes specifically -- the retention applies to EVERY finish
  // that lands the task on review, not just the rework loop.
  it("already_claimed: the workClaimInReview case never recommends a bare task_abandon and is not scoped to request_changes specifically", () => {
    expect(ALREADY_CLAIMED_CASES.workClaimInReview).not.toContain("task_abandon");
    expect(ALREADY_CLAIMED_CASES.workClaimInReview.toLowerCase()).not.toContain("request_changes");
  });

  // H2 + AUSSERDEM (a): a role=reviewer caller hitting this same 409 (a
  // review-claim wall, backend/src/routes/tasks.ts ~1462-1465 /
  // ~1681-1684) must not be told to avoid task_abandon -- for a review
  // claim it is the correct, immediate, clean exit (the abandon route's
  // in-review guard, ~3540-3541, is scoped to a work claim only and never
  // fires for a review claim). The reviewClaim case explicitly permits it.
  it("already_claimed: for a role=reviewer claim wall, the reviewClaim case does not forbid task_abandon (it is the correct exit for a review claim)", () => {
    const err = mapBackendError(409, {
      error: "already_claimed",
      message: "You already hold an active claim. Call task_finish or task_abandon on it before picking up new work.",
      // Mirrors the real backend 409 body shape for a review-claim wall
      // (role: "reviewer" is derived from reviewClaimedByAgentId matching);
      // not itself consumed by alreadyClaimedError's mapping -- the same
      // recipe (all three cases) is returned regardless of role, so the
      // caller self-selects the reviewClaim case.
      activeClaim: { taskId: "t2", title: "y", role: "reviewer" },
    });
    expect(err.error.recipe).toContain(ALREADY_CLAIMED_CASES.reviewClaim);
    expect(ALREADY_CLAIMED_CASES.reviewClaim).toMatch(/task_abandon/);
    expect(ALREADY_CLAIMED_CASES.reviewClaim.toLowerCase()).not.toMatch(/do not abandon|abandon is rejected/);
    expect(err.error.allowedNext).toContain("task_abandon");
  });

  // AUSSERDEM (b): the workClaimInReview case must name a concrete
  // corrective action (wait / merge / approve), not just describe the
  // problem -- deleting the action clause must turn this test red (mutation
  // probe target for the fix-round evidence).
  it("already_claimed: the workClaimInReview case names a concrete corrective action (wait, or merge + approve)", () => {
    expect(ALREADY_CLAIMED_CASES.workClaimInReview).toMatch(/wait for the reviewer/i);
    expect(ALREADY_CLAIMED_CASES.workClaimInReview).toMatch(/task_merge/);
    expect(ALREADY_CLAIMED_CASES.workClaimInReview).toMatch(/outcome=approve/);
  });

  // M5: the recipe's own clamp guard. RECIPE_CHAR_BUDGET is 240 (mirrored
  // here, same hand-mirrored-constant convention as GENERIC_ISSUES_CLAMP
  // below), and the assembled recipe measures 231 chars -- only 9 chars of
  // headroom. This protects against a silent future truncation: if a later
  // edit widens any ALREADY_CLAIMED_CASES sentence past the budget,
  // buildTeachingError's clamp() would truncate mid-sentence and append
  // "...", silently dropping the tail of whichever case sits last (today,
  // the reviewClaim case) instead of failing loudly.
  it("already_claimed: the recipe is not clamped (does not end with the truncation marker) and stays under RECIPE_CHAR_BUDGET (240) with headroom to spare", () => {
    const RECIPE_CHAR_BUDGET = 240;
    const err = mapBackendError(409, {
      error: "already_claimed",
      message: "You already hold an active claim.",
    });
    expect(err.error.recipe.endsWith("...")).toBe(false);
    expect(err.error.recipe.length).toBeLessThan(RECIPE_CHAR_BUDGET);
    // Pins the intended final clause (the reviewClaim case) is present
    // whole, not truncated away.
    expect(err.error.recipe.endsWith(ALREADY_CLAIMED_CASES.reviewClaim)).toBe(true);
  });

  // The widened recipe text is longer than the pre-fix one-liner; pin that
  // the whole response still stays within ERROR_BUDGET_CHARS even paired
  // with a worst-case (max-clamped) backend message AND a worst-case
  // (max-clamped) activeClaim, not just the short fixture above. M3
  // follow-up (task 008ac513): activeClaim now feeds detail.activeClaim (see
  // errors.ts's extractActiveClaim), so its own worst case (every field at
  // or past DETAIL_ENTRY_CHAR_BUDGET) has to be part of this worst-case
  // fixture too, not just the message.
  it("already_claimed: stays within the error budget even with a max-length backend message and a max-length activeClaim", () => {
    const err = mapBackendError(409, {
      error: "already_claimed",
      message: "M".repeat(1000),
      activeClaim: { taskId: "t".repeat(100), title: "T".repeat(100), role: "r".repeat(100) },
    });
    const serialized = serializeResult(err);
    expect(serialized.length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
    expect(err.error.detail).toHaveProperty("activeClaim");
  });

  // ── 3. precondition_failed ──────────────────────────────────────────────
  it("precondition_failed: a branch/PR gate failing names task_submit_pr and lists rules structured, with the known rule's own-authored corrective as detail.failed[].message (not the backend's raw text)", () => {
    // rc-v1-C005 review round 1, finding #4: DETAIL_ENTRY_CHAR_BUDGET (60
    // chars) truncated the real backend RULE_MESSAGES text exactly where
    // the instruction half of the sentence started, so a caller reading
    // detail.failed[].message got the diagnosis but never the fix. For
    // branchPresent/prPresent/ciGreen/prMerged specifically, the emitted
    // message is now a short, own-authored corrective instead of a
    // (possibly truncated) passthrough of whatever the backend sent -- see
    // errors.ts's KNOWN_RULE_CORRECTIVES. The dedicated real-4-gate budget
    // test below proves this holds for the actual RULE_MESSAGES text, not
    // just this short synthetic fixture.
    const err = mapBackendError(
      422,
      {
        error: "precondition_failed",
        message: "Transition blocked: No branch recorded on this task.",
        failed: [
          { rule: "branchPresent", message: "No branch recorded." },
          { rule: "prPresent", message: "No pull request recorded." },
        ],
        canForce: false,
      },
      "task_finish",
    );
    expect(err.error.code).toBe("precondition_failed");
    expect(err.error.recipe).toContain("task_submit_pr");
    expect(err.error.allowedNext).toEqual(["task_submit_pr", "task_finish"]);
    expect(err.error.detail?.failed).toEqual([
      { rule: "branchPresent", message: "send branchName with task_start; if claimed, task_submit_pr" },
      { rule: "prPresent", message: "create the PR then task_submit_pr" },
    ]);
    expect(err.error.detail?.totalFailed).toBe(2);
    assertAllowedNextRegistered(err, registered);
  });

  it("precondition_failed: an unknown/future rule not in the known-corrective map falls back to a truncating clamp of the backend's own message, visibly truncated, never silently", () => {
    // Fallback path for KNOWN_RULE_CORRECTIVES's unconditional-clamp
    // property: the four REAL rules never hit this path any more (they get
    // a whole corrective instead), but a rule this module does not know
    // about -- a future backend addition, or a malformed/spoofed fixture --
    // must still be bounded.
    const err = mapBackendError(
      422,
      {
        error: "precondition_failed",
        failed: [
          {
            rule: "someFutureRule",
            message:
              "A very long backend-authored explanation of a brand-new workflow gate that easily exceeds the sixty character per-entry budget this module enforces.",
          },
        ],
      },
      "task_finish",
    );
    const detailFailed = err.error.detail?.failed as Array<{ rule: string; message: string }>;
    expect(detailFailed[0].rule).toBe("someFutureRule");
    expect(detailFailed[0].message.endsWith("...")).toBe(true);
    expect(detailFailed[0].message.length).toBeLessThanOrEqual(60);
    expect(err.error.detail?.totalFailed).toBe(1);
  });

  it("precondition_failed: an optional per-rule `error` field (present today on ciGreen/prMerged when the underlying GitHub call itself failed) is included, clamped, when the backend sends one", () => {
    // The only thing distinguishing "CI is red" from "GitHub was
    // unreachable" on ciGreen/prMerged -- silently dropped before this fix.
    const err = mapBackendError(
      422,
      {
        error: "precondition_failed",
        failed: [{ rule: "ciGreen", message: "CI is not green on the PR.", error: "GitHub API request timed out" }],
      },
      "task_finish",
    );
    const detailFailed = err.error.detail?.failed as Array<{ rule: string; message: string; error?: string }>;
    expect(detailFailed[0].error).toBe("GitHub API request timed out");
  });

  it("precondition_failed: a failed entry with no `error` field omits the key entirely (not error: undefined)", () => {
    const err = mapBackendError(
      422,
      { error: "precondition_failed", failed: [{ rule: "ciGreen", message: "CI is not green on the PR." }] },
      "task_finish",
    );
    const detailFailed = err.error.detail?.failed as Array<Record<string, unknown>>;
    expect("error" in detailFailed[0]).toBe(false);
  });

  it("precondition_failed: the real backend's 4-gate worst case (all TransitionRule values failing at once, actual RULE_MESSAGES text) keeps every corrective whole and stays within the error budget", () => {
    // Built directly from the imported RULE_MESSAGES (backend/src/services/
    // transition-rules.ts), not a hand-copied string -- rc-v1-C005 round 2
    // review, finding #3: a hand-copy can silently drift from the real
    // backend text without failing here. This is the actual worst case the
    // live backend can ever send on this route (the real TransitionRule set:
    // branchPresent/prPresent/ciGreen/prMerged), unlike the synthetic
    // fixtures the other tests in this file use.
    const failed = (Object.keys(RULE_MESSAGES) as Array<keyof typeof RULE_MESSAGES>).map((rule) => ({
      rule,
      message: RULE_MESSAGES[rule],
    }));
    const err = mapBackendError(422, { error: "precondition_failed", failed }, "task_finish");
    const detailFailed = err.error.detail?.failed as Array<{ rule: string; message: string }>;
    expect(detailFailed).toEqual([
      { rule: "branchPresent", message: "send branchName with task_start; if claimed, task_submit_pr" },
      { rule: "prPresent", message: "create the PR then task_submit_pr" },
      { rule: "ciGreen", message: "wait for CI to pass; the check needs the token creator's GitHub delegation (Settings)" },
      { rule: "prMerged", message: "merge the PR first; the check needs the token creator's GitHub delegation (Settings)" },
    ]);
    expect(err.error.detail?.totalFailed).toBe(4);
    const serialized = serializeResult(err);
    expect(serialized.length).toBeLessThanOrEqual(1200);
  });

  it("precondition_failed: only ciGreen/prMerged failing does not name task_submit_pr", () => {
    const err = mapBackendError(
      422,
      { error: "precondition_failed", failed: [{ rule: "ciGreen", message: "CI is not green on the PR." }] },
      "task_finish",
    );
    expect(err.error.recipe).not.toContain("task_submit_pr");
    expect(err.error.allowedNext).toEqual(["task_finish"]);
  });

  it("precondition_failed: verbContext changes the retry verb named in allowedNext/recipe", () => {
    const err = mapBackendError(
      422,
      { error: "precondition_failed", failed: [{ rule: "ciGreen", message: "..." }] },
      "task_start",
    );
    expect(err.error.allowedNext).toEqual(["task_start"]);
    expect(err.error.recipe).toContain("task_start");
  });

  // A refused start leaves no claim, so the caller cannot record a PR: the
  // advice names the operator, never task_submit_pr.
  it.each([
    { failed: ["prPresent"], allowedNext: ["task_start", "tasks_get", "task_pickup"] },
    { failed: ["branchPresent", "ciGreen"], allowedNext: ["task_start", "tasks_get", "task_pickup"] },
  ])("precondition_failed from task_start with $failed: ask the operator, no task_submit_pr", ({ failed, allowedNext }) => {
    const err = mapBackendError(422, { error: "precondition_failed", failed: failed.map((rule) => ({ rule })) }, "task_start");
    expect(err.error.recipe).toMatch(/ask the operator to record it on the task/);
    expect(err.error.recipe).not.toContain("task_submit_pr");
    expect(err.error.allowedNext).toEqual(allowedNext);
    const detailFailed = err.error.detail?.failed as Array<{ rule: string; message: string }>;
    if (failed.includes("prPresent")) {
      expect(detailFailed.find((f) => f.rule === "prPresent")?.message).toBe("ask the operator to record the PR on the task");
    }
    assertAllowedNextRegistered(err, registered);
  });

  // The backend marks a refused work start whichever route asked; without the
  // mark (an older backend) the verb alone decides.
  it.each([
    { verb: "tasks_claim", failed: ["prPresent"] },
    { verb: "tasks_claim", failed: ["branchPresent"] },
    { verb: "tasks_claim", failed: ["ciGreen"] },
    { verb: "tasks_transition", failed: ["prPresent", "ciGreen"] },
    { verb: "tasks_transition", failed: ["branchPresent"] },
  ])("precondition_failed: a marked start through $verb with $failed advises as task_start does", ({ verb, failed }) => {
    const body = { error: "precondition_failed", failed: failed.map((rule) => ({ rule })) };
    const marked = mapBackendError(422, { ...body, workStart: true }, verb);
    expect(marked).toEqual(mapBackendError(422, body, "task_start"));
    assertAllowedNextRegistered(marked, legacyRegisteredVerbNames());
    // Unmarked, the caller's own verb is the one to retry.
    expect(mapBackendError(422, body, verb).error.allowedNext).toContain(verb);
    expect(mapBackendError(422, body, verb).error.allowedNext).not.toContain("task_start");
  });

  it("precondition_failed: defaults to task_finish as the retry verb when no verbContext is supplied", () => {
    const err = mapBackendError(422, { error: "precondition_failed", failed: [{ rule: "ciGreen" }] });
    expect(err.error.allowedNext).toEqual(["task_finish"]);
  });

  // Every wrap() call site that actually threads verbContext through for
  // this error (tools.ts: task_start and task_finish are pinned above by
  // name; the remaining three deprecated v1 routes are covered here as a
  // cheap loop rather than three near-duplicate `it` blocks).
  it.each(["tasks_transition", "tasks_update", "tasks_claim"] as const)(
    "precondition_failed: verbContext '%s' is named in both allowedNext and the recipe",
    (verb) => {
      const err = mapBackendError(
        422,
        { error: "precondition_failed", failed: [{ rule: "ciGreen", message: "..." }] },
        verb,
      );
      expect(err.error.allowedNext).toEqual([verb]);
      expect(err.error.recipe).toContain(verb);
      assertAllowedNextRegistered(err, legacyRegisteredVerbNames());
    },
  );

  it("precondition_failed: many failing gates clamp to 5 detail entries plus totalFailed (worst-case fixture), and the whole response stays under budget", () => {
    // TransitionRule only has 4 real values on the live backend
    // (branchPresent/prPresent/ciGreen/prMerged); this fixture is
    // deliberately synthetic (12 entries, each with an oversized message)
    // to prove the clamp holds unconditionally, same convention as
    // receipt.ts's WORKFLOW_GATE_SKIPPED clamp test.
    const failed = Array.from({ length: 12 }, (_, i) => ({
      rule: `syntheticRule${i}`,
      message: "x".repeat(200),
    }));
    const err = mapBackendError(422, { error: "precondition_failed", failed }, "task_finish");
    const detailFailed = err.error.detail?.failed as Array<{ rule: string; message: string }>;
    expect(detailFailed).toHaveLength(5);
    expect(err.error.detail?.totalFailed).toBe(12);
    for (const entry of detailFailed) {
      expect(entry.message.length).toBeLessThanOrEqual(60);
    }
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  // rc-v1-C005 round 2 review, finding #2+#3 (structural): the fixture above
  // clamps to 5 entries but never carries the optional per-rule `error`
  // field alongside rule/message -- the round 2 review measured the
  // combined shape (5 entries, each with rule+message+error all near their
  // own 60-char field clamp) at 1559 SERIALIZED chars, over budget, even
  // though every individual field stayed within DETAIL_ENTRY_CHAR_BUDGET.
  // This is the aggregate-bound regression pin: buildTeachingError's own
  // enforceErrorBudget step (errors.ts) must catch what the per-field clamp
  // alone cannot, by re-clamping `detail` harder -- visibly (fewer entries
  // than the normal DETAIL_CLAMP=5 survive, but totalFailed still reports
  // the true, un-shrunk count, so the degrade is never silent).
  it("precondition_failed: the worst case WITH per-rule error fields stays within budget via the aggregate bound (round 2 finding: per-field clamps alone measured 1559 chars)", () => {
    const failed = Array.from({ length: 12 }, (_, i) => ({
      rule: `syntheticRule${i}`,
      message:
        "A very long backend-authored explanation of a brand-new workflow gate that easily exceeds the sixty character budget, entry " +
        i,
      error: "GitHub API request timed out with a fairly long diagnostic explanation attached, entry " + i,
    }));
    const err = mapBackendError(422, { error: "precondition_failed", failed }, "task_finish");
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
    const detailFailed = err.error.detail?.failed as Array<{ rule: string; message: string; error?: string }>;
    // The aggregate bound degraded further than the normal per-field clamp
    // alone (fewer than DETAIL_CLAMP=5 entries survive), visibly: totalFailed
    // still reports the true original count (12), not the shrunk count.
    expect(detailFailed.length).toBeLessThan(5);
    expect(err.error.detail?.totalFailed).toBe(12);
  });

  // ── 4. cross_repo_pr_rejected ───────────────────────────────────────────
  it("cross_repo_pr_rejected: the 400 maps to a task_submit_pr recipe by default (no verbContext, or task_finish/tasks_update)", () => {
    const err = mapBackendError(400, {
      error: "cross_repo_pr_rejected",
      message: "PR points at other/repo, expected acme/agent-tasks.",
    });
    expect(err.error.code).toBe("cross_repo_pr_rejected");
    expect(err.error.allowedNext).toEqual(["task_submit_pr"]);
    assertAllowedNextRegistered(err, registered);
  });

  it("cross_repo_pr_rejected: the default recipe states the admin-only restriction and fits the recipe budget untruncated", () => {
    const err = mapBackendError(400, {
      error: "cross_repo_pr_rejected",
      message: "PR points at other/repo, expected acme/agent-tasks.",
    });
    expect(err.error.recipe.length).toBeLessThanOrEqual(240);
    expect(err.error.recipe.endsWith("...")).toBe(false);
    expect(err.error.recipe).toContain("a human project admin");
    expect(err.error.recipe).toContain("which agents cannot set");
  });

  it("no_effective_repo: the recipe fits the recipe budget untruncated", () => {
    const err = mapBackendError(400, { error: "no_effective_repo", message: NO_EFFECTIVE_REPO_MESSAGE });
    expect(err.error.recipe.length).toBeLessThanOrEqual(240);
    expect(err.error.recipe.endsWith("...")).toBe(false);
  });

  it("cross_repo_pr_rejected: verbContext 'pull_requests_create' names pull_requests_create instead of task_submit_pr, since that caller sent owner/repo, not a prUrl", () => {
    // rc-v1-C005 review round 1, finding #7: the default recipe/allowedNext
    // (task_submit_pr, talking about `prUrl`) misdirects a caller who hit
    // this from pull_requests_create's own emit site
    // (backend/src/routes/github.ts's POST /pull-requests), which never
    // sends a prUrl at all.
    const err = mapBackendError(
      400,
      {
        error: "cross_repo_pr_rejected",
        message: "PR points at other/repo, expected acme/agent-tasks.",
      },
      "pull_requests_create",
    );
    expect(err.error.code).toBe("cross_repo_pr_rejected");
    expect(err.error.recipe).toContain("pull_requests_create");
    expect(err.error.recipe).not.toContain("task_submit_pr");
    expect(err.error.allowedNext).toEqual(["pull_requests_create"]);
    assertAllowedNextRegistered(err, registered);
  });

  it("cross_repo_pr_rejected: verbContext 'pull_requests_comment' gets its own recipe and allowedNext, not task_submit_pr's or pull_requests_create's", () => {
    const err = mapBackendError(
      400,
      {
        error: "cross_repo_pr_rejected",
        message: "PR points at other/repo, expected acme/agent-tasks.",
      },
      "pull_requests_comment",
    );
    expect(err.error.code).toBe("cross_repo_pr_rejected");
    expect(err.error.message).toBe("PR points at other/repo, expected acme/agent-tasks.");
    expect(err.error.recipe).toContain("effective repo");
    expect(err.error.recipe).toContain("task_note");
    expect(err.error.recipe).not.toContain("task_submit_pr");
    expect(err.error.recipe).not.toContain("pull_requests_create");
    expect(err.error.allowedNext).toEqual(["task_note"]);
    assertAllowedNextRegistered(err, registered);
  });

  it("cross_repo_pr_rejected: an unknown verbContext keeps the default task_submit_pr recipe", () => {
    const err = mapBackendError(
      400,
      { error: "cross_repo_pr_rejected", message: "PR points at other/repo." },
      "some_other_tool",
    );
    expect(err.error.recipe).toContain("task_submit_pr");
    expect(err.error.allowedNext).toEqual(["task_submit_pr"]);
  });

  // ── 4a. no_effective_repo ───────────────────────────────────────────────
  const NO_EFFECTIVE_REPO_MESSAGE =
    "This task has no effective deliverable repo: neither the project's githubRepo nor the task's deliverableRepo is set. Set one of them (owner/repo) before creating or commenting on pull requests through agent-tasks.";

  it("no_effective_repo: the 400 keeps its own code and the backend message verbatim instead of the generic degrade", () => {
    const err = mapBackendError(400, {
      error: "no_effective_repo",
      message: NO_EFFECTIVE_REPO_MESSAGE,
    });
    expect(err.error.code).toBe("no_effective_repo");
    expect(err.error.code).not.toBe("http_400");
    expect(err.error.message).toBe(NO_EFFECTIVE_REPO_MESSAGE);
    assertAllowedNextRegistered(err, registered);
  });

  it("no_effective_repo: the recipe names both writable fields, sends the agent to ask a project admin (team ADMIN or PROJECT_ADMIN), and offers task_note (no self-service fix exists)", () => {
    const err = mapBackendError(400, {
      error: "no_effective_repo",
      message: NO_EFFECTIVE_REPO_MESSAGE,
    });
    expect(err.error.recipe).toContain("deliverableRepo");
    expect(err.error.recipe).toContain("githubRepo");
    expect(err.error.recipe).toContain("project admin (team ADMIN or PROJECT_ADMIN)");
    expect(err.error.recipe).not.toContain("task creator");
    expect(err.error.allowedNext).toEqual(["task_note"]);
    assertAllowedNextRegistered(err, registered);
  });

  it.each([undefined, "pull_requests_create", "pull_requests_comment"])(
    "no_effective_repo: verbContext %s gets the same specific branch, not githubCreateError or the generic degrade (both emit sites answer 400 no_effective_repo)",
    (verbContext) => {
      const err = mapBackendError(
        400,
        { error: "no_effective_repo", message: NO_EFFECTIVE_REPO_MESSAGE },
        verbContext,
      );
      expect(err.error.code).toBe("no_effective_repo");
      expect(err.error.allowedNext).toEqual(["task_note"]);
      assertAllowedNextRegistered(err, registered);
    },
  );

  // ── 5. pr_author_mismatch ───────────────────────────────────────────────
  it("pr_author_mismatch: the 403 maps to a task_submit_pr recipe", () => {
    const err = mapBackendError(403, {
      error: "pr_author_mismatch",
      message: "PR #7 was created by 'someone-else', not by the delegation user 'bot'.",
    });
    expect(err.error.code).toBe("pr_author_mismatch");
    expect(err.error.allowedNext).toEqual(["task_submit_pr"]);
    assertAllowedNextRegistered(err, registered);
  });

  // ── 6. force_admin_only ─────────────────────────────────────────────────
  it.each([
    "Only team admins can force a transition",
    "Only team admins and project admins can force a transition",
  ])("force_admin_only: non-admin force=true has no self-service allowedNext but a concrete recipe (never 'invalid request'): %s", (message) => {
    const err = mapBackendError(403, {
      error: "forbidden",
      message,
    });
    expect(err.error.code).toBe("force_admin_only");
    expect(err.error.recipe.toLowerCase()).not.toBe("invalid request");
    expect(err.error.recipe.length).toBeGreaterThan(0);
    expect(err.error.allowedNext).toEqual([]);
    assertAllowedNextRegistered(err, registered);
  });

  // ── 7. respec_conflict ──────────────────────────────────────────────────
  it.each([
    "Task must be open and unclaimed to respec",
    "Task must be open or backlog and unclaimed to respec",
  ])("respec_conflict: the old or new backend 409 text maps to task_abandon/task_respec: %s", (message) => {
    const err = mapBackendError(409, {
      error: "conflict",
      message,
    });
    expect(err.error.code).toBe("respec_conflict");
    expect(err.error.recipe).toContain("open or backlog");
    expect(err.error.allowedNext).toEqual(["task_abandon", "task_respec"]);
    assertAllowedNextRegistered(err, registered);
  });

  // ── 7a. creator_abandon_conflict ─────────────────────────────────────────
  it.each([
    "Task must be open and unclaimed to creator-abandon",
    "Task must be open or backlog and unclaimed to creator-abandon",
    "Task must be open or backlog and unclaimed to creator-abandon, or it changed before the request completed",
  ])("creator_abandon_conflict: a claimed/non-open task on task_creator_abandon maps to tasks_get only (no self-service retry): %s", (message) => {
    const err = mapBackendError(409, {
      error: "conflict",
      message,
    });
    expect(err.error.code).toBe("creator_abandon_conflict");
    expect(err.error.recipe).toContain("open or backlog");
    expect(err.error.allowedNext).toEqual(["tasks_get"]);
    assertAllowedNextRegistered(err, registered);
  });

  // ── 7b. backlog_routing_enforced ──────────────────────────────────────────
  it("backlog_routing_enforced: task_create's own 400 code maps to an omit-status recipe naming task_create", () => {
    const err = mapBackendError(400, {
      error: "backlog_routing_enforced",
      message:
        'Agent-created tasks are routed to "backlog" status in v1 and cannot be created directly as "open". Omit status (or pass status: "backlog") and have an operator promote the task once it is ready.',
    });
    expect(err.error.code).toBe("backlog_routing_enforced");
    expect(err.error.allowedNext).toEqual(["task_create"]);
    assertAllowedNextRegistered(err, registered);
  });

  // ── 7d. merge_in_progress ───────────────────────────────────────────────────
  it("merge_in_progress: a claim or status write refused during a PR merge maps to tasks_get, not a blind retry", () => {
    const err = mapBackendError(
      409,
      {
        error: "merge_in_progress",
        message: "A pull request merge is in progress for this task, so its claims and status cannot change right now.",
        retryAfterSeconds: 90,
      },
      "task_abandon",
    );
    expect(err.ok).toBe(false);
    expect(err.error.code).toBe("merge_in_progress");
    expect(err.error.message).toMatch(/merge is in progress/);
    expect(err.error.recipe).toMatch(/tasks_get/);
    expect(err.error.recipe).toMatch(/retry/);
    expect(err.error.allowedNext).toEqual(["tasks_get"]);
  });

  it("merge_in_progress is matched on its own backend code and 409 only: another 409 code or the same code on another status degrades", () => {
    expect(mapBackendError(409, { error: "conflict", message: "A pull request merge is in progress" }).error.code).toBe("conflict");
    // On another status the generic degrade passes the code through but keeps its own recipe.
    expect(mapBackendError(403, { error: "merge_in_progress", message: "x" }).error.recipe).not.toMatch(/merge of this task's pull request/);
  });

  // ── 7d2. task_advance refusals ──────────────────────────────────────────────
  it("advance_use_finish with a reachable finish target: recipe task_finish, the target in detail", () => {
    const err = mapBackendError(409, {
      error: "advance_use_finish",
      message: "'test' has no forward edge to another work stage. Call task_finish, which moves the task from 'test' to 'review'.",
      from: "test",
      finishTarget: "review",
      choices: [],
    });
    expect(err.error.code).toBe("advance_use_finish");
    expect(err.error.recipe).toMatch(/^call task_finish/);
    expect(err.error.allowedNext).toEqual(["task_finish"]);
    expect(err.error.detail).toEqual({ from: "test", finishTarget: "review", choices: [], totalChoices: 0 });
    assertAllowedNextRegistered(err, registered);
  });

  it("advance_use_finish without a finish target but with advance targets: recipe task_advance to a listed stage first", () => {
    const err = mapBackendError(409, {
      error: "advance_use_finish",
      message: "'review' is a review state.",
      from: "spec",
      requested: "review",
      finishTarget: null,
      choices: ["plan"],
    });
    expect(err.error.recipe).toMatch(/^call task_advance with to set to one of error\.detail\.choices first/);
    expect(err.error.allowedNext).toEqual(["task_advance"]);
    expect(err.error.detail).toEqual({ from: "spec", requested: "review", finishTarget: null, choices: ["plan"], totalChoices: 1 });
    assertAllowedNextRegistered(err, registered);
  });

  it("advance_use_finish with neither (a task in a review state): recipe task_finish with an outcome, or tasks_get", () => {
    const err = mapBackendError(409, { error: "advance_use_finish", message: "Task is in the review state 'review'.", from: "review", finishTarget: null, choices: [] });
    expect(err.error.recipe).toMatch(/task_finish and an outcome/);
    expect(err.error.allowedNext).toEqual(["task_finish", "tasks_get"]);
    assertAllowedNextRegistered(err, registered);
  });

  it("advance_ambiguous: recipe task_advance with one of the choices, clamped to five with the total", () => {
    const err = mapBackendError(409, {
      error: "advance_ambiguous",
      message: "'spec' has 7 forward edges.",
      from: "spec",
      choices: ["a1", "a2", "a3", "a4", "a5", "a6", "a7"],
    });
    expect(err.error.code).toBe("advance_ambiguous");
    expect(err.error.recipe).toBe("call task_advance again with to set to one of error.detail.choices");
    expect(err.error.allowedNext).toEqual(["task_advance"]);
    expect(err.error.detail).toEqual({ from: "spec", choices: ["a1", "a2", "a3", "a4", "a5"], totalChoices: 7 });
    assertAllowedNextRegistered(err, registered);
  });

  it("advance_target_invalid with choices: recipe task_advance with one of them", () => {
    const err = mapBackendError(409, { error: "advance_target_invalid", message: "'open' is not a forward edge.", from: "spec", requested: "open", choices: ["plan"] });
    expect(err.error.code).toBe("advance_target_invalid");
    expect(err.error.recipe).toMatch(/^call task_advance with to set to one of error\.detail\.choices/);
    expect(err.error.allowedNext).toEqual(["task_advance"]);
    expect(err.error.detail).toMatchObject({ requested: "open", choices: ["plan"], totalChoices: 1 });
    assertAllowedNextRegistered(err, registered);
  });

  it("advance_target_invalid without choices: recipe task_finish or tasks_get", () => {
    const err = mapBackendError(409, { error: "advance_target_invalid", message: "'x' is not a forward edge.", from: "test", requested: "x", choices: [] });
    expect(err.error.allowedNext).toEqual(["task_finish", "tasks_get"]);
    assertAllowedNextRegistered(err, registered);
  });

  it("the advance codes are matched on 409 only, and their detail fields are clamped and type-checked as untrusted data", () => {
    expect(mapBackendError(400, { error: "advance_ambiguous", message: "x" }).error.recipe).toBe(
      "call workflow_primer for the full lifecycle reference and today's known traps",
    );
    const err = mapBackendError(409, { error: "advance_ambiguous", message: "x", from: 7, choices: ["ok", 3, "z".repeat(200)] });
    expect(err.error.detail).toEqual({ choices: ["ok", `${"z".repeat(57)}...`], totalChoices: 2 });
  });

  it("grounding_advance_unsupported (legacy, an older backend): recipe tasks_get, the operator's Grounding transition route, or task_abandon; matched on 409 only", () => {
    const message = "task_advance does not move a Grounding-provisioned task.";
    const err = mapBackendError(409, { error: "grounding_advance_unsupported", message }, "task_advance");
    expect(err.error.code).toBe("grounding_advance_unsupported");
    expect(err.error.message).toBe(message);
    expect(err.error.recipe).toMatch(/^an older backend refuses to advance a Grounding-provisioned task/);
    expect(err.error.recipe).toMatch(/tasks_get/);
    expect(err.error.recipe).toMatch(/operator/);
    expect(err.error.recipe).toMatch(/task_abandon/);
    expect(err.error.allowedNext).toEqual(["tasks_get", "task_abandon"]);
    assertAllowedNextRegistered(err, registered);
    expect(mapBackendError(400, { error: "grounding_advance_unsupported", message }).error.recipe).toBe(
      "call workflow_primer for the full lifecycle reference and today's known traps",
    );
  });

  it("precondition_failed from task_advance with only branchPresent failing: push a commit and open a draft PR, or abandon and restart with branchName", () => {
    const err = mapBackendError(
      422,
      { error: "precondition_failed", failed: [{ rule: "branchPresent", message: "No branch recorded on this task." }] },
      "task_advance",
    );
    expect(err.error.recipe).toMatch(/draft PR/);
    expect(err.error.recipe).toMatch(/task_submit_pr/);
    expect(err.error.recipe).toMatch(/retry task_advance/);
    expect(err.error.recipe).toMatch(/task_abandon and task_start again with branchName/);
    expect(err.error.allowedNext).toEqual(["task_submit_pr", "task_advance", "task_abandon", "task_start"]);
    assertAllowedNextRegistered(err, registered);
  });

  it("precondition_failed 409 from task_advance (the Grounding route's gate refusal): message passed through, task_submit_pr then task_advance, no detail", () => {
    const message = "Transition blocked: a workflow gate on plan -> implement is not met (this edge requires branchPresent)";
    const err = mapBackendError(409, { error: "precondition_failed", message }, "task_advance");
    expect(err.error.code).toBe("precondition_failed");
    expect(err.error.message).toBe(message);
    expect(err.error.recipe).toBe(
      "a gate on this edge is not met: for branchPresent or prPresent, push a commit, open a draft PR (`gh pr create --draft`) and call task_submit_pr, then retry task_advance; for ciGreen or prMerged wait for CI or merge (token creator's consent)",
    );
    expect(err.error.recipe.length).toBeLessThanOrEqual(240);
    expect(err.error.allowedNext).toEqual(["task_submit_pr", "task_advance", "tasks_get"]);
    expect(err.error.detail).toBeUndefined();
    assertAllowedNextRegistered(err, registered);
  });

  it("precondition_failed 409: a bare body from task_advance gets this module's message; another verb, or no verb, keeps the generic degrade", () => {
    const bare = mapBackendError(409, { error: "precondition_failed" }, "task_advance");
    expect(bare.error.code).toBe("precondition_failed");
    expect(bare.error.message).toBe("a workflow gate on this edge is not yet satisfied");
    expect(bare.error.allowedNext).toEqual(["task_submit_pr", "task_advance", "tasks_get"]);
    for (const verb of ["task_finish", undefined] as const) {
      const other = mapBackendError(409, { error: "precondition_failed" }, verb);
      expect(other.error.message).toBe("request failed with status 409");
      expect(other.error.recipe).toBe("call workflow_primer for the full lifecycle reference and today's known traps");
    }
  });

  it("precondition_failed from task_advance keeps the generic recipe when another gate fails too, and the branch-only recipe is task_advance's alone", () => {
    const both = mapBackendError(
      422,
      { error: "precondition_failed", failed: [{ rule: "branchPresent" }, { rule: "prPresent" }] },
      "task_advance",
    );
    expect(both.error.recipe).toBe("run `gh pr create`, call task_submit_pr with the branch/PR metadata, then retry task_advance");
    expect(both.error.allowedNext).toEqual(["task_submit_pr", "task_advance"]);
    const finish = mapBackendError(422, { error: "precondition_failed", failed: [{ rule: "branchPresent" }] }, "task_finish");
    expect(finish.error.recipe).toBe("run `gh pr create`, call task_submit_pr with the branch/PR metadata, then retry task_finish");
    const none = mapBackendError(422, { error: "precondition_failed", failed: [] }, "task_advance");
    expect(none.error.allowedNext).toEqual(["task_advance"]);
  });

  // ── 7e. grounding write precondition 403s ─────────────────────────────────
  const GENERIC_PRIMER_RECIPE = "call workflow_primer for the full lifecycle reference and today's known traps";
  it("grounding 403: a backend precondition message is passed through verbatim (no-scope message keeps the generic degrade)", () => {
    for (const [verb, message] of [
      ["pull_requests_create", "No write access to this project"],
      ["task_merge", "No write access to this project"],
      ["pull_requests_merge", "Agent token required"],
      ["task_finish", "You hold neither the work claim nor the review claim on this task"],
    ] as const) {
      const err = mapBackendError(403, { error: "forbidden", message }, verb);
      expect(err.error.code).toBe("forbidden");
      expect(err.error.message).toBe(message);
      expect(err.error.recipe).toBe(GENERIC_PRIMER_RECIPE);
    }
  });
  it("grounding 403: a message naming an absent github scope teaches the admin re-mint and offers no self-service call", () => {
    const err = mapBackendError(403, { error: "forbidden", message: "Token missing scope: github:pr_merge" }, "task_merge");
    expect(err.error.code).toBe("forbidden");
    expect(err.error.message).toBe("Token missing scope: github:pr_merge");
    expect(err.error.recipe).toContain("re-mint");
    expect(err.error.recipe).toContain("team admin");
    expect(err.error.recipe).toContain("github:pr_merge");
    expect(err.error.recipe).toContain("existing tokens never gain new scopes");
    expect(err.error.allowedNext).toEqual([]);
    assertAllowedNextRegistered(err, registered);
  });
  // A token without github:pr_merge is met by an agent whose PR was already merged outside agent-tasks
  // while the task did not move: retrying the merge cannot help, the operator closes the task in the UI.
  it("grounding 403: a missing github:pr_merge scope also says not to retry task_merge and to ask the operator to close the task in the UI, within the recipe budget", () => {
    for (const verb of ["task_merge", "pull_requests_merge", "task_finish"] as const) {
      const err = mapBackendError(403, { error: "forbidden", message: "Token missing scope: github:pr_merge" }, verb);
      expect(err.error.recipe).toContain("PR merged outside agent-tasks, task not moved?");
      expect(err.error.recipe).toContain("Do not retry task_merge");
      expect(err.error.recipe).toContain("ask the operator to close it in the UI");
      expect(err.error.recipe).toContain("existing tokens never gain new scopes");
      expect(err.error.recipe.endsWith("...")).toBe(false);
      expect(err.error.recipe.length).toBeLessThanOrEqual(240);
      expect(err.error.allowedNext).toEqual([]);
    }
  });
  // The two-scope message is the tight one: the backend names both missing
  // scopes, so the re-mint sentence in front of the hint must stay short enough
  // that the hint is never the part the 240-char budget clamps away.
  it("grounding 403: a two-scope message names both scopes and still carries the whole merged-outside hint within the budget", () => {
    const err = mapBackendError(403, { error: "forbidden", message: "Token missing scope: tasks:transition, github:pr_merge" }, "task_merge");
    expect(err.error.recipe).toContain("tasks:transition, github:pr_merge");
    expect(err.error.recipe).toContain("re-mint");
    expect(err.error.recipe).toContain("existing tokens never gain new scopes");
    expect(err.error.recipe).toContain(
      "PR merged outside agent-tasks, task not moved? Do not retry task_merge; ask the operator to close it in the UI.",
    );
    expect(err.error.recipe.endsWith("...")).toBe(false);
    expect(err.error.recipe.length).toBeLessThanOrEqual(240);
    expect(err.error.allowedNext).toEqual([]);
  });
  it("grounding 403: a missing github scope other than pr_merge keeps the plain re-mint recipe without the merged-outside hint", () => {
    const err = mapBackendError(403, { error: "forbidden", message: "Token missing scope: github:pr_create" }, "pull_requests_create");
    expect(err.error.recipe).toBe("a team admin must re-mint the token with the scopes (github:pr_create); existing tokens never gain new scopes");
    expect(err.error.recipe).not.toContain("merged outside");
  });
  it("grounding 403: a multi-scope absent list containing a github scope also gets the re-mint recipe naming the full list", () => {
    const err = mapBackendError(403, { error: "forbidden", message: "Token missing scope: tasks:update, github:pr_create" }, "pull_requests_create");
    expect(err.error.recipe).toContain("re-mint");
    expect(err.error.recipe).toContain("tasks:update, github:pr_create");
  });
  it("grounding 403: an absent non-github scope message keeps the generic degrade (no re-mint recipe, exact generic recipe string)", () => {
    const err = mapBackendError(403, { error: "forbidden", message: "Token missing scope: tasks:transition" }, "task_finish");
    expect(err.error.recipe).not.toContain("re-mint");
    expect(err.error.recipe).toBe(GENERIC_PRIMER_RECIPE);
  });
  // Per-verb recipe for a 403 whose body carries no message, pinned verbatim.
  const NO_DETAIL: Record<string, string> = {
    task_merge: "no detail sent; this verb is refused for: the github:pr_merge scope, write access to the project of every task linked to the PR, the self-merge, approval and role gates, or allowAgentPrMerge consent (see workflow_primer)",
    pull_requests_merge: "no detail sent; this verb is refused for: the tasks:transition or github:pr_merge scope, write access to the project of every task linked to the PR, the self-merge, approval and role gates, or allowAgentPrMerge consent (see workflow_primer)",
    task_finish: "no detail sent; this verb is refused for: a missing tasks:transition scope, write access, a work or review claim, review approval, the transition role (autoMerge: github:pr_merge, self-merge gate, allowAgentPrMerge) (see workflow_primer)",
    task_abandon: "no detail sent; this verb is refused for: a missing tasks:claim scope, project write access, or holding neither the work claim nor the review claim (see workflow_primer)",
    pull_requests_create: "no detail sent; this verb is refused for: a missing tasks:update or github:pr_create scope, project write access, or no allowAgentPrCreate consent from the token's creator (a team member with GitHub connected) (see workflow_primer)",
    task_grounding_attempt_create: "no detail sent; this verb is refused for: a missing tasks:transition scope, project write access, neither work nor review claim held, or (intent merge) the merge gates (see workflow_primer)",
    task_advance: "no detail sent; this verb is refused for: the edge's requiredRole (a Grounding-provisioned task names no role), write access lost under the task lock, or an Idempotency-Key another caller already used on this task (see workflow_primer)",
  };
  it.each(Object.entries(NO_DETAIL))("grounding 403: a body with no message gets %s's own precondition list, exactly", (verb, recipe) => {
    const err = mapBackendError(403, { error: "forbidden" }, verb);
    expect(err.error.code).toBe("forbidden");
    expect(err.error.message).toBe("request failed with status 403");
    expect(err.error.recipe).toBe(recipe);
    expect(recipe.length).toBeLessThanOrEqual(240);
    expect(err.error.allowedNext).toEqual(["workflow_primer"]);
    assertAllowedNextRegistered(err, registered);
  });
  it("grounding 403: each verb's list names only the preconditions that verb's route can refuse on", () => {
    // Claim items belong to the claim-gated verbs only; merge consent to the merge verbs and autoMerge finish only.
    for (const verb of ["task_merge", "pull_requests_merge", "pull_requests_create"]) expect(NO_DETAIL[verb]).not.toContain("claim");
    expect(NO_DETAIL.task_abandon).not.toContain("allowAgentPr");
    expect(NO_DETAIL.task_abandon).not.toContain("merge");
    expect(NO_DETAIL.pull_requests_create).toContain("allowAgentPrCreate");
    expect(NO_DETAIL.pull_requests_create).not.toContain("allowAgentPrMerge");
    for (const verb of ["task_merge", "pull_requests_merge", "task_finish"]) expect(NO_DETAIL[verb]).toContain("allowAgentPrMerge");
    // A merge can carry tasks linked to the PR from other projects; write access to each one's project is a precondition.
    for (const verb of ["task_merge", "pull_requests_merge"]) expect(NO_DETAIL[verb]).toContain("write access to the project of every task linked to the PR");
  });
  it("grounding 403: an unknown or absent verbContext, or one outside the table, makes no causal claim (generic recipe, no list)", () => {
    for (const verb of [undefined, "task_grounding_receipt_upload", "tasks_claim", "toString", "constructor"] as const) {
      const err = mapBackendError(403, { error: "forbidden" }, verb);
      expect(err.error.code).toBe("forbidden");
      expect(err.error.message).toBe("request failed with status 403");
      expect(err.error.recipe).toBe(GENERIC_PRIMER_RECIPE);
    }
  });
  it("grounding 403: an empty message string counts as no message (the verb's list); a present message wins over the list; a body without the forbidden code keeps the generic recipe", () => {
    const empty = mapBackendError(403, { error: "forbidden", message: "" }, "task_merge");
    expect(empty.error.message).toBe("request failed with status 403");
    expect(empty.error.recipe).toBe(NO_DETAIL.task_merge);
    const present = mapBackendError(403, { error: "forbidden", message: "No write access to this project" }, "task_merge");
    expect(present.error.message).toBe("No write access to this project");
    expect(present.error.recipe).toBe(GENERIC_PRIMER_RECIPE);
    const noCode = mapBackendError(403, {});
    expect(noCode.error.code).toBe("http_403");
    expect(noCode.error.recipe).toBe(GENERIC_PRIMER_RECIPE);
  });
  it("grounding 403: the github scope re-mint teaching applies to every verb, listed or not", () => {
    for (const verb of [undefined, "task_merge", "task_grounding_receipt_upload"] as const) {
      expect(mapBackendError(403, { error: "forbidden", message: "Token missing scope: github:pr_merge" }, verb).error.recipe).toContain("re-mint");
    }
  });

  // ── 7c. backlog_not_promoted ───────────────────────────────────────────────
  it("backlog_not_promoted: task_start/task_pickup's own 403 code maps to task_respec/task_creator_abandon, not a bare 'cannot start'", () => {
    const err = mapBackendError(403, {
      error: "backlog_not_promoted",
      message: "This task is in backlog status and awaits operator promotion before an agent can start it.",
    });
    expect(err.error.code).toBe("backlog_not_promoted");
    expect(err.error.allowedNext).toEqual(["task_respec", "task_creator_abandon"]);
    assertAllowedNextRegistered(err, registered);
    // The recipe deliberately avoids the literal task_start/task_pickup
    // tokens (same allowedNext-vs-recipe discipline as
    // creatorAbandonConflictError) -- there is no self-service promote path,
    // so it must not read as "retry task_start", only as "wait, or act via
    // one of these two verbs instead".
    expect(err.error.recipe).not.toMatch(/task_start|task_pickup/);
  });

  // ── 9. low_confidence ────────────────────────────────────────────────────
  //
  // rc-v1-C005 review round 1, finding #2: the 422 low_confidence body
  // (backend/src/middleware/error.ts's lowConfidence, via
  // confidence-gate.ts's evaluateConfidenceGate on task_start/tasks_claim)
  // used to fall to the generic degrade and silently drop score/threshold/
  // missing[] -- a net information loss on the highest-traffic verb. Not in
  // the contract's original catalog seed list; added on review.
  it("low_confidence: lifts score/threshold/missing[]/totalMissing from body.details and names task_respec", () => {
    const err = mapBackendError(422, {
      error: "low_confidence",
      message: "Task does not meet confidence threshold for agent claiming",
      details: {
        score: 35,
        threshold: 60,
        missing: ["acceptanceCriteria", "agentPrompt"],
        nextActions: ["add acceptance criteria", "add an agentPrompt"],
      },
    });
    expect(err.error.code).toBe("low_confidence");
    expect(err.error.recipe).toContain("task_respec");
    expect(err.error.allowedNext).toEqual(["task_respec"]);
    expect(err.error.detail).toEqual({
      score: 35,
      threshold: 60,
      missing: ["acceptanceCriteria", "agentPrompt"],
      totalMissing: 2,
    });
    assertAllowedNextRegistered(err, registered);
  });

  it("low_confidence: a details object missing score/threshold omits those keys rather than emitting null/undefined", () => {
    const err = mapBackendError(422, {
      error: "low_confidence",
      message: "Task does not meet confidence threshold for agent claiming",
      details: { missing: ["title"] },
    });
    expect(err.error.detail).toEqual({ missing: ["title"], totalMissing: 1 });
    expect("score" in (err.error.detail as object)).toBe(false);
    expect("threshold" in (err.error.detail as object)).toBe(false);
  });

  it("low_confidence: a missing/malformed body.details still degrades cleanly (no throw), with an empty missing[] and totalMissing 0", () => {
    const err = mapBackendError(422, {
      error: "low_confidence",
      message: "Task does not meet confidence threshold for agent claiming",
    });
    expect(err.error.code).toBe("low_confidence");
    expect(err.error.detail).toEqual({ missing: [], totalMissing: 0 });
  });

  it("low_confidence: many missing fields (worst-case fixture, 9 real scorer field names) clamp missing[] to 5 plus totalMissing, and the whole response stays under budget", () => {
    // backend/src/lib/confidence.ts's scorer can populate up to 9 field
    // names (title, description, goal, acceptanceCriteria, scope,
    // outOfScope, dependencies, risk, agentPrompt) -- same set
    // receipt.ts's confidenceDeviation documents for task_create/respec's
    // own CONFIDENCE_BELOW_THRESHOLD deviation.
    const missing = [
      "title",
      "description",
      "goal",
      "acceptanceCriteria",
      "scope",
      "outOfScope",
      "dependencies",
      "risk",
      "agentPrompt",
    ];
    const err = mapBackendError(422, {
      error: "low_confidence",
      message: "Task does not meet confidence threshold for agent claiming",
      details: { score: 5, threshold: 60, missing },
    });
    expect(err.error.detail?.missing).toHaveLength(5);
    expect(err.error.detail?.totalMissing).toBe(9);
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  // ── Generic degrade (acceptance criterion: unknown errors degrade
  // structurally) ─────────────────────────────────────────────────────────
  it("an uncataloged backend code/message still gets a structured shape (body code passthrough, message passthrough, recipe -> workflow_primer)", () => {
    const err = mapBackendError(500, { error: "internal_error", message: "boom" });
    expect(err.error.code).toBe("internal_error");
    expect(err.error.message).toBe("boom");
    expect(err.error.recipe).toContain("workflow_primer");
    expect(err.error.allowedNext).toEqual(["workflow_primer"]);
    expect(err.error.detail).toBeUndefined();
    assertAllowedNextRegistered(err, registered);
  });

  // ── Generic degrade: details preservation (rc-v1-C005 review round 1,
  // finding #2b) ────────────────────────────────────────────────────────────
  //
  // Before this fix, ANY uncataloged error with a structured `details`
  // payload silently dropped it -- not just low_confidence (now its own
  // catalog entry above), but every future backend error that carries one.
  it("an uncataloged error with a structured body.details survives into error.detail, clamped, with every key kept (never silently dropped)", () => {
    const err = mapBackendError(423, {
      error: "some_future_code",
      message: "a brand-new backend error this catalog does not know about",
      details: {
        reason: "x".repeat(200),
        candidates: ["a", "b", "c", "d", "e", "f", "g"],
        nested: { note: "y".repeat(100), count: 3 },
        retryable: true,
        attempts: 2,
      },
    });
    expect(err.error.code).toBe("some_future_code");
    const detail = err.error.detail as {
      reason: string;
      candidates: string[];
      nested: { note: string; count: number };
      retryable: boolean;
      attempts: number;
    };
    // Every top-level key survives (no silent drop).
    expect(Object.keys(detail).sort()).toEqual(["attempts", "candidates", "nested", "reason", "retryable"].sort());
    // String clamped (60 chars).
    expect(detail.reason.endsWith("...")).toBe(true);
    expect(detail.reason.length).toBeLessThanOrEqual(60);
    // Array clamped to 5 entries (count itself is not preserved for a
    // generic array the way low_confidence's own totalMissing is -- this
    // is the generic path, which only guarantees length + entry bounds).
    expect(detail.candidates).toHaveLength(5);
    // Nested object preserved (not dropped), its own string clamped.
    expect(detail.nested.note.endsWith("...")).toBe(true);
    expect(detail.nested.count).toBe(3);
    // Primitives pass through unchanged.
    expect(detail.retryable).toBe(true);
    expect(detail.attempts).toBe(2);
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  it("an uncataloged error whose body.details is an array, a primitive, or absent never sets error.detail at all", () => {
    expect(mapBackendError(500, { error: "x", message: "m", details: [1, 2, 3] }).error.detail).toBeUndefined();
    expect(mapBackendError(500, { error: "x", message: "m", details: "just a string" }).error.detail).toBeUndefined();
    expect(mapBackendError(500, { error: "x", message: "m", details: {} }).error.detail).toBeUndefined();
    expect(mapBackendError(500, { error: "x", message: "m" }).error.detail).toBeUndefined();
  });

  it("a known backend `error` code that is NOT in the catalog passes through as the emitted code (consumers key on it), with http_<status> only as the no-code fallback", () => {
    // bad_state / claim_blocked / self_merge_blocked etc. are real backend
    // codes (backend/src/routes/tasks.ts) outside this catalog's scope. The
    // backend's own code is the most specific signal available and
    // downstream consumers assert on it (mcp-bridge's governance suite
    // pins a 409 claim_blocked staying visible end to end), so the degrade
    // emits it verbatim (clamped) instead of masking it behind the status.
    const err = mapBackendError(409, { error: "bad_state", message: "Task must be in review status" });
    expect(err.error.code).toBe("bad_state");
    const governance = mapBackendError(409, { error: "claim_blocked", message: "Claim blocked by governance mode" });
    expect(governance.error.code).toBe("claim_blocked");
    const noCode = mapBackendError(409, { message: "no code in this body" });
    expect(noCode.error.code).toBe("http_409");
  });

  it("a body with no message field at all still produces a usable message", () => {
    const err = mapBackendError(502, {});
    expect(err.error.message).toBe("request failed with status 502");
  });

  it("a non-object body (e.g. plain text) does not throw and still degrades", () => {
    const err = mapBackendError(500, "internal server error, no json");
    expect(err.error.code).toBe("http_500");
    expect(err.error.message).toBe("request failed with status 500");
  });

  it("clamps a very long backend message so the response stays within budget", () => {
    const longMessage = "x".repeat(5000);
    const err = mapBackendError(400, { error: "bad_request", message: longMessage });
    expect(err.error.message.length).toBeLessThan(5000);
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  // rc-v1-C005 round 2 review, missing test: a realistic zod .flatten()
  // shaped payload through the generic degrade path. Mirrors the real
  // (non-exported) agentUpdateTaskSchema shape tasks_update's own backend
  // route validates against (backend/src/routes/tasks.ts's PATCH
  // /tasks/:id, agent path: branchName/prUrl/prNumber/result) -- every
  // field invalid at once is the actual worst case that route can send.
  // Structure only (zod's own `{formErrors, fieldErrors}` shape), not a
  // byte-exact import: the schema itself is not exported, so this is a
  // deliberate, documented mirror rather than a drift-guarded import (see
  // the KNOWN_RULE_CORRECTIVES/RULE_MESSAGES drift guard above for the
  // pattern used where the source IS exported).
  it("generic degrade: a realistic zod-flatten payload (tasks_update's own 4-field agentUpdateTaskSchema, every field invalid) stays within budget", () => {
    const flattened = {
      formErrors: [],
      fieldErrors: {
        branchName: ["Expected string, received number"],
        prUrl: ["Invalid url", "URL must use the http or https scheme"],
        prNumber: ["Expected integer, received float", "Number must be greater than 0"],
        result: ["Expected string, received object"],
      },
    };
    const err = mapBackendError(400, { error: "bad_request", message: "Validation failed", details: flattened });
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
    // Small, real-shaped payload: nothing needs to be dropped.
    expect(err.error.detail).toEqual(flattened);
  });

  it("generic degrade: a wide details object (50 keys x 200 chars) clamps key COUNT and key NAMES, with a visible (accurate, un-shrunk) totalKeys marker, and stays within budget", () => {
    const details: Record<string, string> = {};
    for (let i = 0; i < 50; i++) {
      details[`field_${i}_with_a_fairly_long_descriptive_key_name`] = "v".repeat(200);
    }
    const err = mapBackendError(500, { error: "internal_error", message: "too many fields", details });
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
    // totalKeys reports the TRUE original count (50), not the count of
    // whatever intermediate, already-shrunk object a second clamp pass
    // might otherwise have measured (rc-v1-C005 round 2 fix-round bug,
    // caught and fixed during this same change: an earlier version of this
    // fix reported an inaccurate, much smaller totalKeys after a harder
    // reclamp pass).
    expect(err.error.detail?.totalKeys).toBe(50);
    expect(Object.keys(err.error.detail ?? {}).length).toBeLessThan(51);
  });

  // ── Generic degrade: OBJECT body.error (rc-v1 d9c0c45f) ─────────────────
  //
  // Observed live during rc-v1-C008 (2026-08-12): POST /tasks with an
  // invalid templateData shape (acceptanceCriteria sent as an array, the
  // schema wants a string) 400s with @hono/zod-validator's default (no
  // custom hook) failure body -- a raw zod SafeParseError spread verbatim:
  // `{ success: false, error: { issues: [...], name: "ZodError" } }`, no
  // top-level `details` field at all. Before this fix, an OBJECT body.error
  // matched neither the string-code passthrough nor the body.details clamp
  // path, so the caller got a bare `http_400` with no detail whatsoever.
  // Fixture shape reproduced from a real `createTaskSchema.safeParse` call
  // (zod 3.23), not hand-guessed.
  it("generic degrade: an OBJECT body.error with a zod issues[] array (the real rc-v1-C008 shape) keeps code http_<status> and surfaces path/code/message per issue in detail.issues", () => {
    const err = mapBackendError(400, {
      success: false,
      error: {
        issues: [
          {
            code: "invalid_type",
            expected: "string",
            received: "array",
            path: ["acceptanceCriteria"],
            message: "Expected string, received array",
          },
        ],
        name: "ZodError",
      },
    });
    // An object is not a code: code still falls back to http_<status>, same
    // as the existing "no code at all" fallback.
    expect(err.error.code).toBe("http_400");
    expect(err.error.detail).toEqual({
      issues: [{ path: "acceptanceCriteria", code: "invalid_type", message: "Expected string, received array" }],
      totalIssues: 1,
    });
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  // zod 3 -> 4 migration: a backend enum mismatch reaches this summarizer in
  // either wire form depending on which zod the backend runs -- zod 3 emits
  // code `invalid_enum_value` with the allowed values in `options`, zod 4
  // merged enum/literal mismatches into code `invalid_value` with the values
  // in `values`. Both forms must produce the SAME `allowed` string so one
  // mcp-server build works against an old (zod 3) and a new (zod 4) backend;
  // each form and each rendering below is its own case.
  it("generic degrade: a zod 3 enum mismatch issue (code invalid_enum_value + options) surfaces the allowed values as detail.issues[].allowed", () => {
    const err = mapBackendError(400, {
      success: false,
      error: {
        issues: [
          {
            code: "invalid_enum_value",
            options: ["bugfix", "feature", "docs"],
            path: ["templateData", "taskType"],
            message: "Invalid enum value. Expected 'bugfix' | 'feature' | 'docs', received 'tooling'",
          },
        ],
        name: "ZodError",
      },
    });
    const detail = err.error.detail as { issues: Array<Record<string, unknown>>; totalIssues: number } | undefined;
    expect(detail?.totalIssues).toBe(1);
    expect(detail?.issues[0]?.allowed).toBe("bugfix|feature|docs");
    expect(detail?.issues[0]?.path).toBe("templateData.taskType");
    expect(detail?.issues[0]?.code).toBe("invalid_enum_value");
  });

  it("generic degrade: a zod 4 enum mismatch issue (code invalid_value + values) surfaces the allowed values as detail.issues[].allowed, identical output to the zod 3 form", () => {
    const err = mapBackendError(400, {
      success: false,
      error: {
        issues: [
          {
            code: "invalid_value",
            values: ["bugfix", "feature", "docs"],
            path: ["templateData", "taskType"],
            message: "Invalid option: expected one of \"bugfix\"|\"feature\"|\"docs\"",
            origin: "string",
          },
        ],
        name: "ZodError",
      },
    });
    const detail = err.error.detail as { issues: Array<Record<string, unknown>>; totalIssues: number } | undefined;
    expect(detail?.totalIssues).toBe(1);
    expect(detail?.issues[0]?.allowed).toBe("bugfix|feature|docs");
    expect(detail?.issues[0]?.path).toBe("templateData.taskType");
    expect(detail?.issues[0]?.code).toBe("invalid_value");
  });

  it("generic degrade: a numeric option in the zod 4 form (code invalid_value + values) renders as its decimal string, same as the zod 3 form", () => {
    const err = mapBackendError(400, {
      error: { issues: [{ code: "invalid_value", path: ["n"], values: ["a", 2, "b"], message: "bad" }] },
    });
    const detail = err.error.detail as { issues: Array<Record<string, unknown>> } | undefined;
    expect(detail?.issues[0]?.allowed).toBe("a|2|b");
  });

  it("generic degrade: any other non-string value in the zod 4 form (code invalid_value + values) renders as a visible placeholder, same as the zod 3 form", () => {
    const err = mapBackendError(400, {
      error: { issues: [{ code: "invalid_value", path: ["n"], values: ["a", { x: 1 }, "b"], message: "bad" }] },
    });
    const detail = err.error.detail as { issues: Array<Record<string, unknown>> } | undefined;
    expect(detail?.issues[0]?.allowed).toBe("a|?|b");
  });

  it("generic degrade: an empty values array on a zod 4 issue never fabricates an empty allowed key (the entry survives on its path/code/message alone)", () => {
    const err = mapBackendError(400, {
      error: { issues: [{ code: "invalid_value", path: ["n"], values: [], message: "bad" }] },
    });
    const detail = err.error.detail as { issues: Array<Record<string, unknown>> } | undefined;
    expect(detail?.issues[0]?.allowed).toBeUndefined();
    expect(detail?.issues[0]?.code).toBe("invalid_value");
    expect(Object.keys(detail?.issues[0] ?? {}).sort()).toEqual(["code", "message", "path"]);
  });

  it("generic degrade: a malformed zod 4 issue (code invalid_value with a non-array values field) gets no allowed key and must not throw", () => {
    const err = mapBackendError(400, {
      error: { issues: [{ code: "invalid_value", path: ["n"], values: "bugfix", message: "bad" }] },
    });
    const detail = err.error.detail as { issues: Array<Record<string, unknown>> } | undefined;
    expect(detail?.issues[0]?.allowed).toBeUndefined();
    expect(detail?.issues[0]?.code).toBe("invalid_value");
  });

  it("generic degrade: if a body ever carried both forms on one issue, the code picks the array (invalid_enum_value reads options, invalid_value reads values)", () => {
    const both = (code: string) =>
      mapBackendError(400, {
        error: {
          issues: [{ code, path: ["n"], options: ["from-options"], values: ["from-values"], message: "bad" }],
        },
      });
    expect(mappedIssues(both("invalid_enum_value"))[0]?.allowed).toBe("from-options");
    expect(mappedIssues(both("invalid_value"))[0]?.allowed).toBe("from-values");
  });

  it("generic degrade: a multi-segment (nested/array-index) zod path is joined into a single dot-separated string rather than a nested array (clampDetailValue's own depth budget would otherwise silently truncate a nested path array)", () => {
    const err = mapBackendError(400, {
      error: {
        issues: [{ code: "invalid_type", path: ["templateData", "tags", 2, "name"], message: "Expected string" }],
      },
    });
    const detail = err.error.detail as { issues: Array<{ path?: string }> } | undefined;
    expect(detail?.issues[0].path).toBe("templateData.tags.2.name");
  });

  it("generic degrade: a STRING body.error still passes through as the code unchanged (regression: the object-body.error handling above must not disturb the existing string-code path)", () => {
    const err = mapBackendError(409, { error: "claim_blocked", message: "Claim blocked by governance mode" });
    expect(err.error.code).toBe("claim_blocked");
    expect(err.error.detail).toBeUndefined();
  });

  // rc-v1-zod-degrade-details fix round (M1): this test's own name used to
  // claim "clamp to DETAIL_CLAMP entries" but the fixture (20 long issues)
  // actually pushed the pre-fix code into enforceErrorBudget's EMERGENCY
  // hard-reclamp path (2 entries, 20 usable chars each), not the soft
  // DETAIL_CLAMP path its name described -- `message.length <= 60` was
  // trivially true either way, nothing asserted the entry COUNT, and the
  // `if (issue.message)` guard meant the loop body was skippable entirely.
  // The M2 fix-round finding gives the zod-issues summary its own tighter
  // derive-time budget (GENERIC_ISSUES_CLAMP=3 entries,
  // GENERIC_ISSUE_ENTRY_CHAR_BUDGET=40 chars each -- see errors.ts's
  // deriveGenericDetailSource), applied BEFORE the general DETAIL_CLAMP /
  // emergency-reclamp passes ever run, so this exact 20-issue fixture no
  // longer reaches either of those general passes at all (measured: 810
  // chars, well under ERROR_BUDGET_CHARS, not the 603-char 2-entry
  // emergency shape the pre-fix code produced). Renamed and rewritten to
  // assert what actually happens now: an exact entry count, and
  // path/code/message all present unconditionally (no `if` guard hiding a
  // skippable assertion).
  it("generic degrade: many/long zod issues clamp at derive time to 3 entries (GENERIC_ISSUES_CLAMP) with path+code+message all present and each truncated to the tighter per-issue budget, a visible (accurate, un-shrunk) totalIssues marker, and the response comfortably within budget (no emergency reclamp needed)", () => {
    const issues = Array.from({ length: 20 }, (_, i) => ({
      code: "too_small",
      minimum: 1,
      type: "string",
      inclusive: true,
      exact: false,
      path: [`field_${i}`, "nested", "deeply", i],
      message: "A very long backend-authored zod issue message that easily exceeds the sixty character budget, entry " + i,
    }));
    const err = mapBackendError(400, { error: { issues, name: "ZodError" } });
    expect(err.error.code).toBe("http_400");
    const detail = err.error.detail as
      | { issues: Array<{ path?: string; code?: string; message?: string }>; totalIssues: number }
      | undefined;
    expect(detail?.totalIssues).toBe(20);
    // Exact entry count: mirrors errors.ts's own GENERIC_ISSUES_CLAMP (not
    // imported -- same hand-mirrored-constant convention this file already
    // uses for ERROR_BUDGET_CHARS above).
    const GENERIC_ISSUES_CLAMP = 3;
    const GENERIC_ISSUE_ENTRY_CHAR_BUDGET = 40;
    expect(detail?.issues.length).toBe(GENERIC_ISSUES_CLAMP);
    for (const issue of detail?.issues ?? []) {
      expect(issue.path).toBeDefined();
      expect(issue.code).toBeDefined();
      expect(issue.message).toBeDefined();
      expect(issue.path!.length).toBeLessThanOrEqual(GENERIC_ISSUE_ENTRY_CHAR_BUDGET);
      expect(issue.code!.length).toBeLessThanOrEqual(GENERIC_ISSUE_ENTRY_CHAR_BUDGET);
      expect(issue.message!.length).toBeLessThanOrEqual(GENERIC_ISSUE_ENTRY_CHAR_BUDGET);
    }
    // Well under budget, not just under it -- a meaningfully tighter bound
    // than ERROR_BUDGET_CHARS so this test cannot pass by accident the way
    // the pre-fix version did.
    expect(serializeResult(err).length).toBeLessThan(1000);
  });

  // rc-v1-zod-degrade-details fix round (M1): the second, "stays on the
  // normal path" fixture the review asked for -- a handful of SHORT issues
  // that need no truncation at all, proving the derive-time summary is not
  // just a clamp mechanism but preserves short, realistic issues verbatim.
  // One message is deliberately longer than GENERIC_ISSUE_ENTRY_CHAR_BUDGET
  // so the per-entry clamp is still visibly exercised on the field that
  // needs it, while path/code (both short) pass through unclamped.
  it("generic degrade: a handful of short zod issues (fewer than GENERIC_ISSUES_CLAMP) stay on the normal path -- short fields pass through verbatim, one over-budget field is truncated at the tighter per-issue clamp, nothing is dropped", () => {
    const issues = [
      { code: "invalid_type", path: ["branchName"], message: "Expected string, received number (validation failed)" },
      { code: "too_small", path: ["prNumber"], message: "short" },
      { code: "invalid_type", path: ["result"], message: "Expected string, received object" },
    ];
    const err = mapBackendError(400, { error: { issues, name: "ZodError" } });
    expect(err.error.detail).toEqual({
      issues: [
        // 52-char message, over the 40-char per-issue budget: truncated
        // with the module's own "..." marker.
        { path: "branchName", code: "invalid_type", message: "Expected string, received number (val..." },
        // Short path/code/message: pass through verbatim, untouched.
        { path: "prNumber", code: "too_small", message: "short" },
        // 33-char message, under the 40-char budget: passes through
        // verbatim too.
        { path: "result", code: "invalid_type", message: "Expected string, received object" },
      ],
      totalIssues: 3,
    });
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  // rc-v1-zod-degrade-details fix round (L3, hostile-entries): a mix of
  // non-object issues (null, a number, a string, an array), issue objects
  // with unusable field values (path: null, message: {}), and ONE genuinely
  // informative issue whose own path mixes valid and invalid segments
  // (pins L4: invalid segments render as a visible '?' rather than being
  // silently filtered out, so a real 5-segment path cannot be misread as a
  // shorter one). Must not throw, must not emit any empty {} entries, and
  // the one valid issue must survive.
  it("generic degrade: hostile/malformed issue entries (null, number, string, array, unusable-field objects) never throw, never produce empty entries, and the one valid issue survives with visible '?' placeholders for its unusable path segments", () => {
    const issues = [
      null,
      5,
      "a string",
      ["array", "entry"],
      { path: null, message: {} },
      { path: [null, { a: 1 }, ["x"], "ok", 3], code: "invalid_type", message: "Expected string, received array" },
    ];
    expect(() => mapBackendError(400, { error: { issues, name: "ZodError" } })).not.toThrow();
    const err = mapBackendError(400, { error: { issues, name: "ZodError" } });
    const detail = err.error.detail as { issues: Array<Record<string, unknown>>; totalIssues: number } | undefined;
    expect(detail?.totalIssues).toBe(6);
    expect(detail?.issues).toEqual([
      { path: "?.?.?.ok.3", code: "invalid_type", message: "Expected string, received array" },
    ]);
    // No empty {} entries anywhere in the surfaced issues[].
    for (const issue of detail?.issues ?? []) {
      expect(Object.keys(issue).length).toBeGreaterThan(0);
    }
  });

  // rc-v1-zod-degrade-details fix round (L3): plain empty issues: [] must
  // not fabricate a misleading {issues: [], totalIssues: 0} summary (an
  // artificial 0 marker for a shape that never actually applied) -- it
  // falls through to the same object-passthrough branch as an
  // unrecognized `error` shape instead.
  it("generic degrade: issues: [] does not fabricate {issues: [], totalIssues: 0} (falls through to object passthrough instead)", () => {
    const err = mapBackendError(400, { error: { issues: [], name: "ZodError" } });
    expect(err.error.detail).not.toEqual({ issues: [], totalIssues: 0 });
    expect(err.error.detail).toEqual({ issues: [], name: "ZodError" });
  });

  // rc-v1-zod-degrade-details fix round (eviction-negative test): exactly
  // GENERIC_ISSUES_CLAMP (3) unusable entries precede the one valid issue.
  // A naive "slice to N by raw position, then filter" implementation would
  // evict the valid issue here (it sits at raw index 3, past the first 3
  // slots); this pins that it survives instead.
  it("generic degrade: a valid issue behind exactly GENERIC_ISSUES_CLAMP leading unusable entries is not evicted", () => {
    const issues = [null, "not an object", 42, { path: ["survivor"], code: "invalid_type", message: "ok" }];
    const err = mapBackendError(400, { error: { issues, name: "ZodError" } });
    expect(err.error.detail).toEqual({
      issues: [{ path: "survivor", code: "invalid_type", message: "ok" }],
      totalIssues: 4,
    });
  });

  // rc-v1-zod-degrade-details fix round (L6): the object-passthrough
  // branch (no recognizable issues[] array) must not leak a backend stack
  // trace. Fixture mirrors what was actually observed: internal file paths
  // and Prisma query metadata inside `stack`.
  it("generic degrade: the object-passthrough branch drops a `stack` key rather than leaking a backend stack trace", () => {
    const err = mapBackendError(500, {
      error: {
        code: "SOME_UPSTREAM_CODE",
        detail: "an upstream service rejected the request",
        stack:
          "Error: boom\n    at /app/backend/src/routes/tasks.ts:123:45\n    at PrismaClient.query (/app/node_modules/@prisma/client/index.js:99:1)",
      },
    });
    expect(err.error.detail).toEqual({
      code: "SOME_UPSTREAM_CODE",
      detail: "an upstream service rejected the request",
    });
    expect(err.error.detail).not.toHaveProperty("stack");
  });

  it("generic degrade: an OBJECT body.error with no recognizable issues[] array still surfaces something (the object itself, clamped) rather than staying completely silent", () => {
    const err = mapBackendError(400, {
      error: { code: "SOME_UPSTREAM_CODE", detail: "an upstream service rejected the request" },
    });
    expect(err.error.code).toBe("http_400");
    expect(err.error.detail).toEqual({
      code: "SOME_UPSTREAM_CODE",
      detail: "an upstream service rejected the request",
    });
  });

  it("generic degrade: a top-level body.details still takes precedence over an object body.error (existing details-passthrough behavior is unaffected)", () => {
    const err = mapBackendError(400, {
      error: { issues: [{ code: "invalid_type", path: ["x"], message: "should not be used" }] },
      message: "Validation failed",
      details: { reason: "top-level details wins" },
    });
    expect(err.error.detail).toEqual({ reason: "top-level details wins" });
  });

  // Every catalog + degrade fixture above stays within budget on its own,
  // not just the deliberately worst-case one.
  it("every catalog entry constructed in this file stays within the error budget", () => {
    const fixtures = [
      mapBackendError(403, { error: "forbidden", message: "You do not hold a claim on this task. Call task_start to claim it before task_finish." }),
      mapBackendError(409, { error: "already_claimed", message: "You already hold an active claim." }),
      mapBackendError(400, { error: "cross_repo_pr_rejected", message: "PR points at other/repo." }),
      mapBackendError(403, { error: "pr_author_mismatch", message: "PR #7 was created by someone else." }),
      mapBackendError(403, { error: "forbidden", message: "Only team admins can force a transition" }),
      mapBackendError(409, { error: "conflict", message: "Task must be open and unclaimed to respec" }),
      mapBackendError(422, {
        error: "low_confidence",
        message: "Task does not meet confidence threshold for agent claiming",
        details: { score: 35, threshold: 60, missing: ["acceptanceCriteria", "agentPrompt"] },
      }),
      resultMustBePlainStringError(),
      resultMustBePlainStringError("tasks_update"),
      projectAddressingConflictError("task_create"),
      projectAddressingConflictError("task_create", "neither_provided"),
      projectAddressingConflictError("task_create", "project_and_projectId"),
      projectAddressingConflictError("task_create", "project_and_projectSlug"),
      unknownProjectSlugError("does-not-exist", "task_create"),
    ];
    for (const fixture of fixtures) {
      expect(serializeResult(fixture).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
    }
  });
});

// ── 10. rc-v1-C006: project_addressing_conflict / unknown_project_slug ──────
//
// Both are client-side-only (raised directly by tools.ts's task_create /
// project_tasks handlers, never by mapBackendError), same pattern as
// resultMustBePlainStringError above.
describe("projectAddressingConflictError / unknownProjectSlugError", () => {
  it("projectAddressingConflictError names the calling verb as its own corrective and carries the aggregate budget invariant", () => {
    const err = projectAddressingConflictError("task_create");
    expect(err.error.code).toBe("project_addressing_conflict");
    expect(err.error.allowedNext).toEqual(["task_create"]);
    expect(err.error.recipe).toContain("task_create");
    assertAllowedNextRegistered(err, registeredVerbNames());
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  // NOTE: no real tools.ts call site ever invokes projectAddressingConflictError
  // with "project_tasks" as `verb` -- project_tasks (tools.ts) takes a single
  // polymorphic `project` param (slug-or-UUID), never a projectId/projectSlug
  // pair, so the "both provided" / "neither provided" conflict this builder
  // exists for can never actually arise on that verb. This test exercises
  // the builder's own `verb` PARAMETERIZATION in isolation (any string
  // flows through to recipe/allowedNext unchanged), not a real project_tasks
  // code path -- kept as a parameterization-only regression pin, not
  // evidence the error is reachable from project_tasks (rc-v1-C006 round-2
  // review, LOW).
  it("projectAddressingConflictError('project_tasks') names project_tasks instead (builder parameterization only, not a real project_tasks code path)", () => {
    const err = projectAddressingConflictError("project_tasks");
    expect(err.error.allowedNext).toEqual(["project_tasks"]);
    expect(err.error.recipe).toContain("project_tasks");
  });

  // rc-v1-C007: projects_list is legacy-gated now (pruned from the default
  // registration). This entry's real call sites (task_create, project_tasks)
  // both stay default-registered, so `allowedNext` no longer names
  // projects_list unconditionally (it would violate "allowedNext lists only
  // verb names the caller can call immediately" for a default-mode caller);
  // `recipe` still mentions it as the AGENT_TASKS_MCP_LEGACY=1 option,
  // alongside the always-available "ask the operator" fallback.
  it('projectAddressingConflictError(verb, "neither_provided") mentions projects_list in the recipe as the legacy-flag option, but does not put it in allowedNext, distinct from the default "both_provided" wording', () => {
    const err = projectAddressingConflictError("task_create", "neither_provided");
    expect(err.error.code).toBe("project_addressing_conflict");
    expect(err.error.message).toMatch(/none of project, projectId, or projectSlug/i);
    expect(err.error.recipe).toContain("projects_list");
    expect(err.error.recipe).toContain("AGENT_TASKS_MCP_LEGACY=1");
    expect(err.error.allowedNext).toEqual(["task_create"]);
    assertAllowedNextRegistered(err, registeredVerbNames());
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  it('projectAddressingConflictError defaults to "both_provided" wording when reason is omitted (backward-compatible call shape)', () => {
    const withDefault = projectAddressingConflictError("task_create");
    const explicit = projectAddressingConflictError("task_create", "both_provided");
    expect(withDefault).toEqual(explicit);
    expect(withDefault.error.message).toMatch(/both provided/i);
  });

  // task_create's unified `project` field (mirrors project_tasks's own):
  // conflicting with EITHER projectId or projectSlug is its own reason, so
  // the message names the two fields that actually collided.
  it('projectAddressingConflictError(verb, "project_and_projectId") names project and projectId in message and recipe', () => {
    const err = projectAddressingConflictError("task_create", "project_and_projectId");
    expect(err.error.code).toBe("project_addressing_conflict");
    expect(err.error.message).toBe("project and projectId were both provided; pass exactly one");
    expect(err.error.recipe).toBe("resubmit task_create with only one of project or projectId");
    expect(err.error.allowedNext).toEqual(["task_create"]);
    assertAllowedNextRegistered(err, registeredVerbNames());
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  it('projectAddressingConflictError(verb, "project_and_projectSlug") names project and projectSlug in message and recipe', () => {
    const err = projectAddressingConflictError("task_create", "project_and_projectSlug");
    expect(err.error.code).toBe("project_addressing_conflict");
    expect(err.error.message).toBe("project and projectSlug were both provided; pass exactly one");
    expect(err.error.recipe).toBe("resubmit task_create with only one of project or projectSlug");
    expect(err.error.allowedNext).toEqual(["task_create"]);
    assertAllowedNextRegistered(err, registeredVerbNames());
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  it("unknownProjectSlugError mentions projects_list in the recipe as the legacy-flag option, and includes only the calling verb in allowedNext", () => {
    const err = unknownProjectSlugError("no-such-slug", "task_create");
    expect(err.error.code).toBe("unknown_project_slug");
    expect(err.error.message).toContain("no-such-slug");
    expect(err.error.recipe).toContain("projects_list");
    expect(err.error.recipe).toContain("AGENT_TASKS_MCP_LEGACY=1");
    expect(err.error.allowedNext).toEqual(["task_create"]);
    assertAllowedNextRegistered(err, registeredVerbNames());
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  it("unknownProjectSlugError('project_tasks') names project_tasks in allowedNext instead of task_create", () => {
    const err = unknownProjectSlugError("no-such-slug", "project_tasks");
    expect(err.error.allowedNext).toEqual(["project_tasks"]);
  });

  it("unknownProjectSlugError stays within budget even for a pathologically long slug", () => {
    const err = unknownProjectSlugError("x".repeat(5000), "task_create");
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });
});

// ── 8. task_finish result plain-string guard ────────────────────────────────
describe("resultMustBePlainStringError / looksLikeStructuredWrapper", () => {
  it("detects an XML-tag-wrapped string", () => {
    expect(looksLikeStructuredWrapper("<result>done</result>")).toBe(true);
  });

  it("detects whole-string JSON (object or array)", () => {
    expect(looksLikeStructuredWrapper('{"result":"done"}')).toBe(true);
    expect(looksLikeStructuredWrapper('["done"]')).toBe(true);
  });

  it("does not flag plain prose that merely contains an angle bracket or a brace", () => {
    expect(looksLikeStructuredWrapper("fixed the <Foo> component")).toBe(false);
    expect(looksLikeStructuredWrapper("see {this} note for context")).toBe(false);
  });

  it("does not flag ordinary markdown/prose", () => {
    expect(looksLikeStructuredWrapper("Implemented the feature and added tests.")).toBe(false);
  });

  it("does not flag an empty string", () => {
    expect(looksLikeStructuredWrapper("")).toBe(false);
    expect(looksLikeStructuredWrapper("   ")).toBe(false);
  });

  // rc-v1-C005 round 2 review, finding #1 (MEDIUM): TAG_PAIR_PATTERN's lazy,
  // backtracking-capable inner match can blow up combinatorially on a long,
  // pathological string with many unmatched '<' characters -- measured at
  // ~18.4s scanning a single 400k-char adversarial string through the raw
  // regex before the TAG_SCAN_CHAR_LIMIT guard was added. tools.ts's
  // task_finish and tasks_update both cap `result` at 5000 chars today, but
  // this is a guard-cost test on looksLikeStructuredWrapper itself
  // (independent of any caller's own cap), so a future uncapped caller can
  // never reintroduce the stall unnoticed.
  it("stays fast on a 400k-char adversarial string with no closing tags (guard-cost regression pin for the TAG_PAIR_PATTERN backtracking blowup)", () => {
    const adversarial = "<a ".repeat(133_333).slice(0, 400_000);
    const start = performance.now();
    const result = looksLikeStructuredWrapper(adversarial);
    const elapsed = performance.now() - start;
    expect(result).toBe(false);
    expect(elapsed).toBeLessThan(250);
  });

  it("resultMustBePlainStringError names task_finish as the concrete corrective call by default", () => {
    const err = resultMustBePlainStringError();
    expect(err.error.code).toBe("result_not_plain_string");
    expect(err.error.allowedNext).toEqual(["task_finish"]);
    expect(err.error.recipe).toContain("task_finish");
    assertAllowedNextRegistered(err, registeredVerbNames());
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  it("resultMustBePlainStringError('tasks_update') names tasks_update instead (rc-v1-C005 review round 1, finding #6: tasks_update accepts result but used to skip this guard)", () => {
    const err = resultMustBePlainStringError("tasks_update");
    expect(err.error.code).toBe("result_not_plain_string");
    expect(err.error.allowedNext).toEqual(["tasks_update"]);
    expect(err.error.recipe).toContain("tasks_update");
    expect(err.error.recipe).not.toContain("task_finish");
    // rc-v1-C007: tasks_update is legacy-only now (pruned from the default
    // registration); this builder is only ever called with "tasks_update"
    // from tasks_update's own handler (only reachable under
    // AGENT_TASKS_MCP_LEGACY=1), so the consistency assert runs against the
    // legacy-mode registered set, same reasoning as the precondition_failed
    // it.each loop above.
    assertAllowedNextRegistered(err, legacyRegisteredVerbNames());
    expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
  });

  // ── rc-v1-C005 review round 1, finding #5: looksLikeStructuredWrapper's
  // boundary was too narrow (missed several common LLM mistakes) AND too
  // wide in one spot (flagged a purely inline formatting tag). These tests
  // pin the NEW detections, the fixed false positive, and the boundary this
  // widening deliberately still does NOT cover (negative space, documented
  // rather than silently absent). ─────────────────────────────────────────
  describe("boundary widening: new detections", () => {
    it("detects two sibling top-level tag pairs (not just a single whole-string wrap)", () => {
      expect(looksLikeStructuredWrapper("<a>x</a><b>y</b>")).toBe(true);
    });

    it("detects a leading tag pair followed by trailing prose", () => {
      expect(looksLikeStructuredWrapper("<result>done</result> plus some trailing notes.")).toBe(true);
    });

    it("detects leading prose followed by a trailing tag pair", () => {
      expect(looksLikeStructuredWrapper("Notes: <result>done</result>")).toBe(true);
    });

    it("detects a fenced code block even when prefaced by prose", () => {
      expect(looksLikeStructuredWrapper('Here is the result:\n```json\n{"ok":true}\n```')).toBe(true);
    });

    it("detects a fenced code block that opens the whole string", () => {
      expect(looksLikeStructuredWrapper("```\nsome code\n```")).toBe(true);
    });

    it("detects an <?xml preamble", () => {
      expect(looksLikeStructuredWrapper('<?xml version="1.0"?><result>done</result>')).toBe(true);
    });
  });

  describe("boundary widening: fixed false positive", () => {
    it("a purely inline formatting tag pair filling the whole string is legitimate prose, not a structured wrapper (was a false positive before this fix)", () => {
      expect(looksLikeStructuredWrapper("<b>Done</b>")).toBe(false);
    });

    it("a lone inline formatting tag pair with surrounding prose is legitimate prose regardless of position", () => {
      expect(looksLikeStructuredWrapper("<b>Warning:</b> this needs review before merging.")).toBe(false);
      expect(looksLikeStructuredWrapper("This change is <em>not</em> backwards compatible.")).toBe(false);
    });
  });

  describe("boundary widening: deliberately-uncovered shapes (negative space, documented not accidental)", () => {
    it("a non-inline tag pair embedded mid-sentence with prose on both sides is NOT flagged (indistinguishable from quoting a tag-like token in prose)", () => {
      expect(looksLikeStructuredWrapper("I noted that <status>done</status> in the report.")).toBe(false);
    });

    it("multiple inline-formatting tag pairs ARE flagged, even though each pair alone would be legitimate (the single-lone-pair allowance is deliberately narrow)", () => {
      expect(looksLikeStructuredWrapper("This is <b>bold</b> and this is <i>italic</i> text.")).toBe(true);
    });
  });
});

// ── Wire-format consistency ──────────────────────────────────────────────
//
// wrap() (tools.ts) throws `new Error(serializeTeachingError(...))`, and
// server.ts's tool-call catch block puts `err.message` straight into the
// isError text block, UNCHANGED — it never re-serializes. So the text a
// caller actually sees is exactly serializeTeachingError's output, and this
// must equal what serializeResult (server.ts's own success-path serializer)
// would have produced for the same object, or the two paths silently
// diverge in format. Asserted directly rather than by import (see
// errors.ts's own comment on serializeTeachingError for why it does not
// import serializeResult from server.ts).
describe("serializeTeachingError matches server.ts's serializeResult exactly", () => {
  it("for a representative sample of catalog and degrade fixtures", () => {
    const samples: TeachingError[] = [
      mapBackendError(403, {
        error: "forbidden",
        message: "You do not hold a claim on this task. Call task_start to claim it before task_finish.",
      }),
      mapBackendError(409, { error: "already_claimed", message: "..." }),
      mapBackendError(422, { error: "precondition_failed", failed: [{ rule: "ciGreen", message: "x" }] }),
      mapBackendError(500, { error: "internal_error", message: "boom" }),
      resultMustBePlainStringError(),
      // low_confidence, carrying its own score/threshold/missing[] detail
      // shape (distinct from precondition_failed's failed[] shape above).
      mapBackendError(422, {
        error: "low_confidence",
        message: "Task does not meet confidence threshold for agent claiming",
        details: { score: 35, threshold: 60, missing: ["acceptanceCriteria", "agentPrompt"] },
      }),
      // A degrade-with-detail sample big enough to trip the aggregate
      // budget's harder reclamp (see the "response budget invariant" tests
      // below): the two serializers must stay in lockstep on the DEGRADED
      // shape too, not just the common case.
      mapBackendError(400, {
        error: "x",
        message: "M".repeat(300),
        details: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, "v".repeat(500)])),
      }),
    ];
    for (const sample of samples) {
      expect(serializeTeachingError(sample)).toBe(serializeResult(sample));
    }
  });
});

// ── Response budget invariant (rc-v1-C005 round 2 review, structural
// finding): buildTeachingError's own per-field clamps bound a single field,
// never their sum. enforceErrorBudget (errors.ts) is the aggregate backstop:
// re-measure the whole serialized object, re-clamp `detail` harder if it is
// still over budget, and, only if that is still not enough, replace `detail`
// with a small visible summary rather than a silent or misleading drop.
// This fuzzes a handful of adversarial body shapes through the real
// mapBackendError entry point (not the internal helpers directly) and pins
// the one thing that must ALWAYS hold regardless of shape: the serialized
// size never exceeds the budget. ────────────────────────────────────────────
describe("response budget invariant: adversarial input", () => {
  const adversarialBodies: Array<{ label: string; status: number; body: unknown }> = [
    {
      label: "huge details object (2000 keys, 500-char values)",
      status: 500,
      body: {
        error: "x",
        message: "m",
        details: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, "v".repeat(500)])),
      },
    },
    {
      label: "single huge string detail value (200k chars)",
      status: 500,
      body: { error: "x", message: "m", details: { blob: "z".repeat(200_000) } },
    },
    {
      label: "huge array of huge strings (5000 x 500 chars)",
      status: 500,
      body: {
        error: "x",
        message: "m",
        details: { items: Array.from({ length: 5000 }, () => "y".repeat(500)) },
      },
    },
    {
      label: "huge key NAMES (20 keys, 2000-char names)",
      status: 500,
      body: {
        error: "x",
        message: "m",
        details: Object.fromEntries(Array.from({ length: 20 }, (_, i) => ["k".repeat(2000) + i, "short"])),
      },
    },
    {
      label: "deeply nested chain (well beyond GENERIC_DETAIL_MAX_DEPTH)",
      status: 500,
      body: {
        error: "x",
        message: "m",
        details: Array.from({ length: 20 }, () => 0).reduce((acc: unknown) => ({ next: acc }), { leaf: "bottom" }),
      },
    },
    {
      label: "pathological message alone (1,000,000 chars, no details)",
      status: 400,
      body: { error: "bad", message: "x".repeat(1_000_000) },
    },
    {
      label: "max-length message combined with a huge-keys details object",
      status: 400,
      body: {
        error: "x",
        message: "M".repeat(1000),
        details: Object.fromEntries(
          Array.from({ length: 2000 }, (_, i) => [`some_fairly_long_field_name_${i}`, "v".repeat(500)]),
        ),
      },
    },
    {
      label: "precondition_failed, 12 max-length rule/message/error entries",
      status: 422,
      body: {
        error: "precondition_failed",
        message: "x".repeat(400),
        failed: Array.from({ length: 12 }, (_, i) => ({
          rule: `r${i}`.repeat(20),
          message: "m".repeat(400),
          error: "e".repeat(400),
        })),
      },
    },
  ];

  it.each(adversarialBodies)("$label: serialized response never exceeds ERROR_BUDGET_CHARS", ({ status, body }) => {
    const err = mapBackendError(status, body, "task_finish");
    const serialized = serializeResult(err);
    expect(serialized.length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
    // code/message/recipe/allowedNext are never sacrificed to hold the
    // invariant -- only `detail` is ever degraded.
    expect(typeof err.error.code).toBe("string");
    expect(err.error.code.length).toBeGreaterThan(0);
    expect(Array.isArray(err.error.allowedNext)).toBe(true);
  });

  it("a wide-and-deep nested object (10-way branching, 4 levels) forces the full omission fallback, with a visible marker, and still stays within budget", () => {
    function buildWide(depth: number): unknown {
      if (depth === 0) return "leafvalue".repeat(10);
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < 10; i++) {
        obj[`key_level${depth}_index${i}_${"pad".repeat(10)}`] = buildWide(depth - 1);
      }
      return obj;
    }
    const err = mapBackendError(400, { error: "x", message: "M".repeat(300), details: buildWide(4) as Record<string, unknown> });
    const serialized = serializeResult(err);
    expect(serialized.length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
    expect(err.error.detail?.omitted).toBe(true);
    expect(err.error.detail?.reason).toBe("detail exceeded the error budget");
  });

  // Task 18e54531 (PR #444 review residual #1): ERROR_BUDGET_CHARS used to
  // be a "hard ceiling" in name only -- enforceErrorBudget only ever
  // degraded `detail`, so an escape-heavy `message` could still blow the
  // wire budget even with an EMPTY `detail`. JSON.stringify expands a
  // JSON-unescaped control character (U+0001, no short \n/\t/\r/\b/\f
  // escape exists for it) into the 6-char backslash-u-0001 form, so a message
  // clamped to MESSAGE_CHAR_BUDGET=300 CODEPOINTS by buildTeachingError
  // can still cost up to ~6x that on the wire. Measured on this checkout
  // BEFORE this fix (trimMessageForBudget, errors.ts): a 1000-codepoint
  // message of pure U+0001 characters serialized to 1877 wire chars for a
  // not_claimed entry with NO detail at all, and 2261 wire chars for an
  // already_claimed entry additionally carrying an activeClaim detail --
  // both far over ERROR_BUDGET_CHARS (1200). AFTER this fix, both cases
  // are pinned below to actually respect the budget.
  describe("escape-aware message trim: true wire-format ceiling (task 18e54531)", () => {
    // String.fromCharCode(1) (not a literal control character in source) for
    // U+0001 (SOH): the character JSON.stringify has no short escape for
    // (unlike \n/\t/\r/\b/\f), so it always costs the full 6-char \uXXXX
    // form -- the worst-case escape expansion this test pins.
    const controlHeavyMessage = (prefix: string) => `${prefix}${String.fromCharCode(1).repeat(1000)}`;

    it("not_claimed, no detail: an escape-heavy message alone still respects ERROR_BUDGET_CHARS", () => {
      const err = mapBackendError(403, {
        error: "forbidden",
        message: controlHeavyMessage("You do not hold a claim on this task: "),
      });
      const serialized = serializeResult(err);
      expect(serialized.length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
      // code/recipe/allowedNext stay whole; only `message` was shortened.
      expect(err.error.code).toBe("not_claimed");
      expect(err.error.recipe).toBe("call task_start to claim this task first");
      expect(err.error.allowedNext).toEqual(["task_start"]);
      // Fix-round regression pin (task 18e54531 review): enforceErrorBudget
      // used to fabricate a `detail: { omitted: true, ... }` object even on
      // entries -- like this one -- that never had a `detail` to begin
      // with, once the total needed shortening for any reason (here, the
      // escape-heavy `message`). not_claimed never sets `detail`, so it
      // must stay absent even after the message-trim path runs.
      expect(err.error.detail).toBeUndefined();
    });

    it("already_claimed + activeClaim detail: an escape-heavy message combined with a real detail payload still respects ERROR_BUDGET_CHARS", () => {
      const err = mapBackendError(409, {
        error: "already_claimed",
        message: controlHeavyMessage("already claimed: "),
        activeClaim: { taskId: "t-1", title: "x".repeat(50), role: "author" },
      });
      const serialized = serializeResult(err);
      expect(serialized.length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
      expect(err.error.code).toBe("already_claimed");
    });

    it("the trim leaves a visible truncation marker and actually shrinks the message field below its own MESSAGE_CHAR_BUDGET clamp", () => {
      const err = mapBackendError(403, {
        error: "forbidden",
        message: controlHeavyMessage("You do not hold a claim on this task: "),
      });
      expect(err.error.message.endsWith("...")).toBe(true);
      // Trimmed well below the pre-trim 300-codepoint MESSAGE_CHAR_BUDGET
      // clamp, since almost every surviving codepoint costs 6 wire chars.
      expect(Array.from(err.error.message).length).toBeLessThan(300);
    });

    it("an ordinary (non-escape-heavy) long message is unaffected: still fits under the field clamp and the trim never fires", () => {
      const err = mapBackendError(403, {
        error: "forbidden",
        message: `You do not hold a claim on this task. ${"ordinary prose. ".repeat(30)}`,
      });
      // Plain ASCII prose costs 1 wire char per JS char, so
      // MESSAGE_CHAR_BUDGET's own field clamp (not the escape-aware trim)
      // is what bounds it here -- exactly the pre-existing behavior.
      expect(Array.from(err.error.message).length).toBe(300);
      expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
    });
  });

  // Fix-round finding (task 18e54531 review, MEDIUM "silent envelope-floor
  // assumption"): trimMessageForBudget's own binary search starts `best`
  // at `""` and only ever raises it -- it never actually CHECKS that an
  // empty message fits. The real safety net is enforceErrorBudget's own
  // "code/recipe/allowedNext never touched" assumption, which in turn
  // rests on CODE_CHAR_BUDGET and RECIPE_CHAR_BUDGET staying small enough
  // that code+recipe+allowedNext+(minimized-or-absent detail) always
  // leaves room for at least an empty message. Nothing enforced that
  // assumption before this fix-round: reviewer-demonstrated repro (on the
  // pre-fix code, where `code`'s own clamp was DETAIL_ENTRY_CHAR_BUDGET,
  // shared with unrelated detail-sizing concerns) raising that shared
  // constant to 250 produced a silent 1701-char response, over
  // ERROR_BUDGET_CHARS with no visible sign anything was wrong. This
  // block covers the two-part fix: (a) `code` now has its own
  // CODE_CHAR_BUDGET constant (see errors.ts), decoupled from
  // DETAIL_ENTRY_CHAR_BUDGET, so a future detail-sizing change can no
  // longer silently widen it; (b) an explicit "does the floor actually
  // hold" test for the worst real catalog entry; (c) a direct test of
  // enforceErrorBudget's own fallback for the case where the floor does
  // NOT hold (ERROR_BUDGET_OVERFLOW_CODE).
  describe("envelope floor: code/recipe/allowedNext leave room for an empty message (task 18e54531 fix-round)", () => {
    it("already_claimed with an escape-heavy activeClaim (the worst real catalog entry): serialized with message forced to '' still respects ERROR_BUDGET_CHARS", () => {
      const err = mapBackendError(409, {
        error: "already_claimed",
        message: "will be forced to empty below; its own content does not matter here",
        activeClaim: {
          taskId: String.fromCharCode(1).repeat(100),
          title: String.fromCharCode(1).repeat(100),
          role: String.fromCharCode(1).repeat(100),
        },
      });
      // Every activeClaim field is escape-heavy (pure U+0001) so each
      // clamps to DETAIL_ENTRY_CHAR_BUDGET (60) codepoints but costs up to
      // 6x that on the wire -- the worst-case `detail` this catalog entry
      // can actually produce, combined with ALREADY_CLAIMED_RECIPE (the
      // longest recipe in the catalog) and a 4-verb allowedNext.
      const floor = serializeTeachingError({ ...err, error: { ...err.error, message: "" } });
      expect(floor.length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
    });

    it("generic degrade with an escape-heavy backend code: code stays within its own CODE_CHAR_BUDGET clamp (not the ERROR_BUDGET_OVERFLOW_CODE fallback), and the envelope with message forced to '' respects ERROR_BUDGET_CHARS", () => {
      // 200 codepoints of pure U+0001, clamped down to CODE_CHAR_BUDGET (60
      // codepoints) by genericDegrade -- the escape-heaviest `code` this
      // module can actually produce today.
      const escapeHeavyCode = String.fromCharCode(1).repeat(200);
      const err = mapBackendError(418, { error: escapeHeavyCode, message: "short, ordinary message" });
      // If CODE_CHAR_BUDGET is ever raised without re-checking this floor,
      // `code` here silently stops being the real (escape-clamped) backend
      // code and instead becomes the ERROR_BUDGET_OVERFLOW_CODE fallback
      // marker (enforceErrorBudget's own emergency path, triggered because
      // the escape-expanded `code` alone blew the budget before message
      // trimming could help) -- this is the assertion that catches that
      // regression, distinct from (and stricter than) the wire-size check
      // below, which the fallback marker would keep passing on its own.
      expect(err.error.code).not.toBe("error_budget_overflow");
      expect(Array.from(err.error.code).length).toBeLessThanOrEqual(60);
      const floor = serializeTeachingError({ ...err, error: { ...err.error, message: "" } });
      expect(floor.length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
    });

    it("enforceErrorBudget's ERROR_BUDGET_OVERFLOW_CODE fallback: when a synthetic envelope's own code+recipe already exceed ERROR_BUDGET_CHARS with an empty message and no detail, code is replaced with the visible marker instead of silently returning an over-budget response", () => {
      // Directly exercises the exported enforceErrorBudget with a
      // hand-built TeachingError, since no real catalog entry's own
      // code/recipe/allowedNext get anywhere close to ERROR_BUDGET_CHARS
      // today (see the two tests above) -- this is the "not achievable by
      // any catalog entry today" case the file header and
      // ERROR_BUDGET_OVERFLOW_CODE's own comment both describe.
      const synthetic: TeachingError = {
        ok: false,
        error: {
          code: "x".repeat(50),
          message: "y".repeat(2000),
          recipe: "z".repeat(2000),
          allowedNext: ["task_start"],
        },
      };
      const result = enforceErrorBudget(synthetic);
      expect(result.error.code).toBe("error_budget_overflow");
      // `message` was still trimmed all the way down first (the normal
      // last-resort step ran before the fallback marker kicked in) --
      // the fallback is reached only because code+recipe alone (100
      // chars total) plus JSON overhead still would not have been the
      // problem here; recipe (2000 chars, unclamped by this direct call
      // since RECIPE_CHAR_BUDGET is only applied in buildTeachingError,
      // not enforceErrorBudget) is what is actually blowing the budget,
      // demonstrating the fallback fires regardless of WHICH field is
      // responsible.
      expect(result.error.message).toBe("");
    });
  });

  // Task 18e54531 (PR #444 review residual #2): clamp() used to slice on
  // UTF-16 code units (String.prototype.slice), which can split a
  // surrogate pair in half. Every astral character (e.g. an emoji) is one
  // Unicode codepoint encoded as a high+low surrogate PAIR in UTF-16; a
  // code-unit slice landing between the two halves leaves a lone,
  // unpaired high surrogate at the tail. The resulting JS string is still
  // "well-formed" from JSON.stringify's point of view (JSON.stringify
  // happily escapes a lone surrogate as \udXXX), but a strict UTF-8
  // re-encoder downstream (Buffer.from(str, "utf-8"), or any real UTF-8
  // encoder) cannot represent an unpaired surrogate and replaces it with
  // U+FFFD, silently corrupting the value. clamp() is now codepoint-safe
  // (Array.from groups a surrogate pair into one iteration step), which
  // fixes exactly this: a SURROGATE-PAIR split. It does NOT guarantee
  // every clamp lands on a grapheme-CLUSTER boundary (a base+combining-mark
  // or ZWJ sequence spanning multiple codepoints could still be split
  // mid-cluster) -- that would need Intl.Segmenter, out of scope here
  // since the reported failure is specifically a split surrogate pair
  // (one codepoint), not a split grapheme cluster.
  describe("clamp is surrogate-safe: codepoint-based truncation (task 18e54531)", () => {
    it("a 100-emoji activeClaim.title clamps to DETAIL_ENTRY_CHAR_BUDGET without leaving a lone surrogate, and round-trips through a strict UTF-8 re-encode", () => {
      const emojiTitle = "\u{1F600}".repeat(100); // 100 codepoints, 200 UTF-16 code units
      const err = mapBackendError(409, {
        error: "already_claimed",
        message: "You already hold an active claim. Call task_finish or task_abandon on it.",
        activeClaim: { taskId: "t-1", title: emojiTitle, role: "author" },
      });
      const activeClaim = err.error.detail?.activeClaim as { title?: string } | undefined;
      expect(activeClaim?.title).toBeDefined();
      const title = activeClaim!.title!;
      // Truncated: 100 emoji (100 codepoints) exceeds
      // DETAIL_ENTRY_CHAR_BUDGET (60 codepoints).
      expect(title.endsWith("...")).toBe(true);
      const beforeMarker = title.slice(0, title.length - 3);
      const lastCharCode = beforeMarker.charCodeAt(beforeMarker.length - 1);
      const isLoneHighSurrogate = lastCharCode >= 0xd800 && lastCharCode <= 0xdbff;
      expect(isLoneHighSurrogate).toBe(false);
      // A lone surrogate would still round-trip through JSON.stringify/
      // JSON.parse (JS strings are UTF-16 with lone surrogates allowed),
      // so that alone would NOT catch the bug -- a strict UTF-8 re-encode
      // is the actual failure mode this guards against.
      expect(Buffer.from(title, "utf-8").toString("utf-8")).toBe(title);
      expect(serializeResult(err).length).toBeLessThanOrEqual(ERROR_BUDGET_CHARS);
    });

    it("an all-emoji message clamps to MESSAGE_CHAR_BUDGET without leaving a lone surrogate", () => {
      const emojiMessage = "\u{1F600}".repeat(500); // 500 codepoints, 1000 UTF-16 code units
      const err = mapBackendError(418, { error: "teapot_code", message: emojiMessage });
      const msg = err.error.message;
      expect(msg.endsWith("...")).toBe(true);
      const beforeMarker = msg.slice(0, msg.length - 3);
      const lastCharCode = beforeMarker.charCodeAt(beforeMarker.length - 1);
      expect(lastCharCode >= 0xd800 && lastCharCode <= 0xdbff).toBe(false);
      expect(Buffer.from(msg, "utf-8").toString("utf-8")).toBe(msg);
    });

    it("a message shorter than the codepoint budget in codepoints but longer in code units (all-astral) is left untouched, not truncated", () => {
      // 250 emoji = 250 codepoints (under MESSAGE_CHAR_BUDGET=300) but 500
      // UTF-16 code units (over 300) -- a naive `value.length > maxChars`
      // check on code units would wrongly truncate this.
      const emojiMessage = "\u{1F600}".repeat(250);
      const err = mapBackendError(418, { error: "teapot_code", message: emojiMessage });
      expect(err.error.message).toBe(emojiMessage);
      expect(err.error.message.endsWith("...")).toBe(false);
    });
  });
});

// Task 18e54531 (PR #444 review residual #3): allowedNext gained a verb
// (already_claimed's `tasks_get`, M3 follow-up) the recipe prose never
// names, in tension with docs/response-contract-v1.md's "recipe MUST name
// the concrete corrective call". The doc now precises the actual
// invariant: allowedNext is a SUPERSET of the verb(s) recipe names, never
// a mismatched or narrower set -- every verb recipe names must appear in
// that entry's own allowedNext, but allowedNext may carry additional
// discovery verbs recipe never names (see docs/response-contract-v1.md's
// "Error shape (block tier)" section and errors.ts's file-header comment
// on `allowedNext`). This walks every catalog entry (docs/
// response-contract-v1.md's "Catalog seed" list) and enforces exactly
// that direction of the invariant.
describe("recipe-vs-allowedNext coherence guard (catalog-wide, task 18e54531)", () => {
  // Verb vocabulary the scanner checks recipe text against: every verb
  // name any catalog entry could ever put in allowedNext, i.e. the union
  // of the default-registered set and the legacy-only set (tasks_transition
  // / tasks_update / tasks_claim -- named via a dynamic verbContext/
  // retryVerb interpolation, always also present in that same entry's own
  // allowedNext by construction -- and projects_list itself, legacy-only
  // since rc-v1-C007). Fix-round finding (task 18e54531 review, LOW): this
  // used to filter "projects_list" out of the vocabulary entirely (a
  // blanket exclusion covering every fixture at once), rather than scoping
  // the one legitimate exception (a legacy-gated verb named only as a
  // conditional aside -- see the file header's/doc's own "allowedNext"
  // exception this fix-round added) to just the two fixtures it actually
  // applies to. projects_list is back in the full vocabulary here; each
  // fixture below instead opts into its own narrow exception via
  // `allowedRecipeOnlyVerbs` (see project_addressing_conflict
  // (neither_provided) and unknown_project_slug below), so scanning for
  // "projects_list" on any OTHER, unrelated fixture still catches a
  // mistake (see the drift/scoping probe this fix-round added covering
  // that case).
  const VERB_VOCAB = Array.from(new Set([...registeredVerbNames(), ...legacyRegisteredVerbNames()]));

  // Anchors on identifier boundaries, not `\b`: verb names are snake_case
  // (letters/digits/underscore only), and `\b` does NOT treat `_` as a
  // boundary character, so a plain `\b` pattern (or the previous
  // plain-substring `recipe.includes(verb)`) would let a SHORTER verb name
  // match as a false "named" hit inside a LONGER verb name that happens to
  // share its prefix -- e.g. "projects_get" matching inside
  // "projects_get_effective_gates" (both are registered verb names; no
  // catalog entry mentions either today, but the collision is latent and
  // would silently mis-scan the day one does). The lookaround here treats
  // any letter/digit/underscore immediately before or after a candidate
  // match as disqualifying, closing that gap. This guard checks MENTION
  // (does the recipe's prose contain this exact verb token as a whole
  // identifier), not INTENT (whether the prose is actually recommending it
  // as a corrective call, versus, say, naming it only in a parenthetical
  // aside) -- see the `allowedRecipeOnlyVerbs` per-fixture escape hatch
  // below for how the intent gap is handled instead.
  function verbsNamedInRecipe(recipe: string): string[] {
    return VERB_VOCAB.filter((verb) => new RegExp(`(?<![A-Za-z0-9_])${verb}(?![A-Za-z0-9_])`).test(recipe));
  }

  const catalogFixtures: Array<{ label: string; err: TeachingError; allowedRecipeOnlyVerbs?: string[] }> = [
    {
      label: "not_claimed",
      err: mapBackendError(403, {
        error: "forbidden",
        message: "You do not hold a claim on this task. Call task_start to claim it first.",
      }),
    },
    {
      label: "already_claimed",
      err: mapBackendError(409, {
        error: "already_claimed",
        message: "You already hold an active claim.",
        activeClaim: { taskId: "t1", title: "x", role: "author" },
      }),
    },
    {
      label: "precondition_failed (needsSubmitPr branch)",
      err: mapBackendError(
        422,
        { error: "precondition_failed", message: "gate not satisfied", failed: [{ rule: "branchPresent" }] },
        "task_finish",
      ),
    },
    {
      label: "precondition_failed (wait-for-gate branch)",
      err: mapBackendError(
        422,
        { error: "precondition_failed", message: "gate not satisfied", failed: [{ rule: "ciGreen" }] },
        "task_finish",
      ),
    },
    {
      label: "cross_repo_pr_rejected (pull_requests_create verbContext)",
      err: mapBackendError(400, { error: "cross_repo_pr_rejected", message: "wrong repo" }, "pull_requests_create"),
    },
    {
      label: "cross_repo_pr_rejected (task_submit_pr default)",
      err: mapBackendError(400, { error: "cross_repo_pr_rejected", message: "wrong repo" }, "task_submit_pr"),
    },
    {
      label: "pr_author_mismatch",
      err: mapBackendError(403, { error: "pr_author_mismatch", message: "not your PR" }),
    },
    {
      label: "force_admin_only",
      err: mapBackendError(403, { error: "forbidden", message: "Only team admins can force a transition" }),
    },
    {
      label: "respec_conflict",
      err: mapBackendError(409, { error: "conflict", message: "Task must be open and unclaimed to respec" }),
    },
    {
      label: "creator_abandon_conflict",
      err: mapBackendError(409, {
        error: "conflict",
        message: "Task must be open or backlog and unclaimed to creator-abandon",
      }),
    },
    {
      label: "backlog_routing_enforced",
      err: mapBackendError(400, {
        error: "backlog_routing_enforced",
        message: 'Agent-created tasks are routed to "backlog" status in v1 and cannot be created directly as "open".',
      }),
    },
    {
      label: "backlog_not_promoted",
      err: mapBackendError(403, {
        error: "backlog_not_promoted",
        message: "This task is in backlog status and awaits operator promotion before an agent can start it.",
      }),
    },
    {
      label: "merge_in_progress",
      err: mapBackendError(409, {
        error: "merge_in_progress",
        message: "A pull request merge is in progress for this task, so its claims and status cannot change right now.",
      }),
    },
    {
      label: "advance_use_finish (finish target)",
      err: mapBackendError(409, { error: "advance_use_finish", message: "x", from: "test", finishTarget: "review", choices: [] }),
    },
    {
      label: "advance_use_finish (advance first)",
      err: mapBackendError(409, { error: "advance_use_finish", message: "x", from: "spec", finishTarget: null, choices: ["plan"] }),
    },
    {
      label: "advance_use_finish (review state)",
      err: mapBackendError(409, { error: "advance_use_finish", message: "x", from: "review", finishTarget: null, choices: [] }),
    },
    {
      label: "advance_ambiguous",
      err: mapBackendError(409, { error: "advance_ambiguous", message: "x", from: "spec", choices: ["lint", "docs"] }),
    },
    {
      label: "advance_target_invalid (choices)",
      err: mapBackendError(409, { error: "advance_target_invalid", message: "x", from: "spec", requested: "open", choices: ["plan"] }),
    },
    {
      label: "advance_target_invalid (no choices)",
      err: mapBackendError(409, { error: "advance_target_invalid", message: "x", from: "test", requested: "x", choices: [] }),
    },
    {
      label: "grounding_advance_unsupported",
      err: mapBackendError(409, { error: "grounding_advance_unsupported", message: "x" }, "task_advance"),
    },
    {
      label: "precondition_failed (task_advance, 409 Grounding gate refusal)",
      err: mapBackendError(409, { error: "precondition_failed", message: "x" }, "task_advance"),
    },
    {
      label: "precondition_failed (task_advance, branch only)",
      err: mapBackendError(422, { error: "precondition_failed", failed: [{ rule: "branchPresent" }] }, "task_advance"),
    },
    {
      label: "grounding forbidden (github scope re-mint branch)",
      err: mapBackendError(403, { error: "forbidden", message: "Token missing scope: github:pr_merge" }, "task_merge"),
      // The github:pr_merge recipe names task_merge only to say not to retry it
      // (the PR was merged outside agent-tasks and the operator closes the task
      // in the UI), so task_merge is a recipe-only aside here, not a corrective.
      allowedRecipeOnlyVerbs: ["task_merge"],
    },
    {
      label: "grounding forbidden (no-message precondition-list branch)",
      err: mapBackendError(403, { error: "forbidden" }, "pull_requests_create"),
    },
    { label: "result_not_plain_string (task_finish)", err: resultMustBePlainStringError("task_finish") },
    { label: "result_not_plain_string (tasks_update)", err: resultMustBePlainStringError("tasks_update") },
    {
      label: "low_confidence",
      err: mapBackendError(422, {
        error: "low_confidence",
        message: "confidence too low",
        details: { score: 1, threshold: 2, missing: ["acceptanceCriteria"] },
      }),
    },
    {
      label: "project_addressing_conflict (both_provided)",
      err: projectAddressingConflictError("task_create", "both_provided"),
    },
    {
      label: "project_addressing_conflict (neither_provided)",
      err: projectAddressingConflictError("task_create", "neither_provided"),
      // rc-v1-C007: this entry's own recipe legitimately mentions
      // projects_list as a legacy-flag-gated conditional aside (see
      // projectAddressingConflictError's own comment in errors.ts and the
      // file header's/doc's "allowedNext" exception this fix-round
      // added), not as its primary corrective call -- it is scoped to
      // exactly this fixture, not a blanket vocabulary exclusion.
      allowedRecipeOnlyVerbs: ["projects_list"],
    },
    {
      label: "project_addressing_conflict (project_and_projectId)",
      err: projectAddressingConflictError("task_create", "project_and_projectId"),
    },
    {
      label: "project_addressing_conflict (project_and_projectSlug)",
      err: projectAddressingConflictError("task_create", "project_and_projectSlug"),
    },
    {
      label: "unknown_project_slug",
      err: unknownProjectSlugError("myslug", "task_create"),
      // Same rc-v1-C007 exception as above, scoped to this one fixture --
      // see unknownProjectSlugError's own comment in errors.ts.
      allowedRecipeOnlyVerbs: ["projects_list"],
    },
    {
      label: "generic degrade",
      err: mapBackendError(418, { error: "some_backend_code", message: "unrecognized shape" }),
    },
  ];

  it.each(catalogFixtures)(
    "$label: every verb recipe names is present in allowedNext",
    ({ label, err, allowedRecipeOnlyVerbs }) => {
      const named = verbsNamedInRecipe(err.error.recipe);
      for (const verb of named) {
        if (allowedRecipeOnlyVerbs?.includes(verb)) continue;
        expect(
          err.error.allowedNext.includes(verb),
          `${label}: recipe names "${verb}" but allowedNext is [${err.error.allowedNext.join(", ")}]`,
        ).toBe(true);
      }
    },
  );

  // Drift guard (fix-round finding, task 18e54531 review, LOW), same
  // spirit as KNOWN_RULE_CORRECTIVES's own drift guard above (this file):
  // it.each above only ever checks the fixtures it is GIVEN -- nothing
  // forces a newly added catalog entry (a new mapBackendError branch, or a
  // new client-side export like projectAddressingConflictError) to
  // actually get a fixture here. Pins the exact, sorted set of distinct
  // `code`s catalogFixtures produces (excluding "generic degrade", which
  // is the no-catalog-match fallback, not a catalog entry) against a
  // hand-maintained list mirroring errors.ts's own file-header "Catalog
  // seed" enumeration. This is a cheap, mechanical tripwire -- it catches
  // a fixture silently going missing or a code silently changing, not a
  // proof every REAL catalog entry in errors.ts has a fixture (that would
  // need parsing errors.ts's own source, out of scope for a test file).
  it("catalogFixtures' distinct codes match errors.ts's own file-header catalog-seed enumeration (drift guard)", () => {
    const EXPECTED_CATALOG_CODES = [
      "advance_ambiguous",
      "advance_target_invalid",
      "advance_use_finish",
      "already_claimed",
      "backlog_not_promoted",
      "backlog_routing_enforced",
      "creator_abandon_conflict",
      "cross_repo_pr_rejected",
      "forbidden",
      "force_admin_only",
      "grounding_advance_unsupported",
      "low_confidence",
      "merge_in_progress",
      "not_claimed",
      "pr_author_mismatch",
      "precondition_failed",
      "project_addressing_conflict",
      "respec_conflict",
      "result_not_plain_string",
      "unknown_project_slug",
    ];
    const actualCodes = Array.from(
      new Set(catalogFixtures.filter((f) => f.label !== "generic degrade").map((f) => f.err.error.code)),
    ).sort();
    expect(actualCodes).toEqual(EXPECTED_CATALOG_CODES);
  });
});
