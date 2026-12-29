/**
 * GitHub Check Runs query — used by the `ciGreen` transition gate.
 *
 * Intentionally minimal: one entry point `fetchCheckRunStatus` that takes
 * (owner, repo, prNumber, token) and returns a classified status. The
 * caller (transition-rules.ts) decides what to do with a `failing` or
 * `pending` result.
 *
 * ## Fail-closed semantics
 *
 * Any network/API error propagates up to the caller as a thrown
 * `GithubChecksError`. The rule evaluator catches and treats an error as
 * blocking — i.e. if GitHub is unreachable or the token expired, the
 * transition is blocked with a clear message and the admin force path
 * is still available. Fail-open would silently bypass the gate, which
 * defeats the purpose of enforcing "green CI before done".
 *
 * ## Caching
 *
 * Responses are cached for 60 seconds. Two independent caches (one for
 * PR objects keyed by prNumber, one for classified check-run results
 * keyed by sha, both scoped to the token that read them) sit behind
 * the Cache<T> abstraction from `services/cache.ts`. Single-instance
 * deploys get the legacy
 * InMemoryCache (FIFO eviction, 1000-entry budget); multi-instance
 * deploys with REDIS_URL set share a RedisCache so the GitHub API hit
 * rate stays 1/N × request rate instead of fanning out linearly by pod
 * count. Backend selection is transparent to callers.
 *
 * Cache failures degrade gracefully to a cache miss — a Redis outage
 * never blocks a request, it just pays the GitHub API cost.
 */

import { createHmac, hkdfSync } from "node:crypto";
import { getCache, type Cache } from "./cache.js";

export interface CheckRunStatus {
  /** One of: success, failing, pending, empty, unknown.
   *  - `success`: every check run ended in success (or neutral/skipped)
   *  - `failing`: at least one check run ended in a failure state
   *  - `pending`: at least one check run is still queued or in_progress
   *  - `empty`: no check runs are configured for this commit
   *  - `unknown`: unexpected conclusion value from GitHub (fail-safe)
   */
  state: "success" | "failing" | "pending" | "empty" | "unknown";
  total: number;
  successful: number;
  failing: number;
  pending: number;
  /** The commit SHA the status was computed against. */
  sha: string;
}

export class GithubChecksError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "GithubChecksError";
  }
}

interface CheckRunsResponse {
  total_count: number;
  check_runs: Array<{
    status: "queued" | "in_progress" | "completed";
    conclusion:
      | "success"
      | "failure"
      | "neutral"
      | "cancelled"
      | "skipped"
      | "timed_out"
      | "action_required"
      | "stale"
      | null;
  }>;
}

/** Shape of what we consume from GitHub's `GET /repos/:o/:r/pulls/:n`.
 *  We only read the fields we actually use — `merged`, `state`, and
 *  `head.sha` — but typed conservatively so a missing field throws
 *  instead of silently producing nonsense. */
export interface PullResponse {
  head: { sha: string };
  state: "open" | "closed";
  merged: boolean;
  /** The merge commit once `merged` is true; before that GitHub names a test merge. */
  merge_commit_sha?: string | null;
}

// ── Caches ──────────────────────────────────────────────────────────────────
//
// Two independent caches, both 60s TTL:
//
// - `prCache`: keyed by (token scope, owner, repo, prNumber). Shared between
//   fetchCheckRunStatus and fetchPullRequestStatus so a task with both
//   `ciGreen` and `prMerged` gates only makes one PR fetch per 60s.
// - `checkCache`: keyed by (token scope, owner, repo, sha). Sha-keyed so a
//   force-push invalidates naturally; a PR-number key would return stale
//   check runs after a force push.
//
// Both keys start with a scope derived from the GitHub token that read the
// state: hex HMAC-SHA256 of the token under a key derived from SESSION_SECRET
// (HKDF-SHA256 with its own purpose string; stable across restarts and across
// instances that share the secret), so a cache key carries no fingerprint of
// a credential that is the same in every installation or reusable offline. The token itself never reaches a key or the shared Redis. A hit
// therefore proves only that this same token read that state within the TTL:
// a project can point `githubRepo` at any owner/repo, so an unscoped key
// would let one team's warm entry answer the gate for a repo the caller's own
// token cannot read. A SESSION_SECRET rotation (or the
// first deploy of this keyed scope) changes every scope once, so every entry
// misses once and the 60s TTL clears the old keys; nothing else needs
// invalidating.
//
// Backend is chosen by `getCache` — in-memory (default) or Redis (when
// REDIS_URL is configured). See services/cache.ts.

const CACHE_TTL_MS = 60_000;
// Only honoured by the InMemoryCache backend — Redis evicts on TTL only.
const CACHE_MAX_ENTRIES = 1000;

// Lazily-initialized module-level caches. `getCache` is async because the
// Redis backend dynamically imports ioredis only when configured — we
// resolve the promise on first access and reuse the instance thereafter.
let _checkCachePromise: Promise<Cache<CheckRunStatus>> | null = null;
let _prCachePromise: Promise<Cache<PullResponse>> | null = null;

function checkCache(): Promise<Cache<CheckRunStatus>> {
  if (!_checkCachePromise) {
    _checkCachePromise = getCache<CheckRunStatus>("gh:check", {
      maxEntries: CACHE_MAX_ENTRIES,
    });
  }
  return _checkCachePromise;
}

function prCache(): Promise<Cache<PullResponse>> {
  if (!_prCachePromise) {
    _prCachePromise = getCache<PullResponse>("gh:pr", {
      maxEntries: CACHE_MAX_ENTRIES,
    });
  }
  return _prCachePromise;
}

/** The secret the cache scope key is derived from (see `deriveScopeKey`). */
export type GithubCacheScopeKeySource = {
  SESSION_SECRET?: string;
};

const SCOPE_HKDF_INFO = "agent-tasks github-cache-scope hmac-sha256 v1";
const SCOPE_KEY_BYTES = 32;

/**
 * The HMAC key every cache scope is computed under: HKDF-SHA256 of
 * `SESSION_SECRET` with a purpose string of its own, so the scope key never
 * equals the session secret or the key `github-token-crypto.ts` derives from
 * the same value. Nothing here logs or returns the material or the key.
 */
function deriveScopeKey(source: GithubCacheScopeKeySource): Buffer {
  const material = source.SESSION_SECRET;
  if (!material) {
    throw new Error("SESSION_SECRET must be set to derive the GitHub cache scope key");
  }
  return Buffer.from(
    hkdfSync("sha256", material, Buffer.alloc(0), SCOPE_HKDF_INFO, SCOPE_KEY_BYTES),
  );
}

// Derived once per process, on first use. `config` is imported lazily rather
// than at module load: it validates the environment eagerly (and exits on a
// missing SESSION_SECRET), and this module is also pulled in for its
// `GITHUB_GET_TIMEOUT_MS` export and by tests that never build a cache key.
let _scopeKeyPromise: Promise<Buffer> | null = null;

function scopeKey(): Promise<Buffer> {
  if (!_scopeKeyPromise) {
    const pending = import("../config/index.js").then(({ config }) => deriveScopeKey(config));
    _scopeKeyPromise = pending;
    // A failure to derive (no key material) must not stick: a caller that
    // fixes its environment gets a working key on the next call.
    void pending.catch(() => {
      if (_scopeKeyPromise === pending) _scopeKeyPromise = null;
    });
  }
  return _scopeKeyPromise;
}

/**
 * Cache scope for a credential: hex HMAC-SHA256 under the deployment key,
 * never the token and never an unkeyed digest of it (which any observer of
 * one cache key could check against a candidate token, across deployments).
 */
async function tokenScope(token: string): Promise<string> {
  const key = await scopeKey();
  return createHmac("sha256", key).update(token).digest("hex");
}

async function checkCacheKey(
  token: string,
  owner: string,
  repo: string,
  sha: string,
): Promise<string> {
  return `${await tokenScope(token)}:${owner}/${repo}@${sha}`;
}

async function prCacheKey(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<string> {
  return `${await tokenScope(token)}:${owner}/${repo}#${prNumber}`;
}

/**
 * Test-only: clear both caches and force the next access to allocate a
 * fresh instance, and drop the derived cache-scope key so a test that
 * swapped the key source sees the new one. Product code must not call this.
 */
export async function _clearCheckCache(): Promise<void> {
  if (_checkCachePromise) {
    const c = await _checkCachePromise;
    await c.clear();
  }
  if (_prCachePromise) {
    const c = await _prCachePromise;
    await c.clear();
  }
  _checkCachePromise = null;
  _prCachePromise = null;
  _scopeKeyPromise = null;
}

/**
 * Test-only accessors. Return the current cache instance (allocating
 * one if needed) so tests can introspect state via the Cache interface
 * — `await _checkCache().size()` replaces the legacy `_checkCache.size`
 * direct-Map access. Returns `-1` for size on backends that don't count
 * efficiently (Redis).
 */
export function _checkCache(): Promise<Cache<CheckRunStatus>> {
  return checkCache();
}
export function _prCache(): Promise<Cache<PullResponse>> {
  return prCache();
}

// ── Classifier ──────────────────────────────────────────────────────────────

/**
 * Reduce a list of check runs to a single state.
 *
 * Precedence (high → low): pending > failing > empty > success.
 * Rationale: if anything is still running, the CI result isn't final —
 * block until it settles. If anything failed, block immediately even if
 * others succeeded.
 */
export function classifyCheckRuns(runs: CheckRunsResponse["check_runs"], sha: string): CheckRunStatus {
  let successful = 0;
  let failing = 0;
  let pending = 0;
  let unknown = 0;

  for (const run of runs) {
    if (run.status === "queued" || run.status === "in_progress") {
      pending += 1;
      continue;
    }
    // status === "completed"
    switch (run.conclusion) {
      case "success":
      case "neutral":
      case "skipped":
        successful += 1;
        break;
      case "failure":
      case "cancelled":
      case "timed_out":
      case "action_required":
      case "stale":
        failing += 1;
        break;
      case null:
        // A completed run with no conclusion is GitHub-side weirdness; treat
        // as pending so we don't accidentally pass.
        pending += 1;
        break;
      default:
        unknown += 1;
    }
  }

  const total = runs.length;
  if (total === 0) {
    return { state: "empty", total: 0, successful: 0, failing: 0, pending: 0, sha };
  }
  if (pending > 0) {
    return { state: "pending", total, successful, failing, pending, sha };
  }
  if (failing > 0) {
    return { state: "failing", total, successful, failing, pending, sha };
  }
  if (unknown > 0) {
    // Conservative: unrecognized conclusion → fail closed.
    return { state: "unknown", total, successful, failing, pending, sha };
  }
  return { state: "success", total, successful, failing, pending, sha };
}

// ── GitHub API calls ────────────────────────────────────────────────────────

/**
 * Per-request cap for every GitHub GET made from this module. A slow
 * GitHub must not be able to push the advance-gate refusal past the 20 s
 * grounding transaction: the sequential worst case on one edge (PR
 * fetch, check-runs fetch, the fresh-head provider with its own 5 s,
 * and the prMerged PR fetch, which then reads the warm 60 s PR cache)
 * stays under the 20 s transaction timeout. Same budget as the grounding
 * head/merge providers (`AbortSignal.timeout(5000)` in
 * grounding-context.ts).
 */
export const GITHUB_GET_TIMEOUT_MS = 5_000;

async function githubGet<T>(path: string, token: string): Promise<T> {
  const signal = AbortSignal.timeout(GITHUB_GET_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`https://api.github.com${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal,
    });
  } catch (err) {
    // The timeout (or any abort of our signal) must reach the caller as
    // an ordinary GitHub API failure: a `GithubChecksError` with no
    // status code, so the rule evaluator reports
    // `GitHub API error (unknown)` and blocks the transition. Nothing
    // from a response is involved: fetch rejected, so there is none.
    if (signal.aborted) {
      throw new GithubChecksError(
        `GitHub API request to ${path} timed out after ${GITHUB_GET_TIMEOUT_MS} ms`,
      );
    }
    throw err;
  }
  if (!res.ok) {
    // Don't include response body in the error — it can contain tokens on
    // some endpoints, and we pass this message back to users via the
    // transition error response. Keep it to status + path.
    throw new GithubChecksError(
      `GitHub API ${res.status} on ${path}`,
      res.status,
    );
  }
  // The signal stays live while the body streams: a GitHub that sends
  // headers and then stalls the body aborts here, not in fetch.
  try {
    return (await res.json()) as T;
  } catch (err) {
    if (signal.aborted) {
      throw new GithubChecksError(
        `GitHub API request to ${path} timed out after ${GITHUB_GET_TIMEOUT_MS} ms`,
      );
    }
    throw err;
  }
}

/**
 * Fetch a PR and cache the result for 60s. Used by both
 * `fetchCheckRunStatus` (reads `head.sha`) and `fetchPullRequestStatus`
 * (reads `merged` + `state`), so a task with both gates active only
 * makes one network call per 60s.
 *
 * Validates the unchecked cross-network fields. Without these guards,
 * a malformed GitHub response propagates `undefined` into downstream
 * cache keys and URLs, producing stable-but-wrong cache entries.
 *
 * With `afterMerge`, a cached answer counts only when it says merged: one that
 * does not is from before the merge, so GitHub is asked again.
 *
 * Throws `GithubChecksError` on any API failure.
 */
export async function fetchPullRequest(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
  { afterMerge = false }: { afterMerge?: boolean } = {},
): Promise<PullResponse> {
  const key = await prCacheKey(token, owner, repo, prNumber);
  const cache = await prCache();
  const cached = await cache.get(key);
  if (cached && (cached.merged || !afterMerge)) return cached;

  const pull = await githubGet<PullResponse>(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
    token,
  );

  const sha = pull?.head?.sha;
  if (typeof sha !== "string" || sha.length === 0) {
    throw new GithubChecksError("Malformed PR response: missing head.sha");
  }
  if (pull.state !== "open" && pull.state !== "closed") {
    throw new GithubChecksError(`Malformed PR response: unexpected state "${pull.state}"`);
  }
  if (typeof pull.merged !== "boolean") {
    throw new GithubChecksError("Malformed PR response: missing merged flag");
  }

  await cache.set(key, pull, CACHE_TTL_MS);
  return pull;
}

/**
 * Fetch the HEAD SHA of a PR and the check runs for that SHA. Returns a
 * classified status. Cache is keyed by (owner, repo, sha) — not by PR
 * number — so a force-push that moves the head gets a fresh lookup on
 * the next call even if the previous SHA was still warm.
 *
 * Throws `GithubChecksError` on any API failure.
 */
export async function fetchCheckRunStatus(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
): Promise<CheckRunStatus> {
  const pull = await fetchPullRequest(owner, repo, prNumber, token);
  const sha = pull.head.sha;
  const key = await checkCacheKey(token, owner, repo, sha);

  const cache = await checkCache();
  const cached = await cache.get(key);
  if (cached) return cached;

  const checks = await githubGet<CheckRunsResponse>(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${sha}/check-runs?per_page=100`,
    token,
  );
  const status = classifyCheckRuns(checks.check_runs, sha);
  await cache.set(key, status, CACHE_TTL_MS);
  return status;
}

// ── Pull request merge status ───────────────────────────────────────────────

export interface PullRequestStatus {
  /** One of:
   *  - `merged`: PR was merged into the base branch
   *  - `open`: PR is still open
   *  - `closed_unmerged`: PR was closed without merging (rejected)
   *  - `unknown`: GitHub returned an unexpected combination of state/merged
   */
  state: "merged" | "open" | "closed_unmerged" | "unknown";
  /** Head commit SHA — useful for log correlation with check-runs status. */
  sha: string;
}

/**
 * Classify a fetched PR object into a single merge state. Pure — exposed
 * for testability. Separate from `fetchPullRequest` so tests can exercise
 * the classification without mocking fetch.
 */
export function classifyPullRequest(pull: PullResponse): PullRequestStatus {
  const sha = pull.head.sha;
  if (pull.state === "open") {
    if (pull.merged) {
      // GitHub shouldn't produce this combination, but fail closed if it does.
      return { state: "unknown", sha };
    }
    return { state: "open", sha };
  }
  // state === "closed"
  if (pull.merged) return { state: "merged", sha };
  return { state: "closed_unmerged", sha };
}

/**
 * Fetch the PR and classify its merge state. Fail-closed on malformed
 * response or API error — caller treats anything non-`merged` as a
 * failed rule evaluation. `afterMerge` as on `fetchPullRequest`.
 */
export async function fetchPullRequestStatus(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
  options: { afterMerge?: boolean } = {},
): Promise<PullRequestStatus> {
  const pull = await fetchPullRequest(owner, repo, prNumber, token, options);
  return classifyPullRequest(pull);
}
