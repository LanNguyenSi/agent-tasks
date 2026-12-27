/**
 * Whether the acting user's own GitHub connection can read a repository.
 *
 * Linking a project to `owner/repo` is accepted only when the human making the
 * change can read that repository with their own stored OAuth token. There is
 * no fallback to a team delegate or any other token, no caching, and every
 * failure refuses the link: a missing token, a rejected token, an unreadable
 * repository, an unreachable GitHub and a name that is not a valid
 * `owner/repo` each have their own answer.
 *
 * The token goes only into the `Authorization` header of the request. It is
 * never part of a returned value, an error or a log line.
 */
import { prisma } from "../lib/prisma.js";
import { decryptGithubToken } from "./github-token-crypto.js";
import { GITHUB_GET_TIMEOUT_MS } from "./github-checks.js";

export type RepoReadability =
  /** The repository answered 2xx for this token. */
  | "readable"
  /** 404 or 403: the repository does not exist for this token or is not readable by it. */
  | "unreadable"
  /** The name is not `owner/repo` made of the characters GitHub allows (or a part is `.` or `..`): refused before any user read or request. */
  | "invalid_name"
  /** 401: GitHub rejected the token itself. */
  | "token_invalid"
  /** Timeout, network error, 5xx, 429, a rate-limited 403 or any other unexpected answer. */
  | "unavailable";

/** `readable` and `unreadable` plus the cases that stop before GitHub is asked. */
export type ActorRepoAccess = RepoReadability | "not_connected";

// GitHub owner and repository names are limited to these characters. Anything
// else, and the dot-only names `.` and `..`, is refused before a request is
// built: a `..` segment would let the URL resolve to a different endpoint than
// the repository the caller named.
const NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

function parseFullName(fullName: string): { owner: string; repo: string } | null {
  const parts = fullName.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts as [string, string];
  for (const part of [owner, repo]) {
    if (!NAME_PATTERN.test(part) || /^\.+$/.test(part)) return null;
  }
  return { owner, repo };
}

/** Reads `GET /repos/{owner}/{repo}` with the given token and classifies the answer. */
export async function checkRepoReadable(fullName: string, token: string): Promise<RepoReadability> {
  const parsed = parseFullName(fullName);
  if (!parsed) return "invalid_name";
  let res: Response;
  try {
    res = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(GITHUB_GET_TIMEOUT_MS),
    });
  } catch {
    // Timeout or network failure. The error is dropped on purpose: nothing
    // from the request, including the token, may leave this function.
    return "unavailable";
  }
  // Only the status and two headers are read. The body is never needed.
  void res.body?.cancel().catch(() => undefined);
  if (res.status >= 200 && res.status < 300) return "readable";
  if (res.status === 401) return "token_invalid";
  if (res.status === 403) {
    const rateLimited = res.headers.get("x-ratelimit-remaining") === "0" || res.headers.get("retry-after") !== null;
    return rateLimited ? "unavailable" : "unreadable";
  }
  if (res.status === 404) return "unreadable";
  // 429, 5xx, an unfollowed redirect or any other status: fail closed.
  return "unavailable";
}

/** The user's own stored GitHub token, or null when there is none that can be read. */
export async function readOwnGithubToken(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  return decryptGithubToken(user?.githubAccessToken);
}

/**
 * Resolves the acting user's own stored GitHub token and checks the repository
 * with it. A malformed name answers `invalid_name` before the user row is
 * read; a user without a token, or with one that cannot be decrypted, is
 * `not_connected`. Neither case makes a request.
 */
export async function checkActorRepoAccess(userId: string, fullName: string): Promise<ActorRepoAccess> {
  if (!parseFullName(fullName)) return "invalid_name";
  const token = await readOwnGithubToken(userId);
  if (!token) return "not_connected";
  return checkRepoReadable(fullName, token);
}
