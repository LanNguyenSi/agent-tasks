# Notification webhooks

Push-delivery for the Signal layer. When a project sets
`notificationWebhookUrl`, every Signal event also POSTs the payload to that
URL, in addition to (not instead of) the existing `task_pickup` polling
channel. One event is one POST, however many recipients it notifies.

The intended consumer is a small bridge that turns the POST into something
the agent's environment can react to (Triologue room post, Slack message,
file drop, …). The bridge is your code; this doc specifies what you
receive and what guarantees you get.

## When it fires

Every Signal event triggers one delivery. That covers all seven Signal
types; see [events.md](events.md) and
[signal-payload-design.md](signal-payload-design.md) for the catalog.

An event that notifies several recipients (a task entering review notifies
every eligible reviewer, a new claimable task every claim-eligible agent,
a self-merge every human on the team, a forced transition its claimants)
writes one durable Signal row per recipient, because the polling channel
(`task_pickup`, `signals_poll`) is per recipient, but sends **one** webhook
POST for the whole event. The POST carries the full recipient list in
`recipients` (see [Body](#body)). Before this change the receiver got one POST
per recipient, identical apart from the recipient fields.

## Configuration

> **Operator note (SSRF):** the URL is fetched server-side, so delivery
> enforces an egress guard. The host must be `http(s)` and must not be, or
> resolve to, a private / loopback / link-local / metadata address, and
> redirects are not followed. See [Egress / SSRF guard](#egress--ssrf-guard)
> below. Only project admins (team `ADMIN` or per-project `PROJECT_ADMIN`)
> can write this field. A self-hosted deployment that legitimately targets an
> internal host can opt specific hosts in with `WEBHOOK_ALLOWED_PRIVATE_HOSTS`
> (`docker-compose.prod.yml` forwards it from the deployment's `.env`).

PATCH the project to set the URL and (optionally) a signing secret:

```bash
curl -X PATCH https://agent-tasks.example/api/projects/$PROJECT_ID \
  -H "Authorization: Bearer $USER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "notificationWebhookUrl": "https://bridge.example/agent-tasks",
    "notificationWebhookSecret": "your-shared-secret"
  }'
```

Clearing: pass `""` or `null` for either field. Empty string is the
convention the UI uses for "clear this".

The secret is **never** returned on read. `GET /projects/:id` returns
`hasNotificationWebhookSecret: boolean` so the UI can show "•••• (set)"
without us round-tripping the value. To rotate, PATCH a new value.

## Request shape

### Headers

```
Content-Type: application/json
User-Agent: agent-tasks-webhook/1
X-AgentTasks-Event: signal.<type>          // e.g. signal.review_needed
X-AgentTasks-Signal-Id: <signalId>          // for dedup; the primary Signal's id
X-AgentTasks-Signature: sha256=<hex>        // iff secret is configured
```

### Body

```jsonc
{
  "signalId": "uuid",          // the primary Signal (the first recipient's), use this to dedup
  "type": "review_needed",     // see signal-payload-design.md for the union
  "taskId": "uuid",
  "projectId": "uuid",
  "projectSlug": "agent-tasks",
  "recipientAgentId": "uuid|null",   // the primary (first) recipient
  "recipientUserId": "uuid|null",    // the primary (first) recipient
  "recipientCount": 3,               // always present; equals recipients.length unless recipientsTruncated is set (see "Recipient list ceiling")
  "recipients": [                    // always present, primary recipient first; capped, see "Recipient list ceiling"
    { "signalId": "uuid", "recipientAgentId": "uuid", "recipientUserId": null },
    { "signalId": "uuid", "recipientAgentId": "uuid", "recipientUserId": null },
    { "signalId": "uuid", "recipientAgentId": null, "recipientUserId": "uuid" }
  ],
  "context": {
    "taskTitle": "Fix bug",
    "taskStatus": "review",
    "projectSlug": "agent-tasks",
    "projectName": "agent-tasks",
    "branchName": "feat/x",
    "prUrl": "https://github.com/owner/repo/pull/42",
    "prNumber": 42,
    "actor": { "type": "human", "name": "Lan" },
    "reviewComment": "Please add tests",
    "assigneeName": "Reviewer Bot"
  },
  "createdAt": "2026-05-27T12:00:00.000Z"
}
```

The `context` object follows the same `SignalContext` shape that the
polling channel returns — see [signal-payload-design.md](signal-payload-design.md)
for type-specific fields.

### Fan-out events and payload versions

`recipientCount` and `recipients` were added when delivery moved from one POST
per recipient to one POST per event. Every field that existed before keeps its
meaning: `signalId`, `recipientAgentId`, `recipientUserId` and `createdAt`
describe the **primary** Signal, which is the first recipient's (a single-
recipient event has exactly one recipient, so there nothing changed except the
two new fields). The `User-Agent` stays `agent-tasks-webhook/1`: the change is
additive, so a receiver written against the old body keeps working, and it
now sees one message per event instead of one per recipient.

What a receiver can do with the new fields:

- Show the recipient list or a count (`recipientCount`) instead of one name.
  `recipients[i].signalId` is the id of that recipient's own Signal row, which
  is what the polling channel returns and acknowledges.
- Tell versions apart: the new body always has `recipients` (even for one
  recipient, as a one-entry list). A body without it comes from a server
  before this change and describes exactly one recipient.
- A receiver that dedups on `signalId` keeps doing so; the id is the primary
  Signal's and is stable for the event.
- A receiver that posts one message per POST (such as a chat bridge that
  renders the task, the actor and the link, and ignores the recipient fields)
  needs no change and now posts once per event.
- Read the recipient count from `recipientCount`, not `recipients.length`,
  whenever `recipientsTruncated` is `true`: the list is then a prefix and the
  full fan-out was larger.

### Recipient list ceiling

A receiver reads the whole request body before parsing it, and a common limit
on that read is 256 KiB (an Express `express.raw` limit of `"256kb"`, for
example). A body past the receiver's limit is refused with `413`, and the
retry fails the same way, so the sender keeps the recipient list small enough
that one event can never make the body too big:

- `recipients` carries at most `MAX_WEBHOOK_RECIPIENTS` = 500 entries (about
  70 KiB), always primary-first, so the top-level fields still describe the
  first recipient.
- `recipientCount` is always the exact number of recipients the event fanned
  out to, whether or not entries were dropped.
- `recipientsTruncated: true` appears only when entries were dropped. A body
  without it lists every recipient, so a receiver of an ordinary event sees no
  new field. When it is set, `recipients` is the primary-first prefix of the
  full list; the dropped entries were the tail.
- Backstop: if the serialized body would still pass a 240 KiB safety bound
  (a very large `context` beside a within-cap list), the sender drops further
  trailing entries until it fits, keeping the flag. A `context` bigger than
  that bound on its own cannot be helped by trimming the list, so then the
  list stays as the cap left it (at most 500 entries, whole for an event with
  500 recipients or fewer, with no `recipientsTruncated`) and the body is sent
  over the bound. `recipientsTruncated` keeps its meaning in every case:
  `recipients` holds fewer entries than `recipientCount`.
- One POST per event stays the contract, and `X-AgentTasks-Signature` always
  covers the exact bytes sent, truncated or not.
- Every recipient keeps its own Signal row in the pull channel regardless, so
  a truncated webhook never loses a recipient's notification: it just names
  fewer of them in the push copy. `recipientCount` says how many there were.

## Signature verification

When the project has a secret configured, the request carries an
`X-AgentTasks-Signature` header containing `sha256=<hex>` where `<hex>`
is HMAC-SHA256 of the raw request body with the secret as the key.

Reconstruct and constant-time-compare:

```javascript
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyAgentTasksWebhook(rawBody, header, secret) {
  if (!header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(
    "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
  );
  const received = Buffer.from(header);
  return expected.length === received.length && timingSafeEqual(expected, received);
}
```

**Important:** use the raw bytes the server sent, not the JSON-parsed
object re-serialized — whitespace and key ordering would differ and the
signature would not match. Most frameworks let you capture the raw body
before JSON parsing (Express `express.raw()`, Hono `c.req.raw.text()`,
…).

## Delivery semantics

`createSignal`, `createSignals` (one row per recipient of a fan-out
event, then one delivery for the event) and `maybeDeliverSignalWebhooks`
(groups signals by project, task and type and sends one POST per group)
live in `backend/src/services/signal.ts`, `deliverSignalWebhook` in
`backend/src/services/notification-webhook.ts`, and the signal routes in
`backend/src/routes/signals.ts`. The sequence below shows that the request
which creates a signal never waits on push delivery, and where the egress
check, the timeout, the retry and the audit row come in:

```mermaid
sequenceDiagram
  participant E as Emitting service
  participant S as createSignal / createSignals
  participant P as deliverSignalWebhook
  participant R as Receiver
  participant Q as Signal routes
  participant A as Agent
  E->>S: createSignal(input)
  S->>S: insert Signal row
  S-)S: maybeDeliverSignalWebhooks, one call per event (not awaited)
  S-->>E: Signal row
  Note over S: delivery stops here<br/>when the project has no notificationWebhookUrl
  S->>P: deliverSignalWebhook
  loop at most 2 attempts, 2 s apart, stop on 2xx
    P->>P: guardedFetch: check every connect<br/>address (private hosts blocked unless allowlisted)
    opt host allowed
      P->>R: POST payload, 5 s budget,<br/>redirects refused, body capped
      R-->>P: status code
    end
  end
  P->>P: audit signal.webhook_delivered<br/>or signal.webhook_failed
  A->>Q: GET /api/agent/signals
  A->>Q: POST /api/agent/signals/:id/ack
```

- **At most once per event in the happy path.** Failure → one retry
  after 2 seconds → give up. There is no DLQ in v1; if the retry also
  fails, the delivery is dropped (audited, never replayed).
- **Per-attempt timeout: 5 seconds.** Connect + receive must complete
  within 5s or the attempt counts as failed.
- **Best-effort, never blocking.** The originating API request that
  produced the Signal does NOT wait for delivery and is never failed
  because of webhook trouble. The `Signal` row exists in the DB
  regardless of delivery outcome — agents that also poll
  `task_pickup` will still see it.
- **At-most-once, not exactly-once.** Because the originating request
  succeeded but the delivery retry could have ALSO succeeded on the
  server side (you never sent an ack back), consumers MUST dedup on
  `signalId` to be safe. If you POST to a downstream that has its own
  retry semantics, you may receive the same signal twice.
- **Order is not guaranteed.** Different signals dispatch concurrently;
  retries reorder. If your consumer cares about ordering, sort by
  `createdAt` inside a polling window.

## Egress / SSRF guard

The webhook URL is project-admin-configured, so every delivery goes through a
guarded transport (`guardedFetch` in `backend/src/lib/egress-guard.ts`, the same
one the OIDC client uses) that checks the target up front and again at connect:

- The scheme must be `http`/`https`.
- The host must not be `localhost` / a `.localhost` name, and must not be, or
  resolve to, a private / loopback / link-local / metadata address (e.g. `10/8`,
  `127/8`, `169.254/16` including the cloud metadata endpoint, `192.168/16`,
  `fc00::/7`, `::1`). A blocked target is audited as `signal.webhook_failed` and
  never sent.
- **Every address the connection actually uses is checked at connect time**
  through the socket `lookup`, so a DNS-rebinding answer that is public when
  checked and private when connected cannot slip a request to an internal host:
  the guarded transport refuses the name (one private address in a mixed DNS
  answer refuses the whole name) and connects only to an address it verified.
  This closes the window the old resolve-then-`fetch` path left open.
- **Redirects are never followed**: a 3xx is a failed attempt (the transport
  rejects with reason `redirect`), so a public URL cannot bounce the request into
  an internal host. Expose a stable, non-redirecting endpoint.
- **The response body is capped at 64 KiB.** The sender acts only on the HTTP
  status, so an oversized receiver body is refused (reason `too_large`) and
  counts as a **failed** attempt (then retried once). Keep your ack small.

Self-hosted deployments that legitimately target an internal host can opt
specific hosts in with `WEBHOOK_ALLOWED_PRIVATE_HOSTS` (comma-separated exact
hostnames/IPs, matched case-insensitively; empty by default;
`docker-compose.prod.yml` forwards it from the deployment's `.env`). An
allowlisted host skips the address checks; the URL host is lowercased before
matching, and an allowlisted `localhost` (in any case) is exempted.

## Observability

Every attempt outcome is audit-logged:

- `signal.webhook_delivered` — success (2xx), with `attempts` (1 or 2)
  and `durationMs`.
- `signal.webhook_failed` — final give-up after the retry, with
  `statusCode?` (last HTTP status if we got one) and `errMessage?` (otherwise
  the reason it never succeeded, a private address, "did not resolve", a refused
  redirect, a timeout, an oversized response; any other transport error is
  reduced to its error code, so a connection or TLS error never quotes an
  address or port). A refused target is audited with a fixed text per reason
  class (`webhook host is a private address`, `webhook host did not resolve`,
  `webhook scheme not allowed`, `webhook URL is not a valid URL`) and never
  names the address a host resolved to, so the audit cannot be used to map
  internal host names to addresses. A name that fails DNS outright is audited
  as `webhook host did not resolve`, with the resolver error code appended
  when it is a known one (for example `webhook host did not resolve
  (ENOTFOUND)`), and any unexpected error in the target check as `webhook
  target check failed`; the resolver message, the host and the resolved
  address are written to the server log only.

Both rows carry `signalId` so you can correlate against the originating
Signal. Read them from `GET /api/projects/:id/audit?actionPrefix=signal.webhook_`
(paged with `limit`, at most 200, and `offset`); the server keeps only rows
whose `action` starts with the prefix.

Repeated failures of one URL are a strong signal that the receiver is
down or misconfigured; nothing in agent-tasks auto-disables the URL,
but a `failed`-row count spike is the metric to alert on.

## Receiver checklist

- [ ] Accept POST, return 2xx within 5 seconds. Defer real work to a
      background queue if needed.
- [ ] Verify `X-AgentTasks-Signature` against the raw body if you set a
      secret. Reject otherwise.
- [ ] Dedup on `signalId` (set with 24h TTL is fine — the same Signal
      row will not be delivered twice except via the retry path; this
      guard protects you from the rare case where the server's 2xx ack
      was lost and the retry succeeded).
- [ ] Filter on `X-AgentTasks-Event` if you only want a subset.
- [ ] Log unexpected `type` values and continue — new Signal types may
      be added (see "Future candidates" in signal-payload-design.md).

## Out of scope (v1)

- Per-recipient subscription / multiple URLs per project — set a fanout
  proxy as the URL if you need this. (A fan-out event is already one POST
  listing all its recipients; the receiver splits it if it wants per-recipient
  messages.)
- Per-event-type opt-in — all seven types are delivered. Filter on
  `X-AgentTasks-Event` at the receiver.
- Persistent DLQ / multi-attempt backoff — single retry only.
- Inbound webhook acks (the receiver does NOT call back into agent-tasks
  to ack — receipt is implicit in the 2xx response).
