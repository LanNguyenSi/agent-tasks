/**
 * The shared live-session check (`resolveSession`) and the claim shape rules
 * of `verifySessionToken`: one case per input. Tokens are signed here with
 * node:crypto, so a payload the real minter would never write (no epoch, a
 * string epoch, ...) is signed with the right secret and refused for its
 * claims alone, not for a bad signature.
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: { user: { findUnique: vi.fn() } },
}));

import { prisma } from "../../src/lib/prisma.js";
import { createSessionToken, verifySessionToken } from "../../src/services/session.js";
import { resolveSession } from "../../src/services/session-resolve.js";

const SECRET = "test-session-secret-must-be-32chars!!";
const findUser = prisma.user.findUnique as unknown as ReturnType<typeof vi.fn>;

function b64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function signRaw(payload: unknown, secret = SECRET): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const signature = createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${signature}`;
}

const now = () => Math.floor(Date.now() / 1000);
const claims = (over: Record<string, unknown> = {}) => ({
  userId: "user-1",
  epoch: 0,
  iat: now(),
  exp: now() + 3600,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("resolveSession", () => {
  it("accepts a token whose epoch equals the user's current epoch", async () => {
    findUser.mockResolvedValue({ sessionEpoch: 3 });
    const token = await createSessionToken("user-1", 3, SECRET);

    expect(await resolveSession(token, SECRET)).toEqual({ userId: "user-1", epoch: 3 });
    expect(findUser).toHaveBeenCalledTimes(1);
    expect(findUser).toHaveBeenCalledWith({ where: { id: "user-1" }, select: { sessionEpoch: true } });
  });

  it("refuses a token minted under an older epoch", async () => {
    findUser.mockResolvedValue({ sessionEpoch: 4 });
    const token = await createSessionToken("user-1", 3, SECRET);

    expect(await resolveSession(token, SECRET)).toBeNull();
    expect(findUser).toHaveBeenCalledTimes(1);
  });

  it("refuses a token whose epoch is ahead of the user's (equality, not ordering)", async () => {
    findUser.mockResolvedValue({ sessionEpoch: 2 });
    const token = await createSessionToken("user-1", 3, SECRET);

    expect(await resolveSession(token, SECRET)).toBeNull();
  });

  it("refuses a token whose user row no longer exists", async () => {
    findUser.mockResolvedValue(null);
    const token = await createSessionToken("user-1", 0, SECRET);

    expect(await resolveSession(token, SECRET)).toBeNull();
    expect(findUser).toHaveBeenCalledTimes(1);
  });

  it("refuses a signed token with no epoch claim, without a query", async () => {
    const { epoch: _epoch, ...noEpoch } = claims();
    const token = signRaw(noEpoch);
    expect(await verifySessionToken(token, SECRET)).toBeNull();

    expect(await resolveSession(token, SECRET)).toBeNull();
    expect(findUser).not.toHaveBeenCalled();
  });

  it.each([
    ["a string", "0"],
    ["a float", 1.5],
    ["negative", -1],
    ["null", null],
    ["a boolean", true],
    ["above the safe integer range", 2 ** 53],
    ["an object", { value: 0 }],
  ])("refuses a signed token whose epoch is %s, without a query", async (_label, epoch) => {
    const token = signRaw(claims({ epoch }));
    expect(await verifySessionToken(token, SECRET)).toBeNull();

    expect(await resolveSession(token, SECRET)).toBeNull();
    expect(findUser).not.toHaveBeenCalled();
  });

  it.each([["null", null], ["a number", 5], ["a string", "text"], ["an array", []]])(
    "refuses a signed token whose body is %s, without a query",
    async (_label, body) => {
      const token = signRaw(body);

      expect(await resolveSession(token, SECRET)).toBeNull();
      expect(findUser).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["missing", undefined],
    ["a number", 7],
    ["empty", ""],
    ["null", null],
  ])("refuses a signed token whose userId is %s, without a query", async (_label, userId) => {
    const token = signRaw(claims({ userId }));

    expect(await resolveSession(token, SECRET)).toBeNull();
    expect(findUser).not.toHaveBeenCalled();
  });

  it.each([
    ["in the past", () => now() - 10],
    ["a string", () => "9999999999"],
    ["missing", () => undefined],
  ])("refuses a signed token whose exp is %s, without a query", async (_label, exp) => {
    const token = signRaw(claims({ exp: exp() }));

    expect(await resolveSession(token, SECRET)).toBeNull();
    expect(findUser).not.toHaveBeenCalled();
  });

  it("refuses a token signed with another secret, without a query (a forged token causes no read)", async () => {
    const token = signRaw(claims(), "an-attacker-secret-that-is-32chars!!");

    expect(await resolveSession(token, SECRET)).toBeNull();
    expect(findUser).not.toHaveBeenCalled();
  });

  it("refuses a token with a tampered body, without a query", async () => {
    const [header, , signature] = (await createSessionToken("user-1", 0, SECRET)).split(".");
    const forgedBody = b64url(JSON.stringify(claims({ userId: "someone-else" })));

    expect(await resolveSession(`${header}.${forgedBody}.${signature}`, SECRET)).toBeNull();
    expect(findUser).not.toHaveBeenCalled();
  });

  it.each([["", "empty"], ["not-a-token", "one part"], ["a.b", "two parts"], ["a.b.c.d", "four parts"]])(
    "refuses %j (%s) without a query",
    async (token) => {
      expect(await resolveSession(token, SECRET)).toBeNull();
      expect(findUser).not.toHaveBeenCalled();
    },
  );

  it("does not swallow a failing read: the error propagates, nothing is accepted", async () => {
    findUser.mockRejectedValue(new Error("database unavailable"));
    const token = await createSessionToken("user-1", 0, SECRET);

    await expect(resolveSession(token, SECRET)).rejects.toThrow("database unavailable");
  });
});
