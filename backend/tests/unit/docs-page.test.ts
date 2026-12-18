/**
 * GET /docs serves the Swagger UI page. It is public, so the page must not
 * keep an entered API token in browser storage and must only execute a
 * Swagger UI build that is pinned to an exact version and checked by
 * Subresource Integrity. The CDN cannot be fetched here: the test pins that
 * the attributes are present and well-formed; the hashes themselves are
 * computed from the pinned files when the version is bumped.
 */
import { describe, it, expect } from "vitest";
import { docsRouter } from "../../src/routes/docs.js";

async function docsHtml(): Promise<string> {
  const res = await docsRouter.request("/docs");
  expect(res.status).toBe(200);
  return res.text();
}

describe("GET /docs", () => {
  it("does not enable persistAuthorization and clears a token an earlier version stored", async () => {
    const html = await docsHtml();

    // Absent, not merely "not the literal true": `!0`, "true" or 1 would all
    // persist the token too.
    expect(html).not.toContain("persistAuthorization");
    expect(html).toContain('localStorage.removeItem("authorized")');
  });

  it("loads every external script and stylesheet from an exact swagger-ui-dist version with SRI", async () => {
    const html = await docsHtml();

    const tags = [...html.matchAll(/<(?:script|link)\b[^>]*>/g)]
      .map((m) => m[0])
      .filter((tag) => /(?:src|href)="https?:\/\//.test(tag));
    expect(tags.length).toBeGreaterThanOrEqual(2);

    for (const tag of tags) {
      expect(tag).toMatch(/(?:src|href)="https:\/\/unpkg\.com\/swagger-ui-dist@\d+\.\d+\.\d+\/swagger-ui(?:-bundle\.js|\.css)"/);
      expect(tag).toMatch(/integrity="sha384-[A-Za-z0-9+/]{64}"/);
      expect(tag).toMatch(/crossorigin="anonymous"/);
    }
    expect(tags.some((t) => t.includes("swagger-ui-bundle.js"))).toBe(true);
    expect(tags.some((t) => t.includes("swagger-ui.css"))).toBe(true);
  });
});
