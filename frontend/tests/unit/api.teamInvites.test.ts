/**
 * The REAL team-invite api helpers (no module mock): the wire contract with
 * /api/team-invites (URL, method, `{ invites }` envelope unwrapped, a 404 for
 * a gone invite surfaced with its status). A new file because the settings
 * page tests mock the whole api module and so never reach these helpers.
 */
import { describe, it, expect, afterEach } from "vitest";
import {
  acceptTeamInvite,
  declineTeamInvite,
  getMyTeamInvites,
  getTeamInvites,
  getTeamMembers,
  inviteTeamMember,
  removeTeamMember,
  withdrawTeamInvite,
} from "../../src/lib/api";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(status: number, body: unknown) {
  const seen: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    return { ok: status < 400, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
  return seen;
}

describe("team invite api helpers", () => {
  it("getMyTeamInvites GETs /api/team-invites and unwraps { invites }", async () => {
    const seen = stubFetch(200, { invites: [{ id: "inv-1" }] });

    const invites = await getMyTeamInvites();

    expect(seen[0]!.url).toMatch(/\/api\/team-invites$/);
    expect(seen[0]!.init?.method).toBeUndefined();
    expect(invites).toEqual([{ id: "inv-1" }]);
  });

  it.each([
    ["accept", acceptTeamInvite],
    ["decline", declineTeamInvite],
  ] as const)("%s POSTs /api/team-invites/:id/%s with the id URL-encoded", async (action, fn) => {
    const seen = stubFetch(200, { success: true });

    await fn("inv/1");

    expect(seen[0]!.url).toMatch(new RegExp(`/api/team-invites/inv%2F1/${action}$`));
    expect(seen[0]!.init?.method).toBe("POST");
    expect(seen[0]!.init?.credentials).toBe("include");
  });

  it("surfaces a gone invite as an error carrying status 404", async () => {
    stubFetch(404, { error: "not_found", message: "Resource not found" });

    await expect(acceptTeamInvite("inv-1")).rejects.toMatchObject({ status: 404 });
  });
});

describe("team admin api helpers (members, invitations, removal)", () => {
  it.each([
    {
      name: "getTeamMembers unwraps team.members",
      run: () => getTeamMembers("t/1"),
      reply: { team: { members: [{ userId: "u" }] } },
      url: /\/api\/teams\/t%2F1$/,
      method: undefined,
      body: undefined,
      result: [{ userId: "u" }],
    },
    {
      name: "getTeamInvites unwraps invites",
      run: () => getTeamInvites("t1"),
      reply: { invites: [{ id: "i" }] },
      url: /\/api\/teams\/t1\/invites$/,
      method: undefined,
      body: undefined,
      result: [{ id: "i" }],
    },
    {
      name: "inviteTeamMember POSTs the login and role, and reports an invitation",
      run: () => inviteTeamMember("t1", { login: "ada", role: "REVIEWER" }),
      reply: { invite: { id: "i" } },
      url: /\/api\/teams\/t1\/members$/,
      method: "POST",
      body: { login: "ada", role: "REVIEWER" },
      result: { kind: "invite" },
    },
    {
      name: "inviteTeamMember reports a role change of an existing member",
      run: () => inviteTeamMember("t1", { login: "ada", role: "ADMIN" }),
      reply: { member: { id: "m" } },
      url: /\/api\/teams\/t1\/members$/,
      method: "POST",
      body: { login: "ada", role: "ADMIN" },
      result: { kind: "member" },
    },
    {
      name: "withdrawTeamInvite DELETEs the invite with both ids URL-encoded",
      run: () => withdrawTeamInvite("t1", "i/1"),
      reply: { success: true },
      url: /\/api\/teams\/t1\/invites\/i%2F1$/,
      method: "DELETE",
      body: undefined,
      result: undefined,
    },
    {
      name: "removeTeamMember DELETEs the member and returns the counts",
      run: () => removeTeamMember("t1", "u/1"),
      reply: { success: true, agentTokensRevoked: 2, claimsPending: [{ taskId: "t1", title: "T", reason: "merge_in_progress", retryAfterSeconds: 120 }] },
      url: /\/api\/teams\/t1\/members\/u%2F1$/,
      method: "DELETE",
      body: undefined,
      result: { success: true, agentTokensRevoked: 2, claimsPending: [{ taskId: "t1", title: "T", reason: "merge_in_progress", retryAfterSeconds: 120 }] },
    },
  ])("$name", async ({ run, reply, url, method, body, result }) => {
    const seen = stubFetch(200, reply);

    const value = await run();

    expect(seen[0]!.url).toMatch(url);
    expect(seen[0]!.init?.method).toBe(method);
    expect(seen[0]!.init?.credentials).toBe("include");
    expect(seen[0]!.init?.body === undefined ? undefined : JSON.parse(seen[0]!.init.body as string)).toEqual(body);
    expect(value).toEqual(result);
  });

  it.each([
    { name: "an unknown login", status: 404, run: () => inviteTeamMember("t1", { login: "x", role: "HUMAN_MEMBER" }) },
    { name: "the last admin", status: 409, run: () => removeTeamMember("t1", "u1") },
  ])("surfaces $name as an error carrying status $status and the server's message", async ({ status, run }) => {
    stubFetch(status, { error: "x", message: "Server words" });

    await expect(run()).rejects.toMatchObject({ status, message: "Server words" });
  });
});

