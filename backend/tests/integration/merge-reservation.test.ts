/**
 * DB-backed tests for the persisted merge reservation (agent-tasks eb08742f).
 *
 * The paths that merge a PR on GitHub read the task, evaluate the
 * distinct-reviewer / self-merge gates, call GitHub (irreversible) and only
 * then write. A review lock released between the gate and the merge used to let
 * the merge land. The merge now takes a leased reservation on the task right
 * before the GitHub call, and every claim and status writer refuses with
 * `409 merge_in_progress` while it is live.
 *
 * The interleavings are deterministic, not timing based. The GitHub merge is a
 * stand-in (`performPrMerge`) that runs the merge-reservation hook the real
 * function runs right before its fetch, and then, still "inside the GitHub
 * call", fires the request under test through a real handler against the real
 * database. A writer that is not refused would change the row exactly the way
 * the race does.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";
import { groundingPostgres } from "../helpers/grounding-postgres.js";

const shared = vi.hoisted(() => ({
  db: undefined as PrismaClient | undefined,
  // Runs once, right after the handler under test first reads the task row
  // (the window between the gate and the merge call).
  afterTaskRead: null as (() => Promise<void>) | null,
}));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, key) => {
        if (!shared.db) throw new Error("test database not connected");
        const value = Reflect.get(shared.db, key);
        if (key === "task") {
          return new Proxy(value as object, {
            get: (delegate, method) => {
              const member = Reflect.get(delegate, method);
              if (method !== "findUnique" || typeof member !== "function") return member;
              return async (...args: unknown[]) => {
                const row = await (member as (...a: unknown[]) => Promise<unknown>).apply(delegate, args);
                const hook = shared.afterTaskRead;
                if (hook) {
                  shared.afterTaskRead = null;
                  await hook();
                }
                return row;
              };
            },
          });
        }
        return typeof value === "function" ? value.bind(shared.db) : value;
      },
    },
  ),
}));

const accessMocks = vi.hoisted(() => ({
  hasProjectAccess: vi.fn().mockResolvedValue(true),
  hasProjectRole: vi.fn().mockResolvedValue(true),
  isProjectAdmin: vi.fn().mockResolvedValue(true),
  requireProjectWrite: vi.fn().mockResolvedValue(true),
  resolveTeamId: vi.fn().mockResolvedValue({ ok: true, teamId: "team-1" }),
  resolveTeamIdErrorBody: vi.fn(),
}));
vi.mock("../../src/services/team-access.js", () => accessMocks);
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
vi.mock("../../src/services/grounding-client.js", () => ({
  getGroundingClient: () => ({
    start: vi.fn().mockResolvedValue(null),
    getLedgerSummary: vi.fn().mockResolvedValue({ entryCount: 0 }),
  }),
  RealGroundingClient: class {},
  NullGroundingClient: class {},
  __resetGroundingClientCacheForTests: () => {},
}));

// The GitHub merge call. The stand-in runs the same hook the real function
// runs right before its fetch (so the reservation is taken exactly where the
// handlers take it) and lets a test run code "inside the GitHub call".
const github = vi.hoisted(() => ({
  performPrMerge: vi.fn(),
  /** When set, the `prMerged` check is the real one instead of the passing stand-in. */
  realMergeCheck: false,
  /** How many times the stand-in reached the point of calling GitHub. */
  githubCalls: 0,
  /** Runs inside the GitHub call, after the reservation was taken. */
  insideMerge: null as (() => Promise<void>) | null,
  /** What the GitHub call answers. */
  answer: { ok: true, sha: "deadbeef", alreadyMerged: false } as
    | { ok: true; sha: string; alreadyMerged: boolean }
    | { ok: false; error: string; message: string; status: number; outcomeUnknown?: true },
  throws: null as Error | null,
  /**
   * When set, the stand-in runs the REAL `performPrMerge` against a stubbed
   * `fetch` that answers this HTTP status, so the 5xx/4xx classification the
   * handlers act on is the production one, not a canned answer.
   */
  realStatus: null as number | null,
}));
vi.mock("../../src/services/github-merge.js", () => ({ performPrMerge: github.performPrMerge }));
vi.mock("../../src/services/github-delegation.js", () => ({
  findDelegationUser: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../src/services/transition-rules.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/services/transition-rules.js")>();
  return {
    ...original,
    evaluateTransitionRules: (...args: Parameters<typeof original.evaluateTransitionRules>) => {
      const [rules] = args;
      // The prMerged post-check after the merge passes.
      if (rules?.length === 1 && rules[0] === "prMerged" && !github.realMergeCheck) {
        return Promise.resolve({ failed: [], unknown: [], errors: {} });
      }
      return original.evaluateTransitionRules(...args);
    },
  };
});

// Observes what each release found: 0 means the write that recorded the merge
// had already cleared the reservation, 1 means the release itself had to.
const releases = vi.hoisted(() => ({ found: [] as number[] }));
vi.mock("../../src/services/task-merge-reservation.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/services/task-merge-reservation.js")>();
  return {
    ...original,
    releaseMergeReservation: async (...args: Parameters<typeof original.releaseMergeReservation>) => {
      const found = await original.releaseMergeReservation(...args);
      releases.found.push(found);
      return found;
    },
  };
});

import { taskRouter } from "../../src/routes/tasks.js";
import { githubRouter } from "../../src/routes/github.js";
import { projectInviteAdminRouter } from "../../src/routes/invites.js";
import { workflowRouter } from "../../src/routes/workflows.js";
import { logAuditEvent } from "../../src/services/audit.js";
import { findDelegationUser } from "../../src/services/github-delegation.js";
import { fetchPullRequest } from "../../src/services/github-checks.js";
import { emitSelfMergeNoticeIfApplicable } from "../../src/services/self-merge-notice.js";
import { reserveTaskForMerge } from "../../src/services/task-status-cas.js";
import { findWorkflowTemplate } from "../../src/services/workflow-templates.js";
import { MERGE_RESERVATION_TTL_MS, noLiveMergeReservation, releaseMergeReservation } from "../../src/services/task-merge-reservation.js";

let store: Awaited<ReturnType<typeof groundingPostgres>>;
let db: PrismaClient;
let teamId: string;
let projectId: string;

let author: Actor; // holds the work claim
let reviewer: Actor; // holds the review lock, merges
let reviewer2: Actor;
let admin: Actor;
let authorId: string;
let reviewerId: string;
let reviewer2Id: string;
let adminId: string;

const JSON_HEADERS = { "content-type": "application/json" };
const PR_FIELDS = { branchName: "feat/x", prUrl: "https://github.com/acme/thing/pull/1", prNumber: 1 };

function makeApp(actor: Actor, ...mounts: Array<Hono<{ Variables: AppVariables }>>) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    c.set("groundingRemoteTargetGuard", null);
    await next();
  });
  for (const router of mounts.length ? mounts : [taskRouter]) app.route("/", router);
  return app;
}

async function send(actor: Actor, method: string, path: string, body?: Record<string, unknown>): Promise<Response> {
  return makeApp(actor).request(path, {
    method,
    headers: JSON_HEADERS,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
const post = (actor: Actor, path: string, body: Record<string, unknown> = {}) => send(actor, "POST", path, body);

async function seedUser() {
  const id = randomUUID();
  await db.user.create({ data: { id, login: `u-${id}` } });
  return id;
}

async function seedTask(overrides: Record<string, unknown> = {}) {
  const id = randomUUID();
  await db.task.create({
    data: {
      id,
      projectId,
      title: `Task ${id.slice(0, 8)}`,
      description: "A task for the merge reservation tests.",
      status: "open",
      createdByUserId: adminId,
      ...overrides,
    },
  });
  return id;
}

/** A task in review: the author holds the work claim, the reviewer the review lock. */
function seedReviewTask(overrides: Record<string, unknown> = {}) {
  return seedTask({
    status: "review",
    claimedByUserId: authorId,
    claimedAt: new Date(),
    reviewClaimedByUserId: reviewerId,
    reviewClaimedAt: new Date(),
    ...PR_FIELDS,
    ...overrides,
  });
}

async function distinctReviewerProject() {
  await db.project.update({
    where: { id: projectId },
    data: { githubRepo: "acme/thing", governanceMode: "REQUIRES_DISTINCT_REVIEWER", requireDistinctReviewer: true, soloMode: false },
  });
}
async function autonomousProject() {
  await db.project.update({
    where: { id: projectId },
    data: { githubRepo: "acme/thing", governanceMode: "AUTONOMOUS", requireDistinctReviewer: false, soloMode: true },
  });
}

async function seedAgent(scopes: string[]) {
  const tokenId = randomUUID();
  await db.agentToken.create({
    data: { id: tokenId, teamId, createdById: reviewerId, name: `agent-${tokenId.slice(0, 8)}`, tokenHash: tokenId, scopes },
  });
  return { type: "agent", tokenId, teamId, userId: reviewerId, scopes } as Actor;
}

const MERGE_SCOPES = ["tasks:transition", "tasks:claim", "tasks:update", "github:pr_merge"];

beforeAll(async () => {
  store = await groundingPostgres();
  db = store.db;
  shared.db = db;
}, 60000);

afterAll(async () => {
  if (store) await store.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  shared.afterTaskRead = null;
  releases.found = [];
  github.realMergeCheck = false;
  github.githubCalls = 0;
  github.insideMerge = null;
  github.answer = { ok: true, sha: "deadbeef", alreadyMerged: false };
  github.throws = null;
  github.realStatus = null;
  github.performPrMerge.mockImplementation(async (task, method, actor, guard, beforeGithubMerge?: () => Promise<unknown>) => {
    if (github.realStatus !== null) {
      const status = github.realStatus;
      const real = await vi.importActual<typeof import("../../src/services/github-merge.js")>("../../src/services/github-merge.js");
      vi.mocked(findDelegationUser).mockResolvedValue({ userId: reviewerId, login: "delegate", githubAccessToken: "ghp_x" } as never);
      vi.stubGlobal("fetch", async () => {
        github.githubCalls += 1;
        return new Response(JSON.stringify({ message: `GitHub answered ${status}` }), { status });
      });
      try {
        return await real.performPrMerge(task, method, actor, guard, beforeGithubMerge as never);
      } finally {
        vi.unstubAllGlobals();
      }
    }
    const refusal = beforeGithubMerge ? await beforeGithubMerge() : null;
    if (refusal) return refusal;
    github.githubCalls += 1;
    if (github.insideMerge) {
      const run = github.insideMerge;
      github.insideMerge = null;
      await run();
    }
    if (github.throws) throw github.throws;
    return github.answer;
  });
  // A test that ran the real merge leaves its delegate behind; without the reset later tests would call GitHub.
  vi.mocked(findDelegationUser).mockResolvedValue(null);
  accessMocks.hasProjectAccess.mockResolvedValue(true);
  accessMocks.hasProjectRole.mockResolvedValue(true);
  accessMocks.isProjectAdmin.mockResolvedValue(true);
  accessMocks.requireProjectWrite.mockResolvedValue(true);

  authorId = await seedUser();
  reviewerId = await seedUser();
  reviewer2Id = await seedUser();
  adminId = await seedUser();
  teamId = randomUUID();
  await db.team.create({ data: { id: teamId, name: "Merge reservation", slug: randomUUID() } });
  for (const [userId, role] of [[authorId, "HUMAN_MEMBER"], [reviewerId, "HUMAN_MEMBER"], [reviewer2Id, "HUMAN_MEMBER"], [adminId, "ADMIN"]] as const) {
    await db.teamMember.create({ data: { teamId, userId, role } });
  }
  projectId = randomUUID();
  await db.project.create({ data: { id: projectId, teamId, name: "Merge reservation", slug: randomUUID() } });
  author = { type: "human", userId: authorId, teamId };
  reviewer = { type: "human", userId: reviewerId, teamId };
  reviewer2 = { type: "human", userId: reviewer2Id, teamId };
  admin = { type: "human", userId: adminId, teamId };
  await distinctReviewerProject();
});

// ---------------------------------------------------------------------------
// The reservation itself: take, refuse, expire, release.
// ---------------------------------------------------------------------------

describe("noLiveMergeReservation against real rows", () => {
  const now = new Date("2026-10-06T12:00:00.000Z");
  const matches = async (taskId: string) =>
    (await db.task.count({ where: { id: taskId, ...noLiveMergeReservation(now) } })) === 1;
  const reservedAt = (at: Date | null) =>
    seedTask({ mergeReservedAt: at, mergeReservedByUserId: at ? reviewerId : null });

  it("matches a row without a reservation", async () => {
    expect(await matches(await reservedAt(null))).toBe(true);
  });

  it("matches a row whose lease has lapsed, including the instant the lease is exactly one TTL old", async () => {
    expect(await matches(await reservedAt(new Date(now.getTime() - MERGE_RESERVATION_TTL_MS - 1000)))).toBe(true);
    expect(await matches(await reservedAt(new Date(now.getTime() - MERGE_RESERVATION_TTL_MS)))).toBe(true);
  });

  it("does not match a row whose lease is still live, however little of it is left", async () => {
    expect(await matches(await reservedAt(new Date(now.getTime() - MERGE_RESERVATION_TTL_MS + 1)))).toBe(false);
    expect(await matches(await reservedAt(new Date(now.getTime() - 1000)))).toBe(false);
    expect(await matches(await reservedAt(now))).toBe(false);
  });
});

describe("reserveTaskForMerge / releaseMergeReservation", () => {
  async function snapshotOf(taskId: string) {
    return db.task.findUniqueOrThrow({ where: { id: taskId } });
  }

  it("takes the reservation on a matching row: holder and lease start are stored, the status version and updatedAt are untouched", async () => {
    const taskId = await seedReviewTask();
    const before = await snapshotOf(taskId);

    const outcome = await reserveTaskForMerge(db, before, reviewer);

    expect(outcome.ok).toBe(true);
    const row = await snapshotOf(taskId);
    expect(row.mergeReservedByUserId).toBe(reviewerId);
    expect(row.mergeReservedByAgentId).toBeNull();
    expect(row.mergeReservedAt).toBeInstanceOf(Date);
    expect(row.statusVersion).toBe(before.statusVersion);
    // Reservation bookkeeping is not a change of the task.
    expect(row.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  it("stores an agent holder in the agent column", async () => {
    const agent = await seedAgent(MERGE_SCOPES);
    const taskId = await seedReviewTask();

    expect((await reserveTaskForMerge(db, await snapshotOf(taskId), agent)).ok).toBe(true);

    const row = await snapshotOf(taskId);
    expect(row.mergeReservedByAgentId).toBe((agent as { tokenId: string }).tokenId);
    expect(row.mergeReservedByUserId).toBeNull();
  });

  it.each([
    ["the status", (id: string) => db.task.update({ where: { id }, data: { status: "in_progress" } })],
    ["the status version", (id: string) => db.task.update({ where: { id }, data: { statusVersion: { increment: 1 } } })],
    ["the work claim user", (id: string) => db.task.update({ where: { id }, data: { claimedByUserId: reviewer2Id } })],
    ["the work claim agent", async (id: string) => {
      const agent = await seedAgent(MERGE_SCOPES);
      await db.task.update({ where: { id }, data: { claimedByUserId: null, claimedByAgentId: (agent as { tokenId: string }).tokenId } });
    }],
    ["the review lock user", (id: string) => db.task.update({ where: { id }, data: { reviewClaimedByUserId: reviewer2Id } })],
    ["the review lock agent", async (id: string) => {
      const agent = await seedAgent(MERGE_SCOPES);
      await db.task.update({ where: { id }, data: { reviewClaimedByUserId: null, reviewClaimedByAgentId: (agent as { tokenId: string }).tokenId } });
    }],
    ["the pull request URL (same number, another repository)", (id: string) => db.task.update({ where: { id }, data: { prUrl: "https://github.com/other/repo/pull/1" } })],
    ["the pull request number", (id: string) => db.task.update({ where: { id }, data: { prNumber: 2 } })],
    ["the review lock (released)", (id: string) => db.task.update({ where: { id }, data: { reviewClaimedByUserId: null, reviewClaimedAt: null } })],
  ])("is refused as changed when %s moved since the gates read the row, and writes nothing", async (_label, move) => {
    const taskId = await seedReviewTask();
    const read = await snapshotOf(taskId);
    await move(taskId);

    const outcome = await reserveTaskForMerge(db, read, reviewer);

    expect(outcome).toEqual({ ok: false, reason: "changed" });
    const row = await snapshotOf(taskId);
    expect(row.mergeReservedAt).toBeNull();
    expect(row.mergeReservedByUserId).toBeNull();
    expect(row.mergeReservedByAgentId).toBeNull();
  });

  it("a second merge cannot reserve a task whose reservation is live: merge_in_progress, and the first reservation stays", async () => {
    const taskId = await seedReviewTask();
    const read = await snapshotOf(taskId);
    expect((await reserveTaskForMerge(db, read, reviewer)).ok).toBe(true);
    const first = await snapshotOf(taskId);

    const second = await reserveTaskForMerge(db, read, reviewer2);

    expect(second.ok).toBe(false);
    if (second.ok || second.reason !== "merge_in_progress") throw new Error(`expected merge_in_progress, got ${JSON.stringify(second)}`);
    expect(second.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(second.retryAfterSeconds).toBeLessThanOrEqual(MERGE_RESERVATION_TTL_MS / 1000);
    const row = await snapshotOf(taskId);
    expect(row.mergeReservedByUserId).toBe(reviewerId);
    expect(row.mergeReservedAt?.getTime()).toBe(first.mergeReservedAt?.getTime());
  });

  it("a lapsed reservation counts as absent: the next merge takes it over", async () => {
    const taskId = await seedReviewTask();
    const read = await snapshotOf(taskId);
    const lapsed = new Date(Date.now() - MERGE_RESERVATION_TTL_MS - 1000);
    expect((await reserveTaskForMerge(db, read, reviewer, lapsed)).ok).toBe(true);

    const outcome = await reserveTaskForMerge(db, read, reviewer2);

    expect(outcome.ok).toBe(true);
    const row = await snapshotOf(taskId);
    expect(row.mergeReservedByUserId).toBe(reviewer2Id);
    expect(row.mergeReservedAt!.getTime()).toBeGreaterThan(lapsed.getTime());
  });

  it("releases only the reservation it holds: a stale token leaves another merge's reservation alone", async () => {
    const taskId = await seedReviewTask();
    const read = await snapshotOf(taskId);
    const lapsed = new Date(Date.now() - MERGE_RESERVATION_TTL_MS - 1000);
    const stale = await reserveTaskForMerge(db, read, reviewer, lapsed);
    const current = await reserveTaskForMerge(db, read, reviewer2);
    if (!stale.ok || !current.ok) throw new Error("setup: both reservations should have been taken");

    expect(await releaseMergeReservation(db, taskId, stale.reservation)).toBe(0);
    expect((await snapshotOf(taskId)).mergeReservedByUserId).toBe(reviewer2Id);

    expect(await releaseMergeReservation(db, taskId, current.reservation)).toBe(1);
    const row = await snapshotOf(taskId);
    expect(row.mergeReservedAt).toBeNull();
    expect(row.mergeReservedByUserId).toBeNull();
    expect(row.mergeReservedByAgentId).toBeNull();
  });

  // Agent holders: both USER columns stay NULL throughout, so only the agent
  // column comparison of the take can see the change.
  describe("agent-held claims bind the take on their own columns", () => {
    async function seedAgentHeldReviewTask() {
      const workAgent = await seedAgent(MERGE_SCOPES);
      const reviewAgent = await seedAgent(MERGE_SCOPES);
      const taskId = await seedReviewTask({
        claimedByUserId: null,
        claimedByAgentId: (workAgent as { tokenId: string }).tokenId,
        reviewClaimedByUserId: null,
        reviewClaimedByAgentId: (reviewAgent as { tokenId: string }).tokenId,
      });
      return { taskId, workAgent, reviewAgent };
    }

    it.each([
      ["only the work claim agent", "claimedByAgentId"],
      ["only the review lock agent", "reviewClaimedByAgentId"],
    ] as const)("is refused as changed when %s moved to another agent since the gates read the row", async (_label, column) => {
      const { taskId } = await seedAgentHeldReviewTask();
      const read = await snapshotOf(taskId);
      const other = await seedAgent(MERGE_SCOPES);
      await db.task.update({ where: { id: taskId }, data: { [column]: (other as { tokenId: string }).tokenId } });
      const moved = await snapshotOf(taskId);
      // Nothing but the one agent column differs from what the gates read.
      expect(moved.claimedByUserId).toBeNull();
      expect(moved.reviewClaimedByUserId).toBeNull();
      expect(moved.status).toBe(read.status);
      expect(moved.statusVersion).toBe(read.statusVersion);

      const outcome = await reserveTaskForMerge(db, read, reviewer);

      expect(outcome).toEqual({ ok: false, reason: "changed" });
      expect(await reservationOf(taskId)).toMatchObject(NO_RESERVATION);
    });

    it("takes the reservation while both agent claims are as the gates read them", async () => {
      const { taskId } = await seedAgentHeldReviewTask();

      const outcome = await reserveTaskForMerge(db, await snapshotOf(taskId), reviewer);

      expect(outcome.ok).toBe(true);
    });
  });

  it("the lease boundary is in SQL too: a reservation exactly TTL old is taken over, one a millisecond younger holds", async () => {
    const taskId = await seedReviewTask();
    const read = await snapshotOf(taskId);
    const start = new Date("2026-10-06T12:00:00.000Z");
    expect((await reserveTaskForMerge(db, read, reviewer, start)).ok).toBe(true);

    const justBefore = await reserveTaskForMerge(db, read, reviewer2, new Date(start.getTime() + MERGE_RESERVATION_TTL_MS - 1));
    expect(justBefore).toMatchObject({ ok: false, reason: "merge_in_progress" });
    expect((await reservationOf(taskId)).mergeReservedByUserId).toBe(reviewerId);

    const atTtl = new Date(start.getTime() + MERGE_RESERVATION_TTL_MS);
    const taken = await reserveTaskForMerge(db, read, reviewer2, atTtl);
    expect(taken.ok).toBe(true);
    const row = await reservationOf(taskId);
    expect(row.mergeReservedByUserId).toBe(reviewer2Id);
    expect(row.mergeReservedAt?.getTime()).toBe(atTtl.getTime());
  });

  it("the same actor's old release cannot clear the new reservation it took over a lapsed one with: the lease start is part of the token", async () => {
    const taskId = await seedReviewTask();
    const read = await snapshotOf(taskId);
    const lapsed = new Date(Date.now() - MERGE_RESERVATION_TTL_MS - 1000);
    const old = await reserveTaskForMerge(db, read, reviewer, lapsed);
    const fresh = await reserveTaskForMerge(db, read, reviewer);
    if (!old.ok || !fresh.ok) throw new Error("setup: both reservations should have been taken");
    // Same holder, different lease start.
    expect(old.reservation.byUserId).toBe(fresh.reservation.byUserId);
    expect(old.reservation.at.getTime()).not.toBe(fresh.reservation.at.getTime());

    expect(await releaseMergeReservation(db, taskId, old.reservation)).toBe(0);

    const row = await reservationOf(taskId);
    expect(row.mergeReservedAt?.getTime()).toBe(fresh.reservation.at.getTime());
    expect(row.mergeReservedByUserId).toBe(reviewerId);
  });

  it.each([
    ["another user", (taskId: string) => db.task.update({ where: { id: taskId }, data: { mergeReservedByUserId: reviewer2Id } })],
    ["another agent", async (taskId: string) => {
      const agent = await seedAgent(MERGE_SCOPES);
      await db.task.update({ where: { id: taskId }, data: { mergeReservedByUserId: null, mergeReservedByAgentId: (agent as { tokenId: string }).tokenId } });
    }],
  ])("a release does not clear a reservation with the same lease start but held by %s: the holder is part of the token", async (_label, rehold) => {
    const taskId = await seedReviewTask();
    const read = await snapshotOf(taskId);
    const outcome = await reserveTaskForMerge(db, read, reviewer);
    if (!outcome.ok) throw new Error("setup: the reservation should have been taken");
    await rehold(taskId);
    const before = await reservationOf(taskId);

    expect(await releaseMergeReservation(db, taskId, outcome.reservation)).toBe(0);

    expect(await reservationOf(taskId)).toEqual(before);
  });

  it("a release does not clear a reservation held by another AGENT with the same lease start and no user holder", async () => {
    const agentA = await seedAgent(MERGE_SCOPES);
    const agentB = await seedAgent(MERGE_SCOPES);
    const taskId = await seedReviewTask();
    const outcome = await reserveTaskForMerge(db, await snapshotOf(taskId), agentA);
    if (!outcome.ok) throw new Error("setup: the reservation should have been taken");
    expect(outcome.reservation.byUserId).toBeNull();
    await db.task.update({ where: { id: taskId }, data: { mergeReservedByAgentId: (agentB as { tokenId: string }).tokenId } });

    expect(await releaseMergeReservation(db, taskId, outcome.reservation)).toBe(0);

    expect((await reservationOf(taskId)).mergeReservedByAgentId).toBe((agentB as { tokenId: string }).tokenId);
  });

  it("releasing leaves updatedAt alone", async () => {
    const taskId = await seedReviewTask();
    const read = await snapshotOf(taskId);
    const outcome = await reserveTaskForMerge(db, read, reviewer);
    if (!outcome.ok) throw new Error("setup: reservation should have been taken");

    await releaseMergeReservation(db, taskId, outcome.reservation);

    expect((await snapshotOf(taskId)).updatedAt.getTime()).toBe(read.updatedAt.getTime());
  });
});

// ---------------------------------------------------------------------------
// The merge paths: reserve before the GitHub call; released after a refused merge or a lost post-merge write, kept until the lease lapses after an unknown GitHub outcome or a thrown handler.
// ---------------------------------------------------------------------------

type ReservationColumns = { mergeReservedAt: Date | null; mergeReservedByUserId: string | null; mergeReservedByAgentId: string | null };
async function reservationOf(taskId: string): Promise<ReservationColumns> {
  return db.task.findUniqueOrThrow({
    where: { id: taskId },
    select: { mergeReservedAt: true, mergeReservedByUserId: true, mergeReservedByAgentId: true },
  });
}
const NO_RESERVATION = { mergeReservedAt: null, mergeReservedByUserId: null, mergeReservedByAgentId: null };

interface MergePath {
  name: string;
  /** Seeds the project and a task that passes the path's gates. */
  seed: () => Promise<{ taskId: string; holderUserId: string | null; holderAgentId: string | null }>;
  /** Fires the request. */
  run: (taskId: string) => Promise<Response>;
  /** The status code of the success answer. */
  okStatus: number;
}

let mergeAgent: Actor;

const MERGE_PATHS: MergePath[] = [
  {
    name: "POST /tasks/:id/merge",
    seed: async () => {
      await distinctReviewerProject();
      return { taskId: await seedReviewTask(), holderUserId: reviewerId, holderAgentId: null };
    },
    run: (taskId) => post(reviewer, `/tasks/${taskId}/merge`),
    okStatus: 200,
  },
  {
    name: "POST /tasks/:id/finish (review-finish, autoMerge)",
    seed: async () => {
      await distinctReviewerProject();
      return { taskId: await seedReviewTask(), holderUserId: reviewerId, holderAgentId: null };
    },
    run: (taskId) => post(reviewer, `/tasks/${taskId}/finish`, { outcome: "approve", autoMerge: true }),
    okStatus: 200,
  },
  {
    name: "POST /tasks/:id/finish (self-approve, autoMerge)",
    seed: async () => {
      // A project without the distinct-reviewer rule: the work claim holder approves its own task.
      await db.project.update({ where: { id: projectId }, data: { githubRepo: "acme/thing", governanceMode: "AWAITS_CONFIRMATION", requireDistinctReviewer: false, soloMode: false } });
      return {
        taskId: await seedReviewTask({ reviewClaimedByUserId: null, reviewClaimedAt: null }),
        holderUserId: authorId,
        holderAgentId: null,
      };
    },
    run: (taskId) => post(author, `/tasks/${taskId}/finish`, { outcome: "approve", autoMerge: true }),
    okStatus: 200,
  },
  {
    name: "POST /tasks/:id/finish (work-finish, autoMerge)",
    seed: async () => {
      await autonomousProject();
      return {
        taskId: await seedTask({ status: "in_progress", claimedByUserId: authorId, claimedAt: new Date(), ...PR_FIELDS }),
        holderUserId: authorId,
        holderAgentId: null,
      };
    },
    run: (taskId) => post(author, `/tasks/${taskId}/finish`, { autoMerge: true, result: "Done." }),
    okStatus: 200,
  },
  {
    name: "POST /github/pull-requests/:n/merge",
    seed: async () => {
      await distinctReviewerProject();
      const agent = await seedAgent(MERGE_SCOPES);
      mergeAgent = agent;
      return {
        taskId: await seedReviewTask(),
        holderUserId: null,
        holderAgentId: (agent as { tokenId: string }).tokenId,
      };
    },
    run: async (taskId) =>
      makeApp(mergeAgent, githubRouter).request("/pull-requests/1/merge", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ taskId, owner: "acme", repo: "thing" }),
      }),
    okStatus: 200,
  },
];
const CROSS_LINK = "https://github.com/other/repo/pull/1";
const OTHER_PR = { prUrl: "https://github.com/acme/thing/pull/2", prNumber: 2 };

/** The answer, the row and the audit event of a merge of pull request 1 whose task names another one by now. */
async function expectMergedButRelinked(res: Response, taskId: string, row: Record<string, unknown>, merged = 1) {
  expect(res.status).toBe(409);
  const body = (await res.json()) as { error: string; message: string; mergeSha: string; currentStatus: string };
  expect(body).toMatchObject({ error: "merged_but_status_changed", mergeSha: "deadbeef", currentStatus: row.status });
  // Clients keep about 300 characters, so what happened and what not to do come first.
  expect(body.message.slice(0, 300)).toMatch(
    new RegExp(`^Pull request #${merged} was merged \\(deadbeef\\), but the task now names another pull request.*not updated\\. Do not retry`),
  );
  expect(await db.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ ...row, autoMergeSha: null, ...NO_RESERVATION });
  expect(logAuditEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "task.merged_status_conflict",
      taskId,
      payload: expect.objectContaining({ reason: "pr_changed", prNumber: merged, mergeSha: "deadbeef" }),
    }),
  );
}

describe.each(MERGE_PATHS)("$name reserves the task for the merge", (path) => {
  it("refuses a stored link of another repository: nothing is reserved and GitHub is not called", async () => {
    const { taskId } = await path.seed();
    await db.task.update({ where: { id: taskId }, data: { prUrl: CROSS_LINK } });
    // The real merge function; this is what GitHub would answer if it were called.
    github.realStatus = 405;

    const res = await path.run(taskId);

    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "cross_repo_pr_rejected"]);
    expect(github.githubCalls).toBe(0);
    expect(releases.found).toEqual([]);
    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).not.toBe("done");
  });

  it("holds the reservation (merging actor, fresh lease) while GitHub is called and clears it in the write that records the merge", async () => {
    const { taskId, holderUserId, holderAgentId } = await path.seed();
    let during: ReservationColumns | null = null;
    github.insideMerge = async () => {
      during = await reservationOf(taskId);
    };

    const res = await path.run(taskId);

    expect(res.status).toBe(path.okStatus);
    expect(github.githubCalls).toBe(1);
    expect(during).not.toBeNull();
    expect(during!.mergeReservedByUserId).toBe(holderUserId);
    expect(during!.mergeReservedByAgentId).toBe(holderAgentId);
    expect(Math.abs(Date.now() - during!.mergeReservedAt!.getTime())).toBeLessThan(MERGE_RESERVATION_TTL_MS);
    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(row.status).toBe("done");
    expect(row).toMatchObject(NO_RESERVATION);
    // The write that recorded the merge cleared the reservation itself: the
    // release at the end of the request found nothing left to give back.
    expect(releases.found).toEqual([0]);
  });

  it("gives the reservation back when GitHub refuses the merge", async () => {
    const { taskId } = await path.seed();
    github.answer = { ok: false, error: "github_error", message: "GitHub API error: not mergeable", status: 405 };
    let during: ReservationColumns | null = null;
    github.insideMerge = async () => {
      during = await reservationOf(taskId);
    };

    const res = await path.run(taskId);

    expect(res.status).toBe(405);
    expect(during!.mergeReservedAt).not.toBeNull();
    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(row.status).not.toBe("done");
    expect(row).toMatchObject(NO_RESERVATION);
    expect(releases.found).toEqual([1]);
  });

  it("keeps the reservation when the merge handler throws after taking it: GitHub may still be merging, so it lapses with its lease", async () => {
    const { taskId, holderUserId, holderAgentId } = await path.seed();
    github.throws = new Error("socket hang up");

    const res = await path.run(taskId);

    expect(res.status).toBe(500);
    // The old expectation (released at request end) is wrong now: a handler
    // that died after the reservation may have left a merge in flight, and
    // releasing would let claim writers in under it.
    const held = await reservationOf(taskId);
    expect(held.mergeReservedAt).not.toBeNull();
    expect(held.mergeReservedByUserId).toBe(holderUserId);
    expect(held.mergeReservedByAgentId).toBe(holderAgentId);
    expect(releases.found).toEqual([]);
  });

  it("keeps the reservation when the GitHub call ends with an unknown outcome (fetch threw, reset or timed out), and a second merge is refused with Retry-After", async () => {
    const { taskId, holderUserId, holderAgentId } = await path.seed();
    github.answer = { ok: false, error: "github_error", message: "GitHub API unreachable: The operation was aborted due to timeout", status: 502, outcomeUnknown: true };

    const res = await path.run(taskId);

    expect(res.status).toBe(502);
    const held = await reservationOf(taskId);
    expect(held.mergeReservedAt).not.toBeNull();
    expect(held.mergeReservedByUserId).toBe(holderUserId);
    expect(held.mergeReservedByAgentId).toBe(holderAgentId);
    expect(releases.found).toEqual([]);
    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).not.toBe("done");

    const second = await path.run(taskId);

    expect(second.status).toBe(409);
    const body = (await second.json()) as { error: string; retryAfterSeconds?: number };
    expect(body.error).toBe("merge_in_progress");
    expect(body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(Number(second.headers.get("Retry-After"))).toBe(body.retryAfterSeconds);
    expect(github.githubCalls).toBe(1);
  });

  it.each([500, 502, 503, 504])(
    "keeps the reservation when GitHub itself answers %i to the merge PUT (the merge may still land), and a second merge is refused",
    async (status) => {
      const { taskId, holderUserId, holderAgentId } = await path.seed();
      github.realStatus = status;

      const res = await path.run(taskId);

      expect(res.status).toBe(status);
      const held = await reservationOf(taskId);
      expect(held.mergeReservedAt).not.toBeNull();
      expect(held.mergeReservedByUserId).toBe(holderUserId);
      expect(held.mergeReservedByAgentId).toBe(holderAgentId);
      expect(releases.found).toEqual([]);
      expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).not.toBe("done");

      const second = await path.run(taskId);

      expect(second.status).toBe(409);
      expect(((await second.json()) as { error: string }).error).toBe("merge_in_progress");
      expect(github.githubCalls).toBe(1);
    },
  );

  it.each([400, 403, 404, 405, 409, 422])(
    "still gives the reservation back when GitHub answers the definite refusal %i",
    async (status) => {
      const { taskId } = await path.seed();
      github.realStatus = status;

      const res = await path.run(taskId);

      expect(res.status).toBe(status);
      expect(await reservationOf(taskId)).toMatchObject(NO_RESERVATION);
      expect(releases.found).toEqual([1]);
      expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).not.toBe("done");
    },
  );

  it("answers a documented 409 grounding_github_fence_conflict, not 500, when the reservation write hits an active repository fence", async () => {
    const { taskId } = await path.seed();
    const intentId = randomUUID();
    await db.groundingGithubFenceIntent.create({ data: { id: intentId, repo: "acme/thing", kind: "MERGE", taskId: null, state: "ACTIVE" } });
    await db.groundingGithubRepositoryFence.upsert({ where: { repo: "acme/thing" }, create: { repo: "acme/thing", ownerId: intentId }, update: { ownerId: intentId } });
    let res: Response;
    try {
      res = await path.run(taskId);
    } finally {
      await db.groundingGithubRepositoryFence.update({ where: { repo: "acme/thing" }, data: { ownerId: null } });
      await db.groundingGithubFenceIntent.update({ where: { id: intentId }, data: { state: "RELEASED" } });
    }

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("grounding_github_fence_conflict");
    expect(github.githubCalls).toBe(0);
    expect(await reservationOf(taskId)).toMatchObject(NO_RESERVATION);
    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).not.toBe("done");
  });

  it("a reservation kept after an unknown outcome stops blocking once its lease lapses: the next merge proceeds", async () => {
    const { taskId } = await path.seed();
    github.answer = { ok: false, error: "github_error", message: "GitHub API unreachable: timeout", status: 502, outcomeUnknown: true };
    expect((await path.run(taskId)).status).toBe(502);
    const kept = await reservationOf(taskId);
    expect(kept.mergeReservedAt).not.toBeNull();
    // Lease lapses.
    await db.task.update({ where: { id: taskId }, data: { mergeReservedAt: new Date(kept.mergeReservedAt!.getTime() - MERGE_RESERVATION_TTL_MS - 1000) } });
    github.answer = { ok: true, sha: "deadbeef", alreadyMerged: false };
    const second = await path.run(taskId);
    expect(second.status).toBe(path.okStatus);
    expect(github.githubCalls).toBe(2);
    expect(await reservationOf(taskId)).toMatchObject(NO_RESERVATION);
    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).toBe("done");
  });

  it("gives the reservation back when the post-merge write loses (the task moved after the lease): merged_but_status_changed", async () => {
    const { taskId } = await path.seed();
    github.insideMerge = async () => {
      // A writer that is not subject to the reservation (the lease lapsed, or a
      // webhook) moves the task while GitHub merges.
      await db.task.update({ where: { id: taskId }, data: { status: "in_progress", statusVersion: { increment: 1 } } });
    };

    const res = await path.run(taskId);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("merged_but_status_changed");
    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(row.status).toBe("in_progress");
    expect(row).toMatchObject(NO_RESERVATION);
    expect(releases.found).toEqual([1]);
  });

  it("a link changed between the read and the reservation refuses the merge: 409 conflict, GitHub is never called", async () => {
    const { taskId } = await path.seed();
    const before = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    shared.afterTaskRead = async () => {
      await db.task.update({ where: { id: taskId }, data: OTHER_PR });
    };

    const res = await path.run(taskId);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "conflict", message: expect.stringContaining("nothing was merged") });
    expect(github.githubCalls).toBe(0);
    expect(await db.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: before.status, ...OTHER_PR, autoMergeSha: null, ...NO_RESERVATION });
  });

  it.each([
    { change: "another number", link: OTHER_PR },
    { change: "another number next to the same URL", link: { prNumber: 2 } },
    { change: "the same number in another repository", link: { prUrl: CROSS_LINK, prNumber: 1 } },
    { change: "no pull request", link: { prUrl: null, prNumber: null } },
    // The merged-PR webhook ended the task as well, so the write is retried against the fresh row.
    { change: "another number on a task that is finished by now", link: { ...OTHER_PR, status: "done", statusVersion: { increment: 1 } } },
  ])("a link changed during the merge to $change is not given the merge", async ({ link }) => {
    const { taskId } = await path.seed();
    let relinked: Record<string, unknown> = {};
    github.insideMerge = async () => {
      const { status, statusVersion, prUrl, prNumber, claimedByUserId } = await db.task.update({ where: { id: taskId }, data: link });
      relinked = { status, statusVersion, prUrl, prNumber, claimedByUserId };
    };

    await expectMergedButRelinked(await path.run(taskId), taskId, relinked);
  });

  it("a claim that moved under the reservation (a writer the lease no longer covered) is reported as a moved claim, not as another merge", async () => {
    const { taskId } = await path.seed();
    github.insideMerge = async () => {
      await db.task.update({ where: { id: taskId }, data: { claimedByUserId: reviewer2Id, claimedByAgentId: null } });
    };

    const res = await path.run(taskId);

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("merged_but_status_changed");
    expect(body.message).toMatch(/claim on the task moved/);
    expect(body.message).not.toMatch(/another merge/);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.merged_status_conflict", payload: expect.objectContaining({ reason: "claim_moved" }) }),
    );
    expect(await reservationOf(taskId)).toMatchObject(NO_RESERVATION);
  });

  it("refuses a second merge of the task while the first holds the reservation: 409 merge_in_progress, GitHub is called once", async () => {
    const { taskId } = await path.seed();
    let secondStatus = 0;
    let secondBody: { error?: string } = {};
    github.insideMerge = async () => {
      const second = await path.run(taskId);
      secondStatus = second.status;
      secondBody = (await second.json()) as { error?: string };
    };

    const res = await path.run(taskId);

    expect(res.status).toBe(path.okStatus);
    expect(secondStatus).toBe(409);
    expect(secondBody.error).toBe("merge_in_progress");
    expect(github.githubCalls).toBe(1);
    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).toBe("done");
  });

  it("a review lock released between the gate and the merge refuses the merge instead of letting it land: 409, GitHub is never called", async () => {
    const { taskId } = await path.seed();
    // The window the reservation closes: after the handler read the task and
    // evaluated the gates, before the merge call.
    shared.afterTaskRead = async () => {
      await db.task.update({
        where: { id: taskId },
        data: { reviewClaimedByUserId: null, reviewClaimedByAgentId: null, reviewClaimedAt: null, claimedByUserId: reviewer2Id },
      });
    };

    const res = await path.run(taskId);

    expect(res.status).toBe(409);
    expect(github.githubCalls).toBe(0);
    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(row.status).not.toBe("done");
    expect(row).toMatchObject(NO_RESERVATION);
  });
});

// ---------------------------------------------------------------------------
// Every claim and status writer refuses while a merge holds the task.
// ---------------------------------------------------------------------------

/** Runs `writer` while GitHub is being called for a /merge of `taskId`. */
async function mergeWhile(taskId: string, writer: () => Promise<Response>, merger: Actor = reviewer) {
  const seen: { res?: Response; body?: Record<string, unknown>; rowDuring?: Awaited<ReturnType<typeof db.task.findUniqueOrThrow>> } = {};
  github.insideMerge = async () => {
    seen.res = await writer();
    seen.body = (await seen.res.clone().json().catch(() => ({}))) as Record<string, unknown>;
    seen.rowDuring = await db.task.findUniqueOrThrow({ where: { id: taskId } });
  };
  const mergeRes = await post(merger, `/tasks/${taskId}/merge`);
  return { mergeRes, ...seen };
}

function expectRefused(
  result: Awaited<ReturnType<typeof mergeWhile>>,
  before: { status: string; statusVersion: number; claimedByUserId: string | null; reviewClaimedByUserId: string | null },
  { retryAfter = true }: { retryAfter?: boolean } = {},
) {
  expect(result.res?.status).toBe(409);
  expect(result.body?.error).toBe("merge_in_progress");
  // The writers that answer from their own conditional write say when to retry.
  if (retryAfter) expect(result.res?.headers.get("retry-after")).toMatch(/^\d+$/);
  // The refused writer changed nothing the merge gates decided from.
  expect(result.rowDuring).toMatchObject({
    status: before.status,
    statusVersion: before.statusVersion,
    claimedByUserId: before.claimedByUserId,
    reviewClaimedByUserId: before.reviewClaimedByUserId,
  });
  // And the merge went on to record itself.
  expect(result.mergeRes.status).toBe(200);
}

describe("work finish with autoMerge and the link of the task", () => {
  const seedCrossLinked = async (overrides: Record<string, unknown> = {}) => {
    await autonomousProject();
    return seedTask({ status: "in_progress", claimedByUserId: authorId, claimedAt: new Date(), ...PR_FIELDS, prUrl: CROSS_LINK, ...overrides });
  };

  it("refuses the stored link of another repository when the request repeats it", async () => {
    const taskId = await seedCrossLinked();
    github.realStatus = 405;

    const res = await post(author, `/tasks/${taskId}/finish`, { autoMerge: true, prUrl: CROSS_LINK });

    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "cross_repo_pr_rejected"]);
    expect(github.githubCalls).toBe(0);
  });

  it("merges by the link the request sends, not the stored one it replaces", async () => {
    const taskId = await seedCrossLinked();

    const res = await post(author, `/tasks/${taskId}/finish`, { autoMerge: true, prUrl: PR_FIELDS.prUrl });

    expect(res.status).toBe(200);
    expect(github.performPrMerge.mock.calls[0]![0]).toMatchObject({ prUrl: PR_FIELDS.prUrl });
  });

  const ONE = "https://github.com/acme/thing/pull/1";
  const TWO = "https://github.com/acme/thing/pull/2";
  it.each([
    { stored: "no link", before: { prUrl: null, prNumber: null }, sent: ONE, writer: "a webhook stores the merged one", during: { prUrl: ONE, prNumber: 1 } },
    { stored: "no link", before: { prUrl: null, prNumber: null }, sent: ONE, writer: "a webhook stores the merged one in GitHub's case and ends the task", during: { prUrl: "https://github.com/Acme/Thing/pull/1", prNumber: 1, status: "done", statusVersion: { increment: 1 } } },
    { stored: "a link in another spelling without a number", before: { prUrl: `${ONE}/files`, prNumber: null }, sent: ONE, writer: "a webhook fills the number", during: { prNumber: 1 } },
    { stored: "another link", before: { prUrl: ONE, prNumber: 1 }, sent: TWO, writer: "nobody writes", during: {} },
    { stored: "another link", before: { prUrl: ONE, prNumber: 1 }, sent: TWO, writer: "another writer stores the merged one", during: { prUrl: TWO, prNumber: 2 } },
  ])("records the merge of the link it sends: the task had $stored and $writer", async ({ before, sent, during }) => {
    const taskId = await seedCrossLinked(before);
    github.insideMerge = async () => {
      await db.task.update({ where: { id: taskId }, data: during });
    };

    const res = await post(author, `/tasks/${taskId}/finish`, { autoMerge: true, prUrl: sent });

    expect(res.status).toBe(200);
    expect(await db.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({
      status: "done",
      prUrl: sent,
      prNumber: Number(sent.at(-1)),
      autoMergeSha: "deadbeef",
    });
  });

  it.each([
    { to: "a third pull request", during: { prUrl: "https://github.com/acme/thing/pull/3", prNumber: 3 } },
    { to: "the merged number in another repository", during: { prUrl: "https://github.com/other/repo/pull/2", prNumber: 2 } },
    { to: "the merged number beside the URL of the pull request it named before", during: { prUrl: ONE, prNumber: 2 } },
    { to: "the merged number in a repository whose name has another character for the underscore", repo: "acme/my_repo", during: { prUrl: "https://github.com/acme/my-repo/pull/2", prNumber: 2 } },
  ])("does not record the merge of the link it sends on a task relinked to $to meanwhile", async ({ repo = "acme/thing", during }) => {
    const taskId = await seedCrossLinked({ prUrl: ONE });
    await db.project.update({ where: { id: projectId }, data: { githubRepo: repo } });
    github.insideMerge = async () => {
      await db.task.update({ where: { id: taskId }, data: during });
    };

    const res = await post(author, `/tasks/${taskId}/finish`, { autoMerge: true, prUrl: `https://github.com/${repo}/pull/2` });

    await expectMergedButRelinked(res, taskId, { status: "in_progress", ...during }, 2);
  });

  it("reports a moved claim, not another pull request, when a webhook stored the merged link as well", async () => {
    const taskId = await seedCrossLinked({ prUrl: null, prNumber: null });
    github.insideMerge = async () => {
      await db.task.update({ where: { id: taskId }, data: { prUrl: ONE, prNumber: 1, claimedByUserId: reviewer2Id } });
    };

    const res = await post(author, `/tasks/${taskId}/finish`, { autoMerge: true, prUrl: ONE });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "merged_but_status_changed", message: expect.stringContaining("a claim on the task moved") });
  });

  it("still records a merge that was already made, whatever the stored link names", async () => {
    const taskId = await seedCrossLinked({ autoMergeSha: "merged-before" });
    // What the merge check, mocked in this file, needs and reads: a delegation and a merged pull request.
    vi.mocked(findDelegationUser).mockResolvedValueOnce({ userId: authorId, login: "delegate", githubAccessToken: `ghp_${randomUUID()}` } as never);
    vi.stubGlobal("fetch", async (input: unknown) => {
      if (String(input) !== "https://api.github.com/repos/acme/thing/pulls/1") throw new Error(`unexpected request: ${String(input)}`);
      return new Response(JSON.stringify({ head: { sha: "a".repeat(40) }, state: "closed", merged: true, merge_commit_sha: "merged-before" }), { status: 200 });
    });

    const res = await post(author, `/tasks/${taskId}/finish`, { autoMerge: true });

    expect(res.status).toBe(200);
    expect(await db.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: "done", autoMergeSha: "merged-before" });
    expect(github.githubCalls).toBe(0);
    vi.unstubAllGlobals();
  });
});

describe("a finish that stores no link and the prUrl it is sent", () => {
  const OTHER = "https://github.com/acme/thing/pull/2";
  const REPEATED = "https://github.com/Acme/thing/pull/1/files";
  /** A task whose merge is on record. A claim left on a finished one lets the finish reach its answer. */
  const seedMerged = async (overrides: Record<string, unknown> = {}) => {
    await autonomousProject();
    return seedTask({ status: "in_progress", claimedByUserId: authorId, claimedAt: new Date(), autoMergeSha: "merged-before", ...PR_FIELDS, ...overrides });
  };
  const review = { seed: MERGE_PATHS[1]!.seed, by: () => reviewer };
  const selfApprove = { seed: MERGE_PATHS[2]!.seed, by: () => author };
  const numberOnly = (seed: MergePath["seed"]) => async () => {
    const { taskId } = await seed();
    await db.task.update({ where: { id: taskId }, data: { prUrl: null } });
    return { taskId };
  };
  const finished = { seed: async () => ({ taskId: await seedMerged({ status: "done" }) }), by: () => author };
  const inProjectWithoutRepo = (seed: () => Promise<{ taskId: string }>) => async () => {
    const seeded = await seed();
    await db.project.update({ where: { id: projectId }, data: { githubRepo: null } });
    return seeded;
  };
  // A link from before the readable form was required.
  const OLD_LINK = "https://github.com/acme/thing/issues/1";
  const OTHER_HOST = "https://gitlab.example.com/acme/thing/-/merge_requests/1";
  const withLink = (seed: MergePath["seed"], prUrl: string) => async () => {
    const { taskId } = await seed();
    await db.task.update({ where: { id: taskId }, data: { prUrl } });
    return { taskId };
  };

  it.each<{ form: string; seed: () => Promise<{ taskId: string }>; by: () => Actor; body: Record<string, unknown>; prUrl: string; code: number; error: string; says?: string }>([
    { form: "review approve", ...review, body: { outcome: "approve", autoMerge: true }, prUrl: OTHER, code: 400, error: "bad_request" },
    { form: "review approve", ...review, body: { outcome: "approve" }, prUrl: CROSS_LINK, code: 400, error: "bad_request" },
    { form: "review request_changes", ...review, body: { outcome: "request_changes" }, prUrl: OTHER, code: 400, error: "bad_request" },
    { form: "review of a task with a number only", ...review, seed: numberOnly(review.seed), body: { outcome: "approve" }, prUrl: OTHER, code: 400, error: "bad_request" },
    { form: "review of a task with a number only", ...review, seed: numberOnly(review.seed), body: { outcome: "approve" }, prUrl: CROSS_LINK, code: 400, error: "bad_request" },
    { form: "review of a task with a number only, in a project without a repository,", ...review, seed: inProjectWithoutRepo(numberOnly(review.seed)), body: { outcome: "approve" }, prUrl: PR_FIELDS.prUrl, code: 400, error: "bad_request" },
    { form: "self-approve", ...selfApprove, body: { outcome: "approve", autoMerge: true }, prUrl: OTHER, code: 400, error: "bad_request" },
    { form: "self-approve", ...selfApprove, body: { outcome: "approve" }, prUrl: "https://example.com/pull/1", code: 400, error: "bad_request", says: "prUrl is not the pull request of this task" },
    { form: "self-approve", ...selfApprove, body: { outcome: "approve" }, prUrl: "ftp://github.com/acme/thing/pull/1", code: 400, error: "bad_request", says: "URL must use the http or https scheme" },
    { form: "self request_changes", ...selfApprove, body: { outcome: "request_changes" }, prUrl: OTHER, code: 400, error: "bad_request" },
    { form: "work finish of a merged and finished task", ...finished, body: { autoMerge: true }, prUrl: OTHER, code: 409, error: "bad_state" },
  ])("$form refuses $prUrl and changes nothing", async ({ seed, by, body, prUrl, code, error, says }) => {
    const { taskId } = await seed();
    const before = await db.task.findUniqueOrThrow({ where: { id: taskId } });

    const res = await post(by(), `/tasks/${taskId}/finish`, { ...body, prUrl });

    expect(res.status).toBe(code);
    expect(await res.json()).toMatchObject({ error, message: expect.stringContaining(says ?? "prUrl") });
    expect(github.githubCalls).toBe(0);
    expect(await db.task.findUniqueOrThrow({ where: { id: taskId } })).toEqual(before);
  });

  it.each([
    { form: "review approve", ...review, body: { outcome: "approve" }, prUrl: PR_FIELDS.prUrl },
    { form: "review approve", ...review, body: { outcome: "approve" }, prUrl: REPEATED },
    { form: "review of a task with a number only", ...review, seed: numberOnly(review.seed), body: { outcome: "approve" }, prUrl: PR_FIELDS.prUrl },
    { form: "review of a task with an old link", ...review, seed: withLink(review.seed, OLD_LINK), body: { outcome: "approve" }, prUrl: OLD_LINK },
    { form: "review of a task with a link on another host", ...review, seed: withLink(review.seed, OTHER_HOST), body: { outcome: "approve" }, prUrl: OTHER_HOST },
    { form: "self-approve of a task with a link on another host", ...selfApprove, seed: withLink(selfApprove.seed, OTHER_HOST), body: { outcome: "approve" }, prUrl: OTHER_HOST },
    { form: "review approve, null meaning not sent,", ...review, body: { outcome: "approve" }, prUrl: null },
    { form: "self-approve, null meaning not sent,", ...selfApprove, body: { outcome: "approve" }, prUrl: null },
    { form: "self-approve", ...selfApprove, body: { outcome: "approve" }, prUrl: REPEATED },
    { form: "work finish of a merged and finished task", ...finished, body: { autoMerge: true }, prUrl: REPEATED },
    { form: "recovery of an earlier merge", seed: async () => ({ taskId: await seedMerged() }), by: () => author, body: { autoMerge: true }, prUrl: REPEATED },
  ])("$form accepts the link of the task sent as $prUrl", async ({ seed, by, body, prUrl }) => {
    const { taskId } = await seed();

    const res = await post(by(), `/tasks/${taskId}/finish`, { ...body, prUrl });

    expect(res.status).toBe(200);
    expect(github.githubCalls).toBe(0);
    expect(await db.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: "done", prNumber: 1 });
  });

  it("a work finish with another link does not recover the earlier merge: it merges and records the link it sends", async () => {
    const taskId = await seedMerged();

    const res = await post(author, `/tasks/${taskId}/finish`, { autoMerge: true, prUrl: OTHER });

    expect(res.status).toBe(200);
    expect(github.performPrMerge.mock.calls.map(([task]) => (task as { prNumber: number }).prNumber)).toEqual([2]);
    expect(await db.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: "done", ...OTHER_PR, autoMergeSha: "deadbeef" });
  });
});

describe("claim and status writers refuse with 409 merge_in_progress while a merge holds the task", () => {
  async function reviewState(taskId: string) {
    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    return { status: row.status, statusVersion: row.statusVersion, claimedByUserId: row.claimedByUserId, reviewClaimedByUserId: row.reviewClaimedByUserId };
  }

  const RACES: Array<{ name: string; writer: (taskId: string) => Promise<Response> }> = [
    { name: "POST /tasks/:id/review/release (the reviewer lets go of the lock)", writer: (id) => post(reviewer, `/tasks/${id}/review/release`) },
    { name: "POST /tasks/:id/abandon (a reviewer abandons the review claim)", writer: (id) => post(reviewer, `/tasks/${id}/abandon`) },
    {
      name: "POST /tasks/:id/admin-release (an admin force-releases both claims)",
      writer: (id) => post(admin, `/tasks/${id}/admin-release`, { releaseWorkClaim: true, releaseReviewClaim: true }),
    },
    {
      name: "POST /tasks/:id/admin-release (an admin force-releases only the work claim)",
      writer: (id) => post(admin, `/tasks/${id}/admin-release`, { releaseWorkClaim: true }),
    },
    {
      name: "POST /tasks/:id/admin-release (an admin force-releases only the review lock)",
      writer: (id) => post(admin, `/tasks/${id}/admin-release`, { releaseReviewClaim: true }),
    },
    {
      name: "POST /tasks/:id/admin-reassign (an admin hands the work claim to another member)",
      writer: (id) => post(admin, `/tasks/${id}/admin-reassign`, { claim: "work", target: { type: "human", id: reviewer2Id } }),
    },
    {
      name: "POST /tasks/:id/admin-reassign (an admin hands the review lock to another member)",
      writer: (id) => post(admin, `/tasks/${id}/admin-reassign`, { claim: "review", target: { type: "human", id: reviewer2Id } }),
    },
    { name: "POST /tasks/:id/review (the reviewer requests changes)", writer: (id) => post(reviewer, `/tasks/${id}/review`, { action: "request_changes" }) },
    { name: "POST /tasks/:id/transition (an admin moves the task back)", writer: (id) => post(admin, `/tasks/${id}/transition`, { status: "in_progress" }) },
    {
      name: "PATCH /tasks/:id (a member changes the pull request link)",
      writer: async (id) => {
        const res = await send(admin, "PATCH", `/tasks/${id}`, { title: "Relinked", prUrl: OTHER_PR.prUrl });
        expect(await db.task.findUniqueOrThrow({ where: { id } })).toMatchObject({ ...PR_FIELDS, title: expect.not.stringContaining("Relinked") });
        return res;
      },
    },
    { name: "PATCH /tasks/:id (an admin writes the status)", writer: (id) => send(admin, "PATCH", `/tasks/${id}`, { status: "in_progress" }) },
    {
      name: "POST /tasks/:id/finish (review-finish without autoMerge)",
      writer: (id) => post(reviewer, `/tasks/${id}/finish`, { outcome: "request_changes", result: "Needs work." }),
    },
  ];

  it.each(RACES)("$name", async ({ writer }) => {
    const taskId = await seedReviewTask();
    const before = await reviewState(taskId);

    const result = await mergeWhile(taskId, () => writer(taskId));

    expectRefused(result, before);
    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(row.status).toBe("done");
    expect(row).toMatchObject(NO_RESERVATION);
  });

  it("a PATCH of other fields that repeats the link is written while a merge holds the task", async () => {
    const taskId = await seedReviewTask();

    const { mergeRes, res } = await mergeWhile(taskId, () => send(admin, "PATCH", `/tasks/${taskId}`, { title: "New title", prUrl: PR_FIELDS.prUrl }));

    expect([res?.status, mergeRes.status]).toEqual([200, 200]);
    expect(await db.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ title: "New title", status: "done", autoMergeSha: "deadbeef" });
  });

  it("DELETE /projects/:id/members/:userId (removing the claimant releases no claim and keeps the member)", async () => {
    const taskId = await seedReviewTask();
    await db.projectMember.create({ data: { projectId, userId: authorId, role: "PROJECT_CONTRIBUTOR", invitedById: adminId } });
    const before = await reviewState(taskId);

    const result = await mergeWhile(taskId, async () =>
      makeApp(admin, projectInviteAdminRouter).request(`/projects/${projectId}/members/${authorId}`, { method: "DELETE" }),
    );

    expectRefused(result, before, { retryAfter: false });
    // The removal was refused as a whole: the member is still there.
    expect(await db.projectMember.count({ where: { projectId, userId: authorId } })).toBe(1);
  });

  describe("work claim in progress (autoMerge from the work claim)", () => {
    async function seedInProgress() {
      await autonomousProject();
      return seedTask({ status: "in_progress", claimedByUserId: authorId, claimedAt: new Date(), ...PR_FIELDS });
    }
    async function mergeModeAWhile(taskId: string, writer: () => Promise<Response>) {
      const seen: { res?: Response; body?: Record<string, unknown>; rowDuring?: Awaited<ReturnType<typeof db.task.findUniqueOrThrow>> } = {};
      github.insideMerge = async () => {
        seen.res = await writer();
        seen.body = (await seen.res.clone().json().catch(() => ({}))) as Record<string, unknown>;
        seen.rowDuring = await db.task.findUniqueOrThrow({ where: { id: taskId } });
      };
      const mergeRes = await post(author, `/tasks/${taskId}/finish`, { autoMerge: true, result: "Done." });
      return { mergeRes, ...seen };
    }

    it("POST /tasks/:id/abandon (the work claim holder abandons, which would reset the status)", async () => {
      const taskId = await seedInProgress();
      const before = await reviewState(taskId);

      const result = await mergeModeAWhile(taskId, () => post(author, `/tasks/${taskId}/abandon`));

      expectRefused(result, before);
    });

    it("POST /tasks/:id/release (the work claim holder releases)", async () => {
      const taskId = await seedInProgress();
      const before = await reviewState(taskId);

      const result = await mergeModeAWhile(taskId, () => post(author, `/tasks/${taskId}/release`));

      expectRefused(result, before);
    });

    it("POST /tasks/:id/finish without autoMerge (a second work-finish would move the task to review)", async () => {
      const taskId = await seedInProgress();
      const before = await reviewState(taskId);

      const result = await mergeModeAWhile(taskId, () => post(author, `/tasks/${taskId}/finish`, { result: "Done twice." }));

      expectRefused(result, before);
    });
  });

  describe("PR field writes of the work claimant", () => {
    const NEXT = { branchName: "feat/y", prUrl: "https://github.com/acme/thing/pull/2", prNumber: 2 };
    const WRITERS = [
      { name: "POST /tasks/:id/submit-pr", write: (actor: Actor, id: string) => post(actor, `/tasks/${id}/submit-pr`, NEXT) },
      { name: "PATCH /tasks/:id (agent lane)", write: (actor: Actor, id: string) => send(actor, "PATCH", `/tasks/${id}`, NEXT) },
    ];

    async function seedClaimed() {
      const agent = await seedAgent(MERGE_SCOPES);
      if (agent.type !== "agent") throw new Error("expected an agent");
      const taskId = await seedTask({ status: "in_progress", claimedByAgentId: agent.tokenId, claimedAt: new Date(), ...PR_FIELDS });
      return { agent, taskId };
    }

    // What another request changes between the handler's read and its write.
    const RACES: Array<{ name: string; change: Record<string, unknown> }> = [
      { name: "the status moved", change: { status: "review", statusVersion: { increment: 1 } } },
      { name: "the status made a round trip", change: { statusVersion: { increment: 2 } } },
      { name: "the work claim was released", change: { claimedByAgentId: null, claimedAt: null } },
      { name: "another write stored a PR link", change: { prUrl: "https://github.com/acme/thing/pull/3", prNumber: 3 } },
      { name: "another write stored a branch name", change: { branchName: "feat/other" } },
      { name: "another write stored a result", change: { result: "Other." } },
    ];

    it.each(WRITERS.flatMap((writer) => RACES.map((race) => ({ ...writer, ...race, writer: writer.name, race: race.name }))))(
      "$writer writes nothing and answers 409 when $race after the read",
      async ({ write, change }) => {
        const { agent, taskId } = await seedClaimed();
        let changed: Awaited<ReturnType<typeof db.task.findUniqueOrThrow>> | undefined;
        shared.afterTaskRead = async () => {
          changed = await db.task.update({ where: { id: taskId }, data: change });
        };

        const res = await write(agent, taskId);

        expect(res.status).toBe(409);
        expect(((await res.json()) as { error: string }).error).toBe("conflict");
        expect(await db.task.findUniqueOrThrow({ where: { id: taskId } })).toEqual(changed);
      },
    );

    it.each(WRITERS)("$name answers 409 merge_in_progress while a merge holds the task", async ({ write }) => {
      const { agent, taskId } = await seedClaimed();
      const read = await db.task.findUniqueOrThrow({ where: { id: taskId } });
      expect((await reserveTaskForMerge(db, read, reviewer)).ok).toBe(true);

      const res = await write(agent, taskId);

      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe("merge_in_progress");
      expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).prNumber).toBe(1);
    });

    it("the branch-pr-merge-gated template: an agent records the branch on the open task by PATCH, then claims it", async () => {
      const template = findWorkflowTemplate("branch-pr-merge-gated")!;
      const workflow = await db.workflow.create({
        data: { id: randomUUID(), projectId, name: "gated", definition: template.definition as object },
      });
      const agent = await seedAgent(MERGE_SCOPES);
      const taskId = await seedTask({ workflowId: workflow.id });

      expect((await post(agent, `/tasks/${taskId}/claim`)).status).toBe(422);
      expect((await send(agent, "PATCH", `/tasks/${taskId}`, { branchName: "feat/y" })).status).toBe(200);
      expect((await post(agent, `/tasks/${taskId}/claim`)).status).toBe(200);

      const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
      expect(row).toMatchObject({ status: "in_progress", branchName: "feat/y" });
    });

    it.each(WRITERS)("$name by the claimant in a work state writes the fields and the work record", async ({ write }) => {
      const { agent, taskId } = await seedClaimed();

      const res = await write(agent, taskId);

      expect(res.status).toBe(200);
      const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
      expect(row).toMatchObject(NEXT);
      expect(row.workActors.length).toBeGreaterThan(0);
    });
  });

  describe("no review lock yet (a project that lets the work claim holder merge)", () => {
    it.each([
      ["POST /tasks/:id/review/claim (a second reviewer takes the lock)", (id: string) => post(reviewer2, `/tasks/${id}/review/claim`)],
      ["POST /tasks/:id/start (a reviewer starts the review)", (id: string) => post(reviewer2, `/tasks/${id}/start`)],
    ])("%s", async (_label, writer) => {
      await autonomousProject();
      const taskId = await seedReviewTask({ reviewClaimedByUserId: null, reviewClaimedAt: null });
      const before = await reviewState(taskId);

      const result = await mergeWhile(taskId, () => writer(taskId), author);

      expectRefused(result, before);
      // The lock the writer wanted never existed.
      expect(result.rowDuring?.reviewClaimedByUserId).toBeNull();
    });
  });

  it("a live reservation leaves the writers that touch neither claims nor status alone: a title edit lands during the merge", async () => {
    const taskId = await seedReviewTask();

    const result = await mergeWhile(taskId, () => send(admin, "PATCH", `/tasks/${taskId}`, { title: "Renamed while merging" }));

    expect(result.res?.status).toBe(200);
    expect(result.mergeRes.status).toBe(200);
    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).title).toBe("Renamed while merging");
  });

  it("a lapsed reservation does not lock the task: the writer succeeds (lazy expiry)", async () => {
    const taskId = await seedReviewTask();
    const read = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    // A handler that died between the reserve and the release long ago.
    const lapsed = new Date(Date.now() - MERGE_RESERVATION_TTL_MS - 1000);
    expect((await reserveTaskForMerge(db, read, reviewer, lapsed)).ok).toBe(true);

    const res = await post(reviewer, `/tasks/${taskId}/review/release`);

    expect(res.status).toBe(200);
    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).reviewClaimedByUserId).toBeNull();
  });

  it("a live reservation refuses the writer however it was taken: the same /review/release is 409 until the lease lapses", async () => {
    const taskId = await seedReviewTask();
    const read = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect((await reserveTaskForMerge(db, read, reviewer2)).ok).toBe(true);

    const refused = await post(reviewer, `/tasks/${taskId}/review/release`);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe("merge_in_progress");
    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).reviewClaimedByUserId).toBe(reviewerId);

    // The lease lapses (time moves on): the same request now lands.
    await db.task.update({ where: { id: taskId }, data: { mergeReservedAt: new Date(Date.now() - MERGE_RESERVATION_TTL_MS - 1000) } });
    const landed = await post(reviewer, `/tasks/${taskId}/review/release`);
    expect(landed.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Writers whose statuses a merge never reserves still carry the predicate: a
// reservation seeded on a task in their own precondition state refuses them.
// ---------------------------------------------------------------------------

describe("writers of open, backlog and abandoned tasks refuse while a reservation is live", () => {
  async function reserveFor(taskId: string) {
    const read = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    const outcome = await reserveTaskForMerge(db, read, reviewer2);
    if (!outcome.ok) throw new Error("setup: the reservation should have been taken");
  }
  async function expectMergeInProgress(res: Response) {
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("merge_in_progress");
  }

  it("POST /tasks/:id/start (work claim)", async () => {
    const taskId = await seedTask({ status: "open" });
    await reserveFor(taskId);

    await expectMergeInProgress(await post(author, `/tasks/${taskId}/start`));

    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(row.status).toBe("open");
    expect(row.claimedByUserId).toBeNull();
  });

  it("POST /tasks/:id/claim", async () => {
    const taskId = await seedTask({ status: "open" });
    await reserveFor(taskId);

    await expectMergeInProgress(await post(author, `/tasks/${taskId}/claim`));

    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).claimedByUserId).toBeNull();
  });

  it("POST /tasks/:id/creator-abandon", async () => {
    const agent = await seedAgent(MERGE_SCOPES);
    const taskId = await seedTask({ status: "open", createdByUserId: null, createdByAgentId: (agent as { tokenId: string }).tokenId });
    await reserveFor(taskId);

    await expectMergeInProgress(await post(agent, `/tasks/${taskId}/creator-abandon`));

    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).toBe("open");
  });

  it("PATCH /tasks/:id demote (open to backlog)", async () => {
    const taskId = await seedTask({ status: "open" });
    await reserveFor(taskId);

    await expectMergeInProgress(await send(admin, "PATCH", `/tasks/${taskId}`, { status: "backlog" }));

    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).toBe("open");
  });

  it("PATCH /tasks/:id unabandon (abandoned to open)", async () => {
    const taskId = await seedTask({ status: "abandoned" });
    await reserveFor(taskId);

    await expectMergeInProgress(await send(admin, "PATCH", `/tasks/${taskId}`, { status: "open" }));

    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).toBe("abandoned");
  });

  it("POST /tasks/:id/review/claim", async () => {
    await autonomousProject();
    const taskId = await seedReviewTask({ reviewClaimedByUserId: null, reviewClaimedAt: null });
    await reserveFor(taskId);

    await expectMergeInProgress(await post(reviewer2, `/tasks/${taskId}/review/claim`));

    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).reviewClaimedByUserId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The recovery write of /finish autoMerge (no merge call of its own).
// ---------------------------------------------------------------------------

describe("the autoMerge recovery write of /finish", () => {
  it("refuses while another merge holds the task: merged_but_status_changed that names the merge, and the retry is safe", async () => {
    await autonomousProject();
    const taskId = await seedTask({
      status: "in_progress",
      claimedByUserId: authorId,
      claimedAt: new Date(),
      autoMergeSha: "cafebabe",
      ...PR_FIELDS,
    });
    const read = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect((await reserveTaskForMerge(db, read, reviewer2)).ok).toBe(true);

    const res = await post(author, `/tasks/${taskId}/finish`, { autoMerge: true, result: "Done." });

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("merged_but_status_changed");
    expect(body.message).toMatch(/another merge holds the task/);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "task.merged_status_conflict", payload: expect.objectContaining({ reason: "merge_in_progress" }) }),
    );
    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).toBe("in_progress");
  });
});

// ---------------------------------------------------------------------------
// An agent-held review lock that moves to another agent between the gate and
// the merge: only the agent columns change, both user columns stay NULL.
// ---------------------------------------------------------------------------

describe("an agent-held review lock that moves to another agent between the gate and the merge", () => {
  it("refuses POST /tasks/:id/merge: 409, GitHub is never called, no reservation is left", async () => {
    await distinctReviewerProject();
    const mergingAgent = await seedAgent(MERGE_SCOPES);
    const otherAgent = await seedAgent(MERGE_SCOPES);
    const taskId = await seedReviewTask({
      reviewClaimedByUserId: null,
      reviewClaimedByAgentId: (mergingAgent as { tokenId: string }).tokenId,
    });
    shared.afterTaskRead = async () => {
      await db.task.update({ where: { id: taskId }, data: { reviewClaimedByAgentId: (otherAgent as { tokenId: string }).tokenId } });
    };

    const res = await post(mergingAgent, `/tasks/${taskId}/merge`);

    expect(res.status).toBe(409);
    expect(github.githubCalls).toBe(0);
    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(row.status).toBe("review");
    expect(row.reviewClaimedByUserId).toBeNull();
    expect(row.reviewClaimedByAgentId).toBe((otherAgent as { tokenId: string }).tokenId);
    expect(row).toMatchObject(NO_RESERVATION);
  });

  it("refuses POST /tasks/:id/merge when only the work claim agent moved", async () => {
    await distinctReviewerProject();
    const workAgent = await seedAgent(MERGE_SCOPES);
    const mergingAgent = await seedAgent(MERGE_SCOPES);
    const otherAgent = await seedAgent(MERGE_SCOPES);
    const taskId = await seedReviewTask({
      claimedByUserId: null,
      claimedByAgentId: (workAgent as { tokenId: string }).tokenId,
      reviewClaimedByUserId: null,
      reviewClaimedByAgentId: (mergingAgent as { tokenId: string }).tokenId,
    });
    shared.afterTaskRead = async () => {
      await db.task.update({ where: { id: taskId }, data: { claimedByAgentId: (otherAgent as { tokenId: string }).tokenId } });
    };

    const res = await post(mergingAgent, `/tasks/${taskId}/merge`);

    expect(res.status).toBe(409);
    expect(github.githubCalls).toBe(0);
    expect(await db.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: "review", ...NO_RESERVATION });
  });
});

// ---------------------------------------------------------------------------
// DELETE /tasks/:id is a writer too: removing the row under a merge would
// leave the post-merge write with no task to record on.
// ---------------------------------------------------------------------------

describe("DELETE /tasks/:id while a merge holds the task", () => {
  it("is refused with 409 merge_in_progress during the GitHub call and the merge still records itself", async () => {
    const taskId = await seedReviewTask();
    const before = await db.task.findUniqueOrThrow({ where: { id: taskId } });

    const result = await mergeWhile(taskId, () => send(admin, "DELETE", `/tasks/${taskId}`));

    expectRefused(result, { status: before.status, statusVersion: before.statusVersion, claimedByUserId: before.claimedByUserId, reviewClaimedByUserId: before.reviewClaimedByUserId });
    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(row.status).toBe("done");
    expect(row).toMatchObject(NO_RESERVATION);
  });

  it("is refused while a reservation is live and lands once its lease lapsed (lazy expiry)", async () => {
    const taskId = await seedReviewTask();
    const read = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect((await reserveTaskForMerge(db, read, reviewer2)).ok).toBe(true);

    const refused = await send(admin, "DELETE", `/tasks/${taskId}`);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe("merge_in_progress");
    expect(refused.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(await db.task.count({ where: { id: taskId } })).toBe(1);

    await db.task.update({ where: { id: taskId }, data: { mergeReservedAt: new Date(Date.now() - MERGE_RESERVATION_TTL_MS - 1000) } });
    const landed = await send(admin, "DELETE", `/tasks/${taskId}`);
    expect(landed.status).toBe(200);
    expect(await db.task.count({ where: { id: taskId } })).toBe(0);
  });

  it("deletes a task without a reservation", async () => {
    const taskId = await seedReviewTask();

    const res = await send(admin, "DELETE", `/tasks/${taskId}`);

    expect(res.status).toBe(200);
    expect(await db.task.count({ where: { id: taskId } })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// A merge is bound to the pull request and head the review was for. Here the
// REAL `performPrMerge` runs against a small GitHub: it reports the head of a
// pull request and answers the merge call as GitHub does. While the pull
// request is open, a `sha` that is not its head is a 409. Once it is merged,
// every merge call answers 200 with `merged: true` and the merge commit, also
// with another or no `sha` (measured against the REST API).
// ---------------------------------------------------------------------------

describe("a merge is bound to the reviewed pull request and its head", () => {
  const HEAD = "a".repeat(40);
  const PUSHED = "b".repeat(40);
  const PIN_CLEARED = { reviewedPrNumber: null, reviewedHeadSha: null, reviewPinnedAt: null };
  const MERGE_COMMIT = "f".repeat(40);
  /** The body of a 200, the same for the call that merges and for a repeat. */
  const MERGED_ANSWER = { sha: MERGE_COMMIT, merged: true, message: "Pull Request successfully merged" };
  /** The heads GitHub reports, by PR number. */
  let heads: Record<number, string>;
  let merged: Set<number>;
  /** The merge commit GitHub names for each merged PR; null or no field for none. */
  let commits: Record<number, string | null | undefined>;
  /** The delegated token of the test: its own, so no cached PR answer crosses tests. */
  let delegated: string;
  /** The merge calls GitHub received. */
  let puts: Array<{ prNumber: number; sha?: string }>;
  let reads: number;
  /** The `Authorization` header of each head read, in order. */
  let readAs: string[];
  /** Users with a GitHub connection and merge consent. */
  let connected: Set<string>;
  /** What GitHub answers a merge call with instead of merging. */
  let mergeAnswer: { status: number; message: string } | null;
  /** Runs once while GitHub answers the next head read. */
  let duringHeadRead: (() => Promise<unknown>) | null;
  /** Runs once while GitHub answers the next call that merges or repeats a merge. */
  let duringMerge: (() => Promise<unknown>) | null;
  let agent: Actor;

  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  /** The user's own stored GitHub connection, as sign-in with GitHub writes it, or none. */
  const setOwnConnection = (userId: string, has: boolean) =>
    db.user.update({
      where: { id: userId },
      data: has ? { githubAccessToken: `own-${userId}`, githubConnectedAt: new Date() } : { githubAccessToken: null, githubConnectedAt: null },
    });

  beforeEach(async () => {
    heads = { 1: HEAD, 2: HEAD };
    merged = new Set();
    commits = { 1: MERGE_COMMIT, 2: MERGE_COMMIT };
    delegated = `ghp_${randomUUID()}`;
    puts = [];
    reads = 0;
    readAs = [];
    duringHeadRead = null;
    duringMerge = null;
    mergeAnswer = null;
    connected = new Set([authorId, reviewerId, reviewer2Id, adminId]);
    for (const userId of connected) await setOwnConnection(userId, true);
    // Its creator is the reviewer, so it acts with the reviewer's connection.
    agent = await seedAgent(MERGE_SCOPES);
    vi.mocked(findDelegationUser).mockImplementation(async (_teamId, _permission, options) =>
      options?.preferUserId && connected.has(options.preferUserId)
        ? { userId: options.preferUserId, login: "delegate", githubAccessToken: delegated }
        : null,
    );
    const real = await vi.importActual<typeof import("../../src/services/github-merge.js")>("../../src/services/github-merge.js");
    github.performPrMerge.mockImplementation(real.performPrMerge);
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      const match = /^https:\/\/api\.github\.com\/repos\/acme\/thing\/pulls\/(\d+)(\/merge)?$/.exec(String(input));
      if (!match) throw new Error(`unexpected request: ${String(input)}`);
      const prNumber = Number(match[1]);
      if (!match[2]) {
        reads += 1;
        readAs.push(new Headers(init?.headers).get("authorization") ?? "");
        const run = duringHeadRead;
        duringHeadRead = null;
        if (run) await run();
        const sha = heads[prNumber];
        if (!sha) return json(404, { message: "Not Found" });
        return json(200, {
          number: prNumber,
          html_url: `https://github.com/acme/thing/pull/${prNumber}`,
          base: { repo: { full_name: "acme/thing" } },
          head: { sha },
          state: merged.has(prNumber) ? "closed" : "open",
          merged: merged.has(prNumber),
          // Before the merge GitHub names a test merge here.
          merge_commit_sha: merged.has(prNumber) ? commits[prNumber] : "e".repeat(40),
        });
      }
      const { sha } = JSON.parse(String(init?.body)) as { sha?: string };
      puts.push({ prNumber, ...(sha ? { sha } : {}) });
      if (mergeAnswer) return json(mergeAnswer.status, { message: mergeAnswer.message });
      if (!merged.has(prNumber) && sha && sha !== heads[prNumber]) return json(409, { message: "Head branch was modified. Review and try the merge again." });
      merged.add(prNumber);
      const run = duringMerge;
      duringMerge = null;
      if (run) await run();
      return json(200, MERGED_ANSWER);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(findDelegationUser).mockReset().mockResolvedValue(null);
    vi.mocked(emitSelfMergeNoticeIfApplicable).mockReset().mockResolvedValue(0);
  });

  const rowOf = (taskId: string) => db.task.findUniqueOrThrow({ where: { id: taskId } });
  const pinOf = async (taskId: string) => {
    const { reviewedPrNumber, reviewedHeadSha, reviewPinnedAt } = await rowOf(taskId);
    return { reviewedPrNumber, reviewedHeadSha, reviewPinnedAt };
  };
  const setPr = (taskId: string, prNumber: number | null) => db.task.update({ where: { id: taskId }, data: { prNumber } });
  const errorOf = async (res: Response) => ((await res.clone().json()) as { error?: string }).error;
  const unlocked = { reviewClaimedByUserId: null, reviewClaimedAt: null };
  /** A task in review that nobody reviews yet; the author is on its work record. */
  const seedUnlocked = (overrides: object = {}) => seedReviewTask({ ...unlocked, workActors: [`user:${authorId}`], ...overrides });
  /** A project where an approval needs no review lock. */
  const noLockProject = () =>
    db.project.update({ where: { id: projectId }, data: { githubRepo: "acme/thing", governanceMode: "AWAITS_CONFIRMATION", requireDistinctReviewer: false, soloMode: false } });

  const githubMerge = (taskId: string, prNumber: number) =>
    makeApp(agent, githubRouter).request(`/pull-requests/${prNumber}/merge`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ taskId, owner: "acme", repo: "thing" }),
    });
  const MERGE_ROUTES = [
    { route: "POST /tasks/:id/merge", merge: (taskId: string, _prNumber: number) => post(agent, `/tasks/${taskId}/merge`) },
    { route: "POST /github/pull-requests/:n/merge", merge: githubMerge },
  ];

  const LOCKS = [
    { lock: "/start", take: async (over: object = {}) => { const id = await seedUnlocked(over); return { id, res: await post(reviewer, `/tasks/${id}/start`) }; } },
    { lock: "/review/claim", take: async (over: object = {}) => { const id = await seedUnlocked(over); return { id, res: await post(reviewer, `/tasks/${id}/review/claim`) }; } },
    {
      lock: "/admin-reassign",
      // The previous reviewer's pin is of another head: the new lock replaces it.
      take: async (over: object = {}) => {
        const id = await seedReviewTask({ reviewedPrNumber: 1, reviewedHeadSha: "c".repeat(40), reviewPinnedAt: new Date(0), workActors: [`user:${authorId}`], ...over });
        return { id, res: await post(admin, `/tasks/${id}/admin-reassign`, { claim: "review", target: { type: "human", id: reviewer2Id } }) };
      },
    },
  ];
  const AFTER_LOCK = [
    { change: "nothing changed", apply: async (_id: string) => {}, prNumber: 1, error: null, sent: [{ prNumber: 1, sha: HEAD }] },
    { change: "a push moved the head", apply: async (_id: string) => { heads[1] = PUSHED; }, prNumber: 1, error: "reviewed_head_changed", sent: [{ prNumber: 1, sha: HEAD }] },
    { change: "the task got another PR number", apply: (id: string) => setPr(id, 2), prNumber: 2, error: "reviewed_pr_changed", sent: [] },
    { change: "the task lost its PR number", apply: (id: string) => setPr(id, null), prNumber: 1, error: "reviewed_pr_changed", githubError: "pr_number_mismatch", sent: [] },
  ];

  it.each(LOCKS.flatMap((lock) => MERGE_ROUTES.flatMap((route) => AFTER_LOCK.map((change) => ({ ...lock, ...route, ...change })))))(
    "lock taken by $lock, then $change: $route",
    async ({ take, route, merge, apply, prNumber, error, githubError, sent }) => {
      const { id, res: locked } = await take();
      expect(locked.status).toBe(200);
      expect(await pinOf(id)).toEqual({ reviewedPrNumber: 1, reviewedHeadSha: HEAD, reviewPinnedAt: expect.any(Date) });
      await apply(id);

      const res = await merge(id, prNumber);

      expect(res.status).toBe(error ? 409 : 200);
      expect(puts).toEqual(sent);
      const row = await rowOf(id);
      if (error) {
        // The GitHub-keyed route compares its path with the task first.
        expect(await errorOf(res)).toBe(route.startsWith("POST /github/") && githubError ? githubError : error);
        expect(row.status).toBe("review");
        // A definite refusal: the reservation is given back at once.
        expect(row).toMatchObject(NO_RESERVATION);
      } else {
        expect(row.status).toBe("done");
      }
    },
  );

  it.each([
    { status: 405, message: "Pull Request is not mergeable", kept: false },
    { status: 502, message: "Bad Gateway", kept: true },
  ])("GitHub answers the bound merge with $status: github_error, reservation kept: $kept", async ({ status, message, kept }) => {
    const { id } = await LOCKS[1]!.take();
    mergeAnswer = { status, message };

    const res = await post(agent, `/tasks/${id}/merge`);

    expect([res.status, await errorOf(res)]).toEqual([status, "github_error"]);
    expect(puts).toEqual([{ prNumber: 1, sha: HEAD }]);
    const row = await rowOf(id);
    expect(row.status).toBe("review");
    expect(row.mergeReservedAt !== null).toBe(kept);
  });

  // Approvals that need no lock store the pin; an approval by the lock holder
  // keeps the one of the lock, also when the head moved in between.
  const APPROVALS = [
    { approval: "/finish", approve: (actor: Actor, id: string) => post(actor, `/tasks/${id}/finish`, { outcome: "approve" }) },
    { approval: "/review", approve: (actor: Actor, id: string) => post(actor, `/tasks/${id}/review`, { action: "approve" }) },
    { approval: "/transition", approve: (actor: Actor, id: string) => post(actor, `/tasks/${id}/transition`, { status: "done" }) },
    { approval: "PATCH", approve: (actor: Actor, id: string) => send(actor, "PATCH", `/tasks/${id}`, { status: "done" }) },
  ];
  it.each(APPROVALS)("an approval by $approval without a lock binds the merge that comes after it", async ({ approve }) => {
    await noLockProject();
    // A pin without a lock is of an ended review and does not count.
    const id = await seedReviewTask({ ...unlocked, reviewedPrNumber: 2, reviewedHeadSha: PUSHED, reviewPinnedAt: new Date(0) });
    expect((await approve(author, id)).status).toBe(200);
    expect(await rowOf(id)).toMatchObject({ status: "done", reviewedPrNumber: 1, reviewedHeadSha: HEAD });

    heads[1] = PUSHED;
    const moved = await post(agent, `/tasks/${id}/merge`);
    expect([moved.status, await errorOf(moved)]).toEqual([409, "reviewed_head_changed"]);
    heads[1] = HEAD;
    expect((await post(agent, `/tasks/${id}/merge`)).status).toBe(200);
  });
  it.each([
    ...APPROVALS.map((row) => ({ ...row, holder: "a human", by: () => reviewer })),
    // `/finish` by a lock holder is one path for both, and an agent's PATCH moves no status.
    ...APPROVALS.filter(({ approval }) => approval === "/review" || approval === "/transition").map((row) => ({ ...row, holder: "an agent", by: () => agent })),
  ])("an approval by $approval with a lock held by $holder keeps the pin of the lock", async ({ approve, by }) => {
    const id = await seedUnlocked();
    const locked = await post(by(), `/tasks/${id}/review/claim`);
    expect(locked.status).toBe(200);
    // The reviewer sees in the answer which head the review is bound to.
    expect(await locked.json()).toMatchObject({ task: { reviewedHeadSha: HEAD } });
    const pin = await pinOf(id);
    heads[1] = PUSHED;
    expect((await approve(by(), id)).status).toBe(200);
    expect(await pinOf(id)).toEqual(pin);

    const res = await post(agent, `/tasks/${id}/merge`);

    expect([res.status, await errorOf(res)]).toEqual([409, "reviewed_head_changed"]);
  });
  it("PATCH that sets the PR number and approves in one write pins the number it sets", async () => {
    await noLockProject();
    const id = await seedUnlocked();
    const prUrl = "https://github.com/acme/thing/pull/2";
    expect((await send(author, "PATCH", `/tasks/${id}`, { status: "done", prUrl, prNumber: 2 })).status).toBe(200);
    expect(await rowOf(id)).toMatchObject({ prNumber: 2, reviewedPrNumber: 2, reviewedHeadSha: HEAD });
  });
  it("PATCH that clears the deliverable repository and approves in one write reads the head in the project's repository", async () => {
    await noLockProject();
    const id = await seedReviewTask({ ...unlocked, workActors: [`user:${authorId}`], deliverableRepo: "other/repo" });
    expect((await send(author, "PATCH", `/tasks/${id}`, { status: "done", deliverableRepo: null })).status).toBe(200);
    expect(await rowOf(id)).toMatchObject({ status: "done", deliverableRepo: null, reviewedPrNumber: 1, reviewedHeadSha: HEAD });
  });
  /** A task in work whose workflow has no review state, and two terminal states in a row. */
  async function seedWithoutReviewState(overrides: Record<string, unknown> = {}) {
    await autonomousProject();
    const states = ["open", "in_progress", "done", "archived"];
    const workflow = await db.workflow.create({
      data: {
        projectId,
        name: "No review",
        definition: {
          initialState: "open",
          states: states.map((name) => ({ name, label: name, terminal: name === "done" || name === "archived" })),
          transitions: states.slice(1).map((to, index) => ({ from: states[index]!, to })),
        },
      },
    });
    return seedTask({ status: "in_progress", workflowId: workflow.id, claimedByUserId: authorId, claimedAt: new Date(), ...PR_FIELDS, ...overrides });
  }
  it("a work finish straight into the terminal state pins the PR it names", async () => {
    const id = await seedWithoutReviewState();
    expect((await post(author, `/tasks/${id}/finish`, { prUrl: "https://github.com/acme/thing/pull/2" })).status).toBe(200);
    expect(await rowOf(id)).toMatchObject({ status: "done", prNumber: 2, reviewedPrNumber: 2, reviewedHeadSha: HEAD });
  });
  it.each([
    { move: "/transition", run: (id: string) => post(author, `/tasks/${id}/transition`, { status: "archived" }) },
    { move: "PATCH", run: (id: string) => send(author, "PATCH", `/tasks/${id}`, { status: "archived" }) },
  ])("a move by $move between two terminal states is no new approval: the pin stays", async ({ run }) => {
    const id = await seedWithoutReviewState({ status: "done", claimedByUserId: null, claimedAt: null, reviewedPrNumber: 1, reviewedHeadSha: HEAD, reviewPinnedAt: new Date(0) });
    heads[1] = PUSHED;
    expect((await run(id)).status).toBe(200);
    expect(await rowOf(id)).toMatchObject({ status: "archived", reviewedPrNumber: 1, reviewedHeadSha: HEAD });
  });
  it("the /finish that records an earlier autoMerge pins what was merged", async () => {
    await autonomousProject();
    const id = await seedTask({ status: "in_progress", claimedByUserId: authorId, claimedAt: new Date(), autoMergeSha: "cafebabe", ...PR_FIELDS });
    merged = new Set([1]);
    commits[1] = "cafebabe";
    expect((await post(author, `/tasks/${id}/finish`, { autoMerge: true })).status).toBe(200);
    expect(puts).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: "done", reviewedPrNumber: 1, reviewedHeadSha: HEAD, autoMergeSha: "cafebabe" });
  });
  const OLD_COMMIT = "1".repeat(40);
  const NEW_COMMIT = "2".repeat(40);
  it.each([
    { when: "GitHub names it", recorded: NEW_COMMIT, realCheck: true },
    { when: "GitHub names it, under a review lock", recorded: NEW_COMMIT, locked: true },
    // With the real `prMerged` check a cached open answer ends the recovery before
    // the commit is read, so this row and the other mocked ones are defence in depth.
    {
      when: "an answer from before the merge is cached",
      recorded: NEW_COMMIT,
      arrange: async () => {
        merged.delete(2);
        await fetchPullRequest("acme", "thing", 2, delegated);
        merged.add(2);
      },
    },
    { when: "GitHub says merged and names no commit", recorded: null, arrange: async () => { commits[2] = null; } },
    { when: "GitHub says merged and names no commit, under a review lock", recorded: null, locked: true, arrange: async () => { commits[2] = null; } },
    { when: "GitHub says merged and leaves the commit out", recorded: null, arrange: async () => { commits[2] = undefined; } },
    { when: "GitHub does not say merged and names a test merge", recorded: null, arrange: async () => { merged.delete(2); } },
    { when: "the pull request cannot be read", recorded: null, arrange: async () => { delete heads[2]; } },
    { when: "the deliverable is in another repository", recorded: null, task: { deliverableRepo: "other/repo" } },
  ])("/finish after an autoMerge of another pull request records the commit of the linked one, or none: $when", async ({ recorded, locked, task, arrange, realCheck }) => {
    await noLockProject();
    github.realMergeCheck = realCheck ?? false;
    merged = new Set([1, 2]);
    commits = { 1: OLD_COMMIT, 2: NEW_COMMIT };
    const id = await seedTask({
      status: "in_progress",
      claimedByUserId: authorId,
      claimedAt: new Date(),
      autoMergeSha: OLD_COMMIT,
      ...PR_FIELDS,
      prUrl: "https://github.com/acme/thing/pull/2",
      prNumber: 2,
      ...(locked ? { reviewClaimedByUserId: reviewerId, reviewClaimedAt: new Date() } : {}),
      ...task,
    });
    await arrange?.();
    const notice = await vi.importActual<typeof import("../../src/services/self-merge-notice.js")>("../../src/services/self-merge-notice.js");
    vi.mocked(emitSelfMergeNoticeIfApplicable).mockImplementation(notice.emitSelfMergeNoticeIfApplicable);

    const res = await post(author, `/tasks/${id}/finish`, { autoMerge: true });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ autoMergeSha: recorded, task: { autoMergeSha: recorded } });
    expect(await rowOf(id)).toMatchObject({ status: "done", autoMergeSha: recorded });
    await vi.waitFor(() =>
      expect(logAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: "task.self_merge_notice_emitted", taskId: id, payload: expect.objectContaining({ mergeSha: recorded, via: "task_finish_auto_merge" }) }),
      ),
    );
    // The task is finished: a repeated call holds no claim and changes nothing.
    expect((await post(author, `/tasks/${id}/finish`, { autoMerge: true })).status).toBe(403);
    expect((await rowOf(id)).autoMergeSha).toBe(recorded);
    expect(puts).toEqual([]);
    // The check and the commit read share one answer from GitHub.
    if (realCheck) expect(readAs.filter((header) => header === `Bearer ${delegated}`)).toHaveLength(1);
  });
  /** Another writer finished the task and left the stored commit, or stored another. */
  const finishElsewhere = (id: string, autoMergeSha?: string) =>
    db.task.update({ where: { id }, data: { status: "done", statusVersion: { increment: 1 }, claimedByUserId: null, claimedAt: null, autoMergeSha } });
  const relink = async (id: string) => {
    expect((await send(author, "PATCH", `/tasks/${id}`, { prUrl: "https://github.com/acme/thing/pull/3", prNumber: 3 })).status).toBe(200);
  };
  it.each([
    // The relink itself drops the commit of the former pull request.
    { writer: "relinks the task", during: relink, status: 409, row: { status: "in_progress", prNumber: 3, autoMergeSha: null } },
    {
      writer: "relinks the task to the same number of another repository",
      during: (id: string) => db.task.update({ where: { id }, data: { prUrl: "https://github.com/other/repo/pull/2", autoMergeSha: null } }),
      status: 409,
      row: { status: "in_progress", prNumber: 2, autoMergeSha: null },
    },
    {
      writer: "finishes and relinks the task",
      during: async (id: string) => { await relink(id); await finishElsewhere(id); },
      status: 409,
      row: { status: "done", prNumber: 3, autoMergeSha: null },
    },
    {
      writer: "finishes the task with the linked commit while the read fails",
      during: async (id: string) => { delete heads[2]; await finishElsewhere(id, NEW_COMMIT); },
      status: 200,
      row: { status: "done", prNumber: 2, autoMergeSha: NEW_COMMIT },
    },
    {
      writer: "finishes the task with the old commit still on it while the read fails",
      during: async (id: string) => { delete heads[2]; await finishElsewhere(id); },
      status: 200,
      row: { status: "done", prNumber: 2, autoMergeSha: null },
    },
    {
      writer: "approves it by an admin PATCH, which drops the old commit,",
      during: async (id: string) => {
        expect((await send(admin, "PATCH", `/tasks/${id}`, { status: "done" })).status).toBe(200);
        expect((await rowOf(id)).autoMergeSha).toBeNull();
      },
      status: 200,
      row: { status: "done", prNumber: 2, autoMergeSha: NEW_COMMIT },
    },
  ])("/finish recording an earlier autoMerge, when another writer $writer during the read", async ({ during, status, row }) => {
    await noLockProject();
    merged = new Set([2, 3]);
    commits = { 2: NEW_COMMIT, 3: MERGE_COMMIT };
    heads[3] = HEAD;
    const id = await seedTask({
      status: "in_progress",
      claimedByUserId: authorId,
      claimedAt: new Date(),
      autoMergeSha: OLD_COMMIT,
      ...PR_FIELDS,
      prUrl: "https://github.com/acme/thing/pull/2",
      prNumber: 2,
    });
    duringHeadRead = () => during(id);
    const notice = await vi.importActual<typeof import("../../src/services/self-merge-notice.js")>("../../src/services/self-merge-notice.js");
    vi.mocked(emitSelfMergeNoticeIfApplicable).mockImplementation(notice.emitSelfMergeNoticeIfApplicable);

    const res = await post(author, `/tasks/${id}/finish`, { autoMerge: true });

    if (status === 409) expect(((await res.clone().json()) as { message: string }).message).toMatch(/names another pull request now.*not recorded/);
    expect([res.status, await errorOf(res)]).toEqual([status, status === 409 ? "conflict" : undefined]);
    expect(await rowOf(id)).toMatchObject(row);
    // The answer, the notice and the audit event name the commit the written row holds.
    if (status === 200) {
      const reported = row.autoMergeSha;
      expect(await res.json()).toMatchObject({ autoMergeSha: reported, task: { autoMergeSha: reported } });
      await vi.waitFor(() =>
        expect(logAuditEvent).toHaveBeenCalledWith(
          expect.objectContaining({ action: "task.self_merge_notice_emitted", taskId: id, payload: expect.objectContaining({ mergeSha: reported }) }),
        ),
      );
      expect(logAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: "task.merge_webhook_first", taskId: id, payload: expect.objectContaining({ mergeSha: reported }) }),
      );
    }
    // The relink dropped the recorded merge, so there is nothing left to recover:
    // a second autoMerge is a new merge request, refused outside AUTONOMOUS.
    if (row.status === "in_progress") {
      const again = await post(author, `/tasks/${id}/finish`, { autoMerge: true });
      expect([again.status, await errorOf(again)]).toEqual([403, "autonomous_mode_required"]);
    }
  });
  it("the PR number of a foreign deliverable is not looked up, neither in the project's repository nor in its own", async () => {
    const fetcher = vi.fn(async () => json(404, { message: "Not Found" }));
    vi.stubGlobal("fetch", fetcher);
    const id = await seedReviewTask({ ...unlocked, workActors: [`user:${authorId}`], deliverableRepo: "other/repo" });
    expect((await post(reviewer, `/tasks/${id}/review/claim`)).status).toBe(200);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await pinOf(id)).toEqual({ reviewedPrNumber: 1, reviewedHeadSha: null, reviewPinnedAt: expect.any(Date) });
  });

  /** A finished task in a workflow that can reopen it. */
  async function finishReopenable(taskId: string) {
    const states = [{ name: "open", label: "Open", terminal: false }, { name: "done", label: "Done", terminal: true }];
    const workflow = await db.workflow.create({
      data: { projectId, name: "Reopenable", definition: { initialState: "open", states, transitions: [{ from: "open", to: "done" }, { from: "done", to: "open" }] } },
    });
    await db.task.update({ where: { id: taskId }, data: { ...unlocked, status: "done", workflowId: workflow.id, claimedByUserId: null, claimedAt: null } });
  }
  /** The reviewer's access to the project ends with their grant. */
  async function removeReviewerFromProject() {
    await db.projectMember.create({ data: { projectId, userId: reviewerId, role: "PROJECT_CONTRIBUTOR", invitedById: adminId } });
    return makeApp(admin, projectInviteAdminRouter).request(`/projects/${projectId}/members/${reviewerId}`, { method: "DELETE" });
  }

  it.each([
    { end: "/review/release", run: (id: string) => post(reviewer, `/tasks/${id}/review/release`) },
    { end: "/abandon", run: (id: string) => post(reviewer, `/tasks/${id}/abandon`) },
    { end: "/admin-release", run: (id: string) => post(admin, `/tasks/${id}/admin-release`, { releaseReviewClaim: true }) },
    { end: "/finish request_changes", run: (id: string) => post(reviewer, `/tasks/${id}/finish`, { outcome: "request_changes" }) },
    { end: "/review request_changes", run: (id: string) => post(reviewer, `/tasks/${id}/review`, { action: "request_changes" }) },
    { end: "/transition back to work", run: (id: string) => post(reviewer, `/tasks/${id}/transition`, { status: "in_progress" }) },
    { end: "PATCH back to work", run: (id: string) => send(reviewer, "PATCH", `/tasks/${id}`, { status: "in_progress" }) },
    {
      end: "/finish request_changes without a lock",
      run: async (id: string) => {
        await noLockProject();
        await db.task.update({ where: { id }, data: unlocked });
        return post(author, `/tasks/${id}/finish`, { outcome: "request_changes" });
      },
    },
    { end: "removing the reviewer from the project", run: () => removeReviewerFromProject() },
    {
      end: "removing the creator of the reviewing token of another team from the project",
      run: async (id: string) => {
        const other = await db.team.create({ data: { id: randomUUID(), name: "Other", slug: randomUUID() } });
        const token = await db.agentToken.create({ data: { teamId: other.id, createdById: reviewerId, name: "foreign", tokenHash: randomUUID(), scopes: [] } });
        await db.task.update({ where: { id }, data: { reviewClaimedByUserId: null, reviewClaimedByAgentId: token.id } });
        return removeReviewerFromProject();
      },
    },
    { end: "/transition reopening the finished task", reopens: true, run: async (id: string) => { await finishReopenable(id); return post(admin, `/tasks/${id}/transition`, { status: "open" }); } },
    { end: "PATCH reopening the finished task", reopens: true, run: async (id: string) => { await finishReopenable(id); return send(admin, "PATCH", `/tasks/${id}`, { status: "open" }); } },
    {
      end: "PATCH restoring an abandoned task",
      reopens: true,
      run: async (id: string) => {
        await db.task.update({ where: { id }, data: { ...unlocked, status: "abandoned", claimedByUserId: null, claimedAt: null } });
        return send(admin, "PATCH", `/tasks/${id}`, { status: "open" });
      },
    },
    {
      end: "/release of a work claim left on a finished task",
      reopens: true,
      run: async (id: string) => {
        await db.task.update({ where: { id }, data: { ...unlocked, status: "done" } });
        return post(author, `/tasks/${id}/release`);
      },
    },
  ])("a review that ends by $end leaves no pin, and only a reopening drops the recorded merge", async ({ run, reopens }) => {
    const id = await seedReviewTask({ reviewedPrNumber: 1, reviewedHeadSha: HEAD, reviewPinnedAt: new Date(), autoMergeSha: MERGE_COMMIT });
    expect((await run(id)).status).toBe(200);
    expect(await pinOf(id)).toEqual(PIN_CLEARED);
    expect((await rowOf(id)).autoMergeSha).toBe(reopens ? null : MERGE_COMMIT);
  });

  it("a /transition from a review state to itself keeps the lock and its pin", async () => {
    const states = ["open", "in_progress", "review", "done"];
    const workflow = await db.workflow.create({
      data: {
        projectId,
        name: "Review self-loop",
        definition: {
          initialState: "open",
          states: states.map((name) => ({ name, label: name, terminal: name === "done" })),
          transitions: [{ from: "open", to: "in_progress" }, { from: "in_progress", to: "review" }, { from: "review", to: "review" }, { from: "review", to: "done" }],
        },
      },
    });
    const id = await seedReviewTask({ workflowId: workflow.id, reviewedPrNumber: 1, reviewedHeadSha: HEAD, reviewPinnedAt: new Date(0) });
    expect((await post(reviewer, `/tasks/${id}/transition`, { status: "review" })).status).toBe(200);
    expect(await rowOf(id)).toMatchObject({ status: "review", reviewClaimedByUserId: reviewerId, reviewedHeadSha: HEAD });
  });

  it("after a moved head the reviewer releases the lock, takes it again, and the merge goes through", async () => {
    const { id } = await LOCKS[1]!.take();
    heads[1] = PUSHED;
    expect((await post(agent, `/tasks/${id}/merge`)).status).toBe(409);
    expect((await post(reviewer, `/tasks/${id}/review/release`)).status).toBe(200);
    expect((await post(reviewer, `/tasks/${id}/review/claim`)).status).toBe(200);
    expect((await post(agent, `/tasks/${id}/merge`)).status).toBe(200);
    expect(puts.at(-1)).toEqual({ prNumber: 1, sha: PUSHED });
  });

  it.each([
    { why: "the lock taker has no GitHub connection", arrange: async () => { connected.delete(reviewerId); await setOwnConnection(reviewerId, false); }, restore: () => { connected.add(reviewerId); } },
    { why: "GitHub does not report the pull request", arrange: async () => { delete heads[1]; }, restore: () => { heads[1] = HEAD; } },
  ])("the lock is taken although $why, and the merge refuses the unknown head", async ({ arrange, restore }) => {
    await arrange();
    const { id, res: locked } = await LOCKS[1]!.take();
    expect(locked.status).toBe(200);
    expect(await pinOf(id)).toEqual({ reviewedPrNumber: 1, reviewedHeadSha: null, reviewPinnedAt: expect.any(Date) });
    restore();
    for (const { merge } of MERGE_ROUTES) {
      const res = await merge(id, 1);
      expect([res.status, await errorOf(res)]).toEqual([409, "reviewed_head_unknown"]);
      // The refusal names what a human and what an agent token each need.
      const { message } = (await res.json()) as { message: string };
      expect(message).toContain("a signed-in human who takes the review lock or approves connects their own GitHub account");
      expect(message).toContain("for an agent token, the user who created it has a connected GitHub account and 'Allow agents to merge PRs' enabled");
    }
    expect(puts).toEqual([]);
  });

  describe("whose GitHub connection reads the head", () => {
    beforeEach(async () => {
      // The real delegation rule: a team row, a connection and the consent asked for.
      const real = await vi.importActual<typeof import("../../src/services/github-delegation.js")>("../../src/services/github-delegation.js");
      vi.mocked(findDelegationUser).mockImplementation(real.findDelegationUser);
      // Everyone may let agents open PRs; only the second reviewer, who merges, lets them merge.
      await db.user.updateMany({ data: { allowAgentPrCreate: true, allowAgentPrMerge: false } });
      await db.user.update({ where: { id: reviewer2Id }, data: { allowAgentPrMerge: true } });
    });

    const claim = (actor: () => Actor) => async () => {
      const id = await seedUnlocked();
      return { id, res: await post(actor(), `/tasks/${id}/review/claim`) };
    };
    const HUMANS = [
      { human: "a team member takes the lock", userId: () => reviewerId, run: claim(() => reviewer) },
      {
        human: "a person with a project role and no team row takes the lock",
        userId: () => reviewerId,
        run: async () => {
          await db.teamMember.deleteMany({ where: { teamId, userId: reviewerId } });
          return claim(() => reviewer)();
        },
      },
      {
        human: "a person approves without a lock",
        userId: () => authorId,
        run: async () => {
          await noLockProject();
          const id = await seedUnlocked();
          return { id, res: await post(author, `/tasks/${id}/review`, { action: "approve" }) };
        },
      },
      {
        human: "an admin reassigns the lock",
        userId: () => adminId,
        run: async () => {
          const id = await seedReviewTask();
          return { id, res: await post(admin, `/tasks/${id}/admin-reassign`, { claim: "review", target: { type: "human", id: reviewer2Id } }) };
        },
      },
    ];
    it.each(HUMANS)("$human without the merge consent: the head is read with their own connection and the merge goes through", async ({ run, userId }) => {
      const { id, res } = await run();
      expect(res.status).toBe(200);
      expect(await pinOf(id)).toEqual({ reviewedPrNumber: 1, reviewedHeadSha: HEAD, reviewPinnedAt: expect.any(Date) });
      expect(readAs).toEqual([`Bearer own-${userId()}`]);

      const merge = await post(reviewer2, `/tasks/${id}/merge`);

      expect(merge.status).toBe(200);
      expect(puts).toEqual([{ prNumber: 1, sha: HEAD }]);
    });

    it.each([
      { creator: "lacks the merge consent", consent: false, head: null },
      { creator: "has the merge consent", consent: true, head: HEAD },
    ])("an agent token whose creator $creator reads the head as before: $head", async ({ consent, head }) => {
      await db.user.update({ where: { id: reviewerId }, data: { allowAgentPrMerge: consent } });
      const { id, res } = await claim(() => agent)();
      expect(res.status).toBe(200);
      expect(await pinOf(id)).toEqual({ reviewedPrNumber: 1, reviewedHeadSha: head, reviewPinnedAt: expect.any(Date) });
      expect(readAs).toEqual(head ? [`Bearer own-${reviewerId}`] : []);
    });

    it("a human without a GitHub connection gets a record without a head, and no other connection is used", async () => {
      await setOwnConnection(reviewerId, false);
      const { id, res } = await claim(() => reviewer)();
      expect(res.status).toBe(200);
      expect(await pinOf(id)).toEqual({ reviewedPrNumber: 1, reviewedHeadSha: null, reviewPinnedAt: expect.any(Date) });
      expect(readAs).toEqual([]);
    });
  });

  it.each(MERGE_ROUTES)("a lock taken without a pull request does not cover one added later: $route", async ({ merge }) => {
    const id = await seedReviewTask({ ...unlocked, prNumber: null, prUrl: null });
    expect((await post(reviewer, `/tasks/${id}/review/claim`)).status).toBe(200);
    expect(await pinOf(id)).toEqual({ reviewedPrNumber: null, reviewedHeadSha: null, reviewPinnedAt: expect.any(Date) });
    expect(reads).toBe(0);
    await setPr(id, 1);
    const res = await merge(id, 1);
    expect([res.status, await errorOf(res)]).toEqual([409, "reviewed_pr_changed"]);
    expect(puts).toEqual([]);
  });
  it.each(MERGE_ROUTES)("a lock from before the pin existed merges as it did: $route", async ({ merge }) => {
    const id = await seedReviewTask();
    expect((await merge(id, 1)).status).toBe(200);
    expect(puts).toEqual([{ prNumber: 1 }]);
  });
  it.each([
    { task: "a task with another number", pr: {}, says: "This task's pull request is #1, not #2." },
    { task: "a task without a number", pr: { prNumber: null, prUrl: null }, says: "This task names no pull request." },
  ])("the GitHub-keyed route refuses a path number that is not the task's, without calling GitHub: $task", async ({ pr, says }) => {
    const id = await seedReviewTask(pr);
    const before = await rowOf(id);
    const res = await githubMerge(id, 2);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "pr_number_mismatch", message: expect.stringContaining(says) });
    expect([puts, reads]).toEqual([[], 0]);
    expect(await rowOf(id)).toEqual(before);
  });

  it.each(LOCKS)("the PR number changes while $lock reads the head: 409, and no lock is taken for the stale pair", async ({ take }) => {
    let holderBefore: string | null = null;
    duringHeadRead = async () => {
      const row = await db.task.findFirstOrThrow({ where: { projectId } });
      holderBefore = row.reviewClaimedByUserId;
      await setPr(row.id, 2);
    };
    const { id, res } = await take();
    expect(res.status).toBe(409);
    const row = await rowOf(id);
    expect(row.reviewClaimedByUserId).toBe(holderBefore);
    expect(row.reviewedHeadSha).not.toBe(HEAD);
  });
  it.each(APPROVALS)("the PR number changes while an approval by $approval reads the head: 409, and nothing is approved", async ({ approve }) => {
    await noLockProject();
    const id = await seedUnlocked();
    duringHeadRead = () => setPr(id, 2);
    expect((await approve(author, id)).status).toBe(409);
    expect(await rowOf(id)).toMatchObject({ status: "review", ...PIN_CLEARED });
  });

  it("the PR number changes while a work finish into the terminal state reads the head: 409, and the task stays in work", async () => {
    const id = await seedWithoutReviewState();
    duringHeadRead = () => setPr(id, 2);
    expect((await post(author, `/tasks/${id}/finish`, {})).status).toBe(409);
    expect(await rowOf(id)).toMatchObject({ status: "in_progress", ...PIN_CLEARED });
  });

  const RECORDS = [
    { record: "a reviewed head", pin: { reviewedPrNumber: 1, reviewedHeadSha: HEAD, reviewPinnedAt: new Date(0) }, sent: { prNumber: 1, sha: HEAD } },
    { record: "a record without a head", pin: { reviewedPrNumber: 1, reviewedHeadSha: null, reviewPinnedAt: new Date(0) }, sent: { prNumber: 1 } },
    { record: "no record", pin: PIN_CLEARED, sent: { prNumber: 1 } },
  ];
  it.each(MERGE_ROUTES.flatMap((route) => RECORDS.map((record) => ({ ...route, ...record }))))(
    "a repeat on a finished task with $record succeeds and keeps its terminal state and merge commit: $route",
    async ({ merge, pin, sent }) => {
      // The second terminal state of its workflow, and a head that moved since.
      const id = await seedWithoutReviewState({ status: "archived", claimedByUserId: null, claimedAt: null, autoMergeSha: MERGE_COMMIT, ...pin });
      merged.add(1);
      heads[1] = PUSHED;

      const res = await merge(id, 1);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ merged: true, sha: MERGE_COMMIT });
      expect(puts).toEqual([sent]);
      expect(await rowOf(id)).toMatchObject({ status: "archived", autoMergeSha: MERGE_COMMIT, ...NO_RESERVATION });
    },
  );

  const STILL_UNKNOWN = [
    { task: "a task in review with a recorded merge", row: { autoMergeSha: MERGE_COMMIT } },
    { task: "a finished task without a recorded merge", row: { status: "done", ...unlocked, claimedByUserId: null, claimedAt: null, workActors: ["user:someone-else"] } },
  ];
  it.each(MERGE_ROUTES.flatMap((route) => STILL_UNKNOWN.map((task) => ({ ...route, ...task }))))(
    "an unknown reviewed head still refuses $task: $route",
    async ({ merge, row }) => {
      const id = await seedReviewTask({ reviewedPrNumber: 1, reviewedHeadSha: null, reviewPinnedAt: new Date(0), ...row });
      const res = await merge(id, 1);
      expect([res.status, await errorOf(res)]).toEqual([409, "reviewed_head_unknown"]);
      expect(puts).toEqual([]);
    },
  );

  /** A row that still carries the merge of its first pull request and now names a second one, whose head cannot be read. */
  const EARLIER_MERGE = { prNumber: 2, prUrl: "https://github.com/acme/thing/pull/2", autoMergeSha: MERGE_COMMIT };
  const RECORDERS = [
    ...LOCKS.map(({ lock, take }) => ({
      writer: `the review lock of ${lock}`,
      record: async () => {
        const { id, res } = await take(EARLIER_MERGE);
        expect(res.status).toBe(200);
        const holder = lock === "/admin-reassign" ? reviewer2 : reviewer;
        expect((await post(holder, `/tasks/${id}/review`, { action: "approve" })).status).toBe(200);
        return id;
      },
    })),
    ...APPROVALS.map(({ approval, approve }) => ({
      writer: `an approval by ${approval}`,
      record: async () => {
        await noLockProject();
        const id = await seedUnlocked(EARLIER_MERGE);
        expect((await approve(author, id)).status).toBe(200);
        return id;
      },
    })),
    {
      writer: "a work finish into the terminal state",
      record: async () => {
        const id = await seedWithoutReviewState(EARLIER_MERGE);
        expect((await post(author, `/tasks/${id}/finish`, {})).status).toBe(200);
        return id;
      },
    },
  ];
  it.each(MERGE_ROUTES.flatMap((route) => RECORDERS.map((recorder) => ({ ...route, ...recorder }))))(
    "a new record by $writer drops the recorded merge of an earlier pull request: $route refuses the unknown head",
    async ({ merge, record }) => {
      delete heads[2];
      const id = await record();
      expect(await rowOf(id)).toMatchObject({ status: "done", reviewedPrNumber: 2, reviewedHeadSha: null, autoMergeSha: null });
      const res = await merge(id, 2);
      expect([res.status, await errorOf(res)]).toEqual([409, "reviewed_head_unknown"]);
      expect(puts).toEqual([]);
    },
  );

  it.each(MERGE_ROUTES)(
    "a workflow edit makes the finished state non-terminal and a second pull request is approved with an unknown head: $route refuses",
    async ({ merge }) => {
      await noLockProject();
      const open = { name: "open", label: "Open", terminal: false };
      const workflow = await db.workflow.create({
        data: { projectId, name: "Ships", definition: { initialState: "open", states: [open, { name: "done", label: "Done", terminal: true }], transitions: [{ from: "open", to: "done" }] } },
      });
      const id = await seedTask({ status: "done", workflowId: workflow.id, ...PR_FIELDS, reviewedPrNumber: 1, reviewedHeadSha: HEAD, reviewPinnedAt: new Date(0), autoMergeSha: MERGE_COMMIT });
      const edited = await makeApp(admin, workflowRouter).request(`/workflows/${workflow.id}`, {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          definition: {
            initialState: "open",
            states: [open, { name: "done", label: "Done", terminal: false }, { name: "shipped", label: "Shipped", terminal: true }],
            transitions: [{ from: "open", to: "done" }, { from: "done", to: "shipped" }],
          },
        }),
      });
      expect(edited.status).toBe(200);
      await db.task.update({ where: { id }, data: { prNumber: 2, prUrl: EARLIER_MERGE.prUrl } });
      delete heads[2];
      expect((await send(admin, "PATCH", `/tasks/${id}`, { status: "shipped" })).status).toBe(200);

      const res = await merge(id, 2);

      expect([res.status, await errorOf(res)]).toEqual([409, "reviewed_head_unknown"]);
      expect(puts).toEqual([]);
    },
  );

  it("a finished merge repeats as a success, and is refused once the task names another pull request", async () => {
    const { id } = await LOCKS[1]!.take();
    expect((await post(agent, `/tasks/${id}/merge`)).status).toBe(200);
    for (const { merge } of MERGE_ROUTES) expect((await merge(id, 1)).status).toBe(200);
    puts = [];
    await setPr(id, 2);
    for (const { merge } of MERGE_ROUTES) {
      const res = await merge(id, 2);
      expect([res.status, await errorOf(res)]).toEqual([409, "reviewed_pr_changed"]);
    }
    expect(puts).toEqual([]);
  });

  it("/finish with autoMerge by the lock holder is bound to the pin of the lock", async () => {
    const { id } = await LOCKS[1]!.take();
    heads[1] = PUSHED;
    const res = await post(reviewer, `/tasks/${id}/finish`, { outcome: "approve", autoMerge: true });
    expect([res.status, await errorOf(res)]).toEqual([409, "reviewed_head_changed"]);
    expect((await rowOf(id)).status).toBe("review");
  });
  const ONE_STEP = [
    { form: "self-approve", seed: async (stale: object) => { await noLockProject(); return seedReviewTask({ ...unlocked, ...stale }); }, body: { outcome: "approve", autoMerge: true } },
    { form: "work finish", seed: async (stale: object) => { await autonomousProject(); return seedTask({ status: "in_progress", claimedByUserId: authorId, claimedAt: new Date(), ...PR_FIELDS, ...stale }); }, body: { autoMerge: true } },
  ];
  it.each(ONE_STEP)("/finish with autoMerge ($form) approves and merges in one step and stores what it merged", async ({ seed, body }) => {
    const id = await seed({ reviewedPrNumber: 2, reviewedHeadSha: PUSHED, reviewPinnedAt: new Date(0) });
    expect((await post(author, `/tasks/${id}/finish`, body)).status).toBe(200);
    expect(puts).toEqual([{ prNumber: 1 }]);
    expect(await rowOf(id)).toMatchObject({ status: "done", reviewedPrNumber: 1, reviewedHeadSha: HEAD, autoMergeSha: MERGE_COMMIT });
    expect((await post(agent, `/tasks/${id}/merge`)).status).toBe(200);
  });
  it.each([
    { form: "self-approve", seed: async () => { await noLockProject(); return seedUnlocked(); }, body: { outcome: "approve" } },
    { form: "work finish", seed: () => seedWithoutReviewState(), body: {} },
  ])("/finish without a merge ($form) records that the head cannot be read, and the merge is refused", async ({ seed, body }) => {
    const id = await seed();
    delete heads[1];
    expect((await post(author, `/tasks/${id}/finish`, body)).status).toBe(200);
    expect(await rowOf(id)).toMatchObject({ status: "done", reviewedPrNumber: 1, reviewedHeadSha: null, reviewPinnedAt: expect.any(Date) });
    const res = await post(agent, `/tasks/${id}/merge`);
    expect([res.status, await errorOf(res)]).toEqual([409, "reviewed_head_unknown"]);
    expect(puts).toEqual([]);
  });
  it.each([
    ...ONE_STEP.map((row) => ({ ...row, earlier: {}, sent: [{ prNumber: 1 }] })),
    { ...ONE_STEP[1]!, form: "work finish that records an earlier autoMerge", earlier: { autoMergeSha: "cafebabe" }, sent: [] },
  ])("/finish with autoMerge ($form) keeps the pull request number when the head cannot be read after the merge", async ({ seed, body, earlier, sent }) => {
    const id = await seed({ reviewedPrNumber: 2, reviewedHeadSha: PUSHED, reviewPinnedAt: new Date(0), ...earlier });
    merged = new Set(sent.length ? [] : [1]);
    if (!sent.length) {
      // The merge check, mocked in this file, has just read the merged pull request.
      commits[1] = "cafebabe";
      await fetchPullRequest("acme", "thing", 1, delegated);
    }
    delete heads[1];
    expect((await post(author, `/tasks/${id}/finish`, body)).status).toBe(200);
    expect(puts).toEqual(sent);
    const recorded = (earlier as { autoMergeSha?: string }).autoMergeSha ?? MERGE_COMMIT;
    expect(await rowOf(id)).toMatchObject({ status: "done", reviewedPrNumber: 1, reviewedHeadSha: null, reviewPinnedAt: expect.any(Date), autoMergeSha: recorded });
    merged.add(1);
    for (const { merge } of MERGE_ROUTES) expect((await merge(id, 1)).status).toBe(200);
    expect(await rowOf(id)).toMatchObject({ status: "done", autoMergeSha: MERGE_COMMIT });
    await setPr(id, 2);
    puts = [];
    for (const { merge } of MERGE_ROUTES) {
      const res = await merge(id, 2);
      expect([res.status, await errorOf(res)]).toEqual([409, "reviewed_pr_changed"]);
    }
    expect(puts).toEqual([]);
  });

  it.each([
    ...MERGE_ROUTES.map(({ route, merge }) => ({ call: route, seed: async () => (await LOCKS[1]!.take()).id, run: (id: string) => merge(id, 1) })),
    ...ONE_STEP.map(({ form, seed, body }) => ({ call: `/finish with autoMerge (${form})`, seed: () => seed({}), run: (id: string) => post(author, `/tasks/${id}/finish`, body) })),
  ])("a merge whose task write was lost is recorded by its repeat: $call", async ({ seed, run }) => {
    const id = await seed();
    // Another writer moves the row on while GitHub merges.
    duringMerge = () => db.task.update({ where: { id }, data: { statusVersion: { increment: 1 } } });
    const lost = await run(id);
    expect([lost.status, await errorOf(lost)]).toEqual([409, "merged_but_status_changed"]);
    expect((await rowOf(id)).autoMergeSha).toBeNull();

    const repeat = await run(id);

    expect(repeat.status).toBe(200);
    expect(await rowOf(id)).toMatchObject({ status: "done", autoMergeSha: MERGE_COMMIT, ...NO_RESERVATION });
  });
});

// ---------------------------------------------------------------------------
// The raw statements bind their timestamps independent of the session time
// zone of the connection. Prisma's own reads and writes treat the
// timestamp(3) columns as UTC; a Date bound raw is converted by the session
// zone, so a connection set to another zone shifts the lease by the offset.
// ---------------------------------------------------------------------------

describe.each(["America/Los_Angeles", "Pacific/Kiritimati", "Europe/Berlin"])("on a connection whose session time zone is %s", (zone) => {
  let tzClient: PrismaClient;
  let appDb: PrismaClient | undefined;

  beforeEach(async () => {
    // One connection, so the SET holds for every statement of the test.
    tzClient = store.connect(1);
    await tzClient.$executeRawUnsafe(`SET TIME ZONE '${zone}'`);
    appDb = shared.db;
    shared.db = tzClient;
  });
  afterEach(async () => {
    shared.db = appDb;
    await tzClient.$disconnect();
  });

  it("reserve, a writer gets 409 merge_in_progress, and the post-merge write lands and clears the reservation", async () => {
    const taskId = await seedReviewTask();
    let during: ReservationColumns | null = null;
    let writerStatus = 0;
    let writerError: string | undefined;
    github.insideMerge = async () => {
      during = await reservationOf(taskId);
      const writer = await post(reviewer, `/tasks/${taskId}/review/release`);
      writerStatus = writer.status;
      writerError = ((await writer.json()) as { error?: string }).error;
    };

    const res = await post(reviewer, `/tasks/${taskId}/merge`);

    expect(res.status).toBe(200);
    // The stored lease start is the real instant, not shifted by the zone offset.
    expect(Math.abs(Date.now() - during!.mergeReservedAt!.getTime())).toBeLessThan(60_000);
    expect(writerStatus).toBe(409);
    expect(writerError).toBe("merge_in_progress");
    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(row.status).toBe("done");
    expect(row).toMatchObject(NO_RESERVATION);
    expect(releases.found).toEqual([0]);
  });

  it("the release of a reservation that was not cleared by the post-merge write finds it by its lease start", async () => {
    const taskId = await seedReviewTask();
    const read = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    const outcome = await reserveTaskForMerge(tzClient, read, reviewer);
    if (!outcome.ok) throw new Error("setup: the reservation should have been taken");
    const stored = await reservationOf(taskId);
    expect(stored.mergeReservedAt?.getTime()).toBe(outcome.reservation.at.getTime());

    expect(await releaseMergeReservation(tzClient, taskId, outcome.reservation)).toBe(1);

    expect(await reservationOf(taskId)).toMatchObject(NO_RESERVATION);
  });

  it("the lease check of the take reads the stored lease start as the same instant: a live reservation is not taken over", async () => {
    const taskId = await seedReviewTask();
    const read = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect((await reserveTaskForMerge(tzClient, read, reviewer)).ok).toBe(true);

    const second = await reserveTaskForMerge(tzClient, read, reviewer2);

    expect(second).toMatchObject({ ok: false, reason: "merge_in_progress" });
  });
});
