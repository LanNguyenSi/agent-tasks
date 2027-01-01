import { createHash, randomUUID } from "node:crypto";
import { beforeAll, afterAll, beforeEach, afterEach, it, expect, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
const harness = vi.hoisted(() => ({ db: null as PrismaClient | null, wrapper: { start: vi.fn(), getLedgerSummary: vi.fn() }, bounce: vi.fn(), terminal: vi.fn(), clarification: vi.fn(), abandonDisposition: vi.fn(), clearDisposition: vi.fn() }));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: new Proxy({}, { get: (_target, property) => { const value = Reflect.get(harness.db!, property); return typeof value === "function" ? value.bind(harness.db) : value; } }) }));
vi.mock("../../src/config/index.js", () => ({ config: { NODE_ENV: "test", SESSION_SECRET: "test-secret-which-is-long-enough-1234", TRUSTED_PROXY_HOPS: 0 } }));
vi.mock("../../src/services/grounding-client.js", () => ({ getGroundingClient: () => harness.wrapper }));
vi.mock("../../src/services/confidence-telemetry.js", () => ({ recordBounceBack: harness.bounce, recordTerminalSnapshot: harness.terminal, recordClarification: harness.clarification, recordAbandonDisposition: harness.abandonDisposition, clearDisposition: harness.clearDisposition }));
import { createApp } from "../../src/app.js";
import { createGroundingRemoteTargetGuard } from "../../src/services/grounding-scope.js";
import { completionStore, completionFixture, completionActor as actor } from "../helpers/grounding-completion-fixtures.js";
import { ids, session } from "../helpers/grounding-fixtures.js";
import { GroundingAttemptsService, type GroundingChallenge } from "../../src/services/grounding-attempts.js";
import { GroundingGithubMergeService } from "../../src/services/grounding-github-merge.js";
import { barrier } from "../helpers/grounding-postgres.js";
import * as audit from "../../src/services/audit.js";
import * as checks from "../../src/services/github-checks.js";
import { defaultWorkflowDefinition } from "../../src/services/default-workflow.js";
import { createSessionToken } from "../../src/services/session.js";
import { reserveTaskForMerge } from "../../src/services/task-status-cas.js";
import { MERGE_RESERVATION_TTL_MS } from "../../src/services/task-merge-reservation.js";
import { logger } from "../../src/lib/logger.js";

let store: Awaited<ReturnType<typeof completionStore>>;
let f: Awaited<ReturnType<typeof completionFixture>>;
const token = "grounding-route-test-token";
beforeAll(async () => {
  store = await completionStore(); harness.db = store.db;
  await store.db.agentToken.update({ where: { id: ids.agent }, data: { tokenHash: createHash("sha256").update(token).digest("hex") } });
}, 60000);
afterAll(async () => { if (store) await store.close(); });
beforeEach(async () => {
  vi.stubEnv("REDIS_URL", "");
  // Even a deliberately bypassed guard must not reach an external service.
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("outbound fetch disabled in grounding route fixture")));
  await store.db.groundingGithubRepositoryFence.deleteMany();
  await store.db.groundingGithubFenceIntent.updateMany({ data: { state: "RELEASED" } });
  await store.db.groundingGithubMergeMember.deleteMany();
  await store.db.groundingGithubMergeGroup.deleteMany();
  await store.db.groundingBinding.updateMany({ data: { activeAttemptId: null } });
  await store.db.groundingCohort.updateMany({ data: { reservationId: null } });
  await store.db.groundingFinalization.deleteMany(); await store.db.groundingOperation.deleteMany();
  await store.db.groundingReceipt.deleteMany(); await store.db.groundingAttempt.deleteMany();
  await store.db.groundingBinding.deleteMany(); await store.db.groundingCohort.deleteMany();
  await store.db.confidenceTelemetry.deleteMany();
  await store.db.task.deleteMany(); await store.db.project.deleteMany();
  f = await completionFixture(store, "EXTERNAL_V1", deps => new GroundingGithubMergeService(deps)); f.ledger.getLedgerSummary.mockRejectedValue(new Error("legacy must not run"));
  harness.wrapper.start.mockReset().mockRejectedValue(new Error("wrapper must not run"));
  harness.wrapper.getLedgerSummary.mockReset().mockRejectedValue(new Error("legacy must not run"));
  harness.bounce.mockReset().mockResolvedValue(undefined); harness.terminal.mockReset().mockResolvedValue(undefined);
  harness.abandonDisposition.mockReset().mockResolvedValue(undefined); harness.clearDisposition.mockReset().mockResolvedValue(undefined);
  await store.db.agentToken.update({ where: { id: ids.agent }, data: { scopes: [...actor.scopes, "tasks:read"], revokedAt: null } });
  await store.db.user.update({ where: { id: ids.user }, data: { allowAgentPrCreate: true, allowAgentPrMerge: true } });
});
afterEach(async () => { await checks._clearCheckCache(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
function app(service = f.service) { const scope = { projectIds: new Set([f.projectId]), repos: new Set<string>() }; return createApp("http://localhost", f.attempts, { db: store.db, service, scope, remoteGuard: createGroundingRemoteTargetGuard({ db: store.db, scope }) }); }
function request(body: unknown = {}, endpoint = "finish", key: string | null = "operation", authorization: string | null = token) {
  return new Request(`http://localhost/api/tasks/${f.taskId}/${endpoint}`, { method: "POST", headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}), ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}) }, body: JSON.stringify(body) });
}
async function snapshot() { return { ...await f.snapshot(), signals: await store.db.signal.findMany({ where: { taskId: f.taskId }, orderBy: { id: "asc" } }), comments: await store.db.comment.findMany({ where: { taskId: f.taskId }, orderBy: { id: "asc" } }) }; }
const variants = ["work", "review", "self_approve", "mode_a", "mode_b_review", "mode_b_self", "task_merge", "midflight"] as const;
type Variant = typeof variants[number];
async function setup(variant: Variant, requires: string[] = []) {
  const direct = ["mode_a", "midflight"].includes(variant);
  const review = !direct && variant !== "work";
  if (direct) {
    await store.db.project.update({ where: { id: f.projectId }, data: { governanceMode: "AUTONOMOUS" } });
    await store.db.workflow.create({ data: { projectId: f.projectId, name: "Direct", isDefault: true, definition: { initialState: "open", states: [{ name: "open", label: "Open", terminal: false }, { name: "in_progress", label: "Work", terminal: false }, { name: "done", label: "Done", terminal: true }], transitions: [{ from: "open", to: "in_progress" }, { from: "in_progress", to: "done", requires }] } } });
  } else if (requires.length) {
    const definition = defaultWorkflowDefinition();
    for (const edge of definition.transitions) if (edge.to === "done") edge.requires = requires;
    await store.db.workflow.create({ data: { projectId: f.projectId, name: "Gated", isDefault: true, definition: definition as object } });
  }
  if (review) await store.db.task.update({ where: { id: f.taskId }, data: { status: "review", ...(["review", "mode_b_review"].includes(variant) ? { claimedByAgentId: null, claimedByUserId: ids.user, reviewClaimedByAgentId: ids.agent } : {}) } });
  if (variant === "midflight") await store.db.task.update({ where: { id: f.taskId }, data: { autoMergeSha: "b".repeat(40) } });
  const remote = ["mode_a", "mode_b_review", "mode_b_self", "task_merge", "midflight"].includes(variant);
  const intent = variant === "task_merge" ? "merge" : review ? "approve" : "finish";
  const body = variant === "task_merge" ? {} : { result: "Original result", ...(review ? { outcome: "approve" } : {}), ...(remote ? { autoMerge: true } : {}) };
  return { intent, remote, body, endpoint: variant === "task_merge" ? "merge" : "finish", target: variant === "work" ? "review" : "done" } as const;
}

for (const variant of variants) it.each(["missing", "wrong", "valid"])(`N-01/N-07/N-12 mounted ${variant} with %s receipt`, async evidence => {
  const v = await setup(variant);
  await store.db.task.update({ where: { id: f.taskId }, data: { metadata: { debugFlavor: false, groundingSessionId: "forged-session", pass: true, groundingPhase: "claim-evaluation" } } });
  if (evidence !== "missing") await f.evidence(v.intent);
  if (evidence === "wrong") f.head = "c".repeat(40);
  const before = await snapshot();
  const response = await app().fetch(request(v.body, v.endpoint));
  if (evidence !== "valid") {
    expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: evidence === "missing" ? "grounding_required" : "grounding_receipt_mismatch", groundingHint: { attempts: { issue: { body: { intent: v.intent } } } } });
    expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled(); expect(f.deliverSignal).not.toHaveBeenCalled();
  } else {
    expect(response.status).toBe(200); const body = await response.json();
    expect(body).toMatchObject({ task: { status: v.target, ...(v.target === "done" ? { claimedByAgentId: null, claimedByUserId: null, reviewClaimedByAgentId: null } : { claimedByAgentId: ids.agent }) } });
    const after = await snapshot(); expect(after.operations).toHaveLength(1); expect(after.finalizations).toHaveLength(1); expect(after.attempts[0].state).toBe("CONSUMED");
    expect(f.merge).toHaveBeenCalledTimes(v.remote ? 1 : 0);
    expect(await (await app().fetch(request(v.body, v.endpoint))).json()).toEqual(body);
    expect(await snapshot()).toEqual(after);
  }
  expect(harness.wrapper.start).not.toHaveBeenCalled(); expect(harness.wrapper.getLedgerSummary).not.toHaveBeenCalled(); expect(f.ledger.getLedgerSummary).not.toHaveBeenCalled();
});

it.each(["work", "review", "task_merge"] as const)("a completed grounding %s write adds one to the task's status version", async variant => {
  const v = await setup(variant); await f.evidence(v.intent);
  const before = (await store.db.task.findUniqueOrThrow({ where: { id: f.taskId } })).statusVersion;
  const response = await app().fetch(request(v.body, v.endpoint));
  expect(response.status).toBe(200);
  const after = await store.db.task.findUniqueOrThrow({ where: { id: f.taskId } });
  expect(after.status).toBe(v.target);
  expect(after.statusVersion).toBe(before + 1);
});

it("N-09 new attempt with failed producer cannot reuse the previous passing receipt", async () => {
  await f.evidence(); const old = await f.snapshot();
  await f.attempts.issue(f.taskId, actor, "finish");
  const before = await snapshot(); expect(before.attempts).toHaveLength(2); expect(before.receipts[0].id).toBe(old.receipts[0].id);
  const response = await app().fetch(request());
  expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: "grounding_required" });
  expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled();
});

it("N-11 normalized transport history precedes new status/claims; actor/body/endpoint changes conflict", async () => {
  await setup("self_approve"); await f.evidence("approve");
  const a = app(); const response = await a.fetch(request({ outcome: "approve", result: "Exact" })); expect(response.status).toBe(200); const body = await response.json();
  const committed = await snapshot(); f.now += 10000; f.issuer.trust = [];
  expect(await (await a.fetch(request({ mergeMethod: "squash", autoMerge: false, result: "Exact", outcome: "approve" }))).json()).toEqual(body);
  expect((await a.fetch(request({ outcome: "approve", result: "Other" }))).status).toBe(409);
  expect((await a.fetch(request({}, "merge"))).status).toBe(409);
  const otherToken = "other-grounding-test-token";
  await store.db.agentToken.create({ data: { id: randomUUID(), teamId: ids.team, createdById: ids.user, name: "Other", tokenHash: createHash("sha256").update(otherToken).digest("hex"), scopes: actor.scopes } });
  expect((await a.fetch(request({ outcome: "approve", result: "Exact" }, "finish", "operation", otherToken))).status).toBe(403);
  expect(await snapshot()).toEqual(committed); expect(harness.terminal).toHaveBeenCalledOnce();
});

it.each([true, false])("N-11 concurrent completion with sameKey=%s consumes once; calibration belongs only to committing invocation", async sameKey => {
  await setup("review"); await f.evidence("approve");
  const first = app(); const second = app(f.make(store.connect()));
  const responses = await Promise.all([first.fetch(request({ outcome: "approve" })), second.fetch(request({ outcome: "approve" }, "finish", sameKey ? "operation" : "second"))]);
  expect(responses.filter(r => r.status === 200)).toHaveLength(sameKey ? 2 : 1);
  expect(responses.filter(r => r.status !== 200).every(r => [403, 409].includes(r.status))).toBe(true);
  const after = await snapshot(); expect(after.operations).toHaveLength(1); expect(after.finalizations).toHaveLength(1); expect(after.signals.filter(s => s.type === "task_approved")).toHaveLength(1);
  expect(harness.terminal).toHaveBeenCalledOnce();
  const deliveries = f.deliverSignal.mock.calls.length;
  await first.fetch(request({ outcome: "approve" }));
  expect(f.deliverSignal).toHaveBeenCalledTimes(deliveries); expect(harness.terminal).toHaveBeenCalledOnce();
});

it("calibration observer failure preserves committed success and does not retry on history", async () => {
  await setup("self_approve"); await f.evidence("approve"); harness.terminal.mockRejectedValue(new Error("telemetry unavailable"));
  const a = app(); const first = await a.fetch(request({ outcome: "approve" })); expect(first.status).toBe(200);
  const body = await first.json(); const committed = await snapshot();
  expect(await (await a.fetch(request({ outcome: "approve" }))).json()).toEqual(body); expect(await snapshot()).toEqual(committed); expect(harness.terminal).toHaveBeenCalledOnce();
});

it.each(["timeout", "database"])("N-13 remote %s recovery retains original route/receipt after expiry and never redispatches", async failure => {
  const v = await setup("mode_b_review"); await f.evidence(v.intent);
  let hook: ReturnType<typeof vi.spyOn> | undefined;
  if (failure === "timeout") f.merge.mockImplementationOnce(async () => { f.proof = { ...f.proof, merged: true, mergeCommitSha: "b".repeat(40) }; throw new Error("lost response"); });
  else hook = vi.spyOn(audit, "logGroundingDecision").mockRejectedValueOnce(new Error("database unavailable"));
  const first = await app().fetch(request(v.body)); hook?.mockRestore();
  expect(first.status).toBe(failure === "timeout" ? 202 : 503);
  expect((await snapshot()).operations[0].state).toBe("DISPATCHED"); expect((await f.task()).status).toBe("review"); expect(f.deliverSignal).not.toHaveBeenCalled(); expect(harness.terminal).not.toHaveBeenCalled();
  f.now += 10000; f.issuer.trust = [];
  const restarted = app(f.make(store.connect())); const recovered = await restarted.fetch(request(v.body));
  expect(recovered.status).toBe(200); expect(await recovered.json()).toMatchObject({ kind: "review", outcome: "approve", autoMergeSha: "b".repeat(40) });
  const after = await snapshot(); await restarted.fetch(request(v.body));
  expect(await snapshot()).toEqual(after); expect(f.merge).toHaveBeenCalledOnce(); expect(harness.terminal).toHaveBeenCalledOnce();
});

it("N-13 wrong source-head recovery proof remains pending and cannot consume reserved receipt", async () => {
  const v = await setup("mode_a"); await f.evidence(v.intent); f.merge.mockRejectedValueOnce(new Error("uncertain"));
  expect((await app().fetch(request(v.body))).status).toBe(202);
  f.proof = { ...f.proof, merged: true, headSha: "c".repeat(40), mergeCommitSha: "b".repeat(40) };
  const before = await snapshot(); expect((await app(f.make(store.connect())).fetch(request(v.body))).status).toBe(202);
  expect(await snapshot()).toEqual(before); expect(f.merge).toHaveBeenCalledOnce();
});

it("N-12 fresh terminal merge with naked autoMergeSha has no durable authority", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "done", autoMergeSha: "b".repeat(40) } });
  const before = await snapshot(); const response = await app().fetch(request({}, "merge"));
  expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: "bad_state" }); expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled();
});

it.each(["abandon", "request_changes"])("N-16 mounted %s needs no pass, invalidates active generation, persists audit and retries", async action => {
  if (action === "request_changes") await setup("review");
  await f.attempts.issue(f.taskId, actor, action === "request_changes" ? "approve" : "finish");
  const a = app(); const endpoint = action === "abandon" ? "abandon" : "finish"; const body = action === "abandon" ? {} : { outcome: "request_changes", result: "Needs changes" };
  const response = await a.fetch(request(body, endpoint)); expect(response.status).toBe(200);
  const json = await response.json(); const after = await snapshot(); expect(after.binding).toMatchObject({ activeAttemptId: null, contextRevision: 2 }); expect(after.attempts[0].state).toBe("SUPERSEDED"); expect(after.audit.some(a => a.action === "task.grounding.disposed")).toBe(true);
  expect(await (await a.fetch(request(body, endpoint))).json()).toEqual(json); expect(await snapshot()).toEqual(after);
  expect(harness.bounce).toHaveBeenCalledTimes(action === "request_changes" ? 1 : 0);
});

const PIN = { reviewedPrNumber: 42, reviewedHeadSha: "a".repeat(40), reviewPinnedAt: new Date(0) };
const UNPINNED = { reviewedPrNumber: null, reviewedHeadSha: null, reviewPinnedAt: null };
const REOPENABLE = { initialState: "open", states: [{ name: "open", label: "Open", terminal: false }, { name: "done", label: "Done", terminal: true }], transitions: [{ from: "open", to: "done" }, { from: "done", to: "open" }] };
it.each([
  { write: "request_changes by the lock holder", variant: "review", endpoint: "finish", body: { outcome: "request_changes" }, pin: UNPINNED },
  { write: "abandon by the lock holder, which leaves the task in review", variant: "review", endpoint: "abandon", body: {}, pin: UNPINNED },
  { write: "request_changes by the work claimant without a lock", variant: "self_approve", endpoint: "finish", body: { outcome: "request_changes" }, pin: UNPINNED },
  { write: "approval by the lock holder", variant: "review", endpoint: "finish", body: { outcome: "approve" }, pin: PIN },
] as const)("a grounded $write ends the record of the reviewed head only without an approval", async ({ variant, endpoint, body, pin }) => {
  await setup(variant); await store.db.task.update({ where: { id: f.taskId }, data: PIN });
  if (pin === PIN) await f.evidence("approve");
  const response = await app().fetch(request(body, endpoint)); expect(response.status).toBe(200);
  expect(await f.task()).toMatchObject(pin);
});

it.each([
  { write: "abandon by a human lock holder", endpoint: "abandon", body: {}, holder: ids.user, lock: null, pin: UNPINNED },
  { write: "forced review-to-review move", endpoint: "transition", body: { status: "review", force: true, forceReason: "keep the review" }, holder: ids.user, lock: ids.user, pin: PIN },
])("grounded $write and the record of the reviewed head", async ({ endpoint, body, holder, lock, pin }) => {
  const definition = defaultWorkflowDefinition(); definition.transitions.push({ from: "review", to: "review" });
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Review self-loop", isDefault: true, definition: definition as object } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "review", reviewClaimedByUserId: holder, ...PIN } });
  const session = await createSessionToken(ids.user, 0, "test-secret-which-is-long-enough-1234");
  const response = await app().fetch(request(body, endpoint, "operation", session)); expect(response.status).toBe(200);
  expect(await f.task()).toMatchObject({ status: "review", reviewClaimedByUserId: lock, ...pin });
});

it("a grounded reopening of a finished task ends the record of the reviewed head", async () => {
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Reopenable", isDefault: true, definition: REOPENABLE } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "done", claimedByAgentId: null, autoMergeSha: "cafebabe", ...PIN } });
  const response = await app().fetch(request({ status: "open" }, "transition")); expect(response.status).toBe(200);
  expect(await f.task()).toMatchObject({ status: "open", autoMergeSha: null, ...UNPINNED });
});

const MOVED = "c".repeat(40);
/** Each way the record of the review can disagree with the pull request, for a fixture whose receipt was issued before it. */
const STALE = {
  reviewed_pr_changed: { pin: { ...PIN, reviewedPrNumber: 41 }, head: "a".repeat(40) },
  reviewed_head_changed: { pin: PIN, head: MOVED },
  reviewed_head_unknown: { pin: { ...PIN, reviewedHeadSha: null }, head: "a".repeat(40) },
} as const;
const staleReviews = Object.keys(STALE) as (keyof typeof STALE)[];
async function makeStale(stale: keyof typeof STALE, write = (data: Prisma.TaskUpdateInput): Promise<unknown> => store.db.task.update({ where: { id: f.taskId }, data })) {
  await write(STALE[stale].pin);
  f.head = STALE[stale].head; f.proof = { ...f.proof, headSha: f.head };
}
function githubMergeRequest() {
  return new Request("http://localhost/api/github/pull-requests/42/merge", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "operation", Authorization: `Bearer ${token}` }, body: JSON.stringify({ taskId: f.taskId, owner: "acme", repo: "repo" }) });
}

for (const entry of ["task_merge", "github_merge", "mode_b_review"] as const) it.each(staleReviews)(`a grounded ${entry} of a reviewed task is refused with %s before anything is reserved`, async stale => {
  const v = await setup(entry === "github_merge" ? "task_merge" : entry);
  await store.db.task.update({ where: { id: f.taskId }, data: PIN }); await f.evidence(v.intent);
  await makeStale(stale);
  const before = await snapshot();
  const response = await app().fetch(entry === "github_merge" ? githubMergeRequest() : request(v.body, v.endpoint));
  expect({ status: response.status, body: await response.json() }).toEqual({ status: 409, body: { error: stale, message: expect.stringContaining("POST /tasks/:id/review/claim") } });
  expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled();
});

for (const variant of ["mode_a", "mode_b_self"] as const) it.each(staleReviews)(`a grounded ${variant} finish merges without a review under a lock, so a record with %s does not bind it`, async stale => {
  const v = await setup(variant); await makeStale(stale); await f.evidence(v.intent);
  expect((await app().fetch(request(v.body, v.endpoint))).status).toBe(200);
  expect(f.merge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ headSha: STALE[stale].head }), "test-only");
});

it.each([
  { merged: true, status: 200 },
  // GitHub names no merge, or cannot be asked: the head stays refused.
  { merged: false, status: 409 },
  { merged: null, status: 409 },
])("a pull request merged on GitHub at a later head than the reviewed one: merged=$merged answers $status without a merge call", async ({ merged, status }) => {
  const v = await setup("task_merge"); await makeStale("reviewed_head_changed"); await f.evidence(v.intent);
  if (merged) f.proof = { ...f.proof, merged: true, mergeCommitSha: "b".repeat(40) };
  if (merged === null) f.read.mockRejectedValue(new Error("GitHub down"));
  const response = await app().fetch(request(v.body, v.endpoint));
  expect(response.status).toBe(status); expect(f.merge).not.toHaveBeenCalled();
  expect(await f.task()).toMatchObject(merged ? { status: "done", autoMergeSha: "b".repeat(40) } : { status: "review" });
});

/** Replaces the file's fixture by one of the named merge service, and takes the old one off the shared pull request. */
async function mergeFixture(kind: "single" | "grouped", mode: "EXTERNAL_V1" | "OFF") {
  await store.db.task.update({ where: { id: f.taskId }, data: { prNumber: 7, prUrl: "https://github.com/acme/repo/pull/7" } });
  f = await completionFixture(store, mode, kind === "grouped" ? deps => new GroundingGithubMergeService(deps) : undefined);
}
/** The repository fence of a grouped reservation keeps the record from changing, so a reservation that predates the check is arranged past its triggers. */
async function pastFence(data: Prisma.TaskUpdateInput) {
  await store.db.$transaction([store.db.$executeRaw`SET LOCAL session_replication_role = replica`, store.db.task.update({ where: { id: f.taskId }, data })]);
}
const mergeInput = { action: "merge" as const, route: { kind: "task_merge" as const, transport: { endpoint: "merge" as const, body: { mergeMethod: "squash" } } } };
for (const kind of ["single", "grouped"] as const) it.each(staleReviews)(`a ${kind} reservation made earlier is refused with %s at the dispatch and given up, so that the lock can be taken again`, async stale => {
  await mergeFixture(kind, "EXTERNAL_V1");
  await setup("task_merge"); await f.evidence("merge");
  await f.service.reserveMerge(f.taskId, actor, "operation", mergeInput);
  await makeStale(stale, pastFence);
  await expect(f.service.dispatchMerge(f.taskId, actor, "operation")).rejects.toMatchObject({ code: stale, status: 409 });
  const after = await snapshot();
  expect(after.cohort?.reservationId).toBeNull(); expect(after.operations).toMatchObject([{ state: "CANCELLED", result: { reason: stale } }]);
  expect(after.task?.status).toBe("review"); expect(f.merge).not.toHaveBeenCalled();
});

it("a refused dispatch still answers over the review when its reservation cannot be cancelled, and the repeated request cancels it", async () => {
  await setup("task_merge"); await f.evidence("merge");
  await f.service.reserveMerge(f.taskId, actor, "operation", mergeInput);
  await makeStale("reviewed_head_changed", pastFence);
  vi.spyOn(audit, "logGroundingDecision").mockRejectedValueOnce(new Error("database unavailable"));
  await expect(f.service.dispatchMerge(f.taskId, actor, "operation")).rejects.toMatchObject({ code: "reviewed_head_changed" });
  expect((await snapshot()).operations).toMatchObject([{ state: "RESERVED" }]);
  await expect(f.service.dispatchMerge(f.taskId, actor, "operation")).rejects.toMatchObject({ code: "reviewed_head_changed" });
  expect((await snapshot()).operations).toMatchObject([{ state: "CANCELLED" }]); expect(f.merge).not.toHaveBeenCalled();
});

/** The pull request merged on GitHub without agent-tasks, at the reserved head or at one pushed since. */
function mergeByHand(head = f.head) {
  f.head = head; f.proof = { ...f.proof, headSha: head, merged: true, mergeCommitSha: "d".repeat(40) };
}
const reserve = (key: string, by: Parameters<typeof f.service.reserveMerge>[1] = actor) => f.service.reserveMerge(f.taskId, by, key, mergeInput);
const dispatch = (key: string, by: Parameters<typeof f.service.dispatchMerge>[1] = actor) => f.service.dispatchMerge(f.taskId, by, key);
/** A merge reserved under the key "operation" whose call has not gone out. */
async function unsent(kind: "single" | "grouped") {
  await mergeFixture(kind, "EXTERNAL_V1");
  await setup("task_merge"); await f.evidence("merge"); await reserve("operation");
}
for (const kind of ["single", "grouped"] as const) it.each([
  { by: "operation", at: "a later head", head: MOVED, expired: false, answer: "grounding_receipt_mismatch" },
  { by: "operation", at: "the reserved head, the receipt expired", head: undefined, expired: true, answer: "grounding_receipt_stale" },
  { by: "after", at: "a later head", head: MOVED, expired: false, answer: "grounding_required" },
  { by: "after", at: "the reserved head", head: undefined, expired: false, answer: "grounding_required" },
])(`a ${kind} reservation never sent, merged by hand at $at, is given up by the next request with the key $by, and the task then records the merge`, async ({ by, head, expired, answer }) => {
  await unsent(kind);
  mergeByHand(head); if (expired) f.now += 100000;
  await expect(by === "operation" ? dispatch(by) : reserve(by)).rejects.toMatchObject({ code: answer });
  const given = await snapshot();
  expect(given.cohort?.reservationId).toBeNull(); expect(given.operations).toMatchObject([{ state: "CANCELLED", result: { reason: "merged_outside" } }]);
  await f.evidence("merge"); await reserve("after");
  expect(await dispatch("after")).toMatchObject({ status: "done" });
  expect(f.merge).not.toHaveBeenCalled();
});

for (const kind of ["single", "grouped"] as const) it.each([
  // `reads` counts the GitHub reads of the request with a new key: none for a sent merge or an actor who may not cancel.
  { kept: "the merge call went out", reads: 0, sameKey: { resolves: { pending: true } } },
  { kept: "the pull request is open", reads: 1, sameKey: { rejects: "grounding_receipt_mismatch" } },
  { kept: "GitHub cannot be read", reads: 1, sameKey: { rejects: "grounding_receipt_mismatch" } },
  { kept: "another actor asks", reads: 0, sameKey: { rejects: "forbidden" } },
  { kept: "the actor's token is revoked", reads: 0, sameKey: { rejects: "forbidden" } },
])(`a ${kind} reservation stays when $kept`, async ({ kept, reads, sameKey }) => {
  await unsent(kind);
  if (kept === "the merge call went out") { f.merge.mockRejectedValueOnce(new Error("uncertain")); expect(await dispatch("operation")).toMatchObject({ pending: true }); }
  mergeByHand(MOVED);
  if (kept === "the pull request is open") f.proof = { ...f.proof, merged: false, mergeCommitSha: null };
  if (kept === "GitHub cannot be read") f.read.mockRejectedValue(new Error("GitHub down"));
  const by = kept === "another actor asks" ? { type: "human" as const, userId: ids.user } : actor;
  if (kept === "the actor's token is revoked") await store.db.agentToken.update({ where: { id: ids.agent }, data: { revokedAt: new Date() } });
  const before = await snapshot(); f.read.mockClear();
  const warn = vi.spyOn(logger, "warn");
  await expect(reserve("after", by)).rejects.toBeInstanceOf(Error);
  expect(f.read).toHaveBeenCalledTimes(reads); expect(await snapshot()).toEqual(before);
  // Only a failure nobody expects is logged, by its code alone.
  expect(warn.mock.calls.filter(([fields]) => (fields as { component?: string }).component === "grounding-finalization")).toEqual(
    kept === "GitHub cannot be read" ? [[{ component: "grounding-finalization", taskId: f.taskId, code: "Error" }, expect.any(String)]] : []);
  if (sameKey.resolves) expect(await dispatch("operation", by)).toMatchObject(sameKey.resolves);
  else await expect(dispatch("operation", by)).rejects.toMatchObject({ code: sameKey.rejects });
  expect(await snapshot()).toEqual(before);
});

it.each(["single", "grouped"] as const)("a %s dispatch that overtakes the GitHub read of a cancel keeps its reservation", async kind => {
  await unsent(kind); mergeByHand();
  const gate = barrier(); const merged = f.proof;
  f.read.mockImplementationOnce(async () => { await gate.wait(); return merged; })
    .mockImplementationOnce(async () => merged)
    .mockRejectedValueOnce(new Error("GitHub down"));
  const next = expect(reserve("after")).rejects.toBeInstanceOf(Error);
  await gate.reached;
  try { expect(await f.make(store.connect()).dispatchMerge(f.taskId, actor, "operation")).toMatchObject({ pending: true }); }
  finally { gate.release(); }
  await next;
  const after = await snapshot();
  expect(after.cohort?.reservationId).not.toBeNull(); expect(after.operations).toMatchObject([{ state: "DISPATCHED" }]);
});

for (const kind of ["single", "grouped"] as const) it.each(["head", "pull request"])(`a ${kind} dispatch that fails on reading the %s keeps its reservation, and the same key then records the merge made by hand`, async failed => {
  await unsent(kind); mergeByHand();
  (failed === "head" ? f.headProvider : f.read).mockRejectedValueOnce(new Error("GitHub down"));
  await expect(dispatch("operation")).rejects.toMatchObject({ code: "grounding_verification_unavailable" });
  expect((await snapshot()).operations).toMatchObject([{ state: "RESERVED" }]);
  expect(await dispatch("operation")).toMatchObject({ status: "done" });
  expect(f.merge).not.toHaveBeenCalled();
});

// A CI run that cannot be read and one that failed answer alike, so only a merge at another head gives up.
for (const kind of ["single", "grouped"] as const) it.each([
  { at: "the reserved head", head: undefined, state: "RESERVED" },
  { at: "a later head", head: MOVED, state: "CANCELLED" },
])(`a ${kind} dispatch refused over CI with the pull request merged by hand at $at leaves the reservation $state`, async ({ head, state }) => {
  await mergeFixture(kind, "EXTERNAL_V1"); await setup("task_merge", ["ciGreen"]);
  const ci = vi.spyOn(checks, "fetchCheckRunStatus").mockResolvedValue({ state: "success", sha: f.head, total: 1, successful: 1, failing: 0, pending: 0 });
  await f.evidence("merge"); await reserve("operation"); mergeByHand(head);
  ci.mockRejectedValueOnce(new Error("GitHub down"));
  await expect(dispatch("operation")).rejects.toMatchObject({ code: "precondition_failed" });
  expect((await snapshot()).operations).toMatchObject([{ state }]);
  if (state === "RESERVED") expect(await dispatch("operation")).toMatchObject({ status: "done" });
});

for (const kind of ["single", "grouped"] as const) it.each(["reserve", "complete", "request_changes"])(`a ${kind} reservation is not given up by %s under its own key, which can still record the merge made by hand`, async again => {
  await unsent(kind); mergeByHand();
  if (again === "reserve") expect(await reserve("operation")).toMatchObject({ state: "RESERVED" });
  else await expect(again === "complete" ? f.service.complete(f.taskId, actor, "operation", { action: "approve" }) : f.service.dispose(f.taskId, actor, "operation", { action: "request_changes" })).rejects.toBeInstanceOf(Error);
  expect(await dispatch("operation")).toMatchObject({ status: "done" });
  expect(f.merge).not.toHaveBeenCalled();
});

it("the merge route answers 503 to a failed GitHub read and then records, under the same key, a merge made by hand", async () => {
  await setup("task_merge"); await f.evidence("merge"); await reserve("operation"); mergeByHand();
  f.read.mockRejectedValueOnce(new Error("GitHub down"));
  const a = app();
  expect((await a.fetch(request({}, "merge"))).status).toBe(503);
  expect((await a.fetch(request({}, "merge"))).status).toBe(200);
  expect(await f.task()).toMatchObject({ status: "done", autoMergeSha: "d".repeat(40) }); expect(f.merge).not.toHaveBeenCalled();
});

it("the merge route answers the refusal, then the cancelled operation, and a new key records a merge made by hand", async () => {
  await setup("task_merge"); await f.evidence("merge"); await reserve("operation"); mergeByHand(MOVED);
  const a = app();
  const refused = await a.fetch(request({}, "merge"));
  expect({ status: refused.status, body: await refused.json() }).toMatchObject({ status: 409, body: { error: "grounding_receipt_mismatch" } });
  const repeated = await a.fetch(request({}, "merge"));
  expect({ status: repeated.status, body: await repeated.json() }).toMatchObject({ status: 409, body: { state: "CANCELLED", reason: "merged_outside" } });
  await f.evidence("merge");
  expect((await a.fetch(request({}, "merge", "after"))).status).toBe(200);
  expect(await f.task()).toMatchObject({ status: "done", autoMergeSha: "d".repeat(40) }); expect(f.merge).not.toHaveBeenCalled();
});

it.each([
  { send: "a plain approval", endpoint: "finish", body: { outcome: "approve" }, status: 409, error: "grounding_required", state: "CANCELLED" },
  { send: "request_changes", endpoint: "finish", body: { outcome: "request_changes" }, status: 200, error: undefined, state: "CANCELLED" },
  { send: "abandon, which finishes nothing", endpoint: "abandon", body: {}, status: 409, error: "grounding_finalization_pending", state: "RESERVED" },
  { send: "a direct /review approve", endpoint: "review", body: { action: "approve" }, status: 409, error: "grounding_required", state: "CANCELLED" },
  { send: "a direct /transition to done", endpoint: "transition", body: { status: "done" }, status: 409, error: "grounding_required", state: "CANCELLED" },
  { send: "a direct /review request_changes", endpoint: "review", body: { action: "request_changes" }, status: 409, error: "grounding_finalization_pending", state: "RESERVED" },
  { send: "a direct /transition to in_progress", endpoint: "transition", body: { status: "in_progress" }, status: 409, error: "grounding_finalization_pending", state: "RESERVED" },
])("a reservation never sent on a pull request merged by hand, met by $send, is then $state", async ({ endpoint, body, status, error, state }) => {
  await setup("mode_b_review"); await f.evidence("approve");
  await f.service.reserveMerge(f.taskId, actor, "operation", { action: "approve" }); mergeByHand(MOVED);
  const response = await app().fetch(request(body, endpoint, "after"));
  expect(response.status).toBe(status); if (error) expect(await response.json()).toMatchObject({ error });
  expect((await snapshot()).operations.find(operation => operation.key === "operation")?.state).toBe(state);
  expect(f.merge).not.toHaveBeenCalled();
});

// With CI failing on both: only the foreign deliverable has its GitHub gates skipped.
it.each([
  { repository: "another than the project's", home: "acme/home", status: 200 },
  { repository: "the project's own", home: "acme/repo", status: 409 },
])("a local finish of an enrolled task whose deliverableRepo is $repository answers $status", async ({ home, status }) => {
  await setup("self_approve", ["ciGreen"]);
  await store.db.project.update({ where: { id: f.projectId }, data: { githubRepo: home } });
  await store.db.task.update({ where: { id: f.taskId }, data: { deliverableRepo: "acme/repo" } });
  vi.spyOn(checks, "fetchCheckRunStatus").mockResolvedValue({ state: "failing", sha: f.head, total: 1, successful: 0, failing: 1, pending: 0 });
  await f.evidence("approve");
  const response = await app().fetch(request({ outcome: "approve" }));
  expect(response.status).toBe(status);
  if (status === 409) expect(await response.json()).toMatchObject({ error: "precondition_failed" });
});

it.each(["reservation", "dispatch"] as const)("a moved head whose CI is red is refused over the review, not over the CI, at the %s", async phase => {
  await setup("task_merge", ["ciGreen"]); await store.db.task.update({ where: { id: f.taskId }, data: PIN });
  const ci = vi.spyOn(checks, "fetchCheckRunStatus").mockResolvedValue({ state: "success", sha: f.head, total: 1, successful: 1, failing: 0, pending: 0 });
  await f.evidence("merge");
  if (phase === "dispatch") await f.service.reserveMerge(f.taskId, actor, "operation", mergeInput);
  f.head = MOVED; ci.mockResolvedValue({ state: "failing", sha: MOVED, total: 1, successful: 0, failing: 1, pending: 0 });
  await expect(phase === "reservation" ? f.service.reserveMerge(f.taskId, actor, "operation", mergeInput) : f.service.dispatchMerge(f.taskId, actor, "operation")).rejects.toMatchObject({ code: "reviewed_head_changed" });
  const after = await snapshot();
  expect(after.operations.map(operation => operation.state)).toEqual(phase === "reservation" ? [] : ["CANCELLED"]);
  expect(after.cohort?.reservationId).toBeNull(); expect(f.merge).not.toHaveBeenCalled();
});

for (const kind of ["single", "grouped"] as const) it.each(["reservation", "dispatch"] as const)(`a ${kind} merge whose head moves between the reads of the %s is refused`, async phase => {
  await mergeFixture(kind, "OFF");
  await setup("task_merge"); await store.db.task.update({ where: { id: f.taskId }, data: PIN });
  const move = () => f.headProvider.mockResolvedValueOnce(f.head).mockResolvedValueOnce(MOVED);
  if (phase === "reservation") move();
  const reserved = f.service.reserveMerge(f.taskId, actor, "operation", mergeInput);
  if (phase === "reservation") await expect(reserved).rejects.toMatchObject({ code: "reviewed_head_changed" });
  else {
    await reserved; move();
    await expect(f.service.dispatchMerge(f.taskId, actor, "operation")).rejects.toMatchObject({ code: "reviewed_head_changed" });
  }
  expect((await snapshot()).operations).toHaveLength(phase === "reservation" ? 0 : 1); expect(f.merge).not.toHaveBeenCalled();
});

/** A review lock somebody can take, with GitHub answering for the pull request in acme/repo only. */
async function lockable() {
  await setup("review"); await store.db.task.update({ where: { id: f.taskId }, data: { reviewClaimedByAgentId: null } });
  const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ number: 42, html_url: "https://github.com/acme/repo/pull/42", base: { repo: { full_name: "acme/repo" } }, head: { sha: f.head } }));
  vi.stubGlobal("fetch", fetcher);
  const a = app();
  return { a, fetcher, lock: (verb: "claim" | "release") => a.fetch(request({}, `review/${verb}`, null)) };
}

it("the lock on a grounded task records the head of a deliverable in another repository, read there with the reviewer's connection; its merge stays refused as foreign", async () => {
  const { a, fetcher, lock } = await lockable();
  await store.db.project.update({ where: { id: f.projectId }, data: { githubRepo: "acme/home" } });
  await store.db.task.update({ where: { id: f.taskId }, data: { deliverableRepo: "acme/repo" } });
  expect((await lock("claim")).status).toBe(200);
  expect(await f.task()).toMatchObject({ reviewedPrNumber: 42, reviewedHeadSha: f.head });
  expect(fetcher.mock.calls.map(([url, init]) => [String(url), new Headers(init?.headers).get("Authorization")])).toEqual([["https://api.github.com/repos/acme/repo/pulls/42", "Bearer test-only"]]);
  // Also with a stale record the answer is the foreign repository.
  f.head = MOVED; await f.evidence("approve");
  const response = await a.fetch(request({ outcome: "approve", autoMerge: true }));
  expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 403, body: { message: expect.stringContaining("foreign to this project") } });
  expect(f.merge).not.toHaveBeenCalled();
});

it("a failed enrolment lookup does not read the head of a deliverable in another repository: the lock is taken without one", async () => {
  const { fetcher, lock } = await lockable();
  await store.db.project.update({ where: { id: f.projectId }, data: { githubRepo: "acme/home" } });
  await store.db.task.update({ where: { id: f.taskId }, data: { deliverableRepo: "acme/repo" } });
  const failed = vi.fn();
  harness.db = store.db.$extends({ query: { groundingCohort: { async findUnique({ args, query }) {
    // Only the lookup of the lock asks for the task id alone.
    if (args.select && Object.keys(args.select).join() === "taskId") { failed(); throw new Error("database unavailable"); }
    return query(args);
  } } } }) as unknown as PrismaClient;
  try { expect((await lock("claim")).status).toBe(200); } finally { harness.db = store.db; }
  expect(failed).toHaveBeenCalledOnce(); expect(fetcher).not.toHaveBeenCalled();
  expect(await f.task()).toMatchObject({ reviewClaimedByAgentId: ids.agent, reviewedPrNumber: 42, reviewedHeadSha: null, reviewPinnedAt: expect.any(Date) });
});

it("after a refusal over a moved head, releasing and retaking the lock lets the grounded merge through at the new head", async () => {
  const { a, lock } = await lockable();
  expect((await lock("claim")).status).toBe(200);
  f.head = MOVED; f.proof = { ...f.proof, headSha: MOVED }; await f.evidence("approve");
  const refused = await a.fetch(request({ outcome: "approve", autoMerge: true }, "finish", "first"));
  expect({ status: refused.status, body: await refused.json() }).toMatchObject({ status: 409, body: { error: "reviewed_head_changed" } });
  expect((await lock("release")).status).toBe(200); expect((await lock("claim")).status).toBe(200);
  await f.evidence("approve");
  expect((await a.fetch(request({ outcome: "approve", autoMerge: true }, "finish", "second"))).status).toBe(200);
  expect(f.merge).toHaveBeenCalledExactlyOnceWith({ repo: "acme/repo", prNumber: 42, headSha: MOVED, method: "squash" }, "test-only");
});

it("N-16 pending remote reservation blocks dispositions and competing completion without effects", async () => {
  const v = await setup("mode_b_review"); await f.evidence(v.intent); f.merge.mockRejectedValueOnce(new Error("uncertain"));
  expect((await app().fetch(request(v.body))).status).toBe(202); const before = await snapshot();
  for (const [endpoint, body] of [["abandon", {}], ["finish", { outcome: "request_changes" }], ["finish", { outcome: "approve" }]] as const) {
    const response = await app().fetch(request(body, endpoint, randomUUID())); expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: "grounding_finalization_pending" });
  }
  expect(await snapshot()).toEqual(before);
});

it.each(["work", "review"] as const)("a live merge reservation of a legacy merge path refuses the grounded %s completion write: 409 merge_in_progress and nothing is consumed", async variant => {
  const v = await setup(variant); await f.evidence(v.intent);
  const row = await store.db.task.findUniqueOrThrow({ where: { id: f.taskId } });
  expect((await reserveTaskForMerge(store.db, row, actor)).ok).toBe(true);
  const before = await snapshot();
  const response = await app().fetch(request(v.body, v.endpoint));
  expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: "merge_in_progress" });
  expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled();
  // The lease lapsing releases the task: the same request now completes.
  await store.db.task.update({ where: { id: f.taskId }, data: { mergeReservedAt: new Date(Date.now() - MERGE_RESERVATION_TTL_MS - 1000) } });
  expect((await app().fetch(request(v.body, v.endpoint))).status).toBe(200);
});

it.each(["missing-service", "orphan-binding", "missing-binding", "invalid-cohort", "database"])("provisioned admission %s fails closed without entering legacy routes", async denial => {
  await f.evidence();
  if (denial === "orphan-binding") await store.db.groundingCohort.delete({ where: { taskId: f.taskId } });
  if (denial === "missing-binding") {
    await store.db.groundingBinding.update({ where: { taskId: f.taskId }, data: { activeAttemptId: null } });
    await store.db.groundingReceipt.deleteMany({ where: { taskId: f.taskId } }); await store.db.groundingAttempt.deleteMany({ where: { taskId: f.taskId } });
    await store.db.groundingBinding.delete({ where: { taskId: f.taskId } });
  }
  if (denial === "invalid-cohort") await store.db.groundingCohort.update({ where: { taskId: f.taskId }, data: { protected: false } });
  const before = await snapshot();
  const hook = denial === "database" ? vi.spyOn(store.db, "$transaction").mockRejectedValueOnce(new Error("database unavailable")) : null;
  const a = denial === "missing-service" ? createApp("", f.attempts, { db: store.db }) : app();
  const response = await a.fetch(request()); hook?.mockRestore();
  expect(response.status).toBe(503); expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled(); expect(harness.wrapper.start).not.toHaveBeenCalled();
});

it("per-app trusted injection cannot leak completion capability into another app", async () => {
  await f.evidence(); const ready = app(); const unconfigured = createApp("", f.attempts, { db: store.db });
  expect((await unconfigured.fetch(request())).status).toBe(503);
  expect((await ready.fetch(request())).status).toBe(200);
  expect((await unconfigured.fetch(request())).status).toBe(503);
});

it("provisioned admission checks auth/write/scope and explicit operation key", async () => {
  const a = app(); const before = await snapshot();
  expect((await a.fetch(request({}, "finish", "operation", null))).status).toBe(401);
  expect((await a.fetch(request({}, "finish", null))).status).toBe(400);
  await store.db.agentToken.update({ where: { id: ids.agent }, data: { scopes: [] } });
  expect((await a.fetch(request())).status).toBe(403);
  const missing = request();
  expect((await a.fetch(new Request(missing.url.replace(f.taskId, randomUUID()), missing))).status).toBe(403);
  expect(await snapshot()).toEqual(before);
});

it("bound inline PR is accepted and a different PR returns bind-before-assessment guidance", async () => {
  await f.evidence(); const before = await snapshot();
  const denial = await app().fetch(request({ prUrl: "https://github.com/acme/repo/pull/99" })); expect(denial.status).toBe(409); expect(await denial.json()).toMatchObject({ message: expect.stringContaining("Bind the authoritative task PR") }); expect(await snapshot()).toEqual(before);
  expect((await app().fetch(request({ prUrl: "https://github.com/acme/repo/pull/42" }))).status).toBe(200);
});

it.each(["mode_a", "mode_b_review", "mode_b_self", "task_merge"] as const)("mounted %s retains CI-head denial before a merge", async variant => {
  const v = await setup(variant, ["ciGreen", "prMerged"]);
  vi.spyOn(checks, "fetchCheckRunStatus").mockResolvedValue({ state: "success", sha: "c".repeat(40), total: 1, successful: 1, failing: 0, pending: 0 });
  await f.evidence(v.intent); const before = await snapshot();
  const response = await app().fetch(request(v.body, v.endpoint)); expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: "precondition_failed" }); expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled();
});

it("mounted distinct-reviewer/self-merge governance still blocks claimant approval and merge", async () => {
  await setup("mode_b_self"); await f.evidence("approve");
  await store.db.project.update({ where: { id: f.projectId }, data: { governanceMode: "REQUIRES_DISTINCT_REVIEWER" } }); const before = await snapshot();
  expect((await app().fetch(request({ outcome: "approve", autoMerge: true }))).status).toBe(403);
  expect((await app().fetch(request({}, "merge", "merge"))).status).toBe(403);
  expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled();
});

it("remote same-key concurrent request never dispatches twice while provider is pending", async () => {
  const v = await setup("mode_a"); await f.evidence(v.intent); const gate = barrier();
  f.merge.mockImplementationOnce(async () => { await gate.wait(); f.proof = { ...f.proof, merged: true, mergeCommitSha: "b".repeat(40) }; });
  const first = app().fetch(request(v.body)); await gate.reached;
  const duplicate = await app(f.make(store.connect())).fetch(request(v.body)); expect(duplicate.status).toBe(202);
  gate.release(); expect((await first).status).toBe(200); expect(f.merge).toHaveBeenCalledOnce();
});

it("N-01 external pickup/start/completion works while wrapper and legacy ledger are unavailable", async () => {
  await store.db.project.update({ where: { id: f.projectId }, data: { enforcementMode: "OFF", requireGroundingForDebug: true } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null, metadata: { debugFlavor: true } } });
  const a = app();
  const pickup = await a.fetch(new Request("http://localhost/api/tasks/pickup", { method: "POST", headers: { Authorization: `Bearer ${token}` } }));
  expect(pickup.status).toBe(200); expect(await pickup.json()).toMatchObject({ groundingHint: { kind: "external_grounding_v1", taskId: f.taskId } });
  const start = await a.fetch(request({}, "start", null)); expect(start.status).toBe(200);
  const started = await start.json(); expect(started).toMatchObject({ groundingHint: { kind: "external_grounding_v1", completion: { requiredHeader: "Idempotency-Key" } } });
  expect(JSON.stringify(started)).not.toContain("mcp__grounding-mcp__grounding_start");
  expect((await f.task()).metadata).toEqual({ debugFlavor: true });
  await f.evidence(); expect((await a.fetch(request())).status).toBe(200);
  expect(harness.wrapper.start).not.toHaveBeenCalled(); expect(harness.wrapper.getLedgerSummary).not.toHaveBeenCalled(); expect(f.ledger.getLedgerSummary).not.toHaveBeenCalled();
});

it("N-01 external reviewer pickup/start and idempotent start carry the approve intent without a second session", async () => {
  await store.db.project.update({ where: { id: f.projectId }, data: { enforcementMode: "OFF", requireGroundingForDebug: true } });
  const creator = await store.db.agentToken.create({ data: { teamId: ids.team, createdById: ids.user, name: "Review author", tokenHash: randomUUID(), scopes: actor.scopes } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "review", claimedByAgentId: null, claimedByUserId: ids.user, createdByAgentId: creator.id, metadata: { debugFlavor: true } } });
  const a = app();
  const pickup = await a.fetch(new Request("http://localhost/api/tasks/pickup", { method: "POST", headers: { Authorization: `Bearer ${token}` } }));
  expect(pickup.status).toBe(200); expect(await pickup.json()).toMatchObject({ groundingHint: { kind: "external_grounding_v1", attempts: { issue: { body: { intent: "approve" } } } } });
  const start = await a.fetch(request({}, "start", null)); expect(start.status).toBe(200);
  expect(await start.json()).toMatchObject({ groundingHint: { kind: "external_grounding_v1", attempts: { issue: { body: { intent: "approve" } } } } });
  await f.evidence("approve"); const before = await snapshot();
  const retry = await a.fetch(request({}, "start", null)); expect(retry.status).toBe(200);
  const retried = await retry.json(); expect(retried).toMatchObject({ groundingHint: { kind: "external_grounding_v1", attempts: { issue: { body: { intent: "approve" } } } } });
  expect(JSON.stringify(retried)).not.toContain("mcp__grounding-mcp__grounding_start"); expect(await snapshot()).toEqual(before);
  expect((await a.fetch(request({ outcome: "approve" }))).status).toBe(200);
  expect((await f.task()).metadata).toEqual({ debugFlavor: true });
  expect(harness.wrapper.start).not.toHaveBeenCalled(); expect(harness.wrapper.getLedgerSummary).not.toHaveBeenCalled();
});

it("only UNPROVISIONED admission enters actual compatibility finish without a key or injected service", async () => {
  await store.db.groundingBinding.delete({ where: { taskId: f.taskId } }); await store.db.groundingCohort.delete({ where: { taskId: f.taskId } });
  await store.db.task.update({ where: { id: f.taskId }, data: { metadata: { debugFlavor: false } } });
  const response = await createApp("").fetch(request({}, "finish", null)); expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ kind: "work", targetStatus: "review" });
  // Wait for the compatibility route's existing best-effort writes before disposing the fixture.
  await vi.waitFor(async () => { expect(await store.db.comment.count({ where: { taskId: f.taskId } })).toBe(1); expect(await store.db.auditLog.count({ where: { taskId: f.taskId, action: "task.reviewed" } })).toBe(1); });
  expect((await snapshot()).operations).toHaveLength(0);
});

it.each(["OFF", "LEGACY_LOCAL"] as const)("explicit %s remains keyed service policy rather than unprovisioned compatibility", async mode => {
  f = await completionFixture(store, mode, deps => new GroundingGithubMergeService(deps));
  expect((await app().fetch(request({}, "finish", null))).status).toBe(400);
  const response = await app().fetch(request()); expect(response.status).toBe(200);
  const after = await snapshot(); expect(after.operations).toHaveLength(1); expect(after.receipts).toHaveLength(0);
  expect(f.ledger.getLedgerSummary).toHaveBeenCalledTimes(mode === "LEGACY_LOCAL" ? 1 : 0);
  expect(harness.wrapper.start).not.toHaveBeenCalled();
});

it("project write authorization precedes malformed/keyless request details and effects", async () => {
  const foreignTeam = await store.db.team.create({ data: { name: "Foreign", slug: randomUUID() } });
  await store.db.agentToken.update({ where: { id: ids.agent }, data: { teamId: foreignTeam.id } });
  const before = await snapshot();
  try { expect((await app().fetch(request({}, "finish", null))).status).toBe(403); }
  finally { await store.db.agentToken.update({ where: { id: ids.agent }, data: { teamId: ids.team } }); }
  expect(await snapshot()).toEqual(before);
});

const contextWriters = ["claim", "release", "review/claim", "review/release", "admin-release", "admin-reassign", "creator-abandon", "reopen"] as const;
type ContextWriter = typeof contextWriters[number];
/** The session admin's own request body for the admin claim writers; the agent holds the work claim. */
const adminBody = (writer: string) => writer === "admin-release" ? { releaseWorkClaim: true } : writer === "admin-reassign" ? { claim: "work", target: { type: "human", id: ids.user } } : {};
async function contextWriter(writer: ContextWriter) {
  // Preserve an active generation from the previous working context. These
  // fixture writes arrange each direct route's admission state, without using
  // the mutation helper whose wiring the request below must exercise.
  await f.attempts.issue(f.taskId, actor, "finish");
  if (["claim", "creator-abandon", "reopen"].includes(writer)) {
    await store.db.task.update({ where: { id: f.taskId }, data: { status: writer === "reopen" ? "abandoned" : "open", claimedByAgentId: null } });
  }
  if (writer.startsWith("review/")) {
    await store.db.task.update({ where: { id: f.taskId }, data: { status: "review", claimedByAgentId: null, claimedByUserId: ids.user, reviewClaimedByAgentId: writer === "review/release" ? ids.agent : null } });
  }
  const authorization = ["admin-release", "admin-reassign", "reopen"].includes(writer)
    ? await createSessionToken(ids.user, 0, "test-secret-which-is-long-enough-1234") : token;
  return () => writer === "reopen"
    ? new Request(`http://localhost/api/tasks/${f.taskId}`, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${authorization}` }, body: JSON.stringify({ status: "open" }) })
    : request(adminBody(writer), writer, null, authorization);
}

it.each(contextWriters)("N-16 actual %s writer supersedes generation without requiring a positive receipt", async writer => {
  const makeRequest = await contextWriter(writer); const before = await snapshot();
  const response = await app().fetch(makeRequest()); expect(response.status).toBe(200);
  const after = await snapshot();
  expect(after.binding).toMatchObject({ activeAttemptId: null, contextRevision: before.binding!.contextRevision + 1 });
  expect(after.attempts[0]).toMatchObject({ id: before.attempts[0].id, state: "SUPERSEDED" });
  expect(after.receipts).toHaveLength(0); expect(after.operations).toHaveLength(0); expect(after.finalizations).toHaveLength(0);
  const expected = {
    claim: { status: "in_progress", claimedByAgentId: ids.agent },
    release: { status: "open", claimedByAgentId: null },
    "review/claim": { status: "review", reviewClaimedByAgentId: ids.agent },
    "review/release": { status: "review", reviewClaimedByAgentId: null },
    "admin-release": { status: "in_progress", claimedByAgentId: null },
    "admin-reassign": { status: "in_progress", claimedByAgentId: null, claimedByUserId: ids.user },
    "creator-abandon": { status: "abandoned", claimedByAgentId: null },
    reopen: { status: "open", claimedByAgentId: null },
  }[writer];
  expect(after.task).toMatchObject(expected);
  const contextAudit = await store.db.auditLog.findMany({ where: { projectId: f.projectId, action: "project.grounding.context_mutated" } });
  expect(contextAudit).toHaveLength(1);
  const routeAudit = { claim: "task.claimed", release: "task.released", "review/claim": "task.reviewed", "review/release": "task.reviewed", "admin-release": "task.claim_released_by_admin", "admin-reassign": "task.claim_reassigned", "creator-abandon": "task.creator_abandoned", reopen: "task.unabandoned" }[writer];
  await vi.waitFor(async () => { expect(await store.db.auditLog.count({ where: { taskId: f.taskId, action: routeAudit } })).toBe(1); });
  expect(f.merge).not.toHaveBeenCalled(); expect(harness.wrapper.start).not.toHaveBeenCalled();
});

it.each(["release", "review/release", "admin-release", "admin-reassign"] as const)("N-16 actual %s writer cannot alter a reserved generation", async writer => {
  const v = await setup("mode_b_review"); await f.evidence(v.intent);
  await f.service.reserveMerge(f.taskId, actor, "reserved", { action: "approve", method: "squash" });
  const authorization = writer === "review/release" ? token : await createSessionToken(ids.user, 0, "test-secret-which-is-long-enough-1234");
  const before = await snapshot(); const response = await app().fetch(request(writer === "admin-release" ? { releaseWorkClaim: true, releaseReviewClaim: true } : { claim: "work", target: { type: "agent", id: ids.agent } }, writer, null, authorization));
  // The task sits in review, where the self-service release is refused before any write.
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject(writer === "release"
    ? { error: "bad_state", message: expect.stringContaining("while the task is in review") }
    : { error: "conflict", message: "Task state changed before the request completed" });
  expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled();
});

it.each(["review/claim", "admin-release"] as const)("N-16 actual %s no-op retains its active generation", async writer => {
  const makeRequest = await contextWriter(writer);
  await store.db.task.update({ where: { id: f.taskId }, data: writer === "review/claim" ? { reviewClaimedByAgentId: ids.agent } : { claimedByAgentId: null } });
  const before = await snapshot(); const response = await app().fetch(makeRequest()); expect(response.status).toBe(200);
  if (writer === "admin-release") expect(await response.json()).toMatchObject({ released: { workClaim: false, reviewClaim: false } });
  expect(await snapshot()).toEqual(before);
  expect(await store.db.auditLog.count({ where: { projectId: f.projectId, action: "project.grounding.context_mutated" } })).toBe(0);
});

it("N-16 actual admin-reassign refusal (no holder) retains its active generation and audits nothing", async () => {
  const makeRequest = await contextWriter("admin-reassign");
  await store.db.task.update({ where: { id: f.taskId }, data: { claimedByAgentId: null } });
  const before = await snapshot(); const response = await app().fetch(makeRequest());
  expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ message: expect.stringContaining("no work claim to reassign") });
  expect(await snapshot()).toEqual(before);
  expect(await store.db.auditLog.count({ where: { projectId: f.projectId, action: "project.grounding.context_mutated" } })).toBe(0);
  expect(await store.db.auditLog.count({ where: { taskId: f.taskId, action: "task.claim_reassigned" } })).toBe(0);
});

/** A second agent token on the fixture team, standing in as a reassignment target. */
async function secondAgent() {
  const id = randomUUID();
  await store.db.agentToken.create({ data: { id, teamId: ids.team, createdById: ids.user, name: "Second", tokenHash: id, scopes: actor.scopes } });
  return id;
}

it("N-16 actual admin-reassign refusal (target agent already holds another claim) retains its active generation and audits nothing", async () => {
  await contextWriter("admin-reassign");
  const busy = await secondAgent();
  await store.db.task.create({ data: { id: randomUUID(), projectId: f.projectId, title: "Busy elsewhere", description: "d", status: "in_progress", claimedByAgentId: busy, createdByUserId: ids.user } });
  const before = await snapshot();
  const response = await app().fetch(request({ claim: "work", target: { type: "agent", id: busy } }, "admin-reassign", null, await createSessionToken(ids.user, 0, "test-secret-which-is-long-enough-1234")));
  expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: "already_claimed", activeClaim: { role: "author" } });
  expect(await snapshot()).toEqual(before);
  expect(await store.db.auditLog.count({ where: { projectId: f.projectId, action: "project.grounding.context_mutated" } })).toBe(0);
  expect(await store.db.auditLog.count({ where: { taskId: f.taskId, action: "task.claim_reassigned" } })).toBe(0);
});

it("N-16 actual admin-reassign refusal (lost holder-pinned write) retains its active generation and audits nothing", async () => {
  await contextWriter("admin-reassign");
  const before = await snapshot();
  // The work claim changes hands right after the route first loads the task, so
  // the write pinned to the observed holder matches nothing.
  const original = store.db.task.findUnique.bind(store.db.task);
  let moved = false;
  const spy = vi.spyOn(store.db.task, "findUnique").mockImplementation(((...args: Parameters<typeof original>) => {
    const result = original(...args);
    if (moved) return result;
    moved = true;
    return (async () => { const row = await result; await store.db.task.update({ where: { id: f.taskId }, data: { claimedByAgentId: null, claimedByUserId: ids.user } }); return row; })();
  }) as never);
  let response: Response;
  try { response = await app().fetch(request({ claim: "work", target: { type: "human", id: ids.user } }, "admin-reassign", null, await createSessionToken(ids.user, 0, "test-secret-which-is-long-enough-1234"))); } finally { spy.mockRestore(); }
  expect(moved).toBe(true);
  expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: "conflict" });
  const after = await snapshot();
  expect(after).toEqual({ ...before, task: expect.objectContaining({ claimedByAgentId: null, claimedByUserId: ids.user, claimedAt: before.task!.claimedAt }) });
  expect(await store.db.auditLog.count({ where: { projectId: f.projectId, action: "project.grounding.context_mutated" } })).toBe(0);
  expect(await store.db.auditLog.count({ where: { taskId: f.taskId, action: "task.claim_reassigned" } })).toBe(0);
});

// finalDisposition on the grounded paths that reach abandoned or leave it. The
// real telemetry writers replace the mocks here so the row is observable; each
// writer records the task status it saw, which proves it ran after the status
// commit and not inside the grounding transaction.
async function realDispositionWriters() {
  const real = await vi.importActual<typeof import("../../src/services/confidence-telemetry.js")>("../../src/services/confidence-telemetry.js");
  const seen = { abandon: [] as (string | undefined)[], clear: [] as (string | undefined)[] };
  harness.abandonDisposition.mockImplementation(async (taskId: string, projectId: string) => { seen.abandon.push((await f.task()).status); await real.recordAbandonDisposition(taskId, projectId); });
  harness.clearDisposition.mockImplementation(async (taskId: string) => { seen.clear.push((await f.task()).status); await real.clearDisposition(taskId); });
  return seen;
}
const disposition = async () => (await store.db.confidenceTelemetry.findUnique({ where: { taskId: f.taskId } }))?.finalDisposition ?? null;
const seedTelemetry = (finalDisposition: string | null) => store.db.confidenceTelemetry.create({ data: { taskId: f.taskId, projectId: f.projectId, finalDisposition } });
const adminPatch = async (body: unknown) => new Request(`http://localhost/api/tasks/${f.taskId}`, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${await createSessionToken(ids.user, 0, "test-secret-which-is-long-enough-1234")}` }, body: JSON.stringify(body) });

it("grounded creator-abandon records the abandoned disposition after the status commit", async () => {
  const seen = await realDispositionWriters(); await seedTelemetry(null);
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  const response = await app().fetch(request({}, "creator-abandon", null)); expect(response.status).toBe(200);
  expect((await response.json()).task.status).toBe("abandoned");
  expect(harness.abandonDisposition).toHaveBeenCalledExactlyOnceWith(f.taskId, f.projectId); expect(seen.abandon).toEqual(["abandoned"]);
  expect(await disposition()).toBe("abandoned"); expect(harness.clearDisposition).not.toHaveBeenCalled();
});

it("grounded creator-abandon response is unchanged when the disposition writer fails", async () => {
  await realDispositionWriters(); await seedTelemetry(null);
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  const write = vi.spyOn(store.db.confidenceTelemetry, "updateMany").mockRejectedValue(new Error("telemetry unavailable"));
  const response = await app().fetch(request({}, "creator-abandon", null)); expect(response.status).toBe(200);
  expect((await response.json()).task.status).toBe("abandoned"); expect(write).toHaveBeenCalled();
  expect((await f.task()).status).toBe("abandoned"); write.mockRestore(); expect(await disposition()).toBeNull();
});

it("grounded admin restore from abandoned clears the disposition after the status commit", async () => {
  const seen = await realDispositionWriters(); await seedTelemetry("abandoned");
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "abandoned", claimedByAgentId: null } });
  const response = await app().fetch(await adminPatch({ status: "open" })); expect(response.status).toBe(200);
  expect((await response.json()).task.status).toBe("open");
  expect(harness.clearDisposition).toHaveBeenCalledExactlyOnceWith(f.taskId); expect(seen.clear).toEqual(["open"]);
  expect(await disposition()).toBeNull(); expect(harness.abandonDisposition).not.toHaveBeenCalled();
});

it("grounded admin restore response is unchanged when the disposition writer fails", async () => {
  await realDispositionWriters(); await seedTelemetry("abandoned");
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "abandoned", claimedByAgentId: null } });
  const write = vi.spyOn(store.db.confidenceTelemetry, "updateMany").mockRejectedValue(new Error("telemetry unavailable"));
  const response = await app().fetch(await adminPatch({ status: "open" })); expect(response.status).toBe(200);
  expect((await response.json()).task.status).toBe("open"); expect(write).toHaveBeenCalled();
  expect((await f.task()).status).toBe("open"); write.mockRestore(); expect(await disposition()).toBe("abandoned");
});

// The direct middleware chooses the REST hand-off from a read taken before the
// task lock. A task that turns abandoned after that read is reopened by the
// grounding service itself, which must clear the disposition after its commit.
async function staleAdminRestore(staleStatus: string) {
  const original = store.db.task.findUnique.bind(store.db.task) as (args: unknown) => Promise<Record<string, unknown> | null>;
  const stale = vi.spyOn(store.db.task, "findUnique").mockImplementationOnce((async (args: unknown) => ({ ...(await original(args)), status: staleStatus })) as never);
  const patch = await adminPatch({ status: "open" }); patch.headers.set("Idempotency-Key", "stale-restore-1");
  const response = await app().fetch(patch); stale.mockRestore(); return response;
}

it.each(["in_progress", "backlog"] as const)("grounded restore decided on a stale %s read clears the disposition after the status commit", async staleStatus => {
  const seen = await realDispositionWriters(); await seedTelemetry("abandoned");
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "abandoned", claimedByAgentId: null, ...PIN } });
  const response = await staleAdminRestore(staleStatus); expect(response.status).toBe(200);
  expect((await response.json()).task.status).toBe("open");
  expect(harness.clearDisposition).toHaveBeenCalledExactlyOnceWith(f.taskId); expect(seen.clear).toEqual(["open"]);
  expect(await disposition()).toBeNull(); expect(harness.abandonDisposition).not.toHaveBeenCalled();
  expect(await f.task()).toMatchObject(UNPINNED);
});

it("grounded restore decided on a stale read keeps its response when the disposition writer fails", async () => {
  await realDispositionWriters(); await seedTelemetry("abandoned");
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "abandoned", claimedByAgentId: null } });
  const write = vi.spyOn(store.db.confidenceTelemetry, "updateMany").mockRejectedValue(new Error("telemetry unavailable"));
  const response = await staleAdminRestore("in_progress"); expect(response.status).toBe(200);
  expect((await response.json()).task.status).toBe("open"); expect(write).toHaveBeenCalled();
  expect((await f.task()).status).toBe("open"); write.mockRestore(); expect(await disposition()).toBe("abandoned");
});

it.each(["abandoned", "open"] as const)("grounded backlog move to %s through the service never clears a disposition", async to => {
  await realDispositionWriters(); await seedTelemetry("abandoned");
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "backlog", claimedByAgentId: null } });
  const patch = await adminPatch({ status: to }); patch.headers.set("Idempotency-Key", "backlog-move-1");
  expect((await app().fetch(patch)).status).toBe(200); expect((await f.task()).status).toBe(to);
  expect(harness.clearDisposition).not.toHaveBeenCalled(); expect(await disposition()).toBe("abandoned");
});

// A backlog discard goes through the grounding service, not the REST handler.
// It stays unhooked like the REST discard: a backlog task has no scored claim.
it("grounded backlog discard reaches abandoned without touching the disposition", async () => {
  await realDispositionWriters(); await seedTelemetry(null);
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "backlog", claimedByAgentId: null } });
  expect((await app().fetch(await adminPatch({ status: "abandoned" }))).status).toBe(200);
  expect((await f.task()).status).toBe("abandoned");
  expect(harness.abandonDisposition).not.toHaveBeenCalled(); expect(harness.clearDisposition).not.toHaveBeenCalled(); expect(await disposition()).toBeNull();
});

// The grounding service has creator_abandon and reopen branches, but no route
// builds those actions. The direct routes must refuse every other way into or
// out of abandoned, so no unhooked path exists.
// Out of a work state the claim is asked first: an unclaimed task answers 403 there.
it.each([["open", "abandoned", 409], ["in_progress", "abandoned", 403], ["abandoned", "in_progress", 409]] as const)("grounded direct transition %s to %s is refused (%i) and writes no disposition", async (from, to, status) => {
  await realDispositionWriters(); await seedTelemetry(from === "abandoned" ? "abandoned" : null);
  await store.db.task.update({ where: { id: f.taskId }, data: { status: from, claimedByAgentId: null } });
  const response = await app().fetch(request({ status: to }, "transition", "operation")); expect(response.status).toBe(status);
  expect((await f.task()).status).toBe(from);
  expect(harness.abandonDisposition).not.toHaveBeenCalled(); expect(harness.clearDisposition).not.toHaveBeenCalled(); expect(await disposition()).toBe(from === "abandoned" ? "abandoned" : null);
});

const mergeActor = { ...actor, scopes: ["github:pr_merge"] };
async function standalone(mode: "AUTONOMOUS" | "AWAITS_CONFIRMATION" | "REQUIRES_DISTINCT_REVIEWER" = "AUTONOMOUS") {
  await store.db.agentToken.update({ where: { id: ids.agent }, data: { scopes: mergeActor.scopes } });
  await store.db.project.update({ where: { id: f.projectId }, data: { governanceMode: mode } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "review", claimedByAgentId: null, claimedByUserId: ids.user } });
}
async function routeEvidence(a: ReturnType<typeof app>) {
  const issued = await a.fetch(request({ intent: "merge" }, "grounding-attempts", null)); expect(issued.status).toBe(201);
  const challenge = await issued.json() as GroundingChallenge;
  const receipt = f.issuer.receipt(challenge);
  const ingested = await a.fetch(request({ session, receipt }, `grounding-attempts/${challenge.attemptId}/receipt`, null)); expect(ingested.status).toBe(200);
  return { challenge, receipt };
}
const standaloneInput = () => ({ action: "merge" as const, route: { kind: "task_merge" as const, transport: { endpoint: "merge" as const, body: { mergeMethod: "squash" } } } });

for (const mode of ["AUTONOMOUS", "AWAITS_CONFIRMATION"] as const) it.each(["missing", "wrong", "valid"])(`R1-H1 ${mode} github-only nonclaimant with %s receipt`, async evidence => {
  await standalone(mode); const a = app();
  if (evidence !== "missing") await routeEvidence(a);
  if (evidence === "wrong") f.head = "c".repeat(40);
  const before = await snapshot(); const response = await a.fetch(request({}, "merge"));
  if (evidence !== "valid") {
    expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: evidence === "missing" ? "grounding_required" : "grounding_receipt_mismatch" });
    expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled();
  } else {
    expect(response.status).toBe(200); const result = await response.json();
    expect(result).toMatchObject({ merged: true, task: { status: "done", claimedByUserId: null, claimedByAgentId: null } });
    const after = await snapshot(); expect(after.receipts).toHaveLength(1); expect(after.attempts[0].state).toBe("CONSUMED");
    expect(after.signals.filter(s => s.type === "self_merge_notice")).toHaveLength(mode === "AWAITS_CONFIRMATION" ? 1 : 0);
    expect(await (await a.fetch(request({}, "merge"))).json()).toEqual(result); expect(await snapshot()).toEqual(after); expect(f.merge).toHaveBeenCalledOnce();
  }
});

it("R1-H1 distinct-reviewer governance permits a third-party merger with an existing distinct lock", async () => {
  await standalone("REQUIRES_DISTINCT_REVIEWER");
  const reviewer = await store.db.agentToken.create({ data: { teamId: ids.team, createdById: ids.user, name: "Distinct reviewer", tokenHash: randomUUID(), scopes: ["tasks:transition"] } });
  await store.db.task.update({ where: { id: f.taskId }, data: { reviewClaimedByAgentId: reviewer.id } });
  const a = app(); await routeEvidence(a); expect((await a.fetch(request({}, "merge"))).status).toBe(200); expect(f.merge).toHaveBeenCalledOnce();
});

const standaloneRefusals: Record<string, { status: 403 | 409; body: unknown }> = {
  scope: { status: 403, body: { error: "forbidden", message: "Token missing scope: github:pr_merge" } },
  project: { status: 403, body: { error: "forbidden", message: "No write access to this project" } },
  "review-lock": { status: 403, body: { error: "forbidden", message: "This project requires a distinct reviewer, and nobody holds the review lock on this task. Take it with POST /tasks/:id/review/claim from an account or agent that did not work on the task, then send the request again." } },
  "self-merge": { status: 403, body: { error: "forbidden", message: "Self-merge is blocked: a distinct reviewer must merge" } },
  consent: { status: 403, body: { error: "forbidden", message: "The acting user (for an agent token, its creator) is not a team member with a connected GitHub account who allows agent PR merges (allowAgentPrMerge)" } },
  open: { status: 409, body: { error: "bad_state" } },
  in_progress: { status: 409, body: { error: "bad_state" } },
  done: { status: 409, body: { error: "bad_state" } },
};
it.each(Object.keys(standaloneRefusals))("R1-H1 standalone retains %s denial before effects", async denial => {
  await standalone(denial === "review-lock" || denial === "self-merge" ? "REQUIRES_DISTINCT_REVIEWER" : "AUTONOMOUS");
  if (denial === "scope") await store.db.agentToken.update({ where: { id: ids.agent }, data: { scopes: [] } });
  if (denial === "project") {
    const team = await store.db.team.create({ data: { name: "Other", slug: randomUUID() } });
    await store.db.project.update({ where: { id: f.projectId }, data: { teamId: team.id } });
  }
  if (denial === "self-merge") await store.db.task.update({ where: { id: f.taskId }, data: { claimedByUserId: null, claimedByAgentId: ids.agent } });
  if (denial === "consent") await store.db.user.update({ where: { id: ids.user }, data: { allowAgentPrMerge: false } });
  if (["open", "in_progress", "done"].includes(denial)) await store.db.task.update({ where: { id: f.taskId }, data: { status: denial } });
  const a = app(); const before = await snapshot();
  const refusal = standaloneRefusals[denial]!;
  // The merge-only token never passes the claim path, so the attempt route answers what the merge route answers
  // (same status and body) for every denial it can see, with these exceptions: the scope-less token is not
  // merge-capable (the tasks:transition scope), a caller without project access gets the one bare 403, and the
  // self-merge caller holds the work claim (so the scope it lacks is what refuses).
  const attemptRefusals: Record<string, { status: 403 | 409; body: unknown }> = {
    ...standaloneRefusals,
    scope: { status: 403, body: { error: "forbidden", message: "Token missing scope: tasks:transition" } },
    project: { status: 403, body: { error: "forbidden" } },
    "self-merge": { status: 403, body: { error: "forbidden", message: "Token missing scope: tasks:transition" } },
  };
  const attempt = await a.fetch(request({ intent: "merge" }, "grounding-attempts", null));
  expect({ status: attempt.status, body: await attempt.json() }).toEqual(attemptRefusals[denial]);
  const response = await a.fetch(request({}, "merge"));
  expect({ status: response.status, body: await response.json() }).toEqual({ status: refusal.status, body: refusal.body });
  expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled();
});

it("R1-H1 standalone merge 403 names the transition role the terminal edge requires", async () => {
  await standalone();
  const definition = defaultWorkflowDefinition();
  for (const edge of definition.transitions) if (edge.to === "done") (edge as { requiredRole?: string }).requiredRole = "HUMAN_MEMBER";
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Role gated", isDefault: true, definition: definition as object } });
  const a = app(); const before = await snapshot();
  const response = await a.fetch(request({}, "merge"));
  expect({ status: response.status, body: await response.json() }).toEqual({ status: 403, body: { error: "forbidden", message: "The transition to done requires the HUMAN_MEMBER project role" } });
  expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled();
});

it("R1-H1 standalone merge 403 names the foreign-deliverable precondition", async () => {
  await standalone();
  await store.db.task.update({ where: { id: f.taskId }, data: { deliverableRepo: "acme/other", prUrl: "https://github.com/acme/other/pull/9", prNumber: 9 } });
  const a = app(); const before = await snapshot();
  const response = await a.fetch(request({}, "merge"));
  expect({ status: response.status, body: await response.json() }).toEqual({ status: 403, body: { error: "forbidden", message: "The task's PR lives in a repository foreign to this project, so this project's delegation cannot merge it" } });
  expect(await snapshot()).toEqual(before); expect(f.merge).not.toHaveBeenCalled();
});

it("R1-H1 route merge policy cannot authorize finish/approve or relax generic C03 methods", async () => {
  await standalone(); const a = app();
  for (const intent of ["finish", "approve"] as const) {
    expect((await a.fetch(request({ intent }, "grounding-attempts", null))).status).toBe(403);
    await expect(f.attempts.issue(f.taskId, mergeActor, intent)).rejects.toMatchObject({ code: "forbidden" });
    await expect(f.service.complete(f.taskId, mergeActor, intent, { action: intent })).rejects.toMatchObject({ code: "forbidden" });
  }
  await expect(f.attempts.issue(f.taskId, mergeActor, "merge")).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.service.reserveMerge(f.taskId, mergeActor, "generic")).rejects.toMatchObject({ code: "forbidden" });
  await store.db.agentToken.update({ where: { id: ids.agent }, data: { scopes: [...mergeActor.scopes, "tasks:transition"] } });
  expect((await a.fetch(request({ intent: "approve" }, "grounding-attempts", null))).status).toBe(403);
  expect((await a.fetch(request({ outcome: "approve" }))).status).toBe(403);
  expect((await snapshot()).attempts).toHaveLength(0);
});

it("R1-H1 receipt and historical merge reject actor substitution", async () => {
  await standalone(); const a = app(); const { challenge, receipt } = await routeEvidence(a);
  const otherToken = randomUUID();
  await store.db.agentToken.create({ data: { teamId: ids.team, createdById: ids.user, name: "Other merger", tokenHash: createHash("sha256").update(otherToken).digest("hex"), scopes: mergeActor.scopes } });
  const before = await snapshot();
  expect((await a.fetch(request({ session, receipt }, `grounding-attempts/${challenge.attemptId}/receipt`, null, otherToken))).status).toBe(403);
  expect((await a.fetch(request({}, "merge", "operation", otherToken))).status).toBe(403); expect(await snapshot()).toEqual(before);
  expect((await a.fetch(request({}, "merge"))).status).toBe(200);
  expect((await a.fetch(request({}, "merge", "operation", otherToken))).status).toBe(403); expect(f.merge).toHaveBeenCalledOnce();
});

it("R1-H1 scope and consent revocation deny direct dispatch/recovery; restored authority recovers once", async () => {
  await standalone(); const a = app(); await routeEvidence(a);
  await f.service.reserveMerge(f.taskId, mergeActor, "operation", standaloneInput());
  const revoked = { ...mergeActor, scopes: [] }; let before = await snapshot();
  await expect(f.service.dispatchMerge(f.taskId, revoked, "operation")).rejects.toMatchObject({ code: "forbidden" }); expect(await snapshot()).toEqual(before);
  f.merge.mockRejectedValueOnce(new Error("uncertain")); expect((await a.fetch(request({}, "merge"))).status).toBe(202);
  before = await snapshot();
  await expect(f.service.recoverMerge(f.taskId, revoked, "operation")).rejects.toMatchObject({ code: "forbidden" }); expect(await snapshot()).toEqual(before);
  await store.db.user.update({ where: { id: ids.user }, data: { allowAgentPrMerge: false } });
  await expect(f.service.recoverMerge(f.taskId, mergeActor, "operation")).rejects.toMatchObject({ code: "forbidden" }); expect(await snapshot()).toEqual(before);
  await store.db.user.update({ where: { id: ids.user }, data: { allowAgentPrMerge: true } });
  f.proof = { ...f.proof, merged: true, mergeCommitSha: "b".repeat(40) };
  const recovered = await a.fetch(request({}, "merge")); expect(recovered.status).toBe(200); const result = await recovered.json(); before = await snapshot();
  expect(await (await a.fetch(request({}, "merge"))).json()).toEqual(result); expect(await snapshot()).toEqual(before); expect(f.merge).toHaveBeenCalledOnce();
  await expect(f.service.recoverMerge(f.taskId, revoked, "operation")).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.service.lookupRouteOperation(f.taskId, revoked, "operation", standaloneInput().route.transport)).rejects.toMatchObject({ code: "forbidden" });
});

it("R1-H1 actual route default head and CI readers use merge-only delegation consent", async () => {
  await standalone(); await store.db.user.update({ where: { id: ids.user }, data: { allowAgentPrCreate: false, allowAgentPrMerge: true } });
  const definition = defaultWorkflowDefinition(); for (const edge of definition.transitions) if (edge.to === "done") edge.requires = ["ciGreen"];
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Merge CI", isDefault: true, definition: definition as object } });
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(init?.headers).toMatchObject({ Authorization: "Bearer test-only" });
    if (String(url) === "https://api.github.com/repos/acme/repo/pulls/42") return Response.json({ number: 42, html_url: "https://github.com/acme/repo/pull/42", base: { repo: { full_name: "acme/repo" } }, head: { sha: f.head }, state: "open", merged: false });
    if (String(url) === `https://api.github.com/repos/acme/repo/commits/${f.head}/check-runs?per_page=100`) return Response.json({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] });
    throw new Error(`unexpected controlled fetch: ${String(url)}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const deps = { db: store.db, config: { audience: "consumer.test", trust: () => f.issuer.trust }, now: () => f.now };
  const attempts = new GroundingAttemptsService(deps);
  const service = new GroundingGithubMergeService({ ...deps, mergeProvider: { merge: f.merge, read: f.read }, deliverSignals: f.deliverSignal });
  const scope = { projectIds: new Set([f.projectId]), repos: new Set<string>() };
  const a = createApp("", attempts, { db: store.db, service, scope, remoteGuard: createGroundingRemoteTargetGuard({ db: store.db, scope }) }); await routeEvidence(a);
  expect((await a.fetch(request({}, "merge"))).status).toBe(200); expect(f.merge).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls.some(([url]) => String(url).includes("/check-runs"))).toBe(true);
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/pulls/42")).length).toBeGreaterThan(1);
});
