/**
 * DB-backed: an agent holds at most one active claim, work or review,
 * whichever of POST /tasks/:id/start, /transition, /claim and /review/claim
 * takes it and however close together two requests arrive.
 *
 * A file of its own: the parity table sends one request at a time over one
 * connection and never /claim, the race needs several connections and repeated
 * rounds.
 *
 * Access checks, workflow resolution and the claim transaction run for real;
 * only the outer boundaries (audit, signals, the grounding ledger) are
 * replaced.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";
import { groundingPostgres } from "../helpers/grounding-postgres.js";

const shared = vi.hoisted(() => ({ db: undefined as PrismaClient | undefined }));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, key) => {
        if (!shared.db) throw new Error("test database not connected");
        const value = Reflect.get(shared.db, key);
        return typeof value === "function" ? value.bind(shared.db) : value;
      },
    },
  ),
}));
vi.mock("../../src/services/audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/audit.js")>()),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/task-signal.js", () => ({
  emitTaskAvailableSignal: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/grounding-client.js", () => ({
  getGroundingClient: () => ({
    start: async () => ({ sessionId: "session", sessionState: {} }),
    getLedgerSummary: async () => ({ entryCount: 0 }),
  }),
}));

import { taskRouter } from "../../src/routes/tasks.js";

/** Rounds per row. Enough for every row to fail without the recheck, small enough to stay in seconds. */
const ROUNDS = 8;
/**
 * Other tasks in the table while the races run. On a nearly empty table the
 * database reads all of it for any lookup, so two claim transactions collide
 * even where neither asked about the other's claim.
 */
const OTHER_TASKS = 5000;
const SCOPES = ["tasks:read", "tasks:claim", "tasks:transition"];

/** `start-review` is POST /start on a task in review, which takes the review lock. */
type Route = "start" | "transition" | "claim" | "review/claim" | "start-review";
const takesReview = (route: Route) => route === "review/claim" || route === "start-review";
type Agent = Extract<Actor, { type: "agent" }>;
type Answer = { status: number; body: { error?: string; message?: string; activeClaim?: unknown } };

let store: Awaited<ReturnType<typeof groundingPostgres>>;
let db: PrismaClient;
let teamId: string;
let userId: string;
let projects: [string, string];

beforeAll(async () => {
  store = await groundingPostgres();
  // Several connections: with one, the two requests of a round would queue for it.
  db = store.connect(10);
  shared.db = db;
  userId = randomUUID();
  await db.user.create({ data: { id: userId, login: `admin-${userId}` } });
  teamId = randomUUID();
  await db.team.create({ data: { id: teamId, name: "Race", slug: randomUUID() } });
  await db.teamMember.create({ data: { teamId, userId, role: "ADMIN" } });
  const newProject = async () => {
    const id = randomUUID();
    await db.project.create({
      data: { id, teamId, name: "Race", slug: randomUUID(), governanceMode: "AWAITS_CONFIRMATION" },
    });
    return id;
  };
  projects = [await newProject(), await newProject()];
}, 60000);

afterAll(async () => {
  if (store) await store.close();
});

async function newAgent(): Promise<Agent> {
  const tokenId = randomUUID();
  await db.agentToken.create({ data: { id: tokenId, teamId, createdById: userId, name: tokenId, tokenHash: tokenId, scopes: SCOPES } });
  return { type: "agent", tokenId, teamId, userId, scopes: SCOPES };
}

async function newTask(projectId: string, status = "open") {
  const id = randomUUID();
  await db.task.create({
    data: { id, projectId, title: "Add the export button", description: "d", status, createdByUserId: userId },
  });
  return id;
}

/** A task the route can claim: in review for the two review routes, open otherwise. */
const newTaskFor = (route: Route, projectId: string) => newTask(projectId, takesReview(route) ? "review" : "open");

const readTask = (id: string) => db.task.findUniqueOrThrow({ where: { id } });

/** Enrolls a task in grounding with one active attempt. */
async function enroll(taskId: string, projectId: string) {
  await db.groundingCohort.create({ data: { taskId, projectId, mode: "EXTERNAL_V1", protected: true, provenance: "test" } });
  await db.groundingBinding.create({
    data: {
      taskId, projectId, audience: "consumer.test", subjectMode: "TASK_SPEC",
      policyId: "grounding-receipt/v1", policyRevision: "1", policySha256: "a".repeat(64),
    },
  });
  const attemptId = randomUUID();
  await db.groundingAttempt.create({
    data: {
      id: attemptId, taskId, contextRevision: 1, contextDigest: "a".repeat(64), contextBytes: Buffer.from("context"),
      target: { action: "finish" }, intent: "finish", nonce: randomUUID(), actorType: "agent", actorId: "race",
      createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
    },
  });
  await db.groundingBinding.update({ where: { taskId }, data: { activeAttemptId: attemptId, contextDigest: "a".repeat(64) } });
}

/** A task's grounding context and the audit rows that name the task. */
const contextAndAudit = async (taskId: string) => ({
  binding: await db.groundingBinding.findUnique({ where: { taskId } }),
  attempts: await db.groundingAttempt.findMany({ where: { taskId } }),
  audit: await db.auditLog.findMany({ where: { payload: { path: ["taskIds"], array_contains: [taskId] } } }),
});

async function send(actor: Actor, route: Route, taskId: string): Promise<Answer> {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    c.set("groundingRemoteTargetGuard", null);
    await next();
  });
  app.route("/", taskRouter);
  const res = await app.request(`/tasks/${taskId}/${route === "start-review" ? "start" : route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(route === "transition" ? { status: "in_progress" } : {}),
  });
  return { status: res.status, body: (await res.json()) as Answer["body"] };
}

const alreadyClaimed = (taskId: string, role: "author" | "reviewer" = "author") => ({
  status: 409,
  body: {
    error: "already_claimed",
    message: "You already hold an active claim. Call task_finish or task_abandon on it before starting another. A caller without write access to its project hands it back with POST /api/tasks/:id/release (work claim) or /review/release (review claim).",
    activeClaim: { taskId, title: "Add the export button", role },
  },
});

const PAIRS: [Route, Route][] = [
  ["start", "start"],
  ["transition", "transition"],
  ["claim", "claim"],
  ["start", "transition"],
  ["start", "claim"],
  ["claim", "transition"],
  ["review/claim", "review/claim"],
  ["start-review", "start-review"],
  ["review/claim", "start-review"],
  ["review/claim", "start"],
  ["start-review", "start"],
];
const RACES = PAIRS.flatMap(([first, second]) => [
  { first, second, apart: false, where: "one project" },
  { first, second, apart: true, where: "two projects" },
]);

describe("two claims of one agent at the same moment", () => {
  let otherProject = "";

  beforeAll(async () => {
    otherProject = randomUUID();
    await db.project.create({ data: { id: otherProject, teamId, name: "Other", slug: randomUUID() } });
    await db.task.createMany({
      data: Array.from({ length: OTHER_TASKS }, () => ({
        id: randomUUID(), projectId: otherProject, title: "Other", status: "open", createdByUserId: userId,
      })),
    });
    await db.$executeRawUnsafe("ANALYZE tasks");
  }, 60000);

  afterAll(async () => {
    await db.task.deleteMany({ where: { projectId: otherProject } });
    await db.project.delete({ where: { id: otherProject } });
    await db.$executeRawUnsafe("VACUUM ANALYZE tasks");
  }, 60000);

  // The rows in one project run on enrolled tasks: the project lock makes the
  // second transaction meet the claim there, so a refusal that reported a
  // change would end the loser's attempt.
  it.each(RACES)("/$first and /$second in $where leave one claim", async ({ first, second, apart }) => {
    const broken: unknown[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const agent = await newAgent();
      const tasks = [await newTaskFor(first, projects[0]), await newTaskFor(second, projects[apart ? 1 : 0])] as const;
      if (!apart) for (const task of tasks) await enroll(task, projects[0]);
      const before = [await readTask(tasks[0]), await readTask(tasks[1])] as const;
      const contextBefore = [await contextAndAudit(tasks[0]), await contextAndAudit(tasks[1])] as const;
      const answers = await Promise.all([send(agent, first, tasks[0]), send(agent, second, tasks[1])]);

      const claims = await db.task.count({
        where: { OR: [{ claimedByAgentId: agent.tokenId }, { reviewClaimedByAgentId: agent.tokenId }] },
      });
      const winner = answers[0].status === 200 ? 0 : 1;
      const loser = winner === 0 ? 1 : 0;
      if (claims !== 1 || answers[winner].status !== 200 || answers[loser].status !== 409) {
        broken.push({ round, claims, answers: answers.map((answer) => [answer.status, answer.body.error]) });
        continue;
      }
      const refusal = alreadyClaimed(tasks[winner], takesReview(winner === 0 ? first : second) ? "reviewer" : "author");
      // The database may report a conflict before the recheck can see the
      // winner; a repeat then answers with the rule.
      if (answers[loser].body.error !== "claim_write_conflict") {
        expect(answers[loser]).toEqual(refusal);
      }
      expect(await readTask(tasks[loser])).toEqual(before[loser]);
      expect(await contextAndAudit(tasks[loser])).toEqual(contextBefore[loser]);
      expect(await send(agent, loser === 0 ? first : second, tasks[loser])).toEqual(refusal);
      expect(await readTask(tasks[loser])).toEqual(before[loser]);
      expect(await contextAndAudit(tasks[loser])).toEqual(contextBefore[loser]);
    }
    expect(broken).toEqual([]);
  }, 30000);
});

describe("two claims of two agents at the same moment", () => {
  it.each(RACES)("/$first and /$second in $where both succeed", async ({ first, second, apart }) => {
    const refused: unknown[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const agents = [await newAgent(), await newAgent()] as const;
      const tasks = [await newTaskFor(first, projects[0]), await newTaskFor(second, projects[apart ? 1 : 0])] as const;
      const answers = await Promise.all([send(agents[0], first, tasks[0]), send(agents[1], second, tasks[1])]);
      if (answers.some((answer) => answer.status !== 200)) {
        refused.push({ round, answers: answers.map((answer) => [answer.status, answer.body.error]) });
      }
    }
    expect(refused).toEqual([]);
  }, 30000);
});

/** What the caller holds before it asks for a task. */
interface Held {
  name: string;
  /** A claim on another task: its work, or its review. */
  other?: "work" | "review";
  /** The work claim on the task asked for. */
  own?: boolean;
  backlog?: boolean;
  human?: boolean;
  /** The answer of /claim: the refusal by the rule, or another code and error. */
  claim: "rule" | { status: number; error?: string };
}

const HELD: Held[] = [
  { name: "a work claim on another task", other: "work", claim: "rule" },
  { name: "a review claim on another task", other: "review", claim: "rule" },
  { name: "another claim, asking for a backlog task", other: "work", backlog: true, claim: "rule" },
  { name: "both work claims from before the rule", other: "work", own: true, claim: "rule" },
  { name: "the claim on the task itself", own: true, claim: { status: 409, error: "conflict" } },
  { name: "a work claim on another task, as a human", other: "work", human: true, claim: { status: 200 } },
];

describe("POST /tasks/:id/claim by a caller that holds a claim", () => {
  it.each(HELD)("$name", async ({ other, own, backlog, human, claim }) => {
    const agent = await newAgent();
    const actor: Actor = human ? { type: "human", userId, teamId } : agent;
    const holder = human ? { claimedByUserId: userId } : { claimedByAgentId: agent.tokenId };
    let otherTask = "";
    if (other) {
      otherTask = await newTask(projects[1]);
      await db.task.update({
        where: { id: otherTask },
        data: other === "work" ? { status: "in_progress", ...holder } : { status: "review", reviewClaimedByAgentId: agent.tokenId },
      });
    }
    const taskId = await newTask(projects[0]);
    if (own) await db.task.update({ where: { id: taskId }, data: { status: "in_progress", ...holder } });
    if (backlog) await db.task.update({ where: { id: taskId }, data: { status: "backlog" } });
    const before = await readTask(taskId);

    const answer = await send(actor, "claim", taskId);

    if (claim === "rule") {
      const role = other === "review" ? "reviewer" : "author";
      const refusal = { ...alreadyClaimed(otherTask), body: { ...alreadyClaimed(otherTask).body, activeClaim: { taskId: otherTask, title: "Add the export button", role } } };
      expect(answer).toEqual(refusal);
      expect(await send(actor, "start", taskId)).toEqual(refusal);
    } else {
      expect({ status: answer.status, error: answer.body.error }).toEqual({ error: undefined, ...claim });
    }
    if (claim === "rule" || claim.status !== 200) expect(await readTask(taskId)).toEqual(before);
  });
});

it("the test database has the index through which the rule reads review claims", async () => {
  // Without it the rule reads every task in review, and review claims of
  // different agents conflict. Too rarely with the retries to be shown by claims.
  const indexes = await db.$queryRaw<{ indexdef: string }[]>`
    SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'tasks'`;
  expect(indexes.map((index) => index.indexdef)).toContainEqual(expect.stringContaining('("reviewClaimedByAgentId")'));
});

/** Gives a task a grounding operation that holds it until it ends. */
async function reserve(taskId: string) {
  const operation = await db.groundingOperation.create({
    data: {
      id: randomUUID(), taskId, key: randomUUID(), actorType: "human", actorId: userId,
      fingerprint: "a".repeat(64), request: { intent: "merge" }, decision: {}, state: "RESERVED",
    },
  });
  await db.groundingCohort.update({ where: { taskId }, data: { reservationId: operation.id } });
}

interface ReviewAsk {
  name: string;
  /** A claim on another task: its work, or its review. */
  other: "work" | "review";
  /** The review claim on the task asked for. */
  own?: boolean;
  /** A grounding operation holds the task asked for. */
  reserved?: boolean;
  human?: boolean;
  claim: "rule" | 200;
}

const REVIEW_ASKS: ReviewAsk[] = [
  { name: "a work claim on another task", other: "work", claim: "rule" },
  { name: "a review claim on another task", other: "review", claim: "rule" },
  { name: "another claim, asking for a task held by a grounding operation", other: "work", reserved: true, claim: "rule" },
  { name: "another claim and the review claim on the task itself, from before the rule", other: "work", own: true, claim: 200 },
  { name: "a work claim on another task, as a human", other: "work", human: true, claim: 200 },
];

describe("POST /tasks/:id/review/claim by a caller that holds a claim", () => {
  it.each(REVIEW_ASKS)("$name", async ({ other, own, reserved, human, claim }) => {
    const agent = await newAgent();
    const actor: Actor = human ? { type: "human", userId, teamId } : agent;
    const otherTask = await newTask(projects[1]);
    await db.task.update({
      where: { id: otherTask },
      data: other === "review"
        ? { status: "review", reviewClaimedByAgentId: agent.tokenId }
        : { status: "in_progress", ...(human ? { claimedByUserId: userId } : { claimedByAgentId: agent.tokenId }) },
    });
    const taskId = await newTask(projects[0], "review");
    if (own) await db.task.update({ where: { id: taskId }, data: { reviewClaimedByAgentId: agent.tokenId } });
    if (reserved) {
      await enroll(taskId, projects[0]);
      await reserve(taskId);
    }
    const before = await readTask(taskId);

    const answer = await send(actor, "review/claim", taskId);

    if (claim === "rule") {
      const refusal = alreadyClaimed(otherTask, other === "review" ? "reviewer" : "author");
      expect(answer).toEqual(refusal);
      expect(await send(actor, "start-review", taskId)).toEqual(refusal);
      expect(await readTask(taskId)).toEqual(before);
    } else {
      expect(answer.status).toBe(claim);
      expect((await readTask(taskId)).reviewClaimedByAgentId).toBe(human ? null : agent.tokenId);
    }
  });
});
