/**
 * An aria-label / aria-labelledby on a generic element (div, span, code, ...)
 * without a role is not exposed as a name (axe: aria-prohibited-attr). Every
 * such element must either carry a role or name itself through visible or
 * visually hidden text. This sweeps all frontend .tsx sources with the
 * TypeScript compiler API.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const srcRoot = fileURLToPath(new URL("../../src", import.meta.url));

const GENERIC = new Set(
  "div span p small em strong i b code pre label li ul ol time abbr dd dt td th tr".split(" "),
);

/** Justified exceptions as "relative/path.tsx:<tag>:<line>". Empty on purpose. */
const ALLOW: string[] = [];

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...tsxFiles(full));
    else if (entry.endsWith(".tsx")) out.push(full);
  }
  return out;
}

export function findHits(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf);
      if (GENERIC.has(tag)) {
        const names = new Set<string>();
        let spread = false;
        for (const attr of node.attributes.properties) {
          if (ts.isJsxAttribute(attr)) names.add(attr.name.getText(sf));
          else spread = true;
        }
        const named = names.has("aria-label") || names.has("aria-labelledby");
        if (named && !names.has("role") && !spread) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          hits.push(`${relative(srcRoot, file)}:${tag}:${line + 1}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("aria-label on generic elements", () => {
  it("detects a role-less generic element with an aria-label (sweep self-check)", () => {
    const sample = [
      '<span aria-label="x">a</span>',
      '<div aria-labelledby="h">a</div>',
      '<span role="img" aria-label="x">a</span>',
      '<button aria-label="x">a</button>',
      '<code aria-label="x">a</code>',
    ].join("\n");
    const hits = findHits(join(srcRoot, "sample.tsx"), `const a = <>${sample}</>;`);
    expect(hits.map((h) => h.split(":")[1])).toEqual(["span", "div", "code"]);
  });

  it("finds none in src/**/*.tsx outside the allow list", () => {
    const hits = tsxFiles(srcRoot)
      .flatMap((f) => findHits(f, readFileSync(f, "utf8")))
      .filter((h) => !ALLOW.includes(h));
    expect(hits).toEqual([]);
  });
});
