import { createHash, randomUUID } from "node:crypto";
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi, onTestFinished } from "vitest";
import type { PrismaClient } from "@prisma/client";
const harness = vi.hoisted(() => ({ db: null as PrismaClient | null, wrapper: { start: vi.fn(), getLedgerSummary: vi.fn() } }));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: new Proxy({}, { get: (_target, property) => { const value = Reflect.get(harness.db!, property); return typeof value === "function" ? value.bind(harness.db) : value; } }) }));
vi.mock("../../src/config/index.js", () => ({ config: { NODE_ENV: "test", SESSION_SECRET: "test-secret-which-is-long-enough-1234", TRUSTED_PROXY_HOPS: 0 } }));
vi.mock("../../src/services/grounding-client.js", () => ({ getGroundingClient: () => harness.wrapper }));
// Records the (projectId, workflowId) of every initial-state resolution, then runs the real one.
const initialStatusCalls = vi.hoisted(() => [] as Array<[string, string | undefined]>);
vi.mock("../../src/services/task-status-input.js", async importOriginal => {
  const original = await importOriginal<typeof import("../../src/services/task-status-input.js")>();
  return { ...original, createInitialStatus: (db: Parameters<typeof original.createInitialStatus>[0], projectId: string, workflowId: string | undefined) => { initialStatusCalls.push([projectId, workflowId]); return original.createInitialStatus(db, projectId, workflowId); } };
});
import { createApp } from "../../src/app.js";
import { createGroundingRemoteTargetGuard } from "../../src/services/grounding-scope.js";
import { completionStore, completionFixture, completionActor as actor } from "../helpers/grounding-completion-fixtures.js";
import { ids, session } from "../helpers/grounding-fixtures.js";
import type { GroundingChallenge } from "../../src/services/grounding-attempts.js";
import { createSessionToken } from "../../src/services/session.js";
import type { GroundingCreationPolicy } from "../../src/routes/grounding-creation.js";
import * as audit from "../../src/services/audit.js";

let store: Awaited<ReturnType<typeof completionStore>>;
let f: Awaited<ReturnType<typeof completionFixture>>;
let human: string;
const token = "grounding-direct-test-token";
// Another token of the team, for a claim that is not the caller's.
const REVIEWER_TOKEN = "00000000-0000-4000-8000-0000000000c3";
beforeAll(async () => {
  store = await completionStore(); harness.db = store.db;
  await store.db.agentToken.update({ where: { id: ids.agent }, data: { tokenHash: createHash("sha256").update(token).digest("hex") } });
  await store.db.agentToken.create({ data: { id: REVIEWER_TOKEN, teamId: ids.team, createdById: ids.user, name: "Other", tokenHash: REVIEWER_TOKEN, scopes: [] } });
  human = await createSessionToken(ids.user, 0, "test-secret-which-is-long-enough-1234");
}, 60000);
afterAll(async () => { if (store) await store.close(); });
beforeEach(async () => {
  vi.stubEnv("REDIS_URL", ""); vi.stubEnv("MCP_LEGACY_TOOLS_ENABLED", "false");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("outbound fetch disabled even during mutants")));
  await store.db.groundingBinding.updateMany({ data: { activeAttemptId: null } });
  await store.db.groundingCohort.updateMany({ data: { reservationId: null } });
  await store.db.groundingFinalization.deleteMany(); await store.db.groundingOperation.deleteMany();
  await store.db.groundingReceipt.deleteMany(); await store.db.groundingAttempt.deleteMany();
  await store.db.groundingBinding.deleteMany(); await store.db.groundingCohort.deleteMany();
  await store.db.task.deleteMany(); await store.db.project.deleteMany();
  await store.db.agentToken.update({ where: { id: ids.agent }, data: { scopes: [...actor.scopes, "tasks:read", "tasks:create"], revokedAt: null, expiresAt: null, teamId: ids.team } });
  await store.db.teamMember.upsert({ where: { teamId_userId: { teamId: ids.team, userId: ids.user } }, create: { teamId: ids.team, userId: ids.user, role: "ADMIN" }, update: { role: "ADMIN" } });
  f = await completionFixture(store);
  f.ledger.getLedgerSummary.mockRejectedValue(new Error("legacy must not run"));
  harness.wrapper.start.mockReset().mockRejectedValue(new Error("wrapper must not run"));
  harness.wrapper.getLedgerSummary.mockReset().mockRejectedValue(new Error("ledger must not run"));
});
afterEach(() => { harness.db = store.db; vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
function app(creationPolicy?: GroundingCreationPolicy, db: PrismaClient = store.db) { const scope = { projectIds: new Set([f.projectId]), repos: new Set<string>() }; return createApp("", f.attempts, { db, service: f.service, creationPolicy, scope, remoteGuard: createGroundingRemoteTargetGuard({ db: store.db, scope }) }); }
function request(body: unknown, endpoint = "transition", auth = token, key: string | null = "operation") {
  return new Request(`http://localhost/api/tasks/${f.taskId}${endpoint === "patch" || endpoint === "delete" ? "" : `/${endpoint}`}`, { method: endpoint === "patch" ? "PATCH" : endpoint === "delete" ? "DELETE" : "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth}`, ...(key ? { "Idempotency-Key": key } : {}) }, ...(endpoint === "delete" ? {} : { body: JSON.stringify(body) }) });
}
async function snapshot() { return { ...await f.snapshot(), comments: await store.db.comment.findMany({ where: { taskId: f.taskId }, orderBy: { id: "asc" } }), signals: await store.db.signal.findMany({ where: { taskId: f.taskId }, orderBy: { id: "asc" } }) }; }
type Endpoint = "patch" | "transition" | "review";
/** An agent's review decision needs the review lock; the fixture's agent holds the work claim already. */
async function enterReviewWithLock() { await store.db.task.update({ where: { id: f.taskId }, data: { status: "review", reviewClaimedByAgentId: ids.agent, reviewClaimedAt: new Date() } }); }
async function evidence(endpoint: Endpoint, target = "review", auth = endpoint === "patch" ? human : token) {
  const a = app(); const issued = await a.fetch(request({ version: 1, endpoint, target }, "grounding-attempts/direct", auth, null));
  expect(issued.status, JSON.stringify(await issued.clone().json())).toBe(201);
  const challenge = await issued.json() as GroundingChallenge;
  const receipt = f.issuer.receipt(challenge);
  const uploaded = await a.fetch(request({ session, receipt }, `grounding-attempts/${challenge.attemptId}/receipt`, auth, null));
  expect(uploaded.status, JSON.stringify(await uploaded.clone().json())).toBe(200);
  return { challenge, receipt };
}
for (const endpoint of ["transition", "patch", "review"] as const) it.each(["missing", "wrong", "valid"])(`N-07/N-12 mounted ${endpoint} with %s receipt`, async kind => {
  const target = endpoint === "review" ? "done" : "review";
  if (endpoint === "review") await enterReviewWithLock();
  await store.db.task.update({ where: { id: f.taskId }, data: { metadata: { debugFlavor: false, sessionId: "forged", currentPhase: "pass", pass: true, receipt: "forged" } } });
  if (kind !== "missing") await evidence(endpoint, target);
  if (kind === "wrong") f.head = "c".repeat(40);
  const before = await snapshot(); const a = app();
  const call = () => request(endpoint === "review" ? { action: "approve", comment: "Reviewed" } : { status: target }, endpoint, endpoint === "patch" ? human : token);
  const response = await a.fetch(call());
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(kind === "valid" ? 200 : 409);
  if (kind !== "valid") expect(await snapshot()).toEqual(before);
  else {
    const body = await response.json(); expect(body).toMatchObject({ task: { status: target } });
    const after = await snapshot(); expect(after.attempts[0].state).toBe("CONSUMED"); expect(after.operations).toHaveLength(1);
    expect(await (await a.fetch(call())).json()).toEqual(body); expect(await snapshot()).toEqual(after);
    if (endpoint === "review") expect(after.comments).toHaveLength(1);
  }
  expect(harness.wrapper.start).not.toHaveBeenCalled(); expect(harness.wrapper.getLedgerSummary).not.toHaveBeenCalled(); expect(f.ledger.getLedgerSummary).not.toHaveBeenCalled(); expect(f.merge).not.toHaveBeenCalled();
});
it.each(["patch", "transition"] as const)("claimless human %s retains direct write authority while v2 denies", async endpoint => {
  await store.db.task.update({ where: { id: f.taskId }, data: { claimedByAgentId: null } });
  expect((await app().fetch(request({ intent: "finish" }, "grounding-attempts", human, null))).status).toBeGreaterThanOrEqual(400);
  await evidence(endpoint, "review", human);
  expect((await app().fetch(request({ status: "review" }, endpoint, human))).status).toBe(200);
});
it("claimless scoped agent transition is refused at the attempt and at the move, nothing written", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { claimedByAgentId: null } });
  const before = await snapshot();
  const attempt = request({ version: 1, endpoint: "transition", target: "review" }, "grounding-attempts/direct", token, null);
  // Without a key too: the claim is asked before the key a completion needs.
  for (const call of [attempt, request({ status: "review" }), request({ status: "review" }, "transition", token, null)]) {
    const response = await app().fetch(call);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden", message: expect.stringContaining("Call task_start") });
  }
  expect(await snapshot()).toEqual(before);
});
// A work start invalidates the same Grounding state whichever writer serves it:
// the direct disposition (still the path of a human /transition) and the task
// router's own start (the path of an agent).
it.each<[string, () => Request]>([
  ["a human /transition", () => request({ status: "in_progress" }, "transition", human)],
  ["an agent /transition", () => request({ status: "in_progress" })],
  ["an agent /start", () => request({}, "start", token, null)],
])("a work start by %s supersedes the attempt and keeps the receipt", async (_name, start) => {
  await evidence("transition");
  // Back to the initial state without a route, so the attempt is still active.
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  const before = await snapshot();
  expect(before.attempts.map(a => a.state)).toEqual(["ACTIVE"]);
  const response = await app().fetch(start());
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  const after = await snapshot();
  expect(after.attempts.map(a => a.state)).toEqual(["SUPERSEDED"]);
  expect(after.receipts).toEqual(before.receipts);
  expect(after.finalizations).toEqual([]);
  expect(after.cohort).toEqual(before.cohort);
  expect(after.binding).toEqual({ ...before.binding, activeAttemptId: null, contextDigest: null, contextRevision: before.binding!.contextRevision + 1 });
});
// An agent on an enrolled task, from the unclaimed initial state to review.
it.each(["the task verbs", "the direct routes"] as const)("an agent takes an enrolled task from open to review through %s", async lane => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null, branchName: null, prUrl: null, prNumber: null } });
  const a = app();
  const send = async (call: Request, status = 200) => {
    const response = await a.fetch(call);
    expect(response.status, JSON.stringify(await response.clone().json())).toBe(status);
    return response.json();
  };
  await send(lane === "the task verbs" ? request({}, "start", token, null) : request({ status: "in_progress" }, "transition", token, "start"));
  await send(request({ branchName: "branch" }, "patch", token, null));
  await send(request({ branchName: "branch", prUrl: `${PULL}/42`, prNumber: 42 }, "submit-pr", token, null));
  const direct = lane === "the direct routes";
  const challenge = await send(request(direct ? { version: 1, endpoint: "transition", target: "review" } : { intent: "finish" }, direct ? "grounding-attempts/direct" : "grounding-attempts", token, null), 201) as GroundingChallenge;
  await send(request({ session, receipt: f.issuer.receipt(challenge) }, `grounding-attempts/${challenge.attemptId}/receipt`, token, null));
  await send(direct ? request({ status: "review" }, "transition", token, "done") : request({}, "finish"));
  expect(await f.task()).toMatchObject({ status: "review", claimedByAgentId: ids.agent, prUrl: `${PULL}/42` });
});
it("a work start on /transition is answered again from the same Idempotency-Key", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  const a = app();
  const first = await a.fetch(request({ status: "in_progress" }));
  expect(first.status, JSON.stringify(await first.clone().json())).toBe(200);
  const body = await first.json();
  expect(body).toMatchObject({ task: { status: "in_progress", claimedByAgentId: ids.agent, inReviewState: false } });
  const after = await snapshot();
  expect(after.operations).toMatchObject([{ key: "operation", state: "COMPLETED" }]);
  const retry = await a.fetch(request({ status: "in_progress" }));
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(body);
  const other = await a.fetch(request({ status: "review" }));
  expect([other.status, await other.json()]).toEqual([409, { error: "grounding_operation_conflict" }]);
  expect(await snapshot()).toEqual(after);
});
it("parallel work starts with one Idempotency-Key all get the one stored answer", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  const a = app();
  const responses = await Promise.all([1, 2, 3].map(() => a.fetch(request({ status: "in_progress" }))));
  expect(responses.map(r => r.status)).toEqual([200, 200, 200]);
  const [first, ...others] = await Promise.all(responses.map(r => r.json()));
  for (const other of others) expect(other).toEqual(first);
  expect((await snapshot()).operations).toHaveLength(1);
  // The claim's audit events are written after the answer.
  await vi.waitFor(async () => {
    const actions = (await snapshot()).audit.map(entry => entry.action).filter(action => action === "task.claimed" || action === "task.transitioned");
    expect(actions.sort()).toEqual(["task.claimed", "task.transitioned"]);
  });
});
// The lookup ahead of the hand-off misses the key and the route still reads the
// task as open, as for a request that ran alongside the one that stored it.
it("a work start that lost to the same request is answered from its stored answer", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  const first = await app().fetch(request({ status: "in_progress" }));
  expect(first.status).toBe(200);
  const before = await snapshot();
  const lookup = vi.spyOn(f.service, "lookupRouteOperation").mockResolvedValueOnce(null);
  const response = await staleRead({ status: "open" }).fetch(request({ status: "in_progress" }));
  expect(lookup).toHaveBeenCalled();
  expect([response.status, await response.json()]).toEqual([200, await first.json()]);
  expect(await snapshot()).toEqual(before);
});
it("a stored answer sent in place of a write conflict carries no Retry-After", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  const first = await app().fetch(request({ status: "in_progress" }));
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  await failTaskUpdates();
  const conflict = await app().fetch(request({ status: "in_progress" }, "transition", token, "another"));
  expect([conflict.status, conflict.headers.get("Retry-After")]).toEqual([409, "1"]);
  vi.spyOn(f.service, "lookupRouteOperation").mockResolvedValueOnce(null);
  const response = await app().fetch(request({ status: "in_progress" }));
  expect([response.status, response.headers.get("Retry-After"), await response.json()]).toEqual([200, null, await first.json()]);
});
// The refusal is the start's own, not the second lookup's conflict, and keeps its wait.
it.each<[string, () => Promise<void>, string | null, Record<string, unknown>]>([
  ["by its own check", async () => {}, null, { error: "conflict", message: "Task state changed before the request completed" }],
  ["by a write conflict", failTaskUpdates, "1", expect.objectContaining({ error: "claim_write_conflict" })],
])("a work start refused %s, under a key another request used since its lookup, stays refused and claims nothing", async (_name, arrange, retryAfter, refusal) => {
  // The claimant's return is stored under the key.
  expect((await app().fetch(request({ status: "open" }))).status).toBe(200);
  await arrange();
  const before = await snapshot();
  vi.spyOn(f.service, "lookupRouteOperation").mockResolvedValueOnce(null);
  const response = await app().fetch(request({ status: "in_progress" }));
  expect([response.status, response.headers.get("Retry-After"), await response.json()]).toEqual([409, retryAfter, refusal]);
  // The start's gate events are written ahead of the claim write, as on /start; the claim itself is rolled back.
  const after = await snapshot();
  expect([after.task, after.binding, after.operations]).toEqual([before.task, before.binding, before.operations]);
});
it("a work start under a live merge reservation stores no answer", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null, mergeReservedByAgentId: REVIEWER_TOKEN, mergeReservedAt: new Date() } });
  for (const attempt of ["first", "retry"]) {
    const response = await app().fetch(request({ status: "in_progress" }));
    expect([response.status, (await response.json() as { error: string }).error], attempt).toEqual([409, "merge_in_progress"]);
  }
  const after = await snapshot();
  expect(after.operations).toEqual([]);
  expect(after.task).toMatchObject({ status: "open", claimedByAgentId: null });
});
it("a replayed work start names the gates the start skipped", async () => {
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Gated start", isDefault: true, definition: {
    initialState: "open", states: ["open", "in_progress", "done"].map(name => ({ name, label: name, terminal: name === "done" })),
    transitions: [{ from: "open", to: "in_progress", requires: ["ciGreen"] }, { from: "in_progress", to: "done" }],
  } } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null, deliverableRepo: "other/repo" } });
  const a = app();
  const first = await a.fetch(request({ status: "in_progress" }));
  expect(first.status, JSON.stringify(await first.clone().json())).toBe(200);
  const body = await first.json();
  expect(body).toMatchObject({ skippedGates: [{ rule: "ciGreen" }] });
  expect(await (await a.fetch(request({ status: "in_progress" }))).json()).toEqual(body);
});
// The direct route's unlocked read sees the earlier workflow, the task router the edited one.
it("a handed-over work start whose target turned terminal writes nothing", async () => {
  const definition = (terminal: string[]) => ({ initialState: "open", states: ["open", "in_progress", "done"].map(name => ({ name, label: name, terminal: terminal.includes(name) })), transitions: [{ from: "open", to: "in_progress" }, { from: "in_progress", to: "done" }] });
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Edited", isDefault: true, definition: definition(["in_progress", "done"]) } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  const before = await snapshot();
  const workflow = new Proxy(store.db.workflow, { get: (target, property) => property === "findMany"
    ? async (args: Parameters<typeof target.findMany>[0]) => (await target.findMany(args)).map(row => ({ ...row, definition: definition(["done"]) }))
    : Reflect.get(target, property) });
  const response = await app(undefined, new Proxy(store.db, { get: (target, property) => {
    if (property === "workflow") return workflow;
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  } })).fetch(request({ status: "in_progress" }));
  expect([response.status, (await response.json() as { error: string }).error]).toEqual([409, "conflict"]);
  expect(await snapshot()).toEqual(before);
});
it("an attempt refused for another reviewer's lock names the conflict as /transition does", async () => {
  await store.db.project.update({ where: { id: f.projectId }, data: { governanceMode: "AUTONOMOUS" } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "review", reviewClaimedByAgentId: REVIEWER_TOKEN, reviewClaimedAt: new Date() } });
  const answers = [];
  for (const call of [request({ version: 1, endpoint: "transition", target: "done" }, "grounding-attempts/direct", token, null), request({ status: "done" })]) {
    const response = await app().fetch(call);
    answers.push([response.status, await response.json()]);
  }
  expect(answers[0]).toEqual([409, { error: "reviewer_conflict", message: expect.stringContaining("A reviewer already holds the review claim") }]);
  expect(answers[1]).toEqual(answers[0]);
});
it("a work start on /transition without a key, or refused, stores no operation", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: REVIEWER_TOKEN } });
  expect((await app().fetch(request({ status: "in_progress" }))).status).toBe(409);
  await store.db.task.update({ where: { id: f.taskId }, data: { claimedByAgentId: null } });
  expect((await app().fetch(request({ status: "in_progress" }, "transition", token, null))).status).toBe(200);
  expect((await snapshot()).operations).toEqual([]);
});
it("a return to the initial state releases the work claim and supersedes the attempt", async () => {
  await evidence("transition");
  const before = await snapshot();
  const response = await app().fetch(request({ status: "open" }));
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  expect(await response.json()).toMatchObject({ task: { status: "open", claimedByAgentId: null, claimedByAgent: null } });
  const after = await snapshot();
  expect(after.task).toMatchObject({ claimedByAgentId: null, claimedAt: null });
  expect(after.attempts.map(a => a.state)).toEqual(["SUPERSEDED"]);
  expect(after.binding!.contextRevision).toBe(before.binding!.contextRevision + 1);
  expect(after.audit.filter(a => a.action === "task.released").map(a => a.payload)).toEqual([{ actorType: "agent", claimType: "work", via: "task_transition", priorHolder: { type: "agent", id: before.task!.claimedByAgentId } }]);
});
// A custom workflow may end a task straight from its initial state: a completion, which no work start serves.
it("an agent ends a task from the initial state only with the work claim", async () => {
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Direct end", isDefault: true, definition: {
    initialState: "open", states: ["open", "in_progress", "done"].map(name => ({ name, label: name, terminal: name === "done" })),
    transitions: [{ from: "open", to: "in_progress" }, { from: "open", to: "done" }, { from: "in_progress", to: "done" }],
  } } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  const before = await snapshot();
  for (const call of [request({ version: 1, endpoint: "transition", target: "done" }, "grounding-attempts/direct", token, null), request({ status: "done" }), request({ status: "done" }, "transition", token, null)]) {
    const response = await app().fetch(call);
    expect([response.status, (await response.json() as { message?: string }).message]).toEqual([403, expect.stringContaining("Call task_start")]);
  }
  expect(await snapshot()).toEqual(before);
});
/** Until the test ends, every update of its task row loses to another writer. */
async function failTaskUpdates() {
  await store.db.$executeRawUnsafe("CREATE FUNCTION undo_task_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'undone' USING ERRCODE = '40001'; END $$");
  onTestFinished(async () => { await store.db.$executeRawUnsafe("DROP FUNCTION undo_task_update() CASCADE"); });
  await store.db.$executeRawUnsafe(`CREATE TRIGGER undo_task_update BEFORE UPDATE ON tasks FOR EACH ROW WHEN (NEW.id = '${f.taskId}') EXECUTE FUNCTION undo_task_update()`);
}
/** The direct route's unlocked read of the task answers `stale`; every write and every locked read sees the row. */
function staleRead(stale: Record<string, unknown>) {
  const task = new Proxy(store.db.task, { get: (target, property) => property === "findUnique"
    ? async (args: Parameters<typeof target.findUnique>[0]) => { const row = await target.findUnique(args); return row && { ...row, ...stale }; }
    : Reflect.get(target, property) });
  return app(undefined, new Proxy(store.db, { get: (target, property) => {
    if (property === "task") return task;
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  } }));
}
it.each<[string, Record<string, unknown>, string]>([
  ["a move out of a work state", { status: "in_progress" }, "review"],
  ["a return", { status: "in_progress" }, "open"],
])("%s whose claim was released before the lock is refused under it", async (_name, stored, target) => {
  await store.db.task.update({ where: { id: f.taskId }, data: { ...stored, claimedByAgentId: null } });
  const before = await snapshot();
  // The successful one needs a key, the disposition none.
  const response = await staleRead({ claimedByAgentId: ids.agent }).fetch(request({ status: target }));
  expect([response.status, await response.json()]).toEqual([403, { error: "forbidden", message: expect.stringContaining("Call task_start") }]);
  expect(await snapshot()).toEqual(before);
});
it("a handed-over work start that meets a task which moved on writes nothing", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "review" } });
  const before = await snapshot();
  // Unlocked the direct route reads the task as open; the task router reads it in review, where its claimant may leave it.
  const response = await staleRead({ status: "open" }).fetch(request({ status: "in_progress" }));
  expect([response.status, (await response.json() as { error: string }).error]).toEqual([409, "conflict"]);
  expect(await snapshot()).toEqual(before);
});
it("an agent PATCH whose claim was released before the lock is refused under it", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { claimedByAgentId: null } });
  const before = await snapshot();
  const response = await staleRead({ claimedByAgentId: ids.agent }).fetch(request({ result: "notes" }, "patch", token, null));
  expect([response.status, await response.json()]).toEqual([403, { error: "forbidden", message: expect.stringContaining("Call task_start") }]);
  expect(await snapshot()).toEqual(before);
});
it("an agent PATCH without the claim is told so ahead of a pending merge", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "review" } });
  await f.evidence("approve"); await f.service.reserveMerge(f.taskId, actor, "reserve", { action: "approve" });
  await store.db.task.update({ where: { id: f.taskId }, data: { claimedByAgentId: null } });
  const response = await app().fetch(request({ result: "notes" }, "patch", token, null));
  expect([response.status, (await response.json() as { error: string }).error]).toEqual([403, "forbidden"]);
});
// submit-pr asks GitHub about the PR author between its first check and its write.
it.each<[string, Record<string, unknown>, number, string]>([
  ["moved to review", { status: "review" }, 409, "A task in review state"],
  ["released", { claimedByAgentId: null }, 403, "You do not hold a work claim"],
])("enrolled submit-pr of a task %s before the lock is refused under it", async (_name, change, status, message) => {
  const github = vi.fn(async () => {
    await store.db.task.update({ where: { id: f.taskId }, data: change });
    return new Response(JSON.stringify({ user: { login: "completion" } }), { status: 200 });
  });
  vi.stubGlobal("fetch", github);
  const response = await writePr("submit-pr", { prUrl: `${PULL}/43`, prNumber: 43 });
  expect(github).toHaveBeenCalledTimes(1);
  expect([response.status, (await response.json() as { message?: string }).message]).toEqual([status, expect.stringContaining(message)]);
  expect((await f.task()).prUrl).toBe(`${PULL}/42`);
});
it.each(["direct-to-v2", "v2-to-direct", "wrong-endpoint"])("receipt route isolation: %s", async lane => {
  if (lane === "direct-to-v2") await evidence("transition");
  else if (lane === "v2-to-direct") await f.evidence();
  else await evidence("patch", "review", human);
  const before = await snapshot();
  const response = await app().fetch(lane === "direct-to-v2" ? request({}, "finish") : request({ status: "review" }, "transition", lane === "wrong-endpoint" ? human : token));
  expect(response.status).toBe(409); expect(await snapshot()).toEqual(before);
});
it("stored malformed descriptor denies pre-ingest and completion without v2 fallback", async () => {
  const { challenge, receipt } = await evidence("transition");
  await store.db.groundingAttempt.update({ where: { id: challenge.attemptId }, data: { directRoute: { version: 1, endpoint: "finish", target: "review" } } });
  const before = await snapshot();
  expect((await app().fetch(request({ session, receipt }, `grounding-attempts/${challenge.attemptId}/receipt`))).status).toBe(409);
  expect((await app().fetch(request({ status: "review" }))).status).toBe(409); expect(await snapshot()).toEqual(before);
});
it("direct issue rejects unknown selector/target and upload cannot nominate a lane", async () => {
  for (const body of [{ version: 1, endpoint: "finish", target: "review" }, { version: 1, endpoint: "transition", target: "nonexistent" }, { version: 1, endpoint: "transition", target: "review", intent: "finish" }]) expect((await app().fetch(request(body, "grounding-attempts/direct"))).status).toBeGreaterThanOrEqual(400);
  const { challenge, receipt } = await evidence("transition"); const before = await snapshot();
  expect((await app().fetch(request({ session, receipt, endpoint: "transition" }, `grounding-attempts/${challenge.attemptId}/receipt`))).status).toBe(400); expect(await snapshot()).toEqual(before);
});
it.each(["scope", "actor", "permission"])("direct current %s denial at upload and completion", async denial => {
  const { challenge, receipt } = await evidence("transition");
  let auth = token;
  if (denial === "scope") await store.db.agentToken.update({ where: { id: ids.agent }, data: { scopes: [] } });
  if (denial === "permission") { const team = await store.db.team.create({ data: { name: "Other", slug: randomUUID() } }); await store.db.agentToken.update({ where: { id: ids.agent }, data: { teamId: team.id } }); }
  if (denial === "actor") auth = human;
  const before = await snapshot();
  expect((await app().fetch(request({ session, receipt }, `grounding-attempts/${challenge.attemptId}/receipt`, auth))).status).toBe(403);
  expect((await app().fetch(request({ status: "review" }, "transition", auth))).status).toBe(403); expect(await snapshot()).toEqual(before);
});
it("N-12 combined specification and success PATCH cannot consume the prior receipt", async () => {
  await evidence("patch"); const before = await snapshot();
  expect((await app().fetch(request({ status: "review", description: "Changed" }, "patch", human))).status).toBe(409); expect(await snapshot()).toEqual(before);
});
// The direct writes of an enrolled task read a PR link as the REST writes do.
const PULL = "https://github.com/acme/repo/pull";
const CROSS_PR = "https://github.com/other/repo/pull/43";
const PR_WRITERS = ["agent patch", "human patch", "human status patch", "submit-pr"] as const;
type PrWriter = typeof PR_WRITERS[number];
const PATCH_WRITERS = PR_WRITERS.filter(writer => writer !== "submit-pr");
async function writePr(writer: PrWriter, body: Record<string, unknown>) {
  if (writer === "submit-pr") return app().fetch(request({ branchName: "branch", ...body }, "submit-pr", token, null));
  if (writer === "agent patch") return app().fetch(request(body, "patch", token, null));
  return app().fetch(request(writer === "human status patch" ? { status: "open", ...body } : body, "patch", human));
}
/** `stored`: the pair the write leaves; a string is the refusal. */
const PR_CASES: Array<[string, readonly PrWriter[], Record<string, unknown>, { prUrl: string; prNumber: number | null } | string]> = [
  ["another repository on the www host", PR_WRITERS, { prUrl: "https://www.github.com/other/repo/pull/43", prNumber: 43 }, "cross_repo_pr_rejected"],
  ["a github.com link that names no pull request", PR_WRITERS, { prUrl: "https://github.com/acme/repo/issues/43", prNumber: 43 }, "invalid_pr_url"],
  ["a number that is not the link's", PR_WRITERS, { prUrl: `${PULL}/43`, prNumber: 44 }, "pr_number_mismatch"],
  ["a sub page of the pull request", PR_WRITERS, { prUrl: `${PULL}/43/files`, prNumber: 43 }, { prUrl: `${PULL}/43`, prNumber: 43 }],
  ["a new link sent alone", PATCH_WRITERS, { prUrl: `${PULL}/43` }, { prUrl: `${PULL}/43`, prNumber: 43 }],
  ["a new link on another host sent alone", PATCH_WRITERS, { prUrl: "https://ci.example.com/build/1" }, { prUrl: "https://ci.example.com/build/1", prNumber: null }],
  ["a number next to a link on another host", PATCH_WRITERS, { prUrl: "https://ci.example.com/build/1", prNumber: 43 }, "pr_number_mismatch"],
];
it.each(PR_CASES.flatMap(([name, prWriters, body, expected]) => prWriters.map(writer => ({ name, writer, body, expected }))))("enrolled $writer: $name", async ({ writer, body, expected }) => {
  const before = await f.task();
  const response = await writePr(writer, body);
  const answer = await response.json() as { error?: string; message?: string };
  const { prUrl, prNumber } = await f.task();
  if (typeof expected === "string") {
    expect([response.status, answer.error], JSON.stringify(answer)).toEqual([400, expected]);
    expect(answer.message).toBeTruthy();
    expect({ prUrl, prNumber }).toEqual({ prUrl: before.prUrl, prNumber: before.prNumber });
  } else {
    expect(response.status, JSON.stringify(answer)).toBe(200);
    expect({ prUrl, prNumber }).toEqual(expected);
  }
});
it.each(PATCH_WRITERS)("enrolled %s keeps working on an old task whose stored link is of another repository", async writer => {
  await store.db.task.update({ where: { id: f.taskId }, data: { prUrl: CROSS_PR, prNumber: writer === "agent patch" ? 43 : 9 } });
  const response = await writePr(writer, { prUrl: CROSS_PR, ...(writer === "agent patch" ? { result: "notes" } : { title: "Edited" }) });
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  expect(await f.task()).toMatchObject({ prUrl: CROSS_PR, prNumber: writer === "agent patch" ? 43 : 9, ...(writer === "agent patch" ? { result: "notes" } : { title: "Edited" }) });
});
it.each(["human patch", "human status patch"] as const)("enrolled %s judges the link against the override the same write leaves", async writer => {
  await store.db.task.update({ where: { id: f.taskId }, data: { deliverableRepo: "acme/other" } });
  const response = await writePr(writer, { deliverableRepo: null, prUrl: `${PULL}/43` });
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  expect(await f.task()).toMatchObject({ deliverableRepo: null, prUrl: `${PULL}/43`, prNumber: 43 });
});
// A repeat in another spelling is no change, and a new link is stored as the Grounding readers accept it.
const respelled = (url: string) => `${url.replace("https://github.com", "http://www.github.com")}/files`;
it("enrolled submit-pr of another spelling stores a link an attempt can be issued for", async () => {
  const { prUrl, prNumber } = await f.task();
  await store.db.task.update({ where: { id: f.taskId }, data: { prUrl: null, prNumber: null } });
  const response = await writePr("submit-pr", { prUrl: respelled(prUrl!), prNumber });
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  expect(await f.task()).toMatchObject({ prUrl, prNumber });
  await evidence("transition");
});
it("enrolled submit-pr of a link stored in an old spelling rewrites it, so an attempt can be issued", async () => {
  const { prUrl, prNumber } = await f.task();
  await store.db.task.update({ where: { id: f.taskId }, data: { prUrl: respelled(prUrl!) } });
  const response = await writePr("submit-pr", { prUrl, prNumber });
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  expect(await f.task()).toMatchObject({ prUrl, prNumber });
  await evidence("transition");
});
it("enrolled success PATCH takes the stored link in another spelling as unchanged", async () => {
  const { prUrl } = await f.task();
  await evidence("patch");
  const response = await app().fetch(request({ status: "review", prUrl: respelled(prUrl!) }, "patch", human));
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  expect(await f.task()).toMatchObject({ status: "review", prUrl });
});
it("enrolled agent PATCH that only fills in the number of a repeated link invalidates the attempt", async () => {
  const { prUrl, prNumber } = await f.task();
  await evidence("transition");
  await store.db.task.update({ where: { id: f.taskId }, data: { prNumber: null } });
  const before = await snapshot();
  const response = await writePr("agent patch", { prUrl });
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  expect(await f.task()).toMatchObject({ prNumber });
  expect((await snapshot()).binding!.contextRevision).toBe(before.binding!.contextRevision + 1);
});
it("enrolled human status PATCH meets a prPresent edge with the number of the link it sets", async () => {
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Gated return", isDefault: true, definition: {
    initialState: "open", states: ["open", "in_progress", "review", "done"].map(name => ({ name, label: name, terminal: name === "done" })),
    transitions: [{ from: "open", to: "in_progress" }, { from: "in_progress", to: "open", requires: ["prPresent"] }, { from: "in_progress", to: "review" }, { from: "review", to: "done" }],
  } } });
  await store.db.task.update({ where: { id: f.taskId }, data: { prUrl: null, prNumber: null } });
  const response = await writePr("human status patch", { prUrl: `${PULL}/43` });
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  expect(await f.task()).toMatchObject({ status: "open", prUrl: `${PULL}/43`, prNumber: 43 });
});
it.each<[string, (url: string) => string, number]>([
  ["the bound link in another spelling", respelled, 200],
  ["another pull request", () => `${PULL}/999`, 409],
  ["a link that names no pull request", () => "https://github.com/acme/repo/issues/42", 400],
])("enrolled work finish with %s", async (_name, send, status) => {
  const { prUrl } = await f.task();
  const a = app();
  const issued = await a.fetch(request({ intent: "finish" }, "grounding-attempts", token, null));
  const challenge = await issued.json() as GroundingChallenge;
  await a.fetch(request({ session, receipt: f.issuer.receipt(challenge) }, `grounding-attempts/${challenge.attemptId}/receipt`, token, null));
  const response = await a.fetch(request({ prUrl: send(prUrl!) }, "finish"));
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(status);
  expect(await f.task()).toMatchObject({ prUrl });
});
// A task without an enrollment, on PostgreSQL: the repository changes while the
// request asks GitHub about the PR author, after the link was checked.
it.each(["nothing", "the project repository", "the task override"])("submit-pr writes only while the repositories are unchanged: %s changes", async change => {
  const { id } = await store.db.task.create({ data: { projectId: f.projectId, title: "Unenrolled", status: "in_progress", claimedByAgentId: ids.agent } });
  const github = vi.fn(async () => {
    if (change === "the project repository") await store.db.project.update({ where: { id: f.projectId }, data: { githubRepo: "acme/moved" } });
    if (change === "the task override") await store.db.task.update({ where: { id }, data: { deliverableRepo: "acme/moved" } });
    return new Response(JSON.stringify({ user: { login: "completion" } }), { status: 200 });
  });
  vi.stubGlobal("fetch", github);
  const response = await app().fetch(new Request(`http://localhost/api/tasks/${id}/submit-pr`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ branchName: "branch", prUrl: `${PULL}/43`, prNumber: 43 }) }));
  expect(github).toHaveBeenCalledTimes(1);
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(change === "nothing" ? 200 : 409);
  expect((await store.db.task.findUniqueOrThrow({ where: { id } })).prUrl).toBe(change === "nothing" ? `${PULL}/43` : null);
});
const writers = ["title", "description", "templateData", "branchName", "prUrl", "prNumber", "deliverableRepo", "labels", "agent-patch", "respec", "submit-pr"] as const;
async function write(writer: typeof writers[number]) {
  // A new deliverableRepo is stored only when the admin's GitHub token reads it.
  if (writer === "deliverableRepo") vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  const bodies = { title: { title: "Changed" }, description: { description: "Changed" }, templateData: { templateData: { goal: "Changed" } }, branchName: { branchName: "changed" }, prUrl: { prUrl: "https://github.com/acme/repo/pull/43" }, prNumber: { prNumber: 43 }, deliverableRepo: { deliverableRepo: "acme/other" }, labels: { labels: ["bug"] }, "agent-patch": { branchName: "changed" }, respec: { description: "Changed" }, "submit-pr": { branchName: "changed", prUrl: "https://github.com/acme/repo/pull/43", prNumber: 43 } };
  return app().fetch(request(bodies[writer], writer === "respec" || writer === "submit-pr" ? writer : "patch", ["agent-patch", "submit-pr", "respec"].includes(writer) ? token : human, null));
}
it.each(writers)("N-06 %s mutation after upload atomically invalidates", async writer => {
  await evidence("transition");
  if (writer === "respec") await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  // A number on its own has to be the one of the stored link.
  if (writer === "prNumber") await store.db.task.update({ where: { id: f.taskId }, data: { prUrl: "https://github.com/acme/repo/pull/43" } });
  const before = await snapshot(); const response = await write(writer); expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  const after = await snapshot(); expect(after.binding!.activeAttemptId).toBeNull(); expect(after.binding!.contextRevision).toBe(before.binding!.contextRevision + 1); expect(after.attempts[0].state).toBe("SUPERSEDED");
  expect(await store.db.auditLog.count({ where: { projectId: f.projectId, action: "project.grounding.context_mutated" } })).toBe(1);
});
it.each(writers.flatMap(writer => (["RESERVED", "DISPATCHED"] as const).map(state => ({ writer, state }))))("N-06 $state generation blocks $writer without effects", async ({ writer, state }) => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "review" } });
  await f.evidence("approve"); const reservation = await f.service.reserveMerge(f.taskId, actor, "reserve", { action: "approve" });
  if (state === "DISPATCHED") await store.db.groundingOperation.update({ where: { id: reservation.operationId }, data: { state: "DISPATCHED" } });
  if (writer === "respec") await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null } });
  const before = await snapshot(); const response = await write(writer); expect(response.status, JSON.stringify(await response.clone().json())).toBe(409); expect(await snapshot()).toEqual(before);
});
it("N-06 no-op, result and comments preserve receipt generation", async () => {
  await evidence("transition"); const before = await f.snapshot();
  expect((await app().fetch(request({ title: "Exact task", branchName: "branch", result: "Progress" }, "patch", human))).status).toBe(200);
  expect((await app().fetch(request({ content: "Progress comment" }, "comments", human, null))).status).toBe(201);
  const after = await f.snapshot(); expect(after.binding).toEqual(before.binding); expect(after.attempts).toEqual(before.attempts);
  expect((await app().fetch(request({ status: "review" }))).status).toBe(200);
});
it("N-07 labels cannot remove persisted protection and agent forged metadata is not authority", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { labels: ["bug"], metadata: { debugFlavor: true } } });
  await evidence("transition");
  expect((await app().fetch(request({ labels: [] }, "patch", human))).status).toBe(200);
  expect((await app().fetch(request({ metadata: { debugFlavor: false, pass: true } }, "patch"))).status).toBe(400);
  expect((await f.snapshot()).binding!.protected).toBe(true);
  expect((await app().fetch(request({ status: "review" }))).status).toBe(409);
});
it.each(["patch", "transition"] as const)("N-12 custom semantic %s success requires receipt", async endpoint => {
  await f.workflow(); const auth = endpoint === "patch" ? human : token;
  expect((await app().fetch(request({ status: "checking" }, endpoint, auth))).status).toBe(409);
  await evidence(endpoint, "checking", auth); expect((await app().fetch(request({ status: "checking" }, endpoint, auth))).status).toBe(200);
  await evidence(endpoint, "shipped", auth); expect((await app().fetch(request({ status: "shipped" }, endpoint, auth, "second"))).status).toBe(200);
});
/** `spec_check` is the first review-like state but only `plan` reaches it; the task sits in `build`, whose review state is `qa`. */
async function multiWorkStateWorkflow(status: string) {
  const states = ["queued", "plan", "spec_check", "build", "scratch", "qa", "shipped"];
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Multi", isDefault: true, definition: {
    initialState: "queued", states: states.map(name => ({ name, label: name, terminal: name === "shipped" })),
    transitions: [{ from: "queued", to: "plan" }, { from: "plan", to: "spec_check" }, { from: "plan", to: "build" }, { from: "build", to: "scratch" }, { from: "spec_check", to: "shipped" }, { from: "build", to: "qa" }, { from: "qa", to: "shipped" }],
  } } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status } });
}
it("grounded work finish from a later work state issues and completes against the review state it reaches", async () => {
  await multiWorkStateWorkflow("build");
  const a = app();
  const issued = await a.fetch(request({ intent: "finish" }, "grounding-attempts", token, null));
  expect(issued.status, JSON.stringify(await issued.clone().json())).toBe(201);
  const challenge = await issued.json() as GroundingChallenge;
  const uploaded = await a.fetch(request({ session, receipt: f.issuer.receipt(challenge) }, `grounding-attempts/${challenge.attemptId}/receipt`, token, null));
  expect(uploaded.status, JSON.stringify(await uploaded.clone().json())).toBe(200);
  const finished = await a.fetch(request({ result: "Finished" }, "finish"));
  expect(finished.status, JSON.stringify(await finished.clone().json())).toBe(200);
  expect(await finished.json()).toMatchObject({ targetStatus: "qa" });
  expect(await f.task()).toMatchObject({ status: "qa", claimedByAgentId: ids.agent });
  expect((await f.snapshot()).attempts[0].state).toBe("CONSUMED");
});
it("grounded work finish from a work state with no review edge is refused before any attempt is issued", async () => {
  await multiWorkStateWorkflow("scratch");
  const response = await app().fetch(request({ intent: "finish" }, "grounding-attempts", token, null));
  expect(response.status).toBe(409);
  expect((await f.snapshot()).attempts).toHaveLength(0);
});
it("N-16 legacy request_changes and backlog discard are non-success dispositions", async () => {
  await enterReviewWithLock(); await evidence("review", "done");
  expect((await app().fetch(request({ action: "request_changes", comment: "Needs work" }, "review", token, null))).status).toBe(200);
  expect((await f.snapshot()).attempts[0].state).toBe("SUPERSEDED");
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "backlog", claimedByAgentId: null } });
  expect((await app().fetch(request({ status: "abandoned" }, "patch", human, null))).status).toBe(200); expect((await f.task()).status).toBe("abandoned");
});
it("N-17 admin force requires right and reason, and mandatory audit rolls back", async () => {
  const body = { status: "review", force: true, forceReason: "Operator reviewed exception" };
  expect((await app().fetch(request(body))).status).toBe(403);
  expect((await app().fetch(request({ ...body, forceReason: " " }, "transition", human))).status).toBe(409);
  const before = await snapshot(); vi.spyOn(audit, "logGroundingDecision").mockRejectedValueOnce(new Error("audit unavailable"));
  expect((await app().fetch(request(body, "transition", human))).status).toBe(503); expect(await snapshot()).toEqual(before);
  expect((await app().fetch(request(body, "transition", human))).status).toBe(200);
  expect(await store.db.auditLog.count({ where: { taskId: f.taskId, action: "task.grounding.overridden" } })).toBe(1); expect((await f.snapshot()).receipts).toHaveLength(0);
});
it("receipt, effects and status roll back together on positive mandatory audit failure", async () => {
  await enterReviewWithLock(); await evidence("review", "done"); const before = await snapshot();
  vi.spyOn(audit, "logGroundingDecision").mockRejectedValueOnce(new Error("audit unavailable"));
  expect((await app().fetch(request({ action: "approve", comment: "Reviewed" }, "review"))).status).toBe(503); expect(await snapshot()).toEqual(before);
  expect((await app().fetch(request({ action: "approve", comment: "Reviewed" }, "review"))).status).toBe(200);
});
it("N-16 enrolled deletion is a locked retention conflict, unprovisioned deletion still works", async () => {
  await evidence("transition"); const before = await snapshot();
  const denied = await app().fetch(request({}, "delete", human, null)); expect(denied.status).toBe(409); expect(await denied.json()).toMatchObject({ error: "grounding_history_retained" }); expect(await snapshot()).toEqual(before);
  const task = await store.db.task.create({ data: { projectId: f.projectId, title: "Historical" } });
  const response = await app().fetch(new Request(`http://localhost/api/tasks/${task.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${human}` } })); expect(response.status).toBe(200);
});
function createRequest(body: unknown, batch = false, auth = human) { return new Request(`http://localhost/api/projects/${f.projectId}/tasks${batch ? "/import" : ""}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth}` }, body: JSON.stringify(body) }); }
const selected = (): GroundingCreationPolicy => [{ projectId: f.projectId, subjectMode: "TASK_SPEC" }];
it.each(["missing", "wrong", "valid"])("N-12 selected positive create/import reject %s receipt without partial row", async receipt => {
  const prior = receipt === "missing" ? undefined : (await evidence("transition")).receipt;
  const body = { title: "Success import", status: "done", receipt: receipt === "wrong" ? "wrong" : prior };
  const count = await store.db.task.count();
  const response = await app(selected()).fetch(createRequest(body)); expect(response.status).toBe(409); expect(await store.db.task.count()).toBe(count);
  const imported = await app(selected()).fetch(createRequest({ tasks: [{ title: "Initial" }, body] }, true)); expect(imported.status).toBe(201);
  const result = await imported.json() as { created: number; errors: unknown[] }; expect(result.created).toBe(1); expect(result.errors).toHaveLength(1); expect(await store.db.task.count()).toBe(count + 1);
});
const customStates = [{ name: "queued", label: "Queued", terminal: false }, { name: "working", label: "Working", terminal: false }, { name: "checking", label: "Checking", terminal: false }, { name: "shipped", label: "Shipped", terminal: true }];
const customDefinition = { initialState: "queued", states: customStates, transitions: [{ from: "queued", to: "working" }, { from: "working", to: "checking" }, { from: "checking", to: "shipped" }] };
const pinnedDefinition = { initialState: "todo", states: [{ name: "todo", label: "Todo", terminal: false }, { name: "doing", label: "Doing", terminal: false }, { name: "released", label: "Released", terminal: true }], transitions: [{ from: "todo", to: "doing" }, { from: "doing", to: "released" }] };
const unknownStatus = (path: (string | number)[], names: string) => ({ error: "validation_error", details: [expect.objectContaining({ code: "invalid_value", path, message: `Invalid option: expected one of ${names}` })] });
const BUILTIN_NAMES = '"backlog"|"open"|"in_progress"|"review"|"done"'; const CUSTOM_NAMES = '"backlog"|"queued"|"working"|"checking"|"shipped"';
async function createdRows() { return store.db.task.count({ where: { projectId: f.projectId } }); }
describe.each([["built-in workflow", false, BUILTIN_NAMES, "open"], ["custom workflow", true, CUSTOM_NAMES, "queued"]] as const)("selected creation judges the status on the %s", (_label, custom, names, initial) => {
  beforeEach(async () => { if (custom) await store.db.workflow.create({ data: { projectId: f.projectId, name: "Custom", isDefault: true, definition: customDefinition } }); });
  it("single create refuses an unknown status with the 400 validation answer and creates nothing", async () => {
    const count = await createdRows();
    for (const status of ["bogus", "abandoned", custom ? "open" : "queued"]) {
      const response = await app(selected()).fetch(createRequest({ title: "Unknown", status })); expect(response.status, status).toBe(400);
      expect(await response.json()).toEqual(unknownStatus(["status"], names));
    }
    expect(await createdRows()).toBe(count);
  });
  it("batch import refuses the whole batch when one item has an unknown status and creates nothing", async () => {
    const count = await createdRows();
    const response = await app(selected()).fetch(createRequest({ tasks: [{ title: "Fine", status: initial }, { title: "Unknown", status: "bogus" }] }, true)); expect(response.status).toBe(400);
    expect(await response.json()).toEqual(unknownStatus(["tasks", 1, "status"], names));
    expect(await createdRows()).toBe(count);
  });
  it("an agent with an unknown status gets the validation answer, not the backlog routing one", async () => {
    const count = await createdRows();
    const response = await app(selected()).fetch(createRequest({ title: "Unknown", status: "bogus" }, false, token)); expect(response.status).toBe(400);
    expect(await response.json()).toEqual(unknownStatus(["status"], names)); expect(await createdRows()).toBe(count);
  });
  it("a state of the workflow passes the check and creates the task there", async () => {
    const response = await app(selected()).fetch(createRequest({ title: "Known", status: initial })); expect(response.status).toBe(201);
    expect((await response.json() as { task: { status: string } }).task.status).toBe(initial);
    const imported = await app(selected()).fetch(createRequest({ tasks: [{ title: "A", status: initial }, { title: "B", status: "backlog" }] }, true)); expect(imported.status).toBe(201);
    expect(await imported.json()).toMatchObject({ created: 2, failed: 0 });
  });
  it("a create without a status starts in the initial state and fires task_available there", async () => {
    const response = await app(selected()).fetch(createRequest({ title: "No status" })); expect(response.status, JSON.stringify(await response.clone().json())).toBe(201);
    const task = (await response.json() as { task: { id: string; status: string } }).task;
    expect(task.status).toBe(initial);
    expect(await store.db.signal.count({ where: { taskId: task.id, type: "task_available" } })).toBe(1);
  });
  it("an import row without a status starts in the initial state and fires there, an explicit backlog creates silently", async () => {
    const imported = await app(selected()).fetch(createRequest({ tasks: [{ title: "Imported" }] }, true)); expect(imported.status, JSON.stringify(await imported.clone().json())).toBe(201);
    expect(await imported.json()).toMatchObject({ created: 1, failed: 0 });
    const row = await store.db.task.findFirstOrThrow({ where: { projectId: f.projectId, title: "Imported" } });
    expect(row.status).toBe(initial);
    expect(await store.db.signal.count({ where: { taskId: row.id, type: "task_available" } })).toBe(1);
    const draft = await app(selected()).fetch(createRequest({ title: "Draft", status: "backlog" })); expect(draft.status).toBe(201);
    const draftTask = (await draft.json() as { task: { id: string; status: string } }).task;
    expect(draftTask.status).toBe("backlog");
    expect(await store.db.signal.count({ where: { taskId: draftTask.id, type: "task_available" } })).toBe(0);
  });
});
it("selected creation without a status follows the pinned workflow's initial state, and an explicit state of it wins and signals nothing", async () => {
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Custom default", isDefault: true, definition: customDefinition } });
  const pinned = await store.db.workflow.create({ data: { projectId: f.projectId, name: "Pinned", isDefault: false, definition: pinnedDefinition } });
  const defaulted = await app(selected()).fetch(createRequest({ title: "Pinned default", workflowId: pinned.id })); expect(defaulted.status, JSON.stringify(await defaulted.clone().json())).toBe(201);
  const defaultTask = (await defaulted.json() as { task: { id: string; status: string } }).task;
  expect(defaultTask.status).toBe("todo");
  expect(await store.db.signal.count({ where: { taskId: defaultTask.id, type: "task_available" } })).toBe(1);
  const explicit = await app(selected()).fetch(createRequest({ title: "Pinned explicit", status: "doing", workflowId: pinned.id })); expect(explicit.status).toBe(201);
  const explicitTask = (await explicit.json() as { task: { id: string; status: string } }).task;
  expect(explicitTask.status).toBe("doing");
  expect(await store.db.signal.count({ where: { taskId: explicitTask.id, type: "task_available" } })).toBe(0);
});
it("selected creation refuses a workflowId of another project as bad_state before any initial-state read of that pin", async () => {
  // The initial state must be resolved only after the workflow-ownership check: a foreign pin is refused
  // and never has its workflow row read for the initial status (createInitialStatus is not even called).
  const foreign = await store.db.project.create({ data: { teamId: ids.team, name: "Foreign", slug: randomUUID() } });
  const foreignPin = await store.db.workflow.create({ data: { projectId: foreign.id, name: "Foreign pin", isDefault: false, definition: pinnedDefinition } });
  const count = await createdRows(); initialStatusCalls.length = 0;
  const refused = await app(selected()).fetch(createRequest({ title: "Foreign pin", workflowId: foreignPin.id }));
  expect(refused.status).toBe(409); expect(await refused.json()).toEqual({ error: "bad_state" });
  expect(initialStatusCalls).toEqual([]);
  expect(await createdRows()).toBe(count);
  // Control, so the recorder is not inert: this project's own pin does reach the initial-state resolution.
  const ownPin = await store.db.workflow.create({ data: { projectId: f.projectId, name: "Own pin", isDefault: false, definition: pinnedDefinition } });
  const accepted = await app(selected()).fetch(createRequest({ title: "Own pin", workflowId: ownPin.id })); expect(accepted.status).toBe(201);
  expect(initialStatusCalls).toEqual([[f.projectId, ownPin.id]]);
});
it("selected creation with an empty or over-long status gets the old invalid_value issue", async () => {
  for (const status of ["", "x".repeat(101)]) {
    const response = await app(selected()).fetch(createRequest({ title: "Odd", status })); expect(response.status).toBe(400);
    expect(await response.json()).toEqual(unknownStatus(["status"], BUILTIN_NAMES));
  }
});
it("N-07 selected agent false creation is atomically protected with unchanged backlog routing", async () => {
  const response = await app(selected()).fetch(createRequest({ title: "No bug label", debugFlavor: false, labels: [] }, false, token)); expect(response.status).toBe(201);
  const body = await response.json() as { task: { id: string; status: string } }; expect(body.task.status).toBe("backlog");
  expect(await store.db.signal.count({ where: { taskId: body.task.id, type: "task_available" } })).toBe(0);
  expect(await store.db.groundingBinding.findUnique({ where: { taskId: body.task.id } })).toMatchObject({ protected: true, subjectMode: "TASK_SPEC" });
  expect(await store.db.groundingCohort.findUnique({ where: { taskId: body.task.id } })).toMatchObject({ mode: "EXTERNAL_V1", protected: true });
  expect((await app(selected()).fetch(createRequest({ title: "Agent bypass", status: "done" }, false, token))).status).toBe(400);
});
it.each([false, true])("N-22 empty creation policy preserves historical project flag=%s defaults", async flag => {
  await store.db.project.update({ where: { id: f.projectId }, data: { requireGroundingForDebug: flag } });
  const response = await app().fetch(createRequest({ title: "Legacy success", status: "done", debugFlavor: true })); expect(response.status).toBe(201);
  const body = await response.json() as { task: { id: string } }; expect(await store.db.groundingCohort.findUnique({ where: { taskId: body.task.id } })).toBeNull();
});

// The repository check of PATCH on this router: GitHub stubbed at fetch, and each request recorded with the
// number of transactions the application held open at that moment.
function githubAnswers(status = 200, during?: () => Promise<unknown>) {
  let open = 0;
  const asked: { url: string; openTransactions: number }[] = [];
  // The application reads the admin's token on its own connection, so that a request made inside a transaction
  // reaches GitHub and is recorded here instead of waiting for the one connection the transaction holds.
  harness.db = store.connect();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push({ url, openTransactions: open }); await during?.(); return new Response("{}", { status }); }));
  const db = new Proxy(store.db, { get: (target, property) => {
    if (property === "$transaction") return async (...args: Parameters<typeof target.$transaction>) => {
      open++;
      try { return await target.$transaction(...args); } finally { open--; }
    };
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return { asked, db };
}
const askedFor = (repo: string) => ({ url: `https://api.github.com/repos/${repo}`, openTransactions: 0 });
it("selected initial creation retains signals, override audit, confidence settings and import response", async () => {
  githubAnswers();
  await store.db.project.update({ where: { id: f.projectId }, data: { confidenceThreshold: 88, enforcementMode: "WARN" } });
  const response = await app(selected()).fetch(createRequest({ title: "Initial", deliverableRepo: "acme/other" })); expect(response.status).toBe(201);
  const result = await response.json() as { task: { id: string }; confidence: { threshold: number } }; expect(result.confidence.threshold).toBe(88);
  expect(await store.db.signal.count({ where: { taskId: result.task.id, type: "task_available" } })).toBe(1);
  expect(await store.db.auditLog.count({ where: { taskId: result.task.id, action: "task.deliverable_repo_set" } })).toBe(1);
  const imported = await app(selected()).fetch(createRequest({ tasks: [{ title: "Draft", externalRef: "same" }, { title: "Duplicate", externalRef: "same" }] }, true));
  expect(imported.status).toBe(201); expect(await imported.json()).toMatchObject({ created: 1, skipped: 1, failed: 0, ids: [{ index: 0 }], skippedRefs: ["same"], errors: [] });
});

// deliverableRepo at create is human-project-admin-only on the grounding creation router too (single and import).
type CreateCaller = "agent token" | "team HUMAN_MEMBER" | "team REVIEWER" | "PROJECT_CONTRIBUTOR" | "team ADMIN" | "PROJECT_ADMIN";
async function asCaller(caller: CreateCaller) {
  if (caller === "agent token") return token;
  if (caller === "team HUMAN_MEMBER" || caller === "team REVIEWER") await store.db.teamMember.update({ where: { teamId_userId: { teamId: ids.team, userId: ids.user } }, data: { role: caller === "team REVIEWER" ? "REVIEWER" : "HUMAN_MEMBER" } });
  if (caller === "PROJECT_CONTRIBUTOR" || caller === "PROJECT_ADMIN") {
    await store.db.teamMember.delete({ where: { teamId_userId: { teamId: ids.team, userId: ids.user } } });
    await store.db.projectMember.create({ data: { projectId: f.projectId, userId: ids.user, invitedById: ids.user, role: caller === "PROJECT_ADMIN" ? "PROJECT_ADMIN" : "PROJECT_CONTRIBUTOR" } });
  }
  return human;
}
const deliverableAudits = () => store.db.auditLog.count({ where: { action: "task.deliverable_repo_set" } });
it.each(["agent token", "team HUMAN_MEMBER", "team REVIEWER", "PROJECT_CONTRIBUTOR"] as const)("selected creation naming deliverableRepo is refused for %s, single and import, with nothing created", async caller => {
  await store.db.project.update({ where: { id: f.projectId }, data: { githubRepo: "acme/home" } });
  const auth = await asCaller(caller); const count = await store.db.task.count(); const audits = await store.db.auditLog.count();
  for (const repo of ["acme/other", "acme/home"]) {
    const single = await app(selected()).fetch(createRequest({ title: "Refused", deliverableRepo: repo }, false, auth));
    expect(single.status).toBe(403); expect(await single.json()).toMatchObject({ error: "forbidden", message: "Only project admins may set deliverableRepo" });
    const imported = await app(selected()).fetch(createRequest({ tasks: [{ title: "First" }, { title: "Second", deliverableRepo: repo }] }, true, auth));
    expect(imported.status).toBe(403); expect(await imported.json()).toMatchObject({ error: "forbidden" });
  }
  expect(await store.db.task.count()).toBe(count); expect(await store.db.auditLog.count()).toBe(audits);
});
it.each(["team HUMAN_MEMBER", "team ADMIN"] as const)("selected creation with a malformed deliverableRepo is a 400 for %s (body validation runs before the admin rule), single and import, with nothing created", async caller => {
  const auth = await asCaller(caller); const count = await store.db.task.count(); const audits = await store.db.auditLog.count();
  const single = await app(selected()).fetch(createRequest({ title: "Malformed", deliverableRepo: "not-a-repo" }, false, auth)); expect(single.status).toBe(400);
  expect(await single.json()).toMatchObject({ error: "validation_error" });
  const imported = await app(selected()).fetch(createRequest({ tasks: [{ title: "First" }, { title: "Second", deliverableRepo: "not-a-repo" }] }, true, auth)); expect(imported.status).toBe(400);
  expect(await store.db.task.count()).toBe(count); expect(await store.db.auditLog.count()).toBe(audits);
});
it.each(["team ADMIN", "PROJECT_ADMIN"] as const)("selected creation naming deliverableRepo succeeds for %s, single and import, with the override audited", async caller => {
  const auth = await asCaller(caller); const { asked, db } = githubAnswers();
  const single = await app(selected(), db).fetch(createRequest({ title: "Allowed", deliverableRepo: "acme/other" }, false, auth)); expect(single.status).toBe(201);
  const created = await single.json() as { task: { id: string } };
  expect(await store.db.task.findUniqueOrThrow({ where: { id: created.task.id } })).toMatchObject({ deliverableRepo: "acme/other" });
  const imported = await app(selected(), db).fetch(createRequest({ tasks: [{ title: "First" }, { title: "Second", deliverableRepo: "acme/imported" }] }, true, auth));
  expect(asked).toEqual([askedFor("acme/other"), askedFor("acme/imported")]);
  expect(imported.status).toBe(201); const importedBody = await imported.json() as { created: number; failed: number; ids: { id: string }[] }; expect(importedBody).toMatchObject({ created: 2, failed: 0 });
  const rows = await store.db.auditLog.findMany({ where: { action: "task.deliverable_repo_set", taskId: { in: [created.task.id, ...importedBody.ids.map(row => row.id)] } }, orderBy: { createdAt: "asc" } });
  expect(rows).toMatchObject([{ payload: { deliverableRepo: "acme/other", via: "create" } }, { payload: { deliverableRepo: "acme/imported", via: "batch_import" } }]);
});
it.each([
  ["an unreadable repository", "test-only", 422, "github_repo_unreadable", 1],
  ["no GitHub connection", null, 403, "github_not_connected", 0],
] as const)("selected creation refuses an admin's deliverableRepo with %s, single and import, with nothing created", async (_name, stored, status, error, requests) => {
  await store.db.user.update({ where: { id: ids.user }, data: { githubAccessToken: stored } });
  onTestFinished(async () => { await store.db.user.update({ where: { id: ids.user }, data: { githubAccessToken: "test-only" } }); });
  const count = await store.db.task.count(); const audits = await store.db.auditLog.count();
  for (const call of [createRequest({ title: "Refused", deliverableRepo: "acme/other" }), createRequest({ tasks: [{ title: "First" }, { title: "Second", deliverableRepo: "acme/other" }] }, true)]) {
    const { asked, db } = githubAnswers(404);
    const response = await app(selected(), db).fetch(call);
    expect([response.status, (await response.json() as { error: string }).error]).toEqual([status, error]);
    expect(asked).toHaveLength(requests);
  }
  expect(await store.db.task.count()).toBe(count); expect(await store.db.auditLog.count()).toBe(audits);
});
// What the create transaction refuses is read ahead of GitHub for a request that names the field, and checked
// again under the lock. Without the field only the check under the lock runs, with the same answer.
const unknownId = "99999999-9999-4999-8999-999999999999";
it.each([
  ["a foreign workflowId", { workflowId: unknownId }, { error: "bad_state" }],
  ["an unknown dependsOn", { dependsOn: [unknownId] }, { error: "bad_state" }],
  ["a taken externalRef", { externalRef: "old" }, { error: "conflict", message: "externalRef already exists" }],
] as const)("selected single create refuses %s without asking GitHub, with and without deliverableRepo", async (_name, reference, answer) => {
  await store.db.task.create({ data: { projectId: f.projectId, title: "Stored", externalRef: "old" } });
  const count = await store.db.task.count(); const { asked, db } = githubAnswers(500);
  for (const field of [{ deliverableRepo: "acme/other" }, {}]) {
    const response = await app(selected(), db).fetch(createRequest({ title: "Refused", ...reference, ...field }));
    expect([response.status, await response.json()]).toEqual([409, answer]);
  }
  expect(asked).toEqual([]); expect(await store.db.task.count()).toBe(count);
});
it("selected single create leaves a taken externalRef uninserted when the stored task is gone by the create", async () => {
  await store.db.task.create({ data: { projectId: f.projectId, title: "Stored", externalRef: "old" } });
  const { asked, db } = githubAnswers(500);
  // The stored task is deleted right after its externalRef was read, ahead of the create transaction.
  const deleting = new Proxy(db, { get: (target, property) => property !== "task" ? Reflect.get(target, property) : new Proxy(store.db.task, { get: (tasks, method) => method !== "findMany" ? Reflect.get(tasks, method)
    : async (args: Parameters<typeof tasks.findMany>[0]) => { const rows = await tasks.findMany(args); await store.db.task.deleteMany({ where: { projectId: f.projectId, externalRef: "old" } }); return rows; } }) });
  const response = await app(selected(), deleting).fetch(createRequest({ title: "Again", externalRef: "old", deliverableRepo: "acme/other" }));
  expect([response.status, (await response.json() as { error: string }).error]).toEqual([409, "conflict"]);
  expect(asked).toEqual([]);
  expect(await store.db.task.count({ where: { projectId: f.projectId, externalRef: "old" } })).toBe(0);
});
it("selected import leaves the items it only skips out of the repository check, and never inserts one it left out", async () => {
  await store.db.task.create({ data: { projectId: f.projectId, title: "Stored", externalRef: "old" } });
  // The stored task is deleted while GitHub answers, after its externalRef was read.
  const { asked, db } = githubAnswers(200, () => store.db.task.deleteMany({ where: { projectId: f.projectId, externalRef: "old" } }));
  const response = await app(selected(), db).fetch(createRequest({ tasks: [
    { title: "Stored again", externalRef: "old", deliverableRepo: "acme/stored" },
    { title: "First", externalRef: "twice", deliverableRepo: "acme/other" },
    { title: "Repeat", externalRef: "twice", deliverableRepo: "acme/repeat" },
  ] }, true));
  expect(await response.json()).toMatchObject({ created: 1, skippedRefs: ["old", "twice"], failed: 0 });
  expect(asked).toEqual([askedFor("acme/other")]);
  expect(await store.db.task.count({ where: { projectId: f.projectId, externalRef: "old" } })).toBe(0);
});
it("selected import asks once per distinct repository, and nothing ahead of an unknown status", async () => {
  const refused = githubAnswers(404);
  const unknown = await app(selected(), refused.db).fetch(createRequest({ tasks: [{ title: "Unknown", status: "bogus", deliverableRepo: "acme/other" }] }, true));
  expect(unknown.status).toBe(400); expect(refused.asked).toEqual([]);
  const { asked, db } = githubAnswers();
  const imported = await app(selected(), db).fetch(createRequest({ tasks: ["acme/other", "acme/other", "acme/second"].map(deliverableRepo => ({ title: "Item", deliverableRepo })) }, true));
  expect(await imported.json()).toMatchObject({ created: 3, failed: 0 });
  expect(asked).toEqual([askedFor("acme/other"), askedFor("acme/second")]);
});
// `grounding_required` (a start in a review or terminal state) is answered before GitHub is asked.
const ungroundedSetup = async () => ({
  pin: (await store.db.workflow.create({ data: { projectId: f.projectId, name: "Pinned", isDefault: false, definition: customDefinition } })).id,
});
it.each([
  ["a review status", () => ({ status: "review" })],
  ["a terminal status", () => ({ status: "done" })],
  ["a review state of the pinned workflow only", (pin: string) => ({ status: "checking", workflowId: pin })],
] as const)("selected single create refuses %s with grounding_required without asking GitHub", async (_name, fields) => {
  const { pin } = await ungroundedSetup();
  const count = await createdRows(); const { asked, db } = githubAnswers(404);
  const response = await app(selected(), db).fetch(createRequest({ title: "Past the start", deliverableRepo: "acme/other", ...fields(pin) }));
  expect([response.status, (await response.json() as { error: string }).error]).toEqual([409, "grounding_required"]);
  expect(asked).toEqual([]); expect(await createdRows()).toBe(count);
});
it("selected import fails an item past the initial state alone and does not ask about its repository", async () => {
  const { asked, db } = githubAnswers();
  const response = await app(selected(), db).fetch(createRequest({ tasks: [
    { title: "Past the start", status: "review", deliverableRepo: "acme/review" },
    { title: "Fine", deliverableRepo: "acme/other" },
  ] }, true));
  expect(await response.json()).toMatchObject({ created: 1, failed: 1, errors: [{ index: 0, error: expect.stringMatching(/^grounding_required: /) }] });
  expect(asked).toEqual([askedFor("acme/other")]);
});
it("selected single create answers grounding_required and creates nothing it left unchecked, also when the workflow changes before the create", async () => {
  const workflow = await store.db.workflow.create({ data: { projectId: f.projectId, name: "Custom", isDefault: true, definition: customDefinition } });
  const { db } = githubAnswers();
  // Ahead of any create transaction `checking` becomes a state the initial one leads to, which is no review state.
  const changing = new Proxy(db, { get: (target, property) => property !== "$transaction" ? Reflect.get(target, property) : async (...args: Parameters<typeof target.$transaction>) => {
    await store.db.workflow.update({ where: { id: workflow.id }, data: { definition: { ...customDefinition, transitions: [...customDefinition.transitions, { from: "queued", to: "checking" }] } } });
    return target.$transaction(...args);
  } });
  const response = await app(selected(), changing).fetch(createRequest({ title: "Past the start", status: "checking", deliverableRepo: "acme/unchecked" }));
  expect(response.status).toBe(409);
  expect(await store.db.task.count({ where: { deliverableRepo: "acme/unchecked" } })).toBe(0);
});
it("selected import never creates an item it left out of the repository check, also when the workflow changes meanwhile", async () => {
  const workflow = await store.db.workflow.create({ data: { projectId: f.projectId, name: "Custom", isDefault: true, definition: customDefinition } });
  // While GitHub answers, `checking` becomes a state the initial one leads to, which is no review state.
  const { db } = githubAnswers(200, () => store.db.workflow.update({ where: { id: workflow.id }, data: { definition: { ...customDefinition, transitions: [...customDefinition.transitions, { from: "queued", to: "checking" }] } } }));
  const response = await app(selected(), db).fetch(createRequest({ tasks: [
    { title: "Past the start", status: "checking", deliverableRepo: "acme/unchecked" },
    { title: "Fine", deliverableRepo: "acme/other" },
  ] }, true));
  expect(await response.json()).toMatchObject({ created: 1, failed: 1, errors: [{ index: 0 }] });
  expect(await store.db.task.count({ where: { deliverableRepo: "acme/unchecked" } })).toBe(0);
});

// Both import routes: the legacy creator (no policy) and the Grounding creation router.
const IMPORT_ROUTES = [["legacy", undefined], ["selected", selected]] as const;
const repos = (count: number) => Array.from({ length: count }, (_, index) => ({ title: `Item ${index}`, deliverableRepo: `acme/repo-${index}` }));
describe.each(IMPORT_ROUTES)("%s import", (_route, policy) => {
  const send = (db: PrismaClient, tasks: unknown[]) => { harness.db = store.connect(); return app(policy?.(), db).fetch(createRequest({ tasks }, true)); };

  it.each([
    ["a NUL byte", "bad\u0000ref"],
    ["a lone surrogate", "bad\ud800ref"],
  ])("lets an item with %s in its externalRef fail alone", async (_name, externalRef) => {
    const { asked } = githubAnswers();
    const response = await send(store.db, [
      { title: "Bad", externalRef, deliverableRepo: "acme/other" },
      { title: "Good", externalRef: "good", deliverableRepo: "acme/other" },
      { title: "Plain" },
    ]);
    expect(await response.json()).toMatchObject({ created: 2, failed: 1, errors: [{ index: 0 }], ids: [{ index: 1 }, { index: 2 }] });
    expect(response.status).toBe(201); expect(asked).toHaveLength(1);
  });

  it("reads the externalRefs already taken in its own project only", async () => {
    const other = await store.db.project.create({ data: { teamId: ids.team, name: "Other", slug: randomUUID() } });
    await store.db.task.create({ data: { projectId: other.id, title: "Elsewhere", externalRef: "shared" } });
    const { asked } = githubAnswers();
    const response = await send(store.db, [{ title: "Here", externalRef: "shared", deliverableRepo: "acme/other" }]);
    expect(await response.json()).toMatchObject({ created: 1, skipped: 0 });
    expect(asked).toHaveLength(1);
  });

  it("takes 20 different repositories, whatever the letter case of a repeat", async () => {
    const { asked } = githubAnswers();
    const response = await send(store.db, [...repos(20), { title: "Repeat", deliverableRepo: "ACME/Repo-0" }]);
    expect(await response.json()).toMatchObject({ created: 21, failed: 0 });
    expect(asked).toHaveLength(20);
  });

  it.each([
    ["21 items to insert", repos(21)],
    ["a 21st on an item that would be skipped", [...repos(20), { title: "Stored", externalRef: "old", deliverableRepo: "acme/repo-20" }]],
    ["a 21st on an in-batch repeat of an externalRef", [...repos(20), { title: "First", externalRef: "twice" }, { title: "Repeat", externalRef: "twice", deliverableRepo: "acme/repo-20" }]],
  ])("refuses more than 20 different repositories with %s before asking GitHub", async (_name, tasks) => {
    await store.db.task.create({ data: { projectId: f.projectId, title: "Stored", externalRef: "old" } });
    const count = await createdRows(); const { asked } = githubAnswers();
    const response = await send(store.db, tasks);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "too_many_repositories", message: expect.stringContaining("at most 20 different repositories") });
    expect(asked).toEqual([]); expect(await createdRows()).toBe(count);
  });
});
// A single create answers an externalRef it cannot store as its insert would, before GitHub is asked.
const UNSTORABLE_REFS = [
  ["a NUL byte", "bad\u0000ref", "Request contains a character that cannot be stored (NUL byte)"],
  ["a lone surrogate", "bad\ud800ref", "Request contains a character that cannot be stored (unpaired surrogate character)"],
] as const;
describe.each(IMPORT_ROUTES)("%s single create", (_route, policy) => {
  it.each(UNSTORABLE_REFS)("refuses %s in externalRef without asking GitHub, with and without deliverableRepo", async (_name, externalRef, message) => {
    const count = await createdRows(); const { asked, db } = githubAnswers(500);
    for (const field of [{ deliverableRepo: "acme/other" }, {}]) {
      const response = await app(policy?.(), db).fetch(createRequest({ title: "Bad", externalRef, ...field }));
      expect([response.status, await response.json()]).toEqual([400, { error: "validation_error", message }]);
    }
    // Prisma fails the disconnect of a client whose last query held a lone surrogate.
    await harness.db!.task.count();
    expect(asked).toEqual([]); expect(await createdRows()).toBe(count);
  });
});
// A Grounding import that names a deliverableRepo reads the default workflow ahead of its items; without the field only each item's create does.
it.each([
  ["naming deliverableRepo answers 503 for the whole batch", { deliverableRepo: "acme/other" }, 503, { error: "grounding_verification_unavailable" }],
  ["without it reports an error per item", {}, 422, { created: 0, failed: 2, errors: [{ index: 0, error: "grounding_verification_unavailable" }, { index: 1, error: "grounding_verification_unavailable" }] }],
] as const)("selected import while the default workflow cannot be read, %s", async (_name, field, status, answer) => {
  await store.db.workflow.create({ data: { projectId: f.projectId, name: "Unreadable", isDefault: true, definition: { states: "none" } } });
  const count = await createdRows(); const { asked, db } = githubAnswers();
  const response = await app(selected(), db).fetch(createRequest({ tasks: [{ title: "First", ...field }, { title: "Second" }] }, true));
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject(answer);
  expect(asked).toEqual([]); expect(await createdRows()).toBe(count);
});
it("selected creation without deliverableRepo is unchanged for the agent token and a plain member", async () => {
  const audits = await deliverableAudits(); const { asked } = githubAnswers();
  for (const caller of ["agent token", "team HUMAN_MEMBER"] as const) {
    const auth = await asCaller(caller);
    expect((await app(selected()).fetch(createRequest({ title: `Plain ${caller}` }, false, auth))).status).toBe(201);
    expect((await app(selected()).fetch(createRequest({ tasks: [{ title: `Plain import ${caller}` }] }, true, auth))).status).toBe(201);
  }
  expect(await deliverableAudits()).toBe(audits); expect(asked).toEqual([]);
});

it("N-07 agent reclassify changes display metadata without removing stored protection", async () => {
  await store.db.project.update({ where: { id: f.projectId }, data: { enforcementMode: "OFF" } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null, metadata: { debugFlavor: true } } });
  expect((await app().fetch(new Request("http://localhost/api/tasks/pickup?reclassify=true", { method: "POST", headers: { Authorization: `Bearer ${token}` } }))).status).toBe(200);
  expect((await f.snapshot()).binding!.protected).toBe(true);
  expect((await f.task()).metadata).toMatchObject({ debugFlavor: false });
  expect((await app().fetch(request({}, "start", token, null))).status).toBe(200);
  expect((await app().fetch(request({ status: "review" }))).status).toBe(409);
  await evidence("transition");
  expect((await app().fetch(request({ status: "review" }))).status).toBe(200);
});
it("N-17 force from a human without admin rights is denied", async () => {
  await store.db.teamMember.update({ where: { teamId_userId: { teamId: ids.team, userId: ids.user } }, data: { role: "HUMAN_MEMBER" } });
  expect((await app().fetch(request({ status: "review", force: true, forceReason: "Reason" }, "transition", human))).status).toBe(403);
});
it("direct retry rejects changed payload even when status is already the completed target", async () => {
  await evidence("patch"); expect((await app().fetch(request({ status: "review" }, "patch", human))).status).toBe(200); const before = await snapshot();
  expect((await app().fetch(request({ status: "review", title: "Changed" }, "patch", human))).status).toBe(409); expect(await snapshot()).toEqual(before);
});
it("non-success PATCH can change context atomically while discarding backlog", async () => {
  await evidence("transition"); await store.db.task.update({ where: { id: f.taskId }, data: { status: "backlog", claimedByAgentId: null } });
  expect((await app().fetch(request({ status: "abandoned", description: "Discard reason", labels: [] }, "patch", human, null))).status).toBe(200);
  expect((await f.task()).description).toBe("Discard reason"); expect((await f.snapshot()).attempts[0].state).toBe("SUPERSEDED");
  expect(await store.db.auditLog.count({ where: { taskId: f.taskId, action: "task.labels_changed" } })).toBe(0);
});

it.each(["distinct", "review-lock", "role", "CI"] as const)("direct endpoint retains %s policy", async denial => {
  if (denial === "distinct" || denial === "review-lock") {
    // The lock holder is the work claimant, so only the distinct-reviewer rule refuses it.
    await enterReviewWithLock();
    if (denial === "distinct") await store.db.project.update({ where: { id: f.projectId }, data: { governanceMode: "REQUIRES_DISTINCT_REVIEWER" } });
    else {
      const reviewer = await store.db.agentToken.create({ data: { teamId: ids.team, createdById: ids.user, name: "Other reviewer", tokenHash: randomUUID(), scopes: ["tasks:transition"] } });
      await store.db.task.update({ where: { id: f.taskId }, data: { reviewClaimedByAgentId: reviewer.id } });
    }
    expect((await app().fetch(request({ action: "approve" }, "review"))).status).toBe(403);
  } else {
    await store.db.workflow.create({ data: { projectId: f.projectId, name: "Gated", isDefault: true, definition: { initialState: "open", states: [{ name: "open", label: "Open", terminal: false }, { name: "in_progress", label: "Work", terminal: false }, { name: "review", label: "Review", terminal: false }, { name: "done", label: "Done", terminal: true }], transitions: [{ from: "open", to: "in_progress" }, { from: "in_progress", to: "review", ...(denial === "role" ? { requiredRole: "HUMAN_MEMBER" } : { requires: ["ciGreen"] }) }, { from: "review", to: "done" }] } } });
    if (denial === "CI") await evidence("transition");
    expect((await app().fetch(request({ status: "review" }))).status).toBe(denial === "role" ? 403 : 409);
  }
  expect((await f.snapshot()).operations).toHaveLength(0);
});

it("labels reorder is a full no-op including audit and receipt generation", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { labels: ["bug", "heavy-pick"] } }); await evidence("transition"); const before = await snapshot();
  expect((await app().fetch(request({ labels: ["heavy-pick", "bug"] }, "patch", human, null))).status).toBe(200); expect(await snapshot()).toEqual(before);
});
it("force replay checks current admin rights", async () => {
  const body = { status: "review", force: true, forceReason: "Operator exception" };
  expect((await app().fetch(request(body, "transition", human))).status).toBe(200);
  await store.db.teamMember.update({ where: { teamId_userId: { teamId: ids.team, userId: ids.user } }, data: { role: "HUMAN_MEMBER" } }); const before = await snapshot();
  expect((await app().fetch(request(body, "transition", human))).status).toBe(403); expect(await snapshot()).toEqual(before);
});
it("nonpositive PATCH cannot link a foreign PR alongside a status disposition", async () => {
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "backlog", claimedByAgentId: null } }); const before = await snapshot();
  const response = await app().fetch(request({ status: "abandoned", prUrl: "https://github.com/foreign/repo/pull/2" }, "patch", human, null));
  expect([response.status, (await response.json() as { error: string }).error]).toEqual([400, "cross_repo_pr_rejected"]); expect(await snapshot()).toEqual(before);
});

// Observe a real PostgreSQL parent-lock wait inside the intended transaction,
// after its Serializable snapshot exists. The proxy only schedules that wait.
async function queuedAuthority(kind: "issue" | "upload" | "complete" | "patch" | "create" | "create-deliverable" | "release", revocation: "team-remove" | "team-demote" | "project-demote" | "token-scopes" | "token-revoke" | "token-expire") {
  const isAgent = revocation.startsWith("token"); const auth = isAgent ? token : human;
  if (revocation === "project-demote") {
    await store.db.teamMember.delete({ where: { teamId_userId: { teamId: ids.team, userId: ids.user } } });
    await store.db.projectMember.create({ data: { projectId: f.projectId, userId: ids.user, invitedById: ids.user, role: "PROJECT_CONTRIBUTOR" } });
  }
  const prepared = kind === "complete" || kind === "upload" ? await evidence("transition", "review", auth) : null;
  const waiting = store.connect(); const blocker = store.connect(); const observer = store.connect();
  const { barrier } = await import("../helpers/grounding-postgres.js");
  const entered = barrier(); const held = barrier(); let txCount = 0; let waitingPid = 0; let blockingPid = 0;
  const target = kind === "complete" ? 3 : kind === "create" || kind === "create-deliverable" || kind === "release" ? 1 : 2;
  const scheduled = new Proxy(waiting, { get(client, property) {
    if (property === "$transaction") return (run: (db: import("@prisma/client").Prisma.TransactionClient) => Promise<unknown>, options: unknown) => client.$transaction(async tx => {
      txCount++;
      if (txCount === target) {
        const [pid] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`; waitingPid = pid!.pid;
        await entered.wait();
      }
      return run(tx);
    }, options as object);
    const value = Reflect.get(client, property); return typeof value === "function" ? value.bind(client) : value;
  } });
  const { GroundingAttemptsService } = await import("../../src/services/grounding-attempts.js");
  const attempts = new GroundingAttemptsService({ db: scheduled, config: { audience: "consumer.test", trust: () => f.issuer.trust }, now: () => f.now, headProvider: f.headProvider });
  const scope = { projectIds: new Set([f.projectId]), repos: new Set<string>() };
  const a = createApp("", attempts, { db: scheduled, service: f.make(scheduled), scope, remoteGuard: createGroundingRemoteTargetGuard({ db: scheduled, scope }), ...(kind === "create" || kind === "create-deliverable" ? { creationPolicy: selected() } : {}) });
  const before = await snapshot(); const count = await store.db.task.count();
  const req = kind === "release" ? request({}, "release", token, null) : kind === "issue" ? request({ version: 1, endpoint: "transition", target: "review" }, "grounding-attempts/direct", auth, null)
    : kind === "upload" ? request({ session, receipt: prepared!.receipt }, `grounding-attempts/${prepared!.challenge.attemptId}/receipt`, auth, null)
      : kind === "patch" ? request(isAgent ? { branchName: "after revoke" } : { description: "after revoke" }, "patch", auth, null)
        : kind === "create" ? createRequest({ title: "After revoke" }, false, auth) : kind === "create-deliverable" ? createRequest({ title: "After revoke", deliverableRepo: "acme/other" }, false, auth) : request({ status: "review" }, "transition", auth);
  if (kind === "release") harness.db = scheduled;
  const pending = Promise.resolve(a.fetch(req));
  await Promise.race([entered.reached, pending.then(async response => { throw new Error(`Request returned before the scheduled transaction: ${response.status} ${await response.clone().text()}`); })]);
  const holding = blocker.$transaction(async tx => {
    const [pid] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM projects WHERE id = ${f.projectId} FOR UPDATE`; blockingPid = pid!.pid; await held.wait();
  }, { timeout: 15000 });
  await held.reached; entered.release();
  try {
    const deadline = Date.now() + 5000; let blocked = false;
    do { const [row] = await observer.$queryRaw<{ blocked: boolean }[]>`SELECT ${blockingPid}::int = ANY(pg_blocking_pids(${waitingPid}::int)) AS blocked`; blocked = row?.blocked ?? false; if (blocked) break; } while (Date.now() < deadline);
    expect(blocked).toBe(true);
    if (revocation === "team-remove") await observer.teamMember.delete({ where: { teamId_userId: { teamId: ids.team, userId: ids.user } } });
    else if (revocation === "team-demote") await observer.teamMember.update({ where: { teamId_userId: { teamId: ids.team, userId: ids.user } }, data: { role: "HUMAN_MEMBER" } });
    else if (revocation === "project-demote") await observer.projectMember.update({ where: { projectId_userId: { projectId: f.projectId, userId: ids.user } }, data: { role: "PROJECT_VIEWER" } });
    else await observer.agentToken.update({ where: { id: ids.agent }, data: revocation === "token-scopes" ? { scopes: [] } : revocation === "token-revoke" ? { revokedAt: new Date() } : { expiresAt: new Date(Date.now() - 1000) } });
  } finally { held.release(); await holding; }
  const response = await pending;
  harness.db = store.db;
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(403);
  expect(await snapshot()).toEqual(before); expect(await store.db.task.count()).toBe(count);
  return response;
}
// The admin check on deliverableRepo is a separate read under the lock: demoting the team ADMIN to a member while the
// create waits keeps the write grant, so only that check can refuse it.
it("queued create naming deliverableRepo rechecks a demoted admin under the lock and keeps the refusal text", async () => {
  githubAnswers();
  const response = await queuedAuthority("create-deliverable", "team-demote");
  expect(await response.json()).toEqual({ error: "forbidden", message: "Only project admins may set deliverableRepo" });
}, 20000);
it.each(["issue", "upload", "complete", "patch", "create"] as const)("queued %s rechecks a removed human grant", async kind => { await queuedAuthority(kind, "team-remove"); }, 20000);
it.each(["token-scopes", "token-revoke", "token-expire", "project-demote"] as const)("queued completion rechecks %s", async revoke => { await queuedAuthority("complete", revoke); }, 20000);

it("queued legacy release rechecks a revoked agent token", async () => { await queuedAuthority("release", "token-revoke"); }, 20000);

const NO_LOCK = { error: "forbidden", message: "An agent approves or requests changes only while it holds the review claim on this task. Take the review claim first (POST /tasks/:id/review/claim), then send the request again" };
const MODES = ["AUTONOMOUS", "AWAITS_CONFIRMATION", "REQUIRES_DISTINCT_REVIEWER"] as const;
/** The review endpoint's two actions, and the direct attempt issued for each. */
const REVIEW_CALLS = [
  { call: "approve", path: "review", body: { action: "approve", comment: "Reviewed" } },
  { call: "request_changes", path: "review", body: { action: "request_changes", comment: "Needs work" } },
  { call: "the approval attempt", path: "grounding-attempts/direct", body: { version: 1, endpoint: "review", target: "done" } },
  { call: "the request-changes attempt", path: "grounding-attempts/direct", body: { version: 1, endpoint: "review", target: "in_progress" } },
] as const;
async function otherReviewer() {
  return (await store.db.agentToken.create({ data: { teamId: ids.team, createdById: ids.user, name: "Other reviewer", tokenHash: randomUUID(), scopes: ["tasks:transition"] } })).id;
}
/** An enrolled task whose work claimant is the fixture's agent, in review unless `row` says otherwise. */
async function enrolledInReview(mode: typeof MODES[number], lockHolder: string | null, row: { status?: string; reviewClaimedByUserId?: string } = {}) {
  await store.db.project.update({ where: { id: f.projectId }, data: { governanceMode: mode } });
  await store.db.task.update({ where: { id: f.taskId }, data: { status: "review", reviewClaimedByAgentId: lockHolder, reviewClaimedAt: lockHolder || row.reviewClaimedByUserId ? new Date() : null, ...row } });
}
/** The ways an agent can lack the lock; `other` is another agent's token. */
const WITHOUT_LOCK: Record<string, (other: string) => { lock?: string; row?: { status?: string; reviewClaimedByUserId?: string } }> = {
  "its own work claim only": () => ({}),
  "the lock held by another agent": other => ({ lock: other }),
  "the lock held by the human who created its token": () => ({ row: { reviewClaimedByUserId: ids.user } }),
  "no lock on a task outside review": () => ({ row: { status: "in_progress" } }),
};

describe.each(MODES)("an enrolled task under %s", mode => {
  it.each(REVIEW_CALLS.flatMap(call => Object.keys(WITHOUT_LOCK).map(claims => ({ ...call, claims }))))("$call by an agent with $claims: 403 names the next step, nothing written", async ({ path, body, claims }) => {
    const { lock, row } = WITHOUT_LOCK[claims](await otherReviewer());
    await enrolledInReview(mode, lock ?? null, row);
    const before = await snapshot();
    const response = await app().fetch(request(body, path));
    expect({ status: response.status, body: await response.json() }).toEqual({ status: 403, body: NO_LOCK });
    expect(await snapshot()).toEqual(before);
  });

  const distinct = mode === "REQUIRES_DISTINCT_REVIEWER";
  it.each(REVIEW_CALLS.filter(call => call.path !== "review"))("$call by a human keeps its status and error code", async ({ body }) => {
    await enrolledInReview(mode, null);
    const unlocked = await app().fetch(request(body, "grounding-attempts/direct", human, null));
    // A request for changes is no success, so no attempt is issued for it: bad_state once the gate lets the human through.
    const through = body.target === "done" ? 201 : 409;
    expect(unlocked.status).toBe(distinct ? 403 : through);
    // The text is the one the task router answers for the same review.
    if (distinct) expect(await unlocked.json()).toEqual({ error: "forbidden", message: expect.stringContaining("nobody holds the review lock on this task. Take it with POST /tasks/:id/review/claim") });
    await enrolledInReview(mode, await otherReviewer());
    const locked = await app().fetch(request(body, "grounding-attempts/direct", human, null));
    expect({ status: locked.status, body: await locked.json() }).toEqual({ status: 409, body: { error: "bad_state" } });
  });
});

it("a direct approval attempt is refused at upload and completion once the agent's review lock is gone", async () => {
  await enterReviewWithLock();
  const issued = await app().fetch(request({ version: 1, endpoint: "review", target: "done" }, "grounding-attempts/direct"));
  expect(issued.status, JSON.stringify(await issued.clone().json())).toBe(201);
  const challenge = await issued.json() as GroundingChallenge;
  const receipt = f.issuer.receipt(challenge);
  await store.db.task.update({ where: { id: f.taskId }, data: { reviewClaimedByAgentId: null, reviewClaimedAt: null } });
  const before = await snapshot();
  for (const call of [request({ session, receipt }, `grounding-attempts/${challenge.attemptId}/receipt`), request({ action: "approve" }, "review")]) {
    const response = await app().fetch(call);
    expect({ status: response.status, body: await response.json() }).toEqual({ status: 403, body: NO_LOCK });
  }
  expect(await snapshot()).toEqual(before);
});
