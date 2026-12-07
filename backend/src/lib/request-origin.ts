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
