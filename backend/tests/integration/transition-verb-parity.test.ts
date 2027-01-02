/**
 * DB-backed table: an agent gets the same answer for a status change from
 * POST /tasks/:id/transition (the hosted and stdio MCP `tasks_transition` and
 * the CLI `tasks status`) and from the v2 verb that performs the same change
 * (/start, /advance, /finish, /abandon). Every row runs once per route, each
 * against its own freshly seeded team, and expects one status code, one error
 * code and one resulting task row for both.
 *
 * A task enrolled in Grounding takes its own routes; a third table holds the
 * distinct-reviewer rule and the work-actor record there.
 *
 * Every way back from review to the initial state releases the work claim, with
 * and without an enrollment, and the task can be started again.
 *
 * A second table holds what only /transition can do: the uses by a human
 * session, which needs no claim, and the edges no verb takes. An admin's forced
 * move has its own table: what it marks as bypassed and whom it tells. Another
 * sweeps the claim-scope rule of a move to the initial state over the claims the
 * agent holds, its scopes and the state it leaves.
 *
 * Another holds what the work claimant is told when /transition moves a task
 * out of review, with and without an enrollment.
 *
 * The last table holds every route that ends a task, and whether the team's
 * humans are told where the merge awaits confirmation.
 *
 * Access checks, workflow resolution, the claim transaction, the force and
 * review decision signals and the self-merge notice run for real; only the outer boundaries (audit, the other signals,
 * GitHub, the grounding ledger) are replaced.
 */
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";
import { groundingPostgres } from "../helpers/grounding-postgres.js";
import { completionActor, completionFixture, completionStore } from "../helpers/grounding-completion-fixtures.js";
import { ids } from "../helpers/grounding-fixtures.js";

const shared = vi.hoisted(() => ({ db: undefined as PrismaClient | undefined, githubToken: null as string | null }));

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
// The decision signals write their rows for real; the spies only let a test wait for them.
vi.mock("../../src/services/review-signal.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/services/review-signal.js")>();
  return {
    emitReviewSignal: vi.fn().mockResolvedValue(undefined),
    emitChangesRequestedSignal: vi.fn(real.emitChangesRequestedSignal),
    emitTaskApprovedSignal: vi.fn(real.emitTaskApprovedSignal),
  };
});
vi.mock("../../src/services/task-signal.js", () => ({
  emitTaskAvailableSignal: vi.fn().mockResolvedValue(undefined),
}));
// The force signal writes its rows for real; the spy only lets a test wait for it.
vi.mock("../../src/services/force-transition-signal.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/services/force-transition-signal.js")>();
  return { emitForceTransitionedSignal: vi.fn(real.emitForceTransitionedSignal) };
});
// The notices are not mocked: the last table reads the rows they write.
vi.mock("../../src/services/github-merge.js", () => ({ performPrMerge: vi.fn() }));
vi.mock("../../src/services/github-delegation.js", () => ({
  findDelegationUser: async (_teamId: string, _consent: string, { preferUserId }: { preferUserId: string }) =>
    shared.githubToken ? { userId: preferUserId, githubAccessToken: shared.githubToken } : null,
}));
// GitHub never answers; only a call with a delegation token gets this far.
vi.mock("../../src/services/github-checks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/github-checks.js")>()),
  fetchCheckRunStatus: async () => {
    throw new Error("GitHub did not answer");
  },
}));
// The evidence ledger lives on the backend host's file system. One session id
// has an entry, every other one has none. A new session gets the former.
vi.mock("../../src/services/grounding-client.js", () => ({
  getGroundingClient: () => ({
    start: async () => ({ sessionId: "session-with-entry", sessionState: {} }),
    getLedgerSummary: async (sessionId: string) => ({ entryCount: sessionId === "session-with-entry" ? 1 : 0 }),
  }),
}));

import { taskRouter } from "../../src/routes/tasks.js";
import { createGroundingRouter } from "../../src/routes/grounding.js";
import { createGroundingDirectTaskRouter } from "../../src/routes/grounding-direct-tasks.js";
import { createGroundingTaskCompletionRouter } from "../../src/routes/grounding-task-completion.js";
import { logAuditEvent } from "../../src/services/audit.js";
import { emitForceTransitionedSignal } from "../../src/services/force-transition-signal.js";
import { emitTaskAvailableSignal } from "../../src/services/task-signal.js";
import { emitChangesRequestedSignal, emitTaskApprovedSignal } from "../../src/services/review-signal.js";
import { NO_CLAIM_ON_TASK_MESSAGE } from "../../src/services/claim-refusal-texts.js";
import { performPrMerge } from "../../src/services/github-merge.js";
import { githubRouter } from "../../src/routes/github.js";
import { createGroundingRemoteTargetGuard } from "../../src/services/grounding-scope.js";
import { GroundingGithubCreateService } from "../../src/services/grounding-github-create.js";
import { githubCreateCorrelationMarker } from "../../src/services/grounding-github-create-provider.js";

let store: Awaited<ReturnType<typeof groundingPostgres>>;
let db: PrismaClient;

beforeAll(async () => {
  store = await groundingPostgres();
  db = store.db;
  shared.db = db;
}, 60000);

afterAll(async () => {
  if (store) await store.close();
});

beforeEach(() => {
  vi.clearAllMocks();
});

const AGENT_SCOPES = ["tasks:read", "tasks:claim", "tasks:transition", "github:pr_merge"];
const PR = { branchName: "feat/x", prUrl: "https://github.com/acme/thing/pull/1", prNumber: 1 };
const DISTINCT_REVIEWER = { governanceMode: "REQUIRES_DISTINCT_REVIEWER", requireDistinctReviewer: true } as const;
const DEBUG_GATED = { requireGroundingForDebug: true };

const states = (...names: string[]) => names.map((name) => ({ name, label: name, terminal: name === "done" }));
/** Two work stages before review; the first one is where /start lands. */
const STAGED = {
  initialState: "open",
  states: states("open", "spec", "implement", "review", "done"),
  transitions: [
    { from: "open", to: "spec" },
    { from: "open", to: "implement" },
    { from: "spec", to: "implement" },
    { from: "implement", to: "review" },
    { from: "review", to: "implement" },
    { from: "review", to: "done" },
  ],
};
/** No state between the work and the end. */
const NO_REVIEW = {
  initialState: "open",
  states: states("open", "in_progress", "done"),
  transitions: [{ from: "open", to: "in_progress" }, { from: "in_progress", to: "done" }],
};
const BRANCH_GATED_START = {
  initialState: "open",
  states: states("open", "in_progress", "review", "done"),
  transitions: [
    { from: "open", to: "in_progress", requires: ["branchPresent"] },
    { from: "in_progress", to: "review" },
    { from: "review", to: "done" },
  ],
};
/** An edge from the initial state straight to the end. */
const DIRECT_CLOSE = {
  ...BRANCH_GATED_START,
  transitions: [{ from: "open", to: "in_progress" }, { from: "open", to: "done" }, ...BRANCH_GATED_START.transitions.slice(1)],
};

/** The only edge out of the initial state ends the task. */
const CLOSE_ONLY = { ...BRANCH_GATED_START, transitions: [{ from: "open", to: "done" }, ...BRANCH_GATED_START.transitions.slice(1)] };

/** The start edge needs green checks, or a role no agent token has. */
const CI_GATED_START = {
  ...BRANCH_GATED_START,
  transitions: [{ from: "open", to: "in_progress", requires: ["ciGreen"] }, ...BRANCH_GATED_START.transitions.slice(1)],
};
const ADMIN_START = {
  ...BRANCH_GATED_START,
  transitions: [{ from: "open", to: "in_progress", requiredRole: "ADMIN" }, ...BRANCH_GATED_START.transitions.slice(1)],
};
/**
 * Edges that stay on the initial state and that lead back to it: from review,
 * where it is the only way back, and from the end.
 */
const LOOPED = {
  ...BRANCH_GATED_START,
  transitions: [{ from: "open", to: "open" }, { from: "review", to: "open" }, { from: "done", to: "open" }, ...BRANCH_GATED_START.transitions],
};
/** An agent that may change a status but neither take nor give up a claim. */
const NO_CLAIM_SCOPE = ["tasks:read", "tasks:transition"];

/** Who holds a claim: the calling agent, another agent, or the human admin. */
type Holder = "caller" | "other" | "admin" | null;

interface Seed {
  project?: Partial<Prisma.ProjectUncheckedCreateInput>;
  workflow?: Record<string, unknown>;
  task?: Partial<Prisma.TaskUncheckedCreateInput>;
  work?: Holder;
  review?: Holder;
  /** Who is recorded as having worked on the task. */
  worked?: Holder[];
  /** An open task that blocks the one under test. */
  blocked?: boolean;
  /** The caller holds the claim of another task: its work, or its review. */
  busy?: "work" | "review";
  /** The task was created with grounding switched off. */
  groundingOff?: boolean;
  /** The project has a GitHub delegation, and GitHub does not answer. */
  githubDown?: boolean;
  scopes?: string[];
  /** The caller's token belongs to another team, and its creator only views the project. */
  foreignViewer?: boolean;
}

interface Outcome {
  code: number;
  /** The `error` of a refusal. */
  error?: string;
  /** The rules named in `skippedGates` of a success. */
  skipped?: string[];
  /** Further fields of the answer. */
  answer?: Record<string, unknown>;
  /** The task row afterwards; without it the row must be as it was seeded. */
  after?: { status: string; work: Holder; review?: Holder; debugFlavor?: boolean; session?: string | null };
  /** Who is recorded as having worked on the task afterwards. */
  workers?: Holder[];
}

async function seedWorld(seed: Seed) {
  const adminId = randomUUID();
  await db.user.create({ data: { id: adminId, login: `admin-${adminId}` } });
  const teamId = randomUUID();
  await db.team.create({ data: { id: teamId, name: "Parity", slug: randomUUID() } });
  await db.teamMember.create({ data: { teamId, userId: adminId, role: "ADMIN" } });
  const newAgent = async (scopes: string[]): Promise<Extract<Actor, { type: "agent" }>> => {
    const tokenId = randomUUID();
    await db.agentToken.create({ data: { id: tokenId, teamId, createdById: adminId, name: tokenId, tokenHash: tokenId, scopes } });
    return { type: "agent", tokenId, teamId, userId: adminId, scopes };
  };
  const caller = await newAgent(seed.scopes ?? AGENT_SCOPES);
  if (seed.foreignViewer) {
    caller.teamId = randomUUID();
    caller.userId = randomUUID();
    await db.user.create({ data: { id: caller.userId, login: `viewer-${caller.userId}` } });
    await db.team.create({ data: { id: caller.teamId, name: "Other", slug: randomUUID() } });
    await db.agentToken.update({ where: { id: caller.tokenId }, data: { teamId: caller.teamId, createdById: caller.userId } });
  }
  const other = await newAgent(AGENT_SCOPES);
  const admin: Actor = { type: "human", userId: adminId, teamId };

  const projectId = randomUUID();
  await db.project.create({
    data: { id: projectId, teamId, name: "Parity", slug: randomUUID(), governanceMode: "AWAITS_CONFIRMATION", ...seed.project },
  });
  if (seed.foreignViewer) {
    await db.projectMember.create({ data: { projectId, userId: caller.userId, role: "PROJECT_VIEWER", invitedById: adminId } });
  }
  if (seed.workflow) {
    await db.workflow.create({
      data: { projectId, name: "Custom", isDefault: true, definition: seed.workflow as Prisma.InputJsonValue },
    });
  }

  const columns = (holder: Holder | undefined) => ({
    agent: holder === "caller" ? caller.tokenId : holder === "other" ? other.tokenId : null,
    human: holder === "admin" ? adminId : null,
  });
  const newTask = async (data: Partial<Prisma.TaskUncheckedCreateInput>) => {
    const id = randomUUID();
    await db.task.create({
      data: { id, projectId, title: "Add the export button", description: "d", status: "open", createdByUserId: adminId, ...data },
    });
    return id;
  };
  const work = columns(seed.work);
  const review = columns(seed.review);
  const taskId = await newTask({
    claimedByAgentId: work.agent,
    claimedByUserId: work.human,
    claimedAt: seed.work ? new Date() : null,
    reviewClaimedByAgentId: review.agent,
    reviewClaimedByUserId: review.human,
    reviewClaimedAt: seed.review ? new Date() : null,
    workActors: (seed.worked ?? []).map((holder) => {
      const { agent, human } = columns(holder);
      return agent ? `agent:${agent}` : `user:${human}`;
    }),
    ...seed.task,
  });
  if (seed.groundingOff) {
    await db.groundingCohort.create({ data: { taskId, projectId, mode: "OFF", protected: false, provenance: "historical" } });
  }
  if (seed.blocked) {
    const blocker = await newTask({ title: "Blocker" });
    await db.task.update({ where: { id: taskId }, data: { blockedBy: { connect: { id: blocker } } } });
  }
  if (seed.busy) {
    await newTask(seed.busy === "work"
      ? { status: "in_progress", claimedByAgentId: caller.tokenId, claimedAt: new Date() }
      : { status: "review", reviewClaimedByAgentId: caller.tokenId, reviewClaimedAt: new Date() });
  }

  const holderOf = (agentId: string | null, userId: string | null): Holder =>
    agentId === caller.tokenId ? "caller" : agentId === other.tokenId ? "other" : userId === adminId ? "admin" : null;
  const read = async () => {
    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    const metadata = row.metadata as { debugFlavor?: boolean; groundingSessionId?: string } | null;
    return {
      status: row.status,
      work: holderOf(row.claimedByAgentId, row.claimedByUserId),
      review: holderOf(row.reviewClaimedByAgentId, row.reviewClaimedByUserId),
      debugFlavor: metadata?.debugFlavor === true,
      session: metadata?.groundingSessionId ?? null,
    };
  };
  const workers = async () => {
    const { workActors } = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    return workActors.map((entry) => {
      const [type, id] = entry.split(":");
      return holderOf(type === "agent" ? id! : null, type === "user" ? id! : null);
    });
  };
  /** Who got a force signal for the task, and what it says, once the emitter is done. */
  const forceSignals = async () => {
    await Promise.all(vi.mocked(emitForceTransitionedSignal).mock.results.map((result) => result.value));
    const rows = await db.signal.findMany({ where: { taskId, type: "task_force_transitioned" } });
    return rows
      .map((row) => ({
        to: holderOf(row.recipientAgentId, row.recipientUserId),
        forceTransition: (row.context as { forceTransition: unknown }).forceTransition,
      }))
      .sort((a, b) => String(a.to).localeCompare(String(b.to)));
  };
  return { taskId, projectId, caller, other, admin, read, workers, forceSignals };
}

/** One request on the task router; without a `path`, a PATCH of the task. */
async function send(world: Awaited<ReturnType<typeof seedWorld>>, by: "caller" | "other" | "admin", path: string, body: Record<string, unknown>) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", world[by]);
    c.set("groundingRemoteTargetGuard", null);
    await next();
  });
  app.route("/", taskRouter);
  return app.request(`/tasks/${world.taskId}${path ? `/${path}` : ""}`, {
    method: path ? "POST" : "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function expectOutcome(seed: Seed, by: "caller" | "admin", path: string, body: Record<string, unknown>, expected: Outcome) {
  const world = await seedWorld(seed);
  const before = await world.read();
  shared.githubToken = seed.githubDown ? "token" : null;
  const res = await send(world, by, path, body);
  const answered = (await res.json()) as { error?: string; skippedGates?: { rule: string }[] };
  const { error, skippedGates } = answered;
  expect({ code: res.status, error, skipped: skippedGates?.map((gate) => gate.rule) }).toEqual({
    code: expected.code,
    error: expected.error,
    skipped: expected.skipped,
  });
  expect(answered).toMatchObject(expected.answer ?? {});
  expect(await world.read()).toEqual(
    expected.after ? { review: null, debugFlavor: before.debugFlavor, session: before.session, ...expected.after } : before,
  );
  if (expected.workers) expect(await world.workers()).toEqual(expected.workers);
  return world;
}

interface ParityRow extends Seed, Outcome {
  name: string;
  /** The state asked for on /transition. */
  to: string;
  /** The v2 verb of the same change. */
  verb: "start" | "advance" | "finish" | "abandon";
  body?: Record<string, unknown>;
}

const inProgress = { status: "in_progress", ...PR };
const inReview = { status: "review", ...PR };
const debugWork = { ...inProgress, metadata: { debugFlavor: true } };
const APPROVE = { outcome: "approve" };
const REQUEST_CHANGES = { outcome: "request_changes" };

const PARITY: ParityRow[] = [
  // Out of the initial state.
  { name: "open -> in_progress takes the work claim", to: "in_progress", verb: "start",
    code: 200, after: { status: "in_progress", work: "caller" } },
  { name: "open -> in_progress records the debug flavor", to: "in_progress", verb: "start",
    task: { title: "Investigate the login outage" },
    code: 200, after: { status: "in_progress", work: "caller", debugFlavor: true, session: "session-with-entry" } },
  { name: "open -> in_progress with grounding off for the task starts no session", to: "in_progress", verb: "start",
    task: { title: "Investigate the login outage" }, groundingOff: true,
    code: 200, after: { status: "in_progress", work: "caller", debugFlavor: true } },
  { name: "open -> in_progress below the confidence threshold under BLOCK", to: "in_progress", verb: "start",
    project: { enforcementMode: "BLOCK" }, code: 422, error: "low_confidence" },
  { name: "open -> in_progress with an unresolved blocker", to: "in_progress", verb: "start",
    blocked: true, code: 409, error: "blocked" },
  { name: "open -> in_progress by an agent with another work claim", to: "in_progress", verb: "start",
    busy: "work", code: 409, error: "already_claimed", answer: { activeClaim: { role: "author" } } },
  { name: "open -> in_progress by an agent with another review claim", to: "in_progress", verb: "start",
    busy: "review", code: 409, error: "already_claimed", answer: { activeClaim: { role: "reviewer" } } },
  { name: "open -> in_progress on a blocked task a human has claimed", to: "in_progress", verb: "start",
    work: "admin", blocked: true, code: 409, error: "conflict" },
  { name: "open -> in_progress while a merge holds the task", to: "in_progress", verb: "start",
    task: { mergeReservedAt: new Date() }, code: 409, error: "merge_in_progress" },
  { name: "open -> in_progress on a blocked task another agent has claimed", to: "in_progress", verb: "start",
    work: "other", blocked: true, code: 409, error: "conflict" },
  { name: "open -> in_progress by the review holder under a distinct reviewer", to: "in_progress", verb: "start",
    project: DISTINCT_REVIEWER, review: "caller", code: 409, error: "bad_state" },
  { name: "open -> in_progress with an unmet workflow gate", to: "in_progress", verb: "start",
    workflow: BRANCH_GATED_START, code: 422, error: "precondition_failed" },
  { name: "open -> in_progress while GitHub does not answer names the reason", to: "in_progress", verb: "start",
    project: { githubRepo: "acme/thing" }, workflow: CI_GATED_START, task: PR, githubDown: true, code: 422, error: "precondition_failed",
    answer: { message: expect.stringContaining("(Rule evaluation error)"), failed: [{ rule: "ciGreen", error: "Rule evaluation error" }] } },
  { name: "open -> in_progress over an edge that asks for a role", to: "in_progress", verb: "start",
    workflow: ADMIN_START, code: 403, error: "forbidden" },
  { name: "open -> in_progress without the claim scope", to: "in_progress", verb: "start",
    scopes: NO_CLAIM_SCOPE, code: 403, error: "forbidden" },
  { name: "backlog -> in_progress", to: "in_progress", verb: "start",
    task: { status: "backlog" }, code: 403, error: "backlog_not_promoted" },
  { name: "backlog -> in_progress by an agent with another work claim", to: "in_progress", verb: "start",
    task: { status: "backlog" }, busy: "work", code: 409, error: "already_claimed" },

  // Between work stages.
  { name: "spec -> implement by the work claimant", to: "implement", verb: "advance",
    workflow: STAGED, task: { status: "spec" }, work: "caller",
    code: 200, after: { status: "implement", work: "caller" } },
  { name: "spec -> implement without the work claim", to: "implement", verb: "advance",
    workflow: STAGED, task: { status: "spec" }, work: "other", code: 403, error: "forbidden" },

  // Into review.
  { name: "in_progress -> review by the work claimant", to: "review", verb: "finish",
    task: inProgress, work: "caller", code: 200, after: { status: "review", work: "caller" } },
  { name: "in_progress -> review by the work claimant needs no claim scope", to: "review", verb: "finish",
    scopes: NO_CLAIM_SCOPE, task: inProgress, work: "caller", code: 200, after: { status: "review", work: "caller" } },
  { name: "in_progress -> review by the work claimant leaves another agent's review lock", to: "review", verb: "finish",
    task: inProgress, work: "caller", review: "other", code: 200, after: { status: "review", work: "caller", review: "other" } },
  { name: "in_progress -> review without the work claim", to: "review", verb: "finish",
    task: inProgress, work: "other", code: 403, error: "forbidden" },
  { name: "in_progress -> review without a pull request", to: "review", verb: "finish",
    task: { status: "in_progress" }, work: "caller", code: 422, error: "precondition_failed" },
  { name: "in_progress -> review of a debug task without a grounding session", to: "review", verb: "finish",
    project: DEBUG_GATED, task: debugWork, work: "caller", code: 409, error: "grounding_required" },
  { name: "in_progress -> review of a debug task with a ledger entry", to: "review", verb: "finish",
    project: DEBUG_GATED, task: { ...inProgress, metadata: { debugFlavor: true, groundingSessionId: "session-with-entry" } },
    work: "caller", code: 200, after: { status: "review", work: "caller" } },

  // Straight to done: only the claim refusal has a counterpart.
  { name: "in_progress -> done without the work claim", to: "done", verb: "finish", body: { autoMerge: true },
    task: inProgress, work: "other", code: 403, error: "forbidden" },

  { name: "in_progress -> done by the work claimant in a workflow without a review state", to: "done", verb: "finish",
    workflow: NO_REVIEW, task: inProgress, work: "caller", code: 200, after: { status: "done", work: null } },
  { name: "in_progress -> done by the work claimant in a workflow without a review state under a distinct reviewer", to: "done", verb: "finish",
    project: DISTINCT_REVIEWER, workflow: NO_REVIEW, task: inProgress, work: "caller", code: 403, error: "forbidden",
    answer: { message: expect.stringContaining("add a review state to the workflow") } },

  // Back to the initial state.
  { name: "in_progress -> open by the work claimant gives the claim back", to: "open", verb: "abandon",
    task: inProgress, work: "caller", worked: ["caller"], code: 200, after: { status: "open", work: null }, workers: ["caller"] },
  { name: "in_progress -> open without the work claim", to: "open", verb: "abandon",
    task: inProgress, work: "other", code: 403, error: "forbidden" },
  { name: "in_progress -> open by the work claimant without the claim scope", to: "open", verb: "abandon",
    scopes: NO_CLAIM_SCOPE, task: inProgress, work: "caller", code: 403, error: "forbidden" },

  // Out of review.
  { name: "review -> done by the reviewer with the lock", to: "done", verb: "finish", body: APPROVE,
    project: DISTINCT_REVIEWER, task: inReview, work: "other", review: "caller",
    code: 200, after: { status: "done", work: null } },
  { name: "review -> in_progress by the reviewer with the lock keeps the author's claim", to: "in_progress", verb: "finish", body: REQUEST_CHANGES,
    project: DISTINCT_REVIEWER, task: inReview, work: "other", review: "caller",
    code: 200, after: { status: "in_progress", work: "other" } },
  { name: "review -> done of a debug task is a review decision, not a finish", to: "done", verb: "finish", body: APPROVE,
    project: DEBUG_GATED, task: { ...inReview, metadata: { debugFlavor: true } }, work: "other", review: "caller",
    code: 200, after: { status: "done", work: null } },
  { name: "review -> done by the work claimant where self-review is allowed", to: "done", verb: "finish", body: APPROVE,
    task: inReview, work: "caller", code: 200, after: { status: "done", work: null } },
  { name: "review -> done by the work claimant under a distinct reviewer", to: "done", verb: "finish", body: APPROVE,
    project: DISTINCT_REVIEWER, task: inReview, work: "caller", review: "other", code: 403, error: "forbidden" },
  { name: "review -> done by a reviewer that worked on the task before", to: "done", verb: "finish", body: APPROVE,
    project: DISTINCT_REVIEWER, task: inReview, work: "other", worked: ["caller", "other"], review: "caller", code: 403, error: "forbidden",
    answer: { message: expect.stringContaining("everyone else who worked on it") } },
  { name: "review -> done by the work claimant while a reviewer holds the lock", to: "done", verb: "finish", body: APPROVE,
    task: inReview, work: "caller", review: "other", code: 409, error: "reviewer_conflict" },
  { name: "review -> done by the work claimant while a human holds the lock", to: "done", verb: "finish", body: APPROVE,
    task: inReview, work: "caller", review: "admin", code: 409, error: "reviewer_conflict" },
  { name: "review -> done by an agent with both claims where self-review is allowed", to: "done", verb: "finish", body: APPROVE,
    task: inReview, work: "caller", review: "caller", code: 200, after: { status: "done", work: null } },
  { name: "review -> in_progress by the work claimant under a distinct reviewer", to: "in_progress", verb: "finish", body: REQUEST_CHANGES,
    project: DISTINCT_REVIEWER, task: inReview, work: "caller", code: 403, error: "forbidden" },
  { name: "review -> in_progress by the work claimant under a distinct reviewer that holds the lock", to: "in_progress", verb: "finish", body: REQUEST_CHANGES,
    project: DISTINCT_REVIEWER, task: inReview, work: "caller", review: "other", code: 403, error: "forbidden" },
  { name: "review -> open by the reviewer with the lock, without the claim scope, releases the author's claim", to: "open", verb: "finish", body: REQUEST_CHANGES,
    project: DISTINCT_REVIEWER, workflow: LOOPED, scopes: NO_CLAIM_SCOPE, task: inReview, work: "other", review: "caller",
    code: 200, after: { status: "open", work: null } },
  { name: "in_progress -> review while the human who created the token holds the work claim", to: "review", verb: "finish",
    task: inProgress, work: "admin", code: 403, error: "forbidden" },
  { name: "open -> in_progress over a branch-gated edge with a recorded branch", to: "in_progress", verb: "start",
    workflow: BRANCH_GATED_START, task: { branchName: "feat/x" }, code: 200, after: { status: "in_progress", work: "caller" } },
  { name: "review -> done without any claim", to: "done", verb: "finish", body: APPROVE,
    task: inReview, work: "other", code: 403, error: "forbidden" },
  { name: "review -> in_progress without any claim", to: "in_progress", verb: "finish", body: REQUEST_CHANGES,
    task: inReview, work: "other", code: 403, error: "forbidden" },
  { name: "review -> done without write access while another agent holds the review lock", to: "done", verb: "finish", body: APPROVE,
    foreignViewer: true, task: inReview, work: "caller", review: "other", code: 403, error: "forbidden" },
];

describe("a status change by an agent: /transition answers like the v2 verb", () => {
  describe.each(PARITY)("$name", ({ name: _name, to, verb, body, code, error, skipped, answer, after, workers, ...seed }) => {
    it.each([
      ["transition", { status: to }],
      [verb, body ?? {}],
    ])("/%s", async (path, payload) => {
      await expectOutcome(seed, "caller", path, payload, { code, error, skipped, answer, after, workers });
    });
  });

  it.each([["start", {}], ["transition", { status: "in_progress" }]])("/%s of a task that is gone after its claim was written", async (path, body) => {
    const world = await seedWorld({});
    await db.$executeRawUnsafe(`CREATE FUNCTION drop_task() RETURNS trigger AS $$ BEGIN DELETE FROM tasks WHERE id = NEW.id; RETURN NULL; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`CREATE TRIGGER drop_task AFTER UPDATE ON tasks FOR EACH ROW WHEN (NEW.id = '${world.taskId}') EXECUTE FUNCTION drop_task()`);
    try {
      expect((await send(world, "caller", path, body)).status).toBe(404);
    } finally {
      await db.$executeRawUnsafe("DROP FUNCTION drop_task CASCADE");
    }
  });
});

/** A start needs an edge out of the initial state. */
describe("a workflow without an edge out of the initial state", () => {
  const STUCK = { ...BRANCH_GATED_START, transitions: BRANCH_GATED_START.transitions.slice(1) };
  it.each([
    { path: "start", body: {}, code: 409, error: "bad_state" },
    { path: "claim", body: {}, code: 400, error: "bad_request" },
  ])("/$path is refused", async ({ path, body, code, error }) => {
    await expectOutcome({ workflow: STUCK }, "caller", path, body, { code, error });
  });
});

/** A work start never ends a task: it takes the first edge out of the initial state that does not. */
describe("a workflow with an edge from the initial state to the end listed first", () => {
  const endFirst = (definition: typeof BRANCH_GATED_START) => ({
    ...definition,
    transitions: [{ from: "open", to: "done" }, ...definition.transitions],
  });
  const ROWS: (Seed & Outcome & { name: string })[] = [
    { name: "takes the next edge", workflow: endFirst(BRANCH_GATED_START), task: { branchName: "feat/x" },
      code: 200, after: { status: "in_progress", work: "caller" } },
    { name: "takes the first of the other edges", workflow: endFirst(STAGED),
      code: 200, after: { status: "spec", work: "caller" } },
    { name: "holds the start to that edge's gates", workflow: endFirst(BRANCH_GATED_START), code: 422, error: "precondition_failed" },
    { name: "holds the start to that edge's role", workflow: endFirst(ADMIN_START), code: 403, error: "forbidden" },
    { name: "goes by the terminal flag, past every edge that ends the task", code: 200, after: { status: "in_progress", work: "caller" },
      workflow: { initialState: "open",
        states: [...states("open", "in_progress", "done"), ...["cancelled", "wontfix"].map((name) => ({ name, label: name, terminal: true }))],
        transitions: [{ from: "open", to: "cancelled" }, { from: "open", to: "wontfix" }, { from: "open", to: "in_progress" }, { from: "in_progress", to: "done" }] } },
    { name: "is refused when no edge leads anywhere else", workflow: CLOSE_ONLY, code: 409, error: "bad_state",
      answer: { message: expect.stringContaining("explicit transition") } },
  ];
  describe.each(ROWS)("$name", ({ name: _name, code, error, answer, after, ...seed }) => {
    it.each(["start", "claim"])("/%s", async (path) => {
      await expectOutcome(seed, "caller", path, {}, { code, error, answer, after });
    });
  });
});

interface TransitionRow extends Seed, Outcome {
  name: string;
  by: "caller" | "admin";
  body: { status: string; force?: boolean; forceReason?: string };
}

const TRANSITION_ONLY: TransitionRow[] = [
  // Edges no verb takes.
  { name: "an agent starts along the requested edge, not the first one", by: "caller", body: { status: "implement" },
    workflow: STAGED, code: 200, after: { status: "implement", work: "caller" } },
  { name: "an agent with only the review lock does not move a task out of a work stage", by: "caller", body: { status: "review" },
    task: inProgress, work: "other", review: "caller", code: 403, error: "forbidden" },
  { name: "an agent's in_progress -> done passes the grounding gate first", by: "caller", body: { status: "done" },
    project: DEBUG_GATED, task: debugWork, work: "caller", code: 409, error: "grounding_required" },
  { name: "an agent's open -> done leaves no claim on the finished task", by: "caller", body: { status: "done" },
    workflow: DIRECT_CLOSE, code: 200, after: { status: "done", work: null } },
  { name: "an agent's open -> done is held to the start decision", by: "caller", body: { status: "done" },
    workflow: DIRECT_CLOSE, blocked: true, code: 409, error: "blocked" },
  { name: "an agent ends a task that no start can take on /transition", by: "caller", body: { status: "done" },
    workflow: CLOSE_ONLY, code: 200, after: { status: "done", work: null } },
  { name: "an agent's edge from the initial state to itself takes no claim", by: "caller", body: { status: "open" },
    workflow: LOOPED, code: 200, after: { status: "open", work: null } },
  { name: "an agent's edge from the initial state to itself keeps the claim it holds", by: "caller", body: { status: "open" },
    workflow: LOOPED, scopes: NO_CLAIM_SCOPE, work: "caller", code: 200, after: { status: "open", work: "caller" } },
  { name: "a work claimant's move from review to the initial state gives the claim back", by: "caller", body: { status: "open" },
    workflow: LOOPED, task: inReview, work: "caller", code: 200, after: { status: "open", work: null } },
  { name: "a work claimant's move from review to the initial state needs the claim scope", by: "caller", body: { status: "open" },
    workflow: LOOPED, scopes: NO_CLAIM_SCOPE, task: inReview, work: "caller", code: 403, error: "forbidden" },
  { name: "a move from review to the initial state with both claims needs the claim scope", by: "caller", body: { status: "open" },
    workflow: LOOPED, scopes: NO_CLAIM_SCOPE, task: inReview, work: "caller", review: "caller", code: 403, error: "forbidden" },
  { name: "a work claimant's move from a terminal state to the initial one needs the claim scope", by: "caller", body: { status: "open" },
    workflow: LOOPED, scopes: NO_CLAIM_SCOPE, task: { ...PR, status: "done" }, work: "caller", code: 403, error: "forbidden" },
  { name: "an agent cannot force", by: "caller", body: { status: "review", force: true, forceReason: "no pull request" },
    task: { status: "in_progress" }, work: "caller", code: 403, error: "forbidden" },
  { name: "an agent's in_progress -> done is refused under a distinct reviewer", by: "caller", body: { status: "done" },
    project: DISTINCT_REVIEWER, task: inProgress, work: "caller", code: 403, error: "forbidden",
    answer: { message: expect.stringContaining("a task ends only through a review") } },
  { name: "an agent's in_progress -> done lands where the merge awaits confirmation", by: "caller", body: { status: "done" },
    task: inProgress, work: "caller", code: 200, after: { status: "done", work: null }, workers: ["caller"] },
  { name: "an agent's in_progress -> done lands in an autonomous project", by: "caller", body: { status: "done" },
    project: { governanceMode: "AUTONOMOUS" }, task: inProgress, work: "caller", code: 200, after: { status: "done", work: null } },
  { name: "an agent's open -> done is refused under a distinct reviewer", by: "caller", body: { status: "done" },
    project: DISTINCT_REVIEWER, workflow: DIRECT_CLOSE, code: 403, error: "forbidden" },
  { name: "an agent that requests changes is not recorded as a worker", by: "caller", body: { status: "in_progress" },
    project: DISTINCT_REVIEWER, task: inReview, work: "other", worked: ["other"], review: "caller",
    code: 200, after: { status: "in_progress", work: "other" }, workers: ["other"] },
  { name: "the review lock returns a task nobody holds the work claim of, with no claim scope", by: "caller", body: { status: "open" },
    workflow: LOOPED, scopes: NO_CLAIM_SCOPE, task: inReview, review: "caller", code: 200, after: { status: "open", work: null } },
  { name: "a review lock survives an edge from review to itself", by: "caller", body: { status: "review" },
    workflow: { ...BRANCH_GATED_START, transitions: [...BRANCH_GATED_START.transitions, { from: "review", to: "review" }] },
    task: inReview, work: "other", review: "caller", code: 200, after: { status: "review", work: "other", review: "caller" } },

  // A human session.
  { name: "a human's in_progress -> done is refused under a distinct reviewer without a review lock", by: "admin", body: { status: "done" },
    project: DISTINCT_REVIEWER, task: inProgress, work: "other", code: 403, error: "forbidden" },
  { name: "an admin forces in_progress -> done under a distinct reviewer and is not recorded as a worker", by: "admin",
    body: { status: "done", force: true, forceReason: "closed by hand" },
    project: DISTINCT_REVIEWER, task: inProgress, work: "other", worked: ["other"],
    code: 200, after: { status: "done", work: null }, workers: ["other"] },
  { name: "a human's approval is refused while the review lock is held by someone who worked on the task", by: "admin", body: { status: "done" },
    project: DISTINCT_REVIEWER, task: inReview, work: "other", worked: ["caller"], review: "caller", code: 403, error: "forbidden" },
  { name: "a human who reopens a finished task is not recorded as a worker", by: "admin", body: { status: "open" },
    workflow: LOOPED, task: { ...PR, status: "done" }, code: 200, after: { status: "open", work: null }, workers: [] },
  { name: "a human moves a blocked, low-confidence open task and takes no claim", by: "admin", body: { status: "in_progress" },
    project: { enforcementMode: "BLOCK" }, blocked: true, code: 200, after: { status: "in_progress", work: null } },
  { name: "a human moves a task another actor has claimed", by: "admin", body: { status: "review" },
    task: inProgress, work: "other", code: 200, after: { status: "review", work: "other" }, workers: ["admin"] },
  { name: "a human's move into review does not run the grounding gate", by: "admin", body: { status: "review" },
    project: DEBUG_GATED, task: debugWork, work: "admin", code: 200, after: { status: "review", work: "admin" } },
  { name: "a human's move back to open keeps the work claim", by: "admin", body: { status: "open" },
    task: inProgress, work: "admin", code: 200, after: { status: "open", work: "admin" } },
  { name: "a human approves without a review lock where self-review is allowed", by: "admin", body: { status: "done" },
    task: inReview, work: "other", code: 200, after: { status: "done", work: null } },
  { name: "an admin forces past an unmet gate on a task an agent has claimed", by: "admin",
    body: { status: "review", force: true, forceReason: "reviewed by hand" },
    task: { status: "in_progress" }, work: "other", code: 200, after: { status: "review", work: "other" } },
];

describe("POST /tasks/:id/transition beyond the v2 verbs", () => {
  it.each(TRANSITION_ONLY)("$name", async ({ name: _name, by, body, code, error, skipped, answer, after, workers, ...seed }) => {
    await expectOutcome(seed, by, "transition", body, { code, error, skipped, answer, after, workers });
  });
});

/** LOOPED plus the way back from the work stage. The backlog is no workflow state, so no edge names it. */
const RETURNS = { ...LOOPED, transitions: [...LOOPED.transitions, { from: "in_progress", to: "open" }] };

/** The claims the calling agent holds. Where the work claim is not its own, another agent holds it, unless the entry says nobody does. */
const HOLDERS = {
  none: { work: "other" },
  "none, on a task nobody holds": {},
  "the work claim": { work: "caller" },
  "the review lock": { work: "other", review: "caller" },
  both: { work: "caller", review: "caller" },
} satisfies Record<string, Pick<Seed, "work" | "review">>;

const moved = (work: Holder, review: Holder = null): Outcome => ({ code: 200, after: { status: "open", work, review } });
/** The whole message: the refusal of a work start and that of giving up a claim share a prefix. */
const forbiddenWith = (message: string): Outcome => ({ code: 403, error: "forbidden", answer: { message } });
const needsClaimScope = forbiddenWith("Missing scope: tasks:claim");
const needsStartScopes = forbiddenWith("Missing scope: tasks:claim, tasks:transition");
const holdsNoClaim = forbiddenWith(NO_CLAIM_ON_TASK_MESSAGE);
const unpromoted: Outcome = { code: 403, error: "backlog_not_promoted" };

interface ReturnRow {
  from: string;
  holds: keyof typeof HOLDERS;
  /** The answer with tasks:claim next to tasks:transition. */
  scoped: Outcome;
  /** The answer with tasks:transition alone. */
  unscoped: Outcome;
}

const TO_INITIAL: ReturnRow[] = [
  // A task no human has promoted: leaving the backlog is held to the claim scope, then refused. The holder of
  // the work claim is asked for it as the one giving the claim up, anyone else as for a work start.
  { from: "backlog", holds: "none", scoped: unpromoted, unscoped: needsStartScopes },
  { from: "backlog", holds: "the work claim", scoped: unpromoted, unscoped: needsClaimScope },
  { from: "backlog", holds: "the review lock", scoped: unpromoted, unscoped: needsStartScopes },
  { from: "backlog", holds: "both", scoped: unpromoted, unscoped: needsClaimScope },
  // The edge from the initial state to itself gives nothing up.
  { from: "open", holds: "none", scoped: moved("other"), unscoped: moved("other") },
  { from: "open", holds: "the work claim", scoped: moved("caller"), unscoped: moved("caller") },
  { from: "open", holds: "the review lock", scoped: moved("other", "caller"), unscoped: moved("other", "caller") },
  { from: "open", holds: "both", scoped: moved("caller", "caller"), unscoped: moved("caller", "caller") },
  // A work stage is left with the work claim; a review lock stays where it is.
  { from: "in_progress", holds: "none", scoped: holdsNoClaim, unscoped: holdsNoClaim },
  { from: "in_progress", holds: "the work claim", scoped: moved(null), unscoped: needsClaimScope },
  { from: "in_progress", holds: "the review lock", scoped: holdsNoClaim, unscoped: holdsNoClaim },
  { from: "in_progress", holds: "both", scoped: moved(null, "caller"), unscoped: needsClaimScope },
  // Review is left with either claim, and both claims end with the move to the initial state.
  { from: "review", holds: "none", scoped: holdsNoClaim, unscoped: holdsNoClaim },
  { from: "review", holds: "the work claim", scoped: moved(null), unscoped: needsClaimScope },
  { from: "review", holds: "the review lock", scoped: moved(null), unscoped: moved(null) },
  { from: "review", holds: "both", scoped: moved(null), unscoped: needsClaimScope },
  // A terminal state has no claim rule beyond the scope for giving up the work claim.
  { from: "done", holds: "none", scoped: moved("other"), unscoped: moved("other") },
  { from: "done", holds: "none, on a task nobody holds", scoped: moved(null), unscoped: moved(null) },
  { from: "done", holds: "the work claim", scoped: moved(null), unscoped: needsClaimScope },
  { from: "done", holds: "the review lock", scoped: moved("other", "caller"), unscoped: moved("other", "caller") },
  { from: "done", holds: "both", scoped: moved(null, "caller"), unscoped: needsClaimScope },
];

describe("an agent's move to the initial state on /transition", () => {
  describe.each(TO_INITIAL)("from $from, holding $holds", ({ from, holds, scoped, unscoped }) => {
    it.each([
      { scopes: AGENT_SCOPES, asked: "with tasks:claim", expected: scoped },
      { scopes: NO_CLAIM_SCOPE, asked: "without tasks:claim", expected: unscoped },
      { scopes: ["tasks:read", "tasks:claim"], asked: "without tasks:transition", expected: forbiddenWith("Missing scope: tasks:transition") },
    ])("$asked", async ({ scopes, expected }) => {
      await expectOutcome({ workflow: RETURNS, task: { status: from }, ...HOLDERS[holds], scopes }, "caller", "transition", { status: "open" }, expected);
    });
  });
});

const events = () => vi.mocked(logAuditEvent).mock.calls.map(([event]) => ({ action: event.action, payload: event.payload }));

/** The only way back from review is the initial state; a start leads into the first work state. */
const WAY_BACK = { ...BRANCH_GATED_START, transitions: [...BRANCH_GATED_START.transitions, { from: "review", to: "open" }] };
/** A way back to the initial state that asks for a pull request, so an admin has something to force past. */
const GATED_RETURN = {
  ...BRANCH_GATED_START,
  transitions: [{ from: "review", to: "open", requires: ["prPresent"] }, ...BRANCH_GATED_START.transitions],
};

interface BackRow extends Seed {
  name: string;
  by: "caller" | "admin";
  /** The route of the request; empty for a PATCH. */
  path: string;
  body: Record<string, unknown>;
  /** How the release names the route. */
  via: string;
  /** Who held the work claim, and starts the task again. */
  work: "caller" | "other" | "admin";
  /** Whether the route tells the claimant that changes were requested. */
  told?: true;
}

const BACK: BackRow[] = [
  { name: "/finish request_changes by the reviewer", by: "caller", path: "finish", body: REQUEST_CHANGES,
    work: "other", review: "caller", via: "task_finish", told: true },
  { name: "/finish request_changes by the author without a reviewer", by: "caller", path: "finish", body: REQUEST_CHANGES,
    work: "caller", via: "task_finish_self_approve", told: true },
  { name: "/review request_changes by the reviewer", by: "caller", path: "review", body: { action: "request_changes" },
    work: "other", review: "caller", via: "task_review", told: true },
  { name: "/transition by the reviewer", by: "caller", path: "transition", body: { status: "open" },
    work: "other", review: "caller", via: "task_transition", told: true },
  { name: "/transition by a human of a task a human claims", by: "admin", path: "transition", body: { status: "open" },
    work: "admin", via: "task_transition", told: true },
  { name: "a forced /transition past an unmet rule", by: "admin", path: "transition",
    body: { status: "open", force: true, forceReason: "sent back by hand" },
    workflow: GATED_RETURN, task: { status: "review", branchName: "feat/x" }, work: "other", via: "task_transition" },
  { name: "a PATCH by a human", by: "admin", path: "", body: { status: "open" }, work: "other", via: "task_patch" },
];

describe("a return from review to the initial state", () => {
  it.each(BACK)("by $name releases the work claim, and the task starts again", async ({ name: _name, by, path, body, via, told, ...seed }) => {
    const world = await seedWorld({ workflow: WAY_BACK, task: inReview, ...seed });
    const holder = seed.work === "admin"
      ? { type: "human", id: (world.admin as Extract<Actor, { type: "human" }>).userId }
      : { type: "agent", id: world[seed.work as "caller" | "other"].tokenId };

    const res = await send(world, by, path, body);

    expect(res.status, await res.clone().text()).toBe(200);
    expect(await world.read()).toMatchObject({ status: "open", work: null, review: null });
    expect((await db.task.findUniqueOrThrow({ where: { id: world.taskId } })).claimedAt).toBeNull();
    const released = events().filter((event) => event.action === "task.released");
    expect(released).toEqual([{
      action: "task.released",
      payload: { actorType: by === "admin" ? "human" : "agent", claimType: "work", via, priorHolder: holder },
    }]);
    expect(vi.mocked(emitChangesRequestedSignal).mock.calls.map(([, , userId, agentId]) => [userId, agentId])).toEqual(
      told ? [holder.type === "human" ? [holder.id, null] : [null, holder.id]] : [],
    );

    const again = await send(world, seed.work!, "start", {});

    expect(again.status, await again.clone().text()).toBe(200);
    expect(await world.read()).toMatchObject({ status: "in_progress", work: seed.work });
  });
});

/** A way back out of review that asks for a branch; taking it releases the review lock. */
const GATED_KICKBACK = {
  ...BRANCH_GATED_START,
  transitions: [...BRANCH_GATED_START.transitions, { from: "review", to: "in_progress", requires: ["branchPresent"] }],
};

interface ForcedRow extends Seed {
  name: string;
  body: { status: string; forceReason?: string };
  /** The gates the move skips; none leaves it unmarked. */
  bypassed: string[];
  /** Who gets the force signal. */
  told: Holder[];
  after: NonNullable<Outcome["after"]>;
}

const DONE = { status: "done", forceReason: "closed by hand" };
const ENDED_UNCLAIMED = { status: "done", work: null };
const NO_PR = { status: "in_progress" };

const FORCED: ForcedRow[] = [
  { name: "a move to the end without a review lock under a distinct reviewer", body: DONE,
    project: DISTINCT_REVIEWER, task: inProgress, work: "other",
    bypassed: ["distinct_reviewer"], told: ["other"], after: ENDED_UNCLAIMED },
  { name: "a move past a review lock held by someone who worked on the task", body: DONE,
    project: DISTINCT_REVIEWER, task: inReview, work: "other", worked: ["caller"], review: "caller",
    bypassed: ["distinct_reviewer"], told: ["caller", "other"], after: ENDED_UNCLAIMED },
  { name: "a move past the reviewer gate and unmet rules at once", body: DONE,
    project: DISTINCT_REVIEWER, task: NO_PR, work: "other",
    bypassed: ["distinct_reviewer", "branchPresent", "prPresent"], told: ["other"], after: ENDED_UNCLAIMED },
  { name: "a move to the end past unmet rules alone", body: DONE, task: NO_PR, work: "other",
    bypassed: ["branchPresent", "prPresent"], told: ["other"], after: ENDED_UNCLAIMED },
  { name: "a move out of review past an unmet rule, which releases the review lock",
    body: { status: "in_progress", forceReason: "sent back by hand" },
    workflow: GATED_KICKBACK, task: { status: "review" }, work: "other", review: "caller",
    bypassed: ["branchPresent"], told: ["caller", "other"], after: { status: "in_progress", work: "other" } },
  { name: "a move by an admin who holds the work claim", body: DONE, task: NO_PR, work: "admin", review: "other",
    bypassed: ["branchPresent", "prPresent"], told: ["other"], after: ENDED_UNCLAIMED },
  { name: "a move past a claimant who is also the reviewer", body: DONE,
    project: DISTINCT_REVIEWER, task: inReview, work: "other", review: "other",
    bypassed: ["distinct_reviewer"], told: ["other"], after: ENDED_UNCLAIMED },
  { name: "a move into review under a distinct reviewer, with no reason", body: { status: "review" },
    project: DISTINCT_REVIEWER, task: inProgress, work: "other",
    bypassed: [], told: [], after: { status: "review", work: "other" } },
  { name: "a move the reviewer gate allows, with no reason", body: { status: "done" },
    project: DISTINCT_REVIEWER, task: inReview, work: "other", review: "caller",
    bypassed: [], told: [], after: ENDED_UNCLAIMED },
  { name: "a move with nothing to skip, with no reason", body: { status: "done" }, task: inProgress, work: "other",
    bypassed: [], told: [], after: ENDED_UNCLAIMED },
  { name: "a move with nothing to skip, with a blank reason", body: { status: "done", forceReason: "  " },
    task: inProgress, work: "other", bypassed: [], told: [], after: ENDED_UNCLAIMED },
  { name: "a move with nothing to skip, with a reason", body: DONE, task: inProgress, work: "other",
    bypassed: [], told: [], after: ENDED_UNCLAIMED },
];

describe("an admin's forced transition", () => {
  it.each(FORCED)("$name", async ({ name: _name, body, bypassed, told, after, ...seed }) => {
    const world = await expectOutcome(seed, "admin", "transition", { ...body, force: true }, { code: 200, after });
    const change = { from: seed.task!.status, to: body.status };
    expect(events()).toEqual([bypassed.length > 0
      ? { action: "task.transitioned.forced", payload: { ...change, actorType: "human", forcedRules: bypassed, forceReason: body.forceReason } }
      : { action: "task.transitioned", payload: { ...change, actorType: "human" } }]);
    expect(await world.forceSignals()).toEqual(told.map((to) => ({
      to, forceTransition: { ...change, forcedRules: bypassed, forceReason: body.forceReason },
    })));
  });

  it.each([
    { name: "no reason past the reviewer gate", forceReason: undefined, bypassed: "distinct_reviewer",
      seed: { project: DISTINCT_REVIEWER, task: inProgress, work: "other" } as Seed },
    { name: "an empty reason past unmet rules", forceReason: "", bypassed: "branchPresent, prPresent",
      seed: { task: NO_PR, work: "other" } as Seed },
    { name: "a blank reason past both", forceReason: " \n ", bypassed: "distinct_reviewer, branchPresent, prPresent",
      seed: { project: DISTINCT_REVIEWER, task: NO_PR, work: "other" } as Seed },
  ])("with $name is refused before anything is written", async ({ forceReason, bypassed, seed }) => {
    const world = await expectOutcome(seed, "admin", "transition", { status: "done", force: true, forceReason },
      { code: 400, error: "bad_request", answer: { message: `forceReason is required: this forced transition bypasses ${bypassed}` } });
    expect(events()).toEqual([]);
    expect(await world.forceSignals()).toEqual([]);
  });
});

describe("the audit trail", () => {

  it.each([
    { name: "a start records the claim next to the status change", to: "in_progress", seed: {} as Seed,
      after: { status: "in_progress", work: "caller" as const }, claim: "task.claimed" },
    { name: "a return to the initial state records the release", to: "open", seed: { task: inProgress, work: "caller" } as Seed,
      after: { status: "open", work: null }, claim: "task.released" },
  ])("$name", async ({ to, seed, after, claim }) => {
    await expectOutcome(seed, "caller", "transition", { status: to }, { code: 200, after });
    expect(events()).toContainEqual({ action: claim, payload: expect.objectContaining({ actorType: "agent", via: "task_transition" }) });
    expect(events()).toContainEqual({ action: "task.transitioned", payload: expect.objectContaining({ to, actorType: "agent" }) });
  });

  it.each([
    { name: "an agent's move on /transition", by: "caller" as const, path: "transition", body: { status: "review" } },
    { name: "a human's finish", by: "admin" as const, path: "finish", body: {} },
  ])("a bypassed grounding gate records actor and session: $name", async ({ by, path, body }) => {
    const task = { ...inProgress, metadata: { debugFlavor: true, groundingSessionId: "session-of-the-task" } };
    const { admin } = await expectOutcome({ task, work: by }, by, path, body, { code: 200, after: { status: "review", work: by } });
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: "task.grounding_gate.bypassed",
      actorId: by === "admin" ? admin.userId : undefined,
      payload: { reason: "requireGroundingForDebug=false", sessionId: "session-of-the-task", actorType: by === "admin" ? "human" : "agent" },
    }));
  });

  it("a move into review on /transition records the status change and nothing else", async () => {
    await expectOutcome({ task: inProgress, work: "caller" }, "caller", "transition", { status: "review" },
      { code: 200, after: { status: "review", work: "caller" } });
    expect(events()).toEqual([{ action: "task.transitioned", payload: { from: "in_progress", to: "review", actorType: "agent" } }]);
  });

  it.each(["caller", "admin"] as const)("/start by the %s records who claimed and the branch it stored", async (by) => {
    const { caller, admin } = await expectOutcome({}, by, "start", { branchName: "feat/y" }, { code: 200, after: { status: "in_progress", work: by } });
    const human = by === "admin";
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: "task.claimed",
      actorId: human ? admin.userId : undefined,
      payload: { actorType: human ? "human" : "agent", actorId: human ? admin.userId : caller.tokenId, via: "task_start", foldedBranchName: "feat/y" },
    }));
  });

  // A stored blank name is none: the name sent with the start wins over it. Any other stored name stays.
  it.each([
    { stored: null, sent: "feat/new", kept: "feat/new" },
    { stored: "", sent: "feat/new", kept: "feat/new" },
    { stored: "   ", sent: "feat/new", kept: "feat/new" },
    { stored: "feat/old", sent: "feat/new", kept: "feat/old" },
    { stored: "", sent: undefined, kept: "" },
  ])("/start on a stored branch $stored with $sent keeps $kept", async ({ stored, sent, kept }) => {
    const world = await expectOutcome({ task: { branchName: stored } }, "caller", "start", { branchName: sent },
      { code: 200, after: { status: "in_progress", work: "caller" } });
    expect((await db.task.findUniqueOrThrow({ where: { id: world.taskId } })).branchName).toBe(kept);
  });

  it("/start passes the branch gate on a blank stored branch with the name sent", async () => {
    await expectOutcome({ workflow: BRANCH_GATED_START, task: { branchName: " " } }, "caller", "start", { branchName: "feat/new" },
      { code: 200, after: { status: "in_progress", work: "caller" } });
  });

  it.each([["start", {}], ["transition", { status: "in_progress" }]])("/%s without write access is refused before the start decision records anything", async (path, body) => {
    await expectOutcome({ project: { enforcementMode: "BLOCK" }, foreignViewer: true }, "caller", path, body,
      { code: 403, error: "forbidden", answer: { message: "Requires write access (PROJECT_VIEWER is read-only)" } });
    expect(events()).toEqual([]);
  });

  it.each(["start", "claim"])("/%s of a task that only an end leads out of is refused before any event is recorded", async (path) => {
    await expectOutcome({ project: { enforcementMode: "BLOCK" }, workflow: CLOSE_ONLY }, "caller", path, {},
      { code: 409, error: "bad_state" });
    expect(events()).toEqual([]);
  });

  it("a start on /transition names the gates it skipped", async () => {
    await expectOutcome({ project: { githubRepo: "acme/thing" }, workflow: CI_GATED_START, task: { ...PR, deliverableRepo: "acme/other" } }, "caller", "transition",
      { status: "in_progress" }, { code: 200, skipped: ["ciGreen"], after: { status: "in_progress", work: "caller" } });
    expect(events()).toContainEqual({
      action: "task.transitioned",
      payload: expect.objectContaining({ skippedGates: [expect.objectContaining({ rule: "ciGreen" })] }),
    });
  });

  it.each([
    { name: "a work claimant's approval on /transition", seed: { task: inReview, work: "caller", review: "other" } as Seed,
      path: "transition", body: { status: "done" }, reason: "self_review" },
    { name: "an approval of a task nobody is recorded for", seed: { task: inReview, review: "caller" } as Seed,
      path: "transition", body: { status: "done" }, reason: "no_work_actor" },
    { name: "a finish that skips the review", seed: { workflow: NO_REVIEW, task: inProgress, work: "caller" } as Seed,
      path: "finish", body: {}, reason: "self_review" },
  ])("$name under a distinct reviewer records the refusal", async ({ seed, path, body, reason }) => {
    await expectOutcome({ project: DISTINCT_REVIEWER, ...seed }, "caller", path, body, { code: 403, error: "forbidden" });
    expect(events()).toEqual([
      { action: "task.review_rejected_self_reviewer", payload: expect.objectContaining({ reason, endpoint: path === "finish" ? "task_finish" : path }) },
    ]);
  });
});

describe("the offer of a task that /transition moves to open", () => {
  it.each([
    { name: "a work claimant's return is offered under the token's name", by: "caller" as const, to: "open", offered: "agent" as const,
      seed: { task: inProgress, work: "caller" } as Seed, after: { status: "open", work: null } },
    { name: "a human's reopen is offered under the human's name", by: "admin" as const, to: "open", offered: "human" as const,
      seed: { workflow: LOOPED, task: { status: "done" } } as Seed, after: { status: "open", work: null } },
    { name: "an edge from open to itself offers nothing", by: "caller" as const, to: "open", offered: null,
      seed: { workflow: LOOPED } as Seed, after: { status: "open", work: null } },
    { name: "a move that does not reach open offers nothing", by: "caller" as const, to: "in_progress", offered: null,
      seed: { task: inReview, work: "other", review: "caller" } as Seed, after: { status: "in_progress", work: "other" as const } },
  ])("$name", async ({ by, to, offered, seed, after }) => {
    const world = await expectOutcome(seed, by, "transition", { status: to }, { code: 200, after });
    // The seeded token is named by its id, the seeded human has no name.
    const actorName = offered === "agent" ? world.caller.tokenId : "Human";
    expect(vi.mocked(emitTaskAvailableSignal).mock.calls).toEqual(
      offered ? [[world.taskId, world.projectId, offered, actorName]] : [],
    );
  });
});

describe("a task enrolled in Grounding", () => {
  let enrolled: Awaited<ReturnType<typeof completionStore>>;
  const WORKER = `agent:${ids.agent}`;
  const REVIEWER = "00000000-0000-4000-8000-0000000000b2";
  const worker: Actor = completionActor;
  const reviewer: Actor = { ...completionActor, tokenId: REVIEWER };
  const human: Actor = { type: "human", userId: ids.user, teamId: ids.team };
  const bystander = randomUUID();
  const DISCARDED_IS_TERMINAL = { ...NO_REVIEW, states: [...states("backlog", "open", "in_progress", "done"), { name: "abandoned", label: "abandoned", terminal: true }] };

  beforeAll(async () => {
    enrolled = await completionStore();
    shared.db = enrolled.db;
    await enrolled.db.agentToken.create({ data: { id: REVIEWER, teamId: ids.team, createdById: ids.user, name: "Reviewer", tokenHash: REVIEWER, scopes: completionActor.scopes } });
    // A second human: the acting one is never told.
    await enrolled.db.user.create({ data: { id: bystander, login: `bystander-${bystander}` } });
    await enrolled.db.teamMember.create({ data: { teamId: ids.team, userId: bystander, role: "HUMAN_MEMBER" } });
  }, 60000);
  afterAll(async () => {
    shared.db = db;
    if (enrolled) await enrolled.close();
  });

  interface EnrolledRow {
    name: string;
    by: Actor;
    method?: "PATCH";
    path?: string;
    body: Record<string, unknown>;
    mode?: "AWAITS_CONFIRMATION";
    workflow?: Record<string, unknown>;
    task?: Partial<Prisma.TaskUncheckedUpdateInput>;
    code: number;
    message?: string;
    /** The request leaves the task row as it was. */
    unwritten?: true;
    status: string;
    workers: string[];
    /** The paths named by the self_merge_notice rows afterwards, one per told human. */
    notices?: string[];
  }
  const inReviewBy = (token: string) => ({ status: "review", reviewClaimedByAgentId: token, reviewClaimedAt: new Date() });
  const SUBMITTED = { branchName: "branch", prUrl: "https://github.com/acme/repo/pull/42", prNumber: 42 };
  const ROWS: EnrolledRow[] = [
    { name: "the work claimant does not end it from a work state", by: worker, path: "/transition", body: { status: "done" }, code: 403, status: "in_progress", workers: [] },
    { name: "the work claimant ends it where the merge awaits confirmation", by: worker, path: "/transition", body: { status: "done" }, mode: "AWAITS_CONFIRMATION",
      code: 200, status: "done", workers: [WORKER], notices: ["task_transition"] },
    { name: "the work claimant approves its own work on /review", by: worker, path: "/review", body: { action: "approve" }, mode: "AWAITS_CONFIRMATION",
      task: { status: "review", reviewClaimedByAgentId: ids.agent, reviewClaimedAt: new Date() }, code: 200, status: "done", workers: [], notices: ["task_review"] },
    { name: "the work claimant approves its own work on /finish", by: worker, path: "/finish", body: { outcome: "approve" }, mode: "AWAITS_CONFIRMATION",
      task: { status: "review" }, code: 200, status: "done", workers: [], notices: ["task_finish"] },
    { name: "a human who worked on it patches it to the end", by: human, method: "PATCH", body: { status: "done" }, mode: "AWAITS_CONFIRMATION",
      task: { status: "review", workActors: [`user:${ids.user}`] }, code: 200, status: "done", workers: [`user:${ids.user}`], notices: ["task_patch"] },
    { name: "a distinct reviewer approves where the merge awaits confirmation", by: reviewer, path: "/transition", body: { status: "done" }, mode: "AWAITS_CONFIRMATION",
      task: inReviewBy(REVIEWER), code: 200, status: "done", workers: [] },
    { name: "a human ends it from a work state past another worker", by: human, path: "/transition", body: { status: "done" }, mode: "AWAITS_CONFIRMATION",
      task: { workActors: [WORKER] }, code: 200, status: "done", workers: [WORKER, `user:${ids.user}`], notices: ["task_transition"] },
    { name: "a human patches it to the end from a work state past another worker", by: human, method: "PATCH", body: { status: "done" }, mode: "AWAITS_CONFIRMATION",
      task: { workActors: [WORKER] }, code: 200, status: "done", workers: [WORKER, `user:${ids.user}`], notices: ["task_patch"] },
    { name: "a human ends it from the initial state past another worker", by: human, path: "/transition", body: { status: "done" }, mode: "AWAITS_CONFIRMATION",
      workflow: DIRECT_CLOSE, task: { status: "open", claimedByAgentId: null, workActors: [WORKER] }, code: 200, status: "done", workers: [WORKER, `user:${ids.user}`], notices: ["task_transition"] },
    { name: "a human patches it to the end from the initial state past another worker", by: human, method: "PATCH", body: { status: "done" }, mode: "AWAITS_CONFIRMATION",
      workflow: DIRECT_CLOSE, task: { status: "open", claimedByAgentId: null, workActors: [WORKER] }, code: 200, status: "done", workers: [WORKER, `user:${ids.user}`], notices: ["task_patch"] },
    { name: "an admin forces it from a work state past another worker", by: human, path: "/transition", body: { status: "done", force: true, forceReason: "closed by hand" }, mode: "AWAITS_CONFIRMATION",
      task: { workActors: [WORKER] }, code: 200, status: "done", workers: [WORKER] },
    { name: "an admin who worked on it forces it to the end and is reported", by: human, path: "/transition", body: { status: "done", force: true, forceReason: "closed by hand" }, mode: "AWAITS_CONFIRMATION",
      task: { workActors: [`user:${ids.user}`] }, code: 200, status: "done", workers: [`user:${ids.user}`], notices: ["task_transition"] },
    { name: "the finish of a workflow without a review state is refused", by: worker, path: "/finish", body: {}, workflow: NO_REVIEW, code: 403, status: "in_progress", workers: [] },
    { name: "the finish of a workflow without a review state lands where the merge awaits confirmation", by: worker, path: "/finish", body: {}, workflow: NO_REVIEW, mode: "AWAITS_CONFIRMATION",
      code: 200, status: "done", workers: [WORKER], notices: ["task_finish"] },
    { name: "a move into review records the actor", by: worker, path: "/transition", body: { status: "review" }, code: 200, status: "review", workers: [WORKER] },
    { name: "an agent that moves an open task to a work state is recorded", by: worker, path: "/transition", body: { status: "in_progress" },
      task: { status: "open", claimedByAgentId: null }, code: 200, status: "in_progress", workers: [WORKER] },
    { name: "a human who moves it back to the initial state is recorded", by: human, method: "PATCH", body: { status: "open" }, code: 200, status: "open", workers: [`user:${ids.user}`] },
    { name: "a distinct reviewer approves and is not recorded", by: reviewer, path: "/transition", body: { status: "done" }, task: inReviewBy(REVIEWER), code: 200, status: "done", workers: [] },
    { name: "a reviewer who worked on it before does not approve", by: reviewer, path: "/transition", body: { status: "done" },
      task: { ...inReviewBy(REVIEWER), workActors: [`agent:${REVIEWER}`] }, code: 403, status: "review", workers: [`agent:${REVIEWER}`] },
    { name: "a reviewer who requests changes is not recorded", by: reviewer, path: "/transition", body: { status: "in_progress" }, task: inReviewBy(REVIEWER), code: 200, status: "in_progress", workers: [] },
    { name: "an admin forces it to the end and is not recorded", by: human, path: "/transition", body: { status: "done", force: true, forceReason: "closed by hand" },
      code: 200, status: "done", workers: [] },
    { name: "a backlog discard is no approval, and no work", by: human, method: "PATCH", body: { status: "abandoned" }, workflow: DISCARDED_IS_TERMINAL,
      task: { status: "backlog", claimedByAgentId: null }, code: 200, status: "abandoned", workers: [] },
    { name: "a promotion from the backlog is no work", by: human, method: "PATCH", body: { status: "open" },
      task: { status: "backlog", claimedByAgentId: null }, code: 200, status: "open", workers: [] },
    { name: "a submitted pull request records the actor", by: worker, path: "/submit-pr",
      body: { branchName: "branch", prUrl: "https://github.com/acme/repo/pull/42", prNumber: 42 }, code: 200, status: "in_progress", workers: [WORKER] },
    { name: "a repeated submission writes nothing", by: worker, path: "/submit-pr", task: { workActors: [WORKER], ...SUBMITTED }, unwritten: true,
      body: SUBMITTED, code: 200, status: "in_progress", workers: [WORKER] },
    { name: "a merge by someone who worked on it is refused as a self-merge", by: reviewer, path: "/merge", body: {}, task: { ...inReviewBy(REVIEWER), workActors: [`agent:${REVIEWER}`] },
      code: 403, message: "Self-merge is blocked: a distinct reviewer must merge", status: "review", workers: [`agent:${REVIEWER}`] },
    { name: "an agent that patches the PR number is recorded", by: worker, method: "PATCH", body: { prNumber: 42 }, code: 200, status: "in_progress", workers: [WORKER] },
    { name: "an agent that patches the PR url is recorded", by: worker, method: "PATCH", body: { prUrl: "https://github.com/acme/repo/pull/42" }, code: 200, status: "in_progress", workers: [WORKER] },
    { name: "an agent that patches the branch is recorded", by: worker, method: "PATCH", body: { branchName: "branch" }, code: 200, status: "in_progress", workers: [WORKER] },
    { name: "an agent that patches only the result is not recorded", by: worker, method: "PATCH", body: { result: "notes" }, code: 200, status: "in_progress", workers: [] },
    { name: "a human who patches the PR number is not recorded", by: human, method: "PATCH", body: { prNumber: 42 }, task: { prNumber: null }, code: 200, status: "in_progress", workers: [] },
  ];

  /** The request on the mounted routers, as `by`; the Grounding routers pass a task without an enrollment through. */
  async function send(f: Awaited<ReturnType<typeof completionFixture>>, row: { by: Actor; method?: "PATCH"; path?: string; url?: string; body: Record<string, unknown> }) {
    const app = new Hono<{ Variables: AppVariables }>();
    app.use("*", async (c, next) => {
      c.set("actor", row.by);
      c.set("groundingRemoteTargetGuard", null);
      await next();
    });
    const scope = { projectIds: new Set([f.projectId]), repos: new Set<string>() };
    const deps = { db: enrolled.db, service: f.service, scope, remoteGuard: createGroundingRemoteTargetGuard({ db: enrolled.db, scope }) };
    app.route("/", createGroundingRouter(f.attempts));
    app.route("/", createGroundingDirectTaskRouter(deps));
    app.route("/", createGroundingTaskCompletionRouter(deps, false));
    app.route("/", taskRouter);
    app.route("/github", githubRouter);
    return app.request(row.url ?? `/tasks/${f.taskId}${row.path ?? ""}`, {
      method: row.method ?? "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify(row.body),
    });
  }

  // An agent holds one active claim: a row starts without the claims of the rows before it.
  beforeEach(async () => {
    await enrolled.db.task.updateMany({ data: { claimedByAgentId: null, claimedByUserId: null, reviewClaimedByAgentId: null, reviewClaimedByUserId: null } });
  });

  it.each(ROWS)("$name", async (row) => {
    const f = await completionFixture(enrolled, "OFF");
    await enrolled.db.project.update({ where: { id: f.projectId }, data: { governanceMode: row.mode ?? "REQUIRES_DISTINCT_REVIEWER" } });
    if (row.workflow) {
      await enrolled.db.workflow.create({ data: { projectId: f.projectId, name: "Custom", isDefault: true, definition: row.workflow as Prisma.InputJsonValue } });
    }
    if (row.task) await enrolled.db.task.update({ where: { id: f.taskId }, data: row.task });
    const before = await f.task();

    const res = await send(f, row);

    const answer = await res.text();
    expect(res.status, answer).toBe(row.code);
    if (row.message) expect(answer).toContain(row.message);
    const { status, workActors, updatedAt } = await f.task();
    if (row.unwritten) expect(updatedAt).toEqual(before.updatedAt);
    expect({ status, workers: workActors }).toEqual({ status: row.status, workers: row.workers });
    const notices = await enrolled.db.signal.findMany({ where: { taskId: f.taskId, type: "self_merge_notice" } });
    // Two humans; an acting one is left out.
    const humans = row.by.type === "human" ? 1 : 2;
    expect(notices.map((notice) => (notice.context as { via: string }).via)).toEqual(
      (row.notices ?? []).flatMap((via) => Array<string>(humans).fill(via)),
    );
    // No merge ran, so the audit names no merge commit.
    const audits = await enrolled.db.auditLog.findMany({ where: { taskId: f.taskId, action: "task.self_merge_notice_emitted" } });
    expect(audits.map((audit) => audit.payload)).toMatchObject(
      (row.notices ?? []).map((via) => ({ via, recipientCount: humans, mergeSha: null })),
    );
  });

  // A generation is superseded by a write that changes the task, not by one that loses.
  it.each([
    { name: "a start on /transition that loses its claim write leaves the generation", held: true,
      code: 409, answered: "merge_in_progress", status: "open", superseded: 0 },
    { name: "a start on /transition that takes the claim supersedes the generation", held: false,
      code: 200, answered: "in_progress", status: "in_progress", superseded: 1 },
  ])("$name", async ({ held, code, answered, status, superseded }) => {
    const f = await completionFixture(enrolled);
    // A live merge reservation passes the start decision and stops the claim write.
    await enrolled.db.task.update({ where: { id: f.taskId }, data: { status: "open", claimedByAgentId: null, mergeReservedAt: held ? new Date() : null } });
    const generation = async () => (await enrolled.db.groundingBinding.findUniqueOrThrow({ where: { taskId: f.taskId } })).contextRevision;
    const before = await generation();

    const res = await send(f, { by: worker, path: "/transition", body: { status: "in_progress" } });

    const answer = await res.text();
    expect(res.status, answer).toBe(code);
    expect(answer).toContain(answered);
    expect((await f.task()).status).toBe(status);
    expect(await generation()).toBe(before + superseded);
  });

  // What the work claimant, as read before the write, is told about a move out
  // of review on /transition. `twin` is the /review decision of the same move:
  // its signal on a second task has to be the same one.
  const TWO_REVIEWS = {
    initialState: "open",
    states: states("open", "in_progress", "review", "qa", "done"),
    transitions: [
      { from: "open", to: "in_progress" }, { from: "in_progress", to: "review" }, { from: "review", to: "qa" },
      { from: "review", to: "done" }, { from: "qa", to: "done" },
    ],
  };
  const DISCARD_FROM_REVIEW = {
    ...BRANCH_GATED_START,
    states: [...BRANCH_GATED_START.states, { name: "abandoned", label: "abandoned", terminal: true }],
    transitions: [...BRANCH_GATED_START.transitions, { from: "review", to: "abandoned" }],
  };
  type Told = { type: "task_approved" | "changes_requested" | "task_force_transitioned"; to: "agent" | "human" };
  interface DecisionRow {
    name: string;
    by: Actor;
    to: string;
    force?: true;
    workflow?: Record<string, unknown>;
    task?: Prisma.TaskUncheckedUpdateInput;
    twin?: "approve" | "request_changes";
    told: Told[];
    /** Where an enrolled task differs. */
    enrolled?: Told[];
  }
  const locked = inReviewBy(REVIEWER);
  const changes = (to: Told["to"] = "agent"): Told => ({ type: "changes_requested", to });
  const approved = (to: Told["to"] = "agent"): Told => ({ type: "task_approved", to });
  const forced: Told = { type: "task_force_transitioned", to: "agent" };
  const DECISIONS: DecisionRow[] = [
    { name: "a reviewer requests changes", by: reviewer, to: "in_progress", task: locked, twin: "request_changes", told: [changes()] },
    { name: "a reviewer approves", by: reviewer, to: "done", task: locked, twin: "approve", told: [approved()] },
    { name: "a human requests changes of a task a human claims", by: human, to: "in_progress",
      task: { status: "review", claimedByAgentId: null, claimedByUserId: bystander }, twin: "request_changes", told: [changes("human")] },
    { name: "a human approves a task a human claims", by: human, to: "done",
      task: { status: "review", claimedByAgentId: null, claimedByUserId: bystander }, twin: "approve", told: [approved("human")] },
    { name: "the claimant takes back its own submission", by: worker, to: "in_progress", task: { status: "review" }, told: [changes()] },
    { name: "a return to the initial state releases the claim", by: reviewer, to: "open", task: locked, workflow: WAY_BACK, told: [changes()] },
    { name: "a task without a claimant", by: human, to: "in_progress", task: { status: "review", claimedByAgentId: null }, told: [] },
    { name: "an approval without a claimant", by: human, to: "done", task: { status: "review", claimedByAgentId: null }, told: [] },
    { name: "a move to abandoned", by: reviewer, to: "abandoned", task: locked, workflow: DISCARD_FROM_REVIEW, told: [] },
    { name: "a move to another review state", by: reviewer, to: "qa", task: locked, workflow: TWO_REVIEWS, told: [] },
    { name: "an end that no review led to", by: human, to: "done", workflow: NO_REVIEW, told: [] },
    { name: "a forced move past a rule", by: human, to: "open", force: true, workflow: GATED_RETURN,
      task: { status: "review", prUrl: null, prNumber: null }, told: [forced] },
    { name: "a forced approval past a rule", by: human, to: "done", force: true,
      workflow: { ...BRANCH_GATED_START, transitions: [{ from: "review", to: "done", requires: ["prPresent"] }, ...BRANCH_GATED_START.transitions.filter((t) => !(t.from === "review" && t.to === "done"))] },
      task: { status: "review", prUrl: null, prNumber: null }, told: [forced] },
    // Without an enrollment a force that skips nothing marks no force; an enrolled task reports every one.
    { name: "a force with nothing to skip", by: human, to: "in_progress", force: true, task: { status: "review" }, told: [changes()], enrolled: [forced] },
  ];

  it.each(DECISIONS.flatMap((row) => [true, false].map((enrollment) => ({ ...row, enrollment, on: enrollment ? "enrolled" : "not enrolled" }))))(
    "/transition out of review, $name ($on)",
    async (row) => {
      const seed = async () => {
        await enrolled.db.task.updateMany({ data: { claimedByAgentId: null, claimedByUserId: null, reviewClaimedByAgentId: null, reviewClaimedByUserId: null } });
        const f = await completionFixture(enrolled, "OFF");
        if (!row.enrollment) await enrolled.db.groundingCohort.delete({ where: { taskId: f.taskId } });
        await enrolled.db.project.update({ where: { id: f.projectId }, data: { governanceMode: "AWAITS_CONFIRMATION" } });
        if (row.workflow) {
          await enrolled.db.workflow.create({ data: { projectId: f.projectId, name: "Custom", isDefault: true, definition: row.workflow as Prisma.InputJsonValue } });
        }
        // No pull request number: an end would otherwise read its head from GitHub.
        await enrolled.db.task.update({ where: { id: f.taskId }, data: { prNumber: null, ...row.task } });
        return f;
      };
      const signals = async (taskId: string) => {
        for (const emitter of [emitChangesRequestedSignal, emitTaskApprovedSignal, emitForceTransitionedSignal]) {
          await Promise.all(vi.mocked(emitter).mock.results.map((result) => result.value));
        }
        const rows = await enrolled.db.signal.findMany({
          where: { taskId, type: { in: ["task_approved", "changes_requested", "task_force_transitioned"] } },
        });
        // The slug is the one context field that differs between two seeded tasks.
        return rows.map(({ type, recipientAgentId, recipientUserId, context, acknowledgedAt }) =>
          ({ type, recipientAgentId, recipientUserId, context: { ...(context as object), projectSlug: undefined }, acknowledgedAt }));
      };
      shared.githubToken = null;
      const f = await seed();

      const res = await send(f, { by: row.by, path: "/transition", body: { status: row.to, ...(row.force ? { force: true, forceReason: "by hand" } : {}) } });

      expect(res.status, await res.clone().text()).toBe(200);
      const sent = await signals(f.taskId);
      const claimant = (to: Told["to"]) => to === "agent"
        ? { recipientAgentId: ids.agent, recipientUserId: null }
        : { recipientAgentId: null, recipientUserId: bystander };
      expect(sent).toMatchObject(((row.enrollment && row.enrolled) || row.told).map(({ type, to }) => (
        { type, ...claimant(to), context: { taskTitle: "Exact task", taskStatus: row.to }, acknowledgedAt: null }
      )));
      if (row.twin) {
        const second = await seed();
        const decided = await send(second, { by: row.by, path: "/review", body: { action: row.twin } });
        expect(decided.status, await decided.clone().text()).toBe(200);
        expect(sent).toEqual(await signals(second.taskId));
      }
    },
  );

  // The writers of the PR link. A PATCH that moves a task into or out of review
  // and relinks it is written by the REST handler only without an enrollment.
  it.each<[string, Actor, "PATCH" | undefined, string, Record<string, unknown>, Prisma.TaskUncheckedUpdateInput?]>([
    ["a submission", worker, undefined, "/submit-pr", { ...SUBMITTED }],
    ["an agent's PATCH", worker, "PATCH", "", { prUrl: SUBMITTED.prUrl }],
    ["a human's PATCH", human, "PATCH", "", { prUrl: SUBMITTED.prUrl }],
    ["a human's PATCH that also moves the task", human, "PATCH", "", { status: "open", prUrl: SUBMITTED.prUrl }],
    ["a human's PATCH into review, without an enrollment", human, "PATCH", "", { status: "review", prUrl: SUBMITTED.prUrl }, { status: "in_progress" }],
    ["a human's PATCH out of review, without an enrollment", human, "PATCH", "", { status: "in_progress", prUrl: SUBMITTED.prUrl }, { status: "review" }],
  ])("%s with another pull request drops the recorded merge", async (_name, by, method, path, body, unenrolled) => {
    const f = await completionFixture(enrolled, "OFF");
    if (unenrolled) await enrolled.db.groundingCohort.delete({ where: { taskId: f.taskId } });
    await enrolled.db.task.update({ where: { id: f.taskId }, data: { ...unenrolled, prUrl: "https://github.com/acme/repo/pull/7", prNumber: 7, autoMergeSha: "a".repeat(40) } });

    const res = await send(f, { by, method, path, body });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(await f.task()).toMatchObject({ prUrl: SUBMITTED.prUrl, prNumber: 42, autoMergeSha: null });
  });

  // With nobody recorded as having worked on the task, no caller can be shown to
  // be distinct from its author: every route that refuses for that says so.
  describe("refuses while nobody is recorded as having worked on the task", () => {
    const APPROVAL = "nobody is recorded as having worked on this task, so nobody can be shown to be distinct from its author";
    const MERGE = "Nobody is recorded as having worked on this task and no merge is recorded for it";
    const UNLOCKED = { status: "review", claimedByAgentId: null };
    const LOCKED = { ...inReviewBy(REVIEWER), claimedByAgentId: null };
    /** A recorded merge passes the self-merge gate, so the approval gate answers. */
    const MERGED = { ...LOCKED, autoMergeSha: "a".repeat(40) };
    const BOTH_KINDS = ["enrolled", "none"] as const;

    interface Refusal {
      route: string;
      on: readonly ("enrolled" | "none")[];
      by: Actor;
      method?: "PATCH";
      path?: string;
      /** The GitHub merge route, which names the task in its body. */
      github?: true;
      body?: Record<string, unknown>;
      task: Prisma.TaskUncheckedUpdateInput;
      message: string;
      /** The error code where it is not `forbidden` on a task without an enrollment. */
      restError?: "self_merge_blocked";
    }
    const REFUSALS: Refusal[] = [
      { route: "/finish approve", on: BOTH_KINDS, by: reviewer, path: "/finish", body: { outcome: "approve" }, task: LOCKED, message: APPROVAL },
      { route: "/review approve", on: BOTH_KINDS, by: reviewer, path: "/review", body: { action: "approve" }, task: LOCKED, message: APPROVAL },
      { route: "/transition by an agent", on: BOTH_KINDS, by: reviewer, path: "/transition", body: { status: "done" }, task: LOCKED, message: APPROVAL },
      { route: "/transition by a human", on: BOTH_KINDS, by: human, path: "/transition", body: { status: "done" }, task: LOCKED, message: APPROVAL },
      { route: "PATCH by a human", on: BOTH_KINDS, by: human, method: "PATCH", body: { status: "done" }, task: LOCKED, message: APPROVAL },
      { route: "/review/claim", on: BOTH_KINDS, by: reviewer, path: "/review/claim", task: UNLOCKED, message: APPROVAL },
      { route: "/start of a review", on: BOTH_KINDS, by: reviewer, path: "/start", task: UNLOCKED, message: APPROVAL },
      { route: "/merge", on: BOTH_KINDS, by: reviewer, path: "/merge", task: LOCKED, message: MERGE, restError: "self_merge_blocked" },
      { route: "/merge of a task with a recorded merge", on: BOTH_KINDS, by: reviewer, path: "/merge", task: MERGED, message: APPROVAL },
      { route: "a merge attempt", on: ["enrolled"], by: reviewer, path: "/grounding-attempts", body: { intent: "merge" }, task: LOCKED, message: MERGE },
      // The GitHub merge route asks the approval gate first, in review only.
      { route: "the GitHub merge route", on: ["none"], by: reviewer, github: true, task: LOCKED, message: APPROVAL },
      { route: "the GitHub merge route of a finished task", on: ["none"], by: reviewer, github: true, task: { status: "done", claimedByAgentId: null }, message: MERGE, restError: "self_merge_blocked" },
    ];

    it.each(REFUSALS.flatMap(({ on, ...row }) => on.map((enrollment) => ({ ...row, enrollment }))))("$route ($enrollment)", async (row) => {
      shared.githubToken = null;
      const f = await completionFixture(enrolled, "OFF");
      if (row.enrollment === "none") await enrolled.db.groundingCohort.delete({ where: { taskId: f.taskId } });
      await enrolled.db.project.update({ where: { id: f.projectId }, data: { governanceMode: "REQUIRES_DISTINCT_REVIEWER" } });
      await enrolled.db.task.update({ where: { id: f.taskId }, data: row.task });
      const before = await f.task();

      const res = await send(f, row.github
        ? { by: row.by, url: "/github/pull-requests/42/merge", body: { taskId: f.taskId, owner: "acme", repo: "repo" } }
        : { ...row, body: row.body ?? {} });

      const answer = (await res.json()) as { error?: string; message?: string };
      expect([res.status, answer.error], JSON.stringify(answer)).toEqual([403, (row.enrollment === "none" && row.restError) || "forbidden"]);
      expect(answer.message).toContain(row.message);
      expect(await f.task()).toEqual(before);
    });
  });

  interface EnrolledBackRow {
    name: string;
    by: Actor;
    method?: "PATCH";
    path?: string;
    body: Record<string, unknown>;
    /** The agent holding the review lock, if any. */
    lock?: string;
    via: string;
    told?: true;
  }
  const BACK_ENROLLED: EnrolledBackRow[] = [
    { name: "/finish request_changes by the reviewer", by: reviewer, path: "/finish", body: { outcome: "request_changes" },
      lock: REVIEWER, via: "task_finish", told: true },
    { name: "/finish request_changes by the author without a reviewer", by: worker, path: "/finish", body: { outcome: "request_changes" },
      via: "task_finish_self_approve", told: true },
    { name: "/review request_changes by the reviewer", by: reviewer, path: "/review", body: { action: "request_changes" },
      lock: REVIEWER, via: "task_review", told: true },
    { name: "/transition by the reviewer", by: reviewer, path: "/transition", body: { status: "open" }, lock: REVIEWER, via: "task_transition", told: true },
    { name: "/transition by the author", by: worker, path: "/transition", body: { status: "open" }, via: "task_transition", told: true },
    { name: "/transition by a human", by: human, path: "/transition", body: { status: "open" }, via: "task_transition", told: true },
    { name: "a forced /transition", by: human, path: "/transition", body: { status: "open", force: true, forceReason: "sent back by hand" }, via: "task_transition" },
    { name: "a PATCH by a human", by: human, method: "PATCH", body: { status: "open" }, via: "task_patch" },
  ];

  it.each(BACK_ENROLLED)("a return from review to the initial state by $name releases the work claim, and the task starts again", async (row) => {
    const f = await completionFixture(enrolled, "OFF");
    await enrolled.db.project.update({ where: { id: f.projectId }, data: { governanceMode: "AWAITS_CONFIRMATION" } });
    await enrolled.db.workflow.create({ data: { projectId: f.projectId, name: "Custom", isDefault: true, definition: WAY_BACK as Prisma.InputJsonValue } });
    await enrolled.db.task.update({ where: { id: f.taskId }, data: { status: "review", claimedAt: new Date(), reviewClaimedByAgentId: row.lock ?? null } });

    const res = await send(f, row);

    expect(res.status, await res.clone().text()).toBe(200);
    expect(await f.task()).toMatchObject({ status: "open", claimedByAgentId: null, claimedByUserId: null, claimedAt: null, reviewClaimedByAgentId: null });
    const released = await enrolled.db.auditLog.findMany({ where: { taskId: f.taskId, action: "task.released" } });
    expect(released.map((event) => event.payload)).toEqual([
      { actorType: row.by.type, claimType: "work", via: row.via, priorHolder: { type: "agent", id: ids.agent } },
    ]);
    const told = await enrolled.db.signal.findMany({ where: { taskId: f.taskId, type: "changes_requested" } });
    expect(told.map((signal) => signal.recipientAgentId)).toEqual(row.told ? [ids.agent] : []);

    const again = await send(f, { by: worker, path: "/start", body: {} });

    expect(again.status, await again.clone().text()).toBe(200);
    expect(await f.task()).toMatchObject({ status: "in_progress", claimedByAgentId: ids.agent });
  });

  // The same request on an enrolled task and on a task without an enrollment:
  // both answers have the same status, error and message (ids aside) and leave
  // the same columns. A row whose answers differ says so in `enrolled`. The
  // differences that remain and are not in this table:
  //   - a move of a protected task into a review or terminal state needs a
  //     receipt and an Idempotency-Key, and the debug-grounding finish gate does
  //     not apply;
  //   - a move from the initial state straight into a terminal one asks for the
  //     work claim, and for none of tasks:claim, the refusal of a claimed task,
  //     the single-claim rule, blockers and the confidence threshold (the rows
  //     on an end from the initial state);
  //   - a move along no edge that the claim rules let through answers 409
  //     bad_state (400 bad_request without an enrollment);
  //   - a role or workflow gate refusal of a move other than a work start is a
  //     bare 403 or 409 precondition_failed (422 without an enrollment);
  //   - the direct routes refuse unknown body fields with 400 (an agent PATCH of
  //     status included, 403 without an enrollment) and read an Idempotency-Key;
  //   - a refused approval records no task.review_rejected_self_reviewer.
  describe("answers as a task without an enrollment does", () => {
    const PULL = "https://github.com/acme/repo/pull/43";
    const UNCLAIMED = { claimedByAgentId: null };
    const OPEN = { status: "open", claimedByAgentId: null };
    const REVIEW = { status: "review" };
    const NO_CLAIM = "You do not hold a claim on this task. Call task_start";
    const NO_WORK_CLAIM = "You do not hold a work claim on this task. Call task_start";
    const DISTINCT_EXIT = "requires a distinct reviewer. A separate agent or user must claim the review";
    const SOLO = { governanceMode: "AUTONOMOUS" as const };
    const without = (scope: string): Actor => ({ ...completionActor, scopes: completionActor.scopes.filter((s) => s !== scope) });
    const start = { path: "/transition", body: { status: "in_progress" } };
    const move = (status: string) => ({ path: "/transition", body: { status } });
    const patch = (body: Record<string, unknown>) => ({ method: "PATCH" as const, body });
    const submit = { path: "/submit-pr", body: { branchName: "topic", prUrl: PULL, prNumber: 43 } };
    const SELF_LOOP = { initialState: "open", states: states("open", "in_progress", "done"), transitions: [{ from: "open", to: "open" }, { from: "open", to: "in_progress" }, { from: "in_progress", to: "done" }] };
    const END_FIRST = { ...BRANCH_GATED_START, transitions: [{ from: "open", to: "done" }, { from: "open", to: "in_progress" }, ...BRANCH_GATED_START.transitions.slice(1)] };
    const verb = (path: string) => ({ path, body: {}, task: OPEN });
    const skipsEnd = { workflow: END_FIRST, code: 200, after: { status: "in_progress", claimedByAgentId: ids.agent } };
    const onlyEnds = { workflow: CLOSE_ONLY, code: 409, error: "bad_state", message: "explicit transition" };
    // From the initial state with the work claim, in a project that allows self-review.
    const end = { ...move("done"), workflow: DIRECT_CLOSE, task: { status: "open" }, project: SOLO };
    const ENDED = { code: 200, after: { status: "done", claimedByAgentId: null } };

    interface SameRow {
      name: string;
      by?: Actor;
      method?: "PATCH";
      path?: string;
      body: Record<string, unknown>;
      task?: Partial<Prisma.TaskUncheckedUpdateInput>;
      project?: Prisma.ProjectUncheckedUpdateInput;
      /** The agent holds the work claim of a second task. */
      otherClaim?: true;
      /** The task depends on an open one. */
      blocked?: true;
      workflow?: object;
      code: number;
      error?: string;
      message?: string;
      /** Columns after the request; a refusal leaves them as seeded. */
      after?: Record<string, unknown>;
      /** A documented difference: what the enrolled task answers and leaves instead. */
      enrolled?: { code: number; error?: string; message?: string; after?: Record<string, unknown> };
    }
    const SAME: SameRow[] = [
      { name: "a work start takes the claim", ...start, task: OPEN, code: 200, after: { status: "in_progress", claimedByAgentId: ids.agent } },
      { name: "a work start without tasks:claim", ...start, by: without("tasks:claim"), task: OPEN, code: 403, error: "forbidden", message: "Missing scope: tasks:claim, tasks:transition" },
      { name: "a work start by an agent that holds another claim", ...start, task: OPEN, otherClaim: true, code: 409, error: "already_claimed", message: "You already hold an active claim" },
      { name: "a work start of a claimed task", ...start, task: { status: "open", claimedByAgentId: REVIEWER }, code: 409, error: "conflict", message: "Task is already claimed" },
      { name: "a work start by the holder of the review lock", ...start, task: { ...OPEN, reviewClaimedByAgentId: ids.agent }, code: 409, error: "bad_state", message: "You hold this task's review claim" },
      { name: "a blocked work start", ...start, task: OPEN, blocked: true, code: 409, error: "blocked" },
      { name: "a work start below the confidence threshold", ...start, task: OPEN, project: { confidenceThreshold: 100, enforcementMode: "BLOCK" }, code: 422, error: "low_confidence" },
      { name: "a work start out of backlog", ...start, task: { status: "backlog", claimedByAgentId: null }, code: 403, error: "backlog_not_promoted" },
      { name: "a move from backlog to the initial state", ...move("open"), task: { status: "backlog", claimedByAgentId: null }, code: 403, error: "backlog_not_promoted" },
      { name: "a move from backlog to a terminal state", ...move("done"), task: { status: "backlog", claimedByAgentId: null }, code: 403, error: "backlog_not_promoted" },
      { name: "a move from backlog to abandoned", ...move("abandoned"), task: { status: "backlog", claimedByAgentId: null }, code: 403, error: "backlog_not_promoted" },
      { name: "a move from backlog to an unknown state", ...move("nowhere"), task: { status: "backlog", claimedByAgentId: null }, code: 403, error: "backlog_not_promoted" },
      { name: "/start skips an edge that ends the task", ...verb("/start"), ...skipsEnd },
      { name: "/claim skips an edge that ends the task", ...verb("/claim"), ...skipsEnd },
      { name: "/start where every start edge ends the task", ...verb("/start"), ...onlyEnds },
      { name: "/claim where every start edge ends the task", ...verb("/claim"), ...onlyEnds },
      { name: "a self-loop on the initial state keeps the claim", ...move("open"), workflow: SELF_LOOP, task: { status: "open" }, code: 200, after: { status: "open", claimedByAgentId: ids.agent } },

      // An end straight from the initial state: a task without an enrollment
      // runs the checks of a work start and takes no claim; an enrolled one
      // asks for the work claim alone.
      { name: "an end from the initial state by the claim holder", ...end, code: 409, error: "conflict", message: "Task is already claimed", enrolled: ENDED },
      { name: "an end from the initial state without a claim", ...end, task: OPEN, code: 200, after: { status: "done", claimedByAgentId: null },
        enrolled: { code: 403, error: "forbidden", message: NO_CLAIM } },
      { name: "an end from the initial state without tasks:claim", ...end, by: without("tasks:claim"), code: 403, error: "forbidden", message: "Missing scope: tasks:claim, tasks:transition", enrolled: ENDED },
      { name: "an end from the initial state by an agent that holds another claim", ...end, otherClaim: true, code: 409, error: "already_claimed", enrolled: ENDED },
      { name: "an end from the initial state of a blocked task", ...end, blocked: true, code: 409, error: "conflict", enrolled: ENDED },
      { name: "an end from the initial state below the confidence threshold", ...end, project: { ...SOLO, confidenceThreshold: 100, enforcementMode: "BLOCK" }, code: 409, error: "conflict", enrolled: ENDED },

      { name: "a move out of a work state without the claim", ...move("review"), task: UNCLAIMED, code: 403, error: "forbidden", message: "a human has to move it back to the initial state first." },
      { name: "a claimant that ends its task without a review under a distinct reviewer", ...move("done"), code: 403, error: "forbidden", message: "so a task ends only through a review" },
      { name: "a human who ends a task without a review under a distinct reviewer", ...patch({ status: "done" }), by: human, code: 403, error: "forbidden", message: "so a task ends only through a review" },
      { name: "a return without the claim", ...move("open"), task: UNCLAIMED, code: 403, error: "forbidden", message: NO_CLAIM },
      { name: "a move along no edge without the claim", ...move("in_progress"), task: UNCLAIMED, code: 403, error: "forbidden", message: NO_CLAIM },
      { name: "a move out of a work state by the holder of the review lock", ...move("open"), task: { claimedByAgentId: null, reviewClaimedByAgentId: ids.agent }, code: 403, error: "forbidden", message: NO_CLAIM },
      { name: "a return by the claimant releases the claim", ...move("open"), code: 200, after: { status: "open", claimedByAgentId: null, claimedAt: null } },
      { name: "a return without tasks:claim", ...move("open"), by: without("tasks:claim"), code: 403, error: "forbidden", message: "Missing scope: tasks:claim" },
      { name: "a forced move", path: "/transition", body: { status: "open", force: true }, code: 403, error: "forbidden", message: "Only team admins and project admins can force a transition" },
      // An admin's forced move without a reason: a task without an enrollment
      // asks for one only when a gate is skipped, an enrolled task on each.
      ...[{ reason: "missing", body: {} }, { reason: "blank", body: { forceReason: " \n " } }].flatMap(({ reason, body }) => [
        { name: `a forced move past a rule with a ${reason} reason`, by: human, path: "/transition", body: { status: "review", force: true, ...body },
          task: { prUrl: null, prNumber: null }, code: 400, error: "bad_request", message: "forceReason is required: this forced transition bypasses prPresent",
          enrolled: { code: 409, error: "bad_state" } },
        { name: `a forced move with nothing to skip and a ${reason} reason`, by: human, path: "/transition", body: { status: "review", force: true, ...body },
          code: 200, after: { status: "review" }, enrolled: { code: 409, error: "bad_state" } },
      ]),

      { name: "a move out of review with neither claim", ...move("in_progress"), task: { ...REVIEW, claimedByAgentId: null }, code: 403, error: "forbidden", message: NO_CLAIM },
      { name: "a claimant that sends its task back under a distinct reviewer", ...move("in_progress"), task: REVIEW, code: 403, error: "forbidden", message: DISTINCT_EXIT },
      { name: "a claimant that sends its task back past another reviewer", ...move("in_progress"), project: SOLO, task: { ...REVIEW, reviewClaimedByAgentId: REVIEWER }, code: 409, error: "reviewer_conflict" },
      { name: "a claimant that approves under a distinct reviewer", ...move("done"), task: REVIEW, code: 403, error: "forbidden", message: "This project requires a distinct reviewer. The task's claimant and everyone else who worked on it cannot approve that work" },
      { name: "a human who approves while nobody holds the review lock", ...patch({ status: "done" }), by: human, task: REVIEW, code: 403, error: "forbidden", message: "nobody holds the review lock on this task. Take it with POST /tasks/:id/review/claim" },
      { name: "a human who approves while a worker holds the review lock", ...patch({ status: "done" }), by: human, task: { ...REVIEW, reviewClaimedByAgentId: ids.agent }, code: 403, error: "forbidden", message: "the review lock on this task is held by someone who worked on it" },
      { name: "a self-reviewing claimant sends its task back", ...move("in_progress"), project: SOLO, task: REVIEW, code: 200, after: { status: "in_progress", claimedByAgentId: ids.agent } },
      { name: "a claimant that also holds the review lock sends its task back", ...move("in_progress"), project: SOLO, task: { ...REVIEW, reviewClaimedByAgentId: ids.agent }, code: 200,
        after: { status: "in_progress", claimedByAgentId: ids.agent, reviewClaimedByAgentId: null } },
      { name: "a reviewer with the lock requests changes", ...move("in_progress"), by: reviewer, task: { ...REVIEW, reviewClaimedByAgentId: REVIEWER }, code: 200,
        after: { status: "in_progress", claimedByAgentId: ids.agent, reviewClaimedByAgentId: null } },

      { name: "PATCH of the branch without the claim in a work state", ...patch({ branchName: "topic" }), task: UNCLAIMED, code: 403, error: "forbidden", message: NO_WORK_CLAIM },
      { name: "PATCH of the branch alone on an unclaimed open task", ...patch({ branchName: "topic" }), task: OPEN, code: 200, after: { branchName: "topic" } },
      { name: "PATCH of the branch alone on an open task another claims", ...patch({ branchName: "topic" }), task: { status: "open", claimedByAgentId: REVIEWER }, code: 403, error: "forbidden", message: NO_WORK_CLAIM },
      { name: "PATCH of the branch with a result on an unclaimed open task", ...patch({ branchName: "topic", result: "notes" }), task: OPEN, code: 403, error: "forbidden", message: NO_WORK_CLAIM },
      { name: "PATCH of the PR url on an unclaimed open task", ...patch({ prUrl: PULL }), task: OPEN, code: 403, error: "forbidden", message: NO_WORK_CLAIM },
      { name: "PATCH of the PR number without the claim", ...patch({ prNumber: 42 }), task: UNCLAIMED, code: 403, error: "forbidden", message: NO_WORK_CLAIM },
      { name: "an empty PATCH without the claim", ...patch({}), task: UNCLAIMED, code: 200, after: {} },
      { name: "PATCH of the result without the claim", ...patch({ result: "notes" }), task: UNCLAIMED, code: 403, error: "forbidden", message: NO_WORK_CLAIM },
      { name: "PATCH of the result in review", ...patch({ result: "notes" }), task: REVIEW, code: 409, error: "bad_state", message: "A task in review state" },
      { name: "PATCH of a number that is not the link's", ...patch({ prNumber: 43 }), code: 400, error: "pr_number_mismatch" },
      { name: "PATCH of a new PR url takes its number", ...patch({ prUrl: PULL }), code: 200, after: { prUrl: PULL, prNumber: 43 } },

      { name: "submit-pr without the claim", ...submit, task: UNCLAIMED, code: 403, error: "forbidden", message: NO_WORK_CLAIM },
      { name: "submit-pr in the initial state", ...submit, task: { status: "open" }, code: 409, error: "bad_state", message: "A task in initial state" },
      { name: "submit-pr in review", ...submit, task: REVIEW, code: 409, error: "bad_state", message: "A task in review state" },
      { name: "submit-pr by the claimant", ...submit, code: 200, after: { prUrl: PULL, prNumber: 43, branchName: "topic" } },
    ];

    it.each(SAME)("$name", async (row) => {
      shared.githubToken = null;
      const answers: unknown[] = [];
      for (const enrollment of ["enrolled", "none"]) {
        await enrolled.db.task.updateMany({ data: { claimedByAgentId: null, claimedByUserId: null, reviewClaimedByAgentId: null, reviewClaimedByUserId: null } });
        const f = await completionFixture(enrolled, "OFF");
        if (enrollment === "none") await enrolled.db.groundingCohort.delete({ where: { taskId: f.taskId } });
        await enrolled.db.project.update({ where: { id: f.projectId }, data: { governanceMode: "REQUIRES_DISTINCT_REVIEWER", ...row.project } });
        if (row.workflow) await enrolled.db.workflow.create({ data: { projectId: f.projectId, name: "Custom", isDefault: true, definition: row.workflow as Prisma.InputJsonValue } });
        if (row.task) await enrolled.db.task.update({ where: { id: f.taskId }, data: row.task });
        if (row.otherClaim) await enrolled.db.task.create({ data: { projectId: f.projectId, title: "Other", status: "in_progress", claimedByAgentId: ids.agent } });
        if (row.blocked) await enrolled.db.task.update({ where: { id: f.taskId }, data: { blockedBy: { create: { projectId: f.projectId, title: "Blocker", status: "open" } } } });
        const before = await f.task();

        const res = await send(f, { ...row, by: row.by ?? worker });

        const answer = (await res.json()) as { error?: string; message?: string };
        const where = `${enrollment}: ${JSON.stringify(answer)}`;
        const expected = (enrollment === "enrolled" && row.enrolled) || row;
        expect([res.status, answer.error], where).toEqual([expected.code, expected.error]);
        if (expected.message) expect(answer.message, where).toContain(expected.message);
        answers.push({ status: res.status, error: answer.error, message: answer.message?.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<id>") });
        const task = await f.task();
        if (expected.after) expect(task, where).toMatchObject(expected.after);
        else expect(task, where).toEqual(before);
      }
      if (!row.enrolled) expect(answers[0]).toEqual(answers[1]);
    });
  });

  it("records the creator of a pull request and drops the recorded merge of the former one", async () => {
    shared.githubToken = "token";
    const f = await completionFixture(enrolled, "OFF");
    const creator = { ...completionActor, tokenId: randomUUID(), scopes: ["tasks:update", "github:pr_create"] };
    await enrolled.db.agentToken.create({ data: { id: creator.tokenId, teamId: ids.team, createdById: ids.user, name: "Creator", tokenHash: creator.tokenId, scopes: creator.scopes } });
    const repo = { full_name: "acme/repo", owner: { login: "acme" } };
    const pullRequest = (operationId: string) => ({
      body: `\n\n${githubCreateCorrelationMarker(operationId)}`, number: 7, html_url: "https://github.com/acme/repo/pull/7", title: "Create PR",
      head: { label: "acme:work/feature", ref: "work/feature", sha: "a".repeat(40), repo }, base: { ref: "main", repo },
    });
    // Another token of the team takes the work claim over, then creates.
    await enrolled.db.task.update({ where: { id: f.taskId }, data: { claimedByAgentId: creator.tokenId, prUrl: "https://github.com/acme/repo/pull/5", prNumber: 5, autoMergeSha: "a".repeat(40) } });
    const service = new GroundingGithubCreateService({
      db: enrolled.db,
      provider: {
        create: async (_request, _token, operationId) => pullRequest(operationId),
        read: async (_request, _token, operationId) => ({ complete: true, pullRequests: [pullRequest(operationId)] }),
      },
    });

    const result = await service.createOrResume(f.taskId, creator, "create", { owner: "acme", repo: "repo", head: "work/feature", base: "main", title: "Create PR" });

    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(await f.task()).toMatchObject({ prNumber: 7, autoMergeSha: null, workActors: [`agent:${creator.tokenId}`] });
  });
});

/** A workflow whose end is not named `done`. */
const SHIPS = {
  initialState: "open",
  states: [...states("open", "in_progress", "review"), { name: "shipped", label: "shipped", terminal: true }],
  transitions: [{ from: "open", to: "in_progress" }, { from: "in_progress", to: "review" }, { from: "review", to: "shipped" }],
};
/** A finished task can be sent back to review. */
const REOPENS = { ...BRANCH_GATED_START, transitions: [...BRANCH_GATED_START.transitions, { from: "done", to: "review" }] };
const DISCARD_ENDS = {
  ...NO_REVIEW,
  states: [...states("backlog", "open", "in_progress", "done"), { name: "abandoned", label: "abandoned", terminal: true }],
};

type Told = "admin" | "bystander";
const BOTH: Told[] = ["admin", "bystander"];

/** The team of a seeded world has one human; a second one shows who is left out. */
async function seedTeam(seed: Seed) {
  const world = await seedWorld(seed);
  const adminId = (world.admin as Extract<Actor, { type: "human" }>).userId;
  const { teamId } = await db.project.findFirstOrThrow({ where: { tasks: { some: { id: world.taskId } } }, select: { teamId: true } });
  const bystanderId = randomUUID();
  await db.user.create({ data: { id: bystanderId, login: `bystander-${bystanderId}` } });
  await db.teamMember.create({ data: { teamId, userId: bystanderId, role: "HUMAN_MEMBER" } });
  const nameOf = (userId: string | null): Told => (userId === adminId ? "admin" : "bystander");
  /** Every self_merge_notice row of the task, read or not. */
  const notices = async () => {
    const rows = await db.signal.findMany({ where: { taskId: world.taskId, type: "self_merge_notice" }, orderBy: { createdAt: "asc" } });
    return rows
      .map((row) => {
        const context = row.context as { via: string; taskStatus: string };
        return { to: nameOf(row.recipientUserId), via: context.via, status: context.taskStatus, unread: row.acknowledgedAt === null };
      })
      .sort((a, b) => a.to.localeCompare(b.to));
  };
  return { ...world, adminId, teamId, notices };
}

async function write(world: Awaited<ReturnType<typeof seedTeam>>, by: "caller" | "admin", method: "POST" | "PATCH", path: string, body: Record<string, unknown>) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", world[by]);
    c.set("groundingRemoteTargetGuard", null);
    await next();
  });
  app.route("/", taskRouter);
  app.route("/github", githubRouter);
  const res = await app.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status, await res.clone().text()).toBe(200);
}

interface NoticeRow extends Seed {
  name: string;
  by: "caller" | "admin";
  method?: "PATCH";
  /** The route after `/tasks/:id`. */
  path: string;
  body: Record<string, unknown>;
  status: string;
  /** Who is told, and the path the notice names. */
  told: Told[];
  via?: string;
}

const finishing = { by: "caller" as const, path: "/finish", body: APPROVE, status: "done" };
const moving = { by: "caller" as const, path: "/transition", body: { status: "done" }, status: "done" };
const patching = { by: "admin" as const, method: "PATCH" as const, path: "", body: { status: "done" }, status: "done" };

const NOTICES: NoticeRow[] = [
  { name: "/finish approve by a claimant that holds the review lock", ...finishing,
    task: inReview, work: "caller", review: "caller", told: BOTH, via: "task_finish" },
  { name: "/finish self-approve", ...finishing, task: inReview, work: "caller", told: BOTH, via: "task_finish" },
  { name: "/finish straight to the end", ...finishing, body: {}, workflow: NO_REVIEW, task: inProgress, work: "caller",
    told: BOTH, via: "task_finish" },
  { name: "/review approve by the claimant", ...finishing, path: "/review", body: { action: "approve" },
    task: inReview, work: "caller", review: "caller", told: BOTH, via: "task_review" },
  { name: "/transition by the claimant", ...moving, task: inReview, work: "caller", told: BOTH, via: "task_transition" },
  { name: "/transition into an end with another name", ...moving, workflow: SHIPS, body: { status: "shipped" }, status: "shipped",
    task: inReview, work: "caller", told: BOTH, via: "task_transition" },
  { name: "PATCH by a human who is recorded as a worker", ...patching, task: inReview, worked: ["admin"],
    told: ["bystander"], via: "task_patch" },
  { name: "/transition by a recorded worker who is not the claimant", ...moving, task: inReview, work: "other", review: "caller",
    worked: ["caller"], told: BOTH, via: "task_transition" },
  { name: "PATCH of a task nobody is recorded for", ...patching, task: inReview, told: ["bystander"], via: "task_patch" },
  // A person without a claim who ends a task out of its initial or a work state
  // works on it in that step, whoever else is recorded.
  { name: "PATCH from a work state past another worker", ...patching, task: inProgress, work: "other", worked: ["other"], told: ["bystander"], via: "task_patch" },
  { name: "PATCH from the initial state past another worker", ...patching, workflow: DIRECT_CLOSE, task: { status: "open" }, worked: ["other"], told: ["bystander"], via: "task_patch" },
  { name: "/transition by a human from a work state past another worker", ...moving, by: "admin", task: inProgress, work: "other", worked: ["other"], told: ["bystander"], via: "task_transition" },
  { name: "/transition by a human from the initial state past another worker", ...moving, by: "admin", workflow: DIRECT_CLOSE, task: { status: "open" }, worked: ["other"], told: ["bystander"], via: "task_transition" },
  { name: "/finish autoMerge by a distinct reviewer", ...finishing, body: { ...APPROVE, autoMerge: true },
    project: { githubRepo: "acme/thing" }, task: inReview, work: "other", review: "caller", told: BOTH, via: "task_finish_auto_merge" },
  { name: "/finish self-approve with autoMerge", ...finishing, body: { ...APPROVE, autoMerge: true },
    project: { githubRepo: "acme/thing" }, task: inReview, work: "caller", told: BOTH, via: "task_finish_auto_merge" },
  { name: "/merge by a distinct reviewer", ...finishing, path: "/merge", body: {},
    task: inReview, work: "other", review: "caller", told: BOTH, via: "task_merge" },

  // A forced move records nobody; the recorded workers decide whether it is reported.
  { name: "a forced move by a recorded worker", ...moving, by: "admin", body: { status: "done", force: true, forceReason: "closed by hand" },
    task: inProgress, work: "other", worked: ["admin"], told: ["bystander"], via: "task_transition" },
  { name: "a distinct reviewer's /finish approve", ...finishing, task: inReview, work: "other", review: "caller", told: [] },
  { name: "a distinct reviewer's /transition", ...moving, task: inReview, work: "other", review: "caller", told: [] },
  { name: "PATCH by a human who did not work on it", ...patching, task: inReview, work: "other", told: [] },
  { name: "a forced move from a work state, which records nobody", ...moving, by: "admin",
    body: { status: "done", force: true, forceReason: "closed by hand" }, task: inProgress, work: "other", told: [] },
  { name: "request changes", ...finishing, body: REQUEST_CHANGES, status: "in_progress", task: inReview, work: "caller", told: [] },
  { name: "a discard into an abandoned state that ends the workflow", ...patching, body: { status: "abandoned" }, status: "abandoned",
    workflow: DISCARD_ENDS, task: { status: "backlog" }, worked: ["admin"], told: [] },
  { name: "the claimant's move in an autonomous project", ...moving, project: { governanceMode: "AUTONOMOUS" },
    task: inReview, work: "caller", told: [] },
  { name: "a forced move by a worker under a distinct reviewer", ...moving, by: "admin",
    body: { status: "done", force: true, forceReason: "closed by hand" },
    project: DISTINCT_REVIEWER, task: inReview, worked: ["admin"], told: [] },
];

describe("who is told that a task ended", () => {
  const merged = { ok: true as const, sha: "a".repeat(40), alreadyMerged: false as const };
  const github = () => {
    shared.githubToken = "token";
    vi.mocked(performPrMerge).mockResolvedValue(merged);
  };
  // An approval with a delegation token reads the pull request head from
  // GitHub. The token here is made up, so the read is answered as refused.
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(NOTICES)("$name", async ({ name: _name, by, method, path, body, status, told, via, ...seed }) => {
    const world = await seedTeam(seed);
    github();

    await write(world, by, method ?? "POST", `/tasks/${world.taskId}${path}`, body);

    expect((await world.read()).status).toBe(status);
    expect(await world.notices()).toEqual(told.map((to) => ({ to, via, status, unread: true })));
  });

  const MERGES = [
    { route: "/tasks/:id/merge", via: "task_merge", merge: (world: Awaited<ReturnType<typeof seedTeam>>) => write(world, "caller", "POST", `/tasks/${world.taskId}/merge`, {}) },
    { route: "/github/pull-requests/:n/merge", via: "github_pr_merge", merge: (world: Awaited<ReturnType<typeof seedTeam>>) =>
      write(world, "caller", "POST", "/github/pull-requests/1/merge", { taskId: world.taskId, owner: "acme", repo: "thing" }) },
  ];
  const ownWork: Seed = { project: { githubRepo: "acme/thing" }, task: inReview, work: "caller" };
  const approve = (world: Awaited<ReturnType<typeof seedTeam>>) => write(world, "caller", "POST", `/tasks/${world.taskId}/finish`, APPROVE);

  it.each(MERGES)("an approval and then $route leave each human one unread notice", async ({ merge }) => {
    const world = await seedTeam(ownWork);
    github();
    const ask = await db.signal.create({ data: { type: "review_needed", taskId: world.taskId, projectId: (await db.task.findUniqueOrThrow({ where: { id: world.taskId } })).projectId, recipientUserId: world.adminId, context: {} } });

    await approve(world);
    await merge(world);

    expect(await world.notices()).toEqual(BOTH.map((to) => ({ to, via: "task_finish", status: "done", unread: true })));
    expect((await db.signal.findUniqueOrThrow({ where: { id: ask.id } })).acknowledgedAt).toBeInstanceOf(Date);
  });

  it.each(MERGES)("$route tells a human again who has acknowledged the approval's notice", async ({ merge, via }) => {
    const world = await seedTeam(ownWork);
    github();

    await approve(world);
    await db.signal.updateMany({ where: { taskId: world.taskId, recipientUserId: world.adminId }, data: { acknowledgedAt: new Date() } });
    await merge(world);

    expect(await world.notices()).toEqual([
      { to: "admin", via: "task_finish", status: "done", unread: false },
      { to: "admin", via, status: "done", unread: true },
      { to: "bystander", via: "task_finish", status: "done", unread: true },
    ]);
  });

  it("a task that is reopened and ended again tells the humans again", async () => {
    const world = await seedTeam({ workflow: REOPENS, task: inReview, worked: ["admin"] });

    for (const status of ["done", "review", "done"]) {
      await write(world, "admin", "POST", `/tasks/${world.taskId}/transition`, { status });
    }

    // The admin acts, so only the second human is told, once per ending.
    expect((await world.notices()).map((notice) => notice.to)).toEqual(["bystander", "bystander"]);
  });

  it("a notice that cannot be written leaves the step done", async () => {
    const world = await seedTeam(ownWork);
    await db.$executeRawUnsafe(`CREATE FUNCTION refuse_notice() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'no notices today'; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`CREATE TRIGGER refuse_notice BEFORE INSERT ON signals FOR EACH ROW WHEN (NEW.type = 'self_merge_notice') EXECUTE FUNCTION refuse_notice()`);
    try {
      await approve(world);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER refuse_notice ON signals`);
      await db.$executeRawUnsafe(`DROP FUNCTION refuse_notice()`);
    }

    expect((await world.read()).status).toBe("done");
    expect(await world.notices()).toEqual([]);
  });
});
