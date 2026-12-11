/**
 * Origin allowlist helpers shared by the CORS middleware and the logout
 * handler, so both read `CORS_ORIGINS` the same way.
 */

/**
 * Parse a comma-separated allowlist: split on `,`, trim each entry, drop
 * empty entries (an empty entry never matches a real origin).
 */
export function parseOriginAllowlist(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Is an `Origin` header value in the allowlist? Exact string match: no
 * wildcard, no case folding, no trailing-slash tolerance. `null` and the empty
 * string never match, because empty allowlist entries are dropped.
 */
export function isAllowedOrigin(origin: string, allowlist: string): boolean {
  return parseOriginAllowlist(allowlist).includes(origin);
}

/**
 * Does the request carry an `Origin` header that is not in the allowlist? A
 * browser sends `Origin` on every cross-origin POST, including a form POST
 * from a same-site sibling origin that carries the session cookie, so a
 * state-changing route that needs no JSON body refuses such a request with
 * this check. `null` and the empty string count as foreign. A request with no
 * `Origin` header (a non-browser caller) is not foreign.
 */
export function hasForeignOrigin(origin: string | undefined, allowlist: string): boolean {
  return origin !== undefined && !isAllowedOrigin(origin, allowlist);
}
