/**
 * Tests for services/notification-webhook.ts — the outbound Signal push
 * delivery sidecar. Covers HMAC signing, retry on failure, audit logging
 * for both terminal outcomes, the non-throwing contract, and the SSRF egress
 * guard.
 *
 * Delivery goes through `guardedFetch` (lib/egress-guard.ts), a real node:http
 * client, not the global fetch. A global-fetch mock would therefore never see
 * the request, so the delivery cases below drive the real path against an
 * in-process node:http server on 127.0.0.1, opting that host in through
 * WEBHOOK_ALLOWED_PRIVATE_HOSTS exactly as a self-hosted receiver would, and
 * read the audited outcome back. The egress-guard unit tests
 * (tests/unit/egress-guard.test.ts) cover the guard's address classification.
 */
import { describe, expect, it, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac } from "node:crypto";

const { mockLogAuditEvent, dnsLookupMock, guardedFetchSpy } = vi.hoisted(() => ({
  mockLogAuditEvent: vi.fn().mockResolvedValue(undefined),
  dnsLookupMock: vi.fn(),
  // Wraps the real guardedFetch so a case can make one call throw a transport
  // error the real socket layer never produces without an errno code.
  guardedFetchSpy: vi.fn(),
}));

vi.mock("../../src/lib/egress-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/egress-guard.js")>();
  guardedFetchSpy.mockImplementation(actual.guardedFetch);
  return { ...actual, guardedFetch: guardedFetchSpy };
});

vi.mock("../../src/services/audit.js", () => ({
  logAuditEvent: mockLogAuditEvent,
}));

vi.mock("../../src/lib/logger.js", () => ({
  logger: {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

// guardedFetch's connect-time checking `lookup` and assertPublicUrl's
// resolve-then-check both go through node:dns/promises.lookup.
vi.mock("node:dns/promises", () => ({ lookup: dnsLookupMock }));

import { logger } from "../../src/lib/logger.js";
import {
  deliverSignalWebhook,
  signWebhookBody,
  isPrivateAddress,
  assertPublicWebhookUrl,
  MAX_WEBHOOK_RECIPIENTS,
  WEBHOOK_BODY_SAFETY_BYTES,
  type DeliverSignalWebhookInput,
} from "../../src/services/notification-webhook.js";

const PUBLIC = "93.184.216.34";
const RESPONSE_MAX_BYTES = 64 * 1024;

const baseInput: DeliverSignalWebhookInput = {
  signalId: "sig-abc",
  signalType: "review_needed",
  taskId: "task-1",
  projectId: "proj-1",
  projectSlug: "agent-tasks",
  recipientAgentId: "agent-1",
  recipientUserId: null,
  context: {
    taskTitle: "Fix bug",
    taskStatus: "review",
    projectSlug: "agent-tasks",
    projectName: "agent-tasks",
    actor: { type: "agent", name: "Worker" },
  },
  createdAt: new Date("2026-05-27T12:00:00Z"),
  webhookUrl: "https://hooks.example/inbox",
};

// ── delivery harness: a real server guardedFetch can reach ───────────────────

interface Hit {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: string;
}

let server: Server;
let port = 0;
let hits: Hit[] = [];
let handler: (req: IncomingMessage, res: ServerResponse) => void;

function buildInput(overrides: Partial<DeliverSignalWebhookInput> = {}): DeliverSignalWebhookInput {
  return { ...baseInput, webhookUrl: `http://127.0.0.1:${port}/inbox`, ...overrides };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      hits.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  vi.clearAllMocks();
  dnsLookupMock.mockReset();
  dnsLookupMock.mockResolvedValue([{ address: PUBLIC, family: 4 }]);
  hits = [];
  handler = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  };
});

afterEach(() => {
  delete process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS;
});

function lastAuditPayload(): Record<string, unknown> {
  const call = mockLogAuditEvent.mock.calls.at(-1);
  return (call?.[0] as { payload: Record<string, unknown> }).payload;
}

function audited(action: string): Record<string, unknown>[] {
  return mockLogAuditEvent.mock.calls
    .map((c) => c[0] as { action: string; payload: Record<string, unknown> })
    .filter((a) => a.action === action)
    .map((a) => a.payload);
}

/**
 * Run a delivery on the faked clock (the timer names below install fake timers
 * per test): the 2 s retry sleep and the 5 s per-attempt budget run in virtual
 * time, so a retry costs no wall-clock time. Virtual time advances in 50 ms
 * steps and each step first yields one real event-loop tick, so real socket I/O
 * with the in-process test server still progresses between the steps.
 */
async function deliver(input: DeliverSignalWebhookInput): Promise<void> {
  let settled = false;
  const settle = () => {
    settled = true;
  };
  const delivery = deliverSignalWebhook(input).then(settle, settle);
  for (let advanced = 0; advanced < 60_000 && !settled; advanced += 50) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(50);
  }
  await delivery;
}

function useFakedTimeoutTimers(): void {
  // Only the two timer functions the sender uses; Date.now and setImmediate
  // stay real, so durationMs and the socket I/O above behave normally.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
}

describe("signWebhookBody", () => {
  it("produces a sha256= HMAC matching node:crypto", () => {
    const body = '{"signalId":"sig-abc"}';
    const secret = "shh";
    const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    expect(signWebhookBody(body, secret)).toBe(expected);
  });

  it("produces different signatures for different secrets", () => {
    const body = '{"x":1}';
    expect(signWebhookBody(body, "a")).not.toBe(signWebhookBody(body, "b"));
  });
});

describe("deliverSignalWebhook: happy path (real guardedFetch path)", () => {
  beforeEach(() => {
    // guardedFetch blocks loopback by default; opt the test host in as a
    // self-hosted receiver would.
    process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS = "127.0.0.1";
  });

  it("POSTs JSON with the expected headers and 1 attempt on 2xx", async () => {
    handler = (_req, res) => {
      res.writeHead(202);
      res.end("{}");
    };

    await deliverSignalWebhook(buildInput());

    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    expect(hit.method).toBe("POST");
    expect(hit.url).toBe("/inbox");
    expect(hit.headers["content-type"]).toBe("application/json");
    expect(hit.headers["user-agent"]).toBe("agent-tasks-webhook/1");
    expect(hit.headers["x-agenttasks-event"]).toBe("signal.review_needed");
    expect(hit.headers["x-agenttasks-signal-id"]).toBe("sig-abc");
    expect(hit.headers["x-agenttasks-signature"]).toBeUndefined();
    // The sender adds no other X-AgentTasks-* header.
    expect(
      Object.keys(hit.headers)
        .filter((h) => h.startsWith("x-agenttasks-"))
        .sort(),
    ).toEqual(["x-agenttasks-event", "x-agenttasks-signal-id"]);

    const body = JSON.parse(hit.body);
    expect(body).toEqual({
      signalId: "sig-abc",
      type: "review_needed",
      taskId: "task-1",
      projectId: "proj-1",
      projectSlug: "agent-tasks",
      recipientAgentId: "agent-1",
      recipientUserId: null,
      context: expect.objectContaining({ taskTitle: "Fix bug" }),
      createdAt: "2026-05-27T12:00:00.000Z",
      recipientCount: 1,
      recipients: [{ signalId: "sig-abc", recipientAgentId: "agent-1", recipientUserId: null }],
    });

    expect(audited("signal.webhook_delivered")).toEqual([
      expect.objectContaining({
        signalId: "sig-abc",
        signalType: "review_needed",
        url: `http://127.0.0.1:${port}/inbox`,
        statusCode: 202,
        attempts: 1,
      }),
    ]);
  });

  it("adds X-AgentTasks-Signature when the project has a secret", async () => {
    await deliverSignalWebhook(buildInput({ webhookSecret: "topsecret" }));

    const hit = hits[0]!;
    expect(hit.headers["x-agenttasks-signature"]).toBe(
      signWebhookBody(hit.body, "topsecret"),
    );
    expect(hit.headers["x-agenttasks-signature"]).toBe(
      `sha256=${createHmac("sha256", "topsecret").update(hit.body).digest("hex")}`,
    );
  });
});

describe("deliverSignalWebhook: fanned-out event (several recipients)", () => {
  const recipients = [
    { signalId: "sig-abc", recipientAgentId: "agent-1", recipientUserId: null },
    { signalId: "sig-def", recipientAgentId: "agent-2", recipientUserId: null },
    { signalId: "sig-ghi", recipientAgentId: null, recipientUserId: "user-1" },
  ];

  beforeEach(() => {
    process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS = "127.0.0.1";
  });

  it("sends ONE request listing every recipient; the top-level fields stay the first recipient", async () => {
    await deliverSignalWebhook(buildInput({ recipients }));

    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    // The dedup header and the top-level signalId name the primary (first) Signal.
    expect(hit.headers["x-agenttasks-signal-id"]).toBe("sig-abc");
    const body = JSON.parse(hit.body);
    expect(body).toMatchObject({
      signalId: "sig-abc",
      recipientAgentId: "agent-1",
      recipientUserId: null,
      recipientCount: 3,
      recipients,
    });
    expect(audited("signal.webhook_delivered")).toEqual([
      expect.objectContaining({ signalId: "sig-abc", recipientCount: 3, attempts: 1 }),
    ]);
  });

  it("signs the body that carries the recipient list", async () => {
    await deliverSignalWebhook(buildInput({ recipients, webhookSecret: "topsecret" }));

    const hit = hits[0]!;
    expect(hit.headers["x-agenttasks-signature"]).toBe(signWebhookBody(hit.body, "topsecret"));
    expect(JSON.parse(hit.body).recipientCount).toBe(3);
  });

  it("without a recipient list the payload names the one recipient of the input", async () => {
    await deliverSignalWebhook(buildInput({ recipientAgentId: null, recipientUserId: "user-7" }));

    const body = JSON.parse(hits[0]!.body);
    expect(body.recipientCount).toBe(1);
    expect(body.recipients).toEqual([
      { signalId: "sig-abc", recipientAgentId: null, recipientUserId: "user-7" },
    ]);
  });

  describe("when the receiver keeps failing", () => {
    beforeEach(() => {
      useFakedTimeoutTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("audits webhook_failed ONCE for the event (one retry, two requests), not once per recipient", async () => {
      handler = (_req, res) => {
        res.writeHead(503);
        res.end("busy");
      };

      await deliver(buildInput({ recipients }));

      expect(hits).toHaveLength(2);
      expect(audited("signal.webhook_failed")).toEqual([
        expect.objectContaining({ signalId: "sig-abc", recipientCount: 3, statusCode: 503, attempts: 2 }),
      ]);
      expect(audited("signal.webhook_delivered")).toEqual([]);
    });
  });
});

describe("deliverSignalWebhook: recipient list ceiling", () => {
  // UUID-length ids, the length real Signal and agent-token ids have (an
  // entry is about 135 bytes serialized).
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const recipient = (n: number) => ({
    signalId: uuid(n),
    recipientAgentId: uuid(1_000_000 + n),
    recipientUserId: null,
  });
  const recipientList = (n: number) => Array.from({ length: n }, (_, i) => recipient(i));

  // A realistic large context: review comment, branch and PR fields.
  const fatContext = {
    ...baseInput.context,
    branchName: "feat/many-recipients-ceiling-postcondition",
    prUrl: "https://github.com/example/repo/pull/4242",
    prNumber: 4242,
    reviewComment: "r".repeat(4000),
    assigneeName: "Reviewer Bot",
  };

  beforeEach(() => {
    process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS = "127.0.0.1";
  });

  function lastBody(): { body: Record<string, unknown>; raw: string } {
    const raw = hits.at(-1)!.body;
    return { raw, body: JSON.parse(raw) as Record<string, unknown> };
  }

  it("1 recipient: no recipientsTruncated key, recipients has the one entry", async () => {
    await deliverSignalWebhook(buildInput({ recipients: [recipient(0)] }));

    expect(hits).toHaveLength(1);
    const { body } = lastBody();
    expect(Object.hasOwn(body, "recipientsTruncated")).toBe(false);
    expect(body.recipients).toHaveLength(1);
    expect(body.recipientCount).toBe(1);
  });

  it("exactly the cap: no recipientsTruncated key, full list, exact count", async () => {
    const recipients = recipientList(MAX_WEBHOOK_RECIPIENTS);
    await deliverSignalWebhook(buildInput({ recipients }));

    const { body } = lastBody();
    expect(Object.hasOwn(body, "recipientsTruncated")).toBe(false);
    expect(body.recipients).toHaveLength(MAX_WEBHOOK_RECIPIENTS);
    expect(body.recipientCount).toBe(MAX_WEBHOOK_RECIPIENTS);
    expect((body.recipients as unknown[])[0]).toEqual(recipients[0]);
  });

  it("cap + 1: recipientsTruncated true, list is the capped primary-first prefix, recipientCount exact", async () => {
    const n = MAX_WEBHOOK_RECIPIENTS + 1;
    const recipients = recipientList(n);
    await deliverSignalWebhook(buildInput({ recipients }));

    expect(hits).toHaveLength(1);
    const { body } = lastBody();
    expect(body.recipientsTruncated).toBe(true);
    expect(body.recipients).toHaveLength(MAX_WEBHOOK_RECIPIENTS);
    expect(body.recipientCount).toBe(n);
    // Primary first: the first input entry, and the dedup header keeps the
    // top-level signalId of the input.
    expect((body.recipients as unknown[])[0]).toEqual(recipients[0]);
    expect(hits[0]!.headers["x-agenttasks-signal-id"]).toBe("sig-abc");
    expect(body.signalId).toBe("sig-abc");
  });

  it("far above the cap (5000): same shape, list at the cap, recipientCount 5000", async () => {
    const n = 5000;
    const recipients = recipientList(n);
    await deliverSignalWebhook(buildInput({ recipients }));

    const { body } = lastBody();
    expect(body.recipientsTruncated).toBe(true);
    expect(body.recipients).toHaveLength(MAX_WEBHOOK_RECIPIENTS);
    expect(body.recipientCount).toBe(n);
    expect((body.recipients as unknown[])[0]).toEqual(recipients[0]);
  });

  it("the signature covers the truncated body that was sent", async () => {
    const recipients = recipientList(MAX_WEBHOOK_RECIPIENTS + 1);
    await deliverSignalWebhook(buildInput({ recipients, webhookSecret: "topsecret" }));

    const hit = hits[0]!;
    const body = JSON.parse(hit.body) as Record<string, unknown>;
    // The received body IS the truncated one...
    expect(body.recipients).toHaveLength(MAX_WEBHOOK_RECIPIENTS);
    expect(body.recipientsTruncated).toBe(true);
    // ...and the signature verifies against exactly these bytes.
    expect(hit.headers["x-agenttasks-signature"]).toBe(signWebhookBody(hit.body, "topsecret"));
    expect(hit.headers["x-agenttasks-signature"]).toBe(
      `sha256=${createHmac("sha256", "topsecret").update(hit.body).digest("hex")}`,
    );
  });

  it("postcondition: 5000 recipients with a large context arrive under the 256 KiB receiver limit", async () => {
    await deliverSignalWebhook(
      buildInput({ recipients: recipientList(5000), context: fatContext }),
    );

    const { raw, body } = lastBody();
    const bytes = Buffer.byteLength(raw, "utf8");
    // The exact string the sender posted, measured the way a receiver with a
    // 256 KiB raw-body limit measures it.
    expect(bytes).toBeLessThan(262_144);
    expect(bytes).toBeLessThanOrEqual(WEBHOOK_BODY_SAFETY_BYTES);
    // Sanity: a real fan-out body, not an accidentally small artifact.
    expect(bytes).toBeGreaterThan(60_000);
    expect(body.recipientCount).toBe(5000);
    expect(body.recipientsTruncated).toBe(true);
    expect(audited("signal.webhook_delivered")).toHaveLength(1);
  });

  it("within-cap list whose body passes the safety bound: further entries drop until it fits", async () => {
    // 400 entries (under the cap) with an 800-char id each: ~360 KiB of list.
    const recipients = Array.from({ length: 400 }, (_, i) => ({
      signalId: uuid(i),
      recipientAgentId: `a`.repeat(800) + i,
      recipientUserId: null,
    }));
    await deliverSignalWebhook(buildInput({ recipients }));

    const { raw, body } = lastBody();
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(WEBHOOK_BODY_SAFETY_BYTES);
    expect(body.recipientCount).toBe(400);
    expect(body.recipientsTruncated).toBe(true);
    const sent = body.recipients as { recipientAgentId: string }[];
    expect(sent.length).toBeLessThan(400);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent[0]!.recipientAgentId).toBe(recipients[0]!.recipientAgentId);
  });

  describe("a context past the bound on its own", () => {
    const hugeContext = { ...baseInput.context, reviewComment: "c".repeat(250_000) };

    it("keeps a within-cap list whole: no flag, the count matches, delivered once", async () => {
      const recipients = recipientList(50);
      await deliverSignalWebhook(buildInput({ recipients, context: hugeContext }));

      // The list was never what made this body big: trimming it would not
      // help, so it goes out as the cap left it and the event is delivered once.
      expect(hits).toHaveLength(1);
      const { body } = lastBody();
      expect(body.recipients).toEqual(recipients);
      expect(Object.hasOwn(body, "recipientsTruncated")).toBe(false);
      expect(body.recipientCount).toBe(50);
      expect(audited("signal.webhook_delivered")).toHaveLength(1);
    });

    it("keeps the capped list when the cap itself dropped entries: flag true, count exact", async () => {
      const recipients = recipientList(600);
      await deliverSignalWebhook(buildInput({ recipients, context: hugeContext }));

      expect(hits).toHaveLength(1);
      const { body } = lastBody();
      expect(body.recipients).toHaveLength(MAX_WEBHOOK_RECIPIENTS);
      expect((body.recipients as unknown[])[0]).toEqual(recipients[0]);
      expect(body.recipientsTruncated).toBe(true);
      expect(body.recipientCount).toBe(600);
      expect(audited("signal.webhook_delivered")).toHaveLength(1);
    });

    it("postcondition: the signature covers the exact posted bytes of the untrimmed body", async () => {
      const recipients = recipientList(50);
      await deliverSignalWebhook(
        buildInput({ recipients, context: hugeContext, webhookSecret: "topsecret" }),
      );

      const hit = hits[0]!;
      expect(JSON.parse(hit.body).recipients).toHaveLength(50);
      expect(hit.headers["x-agenttasks-signature"]).toBe(signWebhookBody(hit.body, "topsecret"));
      expect(hit.headers["x-agenttasks-signature"]).toBe(
        `sha256=${createHmac("sha256", "topsecret").update(hit.body).digest("hex")}`,
      );
    });

    it("a context under the bound with a long within-cap list is still trimmed to fit", async () => {
      const context = { ...baseInput.context, reviewComment: "c".repeat(200_000) };
      const recipients = Array.from({ length: 400 }, (_, i) => ({
        signalId: uuid(i),
        recipientAgentId: `a`.repeat(800) + i,
        recipientUserId: null,
      }));
      await deliverSignalWebhook(buildInput({ recipients, context }));

      const { raw, body } = lastBody();
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(WEBHOOK_BODY_SAFETY_BYTES);
      expect(body.recipientsTruncated).toBe(true);
      expect(body.recipientCount).toBe(400);
      const sent = (body.recipients as unknown[]).length;
      expect(sent).toBeGreaterThan(0);
      expect(sent).toBeLessThan(400);
    });

    it("the edge: a body that fits only with an empty list is trimmed, one byte more is left whole", async () => {
      // Overhead of the body with an empty, flagged list and no filler, read
      // from a delivered body so the test does not restate the payload shape.
      await deliverSignalWebhook(buildInput({ recipients: [recipient(0)] }));
      const probe = lastBody().body;
      const overhead = Buffer.byteLength(
        JSON.stringify({
          ...probe,
          context: { ...baseInput.context, reviewComment: "" },
          recipientCount: 50,
          recipients: [],
          recipientsTruncated: true,
        }),
        "utf8",
      );
      hits.length = 0;

      const fits = { ...baseInput.context, reviewComment: "c".repeat(WEBHOOK_BODY_SAFETY_BYTES - overhead) };
      await deliverSignalWebhook(buildInput({ recipients: recipientList(50), context: fits }));
      const trimmed = lastBody();
      expect(Buffer.byteLength(trimmed.raw, "utf8")).toBe(WEBHOOK_BODY_SAFETY_BYTES);
      expect(trimmed.body.recipients).toHaveLength(0);
      expect(trimmed.body.recipientsTruncated).toBe(true);

      hits.length = 0;
      const over = { ...baseInput.context, reviewComment: "c".repeat(WEBHOOK_BODY_SAFETY_BYTES - overhead + 1) };
      await deliverSignalWebhook(buildInput({ recipients: recipientList(50), context: over }));
      const whole = lastBody();
      expect(Buffer.byteLength(whole.raw, "utf8")).toBeGreaterThan(WEBHOOK_BODY_SAFETY_BYTES);
      expect(whole.body.recipients).toHaveLength(50);
      expect(Object.hasOwn(whole.body, "recipientsTruncated")).toBe(false);
    });
  });
});

describe("deliverSignalWebhook — retry behavior", () => {
  beforeEach(() => {
    useFakedTimeoutTimers();
    process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS = "127.0.0.1";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries once on 5xx and audits success when the retry succeeds", async () => {
    let calls = 0;
    handler = (_req, res) => {
      calls++;
      if (calls === 1) {
        res.writeHead(503);
        res.end("busy");
      } else {
        res.writeHead(200);
        res.end("{}");
      }
    };

    await deliver(buildInput());

    expect(hits).toHaveLength(2);
    expect(audited("signal.webhook_delivered")).toEqual([
      expect.objectContaining({ attempts: 2, statusCode: 200 }),
    ]);
  });

  it("audits webhook_failed after both attempts return non-2xx", async () => {
    handler = (_req, res) => {
      res.writeHead(503);
      res.end("busy");
    };

    await deliver(buildInput());

    expect(hits).toHaveLength(2);
    // The whole audit event, not only its payload.
    expect(mockLogAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "signal.webhook_failed",
        projectId: "proj-1",
        taskId: "task-1",
      }),
    );
    expect(audited("signal.webhook_failed")).toEqual([
      expect.objectContaining({ attempts: 2, statusCode: 503 }),
    ]);
    expect(audited("signal.webhook_delivered")).toHaveLength(0);
  });

  it("audits the LAST attempt's error as the final errMessage", async () => {
    // First attempt answers 503 (a status failure, no errMessage), the second
    // never delivers a response (the socket is destroyed), so only the second
    // attempt produces an error text and it is the one that gets audited.
    let calls = 0;
    handler = (_req, res) => {
      calls++;
      if (calls === 1) {
        res.writeHead(503);
        res.end("busy");
      } else {
        res.socket?.destroy();
      }
    };

    await deliver(buildInput());

    expect(hits).toHaveLength(2);
    const [failed] = audited("signal.webhook_failed");
    expect(failed).toMatchObject({ attempts: 2 });
    expect(failed?.statusCode).toBeUndefined();
    expect(String(failed?.errMessage)).toMatch(/ECONNRESET|socket hang up/);
  });

  it("retries on a transport error then audits failed if both fail, and never throws", async () => {
    // 127.0.0.1 is allowlisted, so the guard lets the address through; nothing
    // listens on port 1, so every attempt fails fast with a transport error
    // (ECONNREFUSED) instead of a status code.
    await expect(deliver(buildInput({ webhookUrl: "http://127.0.0.1:1/inbox" }))).resolves.toBeUndefined();

    const [failed] = audited("signal.webhook_failed");
    expect(failed).toMatchObject({ attempts: 2 });
    // The audit names why: a transport error text, never empty.
    expect(typeof failed?.errMessage).toBe("string");
    expect(String(failed?.errMessage).length).toBeGreaterThan(0);
  });

  it("reduces a raw transport error to its code: no IP address, no port", async () => {
    // A Node transport error quotes what it failed to connect to ("connect
    // ECONNREFUSED 127.0.0.1:1"; a TLS error quotes certificate altnames), so
    // only the error code may reach the audit, never the address or the port.
    await deliver(buildInput({ webhookUrl: "http://127.0.0.1:1/inbox" }));

    const [failed] = audited("signal.webhook_failed");
    expect(failed).toMatchObject({ attempts: 2 });
    const errMessage = String(failed?.errMessage);
    expect(errMessage).toContain("ECONNREFUSED");
    expect(errMessage).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    expect(errMessage).not.toMatch(/:\d+/);
  });

  it("reduces a transport error without an errno code to a fixed text, no code suffix", async () => {
    // A plain Error (no `code`) whose message quotes an address and a port must
    // not reach the audit; the text is fixed and carries no "(CODE)" suffix.
    guardedFetchSpy
      .mockRejectedValueOnce(new Error("boom 10.1.2.3:5432 refused"))
      .mockRejectedValueOnce(new Error("boom 10.1.2.3:5432 refused"));
    await deliver(buildInput());

    const [failed] = audited("signal.webhook_failed");
    expect(failed).toMatchObject({ attempts: 2 });
    expect(failed?.errMessage).toBe("webhook request failed");
  });

  it("treats a 4xx answer as a failed attempt, retried once", async () => {
    handler = (_req, res) => {
      res.writeHead(422);
      res.end("no");
    };

    await deliver(buildInput());

    expect(hits).toHaveLength(2);
    expect(audited("signal.webhook_failed")).toEqual([
      expect.objectContaining({ attempts: 2, statusCode: 422 }),
    ]);
    expect(audited("signal.webhook_delivered")).toHaveLength(0);
  });

  it("counts a timeout as a failed attempt after the per-attempt budget", async () => {
    handler = () => {
      /* never respond, guardedFetch aborts at TIMEOUT_MS (5 s) */
    };

    const delivery = deliverSignalWebhook(buildInput());
    // Two attempts at TIMEOUT_MS plus the RETRY_DELAY_MS between them: the
    // give-up audit lands at exactly 2 * TIMEOUT_MS + RETRY_DELAY_MS of virtual
    // time, so these two assertions pin both constants (5 s + 2 s + 5 s = 12 s).
    await vi.advanceTimersByTimeAsync(2 * 5_000 + 2_000 - 1);
    expect(audited("signal.webhook_failed")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    // Advance no time, just drain what the last timer set in motion.
    await vi.advanceTimersByTimeAsync(0);

    const [failed] = audited("signal.webhook_failed");
    expect(failed).toMatchObject({ attempts: 2 });
    expect(failed?.errMessage).toMatch(/timed out/);
    await expect(delivery).resolves.toBeUndefined();
  });

  it("never throws when the audit write itself rejects", async () => {
    mockLogAuditEvent.mockImplementationOnce(() => {
      throw new Error("audit blown up");
    });
    // logAuditEvent is voided in the implementation, so a throw there is the
    // implementation's own guard; the caller of deliverSignalWebhook still does
    // not see it.
    await expect(deliver(buildInput())).resolves.toBeUndefined();
  });
});

describe("deliverSignalWebhook: egress guard on the real path", () => {
  beforeEach(() => {
    useFakedTimeoutTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses the loopback test host with no allowlist and the server sees no request", async () => {
    // WEBHOOK_ALLOWED_PRIVATE_HOSTS is unset (afterEach clears it) → 127.0.0.1 is
    // a private address → refused before any socket is opened.
    await deliver(buildInput());

    // Sanity only: a refusal happens before a socket opens, so no hit is
    // possible here either way; the errMessage below is what is asserted.
    expect(hits).toHaveLength(0);
    expect(audited("signal.webhook_failed")).toEqual([
      expect.objectContaining({ errMessage: expect.stringMatching(/private address/) }),
    ]);
    expect(audited("signal.webhook_delivered")).toHaveLength(0);
  });

  it("refuses a metadata URL and audits failure with no request", async () => {
    await deliver(buildInput({ webhookUrl: "http://169.254.169.254/latest/meta-data/" }));

    // Sanity only (see the loopback case): the refusal precedes any socket.
    expect(hits).toHaveLength(0);
    expect(audited("signal.webhook_failed")).toEqual([
      expect.objectContaining({
        url: "http://169.254.169.254/latest/meta-data/",
        errMessage: expect.stringMatching(/private address/),
      }),
    ]);
    expect(audited("signal.webhook_delivered")).toHaveLength(0);
  });

  it("delivers to an allowlisted private host and refuses the same host when unlisted", async () => {
    process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS = "127.0.0.1";
    await deliver(buildInput());
    expect(hits).toHaveLength(1);
    expect(audited("signal.webhook_delivered")).toHaveLength(1);

    // Same host, no allowlist → refused.
    delete process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS;
    hits = [];
    mockLogAuditEvent.mockClear();
    await deliver(buildInput());
    expect(hits).toHaveLength(0);
    expect(audited("signal.webhook_failed")).toHaveLength(1);
  });

  it("refuses a 3xx as a failed attempt, retried once, and never requests the Location target", async () => {
    process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS = "127.0.0.1";
    handler = (_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/final` });
      res.end();
    };

    await deliver(buildInput({ webhookUrl: `http://127.0.0.1:${port}/redirect` }));

    expect(hits).toHaveLength(2);
    expect(hits.every((h) => h.url === "/redirect")).toBe(true);
    expect(hits.some((h) => h.url === "/final")).toBe(false);
    const [failed] = audited("signal.webhook_failed");
    expect(failed).toMatchObject({ attempts: 2 });
    expect(failed?.errMessage).toMatch(/redirect/);
    // A refused redirect never yields a response, so there is no status code.
    expect(failed?.statusCode).toBeUndefined();
  });

  it("counts an oversized receiver body as a failed attempt (cap is RESPONSE_MAX_BYTES)", async () => {
    process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS = "127.0.0.1";
    handler = (_req, res) => {
      res.writeHead(200);
      res.end("x".repeat(RESPONSE_MAX_BYTES + 1000));
    };

    await deliver(buildInput());

    expect(hits).toHaveLength(2);
    const [failed] = audited("signal.webhook_failed");
    expect(failed).toMatchObject({ attempts: 2 });
    expect(failed?.errMessage).toMatch(/too large/);
    expect(audited("signal.webhook_delivered")).toHaveLength(0);
  });

  it("still judges a within-cap body by status (large 2xx ack is a success)", async () => {
    process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS = "127.0.0.1";
    handler = (_req, res) => {
      res.writeHead(200);
      res.end("x".repeat(40 * 1024));
    };

    await deliver(buildInput());

    expect(hits).toHaveLength(1);
    expect(audited("signal.webhook_delivered")).toEqual([expect.objectContaining({ attempts: 1, statusCode: 200 })]);
  });

  it("fails a rebinding answer (public at check, private at connect) and never reaches the server", async () => {
    // assertPublicWebhookUrl's check passes `{ all: true }` (no family/hints);
    // guardedFetch's connect-time checking `lookup` passes `{ all, family, hints }`.
    // The attacker answers the check with a public address and the connect with a
    // private one, exactly the DNS-rebinding answer the old resolve-then-fetch
    // path let through.
    dnsLookupMock.mockImplementation((host: string, opts: unknown) => {
      const isConnect =
        !!opts && typeof opts === "object" && ("family" in opts || "hints" in opts);
      return Promise.resolve(
        isConnect ? [{ address: "10.0.0.7", family: 4 }] : [{ address: PUBLIC, family: 4 }],
      );
    });

    // What discriminates old from new is the errMessage: the old code passed the
    // check (a public answer) and then let its own HTTP client resolve again, so
    // it never saw the private connect-time answer and reported a connection
    // error or a delivered POST; guardedFetch refuses at connect time, so the
    // audit names the private address it refused. (hits stays 0 as a sanity
    // check only: undici resolves names through its own connector, so the old
    // code did not reach this in-process server either.)
    await deliver(buildInput({ webhookUrl: `http://rebind.evil:${port}/inbox` }));

    expect(hits).toHaveLength(0);
    const [failed] = audited("signal.webhook_failed");
    expect(failed).toMatchObject({ attempts: 2 });
    expect(failed?.errMessage).toBe("webhook host is a private address");
    expect(String(failed?.errMessage)).not.toMatch(/10\.0\.0\.7|rebind\.evil/);
    // The connect-time refusal logs the detail server-side as well.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "private_address",
        detail: "webhook host resolves to a private address: rebind.evil -> 10.0.0.7",
      }),
      "webhook target refused",
    );
    expect(audited("signal.webhook_delivered")).toHaveLength(0);
  });

  it("audits a refused internal name without its address and logs the detail server-side", async () => {
    // A project admin typed an internal name and reads errMessage back from the
    // audit: it must name the class only, never the address the name resolved to.
    dnsLookupMock.mockResolvedValue([{ address: "172.18.0.5", family: 4 }]);
    await deliver(buildInput({ webhookUrl: "http://postgres.internal/inbox" }));

    const [failed] = audited("signal.webhook_failed");
    expect(failed?.errMessage).toBe("webhook host is a private address");
    expect(JSON.stringify(failed)).not.toMatch(/172\.18\.0\.5/);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        component: "notification-webhook",
        reason: "private_address",
        detail: "webhook host resolves to a private address: postgres.internal -> 172.18.0.5",
      }),
      "webhook target refused",
    );
    // The delivery-failed log line carries the generic audit text only.
    const failedLog = vi
      .mocked(logger.warn)
      .mock.calls.find((c) => c[1] === "signal webhook delivery failed after retry");
    expect(JSON.stringify(failedLog)).not.toMatch(/172\.18\.0\.5/);
  });

  it("names the refusal class for a name that does not resolve", async () => {
    dnsLookupMock.mockResolvedValue([]);
    await deliver(buildInput({ webhookUrl: "http://void.internal/inbox" }));

    const [failed] = audited("signal.webhook_failed");
    expect(failed?.errMessage).toBe("webhook host did not resolve");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "unresolved",
        detail: "webhook host did not resolve: void.internal",
      }),
      "webhook target refused",
    );
  });

  it.each(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL"])(
    "audits a resolver rejection (%s) with the class text and logs the raw message",
    async (code) => {
      dnsLookupMock.mockRejectedValue(
        Object.assign(new Error(`getaddrinfo ${code} secret-name.internal`), { code }),
      );
      await deliver(buildInput({ webhookUrl: "http://secret-name.internal/inbox" }));

      const [failed] = audited("signal.webhook_failed");
      expect(failed?.errMessage).toBe(`webhook host did not resolve (${code})`);
      expect(failed?.errMessage).not.toMatch(/secret-name/);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: `getaddrinfo ${code} secret-name.internal` }),
        "webhook target check failed",
      );
    },
  );

  it("audits a resolver rejection with an unlisted code as a generic check failure", async () => {
    dnsLookupMock.mockRejectedValue(Object.assign(new Error("boom 10.1.2.3"), { code: "EWEIRD" }));
    await deliver(buildInput({ webhookUrl: "http://x.internal/inbox" }));
    expect(audited("signal.webhook_failed")[0]?.errMessage).toBe("webhook target check failed");
  });

  it("audits a non-DNS error in the pre-check with a fixed text, never its message", async () => {
    dnsLookupMock.mockRejectedValue(new TypeError("cannot read property of 10.9.9.9"));
    await deliver(buildInput({ webhookUrl: "http://x.internal/inbox" }));
    const [failed] = audited("signal.webhook_failed");
    expect(failed?.errMessage).toBe("webhook target check failed");
    expect(failed?.errMessage).not.toMatch(/10\.9\.9\.9/);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: "cannot read property of 10.9.9.9" }),
      "webhook target check failed",
    );
  });

  it("names the refusal class for a bad scheme and an invalid URL", async () => {
    await deliver(buildInput({ webhookUrl: "ftp://hooks.example/inbox" }));
    expect(audited("signal.webhook_failed").at(-1)?.errMessage).toBe("webhook scheme not allowed");

    await deliver(buildInput({ webhookUrl: "not a url" }));
    expect(audited("signal.webhook_failed").at(-1)?.errMessage).toBe(
      "webhook URL is not a valid URL",
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "scheme" }),
      "webhook target refused",
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "invalid_url" }),
      "webhook target refused",
    );
  });

  it("a logger that throws does not change the audited refusal", async () => {
    vi.mocked(logger.warn).mockImplementation(() => {
      throw new Error("log sink down");
    });
    try {
      await deliver(buildInput());
      expect(audited("signal.webhook_failed")).toEqual([
        expect.objectContaining({ errMessage: "webhook host is a private address" }),
      ]);
    } finally {
      vi.mocked(logger.warn).mockReset();
    }
  });
});

describe("isPrivateAddress (SSRF egress guard, M8)", () => {
  it("flags loopback / private / link-local / metadata / IPv6-internal", () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254", // cloud metadata
      "100.64.0.1", // CGNAT
      "0.0.0.0",
      "::1",
      "fe80::1",
      "fc00::1",
      "fd12:3456::1",
      "::ffff:127.0.0.1", // IPv4-mapped loopback (dotted)
      "::ffff:7f00:1", // IPv4-mapped loopback (URL-normalized hex)
      "::ffff:a9fe:a9fe", // IPv4-mapped 169.254.169.254 metadata (hex)
      "::ffff:a00:1", // IPv4-mapped 10.0.0.1 (hex)
      "64:ff9b::7f00:1", // NAT64 127.0.0.1
      "::a9fe:a9fe", // IPv4-compatible 169.254.169.254 (deprecated, hex)
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it("allows genuinely public addresses (incl. the 172.16/12 boundaries)", () => {
    for (const ip of [
      "93.184.216.34",
      "1.1.1.1",
      "8.8.8.8",
      "172.15.0.1", // just below 172.16/12
      "172.32.0.1", // just above 172.16/12
      "2606:4700:4700::1111",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});

describe("assertPublicWebhookUrl (SSRF egress guard, M8)", () => {
  it("rejects a literal private / loopback / metadata host without a DNS lookup", async () => {
    await expect(assertPublicWebhookUrl("http://127.0.0.1/x")).rejects.toThrow(/private address/);
    await expect(
      assertPublicWebhookUrl("http://169.254.169.254/latest/meta-data/"),
    ).rejects.toThrow(/private address/);
    await expect(assertPublicWebhookUrl("http://[::1]/x")).rejects.toThrow(/private address/);
    expect(dnsLookupMock).not.toHaveBeenCalled();
  });

  it("rejects an IPv4-mapped IPv6 metadata/loopback literal (URL-normalized hex form)", async () => {
    // new URL() normalizes [::ffff:169.254.169.254] to the compressed hex
    // ::ffff:a9fe:a9fe, so this drives the form the real flow produces — not the
    // dotted literal. Without decoding the hex tail this would slip the guard.
    await expect(
      assertPublicWebhookUrl("http://[::ffff:169.254.169.254]/latest/meta-data/"),
    ).rejects.toThrow(/private address/);
    await expect(assertPublicWebhookUrl("http://[::ffff:127.0.0.1]/x")).rejects.toThrow(
      /private address/,
    );
    // IPv4-compatible (deprecated) form, also URL-normalized to hex.
    await expect(assertPublicWebhookUrl("http://[::169.254.169.254]/x")).rejects.toThrow(
      /private address/,
    );
    expect(dnsLookupMock).not.toHaveBeenCalled();
  });

  it("rejects a non-http(s) scheme", async () => {
    await expect(assertPublicWebhookUrl("ftp://example.com/x")).rejects.toThrow(
      "webhook scheme not allowed",
    );
  });

  it("rejects a hostname that resolves to a private address (DNS rebinding)", async () => {
    dnsLookupMock.mockResolvedValueOnce([{ address: "10.0.0.7", family: 4 }]);
    const err = await assertPublicWebhookUrl("https://rebind.evil/x").catch((e: unknown) => e);
    expect((err as Error).message).toBe("webhook host is a private address");
    expect((err as { detail: string }).detail).toMatch(/rebind\.evil -> 10\.0\.0\.7/);
  });

  it("allows a hostname that resolves to a public address", async () => {
    dnsLookupMock.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    await expect(assertPublicWebhookUrl("https://hooks.example/inbox")).resolves.toBeUndefined();
  });

  it("permits an explicitly allowlisted private host (operator opt-in)", async () => {
    process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS = "127.0.0.1, internal.local";
    try {
      await expect(assertPublicWebhookUrl("http://127.0.0.1:9000/x")).resolves.toBeUndefined();
      expect(dnsLookupMock).not.toHaveBeenCalled();
    } finally {
      delete process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS;
    }
  });

  it("matches the allowlist case-insensitively; an allowlisted localhost beats the name block", async () => {
    // Both the env entry and the URL host are lowercased before comparison, and
    // the allowlist check runs before the `localhost` name block, so an
    // allowlisted localhost (in any case) wins and is permitted.
    process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS = "LOCALHOST";
    try {
      await expect(assertPublicWebhookUrl("http://localhost:9000/x")).resolves.toBeUndefined();
      // WHATWG lowercases the URL host, so capitals in the URL are equivalent.
      await expect(assertPublicWebhookUrl("http://LOCALHOST:9000/x")).resolves.toBeUndefined();
      expect(dnsLookupMock).not.toHaveBeenCalled();
    } finally {
      delete process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS;
    }
  });

  it("does not exempt localhost under an allowlist that only lists a different host", async () => {
    process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS = "127.0.0.1";
    try {
      // `localhost` is not `127.0.0.1`; it stays blocked by name.
      await expect(assertPublicWebhookUrl("http://LOCALHOST:9000/x")).rejects.toThrow(
        /private address/,
      );
    } finally {
      delete process.env.WEBHOOK_ALLOWED_PRIVATE_HOSTS;
    }
  });
});
