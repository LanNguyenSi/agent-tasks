/**
 * Integration tests for the invite-endpoint surface introduced in Task 4
 * of the per-project sharing cluster.
 *
 * Covers the security-relevant edge cases: privilege escalation on
 * PROJECT_ADMIN minting, double-accept replay, expired/consumed token
 * paths, self-removal, and audit-log emission. Prisma is mocked so the
 * suite stays fast and the tests pin the route-handler contract rather
 * than the storage layer.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";

const prismaMocks = vi.hoisted(() => ({
  projectFindUnique: vi.fn(),
  projectFindMany: vi.fn(),
  projectUpdate: vi.fn(),
  projectInviteCreate: vi.fn(),
  projectInviteFindUnique: vi.fn(),
  projectInviteFindMany: vi.fn(),
  projectInviteUpdate: vi.fn(),
  projectMemberFindUnique: vi.fn(),
  projectMemberFindMany: vi.fn(),
  projectMemberCreate: vi.fn(),
  projectMemberDelete: vi.fn(),
  teamMemberFindMany: vi.fn(),
  taskUpdateMany: vi.fn(),
  taskCount: vi.fn(),
  $transaction: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    project: {
      findUnique: prismaMocks.projectFindUnique,
      findMany: prismaMocks.projectFindMany,
      update: prismaMocks.projectUpdate,
    },
    projectInvite: {
      create: prismaMocks.projectInviteCreate,
      findUnique: prismaMocks.projectInviteFindUnique,
      findMany: prismaMocks.projectInviteFindMany,
      update: prismaMocks.projectInviteUpdate,
    },
    projectMember: {
      findUnique: prismaMocks.projectMemberFindUnique,
      findMany: prismaMocks.projectMemberFindMany,
      create: prismaMocks.projectMemberCreate,
      delete: prismaMocks.projectMemberDelete,
    },
    teamMember: { findMany: prismaMocks.teamMemberFindMany },
    task: { updateMany: prismaMocks.taskUpdateMany },
    $transaction: prismaMocks.$transaction,
  },
}));

const teamAccessMocks = vi.hoisted(() => ({
  isProjectAdmin: vi.fn(),
  hasProjectAccess: vi.fn(),
}));

vi.mock("../../src/services/team-access.js", () => ({
  isProjectAdmin: teamAccessMocks.isProjectAdmin,
  // The shared invite right asks for the ADMIN role through hasProjectRole; the
  // fixtures here steer both with the one isProjectAdmin mock.
  hasProjectRole: (actor: unknown, projectId: string) => teamAccessMocks.isProjectAdmin(actor, projectId),
  hasProjectAccess: teamAccessMocks.hasProjectAccess,
}));

const repoMocks = vi.hoisted(() => ({
  getUserRoleInTeam: vi.fn(),
}));

vi.mock("../../src/repositories/team-repository.js", () => ({
  getUserRoleInTeam: repoMocks.getUserRoleInTeam,
}));

// The lists mark links whose creator lost the right as expired; their role
// lookups are covered against the real database (team-invites-db.test.ts), the
// HTTP-contract fixtures here keep every open link open.
vi.mock("../../src/services/project-invite-right.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/project-invite-right.js")>()),
  linksWithoutRight: async () => new Set<string>(),
}));

const auditMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../../src/services/audit.js", () => ({
  logAuditEvent: auditMock,
}));

// Route unit tests deliberately isolate the writer callback. PostgreSQL lock,
// reservation, and invalidation behavior is exercised by the mounted C08
// integration suite; this shim keeps the older HTTP-contract fixtures narrow.
// The tasks the claim-release write is scoped to: the write must release every
// one of them (a task a merge holds matches no row and refuses the removal), so
// each test sizes this list like the count its updateMany answers.
const lockedTasks = vi.hoisted(() => ({ list: [{ id: "task-1" }] as Array<{ id: string }> }));
vi.mock("../../src/services/grounding-context-mutation.js", () => ({
  mutateGroundingContext: async (_client: unknown, input: { mutate: (db: unknown, tasks: Array<{ id: string }>) => Promise<unknown> }) =>
    input.mutate({ projectMember: { findUnique: prismaMocks.projectMemberFindUnique, delete: prismaMocks.projectMemberDelete }, task: { updateMany: prismaMocks.taskUpdateMany, count: prismaMocks.taskCount } }, lockedTasks.list),
}));

import {
  projectInviteAdminRouter,
  inviteAcceptRouter,
  sharesAdminRouter,
} from "../../src/routes/invites.js";

const PROJECT_ID = "00000000-0000-0000-0000-000000000001";
const ADMIN: Actor = { type: "human", userId: "admin-1" };
const OTHER_USER: Actor = { type: "human", userId: "user-2" };

function makeAdminApp(actor: Actor) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/", projectInviteAdminRouter);
  return app;
}

function makeAcceptApp(actor: Actor) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/", inviteAcceptRouter);
  return app;
}

function makeSharesAdminApp(actor: Actor) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/", sharesAdminRouter);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  lockedTasks.list = [{ id: "task-1" }];
  // Every selected task could be written: none is held by a merge.
  prismaMocks.taskCount.mockImplementation(async () => lockedTasks.list.length);
  prismaMocks.projectFindUnique.mockResolvedValue({
    id: PROJECT_ID,
    teamId: "team-A",
    name: "Test",
  });
  teamAccessMocks.isProjectAdmin.mockResolvedValue(true);
  teamAccessMocks.hasProjectAccess.mockResolvedValue(false);
  repoMocks.getUserRoleInTeam.mockResolvedValue("ADMIN");
});

describe("POST /projects/:id/invites", () => {
  it("creates an invite and returns the plainToken exactly once", async () => {
    prismaMocks.projectInviteCreate.mockResolvedValue({
      id: "inv-1",
      projectId: PROJECT_ID,
      role: "PROJECT_CONTRIBUTOR",
      createdById: ADMIN.userId,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      consumedAt: null,
      consumedById: null,
      createdAt: new Date(),
    });

    const res = await makeAdminApp(ADMIN).request(`/projects/${PROJECT_ID}/invites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "PROJECT_CONTRIBUTOR" }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { invite: { id: string }; plainToken: string };
    expect(body.invite.id).toBe("inv-1");
    expect(body.plainToken).toMatch(/^inv_[0-9a-f]+$/);
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: "project.invite_created" }));
  });

  it("rejects PROJECT_ADMIN minting from a non-team-ADMIN (privilege escalation guard)", async () => {
    repoMocks.getUserRoleInTeam.mockResolvedValue("HUMAN_MEMBER");

    const res = await makeAdminApp(ADMIN).request(`/projects/${PROJECT_ID}/invites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "PROJECT_ADMIN" }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toMatch(/team admin/i);
    expect(prismaMocks.projectInviteCreate).not.toHaveBeenCalled();
  });

  it("403s when the caller is not project-admin", async () => {
    teamAccessMocks.isProjectAdmin.mockResolvedValue(false);
    const res = await makeAdminApp(ADMIN).request(`/projects/${PROJECT_ID}/invites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "PROJECT_CONTRIBUTOR" }),
    });
    expect(res.status).toBe(403);
  });
});

describe("GET /projects/:id/invites", () => {
  it("lists invites with status markers", async () => {
    const past = new Date(Date.now() - 1000);
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    prismaMocks.projectInviteFindMany.mockResolvedValue([
      { id: "i-pending", projectId: PROJECT_ID, role: "PROJECT_VIEWER", createdById: "u", expiresAt: future, consumedAt: null, consumedById: null, createdAt: new Date() },
      { id: "i-expired", projectId: PROJECT_ID, role: "PROJECT_VIEWER", createdById: "u", expiresAt: past, consumedAt: null, consumedById: null, createdAt: new Date() },
      { id: "i-consumed", projectId: PROJECT_ID, role: "PROJECT_VIEWER", createdById: "u", expiresAt: future, consumedAt: new Date(), consumedById: "u2", createdAt: new Date() },
    ]);

    const res = await makeAdminApp(ADMIN).request(`/projects/${PROJECT_ID}/invites`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { invites: Array<{ id: string; status: string }> };
    expect(body.invites.find((i) => i.id === "i-pending")?.status).toBe("pending");
    expect(body.invites.find((i) => i.id === "i-expired")?.status).toBe("expired");
    expect(body.invites.find((i) => i.id === "i-consumed")?.status).toBe("consumed");
  });
});

describe("DELETE /projects/:id/invites/:inviteId", () => {
  it("revokes a pending invite by setting expiresAt to now", async () => {
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    prismaMocks.projectInviteFindUnique.mockResolvedValue({
      id: "inv-1",
      projectId: PROJECT_ID,
      consumedAt: null,
      expiresAt: future,
    });

    const res = await makeAdminApp(ADMIN).request(
      `/projects/${PROJECT_ID}/invites/inv-1`,
      { method: "DELETE" },
    );
    expect(res.status).toBe(200);
    expect(prismaMocks.projectInviteUpdate).toHaveBeenCalled();
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: "project.invite_revoked" }));
  });

  it("404s when the invite belongs to a different project", async () => {
    prismaMocks.projectInviteFindUnique.mockResolvedValue({
      id: "inv-x",
      projectId: "OTHER_PROJECT",
      consumedAt: null,
      expiresAt: new Date(Date.now() + 1000),
    });
    const res = await makeAdminApp(ADMIN).request(
      `/projects/${PROJECT_ID}/invites/inv-x`,
      { method: "DELETE" },
    );
    expect(res.status).toBe(404);
  });
});

describe("POST /preview", () => {
  it("returns preview for a valid pending token", async () => {
    prismaMocks.projectInviteFindUnique.mockResolvedValue({
      id: "i-ok",
      role: "PROJECT_CONTRIBUTOR",
      consumedAt: null,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      project: { id: PROJECT_ID, name: "Test", slug: "test", teamId: "team-A" },
      createdBy: { login: "owner-login" },
    });

    const res = await makeAcceptApp(ADMIN).request("/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "inv_abcdef" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { preview: { ownerLogin: string; role: string } };
    expect(body.preview.ownerLogin).toBe("owner-login");
    expect(body.preview.role).toBe("PROJECT_CONTRIBUTOR");
  });

  it("400s on consumed token", async () => {
    prismaMocks.projectInviteFindUnique.mockResolvedValue({
      id: "i-c",
      role: "PROJECT_VIEWER",
      consumedAt: new Date(),
      expiresAt: new Date(Date.now() + 1000),
      project: { id: PROJECT_ID, name: "T", slug: "t", teamId: "team-A" },
      createdBy: { login: "x" },
    });
    const res = await makeAcceptApp(ADMIN).request("/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "inv_c" }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("consumed");
  });

  it("400s on expired token", async () => {
    prismaMocks.projectInviteFindUnique.mockResolvedValue({
      id: "i-e",
      role: "PROJECT_VIEWER",
      consumedAt: null,
      expiresAt: new Date(Date.now() - 1000),
      project: { id: PROJECT_ID, name: "T", slug: "t", teamId: "team-A" },
      createdBy: { login: "x" },
    });
    const res = await makeAcceptApp(ADMIN).request("/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "inv_e" }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("expired");
  });

  it("400s on unknown token", async () => {
    prismaMocks.projectInviteFindUnique.mockResolvedValue(null);
    const res = await makeAcceptApp(ADMIN).request("/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "inv_unknown" }),
    });
    expect(res.status).toBe(400);
  });
});

describe("POST /accept", () => {
  it("creates a ProjectMember and consumes the invite in a transaction", async () => {
    prismaMocks.projectInviteFindUnique.mockResolvedValue({
      id: "i-1",
      projectId: PROJECT_ID,
      role: "PROJECT_VIEWER",
      createdById: "owner",
      consumedAt: null,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    prismaMocks.$transaction.mockResolvedValue([{}, {}]);
    // Default for non-flip tests: project was already non-solo.
    prismaMocks.projectFindUnique.mockResolvedValue({
      soloMode: false,
      _count: { projectMembers: 5 },
    });

    const res = await makeAcceptApp(OTHER_USER).request("/accept", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "inv_x" }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { soloModeChanged: boolean };
    expect(body.soloModeChanged).toBe(false);
    expect(prismaMocks.$transaction).toHaveBeenCalled();
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: "project.invite_consumed" }));
    expect(prismaMocks.projectUpdate).not.toHaveBeenCalled();
  });

  it("flips soloMode off when the first ProjectMember accepts", async () => {
    prismaMocks.projectInviteFindUnique.mockResolvedValue({
      id: "i-flip",
      projectId: PROJECT_ID,
      role: "PROJECT_CONTRIBUTOR",
      createdById: "owner",
      consumedAt: null,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    prismaMocks.$transaction.mockResolvedValue([{}, {}]);
    // After the transaction the count is exactly 1 (the first member
    // just got created); soloMode was true.
    prismaMocks.projectFindUnique.mockResolvedValue({
      soloMode: true,
      _count: { projectMembers: 1 },
    });
    prismaMocks.projectUpdate.mockResolvedValue({});

    const res = await makeAcceptApp(OTHER_USER).request("/accept", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "inv_flip" }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { soloModeChanged: boolean };
    expect(body.soloModeChanged).toBe(true);
    expect(prismaMocks.projectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          soloMode: false,
          requireDistinctReviewer: true,
          governanceMode: "REQUIRES_DISTINCT_REVIEWER",
        }),
      }),
    );
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "project.solo_mode_disabled_by_share" }),
    );
  });

  it("does NOT flip soloMode on subsequent invites (idempotent)", async () => {
    prismaMocks.projectInviteFindUnique.mockResolvedValue({
      id: "i-2nd",
      projectId: PROJECT_ID,
      role: "PROJECT_VIEWER",
      createdById: "owner",
      consumedAt: null,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    prismaMocks.$transaction.mockResolvedValue([{}, {}]);
    // Second member joins; soloMode was already turned off by the first.
    prismaMocks.projectFindUnique.mockResolvedValue({
      soloMode: false,
      _count: { projectMembers: 2 },
    });

    const res = await makeAcceptApp(OTHER_USER).request("/accept", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "inv_2nd" }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { soloModeChanged: boolean };
    expect(body.soloModeChanged).toBe(false);
    expect(prismaMocks.projectUpdate).not.toHaveBeenCalled();
  });

  it("409s when the user already has access", async () => {
    prismaMocks.projectInviteFindUnique.mockResolvedValue({
      id: "i-2",
      projectId: PROJECT_ID,
      role: "PROJECT_VIEWER",
      createdById: "owner",
      consumedAt: null,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    teamAccessMocks.hasProjectAccess.mockResolvedValue(true);

    const res = await makeAcceptApp(OTHER_USER).request("/accept", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "inv_y" }),
    });

    expect(res.status).toBe(409);
    expect(prismaMocks.$transaction).not.toHaveBeenCalled();
  });

  it("409s on a P2002 race (user gained access between hasProjectAccess and $transaction)", async () => {
    prismaMocks.projectInviteFindUnique.mockResolvedValue({
      id: "i-3",
      projectId: PROJECT_ID,
      role: "PROJECT_VIEWER",
      createdById: "owner",
      consumedAt: null,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    const { Prisma } = await import("@prisma/client");
    prismaMocks.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "5.22.0",
      }),
    );

    const res = await makeAcceptApp(OTHER_USER).request("/accept", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "inv_race" }),
    });

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("already_member");
  });
});

describe("DELETE /projects/:id/members/:userId", () => {
  it("permits self-removal even without admin", async () => {
    teamAccessMocks.isProjectAdmin.mockResolvedValue(false);
    prismaMocks.projectMemberFindUnique.mockResolvedValue({
      id: "m-1",
      role: "PROJECT_VIEWER",
      userId: ADMIN.userId,
    });
    lockedTasks.list = [];

    const res = await makeAdminApp(ADMIN).request(
      `/projects/${PROJECT_ID}/members/${ADMIN.userId}`,
      { method: "DELETE" },
    );
    expect(res.status).toBe(200);
    expect(prismaMocks.projectMemberDelete).toHaveBeenCalled();
  });

  it("auto-releases active claims on removal", async () => {
    prismaMocks.projectMemberFindUnique.mockResolvedValue({
      id: "m-2",
      role: "PROJECT_CONTRIBUTOR",
      userId: "u-removed",
    });
    lockedTasks.list = [{ id: "task-1" }, { id: "task-2" }, { id: "task-3" }];
    prismaMocks.taskUpdateMany.mockResolvedValue({ count: 3 });

    const res = await makeAdminApp(ADMIN).request(
      `/projects/${PROJECT_ID}/members/u-removed`,
      { method: "DELETE" },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { claimsReleased: number };
    expect(body.claimsReleased).toBe(3);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "project.member_removed",
        payload: expect.objectContaining({ claimsReleased: 3, selfRemoval: false }),
      }),
    );
  });

  it("403s a non-admin trying to remove someone else", async () => {
    teamAccessMocks.isProjectAdmin.mockResolvedValue(false);
    prismaMocks.projectMemberFindUnique.mockResolvedValue({
      id: "m-3",
      role: "PROJECT_VIEWER",
      userId: "u-other",
    });
    const res = await makeAdminApp(ADMIN).request(
      `/projects/${PROJECT_ID}/members/u-other`,
      { method: "DELETE" },
    );
    expect(res.status).toBe(403);
    expect(prismaMocks.projectMemberDelete).not.toHaveBeenCalled();
  });
});

describe("GET /admin/project-shares", () => {
  it("returns empty list when caller has no team-ADMIN memberships", async () => {
    prismaMocks.teamMemberFindMany.mockResolvedValue([]);

    const res = await makeSharesAdminApp(ADMIN).request("/project-shares");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { projects: unknown[] };
    expect(body.projects).toEqual([]);
    // Avoid wasted DB call when caller has no admin authority anywhere.
    expect(prismaMocks.projectFindMany).not.toHaveBeenCalled();
  });

  it("scopes results to projects in the caller's admin teams", async () => {
    prismaMocks.teamMemberFindMany.mockResolvedValue([
      { teamId: "team-A" },
      { teamId: "team-B" },
    ]);
    prismaMocks.projectFindMany.mockResolvedValue([
      {
        id: "p-1",
        name: "Shared",
        slug: "shared",
        teamId: "team-A",
        team: { name: "Acme", slug: "acme" },
        projectMembers: [
          {
            userId: "u-2",
            role: "PROJECT_CONTRIBUTOR",
            createdAt: new Date(),
            user: { login: "alice" },
            invitedBy: { login: "owner" },
          },
        ],
        projectInvites: [{ id: "inv-pending-1" }, { id: "inv-pending-2" }],
      },
    ]);

    const res = await makeSharesAdminApp(ADMIN).request("/project-shares");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      projects: Array<{
        projectId: string;
        teamId: string;
        members: Array<{ userLogin: string; addedByLogin: string }>;
        pendingInviteCount: number;
      }>;
    };

    expect(body.projects).toHaveLength(1);
    expect(body.projects[0]?.projectId).toBe("p-1");
    expect(body.projects[0]?.members[0]?.userLogin).toBe("alice");
    expect(body.projects[0]?.members[0]?.addedByLogin).toBe("owner");
    expect(body.projects[0]?.pendingInviteCount).toBe(2);

    const where = (prismaMocks.projectFindMany.mock.calls[0]?.[0] as {
      where: { teamId: { in: string[] } };
    }).where;
    expect(where.teamId.in).toEqual(["team-A", "team-B"]);
  });

  it("rejects agent actors", async () => {
    const agent: Actor = {
      type: "agent",
      tokenId: "tok",
      teamId: "team-A",
      scopes: [],
      userId: "u-agent",
    };

    const res = await makeSharesAdminApp(agent).request("/project-shares");
    expect(res.status).toBe(403);
    expect(prismaMocks.teamMemberFindMany).not.toHaveBeenCalled();
  });

  it("includes projects with only pending invites and no members yet", async () => {
    prismaMocks.teamMemberFindMany.mockResolvedValue([{ teamId: "team-A" }]);
    prismaMocks.projectFindMany.mockResolvedValue([
      {
        id: "p-pending-only",
        name: "Just Invited",
        slug: "just-invited",
        teamId: "team-A",
        team: { name: "Acme", slug: "acme" },
        projectMembers: [],
        projectInvites: [{ id: "inv-1" }],
      },
    ]);

    const res = await makeSharesAdminApp(ADMIN).request("/project-shares");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      projects: Array<{ projectId: string; members: unknown[]; pendingInviteCount: number }>;
    };
    expect(body.projects[0]?.projectId).toBe("p-pending-only");
    expect(body.projects[0]?.members).toEqual([]);
    expect(body.projects[0]?.pendingInviteCount).toBe(1);

    // Assert the OR shape narrows projectInvites to pending only, so a
    // project with only consumed/expired invites stays out of the result.
    const where = (prismaMocks.projectFindMany.mock.calls[0]?.[0] as {
      where: {
        OR: Array<
          | { projectMembers: unknown }
          | { projectInvites: { some: { consumedAt: null; expiresAt: { gt: Date } } } }
        >;
      };
    }).where;
    const inviteArm = where.OR.find(
      (clause) => "projectInvites" in clause,
    ) as { projectInvites: { some: { consumedAt: null; expiresAt: { gt: Date } } } };
    expect(inviteArm.projectInvites.some.consumedAt).toBeNull();
    expect(inviteArm.projectInvites.some.expiresAt.gt).toBeInstanceOf(Date);
  });
});

describe("GET /projects/:id/members", () => {
  it("returns members with user info for a project member", async () => {
    teamAccessMocks.hasProjectAccess.mockResolvedValue(true);
    prismaMocks.projectMemberFindMany.mockResolvedValue([
      {
        id: "pm-1",
        projectId: PROJECT_ID,
        userId: "user-1",
        role: "PROJECT_CONTRIBUTOR",
        invitedById: "admin-1",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        user: { id: "user-1", login: "alice", name: "Alice", avatarUrl: null },
      },
      {
        id: "pm-2",
        projectId: PROJECT_ID,
        userId: "user-2",
        role: "PROJECT_ADMIN",
        invitedById: "admin-1",
        createdAt: new Date("2026-01-02T00:00:00Z"),
        user: { id: "user-2", login: "bob", name: null, avatarUrl: "https://example.com/bob.jpg" },
      },
    ]);

    const res = await makeAdminApp(ADMIN).request(`/projects/${PROJECT_ID}/members`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      members: Array<{ id: string; userId: string; role: string; joinedAt: string; user: { login: string } }>;
    };
    expect(body.members).toHaveLength(2);
    expect(body.members[0]?.userId).toBe("user-1");
    expect(body.members[0]?.role).toBe("PROJECT_CONTRIBUTOR");
    expect(body.members[0]?.user?.login).toBe("alice");
    expect(body.members[1]?.user?.login).toBe("bob");
  });

  it("returns an empty list when no members exist", async () => {
    teamAccessMocks.hasProjectAccess.mockResolvedValue(true);
    prismaMocks.projectMemberFindMany.mockResolvedValue([]);

    const res = await makeAdminApp(ADMIN).request(`/projects/${PROJECT_ID}/members`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { members: unknown[] };
    expect(body.members).toEqual([]);
  });

  it("403s when the caller has no project access", async () => {
    teamAccessMocks.hasProjectAccess.mockResolvedValue(false);
    const res = await makeAdminApp(OTHER_USER).request(`/projects/${PROJECT_ID}/members`);
    expect(res.status).toBe(403);
  });

  it("404s when the project does not exist", async () => {
    prismaMocks.projectFindUnique.mockResolvedValue(null);
    const res = await makeAdminApp(ADMIN).request(`/projects/${PROJECT_ID}/members`);
    expect(res.status).toBe(404);
  });
});
