/**
 * HTTP-transport peer of the stdio `@agent-tasks/mcp-server` package.
 * Exposes a hand-maintained subset of the stdio package's tool surface
 * over JSON-RPC via the MCP SDK's
 * `WebStandardStreamableHTTPServerTransport`, which plugs directly
 * into Hono's fetch-native request/response.
 *
 * The subset contains the full v1 alias surface (projects_*, tasks_*,
 * review_*, signals_*, pull_requests_*) minus project_tasks, plus the
 * grounding attempt/receipt transport, the minimum v2 completion verbs and
 * `tasks_start` (the start verb, `task_start` in the stdio package).
 * Artifact tools, attachment tools, task pickup, and the local primer
 * remain stdio-only. Kept in sync by hand with mcp-server/src/tools.ts.
 *
 * ## Why
 *
 * Remote MCP clients (e.g. Triologue's `mcpBridge.ts`) speak HTTP +
 * JSON-RPC, not stdio. Without an HTTP endpoint, those clients cannot
 * reach the agent-tasks tool surface at all. This route closes the
 * gap without disturbing the stdio package, which stays the
 * preferred path for local Claude Code / Cursor integrations.
 *
 * ## Transport
 *
 * Stateless — one `McpServer` per HTTP request, no session ID, no
 * reconnection state. Each request carries its own Bearer token in
 * the Authorization header. The authMiddleware that gates
 * `/api/mcp` (wired in `app.ts`) validates the token before this
 * handler ever sees it, and the handler re-reads the raw token off
 * the request so it can forward it into the self-dispatch fetch
 * calls that the individual tool handlers make.
 *
 * ## Tool dispatch via `app.fetch`
 *
 * Instead of duplicating the business logic of every REST route
 * into a second code path, the tool handlers reuse the existing
 * routes by calling `app.fetch(request)` — the Hono app's own
 * fetch handler. This keeps validation, authz, audit, and signal
 * emission in exactly one place (the REST routes in
 * `backend/src/routes/*.ts`). The only cost is a second pass
 * through `authMiddleware` per tool call, which is cheap (one
 * indexed Prisma lookup).
 *
 * The Hono app reference is injected at startup via `setApp`
 * because importing `app.ts` here would create a circular
 * dependency — same pattern the byoa-mcp and byoa-sse routes use
 * in `triologue-agent-gateway`.
 */

import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { isoDatetime } from "../lib/zod-formats.js";
import type { AppVariables } from "../types/hono.js";
import { logger, setLogContext } from "../lib/logger.js";
import { httpUrl } from "../lib/url-guard.js";

type HonoApp = Hono<{ Variables: AppVariables }>;

let appRef: HonoApp | null = null;

/**
 * Inject the Hono app instance used by the tool handlers for
 * self-dispatch. Called from `createApp` once the app is built.
 */
export function setApp(app: HonoApp): void {
  appRef = app;
}

function getApp(): HonoApp {
  if (!appRef) {
    throw new Error(
      "routes/mcp: app not set — call setApp() during startup before handling requests",
    );
  }
  return appRef;
}

/**
 * Self-dispatch helper. Rebuilds a fetch `Request` pointing at a
 * local path and runs it through the same Hono app stack the REST
 * API uses. Re-adds the caller's Bearer token so the inner route's
 * `authMiddleware` re-validates it — cheap (indexed lookup) and
 * keeps the MCP path from bypassing any downstream authz.
 */
async function callSelf(
  path: string,
  init: {
    method: "GET" | "POST" | "PATCH" | "DELETE";
    body?: unknown;
    headers?: Record<string, string>;
  },
  token: string,
): Promise<unknown> {
  // The host part is ignored by Hono's internal router — we only
  // need a well-formed absolute URL so `new Request()` accepts it.
  const url = `http://127.0.0.1${path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  Object.assign(headers, init.headers);
  const req = new Request(url, {
    method: init.method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const res = await getApp().fetch(req);
  const text = await res.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    const code =
      parsed && typeof parsed === "object" && "error" in parsed
        ? String((parsed as { error: unknown }).error)
        : undefined;
    const message =
      parsed && typeof parsed === "object" && "message" in parsed
        ? String((parsed as { message: unknown }).message)
        : `backend ${res.status}`;
    throw new Error(`agent-tasks API ${res.status}: ${code ? `${code}: ` : ""}${message}`);
  }
  return parsed;
}

// ── Tool definitions ────────────────────────────────────────────────────────

// A state name of the task's workflow. The backend checks it against the
// workflow's transitions (400 "Transition from ... is not allowed by
// workflow" for an unknown name), so the vocabulary is not fixed here.
const transitionStatus = z.string().min(1).max(100);
// A status filter value: a state name of the searched project's or team's
// workflow, or backlog / abandoned. The backend answers an unknown name with
// 400 and the list of accepted names.
const filterStatus = z.string().min(1).max(100);
const priorityEnum = z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
const uuid = () => z.guid();

function textResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text:
          typeof payload === "string"
            ? payload
            : JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Build a fresh `McpServer` with all 28 tools bound to the caller's
 * token. Called per request so there is no shared mutable state
 * between concurrent MCP requests.
 */
function buildServer(token: string): McpServer {
  const server = new McpServer({
    name: "agent-tasks-mcp-http",
    version: "0.1.0",
  });

  server.registerTool(
    "projects_list",
    {
      description:
        "List all projects visible to the authenticated actor. Returns id, slug, name, and GitHub repo for each.",
      inputSchema: {},
    },
    async () => {
      try {
        const r = await callSelf("/api/projects/available", { method: "GET" }, token);
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "projects_get",
    {
      description:
        "Fetch a single project by slug or id. Accepts either a UUID or a slug — the tool routes to the correct endpoint automatically. Returns the full project record plus `effectiveGates` — the set of gates that would fire on this project and under what conditions (use it to preempt 4xx responses instead of discovering preconditions by tripping them), and a `taskCreation` block describing task-template-mode requirements (enforcementMode, confidenceThreshold, templateModeEnabled, requiredFields[], taskTypeThresholds — the resolved { effectiveThreshold, thresholdSource } for EVERY task type, so a per-type override is visible BEFORE you create a typed task, not only after a claim gets rejected).",
      inputSchema: { slugOrId: z.string().min(1) },
    },
    async ({ slugOrId }) => {
      try {
        const isUuid =
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            slugOrId,
          );
        const path = isUuid
          ? `/api/projects/${slugOrId}`
          : `/api/projects/by-slug/${encodeURIComponent(slugOrId)}`;
        const r = await callSelf(path, { method: "GET" }, token);
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "projects_get_effective_gates",
    {
      description:
        "Return the gate map for a project — identical to the `effectiveGates` field on `projects_get`, but without the rest of the project payload. Keyed by `GateCode`; each entry carries `active`, `because`, `appliesTo`. Use this to answer 'will this verb be rejected?' before you call it. The response also carries a `taskCreation` block ({ enforcementMode, confidenceThreshold, templateModeEnabled, requiredFields[], taskTypeThresholds }): call it BEFORE task_create to learn whether task-template mode is on, which structured templateData fields this project requires, and — via `taskTypeThresholds[taskType]` ({ effectiveThreshold, thresholdSource }) — the ACTUAL confidence bar a typed task will be held to, which can be higher than the flat `confidenceThreshold` when the project has a per-type override.",
      inputSchema: { projectId: uuid() },
    },
    async ({ projectId }) => {
      try {
        const r = await callSelf(
          `/api/projects/${projectId}/effective-gates`,
          { method: "GET" },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "tasks_list",
    {
      description:
        "List tasks visible to the authenticated actor.\n\n" +
        "Default behaviour (no filters): claimable tasks only — status=open, not yet claimed, scoped to the actor's team.\n\n" +
        "Filters that broaden the search beyond claimable:\n" +
        "  • status: one or more state names of the project's workflow (open|in_progress|review|done in the built-in one), backlog or abandoned; an unknown name is a 400. When set, the implicit 'unclaimed' constraint is dropped so already-claimed tasks are reachable.\n" +
        "  • claimedByAgentId: a UUID, or the magic value 'me' which resolves to the calling agent's tokenId. Drops the unclaimed constraint.\n" +
        "  • priority: one or more of LOW|MEDIUM|HIGH|CRITICAL.\n" +
        "  • labels: AND-match — only tasks carrying every listed label are returned.\n" +
        "  • projectId: scope to a specific project (otherwise scoped to the actor's team).\n\n" +
        "Response projection:\n" +
        "  • verbose=false (the default): summary fields only — id, projectId, title, status, priority, labels, claim refs, branch/PR refs, timestamps, and a small project blob. The long-form description, comments, attachments, and artifacts are omitted because they dominate the byte budget and easily push the tool result past the harness's token cap. Use tasks_get for the full detail of a single task.\n" +
        "  • verbose=true: the full task payload, equivalent to the legacy response shape.\n\n" +
        "Default limit is 25 (max 200). Tasks are returned oldest-first by createdAt unless sort is 'createdAt:desc' (only createdAt is sortable). The response also carries truncated (true when more tasks exist beyond this page) and nextCursor (the last returned id when truncated, otherwise null), so a capped page is never mistaken for the full list: pass nextCursor back as cursor, with the same filters and sort, to page forward until nextCursor is null.",
      inputSchema: {
        limit: z.number().int().positive().max(200).optional(),
        projectId: uuid().optional(),
        status: z
          .union([
            filterStatus,
            z.array(filterStatus).min(1),
          ])
          .optional(),
        priority: z
          .union([priorityEnum, z.array(priorityEnum).min(1)])
          .optional(),
        labels: z.array(z.string().min(1).max(100)).min(1).max(20).optional(),
        claimedByAgentId: z
          .union([uuid(), z.literal("me")])
          .optional(),
        verbose: z.boolean().optional(),
        sort: z.enum(["createdAt:asc", "createdAt:desc"]).optional(),
        cursor: z.string().min(1).max(200).optional(),
      },
    },
    async ({ limit, projectId, status, priority, labels, claimedByAgentId, verbose, sort, cursor }) => {
      try {
        const params = new URLSearchParams();
        if (limit !== undefined) params.set("limit", String(limit));
        if (projectId) params.set("projectId", projectId);
        if (status !== undefined) {
          params.set("status", Array.isArray(status) ? status.join(",") : status);
        }
        if (priority !== undefined) {
          params.set("priority", Array.isArray(priority) ? priority.join(",") : priority);
        }
        if (labels && labels.length > 0) params.set("labels", labels.join(","));
        if (claimedByAgentId) params.set("claimedByAgentId", claimedByAgentId);
        if (verbose) params.set("verbose", "true");
        if (sort !== undefined) params.set("sort", sort);
        if (cursor) params.set("cursor", cursor);
        const qs = params.toString();
        const path = qs.length > 0 ? `/api/tasks/claimable?${qs}` : `/api/tasks/claimable`;
        const r = await callSelf(path, { method: "GET" }, token);
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "tasks_get",
    {
      description: "Fetch a single task by id, including comments and dependencies.",
      inputSchema: { taskId: uuid() },
    },
    async ({ taskId }) => {
      try {
        const r = await callSelf(`/api/tasks/${taskId}`, { method: "GET" }, token);
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "task_grounding_attempt_create",
    {
      description: "Request an external-grounding challenge for a provisioned task. It authorizes an attempt only; it does not complete the task.",
      inputSchema: { taskId: uuid(), intent: z.enum(["finish", "approve", "merge"]) },
    },
    async ({ taskId, intent }) => {
      try {
        return textResult(await callSelf(`/api/tasks/${taskId}/grounding-attempts`, { method: "POST", body: { intent } }, token));
      } catch (e) { return errorResult(e); }
    },
  );

  server.registerTool(
    "task_grounding_receipt_upload",
    {
      description: "Upload the producer's original signed receipt for a grounding attempt. The receipt is opaque UTF-8 text limited to 32,768 bytes; backend verification remains authoritative.",
      inputSchema: {
        taskId: uuid(),
        attemptId: uuid(),
        session: z.object({ id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/), revision: z.number().int().positive().max(2_147_483_647) }).strict(),
        receipt: z.string().refine(value => Buffer.byteLength(value, "utf8") <= 32_768, "receipt must be at most 32768 UTF-8 bytes"),
      },
    },
    async ({ taskId, attemptId, session, receipt }) => {
      try {
        return textResult(await callSelf(`/api/tasks/${taskId}/grounding-attempts/${attemptId}/receipt`, { method: "POST", body: { session, receipt } }, token));
      } catch (e) { return errorResult(e); }
    },
  );

  // Same five-tool key contract as the stdio package
  // (mcp-server/src/tools.ts): task_finish/task_merge/task_abandon and
  // pull_requests_create/pull_requests_merge always send an
  // operation/idempotency key (the caller's explicit value when given,
  // otherwise a fresh one generated per call), so an unconfigured
  // (legacy) backend keeps working unchanged while a provisioned
  // Grounding backend always receives one. pull_requests_merge is narrowed
  // to the operationKey format because the Grounding merge route requires
  // it; pull_requests_create uses the more permissive header-safe
  // printable-ASCII format (createIdempotencyKey).
  const operationKey = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
  const createIdempotencyKey = z.string().regex(/^[\x21-\x7E]{1,255}$/);
  // Each hint below starts with the input field name it documents
  // ("operationKey:" / "idempotencyKey:") so the word "optional" reads as
  // "this parameter is optional", not "this tool call is optional".
  //
  // Retry-safety differs between the five tools. The GitHub PR routes
  // (pull_requests_create/merge) always dedupe on the key: the legacy
  // `/api/github/pull-requests*` routes store one tool_invocations row per
  // successful call (pruned by the idempotency TTL sweep), replay the stored
  // 2xx response with `_idempotent_replay: true` on a same-key retry, and
  // reject the same key with a different payload with 409
  // (services/idempotency.ts); the Grounding GitHub router keys its durable
  // operation on the same value. The three task-completion verbs dedupe only
  // where the backend enforces operation keys, that is for a provisioned
  // task on a backend with Grounding configured. On an unconfigured backend,
  // or for an unprovisioned task, the completion request either reaches the
  // legacy handler in `tasks.ts`, which ignores the key, or, for a remote
  // merge (task_merge, or task_finish with autoMerge) where grounding
  // enforcement applies to the task, is refused with 409
  // grounding_enrollment_required before any effect. Either way, reusing
  // the key does not make the retry idempotent there.
  const GENERATED_KEY_NOTE =
    " When omitted, a fresh key is generated for this single call; a generated key differs on every call, so it does not make a retry idempotent.";
  const PR_RETRY_NOTE =
    " To retry the same operation safely (for example after a network timeout), generate your own key up front and pass the same value on the retry: the backend replays the stored 2xx response for a repeated key and rejects the same key with a different payload with 409, whether or not Grounding is provisioned. A 409 that names a pull request this call created is stored and replayed too.";
  const OPERATION_KEY_HINT =
    " operationKey: optional, 1-128 chars of letters, digits, '.', '_', ':', '-'." +
    GENERATED_KEY_NOTE +
    " Reusing your own key on a retry makes that retry idempotent only where the backend enforces operation keys (a provisioned task on a Grounding-configured backend). On an unconfigured backend, or for an unprovisioned task, the key is ignored and a retry is not deduplicated.";
  // task_advance always dedupes on its key, whether or not Grounding is
  // provisioned: for an unprovisioned task the advance route stores one
  // tool_invocations row per successful call and replays it on a same-key
  // retry (services/idempotency.ts); for a provisioned one the Grounding
  // direct route keys its durable operation on the same value.
  const ADVANCE_KEY_HINT =
    " operationKey: optional, 1-128 chars of letters, digits, '.', '_', ':', '-'." + GENERATED_KEY_NOTE +
    " To retry the same advance safely (for example after a network timeout), generate your own key up front and pass the same value on the retry: the backend replays the stored 2xx response instead of advancing a second time, and rejects the same key with a different payload with 409.";
  const MERGE_IDEMPOTENCY_KEY_HINT =
    " idempotencyKey: optional, 1-128 chars of letters, digits, '.', '_', ':', '-'." + GENERATED_KEY_NOTE + PR_RETRY_NOTE;
  const CREATE_KEY_HINT =
    " idempotencyKey: optional, 1-255 printable ASCII chars, no whitespace." + GENERATED_KEY_NOTE + PR_RETRY_NOTE;
  const resolveOperationKey = (explicit: string | undefined): string => explicit ?? randomUUID();
  const completionHeaders = (key: string) => ({ "Idempotency-Key": key });

  server.registerTool(
    "task_finish",
    {
      description: "Finish a task. Provisioned external-grounding completion always receives a key." + OPERATION_KEY_HINT,
      inputSchema: {
        taskId: uuid(), result: z.string().max(5000).optional(), prUrl: httpUrl().optional(),
        outcome: z.enum(["approve", "request_changes"]).optional(), autoMerge: z.boolean().optional(),
        mergeMethod: z.enum(["squash", "merge", "rebase"]).optional(), operationKey: operationKey.optional(),
      },
    },
    async ({ taskId, operationKey: explicitKey, ...body }) => {
      const key = resolveOperationKey(explicitKey);
      try { return textResult(await callSelf(`/api/tasks/${taskId}/finish`, { method: "POST", body, headers: completionHeaders(key) }, token)); }
      catch (e) { return errorResult(e); }
    },
  );

  server.registerTool(
    "task_advance",
    {
      description:
        "Move a task you hold the work claim on along one forward edge of its workflow to the next work stage (forward: the target is listed later in the workflow's states), keeping the claim. Without `to` the single forward edge is taken; several answer 409 advance_ambiguous with the choices. A review or terminal target answers 409 advance_use_finish: task_finish moves a task into review or done. Gates are evaluated on the edge (422 precondition_failed). A four-state workflow has nothing to advance. A Grounding-provisioned task advances the same way through the Grounding protocol, without a receipt; there a failed gate answers 409 precondition_failed whose message names the edge it evaluated and the rules that failed (no failed[] list), and a requiredRole the caller lacks a bare 403." + ADVANCE_KEY_HINT,
      inputSchema: {
        taskId: uuid(),
        to: z.string().min(1).max(64).regex(/^[a-z0-9_]+$/).optional(),
        operationKey: operationKey.optional(),
      },
    },
    async ({ taskId, to, operationKey: explicitKey }) => {
      const key = resolveOperationKey(explicitKey);
      try { return textResult(await callSelf(`/api/tasks/${taskId}/advance`, { method: "POST", body: to === undefined ? {} : { to }, headers: completionHeaders(key) }, token)); }
      catch (e) { return errorResult(e); }
    },
  );

  server.registerTool(
    "task_merge",
    {
      description: "Merge the task's registered pull request. Provisioned external-grounding merge always receives a key." + OPERATION_KEY_HINT,
      inputSchema: { taskId: uuid(), mergeMethod: z.enum(["squash", "merge", "rebase"]).optional(), operationKey: operationKey.optional() },
    },
    async ({ taskId, mergeMethod, operationKey: explicitKey }) => {
      const key = resolveOperationKey(explicitKey);
      try { return textResult(await callSelf(`/api/tasks/${taskId}/merge`, { method: "POST", body: { ...(mergeMethod === undefined ? {} : { mergeMethod }) }, headers: completionHeaders(key) }, token)); }
      catch (e) { return errorResult(e); }
    },
  );

  server.registerTool(
    "task_abandon",
    {
      description: "Release the active task claim. Provisioned external-grounding abandonment always receives a key." + OPERATION_KEY_HINT,
      inputSchema: { taskId: uuid(), operationKey: operationKey.optional() },
    },
    async ({ taskId, operationKey: explicitKey }) => {
      const key = resolveOperationKey(explicitKey);
      try { return textResult(await callSelf(`/api/tasks/${taskId}/abandon`, { method: "POST", body: {}, headers: completionHeaders(key) }, token)); }
      catch (e) { return errorResult(e); }
    },
  );

  server.registerTool(
    "tasks_instructions",
    {
      description:
        "Fetch agent-facing instructions for a task: current state, allowed transitions, confidence score, required-field checklist, and updatable fields.",
      inputSchema: { taskId: uuid() },
    },
    async ({ taskId }) => {
      try {
        const r = await callSelf(`/api/tasks/${taskId}/instructions`, { method: "GET" }, token);
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "tasks_create",
    {
      description:
        "Create a new task in a project. Only title is required. Use externalRef as an idempotency key for bulk imports — the backend dedupes on (projectId, externalRef). Pass dependsOn=[taskId, ...] to declare blocking task IDs (same project); task_pickup will skip the new task until every listed blocker reaches a resolved status (done or abandoned). Note: dependsOn is a CREATE-time field only — tasks_update does NOT accept it, and post-create dep changes go through the REST /tasks/:id/dependencies endpoints (currently human-only). Pass debugFlavor=true/false to explicitly classify the task: true forces the grounding hint at pickup, false suppresses it. When omitted, the backend runs the title/label heuristic lazily at task_pickup instead. The response carries a non-blocking `confidence` object ({score, threshold, enforcementMode, missing[], findings[], nextActions[]}) so you see what's missing immediately — a low score does NOT block creation; `enforcementMode` tells you whether the hard gate at task_start (BLOCK) will reject it or it is advisory (OFF/WARN). When a project uses task-template mode, call projects_get_effective_gates first and populate the templateData fields it lists under taskCreation.requiredFields.",
      inputSchema: {
        projectId: uuid(),
        title: z.string().min(1).max(255),
        description: z.string().optional(),
        priority: priorityEnum.optional(),
        workflowId: uuid().optional(),
        dueAt: isoDatetime().optional(),
        externalRef: z.string().trim().min(1).max(255).optional(),
        labels: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
        dependsOn: z.array(uuid()).max(50).optional(),
        debugFlavor: z.boolean().optional(),
        templateData: z.record(z.string(), z.unknown()).optional(),
        deliverableRepo: z
          .string()
          .trim()
          .max(255)
          .optional()
          .describe(
            "Cross-repo deliverable override ('owner/repo'). Set only when this task's legitimate output is a PR in a DIFFERENT repo than the project's linked githubRepo (benchmark/measurement/docs tasks). Only a human project admin may set it, at create or later: an agent token or a non-admin caller that passes it gets 403 and nothing is created, so ask the operator to set it. The acting admin's own GitHub connection must be able to read the repository, checked at create: else 400 github_repo_invalid, 403 github_not_connected, 422 github_repo_unreadable or 502 github_unavailable, and nothing is created.",
          ),
      },
    },
    async ({ projectId, ...body }) => {
      try {
        const r = await callSelf(
          `/api/projects/${projectId}/tasks`,
          { method: "POST", body },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "tasks_claim",
    {
      description:
        "Claim a task as the authenticated actor. Fails if the task is already claimed, blocked, or not in a claimable state, and with already_claimed if an agent holds an active claim on another task.",
      inputSchema: { taskId: uuid() },
    },
    async ({ taskId }) => {
      try {
        const r = await callSelf(
          `/api/tasks/${taskId}/claim`,
          { method: "POST" },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "tasks_start",
    {
      description:
        "Begin work on a task. An open task is claimed and moved into its first work stage; a task in review gets the review claim instead. Pass branchName when the workflow requires a branch to start: it is recorded with the claim, so no other call is needed. A task that already has a branch keeps it (a blank one counts as none), and a review claim ignores the value. Fails with already_claimed if an agent holds an active claim on another task.",
      inputSchema: {
        taskId: uuid(),
        branchName: z.string().trim().min(1).max(255).optional(),
      },
    },
    async ({ taskId, ...body }) => {
      try {
        const r = await callSelf(
          `/api/tasks/${taskId}/start`,
          { method: "POST", body },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "tasks_release",
    {
      description:
        "Release a previously claimed task, returning it to the claimable pool.",
      inputSchema: { taskId: uuid() },
    },
    async ({ taskId }) => {
      try {
        const r = await callSelf(
          `/api/tasks/${taskId}/release`,
          { method: "POST" },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "tasks_transition",
    {
      description:
        "Transition a task to a new status. Preconditions from the task's workflow (branchPresent, prMerged, ciGreen, …) are enforced server-side. Use force=true with a forceReason only when you have explicit authorization to bypass gates.",
      inputSchema: {
        taskId: uuid(),
        status: transitionStatus,
        force: z.boolean().optional(),
        forceReason: z.string().max(500).optional(),
      },
    },
    async ({ taskId, ...body }) => {
      try {
        const r = await callSelf(
          `/api/tasks/${taskId}/transition`,
          { method: "POST", body },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "tasks_update",
    {
      description:
        "Update mutable fields on a task: branchName, prUrl, prNumber, result. Pass null to clear a field.",
      inputSchema: {
        taskId: uuid(),
        branchName: z.string().max(255).nullable().optional(),
        prUrl: httpUrl().nullable().optional(),
        prNumber: z.number().int().positive().nullable().optional(),
        result: z.string().nullable().optional(),
      },
    },
    async ({ taskId, ...body }) => {
      try {
        const r = await callSelf(
          `/api/tasks/${taskId}`,
          { method: "PATCH", body },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "tasks_comment",
    {
      description:
        "Add a comment to a task. Useful for logging progress, asking human reviewers for clarification, or recording decisions.",
      inputSchema: {
        taskId: uuid(),
        content: z.string().min(1).max(5000),
      },
    },
    async ({ taskId, content }) => {
      try {
        const r = await callSelf(
          `/api/tasks/${taskId}/comments`,
          { method: "POST", body: { content } },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  // ── Review tools ────────────────────────────────────────────────────────
  //
  // Mirror of the four `review_*` tools in the stdio package. Each hits one
  // of the three `/api/tasks/:id/review*` endpoints. The stdio package
  // exposes review_approve + review_request_changes as separate tools even
  // though they share an endpoint, because agents find named tools easier
  // to reason about than action enums — kept consistent here.

  server.registerTool(
    "review_approve",
    {
      description:
        "Approve a task in review. The task's claimant must not be the reviewer (distinct-reviewer gate). The backend checks the project's review policy and transitions the task when the policy is satisfied. Optional comment is stored alongside the review event. Requires the task to be in 'review' state and the actor to hold the review lock (acquired via review_claim).",
      inputSchema: {
        taskId: uuid(),
        comment: z.string().max(5000).optional(),
      },
    },
    async ({ taskId, comment }) => {
      try {
        const r = await callSelf(
          `/api/tasks/${taskId}/review`,
          { method: "POST", body: { action: "approve", comment } },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "review_request_changes",
    {
      description:
        "Request changes on a task in review. Moves the task back with the comment attached. The claimant receives a changes_requested signal and keeps the work claim, unless a custom workflow moves the task back to its initial state: then the claim is released and the task is started again. Requires the task to be in 'review' state and the actor to hold the review lock.",
      inputSchema: {
        taskId: uuid(),
        comment: z.string().max(5000).optional(),
      },
    },
    async ({ taskId, comment }) => {
      try {
        const r = await callSelf(
          `/api/tasks/${taskId}/review`,
          { method: "POST", body: { action: "request_changes", comment } },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "review_claim",
    {
      description:
        "Acquire the single-reviewer lock on a task in review. A task can have at most one active reviewer at a time; call review_release or review_approve/review_request_changes to free the lock. Fails if the caller is the task's claimant (no self-review) or if another reviewer already holds the lock, and with already_claimed if an agent holds an active claim on another task.",
      inputSchema: { taskId: uuid() },
    },
    async ({ taskId }) => {
      try {
        const r = await callSelf(
          `/api/tasks/${taskId}/review/claim`,
          { method: "POST" },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "review_release",
    {
      description:
        "Release the review lock on a task without approving or requesting changes. Returns the task to the pool so another actor can pick it up for review.",
      inputSchema: { taskId: uuid() },
    },
    async ({ taskId }) => {
      try {
        const r = await callSelf(
          `/api/tasks/${taskId}/review/release`,
          { method: "POST" },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "signals_poll",
    {
      description:
        "Poll the signal inbox for the authenticated agent. Signals represent state changes the agent should react to (task claimed, review requested, force-transition, …).",
      inputSchema: {},
    },
    async () => {
      try {
        const r = await callSelf("/api/agent/signals", { method: "GET" }, token);
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "signals_ack",
    {
      description:
        "Acknowledge a signal by id. Acknowledged signals are removed from the inbox.",
      inputSchema: { signalId: uuid() },
    },
    async ({ signalId }) => {
      try {
        const r = await callSelf(
          `/api/agent/signals/${signalId}/ack`,
          { method: "POST" },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  // ── GitHub PR delegation tools ──────────────────────────────────────
  //
  // Mirror of the three `pull_requests_*` tools registered in
  // `mcp-server/src/tools.ts`. Kept in sync by hand because the HTTP MCP
  // route cannot import the stdio package's tool table directly —
  // re-declared here with matching schemas. The test that asserts the
  // stdio package's registered tool list is the canonical check; any
  // drift between the two surfaces shows up as a missing tool on one
  // side. Back-end routes themselves (`/api/github/pull-requests*`) are
  // the single source of truth for wire-format — see
  // `backend/src/routes/github.ts`.

  server.registerTool(
    "pull_requests_create",
    {
      description:
        "Create a GitHub pull request bound to a task via delegation. The backend dispatches the create call with the GitHub connection of the user who created the agent token, who must have enabled 'Allow agents to create PRs'; on success the task's branchName, prUrl, and prNumber are patched server-side. You must hold the task's work claim (403 without it) and the task must be in a work state (409 otherwise), as for task_submit_pr. If the task changes while GitHub creates the pull request, the 409 names it: record it with task_submit_pr. Requires token scope tasks:update. base defaults to 'main' — pass the repo's actual default branch (e.g. 'master') explicitly if it differs." + CREATE_KEY_HINT,
      inputSchema: {
        taskId: uuid(),
        owner: z.string().min(1),
        repo: z.string().min(1),
        head: z.string().min(1),
        base: z.string().min(1).optional(),
        title: z.string().min(1),
        body: z.string().optional(),
        idempotencyKey: createIdempotencyKey.optional(),
      },
    },
    async ({ idempotencyKey, ...rest }) => {
      const key = resolveOperationKey(idempotencyKey);
      try {
        const r = await callSelf(
          "/api/github/pull-requests",
          { method: "POST", body: { ...rest, idempotencyKey: key }, headers: completionHeaders(key) },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "pull_requests_merge",
    {
      description:
        "Merge a GitHub pull request via delegation and auto-transition the linked task to 'done'. Dispatched with the GitHub connection of the user who created the agent token, who must have enabled 'Allow agents to merge PRs'. Idempotent on PRs that are already merged. Requires token scope tasks:transition. mergeMethod defaults to 'squash'. REQUIRES the task to be in 'review' state (or already 'done' for re-entry) — tasks in 'open' / 'in_progress' are rejected with 403. If the project has `requireDistinctReviewer` enabled, the merge caller must not be the task's claimant and must have already taken the review lock via tasks_transition→review plus the review-claim flow. Agent tokens cannot force-transition (force is rejected with 403 for an agent caller); to bypass these gates a human project admin (team ADMIN or a per-project PROJECT_ADMIN) must force-transition the task to 'done' first." + MERGE_IDEMPOTENCY_KEY_HINT,
      inputSchema: {
        taskId: uuid(),
        owner: z.string().min(1),
        repo: z.string().min(1),
        prNumber: z.number().int().positive(),
        mergeMethod: z.enum(["merge", "squash", "rebase"]).optional(),
        idempotencyKey: operationKey.optional(),
      },
    },
    async ({ prNumber, mergeMethod, idempotencyKey, ...rest }) => {
      const key = resolveOperationKey(idempotencyKey);
      try {
        const body: Record<string, unknown> = { ...rest, idempotencyKey: key };
        if (mergeMethod !== undefined) {
          // Backend field is snake_case `merge_method`; MCP tool uses
          // camelCase for wire-format consistency with the other tools.
          body.merge_method = mergeMethod;
        }
        const r = await callSelf(
          `/api/github/pull-requests/${prNumber}/merge`,
          { method: "POST", body, headers: completionHeaders(key) },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "pull_requests_comment",
    {
      description:
        "Post a comment on a GitHub pull request via delegation. Dispatched with the GitHub connection of the user who created the agent token, who must have enabled 'Allow agents to comment on PRs'. Requires token scope tasks:comment.",
      inputSchema: {
        taskId: uuid(),
        owner: z.string().min(1),
        repo: z.string().min(1),
        prNumber: z.number().int().positive(),
        body: z.string().min(1),
        idempotencyKey: z.string().trim().min(1).max(255).optional(),
      },
    },
    async ({ prNumber, ...rest }) => {
      try {
        const r = await callSelf(
          `/api/github/pull-requests/${prNumber}/comments`,
          { method: "POST", body: rest },
          token,
        );
        return textResult(r);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  return server;
}

// ── Router ──────────────────────────────────────────────────────────────────

export const mcpRouter = new Hono<{ Variables: AppVariables }>();

/**
 * POST /api/mcp — one JSON-RPC request per call, stateless.
 *
 * Assumes the outer `authMiddleware` in `app.ts` has already
 * validated the token and set `c.var.actor`. The handler re-reads
 * the raw `Authorization` header because it needs the *token
 * string* to forward to the self-dispatch, not just the validated
 * actor.
 */
mcpRouter.post("/", async (c) => {
  const auth = c.req.header("Authorization");
  const match = auth && /^Bearer\s+(.+)$/i.exec(auth);
  if (!match) {
    // authMiddleware should have rejected this already, but guard
    // defensively in case the middleware wiring changes.
    return c.json(
      {
        jsonrpc: "2.0",
        error: {
          code: -32001,
          message: "Missing Authorization: Bearer header",
        },
        id: null,
      },
      401,
    );
  }
  const token = match[1];

  // Peek at the JSON-RPC body to surface the tool name on every log line
  // emitted by the inner handler (and by the self-dispatched REST route).
  // `Request#clone()` returns a fresh body stream per the fetch spec, so
  // the SDK still sees an unread `c.req.raw` below. Failures are
  // non-fatal: observability-only, and the SDK will surface its own
  // JSON-RPC error for malformed payloads.
  //
  // Tool calls land in the `verb` field (e.g. "task_pickup"); other
  // JSON-RPC methods (`initialize`, `notifications/initialized`,
  // `tools/list`) land in `rpcMethod` so log dashboards don't conflate
  // protocol traffic with tool traffic.
  try {
    const peek = (await c.req.raw.clone().json()) as {
      method?: unknown;
      params?: { name?: unknown };
    };
    const toolName = peek?.params?.name;
    if (peek.method === "tools/call" && typeof toolName === "string") {
      setLogContext({ verb: toolName });
    } else if (typeof peek.method === "string") {
      setLogContext({ rpcMethod: peek.method });
    }
  } catch (err) {
    // Visible at debug level so a malformed-payload spike is observable
    // without being on by default in prod.
    logger.debug(
      { component: "mcp", errMessage: err instanceof Error ? err.message : String(err) },
      "MCP body peek failed",
    );
  }

  const server = buildServer(token);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  await server.connect(transport);
  const response = await transport.handleRequest(c.req.raw);
  // The SDK returns a standard Response; hand it back to Hono as-is.
  return response;
});

// GET and DELETE are spec-compliant but meaningless in stateless
// mode (no session to resume or tear down). Reject cheaply with a
// 405 before spinning up a server.
mcpRouter.on(["GET", "DELETE"], "/", (c) => {
  c.header("Allow", "POST");
  return c.json(
    {
      jsonrpc: "2.0",
      error: {
        code: -32601,
        message:
          "Method Not Allowed — /api/mcp accepts POST only (stateless Streamable HTTP)",
      },
      id: null,
    },
    405,
  );
});
