/**
 * The REAL team-invite api helpers (no module mock): the wire contract with
 * /api/team-invites (URL, method, `{ invites }` envelope unwrapped, a 404 for
 * a gone invite surfaced with its status). A new file because the settings
 * page tests mock the whole api module and so never reach these helpers.
 */
import { describe, it, expect, afterEach } from "vitest";
import { acceptTeamInvite, declineTeamInvite, getMyTeamInvites } from "../../src/lib/api";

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
