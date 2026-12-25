/**
 * The data repairs that run after the schema sync.
 *
 * `prisma/clear-terminal-claims.sql` clears the
 * work claim and the review claim of every task whose status is a terminal
 * state of its own effective workflow (pinned workflow, else the project's
 * default row, else the built-in one), and nothing else. The production
 * one-shot (`Dockerfile.migrate`) and `npm run db:push` run it after the
 * schema sync on every deploy, so it has to be idempotent and has to survive a
 * task that a Grounding hold refuses to write.
 *
 * `prisma/record-work-claimants.sql` runs right before it, under the same
 * demands, and puts the holders of live work claims on `Task.workActors`.
 *
 * Each file runs through `prisma db execute`, the way the deploy runs it, against
 * the isolated schema of the test database.
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, beforeEach, describe, it, expect } from "vitest";
import { defaultWorkflowDefinition, type WorkflowDefinitionShape } from "../../src/services/default-workflow.js";
import { groundingPostgres } from "../helpers/grounding-postgres.js";

const QA_DEFINITION: WorkflowDefinitionShape = {
  initialState: "open",
  states: [
    { name: "open", label: "Open", terminal: false },
    { name: "build", label: "Build", terminal: false },
    { name: "qa", label: "QA", terminal: false },
    { name: "shipped", label: "Shipped", terminal: true },
  ],
  transitions: [
    { from: "open", to: "build" },
    { from: "build", to: "qa" },
    { from: "qa", to: "shipped" },
  ],
};
const DONE_IS_WORK_DEFINITION: WorkflowDefinitionShape = {
  initialState: "open",
  states: [
    { name: "open", label: "Open", terminal: false },
    { name: "build", label: "Build", terminal: false },
    { name: "done", label: "Done", terminal: false },
    { name: "shipped", label: "Shipped", terminal: true },
  ],
  transitions: [
    { from: "open", to: "build" },
    { from: "build", to: "done" },
    { from: "done", to: "shipped" },
  ],
};
const UNREADABLE_DEFINITION = { initialState: "open", states: "not-a-list", transitions: [] };

let store: Awaited<ReturnType<typeof groundingPostgres>>;
let db: PrismaClient;
let userId: string;
let teamId: string;
let agentId: string;

beforeAll(async () => {
  store = await groundingPostgres();
  db = store.db;
}, 60000);

afterAll(async () => {
  if (store) await store.close();
});

beforeEach(async () => {
  // Fresh rows per test; the schema is shared, so the repair is judged on
  // the tasks each test creates.
  userId = randomUUID();
  await db.user.create({ data: { id: userId, login: `u-${userId}` } });
  teamId = randomUUID();
  await db.team.create({ data: { id: teamId, name: "Repair", slug: randomUUID() } });
  agentId = randomUUID();
  await db.agentToken.create({
    data: { id: agentId, teamId, createdById: userId, name: `agent-${agentId.slice(0, 8)}`, tokenHash: agentId, scopes: ["tasks:read"] },
  });
});

function runRepair(script = "clear-terminal-claims.sql"): string {
  return execFileSync(
    process.execPath,
    [resolve("../node_modules/prisma/build/index.js"), "db", "execute", "--schema", "prisma/schema.prisma", "--file", `prisma/${script}`],
    { env: { ...process.env, DATABASE_URL: store.datasourceUrl }, stdio: "pipe", timeout: 30000, encoding: "utf8" },
  );
}

async function project() {
  const id = randomUUID();
  await db.project.create({ data: { id, teamId, name: `P-${id.slice(0, 8)}`, slug: randomUUID() } });
  return id;
}
async function workflow(projectId: string, definition: unknown, isDefault = false) {
  const id = randomUUID();
  await db.workflow.create({ data: { id, projectId, name: `W-${id.slice(0, 8)}`, definition: definition as never, isDefault } });
  return id;
}

const CLAIMED = (when: Date) => ({
  claimedByUserId: userId,
  claimedAt: when,
  reviewClaimedByAgentId: agentId,
  reviewClaimedAt: when,
});
async function task(projectId: string, status: string, overrides: Record<string, unknown> = {}) {
  const id = randomUUID();
  await db.task.create({ data: { id, projectId, title: `T-${id.slice(0, 8)}`, status, ...overrides } });
  return id;
}
const row = (id: string) => db.task.findUniqueOrThrow({ where: { id } });
const claims = async (id: string) => {
  const t = await row(id);
  return [t.claimedByUserId, t.claimedByAgentId, t.claimedAt, t.reviewClaimedByUserId, t.reviewClaimedByAgentId, t.reviewClaimedAt];
};
const cleared = [null, null, null, null, null, null];

describe("clear-terminal-claims.sql", { timeout: 60000 }, () => {
  const when = new Date("2026-01-01T00:00:00Z");

  it("clears both claims of a task in the built-in terminal state and keeps a task in a work or review state", async () => {
    const p = await project();
    const done = await task(p, "done", CLAIMED(when));
    const working = await task(p, "in_progress", CLAIMED(when));
    const reviewing = await task(p, "review", CLAIMED(when));
    runRepair();
    expect(await claims(done)).toEqual(cleared);
    expect((await row(working)).claimedByUserId).toBe(userId);
    expect((await row(reviewing)).reviewClaimedByAgentId).toBe(agentId);
  });

  it("clears the work claim of an agent holder as well as a human one", async () => {
    const p = await project();
    const agentHeld = await task(p, "done", { claimedByAgentId: agentId, claimedAt: when });
    runRepair();
    expect(await claims(agentHeld)).toEqual(cleared);
  });

  it("selects a finished task by any one claim column: a review claim alone, a work claim by user without a timestamp, a review claim by user alone", async () => {
    const p = await project();
    const reviewOnly = await task(p, "done", { reviewClaimedByAgentId: agentId, reviewClaimedAt: when });
    const userWithoutTimestamp = await task(p, "done", { claimedByUserId: userId });
    const reviewUserOnly = await task(p, "done", { reviewClaimedByUserId: userId });
    const reviewAgentOnly = await task(p, "done", { reviewClaimedByAgentId: agentId });
    const reviewTimestampOnly = await task(p, "done", { reviewClaimedAt: when });
    const agentWithoutTimestamp = await task(p, "done", { claimedByAgentId: agentId });
    const workTimestampOnly = await task(p, "done", { claimedAt: when });
    runRepair();
    for (const id of [reviewOnly, userWithoutTimestamp, reviewUserOnly, reviewAgentOnly, reviewTimestampOnly, agentWithoutTimestamp, workTimestampOnly]) {
      expect(await claims(id)).toEqual(cleared);
    }
  });

  it("judges a task by the project's default workflow: `shipped` is terminal there, `done` is not", async () => {
    const p = await project();
    await workflow(p, QA_DEFINITION, true);
    const shipped = await task(p, "shipped", CLAIMED(when));
    const done = await task(p, "done", CLAIMED(when));
    const qa = await task(p, "qa", CLAIMED(when));
    runRepair();
    expect(await claims(shipped)).toEqual(cleared);
    expect((await row(done)).claimedByUserId).toBe(userId);
    expect((await row(qa)).reviewClaimedByAgentId).toBe(agentId);
  });

  it("judges a pinned task by its pinned workflow, not by the project default", async () => {
    const p = await project();
    await workflow(p, QA_DEFINITION, true);
    const pinned = await workflow(p, DONE_IS_WORK_DEFINITION);
    const doneInPinned = await task(p, "done", { workflowId: pinned, ...CLAIMED(when) });
    const shippedInPinned = await task(p, "shipped", { workflowId: pinned, ...CLAIMED(when) });
    runRepair();
    expect((await row(doneInPinned)).claimedByUserId).toBe(userId);
    expect(await claims(shippedInPinned)).toEqual(cleared);
  });

  it("clears a pinned task in a state that is terminal only in its pinned workflow", async () => {
    const p = await project();
    await workflow(p, QA_DEFINITION, true);
    const builtinLike = await workflow(p, defaultWorkflowDefinition());
    const done = await task(p, "done", { workflowId: builtinLike, ...CLAIMED(when) });
    runRepair();
    expect(await claims(done)).toEqual(cleared);
  });

  it("judges a stored definition it cannot read by the built-in states", async () => {
    const p = await project();
    await workflow(p, UNREADABLE_DEFINITION, true);
    const done = await task(p, "done", CLAIMED(when));
    const shipped = await task(p, "shipped", CLAIMED(when));
    runRepair();
    expect(await claims(done)).toEqual(cleared);
    expect((await row(shipped)).claimedByUserId).toBe(userId);
  });

  it("judges a pinned task whose own definition cannot be read by the built-in states, not by the project default", async () => {
    const p = await project();
    await workflow(p, QA_DEFINITION, true);
    const unreadablePin = await workflow(p, UNREADABLE_DEFINITION);
    const done = await task(p, "done", { workflowId: unreadablePin, ...CLAIMED(when) });
    const shipped = await task(p, "shipped", { workflowId: unreadablePin, ...CLAIMED(when) });
    runRepair();
    expect(await claims(done)).toEqual(cleared);
    expect((await row(shipped)).claimedByUserId).toBe(userId);
  });

  it("reads the oldest default row of a project when it has more than one", async () => {
    const p = await project();
    await db.workflow.create({
      data: { projectId: p, name: "older", definition: QA_DEFINITION as never, isDefault: true, createdAt: new Date("2026-01-01T00:00:00Z") },
    });
    await db.workflow.create({
      data: { projectId: p, name: "newer", definition: defaultWorkflowDefinition() as never, isDefault: true, createdAt: new Date("2026-02-01T00:00:00Z") },
    });
    // `done` is terminal in the newer (built-in) row only.
    const done = await task(p, "done", CLAIMED(when));
    runRepair();
    expect((await row(done)).claimedByUserId).toBe(userId);
  });

  it("breaks a tie on the creation time of two default rows by id, like the app does", async () => {
    const p = await project();
    const sameTime = new Date("2026-01-01T00:00:00Z");
    const [smallerId, largerId] = [randomUUID(), randomUUID()].sort();
    // The row with the larger id is inserted first; the smaller id wins.
    await db.workflow.create({
      data: { id: largerId, projectId: p, name: "larger", definition: defaultWorkflowDefinition() as never, isDefault: true, createdAt: sameTime },
    });
    await db.workflow.create({
      data: { id: smallerId, projectId: p, name: "smaller", definition: QA_DEFINITION as never, isDefault: true, createdAt: sameTime },
    });
    // `done` is terminal in the larger-id (built-in) row only, `shipped` in the smaller-id one.
    const done = await task(p, "done", CLAIMED(when));
    const shipped = await task(p, "shipped", CLAIMED(when));
    runRepair();
    expect((await row(done)).claimedByUserId).toBe(userId);
    expect(await claims(shipped)).toEqual(cleared);
  });

  it("leaves a backlog task alone even when a workflow marks a state of that name terminal", async () => {
    const p = await project();
    await workflow(
      p,
      { ...QA_DEFINITION, states: [...QA_DEFINITION.states, { name: "backlog", label: "Backlog", terminal: true }] },
      true,
    );
    const backlog = await task(p, "backlog", CLAIMED(when));
    runRepair();
    expect((await row(backlog)).claimedByUserId).toBe(userId);
  });

  it("writes only the claim columns and is idempotent", async () => {
    const p = await project();
    const done = await task(p, "done", CLAIMED(when));
    const before = await row(done);
    runRepair();
    const afterFirst = await row(done);
    expect(afterFirst).toMatchObject({ status: "done", statusVersion: before.statusVersion, title: before.title });
    expect(afterFirst.updatedAt).toEqual(before.updatedAt);

    const output = runRepair();
    expect(output).toBeDefined();
    expect(await row(done)).toEqual(afterFirst);
  });

  it("skips a task a Grounding hold refuses to write and still clears the others", async () => {
    const p = await project();
    const held = await task(p, "done", CLAIMED(when));
    const free = await task(p, "done", CLAIMED(when));
    await db.groundingMigrationState.create({ data: { taskId: held, projectId: p, held: true, revision: 1 } });
    expect(() => runRepair()).not.toThrow();
    expect((await row(held)).claimedByUserId).toBe(userId);
    expect(await claims(free)).toEqual(cleared);

    // Once the hold is lifted the next run picks the task up.
    await db.groundingMigrationState.update({ where: { taskId: held }, data: { held: false } });
    runRepair();
    expect(await claims(held)).toEqual(cleared);
  });
});

describe("record-work-claimants.sql", { timeout: 60000 }, () => {
  const SCRIPT = "record-work-claimants.sql";
  const when = new Date("2026-01-01T00:00:00Z");
  const AGENT = () => `agent:${agentId}`;
  const USER = () => `user:${userId}`;

  it("adds the missing holder of a live work claim, writes nothing else, and changes nothing on a second run", async () => {
    const p = await project();
    const cases = [
      { name: "an agent claim", seed: { claimedByAgentId: agentId, claimedAt: when }, expected: [AGENT()] },
      { name: "a user claim", seed: { claimedByUserId: userId, claimedAt: when }, expected: [USER()] },
      { name: "a claimant already listed", seed: { claimedByAgentId: agentId, workActors: [AGENT(), "user:earlier"] }, expected: [AGENT(), "user:earlier"] },
      { name: "a list with another entry", seed: { claimedByAgentId: agentId, workActors: ["user:earlier"] }, expected: ["user:earlier", AGENT()] },
      { name: "a review claim is no work claim", seed: { status: "review", reviewClaimedByUserId: userId }, expected: [] },
      { name: "an unclaimed task", seed: { status: "open" }, expected: [] },
      { name: "an unclaimed task with a list", seed: { status: "open", workActors: ["user:earlier"] }, expected: ["user:earlier"] },
    ];
    const seeded = [];
    for (const { name, seed, expected } of cases) {
      const before = await row(await task(p, "in_progress", seed));
      seeded.push({ name, before, expected });
    }
    for (const run of ["first run", "second run"]) {
      runRepair(SCRIPT);
      for (const { name, before, expected } of seeded) {
        expect(await row(before.id), `${name}, ${run}`).toEqual({ ...before, workActors: expected });
      }
    }
  });

  it("skips a task a Grounding hold refuses to write and still records the others", async () => {
    const p = await project();
    const claimed = { claimedByAgentId: agentId, claimedAt: when };
    const held = await task(p, "in_progress", claimed);
    const free = await task(p, "in_progress", claimed);
    await db.groundingMigrationState.create({ data: { taskId: held, projectId: p, held: true, revision: 1 } });
    expect(() => runRepair(SCRIPT)).not.toThrow();
    expect((await row(held)).workActors).toEqual([]);
    expect((await row(free)).workActors).toEqual([AGENT()]);

    // Once the hold is lifted the next run picks the task up.
    await db.groundingMigrationState.update({ where: { taskId: held }, data: { held: false } });
    runRepair(SCRIPT);
    expect((await row(held)).workActors).toEqual([AGENT()]);
  });
});
