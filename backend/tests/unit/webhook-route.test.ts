/**
 * Route-wiring tests for POST /github (webhookRouter). Focused on the
 * delivery-id dedup wiring added for M2:
 * - first delivery (claim → true) dispatches the handler and returns
 *   { received, event }.
 * - duplicate delivery (claim → false) returns { received, event,
 *   duplicate: true } and does NOT dispatch.
 * - a request with no X-GitHub-Delivery header skips the claim entirely and
 *   still dispatches (defensive fallthrough).
 *
 * - the signature gate, run against both receivers (the legacy webhookRouter
 *   and the grounding router): with no GITHUB_WEBHOOK_SECRET the route refuses
 *   unsigned deliveries unless ALLOW_UNSIGNED_WEBHOOKS=true is set outside
 *   production (one table over receiver x secret x opt-in x NODE_ENV).
 *
 * The handler logic itself is covered by webhook-handlers.test.ts; the helper
 * branches by webhook-idempotency.test.ts. This file asserts the route maps
 * the claim result to dispatch/skip correctly.
 */
import { createHmac } from "node:crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const webhookMocks = vi.hoisted(() => ({
  claimWebhookDelivery: vi.fn(),
  handlePullRequestEvent: vi.fn().mockResolvedValue(undefined),
  handleIssuesEvent: vi.fn().mockResolvedValue(undefined),
  handlePullRequestReviewEvent: vi.fn().mockResolvedValue(undefined),
  updateProjectSyncAt: vi.fn().mockResolvedValue(undefined),
  verifyWebhookSignature: vi.fn().mockReturnValue(true),
}));

vi.mock("../../src/services/github-webhook.js", () => webhookMocks);

vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The grounding router imports services that load the runtime config, which
// exits the process without SESSION_SECRET and DATABASE_URL.
vi.mock("../../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    FRONTEND_URL: "http://localhost:3000",
    CORS_ORIGINS: "http://localhost:3000",
    PORT: 3001,
    DATABASE_URL: "postgresql://test:test@localhost/test",
  },
}));

import { webhookRouter } from "../../src/routes/webhooks.js";
import { createGroundingGithubWebhookRouter } from "../../src/routes/grounding-github-webhooks.js";
const { verifyWebhookSignature: realVerifyWebhookSignature } =
  await vi.importActual<typeof import("../../src/services/github-webhook.js")>(
    "../../src/services/github-webhook.js",
  );
import { logger } from "../../src/lib/logger.js";

// Flush the fire-and-forget dispatch IIFE (it awaits a mocked handler that
// resolves immediately, so one macrotask turn is enough).
const flushDispatch = () => new Promise((resolve) => setImmediate(resolve));

// The surrounding whitespace is part of the signed bytes: a receiver that trims
// or re-serialises the body before the check refuses a valid signature.
const PR_BODY = ` ${JSON.stringify({
  action: "closed",
  pull_request: { number: 1, title: "x", html_url: "https://github.com/o/r/pull/1", merged: true },
  repository: { full_name: "o/r" },
})}\n`;

function post(headers: Record<string, string>, body = PR_BODY) {
  return webhookRouter.request("/github", { method: "POST", headers, body });
}

beforeEach(() => {
  vi.clearAllMocks();
  webhookMocks.verifyWebhookSignature.mockReturnValue(true);
  webhookMocks.handlePullRequestEvent.mockResolvedValue(undefined);
  // The route reads the environment per request. The wiring tests below run
  // with a secret and a (mocked) valid signature; the gate table overrides.
  vi.stubEnv("GITHUB_WEBHOOK_SECRET", "test-secret");
  vi.stubEnv("ALLOW_UNSIGNED_WEBHOOKS", undefined);
  vi.stubEnv("NODE_ENV", "test");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /github delivery-id dedup wiring", () => {
  it("first delivery (claim → true) dispatches the handler and returns received", async () => {
    webhookMocks.claimWebhookDelivery.mockResolvedValue(true);

    const res = await post({
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": "delivery-1",
      "Content-Type": "application/json",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, event: "pull_request" });
    expect(webhookMocks.claimWebhookDelivery).toHaveBeenCalledWith("delivery-1", "pull_request");

    await flushDispatch();
    expect(webhookMocks.handlePullRequestEvent).toHaveBeenCalledTimes(1);
  });

  it("duplicate delivery (claim → false) returns duplicate:true and does NOT dispatch", async () => {
    webhookMocks.claimWebhookDelivery.mockResolvedValue(false);

    const res = await post({
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": "delivery-1",
      "Content-Type": "application/json",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, event: "pull_request", duplicate: true });

    await flushDispatch();
    expect(webhookMocks.handlePullRequestEvent).not.toHaveBeenCalled();
  });

  it("missing X-GitHub-Delivery header skips the claim and still dispatches", async () => {
    webhookMocks.claimWebhookDelivery.mockResolvedValue(true);

    const res = await post({
      "X-GitHub-Event": "pull_request",
      "Content-Type": "application/json",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, event: "pull_request" });
    expect(webhookMocks.claimWebhookDelivery).not.toHaveBeenCalled();

    await flushDispatch();
    expect(webhookMocks.handlePullRequestEvent).toHaveBeenCalledTimes(1);
  });
});

describe("POST /github dispatch errors", () => {
  const headers = { "X-GitHub-Event": "pull_request", "X-GitHub-Delivery": "delivery-err", "Content-Type": "application/json" };

  it("a handler failure is logged with the delivery id, the event and the repo, and the response stays 200", async () => {
    webhookMocks.claimWebhookDelivery.mockResolvedValue(true);
    const boom = new Error("db down");
    webhookMocks.handlePullRequestEvent.mockRejectedValue(boom);

    const res = await post(headers);

    expect(res.status).toBe(200);
    await flushDispatch();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.error).mock.calls[0]![0]).toMatchObject({
      err: boom,
      errMessage: "db down",
      component: "webhook",
      event: "pull_request",
      deliveryId: "delivery-err",
      repo: "o/r",
    });
  });

  it("a payload without a repository still logs the failure (repo is then undefined), and a null payload does not break the logging", async () => {
    webhookMocks.claimWebhookDelivery.mockResolvedValue(true);
    webhookMocks.handlePullRequestEvent.mockRejectedValue(new Error("bad payload"));

    await post(headers, JSON.stringify({ action: "closed" }));
    await post({ ...headers, "X-GitHub-Delivery": "delivery-null" }, "null");
    await flushDispatch();

    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(vi.mocked(logger.error).mock.calls[0]![0]).toMatchObject({ deliveryId: "delivery-err", repo: undefined });
    expect(vi.mocked(logger.error).mock.calls[1]![0]).toMatchObject({ deliveryId: "delivery-null", repo: undefined });
  });
});

describe.each(["legacy", "grounding"] as const)("POST /github signature gate, %s receiver (secret x opt-in x NODE_ENV)", receiver => {
  const headers = { "X-GitHub-Event": "pull_request", "X-GitHub-Delivery": "gate-delivery", "Content-Type": "application/json" };

  // The grounding receiver hands an accepted delivery to its service; a stub
  // service stands in for the database-backed one and shows whether the
  // delivery got past the gate.
  const handle = vi.fn();
  const grounding = createGroundingGithubWebhookRouter({ service: { handle } });

  async function send(extra: Record<string, string> = {}) {
    const init = { method: "POST", headers: { ...headers, ...extra }, body: PR_BODY };
    return receiver === "legacy" ? webhookRouter.request("/github", init) : grounding.request("/github", init);
  }
  async function dispatched() {
    await flushDispatch();
    return receiver === "legacy" ? webhookMocks.handlePullRequestEvent.mock.calls.length : handle.mock.calls.length;
  }

  beforeEach(() => {
    handle.mockReset();
    handle.mockResolvedValue({ received: true });
    webhookMocks.claimWebhookDelivery.mockResolvedValue(true);
  });

  type Row = {
    name: string;
    secret: string;
    optIn: string | undefined;
    nodeEnv: "development" | "production" | "test" | undefined;
    signatureValid: boolean;
    status: 200 | 401;
    log: "none" | "warn" | "error";
    logReason?: RegExp;
  };

  const rows: Row[] = [
    // No secret, no valid opt-in: always refused, in every NODE_ENV.
    { name: "no secret, opt-in unset, NODE_ENV unset", secret: "", optIn: undefined, nodeEnv: undefined, signatureValid: false, status: 401, log: "error" },
    { name: "no secret, opt-in unset, development", secret: "", optIn: undefined, nodeEnv: "development", signatureValid: false, status: 401, log: "error" },
    { name: "no secret, opt-in unset, test", secret: "", optIn: undefined, nodeEnv: "test", signatureValid: false, status: 401, log: "error" },
    { name: "no secret, opt-in unset, production", secret: "", optIn: undefined, nodeEnv: "production", signatureValid: false, status: 401, log: "error" },
    { name: "no secret, opt-in '1' (not exactly true), development", secret: "", optIn: "1", nodeEnv: "development", signatureValid: false, status: 401, log: "error" },
    { name: "no secret, opt-in 'TRUE' (not exactly true), development", secret: "", optIn: "TRUE", nodeEnv: "development", signatureValid: false, status: 401, log: "error" },
    { name: "no secret, opt-in empty, development", secret: "", optIn: "", nodeEnv: "development", signatureValid: false, status: 401, log: "error" },
    { name: "no secret, opt-in 'false', production", secret: "", optIn: "false", nodeEnv: "production", signatureValid: false, status: 401, log: "error" },
    // No secret, opt-in true: accepted only outside production.
    { name: "no secret, opt-in true, NODE_ENV unset", secret: "", optIn: "true", nodeEnv: undefined, signatureValid: false, status: 200, log: "warn" },
    { name: "no secret, opt-in true, development", secret: "", optIn: "true", nodeEnv: "development", signatureValid: false, status: 200, log: "warn" },
    { name: "no secret, opt-in true, test", secret: "", optIn: "true", nodeEnv: "test", signatureValid: false, status: 200, log: "warn" },
    { name: "no secret, opt-in true, production", secret: "", optIn: "true", nodeEnv: "production", signatureValid: false, status: 401, log: "error", logReason: /ignored in production/ },
    // Secret set: the signature decides, the opt-in has no effect.
    { name: "secret, valid signature, opt-in unset, NODE_ENV unset", secret: "s", optIn: undefined, nodeEnv: undefined, signatureValid: true, status: 200, log: "none" },
    { name: "secret, valid signature, opt-in unset, development", secret: "s", optIn: undefined, nodeEnv: "development", signatureValid: true, status: 200, log: "none" },
    { name: "secret, valid signature, opt-in unset, production", secret: "s", optIn: undefined, nodeEnv: "production", signatureValid: true, status: 200, log: "none" },
    { name: "secret, invalid signature, opt-in unset, NODE_ENV unset", secret: "s", optIn: undefined, nodeEnv: undefined, signatureValid: false, status: 401, log: "none" },
    { name: "secret, invalid signature, opt-in unset, development", secret: "s", optIn: undefined, nodeEnv: "development", signatureValid: false, status: 401, log: "none" },
    { name: "secret, invalid signature, opt-in unset, test", secret: "s", optIn: undefined, nodeEnv: "test", signatureValid: false, status: 401, log: "none" },
    { name: "secret, invalid signature, opt-in unset, production", secret: "s", optIn: undefined, nodeEnv: "production", signatureValid: false, status: 401, log: "none" },
    { name: "secret, invalid signature, opt-in true, development", secret: "s", optIn: "true", nodeEnv: "development", signatureValid: false, status: 401, log: "none" },
    { name: "secret, invalid signature, opt-in true, production", secret: "s", optIn: "true", nodeEnv: "production", signatureValid: false, status: 401, log: "none" },
    { name: "secret, valid signature, opt-in true, production", secret: "s", optIn: "true", nodeEnv: "production", signatureValid: true, status: 200, log: "none" },
  ];

  // Rows that run the real signature verifier: the receiver must pass the
  // configured secret to it, so a delivery signed with that secret is
  // accepted and one signed with an empty or different key is refused.
  const SECRET = "configured-secret";
  const sign = (key: string) => `sha256=${createHmac("sha256", key).update(PR_BODY).digest("hex")}`;
  const realRows = [
    { name: "real verifier, signed with the configured secret", signKey: SECRET, status: 200 },
    { name: "real verifier, signed with an empty key", signKey: "", status: 401 },
    { name: "real verifier, signed with another key", signKey: "other-secret", status: 401 },
  ] as const;

  it.each(realRows)("$name -> $status", async ({ signKey, status }) => {
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", SECRET);
    webhookMocks.verifyWebhookSignature.mockImplementation(realVerifyWebhookSignature);

    const res = await send({ "X-Hub-Signature-256": sign(signKey) });

    expect(res.status).toBe(status);
    expect(await dispatched()).toBe(status === 200 ? 1 : 0);
  });

  it.each(rows)("$name -> $status", async ({ secret, optIn, nodeEnv, signatureValid, status, log, logReason }) => {
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", secret);
    vi.stubEnv("ALLOW_UNSIGNED_WEBHOOKS", optIn);
    vi.stubEnv("NODE_ENV", nodeEnv);
    webhookMocks.verifyWebhookSignature.mockReturnValue(signatureValid);

    const res = await send();

    expect(res.status).toBe(status);
    if (status === 401) {
      expect(await res.json()).toEqual({
        error: "unauthorized",
        message: secret ? "Invalid webhook signature" : "Webhook secret not configured",
      });
    }
    expect(await dispatched()).toBe(status === 200 ? 1 : 0);
    expect(vi.mocked(logger.error).mock.calls.length > 0).toBe(log === "error");
    expect(vi.mocked(logger.warn).mock.calls.length > 0).toBe(log === "warn");
    if (logReason) expect(vi.mocked(logger.error).mock.calls[0]![1]).toMatch(logReason);
  });
});
