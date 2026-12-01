import { createHash, createHmac, hkdfSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _checkCache,
  _clearCheckCache,
  _prCache,
  classifyCheckRuns,
  classifyPullRequest,
  fetchCheckRunStatus,
  fetchPullRequest,
  fetchPullRequestStatus,
  GITHUB_GET_TIMEOUT_MS,
  GithubChecksError,
  type PullResponse,
} from "../../src/services/github-checks.js";

/**
 * Every cache scope is an HMAC under a key derived from `config.SESSION_SECRET`
 * (`scopeKey` in the service, which imports the config lazily). The config
 * module is mocked here with a mutable holder: no case needs an ambient
 * SESSION_SECRET, the expected scope can be computed from a known test secret,
 * and one case rotates the secret mid-test. `SCOPE_HKDF_INFO` below is the
 * service's HKDF purpose string, so the derivation itself is pinned.
 */
const SCOPE_HKDF_INFO = "agent-tasks github-cache-scope hmac-sha256 v1";
const SESSION_A = "scope-secret-A-for-tests-0123456789abcdef";
const SESSION_B = "scope-secret-B-for-tests-0123456789abcdef";

/**
 * The mocked `config`: `SESSION_SECRET` is the only key material the cache
 * scope may use, so `GITHUB_TOKEN_ENCRYPTION_KEY` (the other secret-shaped
 * config value, used by `github-token-crypto.ts`) is present with a different
 * value: a scope derived from it instead of `SESSION_SECRET` is then visible.
 */
const keySource = vi.hoisted(() => ({
  SESSION_SECRET: "placeholder-set-by-a-beforeEach",
  GITHUB_TOKEN_ENCRYPTION_KEY: "dedicated-token-key-for-tests-0123456789",
}));
vi.mock("../../src/config/index.js", () => ({ config: keySource }));

/** The scope the service must compute for `token` under `secret`. */
const scopeOf = (token: string, secret: string): string => {
  const key = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), SCOPE_HKDF_INFO, 32));
  return createHmac("sha256", key).update(token).digest("hex");
};

/** Every case starts from one known secret; the rotation case changes it. */
beforeEach(() => {
  keySource.SESSION_SECRET = SESSION_A;
});

/**
 * TTL cases drive `Date.now` via `vi.useFakeTimers` / `setSystemTime`.
 * The underlying `InMemoryCache` uses the real `Date.now` internally,
 * so advancing the fake clock expires entries exactly the way the
 * legacy tests did with their `now` parameter.
 */

const SHA = "deadbeef";

describe("classifyCheckRuns", () => {
  it("returns empty for no runs", () => {
    const r = classifyCheckRuns([], SHA);
    expect(r.state).toBe("empty");
    expect(r.total).toBe(0);
  });

  it("success when every completed run succeeded", () => {
    const r = classifyCheckRuns(
      [
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "success" },
      ],
      SHA,
    );
    expect(r.state).toBe("success");
    expect(r.successful).toBe(2);
  });

  it("success also when neutral or skipped are mixed in", () => {
    const r = classifyCheckRuns(
      [
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "neutral" },
        { status: "completed", conclusion: "skipped" },
      ],
      SHA,
    );
    expect(r.state).toBe("success");
  });

  it("failing when at least one run failed", () => {
    const r = classifyCheckRuns(
      [
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "failure" },
      ],
      SHA,
    );
    expect(r.state).toBe("failing");
    expect(r.failing).toBe(1);
  });

  it("failing on cancelled, timed_out, action_required, stale", () => {
    for (const c of ["cancelled", "timed_out", "action_required", "stale"] as const) {
      const r = classifyCheckRuns([{ status: "completed", conclusion: c }], SHA);
      expect(r.state).toBe("failing");
    }
  });

  it("pending when at least one run is still in_progress", () => {
    const r = classifyCheckRuns(
      [
        { status: "completed", conclusion: "success" },
        { status: "in_progress", conclusion: null },
      ],
      SHA,
    );
    expect(r.state).toBe("pending");
    expect(r.pending).toBe(1);
  });

  it("pending when queued", () => {
    const r = classifyCheckRuns([{ status: "queued", conclusion: null }], SHA);
    expect(r.state).toBe("pending");
  });

  it("pending wins over failing (CI still settling)", () => {
    // If anything's still running, we can't call it — even if something
    // already failed, the final result might still flip or be re-run.
    const r = classifyCheckRuns(
      [
        { status: "completed", conclusion: "failure" },
        { status: "in_progress", conclusion: null },
      ],
      SHA,
    );
    expect(r.state).toBe("pending");
  });

  it("completed-without-conclusion treated as pending (fail-safe)", () => {
    const r = classifyCheckRuns([{ status: "completed", conclusion: null }], SHA);
    expect(r.state).toBe("pending");
  });

  it("unknown conclusion → unknown state (fail closed)", () => {
    const r = classifyCheckRuns(
      [{ status: "completed", conclusion: "future_value" as never }],
      SHA,
    );
    expect(r.state).toBe("unknown");
  });
});

// ── fetchCheckRunStatus + cache ────────────────────────────────────────────

describe("fetchCheckRunStatus", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await _clearCheckCache();
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function mockPullAndChecks(sha: string, runs: Array<{ status: string; conclusion: string | null }>) {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/pulls/")) {
        return new Response(
          JSON.stringify({ head: { sha }, state: "open", merged: false }),
          { status: 200 },
        );
      }
      if (url.includes("/check-runs")) {
        return new Response(JSON.stringify({ total_count: runs.length, check_runs: runs }), {
          status: 200,
        });
      }
      throw new Error("unexpected URL: " + url);
    });
  }

  it("returns success when all checks passed", async () => {
    mockPullAndChecks("abc123", [
      { status: "completed", conclusion: "success" },
    ]);
    const result = await fetchCheckRunStatus("o", "r", 1, "token");
    expect(result.state).toBe("success");
    expect(result.sha).toBe("abc123");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("caches both PR and check-runs lookups within TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000_000));
    mockPullAndChecks("sha1", [
      { status: "completed", conclusion: "success" },
    ]);
    const first = await fetchCheckRunStatus("o", "r", 1, "token");
    expect(first.state).toBe("success");

    // Second call within TTL: both the PR cache and the check-runs cache
    // are warm, so no additional fetches are made. This is a change from
    // the pre-PR-cache behavior where the PR was always re-fetched.
    const before = fetchMock.mock.calls.length;
    vi.setSystemTime(new Date(1_000_000 + 30_000));
    const second = await fetchCheckRunStatus("o", "r", 1, "token");
    expect(second.state).toBe("success");
    expect(fetchMock.mock.calls.length - before).toBe(0);
  });

  it("cache expires after 60 seconds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(5_000_000));
    mockPullAndChecks("sha1", [{ status: "completed", conclusion: "success" }]);
    await fetchCheckRunStatus("o", "r", 1, "token");
    const before = fetchMock.mock.calls.length;
    // +61s → past TTL, expect both lookups to run again
    vi.setSystemTime(new Date(5_000_000 + 61_000));
    await fetchCheckRunStatus("o", "r", 1, "token");
    expect(fetchMock.mock.calls.length - before).toBe(2);
  });

  it("force-push is picked up once the 60s PR cache expires", async () => {
    // The shared PR cache means a force-push within 60s is NOT seen
    // immediately — both ciGreen and prMerged trade a 60s staleness
    // window for one API call per task per minute. After the TTL
    // expires, the next call fetches the fresh PR and the fresh
    // check-runs for the new SHA.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(10_000_000));
    let sha = "old";
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/pulls/")) {
        return new Response(
          JSON.stringify({ head: { sha }, state: "open", merged: false }),
          { status: 200 },
        );
      }
      if (url.includes("/check-runs")) {
        return new Response(
          JSON.stringify({
            total_count: 1,
            check_runs: [{ status: "completed", conclusion: "success" }],
          }),
          { status: 200 },
        );
      }
      throw new Error("unexpected");
    });
    await fetchCheckRunStatus("o", "r", 1, "token");
    sha = "new"; // force push
    const before = fetchMock.mock.calls.length;
    // Within TTL: no re-fetch.
    vi.setSystemTime(new Date(10_000_000 + 30_000));
    await fetchCheckRunStatus("o", "r", 1, "token");
    expect(fetchMock.mock.calls.length - before).toBe(0);
    // Past TTL: both caches expire, fresh PR + fresh check-runs.
    vi.setSystemTime(new Date(10_000_000 + 61_000));
    await fetchCheckRunStatus("o", "r", 1, "token");
    expect(fetchMock.mock.calls.length - before).toBe(2);
  });

  it("throws GithubChecksError on non-2xx response", async () => {
    fetchMock.mockResolvedValue(new Response("rate limited", { status: 429 }));
    await expect(fetchCheckRunStatus("o", "r", 1, "token")).rejects.toBeInstanceOf(
      GithubChecksError,
    );
  });

  it("throws on a malformed PR response missing head.sha", async () => {
    // A latent bug: unchecked `pull.head.sha` propagated `undefined` into
    // the cache key and the check-runs URL. Guard at the network boundary.
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/pulls/")) {
        return new Response(
          JSON.stringify({ head: {}, state: "open", merged: false }),
          { status: 200 },
        );
      }
      throw new Error("should not reach check-runs");
    });
    await expect(fetchCheckRunStatus("o", "r", 1, "token")).rejects.toBeInstanceOf(
      GithubChecksError,
    );
    // And no poisoned cache entry under an `undefined` key. The cache
    // instance is the InMemoryCache from the Cache<T> abstraction —
    // `.size()` is cheap here and reads from the module-level instance.
    expect(await (await _checkCache()).size()).toBe(0);
    // The PR cache is written only after every validation passed, so a
    // malformed response is not cached either.
    expect(await (await _prCache()).size()).toBe(0);
  });

  it("shares the PR cache between check-runs and pr-status lookups", async () => {
    // A task with both ciGreen and prMerged gates should produce only one
    // /pulls/:n fetch per 60s — both reads hit the shared PR cache.
    let pullCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/pulls/")) {
        pullCalls += 1;
        return new Response(
          JSON.stringify({ head: { sha: "abc" }, state: "open", merged: false }),
          { status: 200 },
        );
      }
      if (url.includes("/check-runs")) {
        return new Response(
          JSON.stringify({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] }),
          { status: 200 },
        );
      }
      throw new Error("unexpected");
    });
    // Real clock: both calls are well within 60s of each other, so the
    // Cache<T> TTL stays warm without any vi.useFakeTimers plumbing.
    await fetchCheckRunStatus("o", "r", 1, "token");
    await fetchPullRequestStatus("o", "r", 1, "token");
    expect(pullCalls).toBe(1);
  });

  it("error message does not include the response body", async () => {
    // Response bodies on some GitHub endpoints can contain tokens or
    // sensitive info. Our error should name only the status + path.
    fetchMock.mockResolvedValue(
      new Response('{"message":"secret","token":"ghs_abc"}', { status: 401 }),
    );
    try {
      await fetchCheckRunStatus("o", "r", 1, "token");
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as Error).message).not.toContain("ghs_abc");
      expect((err as Error).message).not.toContain("secret");
    }
  });
});

// ── classifyPullRequest ────────────────────────────────────────────────────

function pr(overrides: Partial<PullResponse> = {}): PullResponse {
  return {
    head: { sha: "abc123" },
    state: "open",
    merged: false,
    ...overrides,
  };
}

describe("classifyPullRequest", () => {
  it("open PR → open", () => {
    expect(classifyPullRequest(pr({ state: "open", merged: false })).state).toBe("open");
  });

  it("closed + merged → merged", () => {
    expect(classifyPullRequest(pr({ state: "closed", merged: true })).state).toBe("merged");
  });

  it("closed + unmerged → closed_unmerged (rejected)", () => {
    expect(classifyPullRequest(pr({ state: "closed", merged: false })).state).toBe(
      "closed_unmerged",
    );
  });

  it("open + merged (impossible combo) → unknown (fail closed)", () => {
    // GitHub shouldn't emit this, but if they do we treat it conservatively
    // instead of passing the gate on contradictory data.
    expect(classifyPullRequest(pr({ state: "open", merged: true })).state).toBe("unknown");
  });

  it("returns the head sha for correlation", () => {
    expect(classifyPullRequest(pr({ head: { sha: "feedface" } })).sha).toBe("feedface");
  });
});

// ── fetchPullRequestStatus + malformed response guards ────────────────────

describe("fetchPullRequestStatus", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await _clearCheckCache();
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns merged for a closed-merged PR", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ head: { sha: "x" }, state: "closed", merged: true }),
        { status: 200 },
      ),
    );
    const status = await fetchPullRequestStatus("o", "r", 1, "token");
    expect(status.state).toBe("merged");
  });

  it("throws on malformed response missing merged flag", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ head: { sha: "x" }, state: "closed" }),
        { status: 200 },
      ),
    );
    await expect(fetchPullRequestStatus("o", "r", 1, "token")).rejects.toBeInstanceOf(
      GithubChecksError,
    );
  });

  it("throws on malformed response with unknown state value", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ head: { sha: "x" }, state: "draft", merged: false }),
        { status: 200 },
      ),
    );
    await expect(fetchPullRequestStatus("o", "r", 1, "token")).rejects.toBeInstanceOf(
      GithubChecksError,
    );
  });

  it("propagates GithubChecksError on API failure", async () => {
    fetchMock.mockResolvedValue(new Response("nope", { status: 500 }));
    await expect(fetchPullRequestStatus("o", "r", 1, "token")).rejects.toBeInstanceOf(
      GithubChecksError,
    );
  });
});

// ── githubGet timeout ──────────────────────────────────────────────────────

/**
 * A slow GitHub must not pin the advance gate until the grounding
 * transaction times out: every `githubGet` request carries
 * `AbortSignal.timeout(GITHUB_GET_TIMEOUT_MS)` and a fired timeout
 * surfaces as an ordinary `GithubChecksError` (no status code, nothing
 * from a response: fetch rejected, there is none).
 *
 * The real clock is never waited on: `AbortSignal.timeout` is mocked to
 * hand back a signal we abort by hand, and the fetch mock behaves like
 * undici, rejecting with the signal's reason when the signal fires.
 */
describe("githubGet timeout", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let controllers: AbortController[];
  let timeoutSpy: ReturnType<typeof vi.spyOn>;
  let originalFetch: typeof globalThis.fetch;

  /** Resolves only by rejecting when the request's signal aborts, like a
   *  real timed-out fetch. A request without a signal is itself a failure. */
  function hangingFetch(_url: string, init?: RequestInit): Promise<Response> {
    const signal = init?.signal;
    if (!signal) return Promise.reject(new Error("fetch called without a signal"));
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }

  beforeEach(async () => {
    await _clearCheckCache();
    originalFetch = globalThis.fetch;
    controllers = [];
    timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      controllers.push(controller);
      return controller.signal;
    });
    fetchMock = vi.fn(hangingFetch);
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
  });

  it("exports the 5000 ms per-GET timeout budget", () => {
    expect(GITHUB_GET_TIMEOUT_MS).toBe(5000);
  });

  it("PR GET timeout rejects with a GithubChecksError naming the path, without a status", async () => {
    const call = fetchPullRequestStatus("o", "r", 7, "token");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(timeoutSpy).toHaveBeenCalledWith(GITHUB_GET_TIMEOUT_MS);
    // The mock receives a signal on the /pulls/ endpoint.
    expect(fetchMock.mock.calls[0]![1]!.signal).toBeInstanceOf(AbortSignal);
    controllers[0]!.abort();

    const err = await call.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubChecksError);
    const ghErr = err as GithubChecksError;
    expect(ghErr.status).toBeUndefined();
    expect(ghErr.message).toContain("/repos/o/r/pulls/7");
    expect(ghErr.message.toLowerCase()).toContain("timed out");
  });

  it("a timed-out PR fetch is not cached", async () => {
    const call = fetchPullRequest("o", "r", 7, "token").catch((e: unknown) => e);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controllers[0]!.abort();
    await expect(call).resolves.toBeInstanceOf(GithubChecksError);
    expect(await (await _prCache()).size()).toBe(0);
    expect(await (await _checkCache()).size()).toBe(0);
  });

  it("a stalled response body past the headers rejects with a status-less GithubChecksError and is not cached", async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      const signal = init!.signal!;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          signal.addEventListener("abort", () => c.error(signal.reason), { once: true });
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    });
    const call = fetchPullRequest("o", "r", 7, "token").catch((e: unknown) => e);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controllers[0]!.abort();

    const err = await call;
    expect(err).toBeInstanceOf(GithubChecksError);
    const ghErr = err as GithubChecksError;
    expect(ghErr.status).toBeUndefined();
    expect(ghErr.message).toContain("/repos/o/r/pulls/7");
    expect(ghErr.message.toLowerCase()).toContain("timed out");
    expect(await (await _prCache()).size()).toBe(0);
  });

  it("a non-abort body read failure is rethrown unchanged", async () => {
    const boom = new TypeError("terminated");
    fetchMock.mockImplementation(() => {
      const body = new ReadableStream<Uint8Array>({ start: (c) => c.error(boom) });
      return Promise.resolve(new Response(body, { status: 200 }));
    });
    const err = await fetchPullRequest("o", "r", 7, "token").catch((e: unknown) => e);
    expect(err).toBe(boom);
    expect(err).not.toBeInstanceOf(GithubChecksError);
  });

  it("a non-abort fetch error is rethrown unchanged, not mapped to a GithubChecksError", async () => {
    const boom = new TypeError("fetch failed");
    fetchMock.mockImplementation(() => Promise.reject(boom));
    const err = await fetchPullRequest("o", "r", 7, "token").catch((e: unknown) => e);
    expect(err).toBe(boom);
    expect(err).not.toBeInstanceOf(GithubChecksError);
    expect(await (await _prCache()).size()).toBe(0);
  });

  it("check-runs GET passes a fresh signal on both endpoints and a timeout fails closed", async () => {
    // The PR fetch succeeds; the check-runs fetch hangs until we abort it.
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes("/pulls/")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ head: { sha: SHA }, state: "open", merged: false }),
            { status: 200 },
          ),
        );
      }
      return hangingFetch(url, init);
    });
    const call = fetchCheckRunStatus("o", "r", 1, "token");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const prSignal = fetchMock.mock.calls[0]![1]!.signal;
    const checksSignal = fetchMock.mock.calls[1]![1]!.signal;
    // A signal on both endpoints, and a fresh one per request: each GET
    // gets its own full budget.
    expect(prSignal).toBeInstanceOf(AbortSignal);
    expect(checksSignal).toBeInstanceOf(AbortSignal);
    expect(prSignal).not.toBe(checksSignal);
    // The second request is the hanging check-runs GET (one signal per call).
    controllers[1]!.abort();

    const err = await call.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubChecksError);
    const ghErr = err as GithubChecksError;
    expect(ghErr.status).toBeUndefined();
    expect(ghErr.message).toContain("/commits/deadbeef/check-runs");
    expect(ghErr.message.toLowerCase()).toContain("timed out");
    // Failed lookups never enter the check-runs cache either.
    expect(await (await _checkCache()).size()).toBe(0);
  });

  it("success paths are unaffected by the signal plumbing", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes("/pulls/")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ head: { sha: "abc123" }, state: "closed", merged: true }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] }),
          { status: 200 },
        ),
      );
    });
    expect((await fetchPullRequestStatus("o", "r", 1, "token")).state).toBe("merged");
    const checks = await fetchCheckRunStatus("o", "r", 1, "token");
    expect(checks.state).toBe("success");
    // The completed PR fetch was served from the cache on the second call.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// ── Cache scope: entries are only served to the token that read them ───────

describe("cache scoped to the reading token", () => {
  const TOKEN_A = "ghs_secretTokenA";
  const TOKEN_B = "ghs_secretTokenB";
  const digest = (t: string) => createHash("sha256").update(t).digest("hex");

  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  /** Tokens (from the Authorization header) allowed to read the repo. */
  let allowed: Set<string>;
  let authSeen: string[];

  beforeEach(async () => {
    await _clearCheckCache();
    originalFetch = globalThis.fetch;
    allowed = new Set([TOKEN_A]);
    authSeen = [];
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>).Authorization!;
      authSeen.push(auth);
      const token = auth.replace(/^Bearer /, "");
      if (!allowed.has(token)) {
        return new Response("not found", { status: 404 });
      }
      if (String(url).includes("/pulls/")) {
        return new Response(
          JSON.stringify({ head: { sha: "sha1" }, state: "closed", merged: true }),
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
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    await _clearCheckCache();
  });

  it("keys carry an HMAC of the token under the deployment key, and neither keys nor values contain the token", async () => {
    const prSet = vi.spyOn(await _prCache(), "set");
    const checkSet = vi.spyOn(await _checkCache(), "set");
    await fetchCheckRunStatus("o", "r", 1, TOKEN_A);

    expect(prSet).toHaveBeenCalledTimes(1);
    expect(checkSet).toHaveBeenCalledTimes(1);
    const prKey = prSet.mock.calls[0]![0] as string;
    const checkKey = checkSet.mock.calls[0]![0] as string;
    // Key shape: `<scope>:owner/repo#pr` and `<scope>:owner/repo@sha`, with the
    // scope the HMAC of the token under the key derived from SESSION_SECRET.
    expect(prKey).toBe(`${scopeOf(TOKEN_A, SESSION_A)}:o/r#1`);
    expect(checkKey).toBe(`${scopeOf(TOKEN_A, SESSION_A)}:o/r@sha1`);
    // Not a bare digest of the token: that is a stable fingerprint of the
    // credential, the same on every deployment and checkable offline.
    expect(prKey.startsWith(`${digest(TOKEN_A)}:`)).toBe(false);
    expect(checkKey.startsWith(`${digest(TOKEN_A)}:`)).toBe(false);
    for (const call of [...prSet.mock.calls, ...checkSet.mock.calls]) {
      expect(call[0]).not.toContain(TOKEN_A);
      expect(JSON.stringify(call[1])).not.toContain(TOKEN_A);
      expect(call[0]).not.toContain(SESSION_A);
    }
    // Different tokens never share a scope.
    expect(digest(TOKEN_A)).not.toBe(digest(TOKEN_B));
    expect(scopeOf(TOKEN_A, SESSION_A)).not.toBe(scopeOf(TOKEN_B, SESSION_A));
  });

  it("a second token does not read the first token's warm check-run status", async () => {
    const first = await fetchCheckRunStatus("o", "r", 1, TOKEN_A);
    expect(first.state).toBe("success");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // B is refused by GitHub: the warm success of A must not answer for B.
    await expect(fetchCheckRunStatus("o", "r", 1, TOKEN_B)).rejects.toMatchObject({
      name: "GithubChecksError",
      status: 404,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(authSeen[2]).toBe(`Bearer ${TOKEN_B}`);

    // A is unaffected: still a hit, no new fetch.
    const again = await fetchCheckRunStatus("o", "r", 1, TOKEN_A);
    expect(again.state).toBe("success");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("a second token that may read the repo gets its own fetch and its own entry", async () => {
    allowed.add(TOKEN_B);
    await fetchCheckRunStatus("o", "r", 1, TOKEN_A);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await fetchCheckRunStatus("o", "r", 1, TOKEN_B);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(authSeen.slice(2)).toEqual([`Bearer ${TOKEN_B}`, `Bearer ${TOKEN_B}`]);
    // Both are now warm: neither refetches.
    await fetchCheckRunStatus("o", "r", 1, TOKEN_A);
    await fetchCheckRunStatus("o", "r", 1, TOKEN_B);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(await (await _prCache()).size()).toBe(2);
    expect(await (await _checkCache()).size()).toBe(2);
  });

  it("the check-run cache is scoped on its own: a token that reads the PR but not the checks is not served a hit", async () => {
    await fetchCheckRunStatus("o", "r", 1, TOKEN_A);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // B can read the PR (own PR-cache miss, answered 200) but GitHub
    // refuses its check-runs request; only a scoped check key makes B miss.
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>).Authorization!;
      authSeen.push(auth);
      if (String(url).includes("/pulls/")) {
        return new Response(
          JSON.stringify({ head: { sha: "sha1" }, state: "open", merged: false }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    });
    await expect(fetchCheckRunStatus("o", "r", 1, TOKEN_B)).rejects.toMatchObject({
      name: "GithubChecksError",
      status: 404,
    });
    expect(authSeen.slice(2)).toEqual([`Bearer ${TOKEN_B}`, `Bearer ${TOKEN_B}`]);
  });

  it("fetchPullRequestStatus is scoped the same way", async () => {
    const first = await fetchPullRequestStatus("o", "r", 1, TOKEN_A);
    expect(first.state).toBe("merged");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(fetchPullRequestStatus("o", "r", 1, TOKEN_B)).rejects.toBeInstanceOf(
      GithubChecksError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authSeen[1]).toBe(`Bearer ${TOKEN_B}`);

    const again = await fetchPullRequestStatus("o", "r", 1, TOKEN_A);
    expect(again.state).toBe("merged");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("the same token still gets one fetch per PR across both entry points", async () => {
    await fetchCheckRunStatus("o", "r", 1, TOKEN_A);
    await fetchPullRequestStatus("o", "r", 1, TOKEN_A);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes("/pulls/"))).toHaveLength(1);
  });
});

// ── The scope key: HKDF of SESSION_SECRET, used as an HMAC key ─────────────

describe("cache scope key is derived from SESSION_SECRET", () => {
  const TOKEN_A = "ghs_secretTokenA";
  const TOKEN_B = "ghs_secretTokenB";

  let originalFetch: typeof fetch;

  /** Reads the scope prefix off the key written for `o/r#1`. */
  async function scopeWrittenFor(token: string): Promise<string> {
    await _clearCheckCache();
    const set = vi.spyOn(await _prCache(), "set");
    await fetchPullRequestStatus("o", "r", 1, token);
    expect(set).toHaveBeenCalledTimes(1);
    const key = set.mock.calls[0]![0] as string;
    expect(key.endsWith(":o/r#1")).toBe(true);
    return key.slice(0, -":o/r#1".length);
  }

  beforeEach(async () => {
    await _clearCheckCache();
    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ head: { sha: "sha1" }, state: "open", merged: false }), {
        status: 200,
      }),
    ) as unknown as typeof fetch;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    await _clearCheckCache();
  });

  it("is the HMAC-SHA256 of the token under HKDF(SESSION_SECRET), not a hash of the secret or the token alone", async () => {
    expect(await scopeWrittenFor(TOKEN_A)).toBe(scopeOf(TOKEN_A, SESSION_A));
  });

  it("differs across tokens", async () => {
    expect(await scopeWrittenFor(TOKEN_A)).not.toBe(await scopeWrittenFor(TOKEN_B));
  });

  it("changes when SESSION_SECRET rotates, for the same token", async () => {
    const before = await scopeWrittenFor(TOKEN_A);
    keySource.SESSION_SECRET = SESSION_B;
    expect(await scopeWrittenFor(TOKEN_A)).toBe(scopeOf(TOKEN_A, SESSION_B));
    expect(await scopeWrittenFor(TOKEN_A)).not.toBe(before);
  });

  it("refuses the key and throws before any fetch when SESSION_SECRET is empty", async () => {
    keySource.SESSION_SECRET = "";
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    await expect(fetchPullRequestStatus("o", "r", 1, TOKEN_A)).rejects.toThrow(
      /SESSION_SECRET must be set/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("recovers on the next call once SESSION_SECRET is set again", async () => {
    keySource.SESSION_SECRET = "";
    await expect(fetchPullRequestStatus("o", "r", 1, TOKEN_A)).rejects.toThrow(
      /SESSION_SECRET must be set/,
    );
    // No cache or key reset in between: the failed derivation must not stay
    // memoised, so the next call derives from the secret that is set now.
    keySource.SESSION_SECRET = SESSION_A;
    const set = vi.spyOn(await _prCache(), "set");
    await fetchPullRequestStatus("o", "r", 2, TOKEN_A);
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0]![0]).toBe(`${scopeOf(TOKEN_A, SESSION_A)}:o/r#2`);
  });

  it("derives the key once per process, so one token keeps one scope across calls", async () => {
    const set = vi.spyOn(await _prCache(), "set");
    await fetchPullRequestStatus("o", "r", 1, TOKEN_A);
    await fetchPullRequestStatus("o", "r", 2, TOKEN_A);
    expect(set).toHaveBeenCalledTimes(2);
    const scopes = set.mock.calls.map((c) => String(c[0]).split(":")[0]);
    expect(scopes[0]).toBe(scopes[1]);
  });

  it("keys the scope on SESSION_SECRET alone, not on GITHUB_TOKEN_ENCRYPTION_KEY", async () => {
    // The mocked config also carries GITHUB_TOKEN_ENCRYPTION_KEY (a different
    // value), so a scope taken from that value instead of SESSION_SECRET (the
    // key source github-token-crypto.ts uses) is a visible difference.
    const scope = await scopeWrittenFor(TOKEN_A);
    expect(scope).toBe(scopeOf(TOKEN_A, SESSION_A));
    expect(scope).not.toBe(scopeOf(TOKEN_A, keySource.GITHUB_TOKEN_ENCRYPTION_KEY));
  });
});
