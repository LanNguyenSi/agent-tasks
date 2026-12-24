/**
 * DB-backed table: an agent gets the same answer for a status change from
 * POST /tasks/:id/transition (the hosted and stdio MCP `tasks_transition` and
 * the CLI `tasks status`) and from the v2 verb that performs the same change
 * (/start, /advance, /finish, /abandon). Every row runs once per route, each
 * against its own freshly seeded team, and expects one status code, one error
 * code and one resulting task row for both.
 *
 * A second table holds what only /transition can do: the uses by a human
 * session, which needs no claim, and the edges no verb takes.
 *
 * Access checks, workflow resolution and the claim transaction run for real;
 * only the outer boundaries (audit, signals, GitHub, the grounding ledger) are
 * replaced.
 */
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";
import { groundingPostgres } from "../helpers/grounding-postgres.js";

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
vi.mock("../../src/services/review-signal.js", () => ({
  emitReviewSignal: vi.fn().mockResolvedValue(undefined),
  emitChangesRequestedSignal: vi.fn().mockResolvedValue(undefined),
  emitTaskApprovedSignal: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/task-signal.js", () => ({
  emitTaskAvailableSignal: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/force-transition-signal.js", () => ({
  emitForceTransitionedSignal: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/self-merge-notice.js", () => ({
  emitSelfMergeNoticeIfApplicable: vi.fn().mockResolvedValue(0),
}));
vi.mock("../../src/services/github-merge.js", () => ({ performPrMerge: vi.fn() }));
vi.mock("../../src/services/github-delegation.js", () => ({
  findDelegationUser: async () => (shared.githubToken ? { githubAccessToken: shared.githubToken } : null),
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
import { logAuditEvent } from "../../src/services/audit.js";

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
  return { taskId, caller, admin, read };
}

async function send(world: Awaited<ReturnType<typeof seedWorld>>, by: "caller" | "admin", path: string, body: Record<string, unknown>) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", world[by]);
    c.set("groundingRemoteTargetGuard", null);
    await next();
  });
  app.route("/", taskRouter);
  return app.request(`/tasks/${world.taskId}/${path}`, {
    method: "POST",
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

  // Back to the initial state.
  { name: "in_progress -> open by the work claimant gives the claim back", to: "open", verb: "abandon",
    task: inProgress, work: "caller", code: 200, after: { status: "open", work: null } },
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
  { name: "review -> open by the reviewer with the lock, without the claim scope, keeps the author's claim", to: "open", verb: "finish", body: REQUEST_CHANGES,
    project: DISTINCT_REVIEWER, workflow: LOOPED, scopes: NO_CLAIM_SCOPE, task: inReview, work: "other", review: "caller",
    code: 200, after: { status: "open", work: "other" } },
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
  describe.each(PARITY)("$name", ({ name: _name, to, verb, body, code, error, skipped, answer, after, ...seed }) => {
    it.each([
      ["transition", { status: to }],
      [verb, body ?? {}],
    ])("/%s", async (path, payload) => {
      await expectOutcome(seed, "caller", path, payload, { code, error, skipped, answer, after });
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

/** A start needs an edge out of the initial state, which /transition is asked for by name. */
describe("a workflow without an edge out of the initial state", () => {
  const STUCK = { ...BRANCH_GATED_START, transitions: BRANCH_GATED_START.transitions.slice(1) };
  it.each([
    { path: "start", body: {}, code: 409, error: "bad_state" },
    { path: "claim", body: {}, code: 400, error: "bad_request" },
    { path: "transition", body: { status: "in_progress" }, code: 400, error: "bad_request" },
  ])("/$path is refused", async ({ path, body, code, error }) => {
    await expectOutcome({ workflow: STUCK }, "caller", path, body, { code, error });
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
  { name: "an agent's start names the gates it skipped for a deliverable in another repository", by: "caller", body: { status: "in_progress" },
    project: { githubRepo: "acme/thing" }, workflow: CI_GATED_START, task: { ...PR, deliverableRepo: "acme/other" },
    code: 200, skipped: ["ciGreen"], after: { status: "in_progress", work: "caller" } },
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

  // A human session.
  { name: "a human moves a blocked, low-confidence open task and takes no claim", by: "admin", body: { status: "in_progress" },
    project: { enforcementMode: "BLOCK" }, blocked: true, code: 200, after: { status: "in_progress", work: null } },
  { name: "a human moves a task another actor has claimed", by: "admin", body: { status: "review" },
    task: inProgress, work: "other", code: 200, after: { status: "review", work: "other" } },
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
  it.each(TRANSITION_ONLY)("$name", async ({ name: _name, by, body, code, error, skipped, after, ...seed }) => {
    await expectOutcome(seed, by, "transition", body, { code, error, skipped, after });
  });
});

describe("the audit trail", () => {
  const events = () => vi.mocked(logAuditEvent).mock.calls.map(([event]) => ({ action: event.action, payload: event.payload }));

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

  it.each([["start", {}], ["transition", { status: "in_progress" }]])("/%s without write access is refused before the start decision records anything", async (path, body) => {
    await expectOutcome({ project: { enforcementMode: "BLOCK" }, foreignViewer: true }, "caller", path, body,
      { code: 403, error: "forbidden", answer: { message: "Requires write access (PROJECT_VIEWER is read-only)" } });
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

  it("a work claimant's approval on /transition under a distinct reviewer records the refusal", async () => {
    await expectOutcome({ project: DISTINCT_REVIEWER, task: inReview, work: "caller", review: "other" }, "caller", "transition",
      { status: "done" }, { code: 403, error: "forbidden" });
    expect(events()).toEqual([
      { action: "task.review_rejected_self_reviewer", payload: expect.objectContaining({ reason: "self_review", endpoint: "transition" }) },
    ]);
  });
});
