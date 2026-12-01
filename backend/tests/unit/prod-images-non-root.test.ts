// Guard: no production image of the stack runs as root.
//
// The final stage of backend/Dockerfile and frontend/Dockerfile (the `prod`
// target) and the single stage of Dockerfile.migrate must end in a USER
// instruction that names an unprivileged account, and no instruction after it
// may switch back. The image smokes (tools/backend-docker-smoke.sh and
// tools/frontend-docker-smoke.sh) check the same property on the running
// containers; this file catches it before an image is built.
//
// Docker reads a Dockerfile as follows, and so does this parser: instruction
// names are case-insensitive, a line starting with `#` is dropped even inside
// a continued instruction, a trailing backslash joins the next line, and the
// stage that counts is the one after the last FROM. Not modelled: a USER given
// through a build ARG (`USER ${U}`) fails the check because its value is not
// known here, and a heredoc body is not parsed (none of the three files uses
// one).
//
// Run: npx vitest run tests/unit/prod-images-non-root.test.ts from backend/.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = join(__dirname, "..", "..", "..");

interface Instruction {
  keyword: string;
  args: string;
  line: number;
}

function parseInstructions(text: string): Instruction[] {
  const out: Instruction[] = [];
  const lines = text.split(/\r?\n/);
  let pending: { text: string; line: number } | null = null;
  const flush = (): void => {
    if (!pending) return;
    const m = /^\s*(\S+)\s*([\s\S]*)$/.exec(pending.text);
    out.push({
      keyword: (m?.[1] ?? "").toUpperCase(),
      args: (m?.[2] ?? "").trim(),
      line: pending.line,
    });
    pending = null;
  };
  lines.forEach((raw, idx) => {
    const trimmed = raw.trim();
    if (trimmed.startsWith("#")) return;
    if (trimmed === "" && !pending) return;
    const continued = /\\\s*$/.test(raw);
    const body = raw.replace(/\\\s*$/, "");
    if (pending) {
      pending.text += ` ${body.trim()}`;
    } else {
      pending = { text: body, line: idx + 1 };
    }
    if (!continued) flush();
  });
  flush();
  return out;
}

// The instructions of the last stage (after the last FROM).
function lastStage(text: string): Instruction[] {
  const all = parseInstructions(text);
  let start = -1;
  all.forEach((i, idx) => {
    if (i.keyword === "FROM") start = idx;
  });
  if (start === -1) throw new Error("no FROM instruction found");
  return all.slice(start);
}

// An account is root when it is `root`, a numeric uid that is all zeros (with
// an optional sign: Docker resolves `+0` and `-0` to uid 0 too), or either of
// those followed by `:<group>`.
function isRootUser(spec: string): boolean {
  const user = spec.split(":")[0]?.trim() ?? "";
  return user === "" || user.toLowerCase() === "root" || /^[+-]?0+$/.test(user);
}

// What the Dockerfile text breaks of the rule; empty when it holds. The account
// a container runs as is the one the last USER of the last stage names, so a
// later `USER root` (a switch back) is the final USER and is rejected as root.
function nonRootViolations(text: string): string[] {
  const stage = lastStage(text);
  const users = stage.filter((i) => i.keyword === "USER");
  if (users.length === 0) return ["the last stage has no USER instruction (it runs as root)"];
  const last = users[users.length - 1] as Instruction;
  const v: string[] = [];
  if (isRootUser(last.args)) {
    v.push(`line ${last.line}: the final USER is root: USER ${last.args}`);
  }
  if (last.args.includes("$")) {
    v.push(`line ${last.line}: USER ${last.args} is not a literal account, which this check cannot resolve`);
  }
  return v;
}

const DOCKERFILES = ["backend/Dockerfile", "frontend/Dockerfile", "Dockerfile.migrate"] as const;

describe("production images run as a non-root user", () => {
  for (const file of DOCKERFILES) {
    it(`${file}: the last stage ends in a non-root USER`, () => {
      const text = readFileSync(join(repoRoot, file), "utf8");
      expect(nonRootViolations(text)).toEqual([]);
    });
  }

  it("the account of the three images is `node`, the unprivileged user of the node base image", () => {
    for (const file of DOCKERFILES) {
      const stage = lastStage(readFileSync(join(repoRoot, file), "utf8"));
      const users = stage.filter((i) => i.keyword === "USER");
      expect(users.map((u) => u.args), file).toEqual(["node"]);
    }
  });

  it("USER comes before the CMD of each image", () => {
    for (const file of DOCKERFILES) {
      const stage = lastStage(readFileSync(join(repoRoot, file), "utf8"));
      const userAt = stage.findIndex((i) => i.keyword === "USER");
      const cmdAt = stage.findIndex((i) => i.keyword === "CMD");
      expect(userAt, file).toBeGreaterThan(-1);
      expect(cmdAt, file).toBeGreaterThan(userAt);
    }
  });
});

// --- the check rejects the edits it exists for ----------------------------------

const BASE = [
  "FROM node:22-slim AS base",
  "RUN true",
  "FROM node:22-slim AS prod",
  "USER root",
  "RUN mkdir /app",
  "USER node",
  'CMD ["node", "x.js"]',
  "",
].join("\n");

function edit(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`fixture anchor not found: ${from}`);
  return text.replace(from, to);
}

describe("non-root check negative controls", () => {
  it("accepts a stage that drops to node after root setup steps", () => {
    expect(nonRootViolations(BASE)).toEqual([]);
  });

  it("accepts a numeric non-root uid with a group, and lowercase instructions", () => {
    expect(nonRootViolations(edit(BASE, "USER node", "user 1000:1000"))).toEqual([]);
  });

  it("rejects a last stage without any USER", () => {
    const text = BASE.split("\n")
      .filter((l) => !l.startsWith("USER"))
      .join("\n");
    expect(nonRootViolations(text).join("\n")).toMatch(/no USER instruction/);
  });

  it("rejects USER root as the final user", () => {
    expect(nonRootViolations(edit(BASE, "USER node", "USER root")).join("\n")).toMatch(/final USER is root/);
  });

  it.each([
    ["uid 0", "USER 0"],
    ["uid 0 with a group", "USER 0:0"],
    ["uid 00", "USER 00"],
    ["uid 0000 with a group", "USER 0000:0"],
    ["uid +0", "USER +0"],
    ["root with a group", "USER root:root"],
    ["upper-case ROOT", "USER ROOT"],
    ["a lower-case instruction", "user root"],
  ])("rejects %s", (_name, line) => {
    expect(nonRootViolations(edit(BASE, "USER node", line)).join("\n")).toMatch(/final USER is root/);
  });

  it("rejects USER node followed by USER root", () => {
    const text = edit(BASE, 'CMD ["node", "x.js"]', 'USER root\nCMD ["node", "x.js"]');
    expect(nonRootViolations(text).join("\n")).toMatch(/final USER is root/);
  });

  it("rejects a USER taken from a build argument", () => {
    expect(nonRootViolations(edit(BASE, "USER node", "USER ${RUN_AS}")).join("\n")).toMatch(/not a literal account/);
  });

  it("ignores a commented-out USER and a USER in an earlier stage", () => {
    const text = [
      "FROM node:22-slim AS base",
      "USER node",
      "FROM node:22-slim AS prod",
      "# USER node",
      'CMD ["node", "x.js"]',
      "",
    ].join("\n");
    expect(nonRootViolations(text).join("\n")).toMatch(/no USER instruction/);
  });

  it("fails loudly on a file without any FROM instead of passing", () => {
    expect(() => nonRootViolations('USER node\nCMD ["x"]\n')).toThrow(/no FROM/);
  });

  it("reads a USER whose account sits on a continued line", () => {
    expect(nonRootViolations(edit(BASE, "USER node", "USER \\\n  node"))).toEqual([]);
  });

  it("drops a comment line inside a continued USER, as Docker does", () => {
    const text = edit(BASE, "USER node", "USER \\\n# a comment\n  root");
    expect(nonRootViolations(text).join("\n")).toMatch(/final USER is root/);
  });

  it("reads a USER continued over a line break", () => {
    const text = edit(BASE, "USER node", "USER \\\n  root");
    expect(nonRootViolations(text).join("\n")).toMatch(/final USER is root/);
  });
});
