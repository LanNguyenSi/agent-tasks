/**
 * Gate-registry unit tests.
 *
 * Exercises the four v1 gates through their `describe()` methods and the
 * registry's aggregate projection. Check-functions are exercised in the
 * handler integration tests (github-routes-scope, pr-binding, etc.) —
 * this file is specifically about the introspection surface.
 */
import { describe, it, expect } from "vitest";
import {
  GateCode,
  computeEffectiveGates,
  registry,
  checkTaskStatusForMerge,
  checkPrRepoMatchesProject,
  checkOwnerRepoMatchesProject,
  requireEffectiveRepo,
  prRepoMatchesProjectGate,
  noEffectiveRepoMessage,
  effectiveDeliverableRepo,
  isForeignDeliverable,
} from "../../src/services/gates/index.js";
import { GovernanceMode } from "../../src/lib/governance-mode.js";

const AUTONOMOUS = { governanceMode: GovernanceMode.AUTONOMOUS } as const;
const DISTINCT = {
  governanceMode: GovernanceMode.REQUIRES_DISTINCT_REVIEWER,
} as const;
const CONFIRMATION = {
  governanceMode: GovernanceMode.AWAITS_CONFIRMATION,
} as const;

describe("GateCode is stable wire format", () => {
  it("uses snake_case string values that should not be renamed casually", () => {
    expect(GateCode.DistinctReviewer).toBe("distinct_reviewer");
    expect(GateCode.SelfMerge).toBe("self_merge");
    expect(GateCode.TaskStatusForMerge).toBe("task_status_for_merge");
    expect(GateCode.PrRepoMatchesProject).toBe("pr_repo_matches_project");
  });
});

describe("registry contents", () => {
  it("exposes exactly the four v1 gates", () => {
    expect(registry).toHaveLength(4);
    expect(registry.map((g) => g.code).sort()).toEqual(
      [
        GateCode.DistinctReviewer,
        GateCode.SelfMerge,
        GateCode.TaskStatusForMerge,
        GateCode.PrRepoMatchesProject,
      ].sort(),
    );
  });

  it("every gate declares the verbs it applies to", () => {
    for (const gate of registry) {
      expect(gate.appliesTo.length).toBeGreaterThan(0);
    }
  });

  // Invariant: each GateCode appears at most once in the registry. Without
  // this, a duplicate would silently clobber the first entry inside
  // computeEffectiveGates (second-write-wins on the Record). Fails loudly
  // at import time if a future change breaks the invariant.
  it("gate codes are unique across the registry", () => {
    const codes = registry.map((g) => g.code);
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe("distinct-reviewer gate.describe()", () => {
  it("is active under REQUIRES_DISTINCT_REVIEWER", () => {
    const result = computeEffectiveGates({
      ...DISTINCT,
      githubRepo: null,
    })[GateCode.DistinctReviewer];
    expect(result.active).toBe(true);
    expect(result.because).toMatch(/REQUIRES_DISTINCT_REVIEWER/);
  });

  it("is inactive under AUTONOMOUS", () => {
    const result = computeEffectiveGates({
      ...AUTONOMOUS,
      githubRepo: null,
    })[GateCode.DistinctReviewer];
    expect(result.active).toBe(false);
    expect(result.because).toMatch(/AUTONOMOUS/);
  });

  it("is inactive under AWAITS_CONFIRMATION", () => {
    const result = computeEffectiveGates({
      ...CONFIRMATION,
      githubRepo: null,
    })[GateCode.DistinctReviewer];
    expect(result.active).toBe(false);
    expect(result.because).toMatch(/AWAITS_CONFIRMATION/);
  });

  it("falls back to legacy soloMode flag when governanceMode is null", () => {
    const result = computeEffectiveGates({
      governanceMode: null,
      soloMode: true,
      requireDistinctReviewer: false,
      githubRepo: null,
    })[GateCode.DistinctReviewer];
    expect(result.active).toBe(false); // soloMode → AUTONOMOUS
  });

  it("falls back to legacy requireDistinctReviewer flag when governanceMode is null", () => {
    const result = computeEffectiveGates({
      governanceMode: null,
      soloMode: false,
      requireDistinctReviewer: true,
      githubRepo: null,
    })[GateCode.DistinctReviewer];
    expect(result.active).toBe(true);
  });
});

describe("self-merge gate.describe()", () => {
  it("is active under REQUIRES_DISTINCT_REVIEWER", () => {
    const r = computeEffectiveGates({ ...DISTINCT, githubRepo: null })[
      GateCode.SelfMerge
    ];
    expect(r.active).toBe(true);
  });

  it("is inactive under AUTONOMOUS and AWAITS_CONFIRMATION", () => {
    expect(
      computeEffectiveGates({ ...AUTONOMOUS, githubRepo: null })[
        GateCode.SelfMerge
      ].active,
    ).toBe(false);
    expect(
      computeEffectiveGates({ ...CONFIRMATION, githubRepo: null })[
        GateCode.SelfMerge
      ].active,
    ).toBe(false);
  });
});

describe("task-status-for-merge gate.describe()", () => {
  it("is always active regardless of governance mode", () => {
    for (const mode of [AUTONOMOUS, DISTINCT, CONFIRMATION]) {
      const r = computeEffectiveGates({ ...mode, githubRepo: null })[
        GateCode.TaskStatusForMerge
      ];
      expect(r.active).toBe(true);
    }
  });
});

describe("task-status-for-merge check", () => {
  it("accepts review", () => {
    expect(checkTaskStatusForMerge({ status: "review" })).toEqual({ ok: true });
  });
  it("accepts done (idempotent retry)", () => {
    expect(checkTaskStatusForMerge({ status: "done" })).toEqual({ ok: true });
  });
  it("rejects open with currentStatus echoed back", () => {
    const r = checkTaskStatusForMerge({ status: "open" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("bad_status");
      expect(r.currentStatus).toBe("open");
    }
  });
  it("rejects in_progress", () => {
    const r = checkTaskStatusForMerge({ status: "in_progress" });
    expect(r.ok).toBe(false);
  });
  it("rejects unknown future states", () => {
    const r = checkTaskStatusForMerge({ status: "archived" });
    expect(r.ok).toBe(false);
  });
});

describe("pr-repo-matches-project gate.describe()", () => {
  it("is active when the project is bound to a GitHub repo", () => {
    const r = computeEffectiveGates({
      ...AUTONOMOUS,
      githubRepo: "LanNguyenSi/agent-tasks",
    })[GateCode.PrRepoMatchesProject];
    expect(r.active).toBe(true);
    expect(r.because).toContain("LanNguyenSi/agent-tasks");
  });

  it("is inactive when the project has no linked repo", () => {
    const r = computeEffectiveGates({ ...AUTONOMOUS, githubRepo: null })[
      GateCode.PrRepoMatchesProject
    ];
    expect(r.active).toBe(false);
  });

  it("is inactive when githubRepo is undefined (uninitialised select)", () => {
    const r = computeEffectiveGates({ ...AUTONOMOUS })[
      GateCode.PrRepoMatchesProject
    ];
    expect(r.active).toBe(false);
  });
});

describe("pr-repo-matches-project check", () => {
  const project = { githubRepo: "LanNguyenSi/agent-tasks" };
  const noOverride = {};

  it("accepts matching owner/repo (case-insensitive)", () => {
    expect(
      checkPrRepoMatchesProject(
        "https://github.com/LanNguyenSi/agent-tasks/pull/42",
        noOverride,
        project,
      ),
    ).toEqual({ ok: true });
    expect(
      checkPrRepoMatchesProject(
        "https://github.com/lannguyensi/AGENT-TASKS/pull/42",
        noOverride,
        project,
      ),
    ).toEqual({ ok: true });
  });

  it("rejects cross-repo PR URL with structured details", () => {
    const r = checkPrRepoMatchesProject(
      "https://github.com/someone-else/their-repo/pull/7",
      noOverride,
      project,
    );
    expect(r).toEqual({
      ok: false,
      reason: "cross_repo",
      prOwner: "someone-else",
      prRepo: "their-repo",
      projectRepo: "LanNguyenSi/agent-tasks",
    });
  });

  it("passes through non-PR URLs (URL validation belongs upstream)", () => {
    expect(
      checkPrRepoMatchesProject("https://example.com/not-a-pr", noOverride, project),
    ).toEqual({ ok: true });
  });

  it("passes through when the project has no linked repo", () => {
    expect(
      checkPrRepoMatchesProject(
        "https://github.com/a/b/pull/1",
        noOverride,
        { githubRepo: null },
      ),
    ).toEqual({ ok: true });
  });

  // The guard parses the URL itself, so no caller has to hand it a rewritten one.
  it.each([
    "HTTPS://GitHub.COM/other/repo/pull/1",
    "https://github.com./other/repo/pull/1",
    "https://github.com:443/other/repo/pull/1",
    "https://github.com\\other\\repo\\pull\\1",
    "https://github.com/LanNguyenSi/agent-tasks/../../other/repo/pull/1",
  ])("rejects another repository spelled %j", (url) => {
    expect(checkPrRepoMatchesProject(url, noOverride, project)).toMatchObject({ reason: "cross_repo", prOwner: "other", prRepo: "repo" });
  });

  it.each([project, { githubRepo: null }])("refuses a github.com URL that names no pull request (project repo $githubRepo)", (bound) => {
    expect(checkPrRepoMatchesProject("https://github.com/LanNguyenSi/agent-tasks/issues/1", noOverride, bound)).toEqual({
      ok: false,
      reason: "unreadable",
    });
  });

  // ADR-0010 §5c: task.deliverableRepo overrides which repo the guard
  // compares against.
  it("compares against task.deliverableRepo, not project.githubRepo, when the override is set", () => {
    const r = checkPrRepoMatchesProject(
      "https://github.com/someone-else/their-repo/pull/7",
      { deliverableRepo: "foreign-org/foreign-repo" },
      project,
    );
    expect(r).toMatchObject({ ok: false, projectRepo: "foreign-org/foreign-repo" });
  });

  it("accepts a PR matching the deliverableRepo override even though it mismatches project.githubRepo", () => {
    expect(
      checkPrRepoMatchesProject(
        "https://github.com/foreign-org/foreign-repo/pull/7",
        { deliverableRepo: "foreign-org/foreign-repo" },
        project,
      ),
    ).toEqual({ ok: true });
  });

  it("treats an override equal to project.githubRepo as a harmless no-op", () => {
    expect(
      checkPrRepoMatchesProject(
        "https://github.com/LanNguyenSi/agent-tasks/pull/42",
        { deliverableRepo: project.githubRepo },
        project,
      ),
    ).toEqual({ ok: true });
  });
});

describe("effectiveDeliverableRepo", () => {
  const project = { githubRepo: "LanNguyenSi/agent-tasks" };

  it("resolves to project.githubRepo when the task has no override", () => {
    expect(effectiveDeliverableRepo({}, project)).toBe("LanNguyenSi/agent-tasks");
    expect(effectiveDeliverableRepo({ deliverableRepo: null }, project)).toBe(
      "LanNguyenSi/agent-tasks",
    );
  });

  it("resolves to task.deliverableRepo when set", () => {
    expect(
      effectiveDeliverableRepo({ deliverableRepo: "foreign-org/foreign-repo" }, project),
    ).toBe("foreign-org/foreign-repo");
  });

  it("resolves to null when neither is set", () => {
    expect(effectiveDeliverableRepo({}, { githubRepo: null })).toBeNull();
  });
});

describe("isForeignDeliverable", () => {
  const project = { githubRepo: "LanNguyenSi/agent-tasks" };

  it("is false without an override, and false for an exact-equal override", () => {
    expect(isForeignDeliverable({}, project)).toBe(false);
    expect(isForeignDeliverable({ deliverableRepo: null }, project)).toBe(false);
    expect(
      isForeignDeliverable({ deliverableRepo: "LanNguyenSi/agent-tasks" }, project),
    ).toBe(false);
  });

  it("is false for an override differing only by case — GitHub names are case-insensitive", () => {
    expect(
      isForeignDeliverable({ deliverableRepo: "lannguyensi/AGENT-TASKS" }, project),
    ).toBe(false);
  });

  it("is true for an override pointing at a different repo (owner or name)", () => {
    expect(
      isForeignDeliverable({ deliverableRepo: "foreign-org/agent-tasks" }, project),
    ).toBe(true);
    expect(
      isForeignDeliverable({ deliverableRepo: "LanNguyenSi/other-repo" }, project),
    ).toBe(true);
  });

  it("is true for an override on a project with no linked repo, false when neither is set", () => {
    expect(
      isForeignDeliverable({ deliverableRepo: "foreign-org/foreign-repo" }, { githubRepo: null }),
    ).toBe(true);
    expect(isForeignDeliverable({}, { githubRepo: null })).toBe(false);
  });
});

describe("checkOwnerRepoMatchesProject", () => {
  const project = { githubRepo: "LanNguyenSi/agent-tasks" };

  it("accepts an owner/repo pair matching the effective repo", () => {
    expect(
      checkOwnerRepoMatchesProject("LanNguyenSi", "agent-tasks", {}, project),
    ).toEqual({ ok: true });
  });

  it("rejects an owner/repo pair that mismatches the effective repo", () => {
    const r = checkOwnerRepoMatchesProject("someone-else", "their-repo", {}, project);
    expect(r.ok).toBe(false);
  });

  it("compares against the deliverableRepo override when set", () => {
    expect(
      checkOwnerRepoMatchesProject(
        "foreign-org",
        "foreign-repo",
        { deliverableRepo: "foreign-org/foreign-repo" },
        project,
      ),
    ).toEqual({ ok: true });
    const r = checkOwnerRepoMatchesProject(
      "LanNguyenSi",
      "agent-tasks",
      { deliverableRepo: "foreign-org/foreign-repo" },
      project,
    );
    expect(r.ok).toBe(false);
  });
});

describe("requireEffectiveRepo", () => {
  it("is ok when the project repo is set and the task has no override", () => {
    expect(requireEffectiveRepo({}, { githubRepo: "LanNguyenSi/agent-tasks" })).toEqual({
      ok: true,
      effectiveRepo: "LanNguyenSi/agent-tasks",
    });
  });

  it("is ok when only the task override is set (unbound project)", () => {
    expect(
      requireEffectiveRepo({ deliverableRepo: "foreign-org/foreign-repo" }, { githubRepo: null }),
    ).toEqual({ ok: true, effectiveRepo: "foreign-org/foreign-repo" });
  });

  it("is missing when neither the project nor the task names a repo", () => {
    expect(requireEffectiveRepo({}, { githubRepo: null })).toEqual({
      ok: false,
      reason: "missing",
      effectiveRepo: null,
    });
    expect(requireEffectiveRepo({ deliverableRepo: null }, { githubRepo: null }).ok).toBe(false);
  });

  it.each(["", "   "])("treats the empty or blank value %j as missing", (value) => {
    expect(requireEffectiveRepo({}, { githubRepo: value })).toMatchObject({ ok: false, reason: "missing" });
    expect(requireEffectiveRepo({ deliverableRepo: value }, { githubRepo: "a/b" })).toMatchObject({
      ok: false,
      reason: "missing",
    });
  });

  it.each(["no-slash", "owner/", "/repo"])("is malformed for %j and keeps the stored value", (value) => {
    expect(requireEffectiveRepo({}, { githubRepo: value })).toEqual({
      ok: false,
      reason: "malformed",
      effectiveRepo: value,
    });
  });

  it("flags an empty or blank deliverableRepo that overrides a set project repo, and only then", () => {
    expect(requireEffectiveRepo({ deliverableRepo: "" }, { githubRepo: "a/b" })).toEqual({
      ok: false,
      reason: "missing",
      effectiveRepo: null,
      emptyOverride: true,
    });
    expect(requireEffectiveRepo({ deliverableRepo: "  " }, { githubRepo: "a/b" })).toMatchObject({ emptyOverride: true });
    // A whitespace-only project repo is no repo: nothing is shadowed (kills a dropped trim on the project side).
    expect(requireEffectiveRepo({ deliverableRepo: "" }, { githubRepo: "  " })).toEqual({
      ok: false,
      reason: "missing",
      effectiveRepo: null,
    });
    // Nothing is shadowed when the project repo is empty too, or the task has no override.
    expect(requireEffectiveRepo({ deliverableRepo: "" }, { githubRepo: "" })).not.toHaveProperty("emptyOverride");
    expect(requireEffectiveRepo({ deliverableRepo: "" }, { githubRepo: null })).not.toHaveProperty("emptyOverride");
    expect(requireEffectiveRepo({ deliverableRepo: null }, { githubRepo: null })).not.toHaveProperty("emptyOverride");
    expect(requireEffectiveRepo({}, { githubRepo: "" })).not.toHaveProperty("emptyOverride");
  });

  it("the task override wins over the project repo, also when the override is the unusable one", () => {
    expect(requireEffectiveRepo({ deliverableRepo: "no-slash" }, { githubRepo: "a/b" })).toMatchObject({
      ok: false,
      reason: "malformed",
    });
    expect(requireEffectiveRepo({ deliverableRepo: "c/d" }, { githubRepo: "no-slash" })).toEqual({
      ok: true,
      effectiveRepo: "c/d",
    });
  });

  it("leaves checkOwnerRepoMatchesProject unchanged: no binding is still ok there", () => {
    expect(checkOwnerRepoMatchesProject("a", "b", {}, { githubRepo: null })).toEqual({ ok: true });
  });

  it("messages name both repo fields for a missing repo and the value for a malformed one", () => {
    const missing = requireEffectiveRepo({}, { githubRepo: null });
    const malformed = requireEffectiveRepo({}, { githubRepo: "no-slash" });
    if (missing.ok || malformed.ok) throw new Error("expected refusals");
    expect(noEffectiveRepoMessage(missing)).toMatch(/githubRepo.*deliverableRepo/);
    expect(noEffectiveRepoMessage(malformed)).toContain('"no-slash"');
    expect(noEffectiveRepoMessage(missing)).toContain("neither");
    const shadowed = requireEffectiveRepo({ deliverableRepo: "" }, { githubRepo: "a/b" });
    if (shadowed.ok) throw new Error("expected a refusal");
    expect(noEffectiveRepoMessage(shadowed)).toContain("deliverableRepo is empty and overrides");
  });
});

describe("prRepoMatchesProjectGate.describe", () => {
  it("an unbound project is inactive and its text names the PR create and comment refusal", () => {
    const d = prRepoMatchesProjectGate.describe({ githubRepo: null } as Parameters<typeof prRepoMatchesProjectGate.describe>[0]);
    expect(d.active).toBe(false);
    expect(d.because).toContain("no_effective_repo");
    expect(d.because).toContain("pull_requests_create");
    expect(d.because).not.toContain("any PR URL is accepted.");
  });

  it("a bound project is active and names the repo", () => {
    const d = prRepoMatchesProjectGate.describe({ githubRepo: "owner/repo" } as Parameters<typeof prRepoMatchesProjectGate.describe>[0]);
    expect(d.active).toBe(true);
    expect(d.because).toContain("owner/repo");
  });
});

describe("computeEffectiveGates — holistic examples", () => {
  it("soloMode + linked repo: only task-status + pr-repo gates are active", () => {
    const result = computeEffectiveGates({
      ...AUTONOMOUS,
      githubRepo: "owner/repo",
    });
    expect(result[GateCode.DistinctReviewer].active).toBe(false);
    expect(result[GateCode.SelfMerge].active).toBe(false);
    expect(result[GateCode.TaskStatusForMerge].active).toBe(true);
    expect(result[GateCode.PrRepoMatchesProject].active).toBe(true);
  });

  it("requireDistinctReviewer + no repo: only governance gates + task-status are active", () => {
    const result = computeEffectiveGates({
      ...DISTINCT,
      githubRepo: null,
    });
    expect(result[GateCode.DistinctReviewer].active).toBe(true);
    expect(result[GateCode.SelfMerge].active).toBe(true);
    expect(result[GateCode.TaskStatusForMerge].active).toBe(true);
    expect(result[GateCode.PrRepoMatchesProject].active).toBe(false);
  });
});
