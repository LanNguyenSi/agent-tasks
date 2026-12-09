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
import os from "node:os";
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
  ["subpath import", `import X from "react-markdown/lib/index.js";\nexport const C = X;`],
];

// Every src location the config's files glob covers, outside the wrapper.
const OUTSIDE_WRAPPER = ["src/components/Foo.tsx", "src/lib/Bar.ts", "src/app/pages/baz/page.tsx"];
// The wrapper is the one file the block ignores.
const WRAPPER = "src/components/Markdown.tsx";

// Files under root (relative paths) whose text mentions react-markdown,
// except the exempt file.
function scanForReference(root: string, exempt: string): string[] {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(entry.name) && p !== exempt) {
        if (fs.readFileSync(p, "utf8").includes("react-markdown")) {
          offenders.push(path.relative(root, p));
        }
      }
    }
  };
  walk(root);
  return offenders;
}

describe("src/** react-markdown import guard", () => {
  it.each(IMPORT_FORMS)("flags the %s outside components/Markdown.tsx", async (_name, code) => {
    for (const filePath of OUTSIDE_WRAPPER) {
      const found = await rulesFor(filePath, code);
      expect(found, `${filePath}: ${found.join(",")}`).toContain(RULE);
    }
  });

  it("reports the restriction at error severity (a warning would not fail lint)", async () => {
    for (const [, code] of IMPORT_FORMS) {
      const [result] = await eslint.lintText(code, {
        filePath: path.join(cwd, "src/components/Foo.tsx"),
      });
      const hits = result.messages.filter((m) => m.ruleId === RULE);
      expect(hits.length).toBeGreaterThan(0);
      for (const m of hits) expect(m.severity).toBe(2);
    }
  });

  it.each(["src/lib/x.js", "src/lib/x.jsx", "src/lib/x.mjs", "src/lib/x.cjs", "src/lib/x.mts", "src/lib/x.cts"])(
    "covers the %s extension",
    async (filePath) => {
      const found = await rulesFor(filePath, `import RM from "react-markdown";\nexport default RM;`);
      expect(found).toContain(RULE);
    },
  );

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
    expect(scanForReference(path.join(cwd, "src"), path.join(cwd, WRAPPER))).toEqual([]);
  });

  it("the backstop scan sees every source extension and skips only the exempt file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "md-guard-"));
    try {
      fs.mkdirSync(path.join(dir, "sub"));
      const exts = ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"];
      for (const ext of exts) {
        fs.writeFileSync(path.join(dir, "sub", `f.${ext}`), `const m = import("react-markdown");`);
      }
      fs.writeFileSync(path.join(dir, "exempt.ts"), `import "react-markdown";`);
      fs.writeFileSync(path.join(dir, "notes.md"), `react-markdown`);
      const found = scanForReference(dir, path.join(dir, "exempt.ts")).sort();
      expect(found).toEqual(exts.map((e) => `sub/f.${e}`).sort());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
