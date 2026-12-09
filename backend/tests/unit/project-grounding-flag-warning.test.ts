/**
 * Route tests for the requireGroundingForDebug deployment-limit warning on
 *   PATCH /api/projects/:id (ADR 0013, docs/governance.md):
 *   - body with requireGroundingForDebug: true answers 200 with exactly one
 *     warning { code: "grounding_ledger_single_host" } next to the project
 *   - false, or the field absent, answers with no warnings key
 *   - a refused PATCH (unacknowledged BLOCK flip, non-admin) carries no warning
 *   - the stored value and the project.updated audit payload are unchanged
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/types/hono.js";
import type { Actor } from "../../src/types/auth.js";

const { prismaMocks, mockLogAuditEvent, teamAccessMocks } = vi.hoisted(() => ({
  prismaMocks: {
    projectFindUnique: vi.fn(),
    projectUpdate: vi.fn(),
    projectFindMany: vi.fn().mockResolvedValue([]),
    queryRaw: vi.fn().mockResolvedValue([{ id: "11111111-1111-1111-1111-111111111111" }]),
  },
  mockLogAuditEvent: vi.fn().mockResolvedValue(undefined),
  teamAccessMocks: {
    isProjectAdmin: vi.fn().mockResolvedValue(true),
    hasProjectRole: vi.fn().mockResolvedValue(true),
    requireProjectWrite: vi.fn().mockResolvedValue(true),
    hasProjectAccess: vi.fn().mockResolvedValue(true),
    getProjectMembership: vi.fn().mockResolvedValue({ source: "team" }),
    resolveTeamId: vi.fn().mockResolvedValue({ ok: true, teamId: "team-A" }),
    resolveTeamIdErrorBody: vi.fn(),
  },
}));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    $transaction: async (run: (db: unknown) => Promise<unknown>) => run({
      $queryRaw: prismaMocks.queryRaw,
      project: {
        findUnique: prismaMocks.projectFindUnique,
        update: prismaMocks.projectUpdate,
        findMany: prismaMocks.projectFindMany,
      },
      task: { findMany: prismaMocks.projectFindMany },
      groundingCohort: { findUnique: vi.fn().mockResolvedValue(null) },
      groundingAttempt: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      groundingBinding: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      auditLog: { create: vi.fn().mockResolvedValue({}) },
    }),
    project: {
      findUnique: prismaMocks.projectFindUnique,
      update: prismaMocks.projectUpdate,
      findMany: prismaMocks.projectFindMany,
    },
    teamMember: { findUnique: vi.fn() },
  },
}));

vi.mock("../../src/services/audit.js", () => ({
  logAuditEvent: mockLogAuditEvent,
  logGroundingContextMutation: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/services/team-access.js", () => teamAccessMocks);

vi.mock("../../src/services/board-default.js", () => ({
  ensureDefaultBoardForProject: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/services/gates/index.js", () => ({
  computeEffectiveGates: vi.fn().mockReturnValue([]),
}));

import { projectRouter } from "../../src/routes/projects.js";

const HUMAN: Actor = { type: "human", userId: "u-admin" };
const PROJECT_ID = "11111111-1111-1111-1111-111111111111";

function makeApp() {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", HUMAN);
    await next();
  });
  app.route("/", projectRouter);
  return app;
}

const baseProject = {
  id: PROJECT_ID,
  teamId: "team-A",
  name: "Test Project",
  slug: "test",
  description: null,
  githubRepo: null,
  githubSyncAt: null,
  taskTemplate: null,
  confidenceThreshold: 60,
  taskTypeThresholds: null,
  riskModifiers: null,
  enforcementMode: null,
  requireDistinctReviewer: false,
  soloMode: true,
  governanceMode: "AUTONOMOUS",
  requireGroundingForDebug: false,
  aiHelpersEnabled: false,
  notificationWebhookUrl: null,
  notificationWebhookSecret: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

async function patch(body: Record<string, unknown>) {
  const res = await makeApp().request(`/projects/${PROJECT_ID}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { res, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  vi.clearAllMocks();
  teamAccessMocks.hasProjectRole.mockResolvedValue(true);
  teamAccessMocks.getProjectMembership.mockResolvedValue({ source: "team" });
});

describe("PATCH /projects/:id — requireGroundingForDebug deployment-limit warning", () => {
  it("answers 200 with the project and exactly one grounding_ledger_single_host warning when the body sets the flag true", async () => {
    prismaMocks.projectFindUnique.mockResolvedValue(baseProject);
    prismaMocks.projectUpdate.mockResolvedValue({ ...baseProject, requireGroundingForDebug: true });

    const { res, body } = await patch({ requireGroundingForDebug: true });

    expect(res.status).toBe(200);
    expect(body.warnings).toHaveLength(1);
    const warnings = body.warnings as { code: string; message: string }[];
    expect(warnings[0]!.code).toBe("grounding_ledger_single_host");
    expect(warnings[0]!.message).toMatch(/backend host's filesystem/);
    expect(warnings[0]!.message).toMatch(/Docker/);
    expect(warnings[0]!.message).toMatch(/empty ledger/);
    expect(warnings[0]!.message).toMatch(/409 grounding_required/);
  });

  it("keeps the project answer unchanged (same shape and values as without the warning)", async () => {
    prismaMocks.projectFindUnique.mockResolvedValue(baseProject);
    prismaMocks.projectUpdate.mockResolvedValue({ ...baseProject, requireGroundingForDebug: true });

    const warned = await patch({ requireGroundingForDebug: true });
    prismaMocks.projectFindUnique.mockResolvedValue(baseProject);
    prismaMocks.projectUpdate.mockResolvedValue({ ...baseProject, requireGroundingForDebug: true });
    const plain = await patch({ description: "no flag in the body" });

    expect(warned.res.status).toBe(200);
    expect(plain.res.status).toBe(200);
    expect(warned.body.project).toEqual(plain.body.project);
    expect(warned.body.project).not.toHaveProperty("notificationWebhookSecret");
    expect(warned.body.project).toHaveProperty("hasNotificationWebhookSecret");
  });

  it("warns also when the flag is re-sent as true unchanged (the warning names the request, not a diff)", async () => {
    prismaMocks.projectFindUnique.mockResolvedValue({ ...baseProject, requireGroundingForDebug: true });
    prismaMocks.projectUpdate.mockResolvedValue({ ...baseProject, requireGroundingForDebug: true });

    const { res, body } = await patch({ requireGroundingForDebug: true });

    expect(res.status).toBe(200);
    expect((body.warnings as unknown[]).length).toBe(1);
    expect(mockLogAuditEvent).not.toHaveBeenCalled();
  });

  it("answers with no warnings key when the body sets the flag false", async () => {
    prismaMocks.projectFindUnique.mockResolvedValue({ ...baseProject, requireGroundingForDebug: true });
    prismaMocks.projectUpdate.mockResolvedValue({ ...baseProject, requireGroundingForDebug: false });

    const { res, body } = await patch({ requireGroundingForDebug: false });

    expect(res.status).toBe(200);
    expect(body).not.toHaveProperty("warnings");
    expect(prismaMocks.projectUpdate).toHaveBeenCalledWith({
      where: { id: PROJECT_ID },
      data: expect.objectContaining({ requireGroundingForDebug: false }),
    });
  });

  it("answers with no warnings key when the body does not carry the field", async () => {
    prismaMocks.projectFindUnique.mockResolvedValue(baseProject);
    prismaMocks.projectUpdate.mockResolvedValue({ ...baseProject, description: "hello" });

    const { res, body } = await patch({ description: "hello" });

    expect(res.status).toBe(200);
    expect(body).not.toHaveProperty("warnings");
    expect(prismaMocks.projectUpdate.mock.calls[0]![0]).not.toHaveProperty("requireGroundingForDebug");
  });

  it("answers with no warnings key when an already opted-in project is patched without the field", async () => {
    prismaMocks.projectFindUnique.mockResolvedValue({ ...baseProject, requireGroundingForDebug: true });
    prismaMocks.projectUpdate.mockResolvedValue({ ...baseProject, requireGroundingForDebug: true, description: "x" });

    const { res, body } = await patch({ description: "x" });

    expect(res.status).toBe(200);
    expect(body).not.toHaveProperty("warnings");
  });

  it("stores the flag and audits the change unchanged: project.updated carries requireGroundingForDebug from/to", async () => {
    prismaMocks.projectFindUnique.mockResolvedValue(baseProject);
    prismaMocks.projectUpdate.mockResolvedValue({ ...baseProject, requireGroundingForDebug: true });

    const { res } = await patch({ requireGroundingForDebug: true });

    expect(res.status).toBe(200);
    expect(prismaMocks.projectUpdate).toHaveBeenCalledWith({
      where: { id: PROJECT_ID },
      data: expect.objectContaining({ requireGroundingForDebug: true }),
    });
    expect(mockLogAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "project.updated",
        payload: {
          changes: expect.objectContaining({
            requireGroundingForDebug: { from: false, to: true },
          }),
        },
      }),
    );
  });

  it("refuses an unacknowledged BLOCK flip sent together with the flag: 400, no warnings, nothing stored", async () => {
    prismaMocks.projectFindUnique.mockResolvedValue(baseProject);

    const { res, body } = await patch({ requireGroundingForDebug: true, enforcementMode: "BLOCK" });

    expect(res.status).toBe(400);
    expect(body.error).toBe("shadow_report_unacknowledged");
    expect(body).not.toHaveProperty("warnings");
    expect(prismaMocks.projectUpdate).not.toHaveBeenCalled();
  });

  it("refuses a non-admin with 403 and no warnings even when the body sets the flag true", async () => {
    teamAccessMocks.hasProjectRole.mockResolvedValue(false);
    prismaMocks.projectFindUnique.mockResolvedValue(baseProject);

    const { res, body } = await patch({ requireGroundingForDebug: true });

    expect(res.status).toBe(403);
    expect(body).not.toHaveProperty("warnings");
    expect(prismaMocks.projectUpdate).not.toHaveBeenCalled();
  });
});
