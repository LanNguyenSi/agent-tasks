/**
 * The ESLint guard against importing react-markdown directly in src
 * (eslint.config.mjs, `no-restricted-imports` for src/**): markdown renders
 * through components/Markdown.tsx, which adds remark-gfm and the sanitize
 * schema, so only that file may import the package. Every import form is
 * flagged outside the wrapper, the wrapper itself is clean, and a plain text
 * scan of src backstops the dynamic import() and require forms the rule
 * cannot see.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ESLint } from "eslint";

const cwd = path.resolve(__dirname, "../..");
const eslint = new ESLint({ cwd, overrideConfigFile: path.join(cwd, "eslint.config.mjs") });
const RULE = "no-restricted-imports";

async function rulesFor(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(cwd, filePath) });
  return result.messages.map((m) => m.ruleId ?? "parse-error");
}

const IMPORT_FORMS: Array<[string, string]> = [
  ["default import", `import ReactMarkdown from "react-markdown";\nexport const C = () => null;`],
  ["named import", `import { ReactMarkdown } from "react-markdown";\nexport const C = () => null;`],
  ["renamed default import", `import Markdown2 from "react-markdown";\nexport const C = () => null;`],
  ["namespace import", `import * as RM from "react-markdown";\nexport const C = () => null;`],
  ["type import", `import type { Options } from "react-markdown";\nexport type O = Options;`],
  ["re-export of the default", `export { default } from "react-markdown";`],
  ["re-export with a rename", `export { default as ReactMarkdown } from "react-markdown";`],
];

// Every src location the config's files glob covers, outside the wrapper.
const OUTSIDE_WRAPPER = ["src/components/Foo.tsx", "src/lib/Bar.ts", "src/app/pages/baz/page.tsx"];
// The wrapper is the one file the block ignores.
const WRAPPER = "src/components/Markdown.tsx";

describe("src/** react-markdown import guard", () => {
  it.each(IMPORT_FORMS)("flags the %s outside components/Markdown.tsx", async (_name, code) => {
    for (const filePath of OUTSIDE_WRAPPER) {
      const found = await rulesFor(filePath, code);
      expect(found, `${filePath}: ${found.join(",")}`).toContain(RULE);
    }
  });

  it("carries the wrapper's name in the message", async () => {
    const [result] = await eslint.lintText(IMPORT_FORMS[0][1], {
      filePath: path.join(cwd, "src/components/Foo.tsx"),
    });
    expect(result.messages.map((m) => m.message).join(" ")).toContain("components/Markdown.tsx");
  });

  it("allows every import form inside components/Markdown.tsx", async () => {
    for (const [, code] of IMPORT_FORMS) {
      const found = await rulesFor(WRAPPER, code);
      expect(found).not.toContain("parse-error");
      expect(found).not.toContain(RULE);
    }
  });

  it("leaves the wrapper and an unrelated markdown import clean elsewhere", async () => {
    const wrapperSource = fs.readFileSync(path.join(cwd, WRAPPER), "utf8");
    expect(await rulesFor(WRAPPER, wrapperSource)).not.toContain(RULE);
    const unrelated = await rulesFor(
      "src/components/Foo.tsx",
      `import remarkGfm from "remark-gfm";\nimport Markdown from "./Markdown";\nexport const P = [remarkGfm];\nexport const C = () => <Markdown>{"x"}</Markdown>;`,
    );
    expect(unrelated).not.toContain("parse-error");
    expect(unrelated).not.toContain(RULE);
  });

  it("has no react-markdown reference anywhere in src outside the wrapper (backstop)", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name) && p !== path.join(cwd, WRAPPER)) {
          if (fs.readFileSync(p, "utf8").includes("react-markdown")) {
            offenders.push(path.relative(cwd, p));
          }
        }
      }
    };
    walk(path.join(cwd, "src"));
    expect(offenders).toEqual([]);
  });
});
