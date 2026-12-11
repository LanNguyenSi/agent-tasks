/**
 * The REAL getRegistrationOpen helper (no module mock): the sign-in page
 * hides "Create one" only on an explicit `{ open: false }`. Every other
 * outcome (open, an answer of another shape, an HTTP error, a network
 * failure) leaves the page as it was. A new file because the page tests mock
 * the whole api module and so never reach this helper.
 */
import { describe, it, expect, afterEach } from "vitest";
import { getRegistrationOpen } from "../../src/lib/api";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("getRegistrationOpen", () => {
  it.each<[string, () => Promise<Response>, boolean]>([
    ["{ open: true }", async () => ({ ok: true, status: 200, json: async () => ({ open: true }) }) as Response, true],
    ["{ open: false }", async () => ({ ok: true, status: 200, json: async () => ({ open: false }) }) as Response, false],
    ["an answer without the field", async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response, true],
    ["HTTP 500", async () => ({ ok: false, status: 500, json: async () => ({ error: "boom" }) }) as Response, true],
    ["HTTP 404 (an older backend)", async () => ({ ok: false, status: 404, json: async () => ({}) }) as Response, true],
    ["a network failure", async () => { throw new TypeError("fetch failed"); }, true],
  ])("%s -> open: %s", async (_name, answer, open) => {
    let url = "";
    globalThis.fetch = (async (u: string) => {
      url = u;
      return answer();
    }) as unknown as typeof fetch;

    expect(await getRegistrationOpen()).toBe(open);
    expect(url).toMatch(/\/api\/auth\/registration$/);
  });
});
