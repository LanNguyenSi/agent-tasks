import { httpUrl } from "../../lib/url-guard.js";

/** What a `prUrl` names, read as a browser reads the link. */
export type PrUrlReading =
  | { kind: "other_host" }
  | { kind: "unreadable" }
  | { kind: "pull"; owner: string; repo: string; number: number };

/** Answer text for a github.com URL that `readPrUrl` cannot read. */
export const UNREADABLE_PR_URL_MESSAGE =
  "A prUrl on github.com must be a pull request URL, https://github.com/{owner}/{repo}/pull/{number}, " +
  "with a number from 1 to 2147483647.";

/**
 * The one parse of a `prUrl` a request sends. On the GitHub host (any spelling
 * the URL parser resolves to github.com or www.github.com) the path has to be
 * /{owner}/{repo}/pull/{number}, with single slashes, no percent-encoding up to
 * the number and a number that fits the column; anything else there is
 * unreadable. Text that is not a URL, or a URL on another host, is left alone.
 */
export function readPrUrl(url: string): PrUrlReading {
  if (!URL.canParse(url)) return { kind: "other_host" };
  // The parser lower-cases the host of an http(s) URL; a trailing dot stays.
  const { hostname, pathname } = new URL(url);
  const host = hostname.replace(/\.$/, "");
  if (host !== "github.com" && host !== "www.github.com") return { kind: "other_host" };
  const path = pathname.match(/^\/([^/%]+)\/([^/%]+)\/pull\/(\d+)(?:\/.*)?$/);
  if (!path) return { kind: "unreadable" };
  const [, owner, repo, digits] = path;
  const number = Number(digits);
  // The column is a 32-bit integer.
  if (number < 1 || number > 2_147_483_647) return { kind: "unreadable" };
  return { kind: "pull", owner, repo, number };
}

const pullUrl = (owner: string, repo: string, number: number) => `https://github.com/${owner}/${repo}/pull/${number}`;

/**
 * The spelling a link is stored in: https://github.com/{owner}/{repo}/pull/{number},
 * the one the readers of stored links accept. A URL that does not read as a
 * pull request is returned as it is.
 */
export function canonicalPrUrl(url: string): string {
  const reading = readPrUrl(url);
  return reading.kind === "pull" ? pullUrl(reading.owner, reading.repo, reading.number) : url;
}

/** Whether two links read as the same pull request (GitHub names ignore case). */
export function samePullRequest(left: string, right: string): boolean {
  return canonicalPrUrl(left).toLowerCase() === canonicalPrUrl(right).toLowerCase() && readPrUrl(left).kind === "pull";
}

/**
 * The `prUrl` of the verbs that submit a pull request (finish and submit-pr):
 * an http(s) URL on the GitHub host. Whether it is a readable pull request URL
 * is answered by the guard, the same way for every write path.
 */
export const githubPrUrlInput = httpUrl().refine(
  (url) => readPrUrl(url).kind !== "other_host",
  "prUrl must be a github.com pull request URL",
);
