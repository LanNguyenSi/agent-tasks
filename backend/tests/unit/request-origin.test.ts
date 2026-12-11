import { describe, expect, it } from "vitest";
import { hasForeignOrigin, isAllowedOrigin, parseOriginAllowlist } from "../../src/lib/request-origin.js";

describe("parseOriginAllowlist", () => {
  it("splits on commas and trims each entry", () => {
    expect(parseOriginAllowlist("http://a.test, http://b.test ")).toEqual(["http://a.test", "http://b.test"]);
  });

  it("drops empty and whitespace-only entries", () => {
    expect(parseOriginAllowlist("http://a.test,,")).toEqual(["http://a.test"]);
    expect(parseOriginAllowlist(" , http://a.test ,  ")).toEqual(["http://a.test"]);
  });

  it("an empty string yields no entries", () => {
    expect(parseOriginAllowlist("")).toEqual([]);
  });
});

describe("isAllowedOrigin", () => {
  it("accepts an exact entry, including the second of a spaced list", () => {
    expect(isAllowedOrigin("http://b.test", "http://a.test, http://b.test")).toBe(true);
  });

  it("refuses the empty string even when the list has an empty entry", () => {
    expect(isAllowedOrigin("", "http://a.test,,")).toBe(false);
    expect(isAllowedOrigin("", "")).toBe(false);
  });

  it("refuses `null`, a trailing slash, a different case and a prefix", () => {
    const list = "http://a.test";
    expect(isAllowedOrigin("null", list)).toBe(false);
    expect(isAllowedOrigin("http://a.test/", list)).toBe(false);
    expect(isAllowedOrigin("HTTP://A.TEST", list)).toBe(false);
    expect(isAllowedOrigin("http://a.tes", list)).toBe(false);
  });
});

describe("hasForeignOrigin", () => {
  const list = "http://a.test,http://b.test";
  it.each([
    ["no Origin header", undefined, false],
    ["an allowed origin", "http://b.test", false],
    ["a foreign origin", "http://evil.test", true],
    ["the null origin", "null", true],
    ["an empty origin", "", true],
  ])("%s", (_label, origin, expected) => {
    expect(hasForeignOrigin(origin, list)).toBe(expected);
  });
});
