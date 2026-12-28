// Keeps the written catalog in sync with the code it catalogs, in both
// directions: a backend that starts writing an action, a signal type or a scope
// the docs never named, and a docs page that names something the code no longer
// has, both fail here. The docs are the contract (docs/events.md calls itself
// the curated index of the two unions), the code is the source of truth for
// what exists, so neither may move without the other:
//
//   - `AuditAction` (`backend/src/services/audit.ts`) vs the first column of
//     the audit tables of `docs/events.md` (header `Action` or `Event`);
//   - `SignalType` (`backend/src/services/signal.ts`) vs the signal table of
//     `docs/events.md` (header `Type`);
//   - `ALL_SCOPES` (`backend/src/services/scopes.ts`) vs the backticked scopes
//     of the Authentication section of `docs/agent-workflow.md`.
//
// The unions are types, so they are read out of the source text: only a line
// that IS a union member (`| "name"` or `| "name";`) counts, so the prose of
// the comments (which quotes shapes like `actorType: "human"`) and the prose
// under a doc table (which names actions nothing writes any more) cannot leak
// into either set. Every failure names the entries it is missing.
//
// Run: npx vitest run tests/unit/docs-event-catalog.test.ts (from backend/).
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_SCOPES } from "../../src/services/scopes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const AUDIT_SRC = path.join(REPO_ROOT, "backend/src/services/audit.ts");
const SIGNAL_SRC = path.join(REPO_ROOT, "backend/src/services/signal.ts");
const EVENTS_DOC = path.join(REPO_ROOT, "docs/events.md");
const AGENT_WORKFLOW_DOC = path.join(REPO_ROOT, "docs/agent-workflow.md");

/** Members of a `export type NAME = "a" | "b";` union in a source file. */
function unionMembers(file: string, typeName: string): string[] {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith(`export type ${typeName} =`));
  if (start < 0) throw new Error(`no \`export type ${typeName} =\` found in ${path.relative(REPO_ROOT, file)}`);
  const members: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim().replace(/\s*\/\/.*$/, "");
    const member = /^\|\s*"([^"]+)"\s*;?$/.exec(trimmed);
    if (member) {
      members.push(member[1]!);
      if (trimmed.endsWith(";")) return members;
      continue;
    }
    // Comments and blank lines sit between members; anything else ends the union.
    if (trimmed === "" || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;
    break;
  }
  throw new Error(`the ${typeName} union in ${path.relative(REPO_ROOT, file)} does not end at a member with \`;\`, the parser is broken`);
}

interface DocTable {
  header: string;
  rows: string[][];
}

/** Every markdown table outside a code fence, with its first header cell. */
function markdownTables(markdown: string): DocTable[] {
  const tables: DocTable[] = [];
  let header: string | null = null;
  let rows: string[][] = [];
  let inFence = false;
  const close = () => {
    if (header !== null) tables.push({ header, rows });
    header = null;
    rows = [];
  };
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      close();
      continue;
    }
    const trimmed = line.trim();
    if (inFence || !trimmed.startsWith("|")) {
      close();
      continue;
    }
    const cells = trimmed.slice(1).replace(/\|$/, "").split("|").map((cell) => cell.trim());
    // `|---|---|` and `| :--- | ---: |` separate the header from the rows;
    // they carry no content of their own.
    if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;
    if (header === null) header = cells[0] ?? "";
    else rows.push(cells);
  }
  close();
  return tables;
}

/** Every backticked span of a markdown cell. */
function backtickedSpans(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
}

/** Every backticked span of the first column of the tables with one of these headers. */
function firstColumnSpans(tables: DocTable[], headers: string[]): string[] {
  const spans: string[] = [];
  for (const table of tables) {
    if (!headers.includes(table.header)) continue;
    for (const row of table.rows) spans.push(...backtickedSpans(row[0] ?? ""));
  }
  return spans;
}

/** The text of one `##` section, up to the next heading of any level. */
function section(markdown: string, heading: string): string {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) throw new Error(`heading ${JSON.stringify(heading)} not found`);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    body.push(line);
  }
  return body.join("\n");
}

const EVENTS_DOC_TEXT = fs.readFileSync(EVENTS_DOC, "utf8");
const EVENTS_TABLES = markdownTables(EVENTS_DOC_TEXT);
const AUDIT_ACTIONS = unionMembers(AUDIT_SRC, "AuditAction");
const SIGNAL_TYPES = unionMembers(SIGNAL_SRC, "SignalType");
const DOCUMENTED_ACTIONS = firstColumnSpans(EVENTS_TABLES, ["Action", "Event"]);
const DOCUMENTED_SIGNAL_TYPES = firstColumnSpans(EVENTS_TABLES, ["Type"]);
// The section declares its scopes on the lines that open with a bold group name
// (`**Task scopes:** ...`). The prose below repeats some of them, so only those
// lines count, and only spans that are a whole scope (`word:word`).
const DOCUMENTED_SCOPES = section(fs.readFileSync(AGENT_WORKFLOW_DOC, "utf8"), "## Authentication")
  .split("\n")
  .filter((line) => /^\*\*[^*]*\bscopes?\b[^*]*\*\*/.test(line))
  .flatMap(backtickedSpans)
  .filter((span) => /^[a-z]+:[a-z_]+$/.test(span));

/** The body of every `auditLog.create({ ... })` call of a source file. */
function auditCreateBodies(text: string): string[] {
  const bodies: string[] = [];
  for (let at = text.indexOf("auditLog.create("); at >= 0; at = text.indexOf("auditLog.create(", at + 1)) {
    const open = text.indexOf("{", at);
    if (open < 0) continue;
    let depth = 0;
    for (let i = open; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}" && --depth === 0) {
        bodies.push(text.slice(open, i + 1));
        break;
      }
    }
  }
  return bodies;
}

function sourceFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? sourceFiles(path.join(dir, entry.name)) : entry.name.endsWith(".ts") ? [path.join(dir, entry.name)] : []));
}

/**
 * The direct `auditLog.create` calls of the backend whose action is not checked
 * by the compiler. Prisma types the column as a string, so a literal or a
 * variable is only held to the union by `satisfies AuditAction` at the write.
 */
function uncheckedAuditWrites(): { total: number; unchecked: string[] } {
  const unchecked: string[] = [];
  let total = 0;
  for (const file of sourceFiles(path.join(REPO_ROOT, "backend/src")).sort()) {
    for (const body of auditCreateBodies(fs.readFileSync(file, "utf8"))) {
      total++;
      if (!/\baction: (?:\([^()]*\)|"[^"]*"|[\w.]+) satisfies AuditAction\b/.test(body)) {
        unchecked.push(`${path.relative(REPO_ROOT, file)}: ${body.replace(/\s+/g, " ").slice(0, 160)}`);
      }
    }
  }
  return { total, unchecked };
}

function diff(label: string, code: string[], docs: string[], codeName: string, docsName: string): void {
  // The parsers above are the only way this test reads the two sides, so a
  // regex that stops matching would empty one side and make an empty
  // comparison look like a pass. Each set must still be plausibly large.
  expect(code.length, `${codeName}: parsed only ${code.length} entr(y|ies), the parser is broken`).toBeGreaterThan(4);
  expect(docs.length, `${docsName}: parsed only ${docs.length} entr(y|ies), the parser is broken`).toBeGreaterThan(4);
  const codeSet = new Set(code);
  const docsSet = new Set(docs);
  const undocumented = code.filter((entry) => !docsSet.has(entry));
  const notImplemented = docs.filter((entry) => !codeSet.has(entry));
  const detail = (kind: string, from: string, into: string, entries: string[]) =>
    `${entries.length} ${kind} ${entries.length === 1 ? "" : "s"} in ${from} ${entries.length === 1 ? "is" : "are"} missing from ${into}: ${entries.map((entry) => `\`${entry}\``).join(", ")}`;
  expect(undocumented, detail(label, codeName, docsName, undocumented)).toEqual([]);
  expect(notImplemented, detail(label, docsName, codeName, notImplemented)).toEqual([]);
}

describe("the event catalog of docs/events.md matches the code", () => {
  it("declares no duplicate AuditAction or SignalType member and no duplicate docs row", () => {
    // A union member listed twice is a silent no-op, and a docs row for an
    // action that already has one hides the row that should have been edited.
    for (const [name, entries] of Object.entries({
      AuditAction: AUDIT_ACTIONS,
      SignalType: SIGNAL_TYPES,
      "docs/events.md audit actions": DOCUMENTED_ACTIONS,
      "docs/events.md signal types": DOCUMENTED_SIGNAL_TYPES,
      "docs/agent-workflow.md scopes": DOCUMENTED_SCOPES,
    })) {
      const seen = new Set<string>();
      const duplicates = entries.filter((entry) => (seen.has(entry) ? true : (seen.add(entry), false)));
      expect(duplicates, `${name} has duplicate entr(y|ies): ${duplicates.join(", ")}`).toEqual([]);
    }
  });

  it("has one row in docs/events.md per AuditAction member, in both directions", () => {
    diff("audit action", AUDIT_ACTIONS, DOCUMENTED_ACTIONS, "the AuditAction union of backend/src/services/audit.ts", "the audit tables of docs/events.md");
  });

  it("has one signal-table row in docs/events.md per SignalType member, in both directions", () => {
    diff("signal type", SIGNAL_TYPES, DOCUMENTED_SIGNAL_TYPES, "the SignalType union of backend/src/services/signal.ts", "the signal table of docs/events.md");
  });

  it("names every ALL_SCOPES scope in the Authentication section of docs/agent-workflow.md, in both directions", () => {
    diff("token scope", [...ALL_SCOPES], DOCUMENTED_SCOPES, "ALL_SCOPES of backend/src/services/scopes.ts", "the Authentication section of docs/agent-workflow.md");
  });

  it("has the action of every direct auditLog.create checked against AuditAction by the compiler", () => {
    const { total, unchecked } = uncheckedAuditWrites();
    expect(total, `found only ${total} direct audit writes, the reader is broken`).toBeGreaterThan(10);
    expect(unchecked, `add \`satisfies AuditAction\` to the action of: ${unchecked.join("; ")}`).toEqual([]);
  });
});
