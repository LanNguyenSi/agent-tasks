// Markdown: wraps ReactMarkdown with remark-gfm (tables, task lists,
// strikethrough) and rehype-sanitize (XSS guard). The sanitize schema is
// extended to render GFM task-list checkboxes as disabled <input> elements.
//
// Use this component everywhere a markdown string should render instead of
// calling ReactMarkdown directly.
//
// Heading outline: `sectionLevel` (required) is the heading level of the
// section this text sits in (level 3 in the task dialog, level 2 on the task
// page). Headings written by the author are re-ranked so they always rank
// below that section title: the highest-ranking heading of one text becomes
// sectionLevel + 1, every other heading keeps its distance to it, and
// everything past level 6 becomes level 6. Example: `## Context` with
// `### Detail` renders as level 4 and 5 in the dialog and as 3 and 4 on the
// page; a text holding levels 1 to 6 gives 4, 5, 6, 6, 6, 6 in the dialog.
// The hidden label remark-gfm adds for footnotes is not a heading the author
// wrote: it is left out of that ranking and sits at sectionLevel + 1.
// The rank is known only once the whole text was read, so the re-ranking is
// one pass over the tree (a rehype plugin that runs after rehype-sanitize)
// rather than a per-element component. The level the author wrote is kept on
// the element as `data-author-level`, set in that same pass, i.e. after
// sanitising: the sanitize schema is not widened for it. globals.css styles
// `.prose-markdown` headings by that mark, so the look follows the level the
// author wrote while the outline follows the section. The level of the
// section comes from the one place in TaskDetail.tsx that already derives it
// from the `variant` prop.

import { createContext, useContext } from "react";
import type { ComponentPropsWithoutRef } from "react";
import ReactMarkdown from "react-markdown";
import type { Components, Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import type { Options as SanitizeOptions } from "rehype-sanitize";

// The default sanitize schema blocks all <input> elements. We extend it to
// allow read-only checkboxes produced by GFM task-list syntax (- [x] / - [ ]).
// The checked and disabled attributes are preserved so rendered checkboxes
// reflect the markdown state without becoming interactive.
const sanitizeSchema: SanitizeOptions = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), "input"],
  attributes: {
    ...defaultSchema.attributes,
    input: ["type", "checked", "disabled"],
  },
};

// GFM task-list checkboxes are emitted without a label. The enclosing task-list
// item gives its text to the checkbox as aria-label, so the control has an
// accessible name; checked state stays the native one on the input.
const TaskItemLabel = createContext<string | undefined>(undefined);

interface HastNode {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

// Text of a list item without nested lists (their items label themselves)
// and without the checkbox itself.
function itemText(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  if (node.type === "element" && (node.tagName === "ul" || node.tagName === "ol" || node.tagName === "input")) {
    return "";
  }
  return (node.children ?? []).map(itemText).join("");
}

function TaskCheckbox(allProps: ComponentPropsWithoutRef<"input"> & { node?: unknown }) {
  const { node, ...props } = allProps;
  void node;
  const label = useContext(TaskItemLabel);
  return <input {...props} aria-label={label} />;
}

// ── Author headings below their section title ────────────────────────────────
// rehypeHeadingOutline(sectionLevel) walks the tree once, after sanitising
// (rehypePlugins run in array order, so this plugin is listed after
// rehype-sanitize and its marks are not subject to the sanitize schema).
// For every heading it keeps the author's level in `data-author-level` and
// rewrites the element to the outline level: the highest-ranking heading of
// the text (the smallest level it uses) lands on sectionLevel + 1, every
// other heading keeps its distance to it, and anything past 6 becomes 6.
// The GFM footnote label (a level-2 heading with a class that hides it and an
// id the footnote links point to) is not one the author wrote: it is left out
// when the highest-ranking heading is determined and takes the outline level
// of the highest author heading (sectionLevel + 1, also in a text without any
// other heading). It keeps its id, its class and its mark, so the links to it
// keep working and its look is unchanged.

const HEADING_LEVEL = /^h([1-6])$/;

// The id of the label after sanitising carries the clobber prefix, hence the
// suffix match. An author cannot set an id: raw HTML stays text.
function isFootnoteLabel(node: HastNode): boolean {
  return String(node.properties?.id ?? "").endsWith("footnote-label");
}

function collectHeadings(node: HastNode, found: Array<{ node: HastNode; level: number }>): void {
  const match = HEADING_LEVEL.exec(node.tagName ?? "");
  if (match) found.push({ node, level: Number(match[1]) });
  for (const child of node.children ?? []) collectHeadings(child, found);
}

function rehypeHeadingOutline(sectionLevel: number) {
  return function outlineHeadings(tree: HastNode): void {
    const headings: Array<{ node: HastNode; level: number }> = [];
    collectHeadings(tree, headings);
    const authored = headings.filter(({ node }) => !isFootnoteLabel(node));
    const highest = Math.min(...authored.map((heading) => heading.level));
    for (const { node, level } of headings) {
      const distance = isFootnoteLabel(node) ? 0 : level - highest;
      node.properties = { ...node.properties, "data-author-level": String(level) };
      node.tagName = `h${Math.min(6, sectionLevel + 1 + distance)}`;
    }
  };
}

const components: Components = {
  li({ node, className, children, ...props }) {
    const isTask = typeof className === "string" && className.split(" ").includes("task-list-item");
    const li = (
      <li className={className} {...props}>
        {children}
      </li>
    );
    if (!isTask) return li;
    const label = itemText(node as HastNode).replace(/\s+/g, " ").trim();
    return <TaskItemLabel.Provider value={label || "Task item"}>{li}</TaskItemLabel.Provider>;
  },
  input: TaskCheckbox,
};

interface MarkdownProps {
  children: string;
  className?: string;
  /**
   * Heading level of the section this text renders in (3 in the task dialog,
   * 2 on the task page). Required: author headings are re-ranked below it, so
   * rendering a text without naming its section is always a mistake. The
   * value comes from the one place in TaskDetail.tsx that derives it from the
   * `variant` prop.
   */
  sectionLevel: number;
}

export default function Markdown({ children, className, sectionLevel }: MarkdownProps) {
  const rehypePlugins: Options["rehypePlugins"] = [
    [rehypeSanitize, sanitizeSchema],
    [rehypeHeadingOutline, sectionLevel],
  ];
  return (
    <div className={["prose-markdown", className].filter(Boolean).join(" ")}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={rehypePlugins} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  );
}
