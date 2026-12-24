import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    teamMember: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
  },
}));

import { prisma } from "../../src/lib/prisma.js";
import { findDelegationUser } from "../../src/services/github-delegation.js";

const findUnique = prisma.teamMember.findUnique as unknown as ReturnType<typeof vi.fn>;
const findMany = prisma.teamMember.findMany as unknown as ReturnType<typeof vi.fn>;

const TEAM_ID = "team-1";
const PREFER_ID = "user-prefer";
const ADMIN_ID = "user-admin";

function makeUser(overrides: Partial<{
  id: string;
  login: string;
  githubAccessToken: string | null;
  githubConnectedAt: Date | null;
  allowAgentPrCreate: boolean;
  allowAgentPrMerge: boolean;
  allowAgentPrComment: boolean;
}> = {}) {
  return {
    id: "user-x",
    login: "userx",
    githubAccessToken: "ghp_token" as string | null,
    githubConnectedAt: new Date("2026-01-01") as Date | null,
    allowAgentPrCreate: true,
    allowAgentPrMerge: true,
    allowAgentPrComment: true,
    ...overrides,
  };
}

describe("findDelegationUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A consenting, connected teammate is there to be found in every case.
    findMany.mockResolvedValue([{ user: makeUser({ id: ADMIN_ID, login: "admin" }) }]);
  });

  it("returns the preferred user when they are in the team and consent", async () => {
    const preferUser = makeUser({ id: PREFER_ID, login: "prefer" });
    findUnique.mockResolvedValue({ user: preferUser });

    const result = await findDelegationUser(TEAM_ID, "allowAgentPrCreate", {
      preferUserId: PREFER_ID,
    });

    expect(result).toEqual({
      userId: PREFER_ID,
      login: "prefer",
      githubAccessToken: "ghp_token",
    });
    expect(findUnique).toHaveBeenCalledWith({
      where: { teamId_userId: { teamId: TEAM_ID, userId: PREFER_ID } },
      include: expect.any(Object),
    });
    expect(findMany).not.toHaveBeenCalled();
  });

  it.each([
    ["lacks consent", { user: makeUser({ id: PREFER_ID, allowAgentPrCreate: false }) }],
    ["has no GitHub connected", { user: makeUser({ id: PREFER_ID, githubAccessToken: null }) }],
    ["has a token but no GitHub connection date", { user: makeUser({ id: PREFER_ID, githubConnectedAt: null }) }],
    ["is not a team member", null],
  ])("returns null when the preferred user %s, although a teammate consents", async (_label, membership) => {
    findUnique.mockResolvedValue(membership);

    const result = await findDelegationUser(TEAM_ID, "allowAgentPrCreate", {
      preferUserId: PREFER_ID,
    });

    expect(result).toBeNull();
  });

  it("returns null without a preferUserId", async () => {
    findUnique.mockResolvedValue({ user: makeUser({ id: PREFER_ID }) });

    const result = await findDelegationUser(TEAM_ID, "allowAgentPrCreate");

    expect(result).toBeNull();
  });

  it("respects per-permission consent (preferred user has create but not merge)", async () => {
    const preferUser = makeUser({
      id: PREFER_ID,
      allowAgentPrCreate: true,
      allowAgentPrMerge: false,
    });
    findUnique.mockResolvedValue({ user: preferUser });

    const create = await findDelegationUser(TEAM_ID, "allowAgentPrCreate", {
      preferUserId: PREFER_ID,
    });
    expect(create?.userId).toBe(PREFER_ID);

    const merge = await findDelegationUser(TEAM_ID, "allowAgentPrMerge", {
      preferUserId: PREFER_ID,
    });
    expect(merge).toBeNull();
  });
});
