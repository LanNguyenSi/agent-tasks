/**
 * Direct unit tests for `performPrMerge`'s foreign-deliverable hard
 * refusal (ADR-0010 §5c). Route-level "does the caller map the refusal to
 * the right HTTP status" wiring is covered separately in
 * deliverable-repo-routes.test.ts (with `performPrMerge` mocked); this file
 * exercises the REAL function so the refusal logic itself is pinned.
 *
 * Per the project feedback memory: prefer `mockResolvedValue` over stacked
 * `mockResolvedValueOnce` queues (not drained by `vi.clearAllMocks`).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const findDelegationUserMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/github-delegation.js", () => ({
  findDelegationUser: findDelegationUserMock,
}));

const logAuditEventMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../../src/services/audit.js", () => ({
  logAuditEvent: logAuditEventMock,
}));

import { performPrMerge, type MergeTask } from "../../src/services/github-merge.js";
import type { Actor } from "../../src/types/auth.js";

const ACTOR: Actor = {
  type: "agent",
  tokenId: "agent-1",
  teamId: "team-1",
  userId: "agent-owner",
  scopes: ["github:pr_merge"],
};

const SAME_REPO_TASK: MergeTask = {
  id: "task-1",
  prNumber: 42,
  prUrl: null,
  deliverableRepo: null,
  project: { id: "proj-1", teamId: "team-1", githubRepo: "acme/thing" },
};

const FOREIGN_TASK: MergeTask = {
  id: "task-2",
  prNumber: 7,
  prUrl: null,
  deliverableRepo: "foreign-org/foreign-repo",
  project: { id: "proj-1", teamId: "team-1", githubRepo: "acme/thing" },
};

const NOOP_OVERRIDE_TASK: MergeTask = {
  id: "task-3",
  prNumber: 7,
  prUrl: null,
  deliverableRepo: "acme/thing",
  project: { id: "proj-1", teamId: "team-1", githubRepo: "acme/thing" },
};

// GitHub owner/repo names are case-insensitive: this is the SAME repo as
// the project's, only recased. isForeignDeliverable must treat it as home.
const CASE_VARIANT_OVERRIDE_TASK: MergeTask = {
  id: "task-4",
  prNumber: 7,
  prUrl: null,
  deliverableRepo: "Acme/Thing",
  project: { id: "proj-1", teamId: "team-1", githubRepo: "acme/thing" },
};

beforeEach(() => {
  vi.clearAllMocks();
  findDelegationUserMock.mockResolvedValue({
    userId: "u1",
    login: "delegate",
    githubAccessToken: "ghp_delegate",
  });
});

describe("performPrMerge — foreign-deliverable hard refusal", () => {
  it("refuses with 409 foreign_deliverable_merge_refused when deliverableRepo diverges from project.githubRepo", async () => {
    const result = await performPrMerge(FOREIGN_TASK, "squash", ACTOR, null);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("foreign_deliverable_merge_refused");
      expect(result.status).toBe(409);
      expect(result.message).toContain("foreign-org/foreign-repo");
    }
    // Refuses BEFORE any GitHub delegation lookup or API call.
    expect(findDelegationUserMock).not.toHaveBeenCalled();
  });

  it("does not refuse a task with no deliverableRepo override (unchanged behavior)", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ sha: "abc123", merged: true }), { status: 200 }),
    ) as unknown as typeof fetch;

    const result = await performPrMerge(SAME_REPO_TASK, "squash", ACTOR, null);
    expect(result.ok).toBe(true);

    globalThis.fetch = originalFetch;
  });

  it("treats a deliverableRepo equal to project.githubRepo as a harmless no-op (does not refuse)", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ sha: "abc123", merged: true }), { status: 200 }),
    ) as unknown as typeof fetch;

    const result = await performPrMerge(NOOP_OVERRIDE_TASK, "squash", ACTOR, null);
    expect(result.ok).toBe(true);

    globalThis.fetch = originalFetch;
  });

  it("treats a deliverableRepo differing from project.githubRepo only by case as home (does not refuse)", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ sha: "abc123", merged: true }), { status: 200 }),
    ) as unknown as typeof fetch;

    const result = await performPrMerge(CASE_VARIANT_OVERRIDE_TASK, "squash", ACTOR, null);
    expect(result.ok).toBe(true);

    globalThis.fetch = originalFetch;
  });

  // Mutation sanity check (per task brief): with the refusal removed, this
  // exact test would fail because performPrMerge would proceed to resolve
  // delegation / call GitHub for a task whose PR lives in a repo this
  // project has no business touching.
  it("[mutation guard] a foreign task never reaches delegation resolution", async () => {
    await performPrMerge(FOREIGN_TASK, "squash", ACTOR, null);
    expect(findDelegationUserMock).not.toHaveBeenCalled();
  });
});

describe("performPrMerge: Grounding effect-boundary guard", () => {
  const success = () => vi.fn().mockResolvedValue(new Response(JSON.stringify({ sha: "abc123", merged: true }), { status: 200 }));

  it("hands the guard exactly the repository and PR number it merges, right before the GitHub call", async () => {
    const fetcher = success();
    vi.stubGlobal("fetch", fetcher);
    const guard = vi.fn(async () => {
      expect(findDelegationUserMock).toHaveBeenCalledOnce();
      expect(fetcher).not.toHaveBeenCalled();
      return null;
    });
    const result = await performPrMerge({ ...SAME_REPO_TASK, project: { ...SAME_REPO_TASK.project, githubRepo: "Acme/Thing" } }, "squash", ACTOR, guard);
    expect(result).toEqual({ ok: true, sha: "abc123", alreadyMerged: false });
    expect(guard).toHaveBeenCalledWith({ repo: "Acme/Thing", prNumber: 42, kind: "merge", taskId: "task-1" });
    expect(fetcher.mock.calls.map(call => String(call[0]))).toEqual(["https://api.github.com/repos/Acme/Thing/pulls/42/merge"]);
    vi.unstubAllGlobals();
  });

  it.each(["grounding_enrollment_required", "grounding_finalization_pending"] as const)("returns a %s refusal as a 409 and never calls GitHub", async error => {
    const fetcher = success();
    vi.stubGlobal("fetch", fetcher);
    const result = await performPrMerge(SAME_REPO_TASK, "squash", ACTOR, async () => ({ error, status: 409, message: "refused" }));
    expect(result).toEqual({ ok: false, error, message: "refused", status: 409 });
    expect(fetcher).not.toHaveBeenCalled();
    expect(logAuditEventMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("does not consult the guard for a refusal the legacy checks already make", async () => {
    const guard = vi.fn(async () => null);
    await performPrMerge(FOREIGN_TASK, "squash", ACTOR, guard);
    await performPrMerge({ ...SAME_REPO_TASK, prNumber: null }, "squash", ACTOR, guard);
    expect(guard).not.toHaveBeenCalled();
  });

  // The number alone would merge whatever has it in the project's repository.
  it.each<[string, string | null, boolean]>([
    ["a link of the repository in another letter case", "https://github.com/ACME/Thing/pull/42", true],
    ["a link of another repository", "https://github.com/other/repo/pull/42", false],
    ["a link of another repository in another spelling", "http://www.github.com/other/repo/pull/42/files", false],
    ["a link on another host", "https://ci.example.com/build/1", true],
    ["a github.com link that names no pull request", "https://github.com/other/repo/issues/42", true],
    ["no link", null, true],
  ])("with %s", async (_name, prUrl, merges) => {
    const fetcher = success();
    vi.stubGlobal("fetch", fetcher);
    const result = await performPrMerge({ ...SAME_REPO_TASK, prUrl }, "squash", ACTOR, null);
    expect(result).toMatchObject(merges ? { ok: true } : { ok: false, error: "cross_repo_pr_rejected", status: 400 });
    expect(fetcher).toHaveBeenCalledTimes(merges ? 1 : 0);
    vi.unstubAllGlobals();
  });

  it("fails closed when the guard itself fails", async () => {
    const fetcher = success();
    vi.stubGlobal("fetch", fetcher);
    await expect(performPrMerge(SAME_REPO_TASK, "squash", ACTOR, async () => { throw new Error("database offline"); })).rejects.toThrow("database offline");
    expect(fetcher).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
