/**
 * Outbound Signal Webhook Delivery
 *
 * Push-delivery sidecar for the Signal layer. When a project has
 * `notificationWebhookUrl` configured, every successful Signal event
 * (see services/signal.ts) fires `deliverSignalWebhook` asynchronously: one
 * delivery per event, however many recipients (Signal rows) it fanned out to.
 *
 * Semantics:
 *   - Best-effort. Never throws, never blocks the originating request.
 *   - At most one retry on non-2xx / network error / timeout, after 2s.
 *   - Per-attempt timeout 5s.
 *   - HMAC-SHA256 signature header iff project has a secret configured.
 *   - Both success and final failure are audited.
 *   - The `recipients` list in the body is capped (MAX_WEBHOOK_RECIPIENTS,
 *     then a serialized-body bound); `recipientCount` stays exact and a
 *     dropped tail is marked by `recipientsTruncated: true`.
 *
 * Receiver contract is described in docs/notification-webhooks.md.
 */
import { createHmac } from "node:crypto";
import {
  assertPublicUrl,
  EgressBlockedError,
  EgressRequestError,
  guardedFetch,
  isPrivateAddress,
  type EgressBlockReason,
  type EgressPolicy,
} from "../lib/egress-guard.js";
import { logger } from "../lib/logger.js";
import { logAuditEvent } from "./audit.js";
import type { SignalContext, SignalType } from "./signal.js";

const TIMEOUT_MS = 5_000;
const RETRY_DELAY_MS = 2_000;
const USER_AGENT = "agent-tasks-webhook/1";

// Response-body cap for a delivery attempt. The sender acts only on the HTTP
// status, so a large receiver body is pointless; this bounds the memory the
// sender will ever buffer for one attempt. A receiver that answers with more
// than this is treated as a FAILED attempt (guardedFetch rejects with reason
// "too_large") and retried, see the SSRF/egress note below and
// docs/notification-webhooks.md.
const RESPONSE_MAX_BYTES = 64 * 1024;

// Request-body bounds for the recipient list. A receiver reads the whole body
// before parsing it and commonly refuses over 256 KiB (262,144 bytes, for
// example an Express `express.raw` limit of "256kb"); a 413 refusal fails the
// retry the same way, so a body past the receiver's limit would make the event
// undeliverable. A fan-out event may have thousands of recipients, so the
// payload carries at most MAX_WEBHOOK_RECIPIENTS entries (about 70 KiB of
// list, leaving room for `context` under the safety bound below). `recipientCount`
// keeps the exact number of recipients of the event and the body carries
// `recipientsTruncated: true` only when entries were dropped, so a receiver of
// an ordinary event sees no new field. WEBHOOK_BODY_SAFETY_BYTES is the bound
// the serialized body is kept under by dropping further trailing entries; it
// stays below the smallest limit the payload should ever meet.
export const MAX_WEBHOOK_RECIPIENTS = 500;
export const WEBHOOK_BODY_SAFETY_BYTES = 240 * 1024;

/** One recipient of a (possibly fanned-out) event: its own Signal row and who it targets. */
export interface WebhookSignalRecipient {
  signalId: string;
  recipientAgentId: string | null;
  recipientUserId: string | null;
}

export interface WebhookSignalPayload {
  // For a fanned-out event the top-level signalId / recipientAgentId /
  // recipientUserId / createdAt describe the FIRST recipient's Signal (the
  // primary one); `recipients` lists all of them.
  signalId: string;
  type: SignalType;
  taskId: string;
  projectId: string;
  projectSlug: string;
  recipientAgentId: string | null;
  recipientUserId: string | null;
  context: SignalContext;
  createdAt: string; // ISO-8601
  /** Exact number of recipients the event fanned out to, whatever `recipients` carries. */
  recipientCount: number;
  /**
   * Present only when entries were dropped from the tail of `recipients`
   * (the cap, or the serialized-body safety bound); then `recipients` is the
   * primary-first prefix of the full list and `recipientCount` is the count.
   */
  recipientsTruncated?: boolean;
  recipients: WebhookSignalRecipient[];
}

export interface DeliverSignalWebhookInput {
  signalId: string;
  signalType: SignalType;
  taskId: string;
  projectId: string;
  projectSlug: string;
  recipientAgentId: string | null;
  recipientUserId: string | null;
  /**
   * Every recipient of the event, primary first. Omitted for a single-recipient
   * signal: the payload then lists the one recipient given by the fields above.
   */
  recipients?: WebhookSignalRecipient[];
  context: SignalContext;
  createdAt: Date;
  webhookUrl: string;
  webhookSecret?: string | null;
}

interface AttemptResult {
  ok: boolean;
  statusCode?: number;
  errorMessage?: string;
}

/**
 * Compute HMAC-SHA256 over the raw body using the project's secret.
 * Receivers should reconstruct this and constant-time-compare against
 * the `X-AgentTasks-Signature` header value (after stripping `sha256=`).
 */
export function signWebhookBody(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

// ── SSRF egress guard ────────────────────────────────────────────────────────
//
// The webhook URL is project-admin-configured, so a careless or malicious admin
// could point delivery at an internal service or the cloud metadata endpoint
// (169.254.169.254). Delivery therefore goes through `guardedFetch`: the URL
// must be http(s), and every address the connection actually uses is checked
// through the socket `lookup` at connect time. That closes the DNS-rebinding
// window the old resolve-then-`fetch` path left open, where a record that was
// public at the check and private at the connect still got the request. A mixed
// DNS answer (any private address in it) refuses the whole name, and a host is
// refused outright when it is, or resolves to, a private / loopback / link-local
// / metadata address. Redirects are never followed (guardedFetch rejects any 3xx
// with reason "redirect"), so a public URL cannot 3xx into an internal one.
//
// Response handling: a whole attempt is bounded to TIMEOUT_MS (reason "timeout")
// and the response body to RESPONSE_MAX_BYTES. The sender only needs the status
// code, so an oversized receiver body is refused (reason "too_large") and counts
// as a FAILED attempt, a receiver must keep its ack within RESPONSE_MAX_BYTES.
// This is a deliberate choice over "judge by status": we never buffer an
// unbounded receiver response. Every guard-authored failure reason (private
// address, did not resolve, redirect, timeout, too large) names itself in the
// audit errorMessage; any other transport error is reduced to its error code, so
// a connection or TLS error never quotes an address or port. A private-address
// refusal names only its class (the host and resolved address go to the server
// log, not the audit).
//
// The address classification and the shared target checks live in
// lib/egress-guard.ts (shared with the OIDC client); this module keeps the
// webhook policy and its operator allowlist.
export { isPrivateAddress };

/**
 * Reject a webhook URL whose scheme is not http(s), or whose host is / resolves
 * to a non-public address. Throws a descriptive error; the caller turns the
 * throw into a failed (un-sent) delivery attempt.
 *
 * This is the resolve-then-check path. It stays exported (its address
 * classification and error text are shared, and it is unit-tested directly), and
 * `attemptDelivery` calls it first so an obviously-internal or bad-scheme target
 * is refused with the same message the connect-time guard would give. The
 * security property (no DNS-rebinding window) comes from `guardedFetch`, not
 * from this check.
 */
export async function assertPublicWebhookUrl(rawUrl: string): Promise<void> {
  // Operator opt-in: a self-hosted deployment may legitimately target an
  // internal host. WEBHOOK_ALLOWED_PRIVATE_HOSTS is a comma-separated allowlist
  // of exact hostnames/IPs that bypass the private-address rejection. Empty by
  // default, so the guard is fully on unless an operator opts a host in.
  const allowedPrivateHosts = (process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  await assertPublicUrl(rawUrl, webhookPolicy(allowedPrivateHosts));
}

// The project admin chooses the webhook URL and reads `errMessage` back from the
// audit, so a refusal must not let them map internal names to addresses: the
// audit text names the refusal class only, the host and resolved address go to
// the server log.
const WEBHOOK_PUBLIC_MESSAGES = {
  invalid_url: "webhook URL is not a valid URL",
  scheme: "webhook scheme not allowed",
  private_address: "webhook host is a private address",
  unresolved: "webhook host did not resolve",
} as const satisfies Partial<Record<EgressBlockReason, string>>;

function webhookPolicy(allowedPrivateHosts: readonly string[]): EgressPolicy {
  return {
    label: "webhook",
    schemes: ["http:", "https:"],
    allowedPrivateHosts,
    publicMessages: WEBHOOK_PUBLIC_MESSAGES,
  };
}

// Resolver error codes the pre-check may append to the "did not resolve" text.
// Only a code from this fixed list is audited; the raw resolver message (which
// carries the typed host) never is.
// These are the codes dns.lookup rejects with (Node reports EAI_NONAME and
// EAI_NODATA as ENOTFOUND).
const DNS_ERROR_CODES: ReadonlySet<string> = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL"]);
const WEBHOOK_CHECK_FAILED_MESSAGE = "webhook target check failed";

// Audit text for an error the pre-check threw that is not an EgressBlockedError:
// a resolver failure (dns.lookup rejecting) gets the "did not resolve" class
// text, plus the error code when it is on the allowlist; anything else (a bug)
// gets a fixed generic text. The raw message goes to the server log only.
function precheckErrorMessage(err: unknown): string {
  try {
    logger.warn(
      { component: "notification-webhook", err: err instanceof Error ? err.message : String(err) },
      "webhook target check failed",
    );
  } catch {
    // ignore: a broken logger must not change the delivery outcome
  }
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && DNS_ERROR_CODES.has(code)) {
    return `${WEBHOOK_PUBLIC_MESSAGES.unresolved} (${code})`;
  }
  return WEBHOOK_CHECK_FAILED_MESSAGE;
}

function logRefusedTarget(err: EgressBlockedError): void {
  try {
    logger.warn(
      { component: "notification-webhook", reason: err.reason, detail: err.detail },
      "webhook target refused",
    );
  } catch {
    // ignore: a broken logger must not change the delivery outcome
  }
}

async function attemptDelivery(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<AttemptResult> {
  // Read the operator allowlist per attempt so it can change between deliveries
  // (and between test cases). Empty by default → the guard is fully on.
  const allowedPrivateHosts = (process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const policy = webhookPolicy(allowedPrivateHosts);

  // Fail fast on the resolve-then-check path so an obviously-internal or bad-
  // scheme target is refused before we open a socket, with the same message text
  // the connect-time guard produces. The rebinding-safe check happens inside
  // guardedFetch below.
  try {
    await assertPublicWebhookUrl(url);
  } catch (err) {
    // SSRF egress guard rejected the target — never send.
    if (err instanceof EgressBlockedError) {
      logRefusedTarget(err);
      return { ok: false, errorMessage: err.message };
    }
    return { ok: false, errorMessage: precheckErrorMessage(err) };
  }

  try {
    // guardedFetch re-resolves the host through a checking `lookup` and connects
    // only to an address it has just verified, so a record that flipped to a
    // private address after the check above cannot reach an internal host. It
    // buffers the body (up to RESPONSE_MAX_BYTES), refuses a redirect / timeout /
    // oversized body by rejecting (all land in the catch below), and never
    // follows a Location. We act only on the status code.
    const res = await guardedFetch(
      url,
      {
        method: "POST",
        headers,
        body,
        timeoutMs: TIMEOUT_MS,
        maxBytes: RESPONSE_MAX_BYTES,
      },
      policy,
    );
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, statusCode: res.status };
    }
    return { ok: false, statusCode: res.status };
  } catch (err) {
    // EgressBlockedError (refused address) carries the generic per-class text of
    // the webhook policy (its detail goes to the log only); EgressRequestError
    // (redirect / timeout / too large) carries a message authored in
    // lib/egress-guard.ts. Both are safe to audit verbatim. Any other error is a
    // raw transport failure (ECONNREFUSED, ETIMEDOUT, a TLS error), whose message
    // quotes the resolved address, port and certificate names; reduce it to a
    // fixed text plus the error code only, the way the OIDC client does.
    if (err instanceof EgressBlockedError) {
      logRefusedTarget(err);
      return { ok: false, errorMessage: err.message };
    }
    if (err instanceof EgressRequestError) {
      return { ok: false, errorMessage: err.message };
    }
    const code = (err as NodeJS.ErrnoException).code;
    return {
      ok: false,
      errorMessage: `webhook request failed${typeof code === "string" ? ` (${code})` : ""}`,
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deliver one Signal event (all its recipients) to the project's notification
 * webhook.
 *
 * Fire-and-forget by convention: the caller voids the returned promise.
 * The function never throws — internal failures (including synchronous
 * throws from the audit/logger layer) are swallowed so a misbehaving
 * sidecar can never corrupt the originating Signal-create request.
 */
export async function deliverSignalWebhook(input: DeliverSignalWebhookInput): Promise<void> {
  try {
    const allRecipients: WebhookSignalRecipient[] = input.recipients ?? [
      {
        signalId: input.signalId,
        recipientAgentId: input.recipientAgentId,
        recipientUserId: input.recipientUserId,
      },
    ];
    const totalRecipients = allRecipients.length;
    // Ceiling: keep the body deliverable to a receiver that refuses large
    // request bodies (see MAX_WEBHOOK_RECIPIENTS). The list carries at most
    // the cap, primary first, so the top-level fields keep their meaning.
    const recipientsTruncated = totalRecipients > MAX_WEBHOOK_RECIPIENTS;
    const recipients = recipientsTruncated
      ? allRecipients.slice(0, MAX_WEBHOOK_RECIPIENTS)
      : allRecipients;
    const payload: WebhookSignalPayload = {
      signalId: input.signalId,
      type: input.signalType,
      taskId: input.taskId,
      projectId: input.projectId,
      projectSlug: input.projectSlug,
      recipientAgentId: input.recipientAgentId,
      recipientUserId: input.recipientUserId,
      context: input.context,
      createdAt: input.createdAt.toISOString(),
      recipientCount: totalRecipients,
      recipients,
    };
    if (recipientsTruncated) {
      payload.recipientsTruncated = true;
    }
    let body = JSON.stringify(payload);
    // Backstop for the reverse shape: a huge `context` with a within-cap
    // list. Drop further trailing entries until the serialized body fits the
    // safety bound (the flag is already the truth then). Nothing else in the
    // payload can shrink, so when the body is over the bound even with an
    // empty list, the context alone is what made it big: trimming the list
    // would not help, so the list stays as the cap left it and the body is
    // sent as is. `recipientsTruncated` keeps its meaning (`recipients` holds
    // fewer entries than `recipientCount`) in both cases.
    if (Buffer.byteLength(body) > WEBHOOK_BODY_SAFETY_BYTES) {
      const withoutList = JSON.stringify({
        ...payload,
        recipients: [],
        recipientsTruncated: true,
      });
      if (Buffer.byteLength(withoutList) <= WEBHOOK_BODY_SAFETY_BYTES) {
        while (
          Buffer.byteLength(body) > WEBHOOK_BODY_SAFETY_BYTES &&
          payload.recipients.length > 0
        ) {
          payload.recipients = payload.recipients.slice(0, -1);
          payload.recipientsTruncated = true;
          body = JSON.stringify(payload);
        }
      }
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      "X-AgentTasks-Event": `signal.${input.signalType}`,
      "X-AgentTasks-Signal-Id": input.signalId,
    };
    if (input.webhookSecret) {
      headers["X-AgentTasks-Signature"] = signWebhookBody(body, input.webhookSecret);
    }

    const startedAt = Date.now();
    let attempts = 0;
    // Loop always runs ≥1 iteration; `last` is assigned before any read.
    let last!: AttemptResult;

    for (let i = 0; i < 2; i++) {
      attempts++;
      last = await attemptDelivery(input.webhookUrl, headers, body);
      if (last.ok) break;
      if (i === 0) await sleep(RETRY_DELAY_MS);
    }

    const durationMs = Date.now() - startedAt;

    if (last.ok) {
      safeAudit({
        action: "signal.webhook_delivered",
        projectId: input.projectId,
        taskId: input.taskId,
        payload: {
          signalId: input.signalId,
          signalType: input.signalType,
          recipientCount: totalRecipients,
          url: input.webhookUrl,
          statusCode: last.statusCode,
          attempts,
          durationMs,
        },
      });
      return;
    }

    safeWarn(
      {
        component: "notification-webhook",
        signalId: input.signalId,
        signalType: input.signalType,
        projectId: input.projectId,
        url: input.webhookUrl,
        attempts,
        statusCode: last.statusCode,
        errMessage: last.errorMessage,
      },
      "signal webhook delivery failed after retry",
    );
    safeAudit({
      action: "signal.webhook_failed",
      projectId: input.projectId,
      taskId: input.taskId,
      payload: {
        signalId: input.signalId,
        signalType: input.signalType,
        recipientCount: recipients.length,
        url: input.webhookUrl,
        statusCode: last.statusCode,
        // `errMessage` matches the house style used by services/audit.ts
        // and the safeWarn payload above. Receivers that grep audit JSON
        // can rely on a single key name across both log + audit surfaces.
        errMessage: last.errorMessage,
        attempts,
        durationMs,
      },
    });
  } catch {
    // Outermost guard: even if construction of the payload throws (e.g.
    // a JSON.stringify cycle on context), we eat the error so the
    // void-caller contract is preserved.
  }
}

// `logAuditEvent` is documented as fire-and-forget, but `void` only
// swallows promise rejections — a synchronous throw inside the function
// still escapes. Wrap to handle both modes uniformly.
function safeAudit(args: Parameters<typeof logAuditEvent>[0]): void {
  try {
    void logAuditEvent(args);
  } catch {
    // ignore — audit is supplementary, must not crash delivery
  }
}

function safeWarn(obj: Record<string, unknown>, msg: string): void {
  try {
    logger.warn(obj, msg);
  } catch {
    // ignore — a broken logger must not crash delivery
  }
}
