import { z } from "zod";
import { urlString } from "../lib/zod-formats.js";

// docker-compose.prod.yml forwards some optional settings with an empty
// default (`${VAR:-}`), so an unset variable arrives as "". zod's .default()
// and .optional() only react to undefined, so map "" to undefined first and
// let the schema default apply.
const emptyAsUnset = (value: unknown) => (value === "" ? undefined : value);

// Like emptyAsUnset, and also trims: a whitespace-only value is unset, any
// other string is used without its surrounding whitespace.
const trimmedOrUnset = (value: unknown) => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

// ALLOW_REGISTRATION is a switch, not a z.coerce.boolean() value (that would
// make the string "false" true). Unset, empty or whitespace-only means the
// default (open); "true" and "false" are accepted in any letter case; any
// other value refuses startup with the message below, so a typo like "no"
// cannot silently leave a closed-by-intent instance open.
const registrationSwitch = z.preprocess(
  (value) => {
    const trimmed = trimmedOrUnset(value);
    return typeof trimmed === "string" ? trimmed.toLowerCase() : trimmed;
  },
  z
    .enum(["true", "false"], { error: 'ALLOW_REGISTRATION must be "true" or "false" (or unset or empty for open)' })
    .default("true")
    .transform((value) => value === "true"),
);

const configSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(3001),
  DATABASE_URL: urlString(),
  GITHUB_CLIENT_ID: z.string().default(""),
  GITHUB_CLIENT_SECRET: z.string().default(""),
  SESSION_SECRET: z.string().min(32),
  // 32-byte key (hex or base64) used to encrypt OIDC client secrets at rest.
  // Required as soon as any SsoConnection exists; optional otherwise.
  SSO_ENCRYPTION_KEY: z.string().default(""),
  // Key material for the encryption of stored GitHub OAuth tokens (see
  // services/github-token-crypto.ts). Optional: empty or whitespace-only means
  // unset, and the key is then derived from SESSION_SECRET. A set value is
  // trimmed (the trimmed value is the key material, so a padded value equals
  // the unpadded one) and must then be at least 32 characters, the same floor
  // as SESSION_SECRET; a shorter one refuses startup. Rotating whichever
  // value is in effect makes stored tokens unreadable (users reconnect GitHub).
  GITHUB_TOKEN_ENCRYPTION_KEY: z.preprocess(trimmedOrUnset, z.string().min(32).optional()),
  BACKEND_URL: z.preprocess(emptyAsUnset, urlString().default("http://localhost:3001")),
  FRONTEND_URL: urlString().default("http://localhost:3000"),
  CORS_ORIGINS: z.string().default("http://localhost:3000"),
  // Optional Redis URL for shared caches. When unset, backing services
  // fall back to in-memory — local dev and single-instance deploys keep
  // working identically. Set this when running more than one backend
  // pod behind a load balancer so GitHub API cache hits stay shared.
  REDIS_URL: z.preprocess(emptyAsUnset, urlString().optional()),
  // Key prefix for Redis-backed caches, so cross-environment deploys
  // sharing a redis instance don't collide. Unused when REDIS_URL is
  // absent.
  REDIS_KEY_PREFIX: z.string().default("agent-tasks:"),
  // Comma-separated GitHub logins allowed to provision via the
  // identity-broker endpoint. Empty/unset = any verified GitHub user
  // (back-compat). Stop-gap until agent-tasks' existing multi-team model
  // is hardened for cross-user isolation of new OAuth arrivals.
  ALLOWED_GITHUB_LOGINS: z.string().default(""),
  // Whether this instance creates new user accounts. Unset or empty = open
  // (the long-standing behaviour); "false" closes the three account-creating
  // paths (POST /api/auth/register, the first GitHub sign-in, POST
  // /api/auth/register-from-project-pilot). Existing users keep signing in on
  // every path. SSO auto-provisioning (services/sso.ts) is not covered: the
  // autoProvision flag of a team's SSO connection defaults to on, and any
  // signed-in user can create a team and, while SSO_ENCRYPTION_KEY is set,
  // connect an identity provider. See docs/self-hosting.md.
  ALLOW_REGISTRATION: registrationSwitch,
  // Number of trusted reverse-proxy hops in front of the backend (e.g. 1
  // for a single Traefik instance). X-Forwarded-For is appended-to by each
  // proxy, so all but the rightmost `hops` entries are client-controlled
  // and must not be trusted. Rate limiting reads the client IP from that
  // offset; when 0 (default) it ignores X-Forwarded-For entirely and uses
  // the raw socket peer address, which a client cannot spoof. Set this to
  // 1 in production behind Traefik so per-client limits key on the real
  // client IP instead of the proxy's address.
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  // Retention window (days) for the webhook_deliveries / tool_invocations
  // idempotency dedup tables before the periodic TTL sweep prunes rows
  // older than it (see services/idempotency-sweep.ts). Both tables grow
  // one row per webhook delivery / per idempotent MCP call and are never
  // otherwise pruned, so this must stay well above:
  // - GitHub's webhook redelivery window (automatic retries back off over
  //   at most a few hours; manual "Redeliver" from the UI covers a
  //   similarly short recent window), and
  // - any realistic MCP client idempotency-key retry window (retries
  //   happen within minutes-to-hours of the original attempt, not days).
  // 30 days comfortably clears both without weakening dedup.
  IDEMPOTENCY_TTL_DAYS: z.preprocess(emptyAsUnset, z.coerce.number().int().min(1).default(30)),
  GROUNDING_RUNTIME_CONFIG: z.string().default(""),
});

function loadConfig() {
  const result = configSchema.safeParse(process.env);
  if (!result.success) {
    console.error("Invalid configuration:", result.error.flatten());
    process.exit(1);
  }
  return result.data;
}

export const config = loadConfig();
export type Config = typeof config;

export const hasGitHubOAuthConfigured =
  config.GITHUB_CLIENT_ID.length > 0 && config.GITHUB_CLIENT_SECRET.length > 0;

/**
 * Parsed allowlist. Empty array means "no allowlist enforced" — the
 * identity-broker register endpoint treats that as "accept any verified
 * GitHub login".
 */
export const allowedGitHubLogins: string[] = config.ALLOWED_GITHUB_LOGINS
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
