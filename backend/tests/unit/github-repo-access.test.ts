/**
 * `checkRepoReadable` classifies GitHub's answer to `GET /repos/{owner}/{repo}`
 * for one token, and `checkActorRepoAccess` resolves the acting user's own
 * stored token first. Every status class is its own case; the token must only
 * ever reach the `Authorization` header. A name `parseFullName` refuses is
 * `invalid_name` without a request, and `checkActorRepoAccess` answers it
 * before the user row is read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SESSION_SECRET = "test-session-secret-must-be-32chars!!";

const prismaMocks = vi.hoisted(() => ({ userFindUnique: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: { user: { findUnique: prismaMocks.userFindUnique } },
}));

vi.mock("../../src/config/index.js", async (orig) => {
  const actual = await orig<typeof import("../../src/config/index.js")>();
  return { ...actual, config: { ...actual.config, SESSION_SECRET: "test-session-secret-must-be-32chars!!", GITHUB_TOKEN_ENCRYPTION_KEY: undefined } };
});

import { checkActorRepoAccess, checkRepoReadable } from "../../src/services/github-repo-access.js";
import { GITHUB_GET_TIMEOUT_MS } from "../../src/services/github-checks.js";
import { encryptGithubToken } from "../../src/services/github-token-crypto.js";
import { logger } from "../../src/lib/logger.js";

const TOKEN = "gho_realisticLookingToken0123456789";
const fetchMock = vi.fn();

function answer(status: number, headers: Record<string, string> = {}) {
  fetchMock.mockResolvedValue(new Response(null, { status, headers }));
}

/** Every console method and every pino logger method; `calls()` lists what was logged. */
function spyOnEveryLogSink() {
  const spies = [
    ...(["log", "info", "warn", "error", "debug", "trace"] as const).map(m => vi.spyOn(console, m).mockImplementation(() => undefined)),
    ...(["trace", "debug", "info", "warn", "error", "fatal"] as const).map(m => vi.spyOn(logger, m).mockImplementation(() => undefined)),
  ];
  return { calls: () => spies.flatMap(spy => spy.mock.calls) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("checkRepoReadable", () => {
  it("answers readable for a 200 and sends the token only in the Authorization header", async () => {
    answer(200);
    expect(await checkRepoReadable("acme/widgets", TOKEN)).toBe("readable");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/acme/widgets");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(url).not.toContain(TOKEN);
    const carriers = Object.entries(init.headers as Record<string, string>).filter(([, value]) => value.includes(TOKEN));
    expect(carriers.map(([name]) => name)).toEqual(["Authorization"]);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("requests the 5 second timeout shared with the other GitHub reads", async () => {
    answer(200);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await checkRepoReadable("acme/widgets", TOKEN);
    expect(timeout).toHaveBeenCalledWith(GITHUB_GET_TIMEOUT_MS);
    expect(GITHUB_GET_TIMEOUT_MS).toBe(5_000);
  });

  it("answers unreadable for a 404", async () => {
    answer(404);
    expect(await checkRepoReadable("acme/widgets", TOKEN)).toBe("unreadable");
  });

  it("answers unreadable for a plain 403", async () => {
    answer(403);
    expect(await checkRepoReadable("acme/widgets", TOKEN)).toBe("unreadable");
  });

  it("answers unreadable for a 403 whose rate limit is not used up", async () => {
    answer(403, { "x-ratelimit-remaining": "4999" });
    expect(await checkRepoReadable("acme/widgets", TOKEN)).toBe("unreadable");
  });

  it("answers unavailable for a 403 with x-ratelimit-remaining 0", async () => {
    answer(403, { "x-ratelimit-remaining": "0" });
    expect(await checkRepoReadable("acme/widgets", TOKEN)).toBe("unavailable");
  });

  it("answers unavailable for a 403 with a retry-after header", async () => {
    answer(403, { "retry-after": "60" });
    expect(await checkRepoReadable("acme/widgets", TOKEN)).toBe("unavailable");
  });

  it("answers token_invalid for a 401", async () => {
    answer(401);
    expect(await checkRepoReadable("acme/widgets", TOKEN)).toBe("token_invalid");
  });

  it.each([500, 502, 503, 429, 400, 410, 451, 304])("answers unavailable for a %i", async (status) => {
    answer(status);
    expect(await checkRepoReadable("acme/widgets", TOKEN)).toBe("unavailable");
  });

  it("answers unavailable when the request times out", async () => {
    fetchMock.mockRejectedValue(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    expect(await checkRepoReadable("acme/widgets", TOKEN)).toBe("unavailable");
  });

  it("answers unavailable on a network error and keeps the token out of the result", async () => {
    fetchMock.mockRejectedValue(new Error(`socket hang up while sending Bearer ${TOKEN}`));
    const logged = spyOnEveryLogSink();
    const result = await checkRepoReadable("acme/widgets", TOKEN);
    expect(result).toBe("unavailable");
    expect(result).not.toContain(TOKEN);
    // Nothing is logged at all, and in particular nothing that carries the token.
    expect(logged.calls()).toEqual([]);
  });

  it.each([
    ["a parent segment as owner", "../user"],
    ["a current-directory segment as repo", "acme/."],
    ["a parent segment as repo", "acme/.."],
    ["a query string", "acme/widgets?x=1"],
    ["an encoded dot segment", "acme/%2e%2e"],
    ["a space", "ac me/widgets"],
    ["a third segment", "acme/widgets/extra"],
    ["an empty repo", "acme/"],
    ["an empty owner", "/widgets"],
    ["no slash", "acme"],
  ])("answers invalid_name without a request for %s", async (_label, name) => {
    expect(await checkRepoReadable(name, TOKEN)).toBe("invalid_name");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts the characters GitHub allows in names", async () => {
    answer(200);
    expect(await checkRepoReadable("Acme-Corp/my_repo.v2", TOKEN)).toBe("readable");
    expect(fetchMock.mock.calls[0]![0]).toBe("https://api.github.com/repos/Acme-Corp/my_repo.v2");
  });
});

describe("checkActorRepoAccess", () => {
  it("uses the token of the user it is asked about", async () => {
    prismaMocks.userFindUnique.mockResolvedValue({ githubAccessToken: TOKEN });
    answer(200);
    expect(await checkActorRepoAccess("user-1", "acme/widgets")).toBe("readable");
    expect(prismaMocks.userFindUnique).toHaveBeenCalledWith({ where: { id: "user-1" } });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("decrypts an encrypted stored token before sending it", async () => {
    prismaMocks.userFindUnique.mockResolvedValue({ githubAccessToken: encryptGithubToken(TOKEN, { SESSION_SECRET }) });
    answer(200);
    expect(await checkActorRepoAccess("user-1", "acme/widgets")).toBe("readable");
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it.each([
    ["a null token column", { githubAccessToken: null }],
    ["an empty token column", { githubAccessToken: "" }],
    ["a token that cannot be decrypted", { githubAccessToken: "v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA:AAAA" }],
    ["a missing user row", null],
  ])("answers not_connected without a request for %s", async (_label, row) => {
    prismaMocks.userFindUnique.mockResolvedValue(row);
    expect(await checkActorRepoAccess("user-1", "acme/widgets")).toBe("not_connected");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers invalid_name for a malformed name without a user read and without a request", async () => {
    prismaMocks.userFindUnique.mockResolvedValue({ githubAccessToken: TOKEN });
    expect(await checkActorRepoAccess("user-1", "acme/wid%gets")).toBe("invalid_name");
    expect(prismaMocks.userFindUnique).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes GitHub's answer through", async () => {
    prismaMocks.userFindUnique.mockResolvedValue({ githubAccessToken: TOKEN });
    answer(404);
    expect(await checkActorRepoAccess("user-1", "acme/widgets")).toBe("unreadable");
  });
});
