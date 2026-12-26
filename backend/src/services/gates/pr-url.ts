/** What a `prUrl` names, read as a browser reads the link. */
export type PrUrlReading =
  | { kind: "other_host" }
  | { kind: "unreadable" }
  | { kind: "pull"; number: number; canonicalUrl: string };

/**
 * The one parse of a `prUrl`. On the GitHub host (any spelling the URL parser
 * resolves to github.com or www.github.com) the path has to be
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
  return { kind: "pull", number, canonicalUrl: `https://github.com/${owner}/${repo}/pull/${number}` };
}
