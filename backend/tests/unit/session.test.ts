import { describe, expect, it } from "vitest";
import {
  createSessionToken,
  verifySessionToken,
  extractSessionCookie,
  buildSessionCookie,
  buildClearSessionCookie,
} from "../../src/services/session.js";

const SECRET = "test-session-secret-must-be-32chars!!";
const USER_ID = "user-abc-123";

describe("createSessionToken + verifySessionToken", () => {
  it("creates a token that can be verified", async () => {
    const token = await createSessionToken(USER_ID, 0, SECRET);
    const session = await verifySessionToken(token, SECRET);
    expect(session).not.toBeNull();
    expect(session!.userId).toBe(USER_ID);
    expect(session!.epoch).toBe(0);
  });

  it("carries the epoch it was minted with", async () => {
    const token = await createSessionToken(USER_ID, 3, SECRET);
    const session = await verifySessionToken(token, SECRET);
    expect(session!.epoch).toBe(3);
    expect(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"))).toMatchObject({
      userId: USER_ID,
      epoch: 3,
    });
  });

  it("token has 3 parts (header.payload.signature)", async () => {
    const token = await createSessionToken(USER_ID, 0, SECRET);
    expect(token.split(".")).toHaveLength(3);
  });

  it("returns null for tampered token", async () => {
    const token = await createSessionToken(USER_ID, 0, SECRET);
    const parts = token.split(".");
    const tampered = `${parts[0]}.${parts[1]}.invalid-signature`;
    expect(await verifySessionToken(tampered, SECRET)).toBeNull();
  });

  it("returns null for token with wrong secret", async () => {
    const token = await createSessionToken(USER_ID, 0, SECRET);
    expect(await verifySessionToken(token, "different-secret-32chars-long!!")).toBeNull();
  });

  it("returns null for malformed token", async () => {
    expect(await verifySessionToken("not-a-token", SECRET)).toBeNull();
    expect(await verifySessionToken("", SECRET)).toBeNull();
    expect(await verifySessionToken("a.b", SECRET)).toBeNull();
  });
});

describe("extractSessionCookie", () => {
  it("extracts session value from cookie header", () => {
    const session = extractSessionCookie("session=my-token; other=value");
    expect(session).toBe("my-token");
  });

  it("handles URL-encoded cookie values", () => {
    const encoded = encodeURIComponent("header.payload.sig");
    const session = extractSessionCookie(`session=${encoded}`);
    expect(session).toBe("header.payload.sig");
  });

  it("returns null when no session cookie", () => {
    expect(extractSessionCookie("other=value")).toBeNull();
    expect(extractSessionCookie(null)).toBeNull();
    expect(extractSessionCookie(undefined)).toBeNull();
    expect(extractSessionCookie("")).toBeNull();
  });

  it("decodes a well-formed value containing %20 and %3D exactly as before", () => {
    expect(extractSessionCookie("session=a%20b%3Dc")).toBe("a b=c");
  });

  it("returns null for a malformed percent escape", () => {
    expect(extractSessionCookie("session=%E0")).toBeNull();
    expect(extractSessionCookie("session=%")).toBeNull();
    expect(extractSessionCookie("session=%zz")).toBeNull();
    expect(extractSessionCookie("session=ok%E0tail")).toBeNull();
  });

  it("returns null when the malformed session value sits next to other cookies", () => {
    expect(extractSessionCookie("theme=dark; session=%E0; csrf=abc")).toBeNull();
    expect(extractSessionCookie("session=%E0; theme=dark")).toBeNull();
    expect(extractSessionCookie("theme=dark; session=%E0")).toBeNull();
  });
});

describe("buildSessionCookie", () => {
  it("builds a cookie string with HttpOnly and SameSite", () => {
    const cookie = buildSessionCookie("my-token", false);
    expect(cookie).toContain("session=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("includes Secure flag when secure=true", () => {
    expect(buildSessionCookie("tok", true)).toContain("Secure");
  });

  it("omits Secure flag when secure=false", () => {
    expect(buildSessionCookie("tok", false)).not.toContain("Secure");
  });
});

describe("buildClearSessionCookie", () => {
  it("sets Max-Age=0 to expire the cookie", () => {
    const cookie = buildClearSessionCookie();
    expect(cookie).toContain("Max-Age=0");
    expect(cookie).toContain("session=;");
  });
});
