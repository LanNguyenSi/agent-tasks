// Contract:
// docker-compose.prod.yml forwards LOG_LEVEL and REDIS_KEY_PREFIX as
// `${VAR:-default}`, with each default equal to the backend's own fallback
// (LOG_LEVEL -> "info" in production, backend/src/lib/logger.ts;
// REDIS_KEY_PREFIX -> "agent-tasks:", backend/src/services/cache.ts).
// Both consumers read the raw variable with `??`, so the file's usual
// `${VAR:-}` empty-default forward is wrong here: a forwarded "" would win
// over the fallback (pino outright refuses an empty level), and config's
// zod default only fires on undefined. The compose `:-` operator
// substitutes on unset AND empty, so the three .env inputs resolve to:
// unset -> code default, empty -> code default, set -> the operator value.
// These tests pin the forwarding form and the backend side per input; the
// compose substitution itself is verified with `docker compose config`.
//
// Run: npx vitest run tests/unit/prod-compose-env-forwarding.test.ts from
// backend/ (also part of `npm run test --workspace=backend`).
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

// Parses exactly `${VAR:-default}` with a non-empty default; returns null
// for any other form, including the forbidden `${VAR:-}` and `${VAR-def}`.
function interpolation(value: unknown, variable: string): string | null {
  const m = typeof value === "string" ? /^\$\{([A-Z_]+):-([^}]+)\}$/.exec(value) : null;
  return m && m[1] === variable ? m[2] : null;
}

function backendEnvironment(): Record<string, unknown> {
  const doc = load(fs.readFileSync(path.join(REPO_ROOT, "docker-compose.prod.yml"), "utf8"));
  if (typeof doc !== "object" || doc === null) throw new Error("compose file is not a mapping");
  const services = (doc as { services?: unknown }).services;
  if (typeof services !== "object" || services === null) throw new Error("no services mapping");
  const backend = (services as { backend?: unknown }).backend;
  if (typeof backend !== "object" || backend === null) throw new Error("no backend service");
  const env = (backend as { environment?: unknown }).environment;
  if (typeof env !== "object" || env === null) throw new Error("no backend environment mapping");
  return env as Record<string, unknown>;
}

describe("prod compose forwards LOG_LEVEL and REDIS_KEY_PREFIX", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  function backendBootEnv() {
    process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
    process.env.SESSION_SECRET = "a".repeat(32);
    process.env.NODE_ENV = "production";
  }

  it("pins the `${VAR:-code default}` forwarding form in the compose file", () => {
    const env = backendEnvironment();
    expect(interpolation(env.LOG_LEVEL, "LOG_LEVEL")).toBe("info");
    expect(interpolation(env.REDIS_KEY_PREFIX, "REDIS_KEY_PREFIX")).toBe("agent-tasks:");
  });

  it("forwards ORPHANED_CLAIM_SWEEP_ENABLED to the backend container, empty when unset", () => {
    // The sweep reads the raw variable and treats empty like unset, so the empty-default form is right here
    // (docs/development.md); without the line the switch would never reach the container.
    expect(backendEnvironment().ORPHANED_CLAIM_SWEEP_ENABLED).toBe("${ORPHANED_CLAIM_SWEEP_ENABLED:-}");
  });

  it("keeps the fallbacks the compose defaults are written against", () => {
    const loggerSrc = fs.readFileSync(path.join(REPO_ROOT, "backend/src/lib/logger.ts"), "utf8");
    expect(loggerSrc).toMatch(/process\.env\.LOG_LEVEL \?\? \(isProd \? "info" : "debug"\)/);
    const cacheSrc = fs.readFileSync(path.join(REPO_ROOT, "backend/src/services/cache.ts"), "utf8");
    expect(cacheSrc).toMatch(/process\.env\.REDIS_KEY_PREFIX \?\? "agent-tasks:"/);
  });

  it("unset in .env: the backend answer equals the compose default", async () => {
    const env = backendEnvironment();
    backendBootEnv();
    delete process.env.LOG_LEVEL;
    const { logger } = await import("../../src/lib/logger.js");
    expect(logger.level).toBe(interpolation(env.LOG_LEVEL, "LOG_LEVEL"));
    delete process.env.REDIS_KEY_PREFIX;
    const { config } = await import("../../src/config/index.js");
    expect(config.REDIS_KEY_PREFIX).toBe(interpolation(env.REDIS_KEY_PREFIX, "REDIS_KEY_PREFIX"));
  });

  it("empty in .env must never reach the backend: empty would beat the fallback", async () => {
    // Pins WHY the compose default may not be empty. If an empty value
    // ever did arrive (a `${VAR:-}` forward), config keeps "" (the zod
    // default only fires on undefined) and pino rejects the import. The
    // compose `:-` operator (asserted in the form test) is what stops
    // this: it substitutes the default for an empty .env value too.
    backendBootEnv();
    process.env.REDIS_KEY_PREFIX = "";
    const { config } = await import("../../src/config/index.js");
    expect(config.REDIS_KEY_PREFIX).toBe("");
    vi.resetModules();
    backendBootEnv();
    process.env.LOG_LEVEL = "";
    await expect(import("../../src/lib/logger.js")).rejects.toThrow(/level/);
  });

  it("set in .env: the operator value wins over the default", async () => {
    const env = backendEnvironment();
    // The expressions reference the operator variables, so compose passes
    // any non-empty value through unchanged.
    expect(String(env.LOG_LEVEL)).toContain("${LOG_LEVEL:-");
    expect(String(env.REDIS_KEY_PREFIX)).toContain("${REDIS_KEY_PREFIX:-");
    backendBootEnv();
    process.env.LOG_LEVEL = "warn";
    const { logger } = await import("../../src/lib/logger.js");
    expect(logger.level).toBe("warn");
    process.env.REDIS_KEY_PREFIX = "team-a:";
    const { config } = await import("../../src/config/index.js");
    expect(config.REDIS_KEY_PREFIX).toBe("team-a:");
  });
});

// BACKEND_URL is forwarded as `${BACKEND_URL:-https://${APP_DOMAIN:-host}}`:
// compose's `:-` substitutes for an unset AND an empty variable but does not
// trim, so a whitespace-only value is passed through as is.
// Evaluates exactly the `${A:-<prefix>${B:-<host>}}` shape; null otherwise.
function resolveNestedDefault(
  expression: unknown,
  outer: string,
  inner: string,
  vars: Record<string, string | undefined>,
): string | null {
  const m =
    typeof expression === "string"
      ? /^\$\{([A-Z_]+):-([^${}]*)\$\{([A-Z_]+):-([^${}]+)\}\}$/.exec(expression)
      : null;
  if (!m || m[1] !== outer || m[3] !== inner) return null;
  const present = (v: string | undefined): v is string => v !== undefined && v !== "";
  const outerValue = vars[outer];
  if (present(outerValue)) return outerValue;
  const innerValue = vars[inner];
  return m[2] + (present(innerValue) ? innerValue : m[4]);
}

describe("prod compose derives BACKEND_URL from APP_DOMAIN", () => {
  const origEnv = { ...process.env };
  const DEFAULT_HOST = "agent-tasks.opentriologue.ai";

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  it("pins the exact expression", () => {
    expect(backendEnvironment().BACKEND_URL).toBe(
      "${BACKEND_URL:-https://${APP_DOMAIN:-agent-tasks.opentriologue.ai}}",
    );
  });

  it("uses the same host default as FRONTEND_URL", () => {
    const env = backendEnvironment();
    const frontend = /^https:\/\/\$\{APP_DOMAIN:-([^}]+)\}$/.exec(String(env.FRONTEND_URL));
    expect(frontend).not.toBeNull();
    const host = frontend![1];
    expect(resolveNestedDefault(env.BACKEND_URL, "BACKEND_URL", "APP_DOMAIN", {})).toBe(
      `https://${host}`,
    );
    expect(host).toBe(DEFAULT_HOST);
  });

  // Rows: BACKEND_URL x APP_DOMAIN. The winning input is named per row.
  const rows: Array<[string, string | undefined, string | undefined, string]> = [
    ["BACKEND_URL unset, APP_DOMAIN unset: the APP_DOMAIN default host wins", undefined, undefined, `https://${DEFAULT_HOST}`],
    ["BACKEND_URL unset, APP_DOMAIN empty: the APP_DOMAIN default host wins", undefined, "", `https://${DEFAULT_HOST}`],
    ["BACKEND_URL unset, APP_DOMAIN set: APP_DOMAIN wins", undefined, "x.test", "https://x.test"],
    ["BACKEND_URL empty, APP_DOMAIN unset: the APP_DOMAIN default host wins", "", undefined, `https://${DEFAULT_HOST}`],
    ["BACKEND_URL empty, APP_DOMAIN empty: the APP_DOMAIN default host wins", "", "", `https://${DEFAULT_HOST}`],
    ["BACKEND_URL empty, APP_DOMAIN set: APP_DOMAIN wins", "", "x.test", "https://x.test"],
    ["BACKEND_URL set, APP_DOMAIN unset: BACKEND_URL wins", "https://api.example.test", undefined, "https://api.example.test"],
    ["BACKEND_URL set, APP_DOMAIN empty: BACKEND_URL wins", "https://api.example.test", "", "https://api.example.test"],
    ["BACKEND_URL set, APP_DOMAIN set: BACKEND_URL wins", "https://api.example.test", "x.test", "https://api.example.test"],
    ["BACKEND_URL whitespace-only, APP_DOMAIN set: BACKEND_URL wins, passed through untrimmed", "  ", "x.test", "  "],
  ];

  it.each(rows)("%s", (_name, backendUrl, appDomain, expected) => {
    expect(
      resolveNestedDefault(backendEnvironment().BACKEND_URL, "BACKEND_URL", "APP_DOMAIN", {
        BACKEND_URL: backendUrl,
        APP_DOMAIN: appDomain,
      }),
    ).toBe(expected);
  });

  it("the resolver rejects other shapes", () => {
    expect(resolveNestedDefault("${BACKEND_URL:-}", "BACKEND_URL", "APP_DOMAIN", {})).toBeNull();
    expect(
      resolveNestedDefault("${BACKEND_URL:-https://${OTHER:-h}}", "BACKEND_URL", "APP_DOMAIN", {}),
    ).toBeNull();
  });

  function bootEnv() {
    process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
    process.env.SESSION_SECRET = "a".repeat(32);
    process.env.NODE_ENV = "production";
  }

  it("a derived value is accepted by the backend as the backend origin", async () => {
    bootEnv();
    process.env.BACKEND_URL = resolveNestedDefault(
      backendEnvironment().BACKEND_URL,
      "BACKEND_URL",
      "APP_DOMAIN",
      { APP_DOMAIN: "x.test" },
    )!;
    const { config } = await import("../../src/config/index.js");
    expect(config.BACKEND_URL).toBe("https://x.test");
  });

  it("a whitespace-only value reaches the backend and is refused at startup", async () => {
    bootEnv();
    process.env.BACKEND_URL = "  ";
    await expect(import("../../src/config/index.js")).rejects.toThrow();
  });
});

// ALLOW_REGISTRATION is forwarded as `${ALLOW_REGISTRATION:-}`: an unset
// variable arrives as "", which the backend reads like unset, so a default
// install keeps registration open. The switch has to be forwarded at all,
// otherwise the prod .env value never reaches the backend and a closed
// instance silently stays open.
describe("prod compose forwards ALLOW_REGISTRATION", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  it("forwards it from the operator's .env with an empty default", () => {
    expect(backendEnvironment().ALLOW_REGISTRATION).toBe("${ALLOW_REGISTRATION:-}");
  });

  it.each([
    ["unset in .env: the empty forward leaves registration open", "", true],
    ["false in .env: the operator value closes it", "false", false],
  ])("%s", async (_name, forwarded, open) => {
    process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
    process.env.SESSION_SECRET = "a".repeat(32);
    process.env.ALLOW_REGISTRATION = forwarded;
    const { config } = await import("../../src/config/index.js");
    expect(config.ALLOW_REGISTRATION).toBe(open);
  });
});
