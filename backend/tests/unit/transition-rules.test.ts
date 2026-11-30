import { describe, expect, it, vi } from "vitest";
import {
  evaluateTransitionRules,
  isKnownRule,
  RULE_EVALUATORS,
  RULE_MESSAGES,
} from "../../src/services/transition-rules.js";
import { _clearCheckCache } from "../../src/services/github-checks.js";

const emptyCtx = { branchName: null, prUrl: null, prNumber: null };

describe("transition rules", () => {
  describe("branchPresent", () => {
    it("fails when branchName is null", () => {
      expect(RULE_EVALUATORS.branchPresent(emptyCtx)).toBe(false);
    });

    it("fails when branchName is whitespace", () => {
      expect(RULE_EVALUATORS.branchPresent({ ...emptyCtx, branchName: "   " })).toBe(false);
    });

    it("passes when branchName is set", () => {
      expect(RULE_EVALUATORS.branchPresent({ ...emptyCtx, branchName: "feat/x" })).toBe(true);
    });
  });

  describe("prPresent", () => {
    it("fails when both prUrl and prNumber are null", () => {
      expect(RULE_EVALUATORS.prPresent(emptyCtx)).toBe(false);
    });

    it("fails when only prUrl is set (no number)", () => {
      expect(
        RULE_EVALUATORS.prPresent({ ...emptyCtx, prUrl: "https://github.com/x/y/pull/1" }),
      ).toBe(false);
    });

    it("fails when only prNumber is set (no URL)", () => {
      expect(RULE_EVALUATORS.prPresent({ ...emptyCtx, prNumber: 1 })).toBe(false);
    });

    it("passes when both are set", () => {
      expect(
        RULE_EVALUATORS.prPresent({
          branchName: "feat/x",
          prUrl: "https://github.com/x/y/pull/1",
          prNumber: 1,
        }),
      ).toBe(true);
    });
  });

  describe("isKnownRule", () => {
    it("recognises built-ins", () => {
      expect(isKnownRule("branchPresent")).toBe(true);
      expect(isKnownRule("prPresent")).toBe(true);
    });

    it("rejects unknown names", () => {
      expect(isKnownRule("docsTouched")).toBe(false);
      expect(isKnownRule("")).toBe(false);
    });
  });

  describe("evaluateTransitionRules", () => {
    it("returns empty results when rules list is empty", async () => {
      await expect(evaluateTransitionRules([], emptyCtx)).resolves.toEqual({
        failed: [],
        unknown: [],
        errors: {},
      });
      await expect(evaluateTransitionRules(undefined, emptyCtx)).resolves.toEqual({
        failed: [],
        unknown: [],
        errors: {},
      });
    });

    it("collects failed rules but not passing ones", async () => {
      const result = await evaluateTransitionRules(
        ["branchPresent", "prPresent"],
        { branchName: "feat/x", prUrl: null, prNumber: null },
      );
      expect(result.failed).toEqual(["prPresent"]);
      expect(result.unknown).toEqual([]);
    });

    it("reports unknown rules separately and does not fail on them", async () => {
      const result = await evaluateTransitionRules(
        ["branchPresent", "docsTouched", "nonsense"],
        { branchName: "feat/x", prUrl: null, prNumber: null },
      );
      expect(result.failed).toEqual([]);
      expect(result.unknown).toEqual(["docsTouched", "nonsense"]);
    });

    it("passes cleanly when everything is satisfied", async () => {
      const result = await evaluateTransitionRules(
        ["branchPresent", "prPresent"],
        { branchName: "feat/x", prUrl: "https://github.com/x/y/pull/1", prNumber: 1 },
      );
      expect(result.failed).toEqual([]);
      expect(result.unknown).toEqual([]);
    });

    it("ciGreen fails closed when prNumber is missing", async () => {
      const result = await evaluateTransitionRules(["ciGreen"], {
        branchName: "feat/x",
        prUrl: null,
        prNumber: null,
        projectGithubRepo: "owner/repo",
        githubToken: "tok",
      });
      expect(result.failed).toEqual(["ciGreen"]);
    });

    it("ciGreen fails closed when githubToken is missing", async () => {
      const result = await evaluateTransitionRules(["ciGreen"], {
        branchName: "feat/x",
        prUrl: "x",
        prNumber: 1,
        projectGithubRepo: "owner/repo",
        githubToken: null,
      });
      expect(result.failed).toEqual(["ciGreen"]);
    });

    it("failed array preserves the order of the input rules list", async () => {
      // Async evaluation must not reorder results — the user-visible 422
      // message string depends on iteration order.
      const result = await evaluateTransitionRules(
        ["prPresent", "branchPresent"],
        { branchName: null, prUrl: null, prNumber: null },
      );
      expect(result.failed).toEqual(["prPresent", "branchPresent"]);
    });

    it("non-GithubChecksError errors collapse to a generic message", async () => {
      // Any unexpected throw should not leak internal error text to the
      // client. Only GithubChecksError gets its status surfaced.
      const { RULE_EVALUATORS } = await import("../../src/services/transition-rules.js");
      const original = RULE_EVALUATORS.ciGreen;
      (RULE_EVALUATORS as { ciGreen: typeof original }).ciGreen = async () => {
        throw new Error("secret token ghs_abc123");
      };
      try {
        const result = await evaluateTransitionRules(["ciGreen"], {
          branchName: "x",
          prUrl: "x",
          prNumber: 1,
          projectGithubRepo: "o/r",
          githubToken: "tok",
        });
        expect(result.failed).toEqual(["ciGreen"]);
        expect(result.errors.ciGreen).toBe("Rule evaluation error");
        expect(result.errors.ciGreen).not.toContain("ghs_abc123");
      } finally {
        (RULE_EVALUATORS as { ciGreen: typeof original }).ciGreen = original;
      }
    });

    it("prMerged fails closed when prNumber is missing", async () => {
      const result = await evaluateTransitionRules(["prMerged"], {
        branchName: "feat/x",
        prUrl: null,
        prNumber: null,
        projectGithubRepo: "owner/repo",
        githubToken: "tok",
      });
      expect(result.failed).toEqual(["prMerged"]);
    });

    it("prMerged fails closed when githubToken is missing", async () => {
      const result = await evaluateTransitionRules(["prMerged"], {
        branchName: "feat/x",
        prUrl: "x",
        prNumber: 1,
        projectGithubRepo: "owner/repo",
        githubToken: null,
      });
      expect(result.failed).toEqual(["prMerged"]);
    });

    it("prMerged fails closed when projectGithubRepo is malformed", async () => {
      const result = await evaluateTransitionRules(["prMerged"], {
        branchName: "feat/x",
        prUrl: "x",
        prNumber: 1,
        projectGithubRepo: "no-slash",
        githubToken: "tok",
      });
      expect(result.failed).toEqual(["prMerged"]);
    });

    it("ciGreen fails closed when projectGithubRepo is missing", async () => {
      const result = await evaluateTransitionRules(["ciGreen"], {
        branchName: "feat/x",
        prUrl: "x",
        prNumber: 1,
        projectGithubRepo: null,
        githubToken: "tok",
      });
      expect(result.failed).toEqual(["ciGreen"]);
    });

    it("ciGreen reports GitHub API error (unknown) when a GitHub GET times out", async () => {
      // End-to-end through `github-checks.ts`: `AbortSignal.timeout` is
      // replaced by a hand-aborted signal (no real clock), and the fetch
      // mock rejects only when that signal fires, the same shape a slow
      // GitHub produces. The aborted GET must reach the evaluator as a
      // status-less `GithubChecksError`, i.e. "GitHub API error (unknown)".
      await _clearCheckCache();
      const controller = new AbortController();
      const timeoutSpy = vi
        .spyOn(AbortSignal, "timeout")
        .mockReturnValue(controller.signal);
      const originalFetch = globalThis.fetch;
      const fetchMock = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) {
              reject(new Error("fetch called without a signal"));
              return;
            }
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      try {
        const pending = evaluateTransitionRules(["ciGreen"], {
          branchName: "feat/x",
          prUrl: "https://github.com/o/r/pull/3",
          prNumber: 3,
          projectGithubRepo: "o/r",
          githubToken: "tok",
        });
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        expect(timeoutSpy).toHaveBeenCalled();
        expect(fetchMock.mock.calls[0]![1]!.signal).toBe(controller.signal);
        controller.abort();
        const result = await pending;
        expect(result.failed).toEqual(["ciGreen"]);
        expect(result.errors.ciGreen).toBe("GitHub API error (unknown)");
      } finally {
        globalThis.fetch = originalFetch;
        timeoutSpy.mockRestore();
        await _clearCheckCache();
      }
    });
  });

  describe("ciGreen cache is not shared across tokens", () => {
    it("fails closed for a team whose token GitHub refuses while another team's success is warm", async () => {
      await _clearCheckCache();
      const originalFetch = globalThis.fetch;
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        const auth = (init?.headers as Record<string, string>).Authorization;
        if (auth !== "Bearer tok-team-a") {
          return new Response("not found", { status: 404 });
        }
        if (String(url).includes("/pulls/")) {
          return new Response(
            JSON.stringify({ head: { sha: "abc" }, state: "open", merged: false }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            total_count: 1,
            check_runs: [{ status: "completed", conclusion: "success" }],
          }),
          { status: 200 },
        );
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const ctx = {
        branchName: "feat/x",
        prUrl: "https://github.com/o/r/pull/3",
        prNumber: 3,
        projectGithubRepo: "o/r",
      };
      try {
        const a = await evaluateTransitionRules(["ciGreen"], {
          ...ctx,
          githubToken: "tok-team-a",
        });
        expect(a.failed).toEqual([]);
        const callsAfterA = fetchMock.mock.calls.length;

        const b = await evaluateTransitionRules(["ciGreen"], {
          ...ctx,
          githubToken: "tok-team-b",
        });
        expect(b.failed).toEqual(["ciGreen"]);
        expect(b.errors.ciGreen).toBe("GitHub API error (404)");
        expect(fetchMock.mock.calls.length).toBeGreaterThan(callsAfterA);

        // Team A is still served from its own warm entry.
        const a2 = await evaluateTransitionRules(["ciGreen"], {
          ...ctx,
          githubToken: "tok-team-a",
        });
        expect(a2.failed).toEqual([]);
      } finally {
        globalThis.fetch = originalFetch;
        await _clearCheckCache();
      }
    });
  });

  describe("RULE_MESSAGES", () => {
    it("has a message for every known rule", () => {
      for (const rule of Object.keys(RULE_EVALUATORS)) {
        expect(RULE_MESSAGES[rule as keyof typeof RULE_MESSAGES]).toBeTruthy();
      }
    });
  });
});
