import { verifyWebhookSignature } from "../services/github-webhook.js";
import { logger } from "./logger.js";

export type WebhookGateResult = { accepted: true } | { accepted: false; message: string };

/**
 * The single accept-or-refuse decision for a GitHub webhook delivery, shared by
 * the legacy receiver and the grounding receiver.
 *
 * With `GITHUB_WEBHOOK_SECRET` set, the signature over the raw body decides in
 * every `NODE_ENV`. Without a secret a delivery cannot be authenticated, so it
 * is refused in every `NODE_ENV`; the only way past is the exact opt-in
 * `ALLOW_UNSIGNED_WEBHOOKS=true`, which is ignored in production.
 *
 * The environment is read per call, not at import, so the decision follows the
 * process environment without a test-only seam.
 */
export function checkGithubWebhookAuth(rawBody: string, signature: string | null): WebhookGateResult {
  const secret = process.env.GITHUB_WEBHOOK_SECRET ?? "";
  if (secret) {
    return verifyWebhookSignature(rawBody, signature, secret)
      ? { accepted: true }
      : { accepted: false, message: "Invalid webhook signature" };
  }
  if (process.env.ALLOW_UNSIGNED_WEBHOOKS !== "true") {
    logger.error(
      { component: "webhook" },
      "GITHUB_WEBHOOK_SECRET is not configured, rejecting unsigned payload (set the secret, or ALLOW_UNSIGNED_WEBHOOKS=true for local development only)",
    );
    return { accepted: false, message: "Webhook secret not configured" };
  }
  if (process.env.NODE_ENV === "production") {
    logger.error(
      { component: "webhook" },
      "ALLOW_UNSIGNED_WEBHOOKS=true is ignored in production, rejecting unsigned payload",
    );
    return { accepted: false, message: "Webhook secret not configured" };
  }
  logger.warn(
    { component: "webhook" },
    "GITHUB_WEBHOOK_SECRET not set, accepting unsigned payload (ALLOW_UNSIGNED_WEBHOOKS=true, local development only)",
  );
  return { accepted: true };
}
