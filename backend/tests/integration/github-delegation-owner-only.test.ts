/**
 * Which stored GitHub token the PR routes send, through the real project, task
 * and GitHub routers against a real Postgres: only the one of the acting user,
 * or for an agent token the one of the user who created it. A teammate's
 * consent does not stand in for a missing own consent.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Actor } from "../../src/types/auth.js";
import type { AppVariables } from "../../src/types/hono.js";
import { groundingPostgres } from "../helpers/grounding-postgres.js";

const shared = vi.hoisted(() => ({ db: undefined as PrismaClient | undefined }));
vi.mock("../../src/lib/prisma.js", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_t, key) => {
        const v = Reflect.get(shared.db!, key);
        return typeof v === "function" ? v.bind(shared.db) : v;
      },
    },
  ),
}));

import { githubRouter } from "../../src/routes/github.js";
import { projectRouter } from "../../src/routes/projects.js";
import { taskRouter } from "../../src/routes/tasks.js";
import { encryptGithubToken } from "../../src/services/github-token-crypto.js";

const REPO = { owner: "acme", repo: "widgets" };
const PR_NUMBER = 7;
const SCOPES = [
  "tasks:create",
  "tasks:update",
  "tasks:transition",
  "tasks:comment",
  "github:pr_create",
  "github:pr_merge",
];

let store: Awaited<ReturnType<typeof groundingPostgres>>;
let db: PrismaClient;
beforeAll(async () => {
  store = await groundingPostgres();
  db = store.connect(5);
  shared.db = db;
}, 60000);
afterAll(async () => {
  if (store) await store.close();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

interface Sent {
  method: string;
  path: string;
  authorization: string | undefined;
}

/** A GitHub that accepts everything, so only the route under test can refuse. */
function stubGithub(): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: { method?: string; headers?: Record<string, string> }) => {
    const url = new URL(input);
    if (url.host !== "api.github.com") throw new Error(`unexpected host ${url.host}`);
    const method = init?.method ?? "GET";
    sent.push({ method, path: url.pathname, authorization: init?.headers?.Authorization });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const prUrl = `https://github.com/${REPO.owner}/${REPO.repo}/pull/${PR_NUMBER}`;
    if (method === "POST" && url.pathname.endsWith("/pulls")) return json(201, { number: PR_NUMBER, html_url: prUrl, title: "t" });
    if (method === "POST" && url.pathname.endsWith("/comments")) return json(201, { id: 1, html_url: prUrl, body: "b" });
    if (method === "PUT" && url.pathname.endsWith("/merge")) return json(200, { merged: true, sha: "a".repeat(40) });
    if (method === "GET") return json(200, {});
    return json(404, { message: "not stubbed" });
  });
  return sent;
}

let app: Hono<{ Variables: AppVariables }>;
let actor: Actor;
beforeAll(() => {
  app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    c.set("groundingRemoteTargetGuard", null);
    await next();
  });
  app.route("/", projectRouter);
  app.route("/", taskRouter);
  app.route("/github", githubRouter);
});

async function post(path: string, body: unknown) {
  const res = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function seedUser(token: string, consent: boolean) {
  const id = randomUUID();
  await db.user.create({
    data: {
      id,
      login: `u-${id}`,
      githubAccessToken: encryptGithubToken(token),
      githubConnectedAt: new Date(),
      allowAgentPrCreate: consent,
      allowAgentPrMerge: consent,
      allowAgentPrComment: consent,
    },
  });
  return id;
}

type Who = "session" | "own agent token" | "teammate's agent token";

/**
 * A team of a consenting admin (the teammate) and a member. The member links a
 * project to a repository they can read and adds a task to it, both through
 * the routes.
 */
async function fixture(memberConsent: boolean, who: Who) {
  const teamId = randomUUID();
  await db.team.create({ data: { id: teamId, name: `t-${teamId}`, slug: `t-${teamId}` } });
  const teammate = await seedUser("gho_teammate", true);
  const member = await seedUser("gho_member", memberConsent);
  await db.teamMember.create({ data: { teamId, userId: teammate, role: "ADMIN" } });
  await db.teamMember.create({ data: { teamId, userId: member, role: "HUMAN_MEMBER" } });

  const sent = stubGithub();
  actor = { type: "human", userId: member };
  const project = await post("/projects", { name: "p", slug: "p", teamId, githubRepo: `${REPO.owner}/${REPO.repo}` });
  expect(project.status).toBe(201);
  const task = await post(`/projects/${project.body.project.id}/tasks`, { title: "t" });
  expect(task.status).toBe(201);
  const taskId = task.body.task.id as string;

  if (who !== "session") {
    const userId = who === "own agent token" ? member : teammate;
    const tokenId = randomUUID();
    await db.agentToken.create({ data: { id: tokenId, teamId, createdById: userId, name: "a", tokenHash: tokenId, scopes: SCOPES } });
    actor = { type: "agent", tokenId, teamId, userId, scopes: SCOPES };
  }
  // Drop the setup traffic (the repository check of the project create).
  sent.length = 0;
  return { taskId, sent };
}

type Action = "PR create" | "PR comment" | "task merge" | "PR merge";

async function run(action: Action, taskId: string, repo = REPO) {
  if (action === "PR create") {
    // The create route takes the holder of the work claim only.
    const claimedByAgentId = actor.type === "agent" ? actor.tokenId : null;
    await db.task.update({ where: { id: taskId }, data: { status: "in_progress", claimedByAgentId } });
    return post("/github/pull-requests", { taskId, ...repo, head: "feat/x", title: "t" });
  }
  if (action === "PR comment") return post(`/github/pull-requests/${PR_NUMBER}/comments`, { taskId, ...repo, body: "b" });
  await db.task.update({ where: { id: taskId }, data: { status: "review", prNumber: PR_NUMBER } });
  if (action === "task merge") return post(`/tasks/${taskId}/merge`, {});
  return post(`/github/pull-requests/${PR_NUMBER}/merge`, { taskId, ...REPO });
}

// The `/github/pull-requests*` routes take agent tokens only, so a session
// reaches GitHub through the task merge.
describe("a member without own consent", () => {
  it.each<[Who, Action, string]>([
    ["session", "task merge", "no_delegation"],
    ["own agent token", "PR create", "forbidden"],
    ["own agent token", "PR comment", "forbidden"],
    ["own agent token", "task merge", "no_delegation"],
    ["own agent token", "PR merge", "no_delegation"],
  ])("is refused: %s, %s", async (who, action, error) => {
    const { taskId, sent } = await fixture(false, who);
    const res = await run(action, taskId);
    const sentWith = sent.map((s) => s.authorization);
    expect({ status: res.status, error: res.body.error, sentWith }).toEqual({ status: 403, error, sentWith: [] });
  });

  it("is told that a GitHub gate needs their own consent, and nothing is sent", async () => {
    const { taskId, sent } = await fixture(false, "own agent token");
    // The token holds the review lock, so only the gates can refuse the move.
    const reviewClaimedByAgentId = actor.type === "agent" ? actor.tokenId : null;
    const task = await db.task.update({ where: { id: taskId }, data: { status: "review", prNumber: PR_NUMBER, reviewClaimedByAgentId } });
    const definition = {
      states: [
        { name: "review", label: "Review", terminal: false },
        { name: "done", label: "Done", terminal: true },
      ],
      transitions: [{ from: "review", to: "done", requires: ["ciGreen", "prMerged"] }],
    };
    await db.workflow.create({ data: { projectId: task.projectId, name: "w", isDefault: true, definition } });
    const res = await post(`/tasks/${taskId}/transition`, { status: "done" });
    expect({ status: res.status, error: res.body.error, sent }).toEqual({ status: 422, error: "precondition_failed", sent: [] });
    const hint =
      "The check runs only when the acting user (for an agent token, its creator) is a team member with GitHub connected and 'Allow agents to create PRs on my behalf' enabled under Settings.";
    const failed = res.body.failed as { rule: string; message: string }[];
    expect(failed.map((f) => [f.rule, f.message.includes(hint)])).toEqual([
      ["ciGreen", true],
      ["prMerged", true],
    ]);
  });

  it.each<[Action]>([["PR create"], ["PR comment"]])(
    "is refused: own agent token, %s on a deliverable repository other than the project's",
    async (action) => {
      const { taskId, sent } = await fixture(false, "own agent token");
      await db.task.update({ where: { id: taskId }, data: { deliverableRepo: "acme/elsewhere" } });
      const res = await run(action, taskId, { owner: "acme", repo: "elsewhere" });
      const sentWith = sent.map((s) => s.authorization);
      expect({ status: res.status, error: res.body.error, sentWith }).toEqual({ status: 403, error: "forbidden", sentWith: [] });
    },
  );
});

describe("a consenting actor", () => {
  it.each<[boolean, Who, Action, string]>([
    [true, "session", "task merge", "gho_member"],
    [true, "own agent token", "PR create", "gho_member"],
    [true, "own agent token", "PR comment", "gho_member"],
    [true, "own agent token", "task merge", "gho_member"],
    [true, "own agent token", "PR merge", "gho_member"],
    [false, "teammate's agent token", "PR create", "gho_teammate"],
    [false, "teammate's agent token", "PR comment", "gho_teammate"],
    [false, "teammate's agent token", "task merge", "gho_teammate"],
    [false, "teammate's agent token", "PR merge", "gho_teammate"],
  ])("member consent %s, %s, %s sends %s", async (memberConsent, who, action, token) => {
    const { taskId, sent } = await fixture(memberConsent, who);
    const res = await run(action, taskId);
    expect(res.status).toBe(action === "PR create" || action === "PR comment" ? 201 : 200);
    expect(sent.map((s) => s.authorization)).toEqual([`Bearer ${token}`]);
  });
});
