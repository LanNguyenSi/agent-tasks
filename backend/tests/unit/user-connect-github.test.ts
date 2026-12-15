import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({ findUnique: vi.fn(), update: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: { user: { findUnique: mocks.findUnique, update: mocks.update } },
}));
vi.mock("../../src/config/index.js", () => ({ config: {} }));
vi.mock("../../src/services/github-token-crypto.js", () => ({
  encryptGithubToken: (t: string) => `enc:${t}`,
}));
vi.mock("../../src/services/password.js", () => ({ hashPassword: vi.fn() }));

import { connectGitHubToExistingUser, GitHubAlreadyLinkedError } from "../../src/services/user.js";

// A reason for a new file: the existing integration test for this function
// needs a real database; this one pins the refusal at the database boundary
// (mocked) so it runs everywhere.
const GH_USER = { id: 42, login: "octocat", avatar_url: "a", name: null } as never;

function p2002(target: unknown) {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "5.22.0",
    meta: { target },
  });
}

describe("connectGitHubToExistingUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue(null);
    mocks.update.mockResolvedValue({ id: "user-1" });
  });

  it("connects when nobody holds the GitHub id", async () => {
    await expect(connectGitHubToExistingUser("user-1", GH_USER, "tok")).resolves.toEqual({ id: "user-1" });
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it("connects when the holder is the same user", async () => {
    mocks.findUnique.mockResolvedValue({ id: "user-1" });
    await expect(connectGitHubToExistingUser("user-1", GH_USER, "tok")).resolves.toEqual({ id: "user-1" });
  });

  it("another user holds the GitHub id: refused as GitHubAlreadyLinkedError, nothing stored", async () => {
    mocks.findUnique.mockResolvedValue({ id: "user-2" });
    await expect(connectGitHubToExistingUser("user-1", GH_USER, "tok")).rejects.toBeInstanceOf(
      GitHubAlreadyLinkedError,
    );
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each([
    ["unique index on the GitHub id after the check passed", p2002(["githubId"]), true],
    ["unique violation on another column", p2002(["email"]), false],
    ["unique violation without a target", p2002(undefined), false],
    ["a non-unique database error", new Error("connection reset"), false],
  ])("write fails: %s", async (_name, error, linked) => {
    mocks.update.mockRejectedValue(error);
    const result = connectGitHubToExistingUser("user-1", GH_USER, "tok");
    if (linked) {
      await expect(result).rejects.toBeInstanceOf(GitHubAlreadyLinkedError);
    } else {
      await expect(result).rejects.toBe(error);
    }
  });
});
