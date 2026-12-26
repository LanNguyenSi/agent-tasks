// PR-number derivation from a pull-request URL, for the human edit form.
// The backend's prPresent gate requires BOTH prUrl and prNumber; agents set
// the number explicitly (task_submit_pr), the UI derives it from the
// canonical URL instead so a human never has to type it.

/**
 * Extract the pull-request number from a github.com pull-request URL, or null
 * for any other text. It reads the link as the backend does: the URL parser
 * names the host, and the path is /{owner}/{repo}/pull/{n}. A link on another
 * host names no number here, so the form sends none with it.
 */
export function parsePrNumberFromUrl(url: string): number | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!/^(www\.)?github\.com\.?$/.test(parsed.hostname)) return null;
  const match = parsed.pathname.match(/^\/[^/%]+\/[^/%]+\/pull\/(\d+)(?:\/|$)/);
  if (!match) return null;
  const n = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * True only for http(s) URLs. Guard a user/agent-supplied URL (e.g. task.prUrl)
 * with this before rendering it as an `<a href>`: a `javascript:` / `data:` URL
 * would otherwise execute on click (stored XSS). The backend allowlists the
 * scheme too — this is defense in depth at the render boundary.
 */
export function isHttpUrl(value: string | null | undefined): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}
