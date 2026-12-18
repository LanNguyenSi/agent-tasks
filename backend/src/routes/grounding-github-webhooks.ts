import { Hono } from "hono";
import { checkGithubWebhookAuth } from "../services/webhook-signature-gate.js";
import { GroundingGithubWebhookError, type GroundingGithubWebhookService } from "../services/grounding-github-webhook.js";
import { GroundingAccessError } from "../services/grounding-context.js";

/** Configured router only; the legacy exported webhookRouter stays dormant or active at its caller's choice. */
export function createGroundingGithubWebhookRouter(options: { service: Pick<GroundingGithubWebhookService, "handle"> }) {
  const router = new Hono();
  router.post("/github", async c => {
    const rawBody = await c.req.text();
    const signature = c.req.header("X-Hub-Signature-256") ?? null;
    // Same decision as the legacy receiver; the environment is read per request.
    const auth = checkGithubWebhookAuth(rawBody, signature);
    if (!auth.accepted) return c.json({ error: "unauthorized", message: auth.message }, 401);
    try {
      const result = await options.service.handle({ deliveryId: c.req.header("X-GitHub-Delivery") ?? "", event: c.req.header("X-GitHub-Event") ?? "", rawBody });
      return c.json(result);
    } catch (error) {
      if (error instanceof GroundingGithubWebhookError) return c.json({ error: error.code }, error.status);
      if (error instanceof GroundingAccessError) return c.json({ error: error.code }, error.status);
      return c.json({ error: "grounding_webhook_pending" }, 503);
    }
  });
  return router;
}
