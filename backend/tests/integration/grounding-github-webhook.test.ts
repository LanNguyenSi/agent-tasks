import { createHmac, randomUUID } from "node:crypto";
import { beforeAll, afterAll, beforeEach, afterEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { PrismaClient } from "@prisma/client";
import { completionFixture, completionStore, completionActor as actor } from "../helpers/grounding-completion-fixtures.js";
import { barrier } from "../helpers/grounding-postgres.js";
import { ids } from "../helpers/grounding-fixtures.js";
import { logger } from "../../src/lib/logger.js";
import { GroundingGithubWebhookService } from "../../src/services/grounding-github-webhook.js";
import { GroundingGithubMergeService } from "../../src/services/grounding-github-merge.js";
import { createGroundingGithubWebhookRouter } from "../../src/routes/grounding-github-webhooks.js";

const secret = "webhook-integration-secret";
let store: Awaited<ReturnType<typeof completionStore>>;
let f: Awaited<ReturnType<typeof completionFixture>>;
let repo: string;
let prefix: string;
beforeAll(async () => { store = await completionStore(); }, 60000);
afterAll(async () => { if (store) await store.close(); });
beforeEach(async () => {
  f = await completionFixture(store); repo = `acme/webhook_${randomUUID().replaceAll("-", "")}`; prefix = randomUUID();
  await store.db.project.update({ where: { id: f.projectId }, data: { githubRepo: repo } });
  await store.db.task.update({ where: { id: f.taskId }, data: { title: "[GH #17] [PR #42] Protected task", prUrl: `https://github.com/${repo}/pull/42` } });
  vi.stubEnv("REDIS_URL", ""); vi.stubEnv("GITHUB_WEBHOOK_SECRET", secret); vi.stubEnv("ALLOW_UNSIGNED_WEBHOOKS", undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
function app(db: PrismaClient = store.db) {
  return new Hono().route("/webhooks", createGroundingGithubWebhookRouter({ service: new GroundingGithubWebhookService(db) }));
}
function payload(kind: "merged" | "closed" | "opened" | "reopened" | "changes_requested" | "approved" | "issue_closed" | "issue_reopened" | "issue_opened" = "merged", head = f.head) {
  const repository = { full_name: repo };
  const pull_request = { number: 42, title: "PR", html_url: `https://github.com/${repo}/pull/42`, head: { ref: "branch", sha: head, repo: repository } };
  if (kind.startsWith("issue_")) return { repository, action: kind.slice(6), issue: { number: 17, title: "Issue", body: "Description", html_url: `https://github.com/${repo}/issues/17`, state: kind === "issue_closed" ? "closed" : "open" } };
  if (kind === "changes_requested" || kind === "approved") return { repository, action: "submitted", pull_request, review: { state: kind, author_association: "COLLABORATOR", user: { login: "external-reviewer" }, html_url: `https://github.com/${repo}/pull/42#review` } };
  return { repository, action: kind === "merged" ? "closed" : kind, pull_request: { ...pull_request, state: kind === "merged" || kind === "closed" ? "closed" : "open", merged: kind === "merged", merged_by: kind === "merged" ? { login: "external-merger" } : null } };
}
function request(body: unknown = payload(), suffix = "event", target = app(), headers: Record<string, string> = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const parsed = typeof body === "string" ? null : body as Record<string, unknown>;
  const event = parsed?.issue ? "issues" : parsed?.review ? "pull_request_review" : "pull_request";
  return target.request("/webhooks/github", { method: "POST", body: raw, headers: { "Content-Type": "application/json", "X-GitHub-Delivery": `${prefix}:${suffix}`, "X-GitHub-Event": event, "X-Hub-Signature-256": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`, ...headers } });
}
async function snapshot() {
  return { ...await f.snapshot(), comments: await store.db.comment.findMany({ where: { taskId: f.taskId }, orderBy: { id: "asc" } }), signals: await store.db.signal.findMany({ where: { taskId: f.taskId }, orderBy: { id: "asc" } }), observations: await store.db.groundingGithubObservation.findMany({ where: { taskId: f.taskId }, orderBy: { id: "asc" } }), deliveries: await store.db.groundingGithubWebhookDelivery.findMany({ where: { deliveryId: { startsWith: prefix } }, orderBy: { deliveryId: "asc" } }) };
}
async function signal(taskId: string = f.taskId, projectId: string = f.projectId) { return store.db.signal.create({ data: { taskId, projectId, type: "review_needed", recipientAgentId: ids.agent, context: {} } }); }
async function unprovisioned(status = "in_progress") {
  return store.db.task.create({ data: { projectId: f.projectId, title: "[GH #17] Legacy", status, claimedByAgentId: ids.agent, prNumber: 42, prUrl: `https://github.com/${repo}/pull/42`, branchName: "branch" } });
}

it.each(["missing", "wrong", "no_secret"])("HOOK %s signature rejects before delivery insertion or task effects", async condition => {
  const before = await snapshot();
  if (condition === "no_secret") vi.stubEnv("GITHUB_WEBHOOK_SECRET", "");
  const response = await request(payload(), "auth", app(), condition === "missing" ? { "X-Hub-Signature-256": "" } : condition === "wrong" ? { "X-Hub-Signature-256": "sha256=wrong" } : {});
  expect(response.status).toBe(401); expect(await snapshot()).toEqual(before);
});

it("HOOK missing delivery identity and invalid JSON fail before claiming or effects", async () => {
  expect((await request(payload(), "invalid", app(), { "X-GitHub-Delivery": "" })).status).toBe(400);
  expect((await request("{invalid", "json")).status).toBe(400);
  expect((await snapshot()).deliveries).toHaveLength(0);
  expect((await f.task()).status).toBe("in_progress");
});

it.each(["no", "wrong", "valid"])("HOOK %s receipt never grants completion on a protected merged PR", async receipt => {
  await signal();
  if (receipt !== "no") await f.evidence(receipt === "valid" ? "merge" : "finish");
  const before = await snapshot();
  const response = await request(); expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ received: true, observed: 1, changed: 0 });
  const after = await snapshot();
  expect(after.task).toEqual(before.task); expect(after.binding).toEqual(before.binding); expect(after.attempts).toEqual(before.attempts); expect(after.signals).toEqual(before.signals);
  expect(after.observations).toHaveLength(1);
  expect(after.observations[0]).toMatchObject({ state: "PENDING", reason: "authenticated_completion_required", matchKind: "EXACT", event: "pr_merged", repo, prNumber: 42, operationId: null });
  expect(after.comments).toHaveLength(1); expect(after.comments[0].content).toContain("completion pending");
  expect(after.comments[0].authorAgentId).toBeNull(); expect(after.comments[0].authorUserId).toBeNull();
  expect(after.audit).toHaveLength(1); expect(after.audit[0]).toMatchObject({ action: "task.grounding.external_pending", actorId: null, payload: expect.objectContaining({ actorType: "system_observation", githubLogin: "external-merger" }) });
});

it("HOOK protected issue close is a visible pending fact without status, claim or signal changes", async () => {
  await f.evidence("merge"); await signal(); const before = await snapshot();
  expect((await request(payload("issue_closed"))).status).toBe(200);
  const after = await snapshot();
  expect(after.task).toEqual(before.task); expect(after.signals).toEqual(before.signals); expect(after.attempts).toEqual(before.attempts);
  expect(after.observations[0]).toMatchObject({ event: "issue_closed", state: "PENDING", issueNumber: 17, prNumber: null, reason: "weak_binding" });
});

it("HOOK provisioned OFF and partial enrollment never fall through to legacy positive status", async () => {
  const off = await completionFixture(store, "OFF");
  await store.db.project.update({ where: { id: off.projectId }, data: { githubRepo: repo, soloMode: true } });
  await store.db.task.update({ where: { id: off.taskId }, data: { prUrl: `https://github.com/${repo}/pull/42` } });
  await store.db.groundingCohort.delete({ where: { taskId: f.taskId } });
  expect((await request()).status).toBe(200);
  expect((await off.task()).status).toBe("in_progress"); expect((await f.task()).status).toBe("in_progress");
  expect((await snapshot()).observations[0]).toMatchObject({ state: "PENDING", reason: "invalid_enrollment" });
});

it("HOOK active finalization reservation is referenced but never consumed by an observed merge", async () => {
  await f.evidence("merge");
  const grouped = new GroundingGithubMergeService({ db: store.db, config: { audience: "consumer.test", trust: () => f.issuer.trust }, now: () => f.now, headProvider: f.headProvider });
  const operation = await grouped.reserveMerge(f.taskId, actor, "merge");
  const before = await snapshot(); expect((await request()).status).toBe(200);
  const after = await snapshot();
  expect(after.observations[0].operationId).toBe(operation.operationId);
  expect(after.operations).toEqual(before.operations); expect(after.cohort).toEqual(before.cohort); expect(after.attempts).toEqual(before.attempts); expect(after.task).toEqual(before.task);
});

it("HOOK legacy positive effects cannot bypass another task's active repository fence", async () => {
  const legacy = await unprovisioned(); const beforeLegacy = await store.db.task.findUniqueOrThrow({ where: { id: legacy.id } });
  await f.evidence("merge");
  const grouped = new GroundingGithubMergeService({ db: store.db, config: { audience: "consumer.test", trust: () => f.issuer.trust }, now: () => f.now, headProvider: f.headProvider });
  await grouped.reserveMerge(f.taskId, actor, "merge"); const before = await snapshot();
  expect((await request()).status).toBe(503);
  expect(await snapshot()).toEqual(before);
  expect(await store.db.task.findUniqueOrThrow({ where: { id: legacy.id } })).toEqual(beforeLegacy);
});

it("HOOK exact duplicate delivery returns saved result without duplicate audit, comment or observation", async () => {
  expect((await request()).status).toBe(200); const before = await snapshot();
  const duplicate = await request(); expect(duplicate.status).toBe(200); expect(await duplicate.json()).toMatchObject({ duplicate: true, received: true });
  expect(await snapshot()).toEqual(before);
});

it("HOOK duplicate concurrent deliveries across connections apply one transaction", async () => {
  const gate = barrier();
  const client = store.connect().$extends({ query: { auditLog: { async create({ args, query }) { const row = await query(args); if (args.data.action === "task.grounding.external_pending") await gate.wait(); return row; } } } });
  const first = request(payload(), "concurrent", app(client as unknown as PrismaClient)); await gate.reached;
  const second = request(payload(), "concurrent", app(store.connect())); gate.release();
  const responses = await Promise.all([first, second]); expect(responses.map(response => response.status)).toEqual([200, 200]);
  expect((await Promise.all(responses.map(response => response.json()))).filter(body => (body as { duplicate?: boolean }).duplicate)).toHaveLength(1);
  const after = await snapshot(); expect(after.deliveries).toHaveLength(1); expect(after.observations).toHaveLength(1); expect(after.comments).toHaveLength(1); expect(after.audit).toHaveLength(1);
});

it("HOOK mandatory audit failure rolls back delivery claim and partial effects; same delivery retries successfully", async () => {
  let fail = true;
  const client = store.connect().$extends({ query: { auditLog: { async create({ args, query }) { if (fail && args.data.action === "task.grounding.external_pending") { fail = false; throw new Error("mandatory audit unavailable"); } return query(args); } } } });
  const target = app(client as unknown as PrismaClient); const before = await snapshot();
  expect((await request(payload(), "retry", target)).status).toBe(503);
  expect(await snapshot()).toEqual(before);
  expect((await request(payload(), "retry", target)).status).toBe(200);
  const after = await snapshot(); expect(after.deliveries).toHaveLength(1); expect(after.comments).toHaveLength(1); expect(after.observations).toHaveLength(1); expect(after.audit).toHaveLength(1);
});

it("HOOK enrollment read failure aborts instead of masquerading as invalid enrollment and remains retryable", async () => {
  let reads = 0;
  const client = store.connect().$extends({ query: { groundingCohort: { async findUnique({ args, query }) { if (++reads === 2) throw new Error("enrollment database unavailable"); return query(args); } } } });
  const target = app(client as unknown as PrismaClient); const before = await snapshot();
  expect((await request(payload(), "retry-read", target)).status).toBe(503);
  expect(await snapshot()).toEqual(before);
  expect((await request(payload(), "retry-read", target)).status).toBe(200);
});

it("HOOK same delivery with changed bytes or event cannot replay another result", async () => {
  expect((await request()).status).toBe(200); const before = await snapshot();
  expect((await request(JSON.stringify(payload()) + " ")).status).toBe(409);
  expect((await request(payload(), "event", app(), { "X-GitHub-Event": "ping" })).status).toBe(409);
  expect(await snapshot()).toEqual(before);
});

it("HOOK PR-open backfill invalidates protected binding exactly once and semantic no-op preserves a fresh attempt", async () => {
  await f.evidence("merge");
  await store.db.task.update({ where: { id: f.taskId }, data: { prUrl: null } });
  const before = await snapshot();
  expect((await request(payload("opened"), "open")).status).toBe(200);
  const after = await snapshot();
  expect(after.task?.prUrl).toBe(`https://github.com/${repo}/pull/42`);
  expect(after.binding?.contextRevision).toBe(before.binding!.contextRevision + 1); expect(after.binding?.activeAttemptId).toBeNull(); expect(after.attempts[0].state).toBe("SUPERSEDED");
  expect(after.audit.filter(row => row.action === "task.grounding.context_observed")).toHaveLength(1);
  expect((await request(payload("opened"), "open")).status).toBe(200); expect(await snapshot()).toEqual(after);
  await f.evidence("merge"); const refreshed = await snapshot();
  expect((await request(payload("opened"), "noop")).status).toBe(200);
  const noop = await snapshot();
  expect(noop.task).toEqual(refreshed.task); expect(noop.binding).toEqual(refreshed.binding); expect(noop.attempts).toEqual(refreshed.attempts);
  expect(noop.audit.filter(row => row.action === "task.grounding.context_observed")).toHaveLength(1);
});

it("HOOK PR-open all-task batch rolls back when one member has a finalization reservation", async () => {
  await f.evidence("merge"); await f.service.reserveMerge(f.taskId, actor, "reserved");
  await store.db.task.update({ where: { id: f.taskId }, data: { branchName: null } });
  const second = await store.db.task.create({ data: { projectId: f.projectId, title: "[PR #42] Other", status: "in_progress", branchName: "branch" } });
  const before = await snapshot();
  expect((await request(payload("opened"))).status).toBe(409);
  expect(await snapshot()).toEqual(before);
  expect(await store.db.task.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ prNumber: null, prUrl: null });
});

it("HOOK PR-open conflicting binding blocks the entire otherwise valid backfill batch", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { prUrl: null } });
  const second = await store.db.task.create({ data: { projectId: f.projectId, title: "[PR #42] Conflicting", status: "in_progress", prNumber: 43, prUrl: `https://github.com/${repo}/pull/43`, branchName: "branch" } });
  const before = await snapshot();
  expect((await request(payload("opened"))).status).toBe(409);
  expect(await snapshot()).toEqual(before); expect((await store.db.task.findUniqueOrThrow({ where: { id: second.id } })).prNumber).toBe(43);
});

it("HOOK unrelated review comment and no-op open can be observed during reservation without invalidation", async () => {
  await f.evidence("merge"); await f.service.reserveMerge(f.taskId, actor, "reserved"); const before = await snapshot();
  expect((await request(payload("approved"), "comment")).status).toBe(200);
  expect((await request(payload("opened"), "noop")).status).toBe(200);
  const after = await snapshot(); expect(after.task).toEqual(before.task); expect(after.binding).toEqual(before.binding); expect(after.attempts).toEqual(before.attempts); expect(after.cohort).toEqual(before.cohort);
});

it.each([false, true])("HOOK changes-requested invalidates changed status and reservation collision=%s rolls everything back", async reserved => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "review" } }); await f.evidence("merge");
  if (reserved) await f.service.reserveMerge(f.taskId, actor, "reserved");
  const before = await snapshot(); const response = await request(payload("changes_requested"));
  expect(response.status).toBe(reserved ? 409 : 200);
  const after = await snapshot();
  if (reserved) { expect(after).toEqual(before); return; }
  expect(after.task?.status).toBe("in_progress"); expect(after.task?.claimedByAgentId).toBe(before.task?.claimedByAgentId);
  expect(after.attempts[0].state).toBe("SUPERSEDED"); expect(after.binding?.activeAttemptId).toBeNull(); expect(after.binding?.contextRevision).toBe(before.binding!.contextRevision + 1);
});

it.each([false, true])("HOOK changes requested by a reviewer who is not counted leaves a provisioned task in review and its attempt, with an active reservation=%s", async reserved => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "review" } }); await f.evidence("merge");
  const operationId = reserved ? (await f.service.reserveMerge(f.taskId, actor, "reserved")).operationId : null;
  const before = await snapshot();
  const body = payload("changes_requested") as unknown as { review: { author_association: string } };
  body.review.author_association = "NONE";
  expect((await request(body)).status).toBe(200);
  const after = await snapshot();
  expect(after.task).toEqual(before.task); expect(after.binding).toEqual(before.binding); expect(after.attempts).toEqual(before.attempts);
  expect(after.observations).toMatchObject([{ state: "OBSERVED", reason: "reviewer_not_counted", matchKind: "EXACT", operationId }]);
});

it.each(["same", "changed", "reserved"])("HOOK reopen %s head observes without invented status and invalidates only changed authoritative context", async variant => {
  await f.evidence("merge"); if (variant === "reserved") await f.service.reserveMerge(f.taskId, actor, "reserved");
  const before = await snapshot(); const response = await request(payload("reopened", variant === "same" ? f.head : "c".repeat(40)));
  expect(response.status).toBe(variant === "reserved" ? 409 : 200);
  const after = await snapshot();
  if (variant === "reserved") { expect(after).toEqual(before); return; }
  expect(after.task).toEqual(before.task);
  if (variant === "same") { expect(after.binding).toEqual(before.binding); expect(after.attempts).toEqual(before.attempts); }
  else { expect(after.binding?.activeAttemptId).toBeNull(); expect(after.attempts[0].state).toBe("SUPERSEDED"); }
});

it.each([false, true])("HOOK exact unprovisioned PR merge preserves legacy review/done behavior, autonomous=%s", async autonomous => {
  await store.db.project.update({ where: { id: f.projectId }, data: { soloMode: autonomous } });
  const legacy = await unprovisioned(); await signal(legacy.id);
  expect((await request()).status).toBe(200);
  const task = await store.db.task.findUniqueOrThrow({ where: { id: legacy.id } });
  expect(task.status).toBe(autonomous ? "done" : "review"); expect(task.claimedByAgentId).toBe(autonomous ? null : ids.agent);
  const row = await store.db.signal.findFirstOrThrow({ where: { taskId: legacy.id } }); expect(row.acknowledgedAt !== null).toBe(autonomous);
  expect((await f.task()).status).toBe("in_progress");
});

it("HOOK legacy issue-close status, claim clearing and signal acknowledgement are one transaction", async () => {
  const legacy = await unprovisioned(); await signal(legacy.id);
  // Every other signal of the ended task is acknowledged, whatever its type.
  const offer = await store.db.signal.create({ data: { taskId: legacy.id, projectId: f.projectId, type: "task_available", recipientAgentId: ids.agent, context: {} } });
  // Only its recipient acknowledges the notice that the task ended.
  const notice = await store.db.signal.create({ data: { taskId: legacy.id, projectId: f.projectId, type: "self_merge_notice", recipientUserId: ids.user, context: {} } });
  expect((await request(payload("issue_closed"))).status).toBe(200);
  const task = await store.db.task.findUniqueOrThrow({ where: { id: legacy.id } }); expect(task.status).toBe("done"); expect(task.claimedByAgentId).toBeNull();
  expect((await store.db.signal.findFirstOrThrow({ where: { taskId: legacy.id, type: "review_needed" } })).acknowledgedAt).not.toBeNull();
  expect((await store.db.signal.findUniqueOrThrow({ where: { id: offer.id } })).acknowledgedAt).not.toBeNull();
  expect((await store.db.signal.findUniqueOrThrow({ where: { id: notice.id } })).acknowledgedAt).toBeNull();
  expect((await f.task()).status).toBe("in_progress");
});

it("HOOK weak legacy PR hints are visible pending observations rather than positive transitions", async () => {
  const legacy = await unprovisioned(); await store.db.task.update({ where: { id: legacy.id }, data: { prNumber: null, prUrl: null } });
  expect((await request()).status).toBe(200);
  expect((await store.db.task.findUniqueOrThrow({ where: { id: legacy.id } })).status).toBe("in_progress");
  expect(await store.db.groundingGithubObservation.findFirstOrThrow({ where: { taskId: legacy.id } })).toMatchObject({ state: "PENDING", reason: "weak_binding" });
});

it("HOOK canonical cross-project foreign-repo binding is observed and malformed incoming identity has no effects", async () => {
  const project = await store.db.project.create({ data: { teamId: ids.team, name: "Foreign", slug: randomUUID(), githubRepo: "other/repo" } });
  const task = await store.db.task.create({ data: { projectId: project.id, title: "Foreign", status: "in_progress", deliverableRepo: repo.toUpperCase(), prNumber: 42, prUrl: `https://github.com/${repo.toUpperCase()}/pull/42` } });
  const bad = payload(); if ("pull_request" in bad && bad.pull_request) bad.pull_request.html_url = `https://github.com/${repo}/pull/43`;
  expect((await request(bad, "bad")).status).toBe(400);
  expect((await snapshot()).deliveries).toHaveLength(0);
  expect((await request()).status).toBe(200);
  expect(await store.db.groundingGithubObservation.findFirstOrThrow({ where: { taskId: task.id } })).toMatchObject({ repo, matchKind: "EXACT" });
});

it("HOOK opened issues are created once per delivery and issue-reopen invents no status change", async () => {
  const count = await store.db.task.count({ where: { projectId: f.projectId } });
  expect((await request(payload("issue_opened"), "created")).status).toBe(200);
  expect((await request(payload("issue_opened"), "created")).status).toBe(200);
  expect(await store.db.task.count({ where: { projectId: f.projectId } })).toBe(count + 1);
  const before = await f.task(); expect((await request(payload("issue_reopened"), "reopen")).status).toBe(200); expect(await f.task()).toEqual(before);
});

// ── Task states come from the task's own workflow ────────────────────────────
// A custom vocabulary is stored directly in the database here (the workflow
// API's own acceptance of custom names is covered by
// workflow-custom-state-names.test.ts). `checking` is the review state (not the
// initial state's direct target, has an edge to the terminal `shipped`);
// `working` is the work state, `shipped` the terminal one.
type Edge = { from: string; to: string };
const CUSTOM_STATES = [{ name: "queued", label: "Queued", terminal: false }, { name: "working", label: "Working", terminal: false }, { name: "checking", label: "Checking", terminal: false }, { name: "shipped", label: "Shipped", terminal: true }];
const CUSTOM_EDGES: Edge[] = [{ from: "queued", to: "working" }, { from: "working", to: "checking" }, { from: "checking", to: "shipped" }, { from: "checking", to: "working" }];
async function customWorkflow(transitions: Edge[] = CUSTOM_EDGES) {
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Custom", isDefault: true, definition: { initialState: "queued", states: CUSTOM_STATES, transitions } } });
}
async function bothClaims(status: string) {
  const task = await unprovisioned(status);
  return store.db.task.update({ where: { id: task.id }, data: { claimedAt: new Date(), reviewClaimedByUserId: ids.user, reviewClaimedAt: new Date(), ...PIN } });
}
const PIN = { reviewedPrNumber: 42, reviewedHeadSha: "a".repeat(40), reviewPinnedAt: new Date(0) };
const UNPINNED = { reviewedPrNumber: null, reviewedHeadSha: null, reviewPinnedAt: null };
const NO_CLAIMS = { claimedByUserId: null, claimedByAgentId: null, claimedAt: null, reviewClaimedByUserId: null, reviewClaimedByAgentId: null, reviewClaimedAt: null };
const reload = (id: string) => store.db.task.findUniqueOrThrow({ where: { id } });

it.each(["merged", "issue_closed"] as const)("HOOK a terminal write clears the work and the review claim in the same transaction (built-in workflow, %s)", async kind => {
  await store.db.project.update({ where: { id: f.projectId }, data: { soloMode: true } });
  const legacy = await bothClaims("review");
  expect(legacy.claimedByAgentId).toBe(ids.agent); expect(legacy.reviewClaimedByUserId).toBe(ids.user);
  expect((await request(payload(kind))).status).toBe(200);
  // The claims end with the task; the record of the reviewed head stays for the merge.
  expect(await reload(legacy.id)).toMatchObject({ status: "done", ...NO_CLAIMS, ...PIN });
});

it.each(["merged", "issue_closed"] as const)("HOOK a terminal write derives the terminal state and clears both claims for a custom workflow (%s)", async kind => {
  await store.db.project.update({ where: { id: f.projectId }, data: { soloMode: true } });
  await customWorkflow();
  const legacy = await bothClaims("checking"); await signal(legacy.id);
  expect((await request(payload(kind))).status).toBe(200);
  expect(await reload(legacy.id)).toMatchObject({ status: "shipped", ...NO_CLAIMS });
  expect((await store.db.signal.findFirstOrThrow({ where: { taskId: legacy.id } })).acknowledgedAt).not.toBeNull();
});

it("HOOK a non-terminal write keeps the claims (confirmation-required merge hands over to the workflow's review state)", async () => {
  await customWorkflow();
  const legacy = await bothClaims("working");
  expect((await request()).status).toBe(200);
  expect(await reload(legacy.id)).toMatchObject({ status: "checking", claimedByAgentId: ids.agent, reviewClaimedByUserId: ids.user });
});

it("HOOK a merge in a workflow without a review-like state hands the confirmation-required task nowhere", async () => {
  await customWorkflow([{ from: "queued", to: "working" }, { from: "working", to: "shipped" }]);
  const legacy = await bothClaims("working");
  expect((await request()).status).toBe(200);
  expect(await reload(legacy.id)).toMatchObject({ status: "working", claimedByAgentId: ids.agent });
});

it.each(["merged", "issue_closed"] as const)("HOOK a task already in the custom terminal state is left alone (%s)", async kind => {
  await store.db.project.update({ where: { id: f.projectId }, data: { soloMode: true } });
  await customWorkflow();
  const legacy = await store.db.task.update({ where: { id: (await unprovisioned("shipped")).id }, data: { claimedByAgentId: null } });
  const before = await reload(legacy.id);
  expect((await request(payload(kind))).status).toBe(200);
  expect(await reload(legacy.id)).toEqual(before);
  // A finished task is skipped before any observation is recorded for it.
  expect(await store.db.groundingGithubObservation.count({ where: { taskId: legacy.id } })).toBe(0);
});

it("HOOK an unpromoted backlog task is never moved by a webhook event", async () => {
  await store.db.project.update({ where: { id: f.projectId }, data: { soloMode: true } });
  const draft = await store.db.task.update({ where: { id: (await unprovisioned("backlog")).id }, data: { claimedByAgentId: null } });
  const before = await reload(draft.id);
  expect((await request(payload("issue_closed"), "issue")).status).toBe(200);
  expect((await request(payload("merged"), "merge")).status).toBe(200);
  expect(await reload(draft.id)).toEqual(before);
});

it.each([["merged", "review", { ...UNPINNED, autoMergeSha: null }], ["issue_closed", "done", { ...PIN, autoMergeSha: "cafebabe" }]] as const)("HOOK %s on an abandoned task moves it to %s; only a reopening ends the record of the reviewed head", async (kind, status, record) => {
  const legacy = await store.db.task.update({ where: { id: (await unprovisioned("abandoned")).id }, data: { ...PIN, autoMergeSha: "cafebabe" } });
  expect((await request(payload(kind))).status).toBe(200);
  expect(await reload(legacy.id)).toMatchObject({ status, ...record });
});

it("HOOK changes requested moves a review task along the workflow's request-changes edge, not to a literal in_progress", async () => {
  await customWorkflow();
  const legacy = await bothClaims("checking");
  expect((await request(payload("changes_requested"))).status).toBe(200);
  // The write ends the review, not the task: the review claim goes, the work claim stays.
  expect(await reload(legacy.id)).toMatchObject({ status: "working", claimedByAgentId: ids.agent, claimedAt: legacy.claimedAt, reviewClaimedByUserId: null, reviewClaimedByAgentId: null, reviewClaimedAt: null, ...UNPINNED });
});

it("HOOK changes requested on the way back to the initial state releases the work claim and audits who held it", async () => {
  await customWorkflow([{ from: "queued", to: "working" }, { from: "working", to: "checking" }, { from: "checking", to: "shipped" }, { from: "checking", to: "queued" }]);
  const legacy = await bothClaims("checking");
  expect((await request(payload("changes_requested"))).status).toBe(200);
  expect(await reload(legacy.id)).toMatchObject({ status: "queued", ...NO_CLAIMS });
  const released = await store.db.auditLog.findMany({ where: { taskId: legacy.id, action: "task.released" } });
  expect(released.map(event => event.payload)).toEqual([{ actorType: "webhook", claimType: "work", via: "github_webhook", priorHolder: { type: "agent", id: ids.agent } }]);
});

it("HOOK changes requested on a built-in review task still returns it to in_progress", async () => {
  const legacy = await unprovisioned("review");
  expect((await request(payload("changes_requested"))).status).toBe(200);
  expect((await reload(legacy.id)).status).toBe("in_progress");
});

it("HOOK changes requested leaves the status alone when the review state has no non-terminal edge out", async () => {
  await customWorkflow([{ from: "queued", to: "working" }, { from: "working", to: "checking" }, { from: "checking", to: "shipped" }]);
  const legacy = await bothClaims("checking");
  const before = await reload(legacy.id);
  expect((await request(payload("changes_requested"))).status).toBe(200);
  expect(await reload(legacy.id)).toEqual(before);
  // The delivery is still recorded as an observation.
  expect(await store.db.groundingGithubObservation.findFirstOrThrow({ where: { taskId: legacy.id } })).toMatchObject({ state: "OBSERVED", event: "review_changes_requested" });
});

it("HOOK changes requested on a task that is not in a review state of its workflow changes nothing", async () => {
  await customWorkflow();
  const legacy = await bothClaims("working");
  const before = await reload(legacy.id);
  expect((await request(payload("changes_requested"))).status).toBe(200);
  expect(await reload(legacy.id)).toEqual(before);
});

it.each(["issue_closed", "merged"] as const)("HOOK a stored definition without a terminal state writes nothing on %s and keeps both claims", async kind => {
  // The workflow API refuses such a definition, so it is stored directly.
  // terminalTargetFrom falls back to the literal done there; done is not a
  // state of this workflow, so the webhook must not write it.
  await store.db.project.update({ where: { id: f.projectId }, data: { soloMode: true } });
  await customWorkflow();
  await store.db.workflow.updateMany({ where: { projectId: f.projectId }, data: { definition: { initialState: "queued", states: CUSTOM_STATES.filter(state => !state.terminal), transitions: [{ from: "queued", to: "working" }, { from: "working", to: "checking" }] } } });
  const legacy = await bothClaims("checking"); await signal(legacy.id);
  const before = await reload(legacy.id);
  expect((await request(payload(kind))).status).toBe(200);
  expect(await reload(legacy.id)).toEqual(before);
  expect((await store.db.signal.findFirstOrThrow({ where: { taskId: legacy.id } })).acknowledgedAt).toBeNull();
});

// Two work states, each with its own review state. The Grounding path hands a
// merged PR over to the review state the task's current state has an edge to,
// the same pick as the legacy webhook and a work-claim task_finish.
const TWO_REVIEW_STATES = [{ name: "queued", label: "Queued", terminal: false }, { name: "work_a", label: "A", terminal: false }, { name: "work_b", label: "B", terminal: false }, { name: "check_a", label: "Check A", terminal: false }, { name: "check_b", label: "Check B", terminal: false }, { name: "shipped", label: "Shipped", terminal: true }];
const TWO_REVIEW_EDGES: Edge[] = [{ from: "queued", to: "work_a" }, { from: "queued", to: "work_b" }, { from: "work_a", to: "check_a" }, { from: "work_b", to: "check_b" }, { from: "check_a", to: "shipped" }, { from: "check_b", to: "shipped" }];
it.each([["work_a", "check_a"], ["work_b", "check_b"], ["queued", "check_a"]])("HOOK a confirmation-required merge hands a task in %s to %s, the review state it has an edge to", async (from, to) => {
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Two review", isDefault: true, definition: { initialState: "queued", states: TWO_REVIEW_STATES, transitions: TWO_REVIEW_EDGES } } });
  const legacy = await bothClaims(from);
  expect((await request()).status).toBe(200);
  expect(await reload(legacy.id)).toMatchObject({ status: to, claimedByAgentId: ids.agent, reviewClaimedByUserId: ids.user });
});

// A merged PR of an AUTONOMOUS project whose task was merged outside agent-tasks: the
// task never left review (work claim still held) or in_progress. An EXACT binding ends it,
// a weaker one is only recorded as a pending observation.
it.each(["review", "in_progress"])("HOOK AUTONOMOUS project: an exactly bound %s task is moved to done, its claims cleared, with a [webhook] comment", async status => {
  await store.db.project.update({ where: { id: f.projectId }, data: { governanceMode: "AUTONOMOUS" } });
  const legacy = await bothClaims(status);
  expect((await request()).status).toBe(200);
  expect(await reload(legacy.id)).toMatchObject({ status: "done", ...NO_CLAIMS });
  const comments = await store.db.comment.findMany({ where: { taskId: legacy.id } });
  expect(comments).toHaveLength(1); expect(comments[0].content).toMatch(/^\[webhook\] pr_merged observed for .* PR #42\. Delivery /);
  expect(await store.db.groundingGithubObservation.findFirstOrThrow({ where: { taskId: legacy.id } })).toMatchObject({ state: "OBSERVED", matchKind: "EXACT", event: "pr_merged" });
  expect((await f.task()).status).toBe("in_progress");
});

it.each(["review", "in_progress"])("HOOK AUTONOMOUS project: a %s task without an exact PR binding stays put as a pending weak_binding observation", async status => {
  await store.db.project.update({ where: { id: f.projectId }, data: { governanceMode: "AUTONOMOUS" } });
  const legacy = await bothClaims(status);
  await store.db.task.update({ where: { id: legacy.id }, data: { prNumber: null, prUrl: null } });
  const before = await reload(legacy.id);
  expect((await request()).status).toBe(200);
  expect(await reload(legacy.id)).toEqual(before);
  expect(await store.db.groundingGithubObservation.findFirstOrThrow({ where: { taskId: legacy.id } })).toMatchObject({ state: "PENDING", reason: "weak_binding", matchKind: "WEAK" });
});

// A merged delivery for a PR of the given repo and number, in the shape of the other HOOK payloads, from a branch no task has.
function mergedFor(fullName: string, number: number) {
  const body = payload("merged") as { repository: { full_name: string }; pull_request: { number: number; html_url: string; head: { ref: string } } };
  body.repository.full_name = fullName; body.pull_request.number = number; body.pull_request.head.ref = "unrelated-branch"; body.pull_request.html_url = `https://github.com/${fullName}/pull/${number}`;
  return body;
}
const unmatchedRows = (where: Record<string, unknown> = {}) => store.db.auditLog.findMany({ where: { action: "task.reviewed", payload: { path: ["event"], equals: "pr_merged_unmatched" }, ...where } });

it("HOOK a merged PR of a repo bound to no project warns and writes a project-less audit row, once per delivery", async () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
  const unbound = `acme/unbound_${randomUUID().replaceAll("-", "")}`;
  const body = mergedFor(unbound, 77);
  const first = await request(body, "unbound"); expect(first.status).toBe(200); expect(await first.json()).toMatchObject({ observed: 0, changed: 0 });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]![0]).toMatchObject({ repo: unbound, prNumber: 77, reason: "no_project", event: "pr_merged_unmatched", deliveryId: `${prefix}:unbound` });
  const rows = await unmatchedRows({ payload: { path: ["repo"], equals: unbound } });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ projectId: null, taskId: null, actorId: null });
  expect(rows[0]!.payload).toMatchObject({ source: "github_webhook", actorType: "system_observation", event: "pr_merged_unmatched", repo: unbound, number: 77, reason: "no_project", deliveryId: `${prefix}:unbound` });
  expect((await request(body, "unbound")).status).toBe(200);
  expect(await unmatchedRows({ payload: { path: ["repo"], equals: unbound } })).toHaveLength(1);
  expect(warn).toHaveBeenCalledTimes(1);
});

it("HOOK a merged PR that no task of the bound project matches warns and writes an audit row on the project", async () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
  const before = await snapshot();
  expect((await request(mergedFor(repo, 999), "no-task")).status).toBe(200);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]![0]).toMatchObject({ repo, prNumber: 999, reason: "no_task", projectIds: [f.projectId] });
  const rows = await unmatchedRows({ projectId: f.projectId });
  expect(rows).toHaveLength(1);
  expect(rows[0]!.payload).toMatchObject({ event: "pr_merged_unmatched", repo, number: 999, reason: "no_task" });
  const after = await snapshot();
  expect(after.task).toEqual(before.task); expect(after.observations).toEqual(before.observations); expect(after.comments).toEqual(before.comments);
});

it("HOOK two projects bound to one repo, only one matches the merged PR: no unmatched diagnostics for either", async () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
  const other = await completionFixture(store);
  await store.db.project.update({ where: { id: other.projectId }, data: { githubRepo: repo } });
  // The second project's task must not match PR 42 by number, URL, branch or title.
  await store.db.task.update({ where: { id: other.taskId }, data: { prNumber: null, prUrl: null, branchName: null, title: "Unrelated task" } });
  expect((await request(payload("merged"), "two-projects")).status).toBe(200);
  expect(warn).not.toHaveBeenCalled();
  expect(await unmatchedRows({ projectId: { in: [f.projectId, other.projectId] } })).toHaveLength(0);
});

it("HOOK two projects bound to one repo, none matches the merged PR: one warn, one audit row per bound project", async () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
  const other = await completionFixture(store);
  await store.db.project.update({ where: { id: other.projectId }, data: { githubRepo: repo } });
  expect((await request(mergedFor(repo, 999), "two-projects-none")).status).toBe(200);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]![0]).toMatchObject({ reason: "no_task", projectIds: expect.arrayContaining([f.projectId, other.projectId]) });
  expect(await unmatchedRows({ projectId: f.projectId })).toHaveLength(1);
  expect(await unmatchedRows({ projectId: other.projectId })).toHaveLength(1);
});

it("HOOK a matched merge, an unmatched PR that is not a merge and an ignored event write no unmatched-merge diagnostics", async () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
  expect((await request(payload("merged"), "matched")).status).toBe(200);
  const reopened = payload("reopened") as { pull_request: { number: number; html_url: string } };
  reopened.pull_request.number = 999; (reopened.pull_request as unknown as { head: { ref: string } }).head.ref = "unrelated-branch"; reopened.pull_request.html_url = `https://github.com/${repo}/pull/999`;
  expect((await request(reopened, "reopened-unmatched")).status).toBe(200);
  const closed = mergedFor(repo, 998); (closed.pull_request as unknown as { merged: boolean }).merged = false;
  expect((await request(closed, "closed-unmatched")).status).toBe(200);
  expect(warn).not.toHaveBeenCalled();
  expect(await unmatchedRows({ projectId: f.projectId })).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// The raw delivery INSERT sets createdAt itself. Left to the column default
// `now()`, Postgres writes the instant as the session's local wall clock into
// the timestamp(3) column, so on a connection that is not UTC the row carries
// a value shifted by the zone offset while every Prisma read of it treats the
// column as UTC. Same failure class and the same guard as the merge
// reservation (tests/integration/merge-reservation.test.ts).
// ---------------------------------------------------------------------------
it.each(["America/Los_Angeles", "Pacific/Kiritimati"])("HOOK stores createdAt as the real instant on a connection whose session time zone is %s", async (zone) => {
  // One connection, so the SET holds for every statement of the delivery.
  const tz = store.connect(1);
  try {
    await tz.$executeRawUnsafe(`SET TIME ZONE '${zone}'`);
    const before = Date.now();
    expect((await request(payload(), "tz", app(tz))).status).toBe(200);
    const stored = await store.db.groundingGithubWebhookDelivery.findUniqueOrThrow({ where: { deliveryId: `${prefix}:tz` } });
    // Prisma reads timestamp(3) as UTC, so a value the session zone had written
    // is off by the whole offset (hours), never by seconds.
    expect(Math.abs(stored.createdAt.getTime() - before)).toBeLessThan(60_000);
  } finally {
    await tz.$disconnect();
  }
});

// Whom a delivery is trusted on: a head branch binds by name only from the
// delivery's own repository, and only a counted reviewer moves a task.
const branchOnly = async (status = "in_progress") => store.db.task.update({ where: { id: (await unprovisioned(status)).id }, data: { prNumber: null, prUrl: null, title: "Branch only" } });
const observationsOf = (taskId: string) => store.db.groundingGithubObservation.findMany({ where: { taskId } });
function withHeadRepo(body: unknown, headRepo: unknown) {
  (body as { pull_request: { head: { repo: unknown } } }).pull_request.head.repo = headRepo;
  return body;
}

it.each<[string, (own: string) => unknown, boolean]>([
  ["the repository itself", own => ({ full_name: own }), true],
  ["the repository itself in another letter case", own => ({ full_name: own.toUpperCase() }), true],
  ["a fork", () => ({ full_name: "someone/fork" }), false],
  ["a deleted repository (null)", () => null, false],
  ["not named", () => undefined, false],
  ["a repository without a full name", () => ({}), false],
  ["not a repository object", own => own, false],
])("HOOK opened, head is %s: its branch name binds a task and is backfilled only for the repository itself", async (_name, headRepo, own) => {
  const byBranch = await branchOnly();
  const byNumber = await store.db.task.create({ data: { projectId: f.projectId, title: "Bound by number", status: "in_progress", prNumber: 42, prUrl: `https://github.com/${repo}/pull/42` } });
  expect((await request(withHeadRepo(payload("opened"), headRepo(repo)))).status).toBe(200);
  expect(await reload(byBranch.id)).toMatchObject(own ? { prNumber: 42, prUrl: `https://github.com/${repo}/pull/42`, branchName: "branch" } : { prNumber: null, prUrl: null, branchName: "branch" });
  expect(await observationsOf(byBranch.id)).toHaveLength(own ? 1 : 0);
  expect((await reload(byNumber.id)).branchName).toBe(own ? "branch" : null);
});

it.each(["closed", "merged", "reopened", "changes_requested", "approved"] as const)("HOOK a %s delivery matches a task by branch name only from the repository itself", async kind => {
  const task = await store.db.task.update({ where: { id: (await branchOnly("review")).id }, data: { claimedAt: new Date(), reviewClaimedByUserId: ids.user, reviewClaimedAt: new Date() } });
  expect((await request(withHeadRepo(payload(kind), { full_name: "someone/fork" }), "fork")).status).toBe(200);
  expect(await observationsOf(task.id)).toHaveLength(0);
  expect((await request(payload(kind), "own")).status).toBe(200);
  expect(await observationsOf(task.id)).toHaveLength(1);
  // A match by branch name alone is observed and changes neither status nor claims.
  expect(await reload(task.id)).toEqual(task);
});

it.each([
  ["[GH #5] crash [PR #42]", false],
  ["Follow-up [GH #5] [PR #42]", true],
])("HOOK the [PR #N] title hint on a task titled %s binds it: %s", async (title, bound) => {
  const task = await store.db.task.create({ data: { projectId: f.projectId, title, status: "in_progress" } });
  expect((await request(payload("opened"))).status).toBe(200);
  expect((await reload(task.id)).prNumber).toBe(bound ? 42 : null);
  expect(await observationsOf(task.id)).toHaveLength(bound ? 1 : 0);
});

type Membership = "none" | "connected" | "not connected" | "connected in another team";
async function reviewerAccount(membership: Membership) {
  const githubId = Math.floor(Math.random() * 1e9) + 1;
  if (membership === "none") return githubId;
  const user = await store.db.user.create({ data: { login: `reviewer-${githubId}`, githubId: String(githubId), githubConnectedAt: membership === "not connected" ? null : new Date() } });
  const teamId = membership === "connected in another team" ? (await store.db.team.create({ data: { name: "Other", slug: randomUUID() } })).id : ids.team;
  await store.db.teamMember.create({ data: { teamId, userId: user.id } });
  return githubId;
}

it.each<[string, unknown, Membership, boolean, ((id: number) => unknown)?]>([
  ["OWNER", "OWNER", "none", true],
  ["MEMBER", "MEMBER", "none", true],
  ["COLLABORATOR", "COLLABORATOR", "none", true],
  ["CONTRIBUTOR", "CONTRIBUTOR", "none", false],
  ["NONE", "NONE", "none", false],
  ["an author without an association", undefined, "none", false],
  ["an association that is not a string", 1, "none", false],
  ["NONE with a connected team member's account", "NONE", "connected", true],
  ["NONE with a team member's account that is not connected", "NONE", "not connected", false],
  ["NONE with the account of another team's member", "NONE", "connected in another team", false],
  ["NONE with a user id that is not a number", "NONE", "connected", false, id => String(id)],
])("HOOK changes requested by %s", async (_name, association, membership, counted, userId = id => id) => {
  const task = await reload((await unprovisioned("review")).id);
  await store.db.task.update({ where: { id: task.id }, data: { claimedAt: new Date(), reviewClaimedByUserId: ids.user, reviewClaimedAt: new Date() } });
  const before = await reload(task.id);
  const body = payload("changes_requested") as unknown as { review: Record<string, unknown> };
  body.review.author_association = association;
  body.review.user = { login: "external-reviewer", id: userId(await reviewerAccount(membership)) };
  const response = await request(body);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ received: true, changed: counted ? 1 : 0 });
  const comments = await store.db.comment.findMany({ where: { taskId: task.id } });
  expect(comments).toHaveLength(1);
  expect(await observationsOf(task.id)).toMatchObject([{ state: "OBSERVED", event: "review_changes_requested", reason: counted ? "external_observation" : "reviewer_not_counted" }]);
  if (counted) {
    expect(await reload(task.id)).toMatchObject({ status: "in_progress", claimedByAgentId: ids.agent, claimedAt: before.claimedAt, reviewClaimedByUserId: null, reviewClaimedAt: null });
    expect(comments[0].content).not.toContain("not a counted reviewer");
    return;
  }
  expect(await reload(task.id)).toEqual(before);
  expect(comments[0].content).toContain("; not a counted reviewer, task not changed.");
  expect(await (await request(body)).json()).toMatchObject({ duplicate: true, changed: 0 });
});

// Both claims and an exact binding, unless a row takes the binding away.
const claimedTask = async (status: string) => store.db.task.update({ where: { id: (await unprovisioned(status)).id }, data: { claimedAt: new Date(), reviewClaimedByUserId: ids.user, reviewClaimedAt: new Date() } });

it.each([
  ["a weakly bound task in review", "review", { prNumber: null, prUrl: null }, "WEAK"],
  ["an exactly bound task in progress", "in_progress", {}, "EXACT"],
])("HOOK changes requested by a reviewer who is not counted is recorded as such on %s", async (_name, status, binding, matchKind) => {
  const task = await store.db.task.update({ where: { id: (await claimedTask(status)).id }, data: binding });
  const body = payload("changes_requested") as unknown as { review: { author_association: string } };
  body.review.author_association = "NONE";
  expect((await request(body)).status).toBe(200);
  expect(await observationsOf(task.id)).toMatchObject([{ state: "OBSERVED", reason: "reviewer_not_counted", matchKind }]);
  expect(await reload(task.id)).toEqual(task);
});

it("HOOK changes requested by a member of one team moves only that team's task on a repository two teams share", async () => {
  const own = await claimedTask("review");
  const team = await store.db.team.create({ data: { name: "Second", slug: randomUUID() } });
  const project = await store.db.project.create({ data: { teamId: team.id, name: "Second", slug: randomUUID(), githubRepo: repo } });
  const other = await store.db.task.update({ where: { id: (await claimedTask("review")).id }, data: { projectId: project.id } });
  const body = payload("changes_requested") as unknown as { review: { author_association: string; user: { login: string; id: number } } };
  body.review.author_association = "NONE";
  body.review.user = { login: "external-reviewer", id: await reviewerAccount("connected") };
  const response = await request(body);
  expect(await response.json()).toMatchObject({ received: true, changed: 1 });
  expect((await reload(own.id)).status).toBe("in_progress");
  expect(await observationsOf(own.id)).toMatchObject([{ reason: "external_observation" }]);
  expect(await reload(other.id)).toEqual(other);
  expect(await observationsOf(other.id)).toMatchObject([{ reason: "reviewer_not_counted" }]);
});
